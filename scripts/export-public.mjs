// Export recorded runs for the read-only public app (web/state.json). No keys, no secrets:
// only public IDs, the policy, scenarios, and what the agents decided on testnet.
import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { readConfig } from "../src/lib/config.mjs";
import { loadEnvFile } from "../src/lib/env.mjs";

const RUNS = new URL("../data/runs/", import.meta.url);
const SCENARIOS = new URL("../scenarios/", import.meta.url);
const OUT = new URL("../web/state.json", import.meta.url);

const cfg = readConfig();
const policy = JSON.parse(readFileSync(new URL("../config/policy.json", import.meta.url), "utf8"));
const scenarios = readdirSync(SCENARIOS).filter((f) => f.endsWith(".json")).map((f) => {
  const s = JSON.parse(readFileSync(new URL(f, SCENARIOS), "utf8"));
  return { name: s.name, label: s.label, simulatedCompromise: Boolean(s.compromisedTrader), rulesEdited: Boolean(s.tamperedRiskPolicy), news: s.news };
});

// "events" are the full records behind the log lines: each line's full_sha256 is the SHA-256 of its event here
// (without `actor` and `at`), so anyone can check a shortened line against what was actually decided.
const keep = ["scenario", "startedAt", "finishedAt", "outcome", "scheduleId", "market", "proposal", "rules", "verdict", "result", "owner", "riskProcess", "derived", "events"];
const runs = (existsSync(RUNS) ? readdirSync(RUNS) : [])
  .filter((f) => f.endsWith(".json"))
  .map((f) => JSON.parse(readFileSync(new URL(f, RUNS), "utf8")))
  .filter((r) => r.proposal) // skip incomplete runs
  // Rejected only by a rounding bug in our slippage rule (fixed; see specs/architecture.md). Not a real decision.
  .filter((r) => r.scheduleId !== "0.0.11717326")
  // Judges' own headlines from the live demo are never published.
  .filter((r) => r.scenario !== "custom")
  .sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""))
  .slice(0, 24)
  .map((r) => {
    const o = Object.fromEntries(keep.filter((k) => r[k] !== undefined).map((k) => [k, r[k]]));
    if (o.proposal) { delete o.proposal.usage; delete o.proposal.tamperRecipient; }
    if (o.verdict) delete o.verdict.usage;
    return o;
  });

const pub = {
  cfg: {
    treasury: cfg.treasury, auditTopic: cfg.auditTopic, whbar: cfg.whbar, tokens: cfg.tokens,
    ens: cfg.ens ? {
      name: cfg.ens.name, parentResolver: cfg.ens.parentResolver,
      trader: cfg.ens.trader && { name: cfg.ens.trader.name, address: cfg.ens.trader.address, resolver: cfg.ens.trader.resolver, registered: true },
      risk: cfg.ens.risk && { name: cfg.ens.risk.name, address: cfg.ens.risk.address, resolver: cfg.ens.risk.resolver, registered: true },
    } : null,
  },
  policy, scenarios, runs, exportedAt: new Date().toISOString(),
};
const text = JSON.stringify(pub, null, 1);
// Refuse to publish if any secret held on this machine appears in the export. Checked by value (with or without a
// 0x prefix), because a raw hex key contains no tell-tale word; plus the shapes of an Anthropic key and of a
// DER-encoded Ed25519 or secp256k1 private key.
const secrets = ["hedera.env", "agents.env", "anthropic.env", "sepolia.env"]
  .flatMap((f) => Object.entries(loadEnvFile(f)))
  .filter(([name, value]) => /KEY|SECRET|TOKEN/i.test(name) && value.length >= 16)
  .map(([, value]) => value.replace(/^0x/i, "").toLowerCase());
const haystack = text.toLowerCase();
if (secrets.some((s) => haystack.includes(s)) || /sk-ant-|302e020100300506032b6570|3030020100300706052b8104000a/i.test(text)) {
  throw new Error("refusing to export: a secret is in the export");
}
writeFileSync(OUT, text);
console.log(`web/state.json: ${runs.length} runs, ${scenarios.length} scenarios`);
