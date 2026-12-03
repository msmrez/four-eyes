// Day-1 risk test: a treasury with a 2-of-3 threshold key [trader, risk, owner].
// Checks that scheduled transfers run with T+R, T+O and R+O, and never with one key alone.
// Agent keys are created once and stored in ~/.config/foureyes/agents.env (testnet only).
import {
  PrivateKey, KeyList, AccountCreateTransaction, AccountId, Hbar, TransferTransaction,
  ScheduleCreateTransaction, ScheduleSignTransaction, ScheduleInfoQuery, Status,
} from "@hashgraph/sdk";
import { loadEnvFile, saveEnvFile } from "../src/lib/env.mjs";
import { operatorClient, parseKey, hashscan } from "../src/lib/hedera.mjs";

const { client, operatorId } = operatorClient();
client.setMaxAttempts(30);

// 1. Agent keys
let agents = loadEnvFile("agents.env");
if (!agents.TRADER_KEY) {
  agents = {
    TRADER_KEY: PrivateKey.generateECDSA().toStringRaw(),
    RISK_KEY: PrivateKey.generateECDSA().toStringRaw(),
    OWNER_KEY: PrivateKey.generateECDSA().toStringRaw(),
  };
  saveEnvFile("agents.env", agents);
  console.log("Created agent keys in ~/.config/foureyes/agents.env");
}
const T = parseKey(agents.TRADER_KEY);
const R = parseKey(agents.RISK_KEY);
const O = parseKey(agents.OWNER_KEY);

// 2. Treasury account
let treasuryId;
if (agents.TREASURY_ID) {
  treasuryId = AccountId.fromString(agents.TREASURY_ID);
  console.log("Using treasury", treasuryId.toString());
} else {
  const thresholdKey = new KeyList([T.publicKey, R.publicKey, O.publicKey], 2);
  const create = await new AccountCreateTransaction()
    .setKeyWithoutAlias(thresholdKey)
    .setInitialBalance(new Hbar(20))
    .setAccountMemo("Four Eyes treasury (2 of 3)")
    .freezeWith(client);
  // Hedera requires the new account's key to sign the create: 2 of 3 is enough.
  await create.sign(T);
  await create.sign(R);
  const rx = await (await create.execute(client)).getReceipt(client);
  treasuryId = rx.accountId;
  agents.TREASURY_ID = treasuryId.toString();
  saveEnvFile("agents.env", agents);
  console.log("Created treasury", treasuryId.toString(), hashscan("account", treasuryId));
}

// Balance from the mirror node: consensus-node queries are often BUSY on testnet.
const bal = async () => {
  const r = await fetch(`https://testnet.mirrornode.hedera.com/api/v1/balances?account.id=${treasuryId}`);
  const j = await r.json();
  return `${(j.balances?.[0]?.balance ?? 0) / 1e8} HBAR`;
};
console.log("Treasury balance:", await bal());

const run = Date.now().toString(36);
const transfer = () =>
  new TransferTransaction()
    .addHbarTransfer(treasuryId, new Hbar(-0.1))
    .addHbarTransfer(operatorId, new Hbar(0.1));

async function scheduleWith(label, firstKey) {
  const tx = await new ScheduleCreateTransaction()
    .setScheduledTransaction(transfer())
    .setScheduleMemo(`four-eyes day1 ${label} ${run}`)
    .freezeWith(client);
  await tx.sign(firstKey);
  const rx = await (await tx.execute(client)).getReceipt(client);
  return rx.scheduleId;
}

async function sign(scheduleId, key) {
  const tx = await new ScheduleSignTransaction().setScheduleId(scheduleId).freezeWith(client);
  await tx.sign(key);
  const rx = await (await tx.execute(client)).getReceipt(client);
  return rx.status;
}

async function executed(scheduleId) {
  const info = await new ScheduleInfoQuery().setScheduleId(scheduleId).execute(client);
  return info.executed != null;
}

const results = [];
async function pairTest(label, k1, k2) {
  const id = await scheduleWith(label, k1);
  const after1 = await executed(id);
  await sign(id, k2);
  const after2 = await executed(id);
  const ok = !after1 && after2;
  results.push({ test: label, schedule: id.toString(), afterOneKey: after1, afterTwoKeys: after2, ok });
}

await pairTest("T+R", T, R);
await pairTest("T+O", T, O);
await pairTest("R+O", R, O);

// One key alone: schedule stays pending.
{
  const id = await scheduleWith("T only", T);
  const ex = await executed(id);
  results.push({ test: "T only (scheduled)", schedule: id.toString(), afterOneKey: ex, ok: !ex });
}

// One key alone on a direct transfer: the network must refuse it.
{
  let status;
  try {
    const tx = await transfer().freezeWith(client);
    await tx.sign(T);
    status = (await (await tx.execute(client)).getReceipt(client)).status.toString();
  } catch (e) {
    status = e.status?.toString() ?? e.message;
  }
  results.push({ test: "T only (direct)", status, ok: status === Status.InvalidSignature.toString() });
}

console.table(results);
console.log("Treasury balance:", await bal());
console.log(results.every((r) => r.ok) ? "ALL PASS" : "SOME FAILED");
client.close();
