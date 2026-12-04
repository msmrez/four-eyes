// Test: a separate cancel key (held by the owner, NOT on the treasury) as the schedule's admin key.
// 1) Does ScheduleCreate need the admin key's signature? 2) Does the trade stay pending after create?
// 3) Can the cancel key delete a pending schedule?
import { PrivateKey, Hbar, TransferTransaction, ScheduleCreateTransaction, ScheduleDeleteTransaction, ScheduleInfoQuery, AccountId } from "@hashgraph/sdk";
import { loadEnvFile, saveEnvFile } from "../src/lib/env.mjs";
import { operatorClient, parseKey } from "../src/lib/hedera.mjs";

const { client, operatorId } = operatorClient();
client.setMaxAttempts(30);
let a = loadEnvFile("agents.env");
if (!a.CANCEL_KEY) { a = { ...a, CANCEL_KEY: PrivateKey.generateECDSA().toStringRaw() }; saveEnvFile("agents.env", a); console.log("created cancel key"); }
const T = parseKey(a.TRADER_KEY), X = parseKey(a.CANCEL_KEY);
const treasury = AccountId.fromString(a.TREASURY_ID);
const transfer = () => new TransferTransaction().addHbarTransfer(treasury, new Hbar(-0.01)).addHbarTransfer(operatorId, new Hbar(0.01));

async function create(signWithCancel) {
  const tx = await new ScheduleCreateTransaction().setScheduledTransaction(transfer()).setAdminKey(X.publicKey)
    .setScheduleMemo(`cancel-key test ${signWithCancel} ${Date.now()}`).freezeWith(client);
  await tx.sign(T);
  if (signWithCancel) await tx.sign(X);
  try { return (await (await tx.execute(client)).getReceipt(client)).scheduleId.toString(); }
  catch (e) { return "FAILED: " + (e.status?.toString() ?? e.message); }
}
const id1 = await create(false);
console.log("create signed by trader only:", id1);
const id = id1.startsWith("FAILED") ? await create(true) : id1;
if (id1.startsWith("FAILED")) console.log("create signed by trader + cancel key:", id);
const info = await new ScheduleInfoQuery().setScheduleId(id).execute(client);
console.log("executed after create:", info.executed != null, "(must be false)");
const del = await new ScheduleDeleteTransaction().setScheduleId(id).freezeWith(client);
await del.sign(X);
console.log("delete with cancel key:", (await (await del.execute(client)).getReceipt(client)).status.toString());
const info2 = await new ScheduleInfoQuery().setScheduleId(id).execute(client);
console.log("deleted:", info2.deleted != null);
client.close();
