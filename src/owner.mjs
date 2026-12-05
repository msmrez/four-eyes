// Owner decision on a schedule the risk agent refused. Runs in the owner's own process (src/owner-service.mjs or
// scripts/owner.mjs), holding only the owner key and the cancel key.
import { cancelSchedule, coSign, executionResult } from "./chain.mjs";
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
