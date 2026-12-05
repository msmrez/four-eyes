// Shared by the trader, risk and owner processes: a Hedera client, the role's own keys, the audit log, run records.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { operatorClient } from "./hedera.mjs";
import { readConfig } from "./config.mjs";
import { roleKeys } from "./keys.mjs";
import { logEvent } from "./audit.mjs";

export const RUNS = new URL("../../data/runs/", import.meta.url);

// The fee payer (hedera.env) is not a treasury key; the role's keys come from its own file only.
export function setup(role) {
  const { client } = operatorClient();
  client.setMaxAttempts(30);
  return { client, cfg: readConfig(), keys: roleKeys(role).keys };
}

// HCS audit entry signed by the actor's own key. A process can only write as the actor whose key it holds.
export function makeAudit({ client, cfg, keys, record, log, emit }) {
  return async (actor, type, data) => {
    if (!keys[actor]) throw new Error(`this process holds no ${actor} key`);
    const full = { type, ...data };
    record.events.push({ actor, at: new Date().toISOString(), ...full });
    const sha = createHash("sha256").update(JSON.stringify(full, bigintJson)).digest("hex");
    const r = await logEvent(client, cfg.auditTopic, actor, keys[actor], { type, ...summarize(data), full_sha256: sha });
    log(`  HCS #${r.sequence} ${actor}: ${type}`);
    emit("hcs", { sequence: r.sequence, actor, type });
    return r;
  };
}

export function loadRun(scheduleId) {
  const f = new URL(`${scheduleId}.json`, RUNS);
  return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null;
}

export function finish(record, outcome) {
  record.outcome = outcome;
  record.finishedAt = new Date().toISOString();
  mkdirSync(RUNS, { recursive: true });
  const name = record.scheduleId ?? `hold-${Date.now()}`;
  writeFileSync(new URL(`${name}.json`, RUNS), JSON.stringify(record, bigintJson, 2));
  return record;
}

export function bigintJson(_k, v) {
  return typeof v === "bigint" ? v.toString() : v;
}

export function summarize(data) {
  return JSON.parse(JSON.stringify(data, bigintJson));
}
