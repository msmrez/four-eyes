// Before signing, the risk agent checks that the rules it runs are the ones published on risk.foureyes.eth.
// The local config stays the source of truth; a mismatch (or an unreadable record) means the risk agent will not sign.
import { readConfig } from "../lib/config.mjs";
import { policy } from "../policy.mjs";
import { provider } from "./ens.mjs";

const canonical = (o) => JSON.stringify(o, Object.keys(o).sort());
let cache = { at: 0, value: null };

export async function publishedPolicyCheck() {
  const name = readConfig().ens?.risk?.name;
  if (!name) return null; // ENS not set up: rule not applied
  if (Date.now() - cache.at < 120_000 && cache.value) return cache.value;
  let value;
  try {
    const res = await provider().getResolver(name);
    const text = await res?.getText("four-eyes.policy");
    const ok = Boolean(text) && canonical(JSON.parse(text)) === canonical(policy);
    value = { ok, name, detail: ok ? `rules match the policy published on ${name}` : `rules differ from the policy published on ${name}` };
  } catch (e) {
    value = { ok: false, name, detail: `could not read the policy published on ${name}: ${e.shortMessage ?? e.message}` };
  }
  cache = { at: Date.now(), value };
  return value;
}
