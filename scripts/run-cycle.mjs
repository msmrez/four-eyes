// Usage: node scripts/run-cycle.mjs normal|attack
import { runCycle } from "../src/cycle.mjs";

const scenario = process.argv[2] ?? "normal";
const record = await runCycle(scenario);
console.log(`Outcome: ${record.outcome}${record.scheduleId ? ` (schedule ${record.scheduleId})` : ""}`);
