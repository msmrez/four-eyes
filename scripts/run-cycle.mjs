// Usage: node scripts/run-cycle.mjs normal|attack   (the risk agent must be running: node src/risk-service.mjs)
import { runCycle } from "../src/cycle.mjs";

const scenario = process.argv[2] ?? "normal";
const record = await runCycle(scenario);
console.log(`Outcome: ${record.outcome}${record.scheduleId ? ` (schedule ${record.scheduleId})` : ""}`);
