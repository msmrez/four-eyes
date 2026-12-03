// Day-1 risk test: a real SaucerSwap V2 swap (HBAR -> SAUCE) from the 2-of-3 treasury,
// proposed as a scheduled transaction signed by the trader, completed by the risk agent.
import {
  AccountId, Hbar, HbarUnit, TokenAssociateTransaction, ContractExecuteTransaction,
  ScheduleCreateTransaction, ScheduleSignTransaction, ScheduleInfoQuery,
} from "@hashgraph/sdk";
import { loadEnvFile } from "../src/lib/env.mjs";
import { operatorClient, parseKey, hashscan } from "../src/lib/hedera.mjs";
import { TESTNET, encodePath, quote, swapHbarForTokenCalldata, accountEvm } from "../src/lib/saucerswap.mjs";

const { client } = operatorClient();
client.setMaxAttempts(30);
const a = loadEnvFile("agents.env");
const T = parseKey(a.TRADER_KEY), R = parseKey(a.RISK_KEY);
const treasury = AccountId.fromString(a.TREASURY_ID);
const mirror = "https://testnet.mirrornode.hedera.com/api/v1";

async function sauceBalance() {
  const j = await (await fetch(`${mirror}/accounts/${treasury}/tokens?token.id=${TESTNET.sauce}`)).json();
  return j.tokens?.[0] ? Number(j.tokens[0].balance) / 1e6 : null;
}

// 1. Associate SAUCE with the treasury (setup, signed directly by two keys).
if ((await sauceBalance()) === null) {
  const tx = await new TokenAssociateTransaction().setAccountId(treasury).setTokenIds([TESTNET.sauce]).freezeWith(client);
  await tx.sign(T); await tx.sign(R);
  const rx = await (await tx.execute(client)).getReceipt(client);
  console.log("Associated SAUCE:", rx.status.toString());
  await new Promise((r) => setTimeout(r, 5000));
}
console.log("SAUCE before:", await sauceBalance());

// 2. Quote 0.5 HBAR -> SAUCE.
const amountIn = 50_000_000n; // 0.5 HBAR in tinybars (WHBAR has 8 decimals)
const path = encodePath([TESTNET.whbar, TESTNET.sauce], [3000]);
const out = await quote(path, amountIn);
const minOut = (out * 98n) / 100n; // 2% slippage
console.log(`Quote: 0.5 HBAR -> ${Number(out) / 1e6} SAUCE (min ${Number(minOut) / 1e6})`);

// 3. Trader proposes: scheduled swap with the treasury as payer (so it is msg.sender and pays the HBAR).
const data = swapHbarForTokenCalldata({ path, recipient: accountEvm(treasury), amountIn, amountOutMinimum: minOut });
const swap = new ContractExecuteTransaction()
  .setContractId(TESTNET.router)
  .setGas(1_000_000)
  .setPayableAmount(Hbar.from(amountIn.toString(), HbarUnit.Tinybar))
  .setFunctionParameters(Buffer.from(data.slice(2), "hex"));

const create = await new ScheduleCreateTransaction()
  .setScheduledTransaction(swap)
  .setPayerAccountId(treasury)
  .setScheduleMemo(`four-eyes day1 swap ${Date.now().toString(36)}`)
  .freezeWith(client);
await create.sign(T);
const scheduleId = (await (await create.execute(client)).getReceipt(client)).scheduleId;
let info = await new ScheduleInfoQuery().setScheduleId(scheduleId).execute(client);
console.log("Proposed:", scheduleId.toString(), "executed after trader only:", info.executed != null);

// 4. Risk agent co-signs.
const sign = await new ScheduleSignTransaction().setScheduleId(scheduleId).freezeWith(client);
await sign.sign(R);
const srx = await (await sign.execute(client)).getReceipt(client);
console.log("Risk agent signed:", srx.status.toString());
info = await new ScheduleInfoQuery().setScheduleId(scheduleId).execute(client);
console.log("Executed:", info.executed != null, "inner tx:", info.scheduledTransactionId?.toString());

// 5. Result from the mirror node.
await new Promise((r) => setTimeout(r, 6000));
const txId = info.scheduledTransactionId.toString().replace("?scheduled", "").replace("@", "-").replace(/\.(\d+)$/, "-$1");
const tj = await (await fetch(`${mirror}/transactions/${txId}?scheduled=true`)).json();
console.log("Inner result:", tj.transactions?.[0]?.result, hashscan("transaction", tj.transactions?.[0]?.consensus_timestamp ?? txId));
console.log("SAUCE after:", await sauceBalance());
console.log(hashscan("schedule", scheduleId));
client.close();
