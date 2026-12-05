// One-time: split ~/.config/foureyes/agents.env into one key file per process, so no running process holds two
// treasury keys. Prints file names only, never key material.
//   trader.env: TRADER_KEY + CANCEL_KEY (the cancel key must sign ScheduleCreate as the schedule's admin key)
//   risk.env:   RISK_KEY
//   owner.env:  OWNER_KEY + CANCEL_KEY (Reject deletes the schedule; the cancel key is not on the treasury)
// agents.env stays for the setup and eval scripts; the three running processes never read it.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR, loadEnvFile, saveEnvFile } from "../src/lib/env.mjs";
import { ROLE_FILES } from "../src/lib/keys.mjs";

const all = loadEnvFile("agents.env");
for (const [role, names] of Object.entries(ROLE_FILES)) {
  const file = `${role}.env`;
  if (existsSync(join(CONFIG_DIR, file)) && !process.argv.includes("--force")) { console.log(`${file}: exists, kept`); continue; }
  const missing = names.filter((n) => !all[n]);
  if (missing.length) throw new Error(`agents.env is missing ${missing.join(", ")}`);
  saveEnvFile(file, Object.fromEntries(names.map((n) => [n, all[n]])));
  console.log(`${file}: written (${names.join(", ")})`);
}
