// The trader as its own program. It holds the trader key (and the cancel key each proposal must carry).
// Usage: node scripts/trader-agent.mjs normal|attack|attack-compromised|attack-tamper
// It writes its proposal to the log and puts the swap on Hedera with one signature. Then it is done: the swap
// can only run if the risk agent (scripts/risk-agent.mjs) or the owner signs.
import { traderPropose } from "../src/trader-side.mjs";
import { loadScenario } from "../src/runs.mjs";

const record = await traderPropose(loadScenario(process.argv[2] ?? "normal"));
if (record.scheduleId) {
  console.log(`\nProposed as schedule ${record.scheduleId}. With one signature it cannot run.`);
  console.log(`In another terminal: node scripts/risk-agent.mjs ${record.scheduleId}   (or keep "node scripts/risk-agent.mjs --watch" running)`);
} else {
  console.log("\nThe trader held. Nothing to review.");
}
