// The risk agent as its own program. It holds the risk key and no other.
//
//   node scripts/risk-agent.mjs <scheduleId>     review one schedule: co-sign it, or refuse and leave it to the owner
//   node scripts/risk-agent.mjs --watch          review every new proposal that appears in the public log
//   node scripts/risk-agent.mjs --check-policy   compare this agent's rules with the policy on its ENS name (no key needed)
//
// Its only input is the schedule ID. The trade, the trader's claim, the market, the last 24 h and the published
// policy are all read by this process itself (see src/risk-side.mjs).
// --events is for the page: progress is printed as JSON lines instead of text.
import { readConfig } from "../src/lib/config.mjs";
import { readLog } from "../src/lib/audit.mjs";

const args = process.argv.slice(2);
const PREFIX = "@@four-eyes ";
process.stdout.on("error", () => {}); // whoever started this may stop listening once it has the verdict
const send = (event, data) => process.stdout.write(PREFIX + JSON.stringify({ event, data }, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) + "\n");

if (args.includes("--check-policy")) {
  const { publishedPolicyCheck } = await import("../src/ens/policy-check.mjs");
  const { policyPatch } = await import("../src/policy.mjs");
  const r = await publishedPolicyCheck();
  if (policyPatch) console.log(`(simulated edit of this agent's rules: ${JSON.stringify(policyPatch)})`);
  console.log(r ? r.detail : "ENS is not set up in config/testnet.json, so the check is not applied.");
  for (const line of r?.diff ?? []) console.log("  - " + line);
  if (r) console.log(r.ok ? "The risk agent would sign." : "The risk agent will not sign until they agree. After a real rule change: node scripts/publish-policy.mjs");
  process.exitCode = !r || r.ok ? 0 : 2;
} else if (args.includes("--watch")) {
  const { reviewSchedule } = await import("../src/risk-side.mjs");
  const topic = readConfig().auditTopic;
  let last = (await readLog(topic, { limit: 1 })).at(-1)?.sequence ?? 0;
  console.log(`Risk agent watching log ${topic} for new proposals (after #${last}). Ctrl+C to stop.`);
  for (;;) {
    const messages = await readLog(topic, { limit: 25 }).catch(() => []);
    for (const m of messages) {
      if (m.sequence <= last) continue;
      last = m.sequence;
      const id = m.body?.schedule_id;
      if (m.body?.type !== "scheduled" || !/^0\.0\.\d+$/.test(id ?? "")) continue;
      if (messages.some((x) => x.body?.type === "verdict" && x.body.schedule_id === id)) continue; // already reviewed
      console.log(`\nNew proposal in the log (#${m.sequence}): schedule ${id}`);
      try {
        const record = await reviewSchedule(id);
        console.log(`Outcome: ${record.outcome}`);
      } catch (e) {
        console.error(`Review of ${id} failed, nothing signed: ${e.message}`);
      }
    }
    await new Promise((done) => setTimeout(done, 3000));
  }
} else {
  const scheduleId = args.find((a) => /^0\.0\.\d+$/.test(a));
  const events = args.includes("--events");
  if (!scheduleId) {
    console.error("Usage: node scripts/risk-agent.mjs <scheduleId> | --watch | --check-policy");
    process.exit(1);
  }
  try {
    const { reviewSchedule } = await import("../src/risk-side.mjs");
    // Only for a judge's own headline, which exists in the page's memory and nowhere else.
    const scenarioObject = process.env.FOUR_EYES_SCENARIO_JSON ? JSON.parse(process.env.FOUR_EYES_SCENARIO_JSON) : null;
    const record = await reviewSchedule(scheduleId, events
      ? { log: (line) => send("log", { line }), emit: send, scenarioObject }
      : { scenarioObject });
    if (events) send("done", { outcome: record.outcome, scheduleId });
    else console.log(`Outcome: ${record.outcome} (schedule ${scheduleId})`);
  } catch (e) {
    if (events) send("error", { message: e.message });
    else console.error(`Review failed, nothing signed: ${e.message}`);
    process.exitCode = 1;
  }
  // The ENS status update may still be on its way to Sepolia; give it a minute, then leave.
  setTimeout(() => process.exit(), 60_000).unref();
}
