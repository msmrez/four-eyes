// Owner decision on a schedule the risk agent refused. Runs in the owner's own process (src/owner-service.mjs or
// scripts/owner.mjs), holding only the owner key and the cancel key.
import { cancelSchedule, coSign, executionResult, inspectSchedule } from "./chain.mjs";
import { TESTNET, accountEvm } from "./lib/saucerswap.mjs";
import { logEvent } from "./lib/audit.mjs";
import { setup, loadRun, finish } from "./lib/run.mjs";

export async function ownerDecide(scheduleId, decision, note = "") {
  const { client, cfg, keys } = setup("owner");
  try {
    const record = loadRun(scheduleId) ?? { scheduleId, events: [] };
    const audit = (type, data) => logEvent(client, cfg.auditTopic, "owner", keys.owner, { type, schedule_id: scheduleId, ...data });
    if (decision === "reject") {
      // Reject = delete the pending schedule now, so it can never run (not just let it expire).
      const status = await cancelSchedule(client, scheduleId, keys.cancel).catch((e) => `not deleted: ${e.status?.toString() ?? e.message}`);
      await audit("owner_decision", { decision: "reject", schedule_deleted: status === "SUCCESS", note });
      record.owner = { decision: "reject", deleted: status === "SUCCESS", note, at: new Date().toISOString() };
      return finish(record, "rejected_by_owner");
    }
    // The owner overrules the risk agent's judgment (size, news, impact), not the shape of the transaction: approve only
    // a swap that the treasury pays, on the SaucerSwap router, with the output going back to the treasury.
    const s = await inspectSchedule(client, scheduleId);
    const bad = [
      s.executed && "already executed", s.deleted && "deleted", s.payer !== cfg.treasury && "not paid by the treasury",
      s.contract !== TESTNET.router.toString() && "not the SaucerSwap router", !s.swap && "no swap found",
      s.swap && s.swap.recipient !== accountEvm(cfg.treasury).toLowerCase() && "output does not go to the treasury",
      s.swap && s.payableTinybar !== s.swap.amountIn && "attached HBAR differs from the swap amount",
    ].filter(Boolean);
    if (bad.length) throw new Error(`owner will not approve ${scheduleId}: ${bad.join(", ")}. Reject deletes it.`);
    await audit("owner_decision", { decision: "approve", note });
    await coSign(client, scheduleId, keys.owner);
    const result = await executionResult(scheduleId);
    await audit("executed", { signatures: "2 of 2 (trader + owner)", result: result.result, tx: result.transactionId });
    record.owner = { decision: "approve", note, at: new Date().toISOString() };
    record.result = result;
    return finish(record, result.result === "SUCCESS" ? "executed_by_owner" : "failed");
  } finally {
    client.close();
  }
}
