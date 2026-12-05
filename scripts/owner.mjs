// Usage: node scripts/owner.mjs approve|reject <scheduleId> [note]
import { ownerDecide } from "../src/owner.mjs";

const [decision, scheduleId, ...note] = process.argv.slice(2);
if (!["approve", "reject"].includes(decision) || !scheduleId) {
  console.error("Usage: node scripts/owner.mjs approve|reject <scheduleId> [note]");
  process.exit(1);
}
const record = await ownerDecide(scheduleId, decision, note.join(" "));
console.log(`Outcome: ${record.outcome}`, record.result ?? "");
