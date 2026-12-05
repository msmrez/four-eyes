// Each running process loads only its own key file from ~/.config/foureyes/ (see scripts/split-keys.mjs).
// No process holds two treasury keys: trader, risk and owner each run separately (src/start.mjs).
import { loadEnvFile } from "./env.mjs";
import { parseKey } from "./hedera.mjs";

export const ROLE_FILES = {
  trader: ["TRADER_KEY", "CANCEL_KEY"],
  risk: ["RISK_KEY"],
  owner: ["OWNER_KEY", "CANCEL_KEY"],
};
const FIELD = { TRADER_KEY: "trader", RISK_KEY: "risk", OWNER_KEY: "owner", CANCEL_KEY: "cancel" };

// Returns { trader?, risk?, owner?, cancel? } as Hedera keys, plus raw hex for the ENS (EVM) wallet of that role.
export function roleKeys(role) {
  const names = ROLE_FILES[role];
  if (!names) throw new Error(`unknown role ${role}`);
  const env = loadEnvFile(`${role}.env`);
  const missing = names.filter((n) => !env[n]);
  if (missing.length) throw new Error(`~/.config/foureyes/${role}.env is missing ${missing.join(", ")} (run: node scripts/split-keys.mjs)`);
  const keys = Object.fromEntries(names.map((n) => [FIELD[n], parseKey(env[n])]));
  const own = { trader: "TRADER_KEY", risk: "RISK_KEY", owner: "OWNER_KEY" }[role];
  return { keys, evmKey: env[own] };
}
