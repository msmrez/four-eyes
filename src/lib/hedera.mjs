import { Client, PrivateKey, AccountId } from "@hashgraph/sdk";
import { loadEnvFile, loadRoleKey } from "./env.mjs";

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

// A Hedera client and the keys for one actor, and nothing else. `roles` are the keys this process may hold
// (e.g. ["risk"], or ["trader", "cancel"]). With `ownAccount`, the actor pays its own fees from its own account,
// signed with its first role's key, and the operator key in hedera.env is never read. Without it, the shared
// operator account pays (the demo default for the trader and the owner).
export function actor(roles, { ownAccount = null } = {}) {
  const keys = Object.fromEntries(roles.map((role) => [role, parseKey(loadRoleKey(role))]));
  let client, payer;
  if (ownAccount) {
    payer = ownAccount.toString();
    client = Client.forTestnet().setOperator(AccountId.fromString(payer), keys[roles[0]]);
  } else {
    const op = operatorClient();
    client = op.client;
    payer = op.operatorId.toString();
  }
  client.setMaxAttempts(30);
  return { client, keys, payer, ownAccount: Boolean(ownAccount) };
}

export const hashscan = (kind, id) => `https://hashscan.io/testnet/${kind}/${id}`;
