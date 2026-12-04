// Check the public log, with no keys: for every line, who signed it and whether that is the actor it names.
//
//   node scripts/verify-log.mjs [how many lines, default 50]
//
// Each line carries its writer's signature. The signing address is recovered and looked up among the keys on the
// treasury (read from the mirror node; their order is trader, risk, owner). Lines written before signatures were
// added are listed as unsigned. Where the full record of a run is published (web/state.json), the line's SHA-256
// is recomputed from it as well.
import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { readConfig } from "../src/lib/config.mjs";
import { readLog, logSigner } from "../src/lib/audit.mjs";
import { treasuryKeyAddresses } from "../src/lib/mirror.mjs";

const cfg = readConfig();
const ROLES = ["trader", "risk", "owner"];
const keys = (await treasuryKeyAddresses(cfg.treasury)).map((a) => a.toLowerCase());
console.log(`Treasury ${cfg.treasury} keys: ${keys.map((a, i) => `${ROLES[i]} ${a}`).join(", ")}`);

// Full records, where published: SHA-256 of each event (without actor and at) -> known.
const known = new Set();
const statePath = new URL("../web/state.json", import.meta.url);
if (existsSync(statePath)) {
  for (const run of JSON.parse(readFileSync(statePath, "utf8")).runs ?? []) {
    for (const { actor, at, ...full } of run.events ?? []) known.add(createHash("sha256").update(JSON.stringify(full)).digest("hex"));
  }
}

const lines = await readLog(cfg.auditTopic, { limit: Math.min(Number(process.argv[2] ?? 50), 100) });
const count = { ok: 0, unsigned: 0, bad: 0 };
for (const { sequence, payer, body } of lines) {
  if (!body) continue;
  const signer = logSigner(body)?.toLowerCase() ?? null;
  const index = signer ? keys.indexOf(signer) : -1;
  let verdict;
  if (!body.sig) { verdict = "unsigned (written before signatures)"; count.unsigned++; }
  else if (index >= 0 && ROLES[index] === body.actor) { verdict = `signed by the ${ROLES[index]} key`; count.ok++; }
  else { verdict = `BAD: names "${body.actor}" but ${index >= 0 ? `was signed by the ${ROLES[index]} key` : "the signer is not a treasury key"}`; count.bad++; }
  const record = body.full_sha256 ? (known.has(body.full_sha256) ? ", full record matches" : "") : "";
  console.log(`#${String(sequence).padEnd(4)} ${String(body.actor).padEnd(7)} ${String(body.type).padEnd(15)} ${verdict}${record} (paid by ${payer})`);
}
console.log(`\n${count.ok} signed by the actor they name, ${count.unsigned} unsigned, ${count.bad} bad.`);
process.exitCode = count.bad ? 2 : 0;
