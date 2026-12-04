// Loads secrets from ~/.config/foureyes/*.env. Secrets never live in the repo.
import { readFileSync, existsSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const CONFIG_DIR = join(homedir(), ".config", "foureyes");

export function loadEnvFile(name) {
  const path = join(CONFIG_DIR, name);
  if (!existsSync(path)) return {};
  const out = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

// One key per process. Each role's key can live in its own file (trader.env, risk.env, owner.env, cancel.env), so a
// process, or another machine, can be given exactly one key. agents.env (all keys, written by the setup scripts) is
// the fallback. `node scripts/split-keys.mjs` writes the per-role files.
export const KEY_NAMES = { trader: "TRADER_KEY", risk: "RISK_KEY", owner: "OWNER_KEY", cancel: "CANCEL_KEY" };

export function hasOwnKeyFile(role) {
  return Boolean(loadEnvFile(`${role}.env`)[KEY_NAMES[role]]);
}

export function loadRoleKey(role) {
  const name = KEY_NAMES[role];
  if (!name) throw new Error(`Unknown role "${role}"`);
  const key = loadEnvFile(`${role}.env`)[name] ?? loadEnvFile("agents.env")[name];
  if (!key) throw new Error(`Missing ${name}: put it in ~/.config/foureyes/${role}.env (or agents.env)`);
  return key;
}

export function saveEnvFile(name, values) {
  const path = join(CONFIG_DIR, name);
  const body = Object.entries(values).map(([k, v]) => `${k}=${v}`).join("\n") + "\n";
  writeFileSync(path, body, { mode: 0o600 });
  chmodSync(path, 0o600);
}
