// Setup (one-time): associate the treasury with USDC 0.0.5449 on Hedera testnet, so the ENSIP-31 payment preference
// on foureyes.eth ("pays in HBAR or USDC") is true: an HTS token can only be sent to an account associated with it.
// The treasury key is 2 of 3, so two keys sign (trader + risk). Setup tooling: reads agents.env.
import { TokenAssociateTransaction, AccountId, TokenId } from "@hashgraph/sdk";
import { operatorClient, parseKey } from "../src/lib/hedera.mjs";
import { loadEnvFile } from "../src/lib/env.mjs";
import { readConfig } from "../src/lib/config.mjs";

const USDC = "0.0.5449";
const cfg = readConfig();
const { client } = operatorClient();
const k = loadEnvFile("agents.env");
const held = await (await fetch(`https://testnet.mirrornode.hedera.com/api/v1/accounts/${cfg.treasury}/tokens?token.id=${USDC}`)).json();
if (held.tokens?.length) { console.log(`${cfg.treasury} is already associated with ${USDC}`); process.exit(0); }
const tx = await new TokenAssociateTransaction()
  .setAccountId(AccountId.fromString(cfg.treasury))
  .setTokenIds([TokenId.fromString(USDC)])
  .freezeWith(client);
await tx.sign(parseKey(k.TRADER_KEY));
await tx.sign(parseKey(k.RISK_KEY));
const receipt = await (await tx.execute(client)).getReceipt(client);
console.log(`associate ${cfg.treasury} with ${USDC}: ${receipt.status}`);
client.close();
