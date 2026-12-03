// Public testnet IDs (accounts, topic, tokens, pools). Safe to commit; keys live in ~/.config/foureyes.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const PATH = fileURLToPath(new URL("../../config/testnet.json", import.meta.url));

export function readConfig() {
  return existsSync(PATH) ? JSON.parse(readFileSync(PATH, "utf8")) : {};
}

export function updateConfig(patch) {
  const next = { ...readConfig(), ...patch };
  writeFileSync(PATH, JSON.stringify(next, null, 2) + "\n");
  return next;
}
