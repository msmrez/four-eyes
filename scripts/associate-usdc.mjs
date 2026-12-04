// foureyes.eth says the treasury accepts HBAR and USDC on Hedera (ENSIP-31 payment preference, set by
// setup-identity.mjs). On Hedera an account can only receive a token it is associated with, so this associates USDC
// with the treasury. Signed directly by two of its three keys, like the MOON association. Idempotent.
import { TokenAssociateTransaction, TokenId, AccountId } from "@hashgraph/sdk";
import { loadEnvFile } from "../src/lib/env.mjs";
import { operatorClient, parseKey, hashscan } from "../src/lib/hedera.mjs";
import { readConfig } from "../src/lib/config.mjs";
import { MIRROR } from "../src/lib/audit.mjs";

const USDC = TokenId.fromString("0.0.5449"); // USDC on Hedera testnet: the token setup-identity.mjs publishes
const treasury = readConfig().treasury;

const associated = async () =>
  ((await (await fetch(`${MIRROR}/accounts/${treasury}/tokens?token.id=${USDC}`)).json()).tokens ?? []).length > 0;

if (await associated()) {
  console.log(`Treasury ${treasury} is already associated with USDC ${USDC}`);
} else {
  const { client } = operatorClient();
  client.setMaxAttempts(30);
  const a = loadEnvFile("agents.env");
  const T = parseKey(a.TRADER_KEY), R = parseKey(a.RISK_KEY);
  const tx = await new TokenAssociateTransaction().setAccountId(AccountId.fromString(treasury)).setTokenIds([USDC]).freezeWith(client);
  await tx.sign(T);
  await tx.sign(R);
  const status = (await (await tx.execute(client)).getReceipt(client)).status.toString();
  console.log(`Treasury ${treasury} associated with USDC ${USDC}: ${status}`, hashscan("account", treasury));
  client.close();
}
