// Write one key file per role next to agents.env: trader.env, risk.env, owner.env, cancel.env (mode 600).
// Each running program reads only its own file, so a machine can be given exactly one key: to run the risk agent
// elsewhere, copy risk.env (and anthropic.env) there and nothing else. agents.env is left as it is, because the
// setup scripts still use it; once setup is done you can move it off the machine that runs the agents.
import { loadEnvFile, saveEnvFile, KEY_NAMES } from "../src/lib/env.mjs";

const all = loadEnvFile("agents.env");
for (const [role, name] of Object.entries(KEY_NAMES)) {
  if (!all[name]) { console.log(`${name} is not in agents.env, skipped`); continue; }
  saveEnvFile(`${role}.env`, { [name]: all[name] });
  console.log(`wrote ~/.config/foureyes/${role}.env`);
}
