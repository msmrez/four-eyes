import { Client, PrivateKey, AccountId } from "@hashgraph/sdk";
import { loadEnvFile } from "./env.mjs";

export function parseKey(s) {
  const hex = s.trim().replace(/^0x/, "");
  // DER-encoded keys start with 30 and are longer than a raw 32-byte key.
  if (hex.length > 64 && hex.startsWith("30")) return PrivateKey.fromStringDer(hex);
  return PrivateKey.fromStringECDSA(hex);
}

export function operatorClient() {
  const env = loadEnvFile("hedera.env");
  if (!env.HEDERA_ACCOUNT_ID || !env.HEDERA_PRIVATE_KEY) {
    throw new Error("Missing HEDERA_ACCOUNT_ID / HEDERA_PRIVATE_KEY in ~/.config/foureyes/hedera.env");
  }
  const id = AccountId.fromString(env.HEDERA_ACCOUNT_ID);
  const key = parseKey(env.HEDERA_PRIVATE_KEY);
  const client = Client.forTestnet().setOperator(id, key);
  return { client, operatorId: id, operatorKey: key };
}

export const hashscan = (kind, id) => `https://hashscan.io/testnet/${kind}/${id}`;
