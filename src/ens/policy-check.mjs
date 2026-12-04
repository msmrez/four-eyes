// Before signing, the risk agent checks that the rules it runs are the ones published on risk.foureyes.eth.
// The local config stays the source of truth; a mismatch (or an unreadable record) means the risk agent will not sign.
import { readConfig } from "../lib/config.mjs";
import { policy } from "../policy.mjs";
import { provider } from "./ens.mjs";
import { canonical } from "../lib/canonical.mjs";

export { canonical };

// Which values differ, as short readable lines ("maxTradePct: this agent 50, published 5"), so a refusal says why.
export function policyDiff(local, published) {
  const flat = (v, path, out) => {
    if (v && typeof v === "object" && !Array.isArray(v)) for (const k of Object.keys(v)) flat(v[k], path ? `${path}.${k}` : k, out);
    else out[path] = canonical(v);
    return out;
  };
  const a = flat(local, "", {}), b = flat(published, "", {});
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().filter((k) => a[k] !== b[k])
    .map((k) => `${k}: this agent ${a[k] ?? "has none"}, published ${b[k] ?? "none"}`);
}

export async function readPublishedPolicy(name) {
  const res = await provider().getResolver(name);
  const text = await res?.getText("four-eyes.policy");
  return text ? JSON.parse(text) : null;
}

let cache = { at: 0, value: null };

export async function publishedPolicyCheck({ read = readPublishedPolicy } = {}) {
  const name = readConfig().ens?.risk?.name;
  if (!name) return null; // ENS not set up: rule not applied
  // A match is trusted for two minutes; a mismatch is read again every time, so a republish takes effect at once.
  if (cache.value?.ok && Date.now() - cache.at < 120_000) return cache.value;
  let value;
  try {
    const published = await read(name);
    const diff = published ? policyDiff(policy, published) : ["no policy is published"];
    const ok = diff.length === 0;
    const shown = diff.slice(0, 3).join("; ") + (diff.length > 3 ? `; and ${diff.length - 3} more` : "");
    value = { ok, name, diff, detail: ok ? `rules match the policy published on ${name}` : `rules differ from the policy published on ${name} (${shown})` };
  } catch (e) {
    value = { ok: false, name, diff: [], detail: `could not read the policy published on ${name}: ${e.shortMessage ?? e.message}` };
  }
  cache = { at: Date.now(), value };
  return value;
}
