// Run records (data/runs/<scheduleId>.json) and the audit helper, shared by the trader side, the risk side and
// the owner. Each of them runs with its own key and saves only what it did; the file is the merged story.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { logEvent } from "./lib/audit.mjs";

const RUNS = new URL("../data/runs/", import.meta.url);

export const bigintJson = (_k, v) => (typeof v === "bigint" ? v.toString() : v);
export const plain = (data) => JSON.parse(JSON.stringify(data, bigintJson));

export function loadScenario(name) {
  if (!/^[a-z0-9-]+$/.test(String(name))) throw new Error(`bad scenario name "${name}"`);
  return JSON.parse(readFileSync(new URL(`../scenarios/${name}.json`, import.meta.url), "utf8"));
}

export function loadRun(scheduleId) {
  const f = new URL(`${scheduleId}.json`, RUNS);
  return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null;
}

// Save one side's part of a run. What an earlier side wrote is kept; this side's fields and events are added.
export function saveRun(part, outcome) {
  const before = part.scheduleId ? loadRun(part.scheduleId) : null;
  const record = {
    ...(before ?? {}), ...plain(part),
    events: [...(before?.events ?? []), ...plain(part.events ?? [])],
    outcome, finishedAt: new Date().toISOString(),
  };
  mkdirSync(RUNS, { recursive: true });
  writeFileSync(new URL(`${part.scheduleId ?? `hold-${Date.now()}`}.json`, RUNS), JSON.stringify(record, null, 2));
  return record;
}

// An actor's own line to the public log: signed with its key, carrying the SHA-256 of the full record.
export function auditor({ client, topic, actor, key, record, log = () => {}, emit = () => {} }) {
  return async (type, data) => {
    const full = { type, ...data };
    record.events.push({ actor, at: new Date().toISOString(), ...plain(full) });
    const sha = createHash("sha256").update(JSON.stringify(full, bigintJson)).digest("hex");
    const r = await logEvent(client, topic, actor, key, { type, ...plain(data), full_sha256: sha });
    log(`  HCS #${r.sequence} ${actor}: ${type}`);
    emit("hcs", { sequence: r.sequence, actor, type });
    return r;
  };
}
