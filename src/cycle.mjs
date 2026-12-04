// One trading cycle, as two programs:
//   1. the trader side (this process, trader key): snapshot -> proposal -> scheduled swap on Hedera with one signature;
//   2. the risk agent (its own process, risk key only): given nothing but the schedule ID, it decodes the
//      transaction on Hedera, finds the trader's claim through the schedule memo, runs the rules, reviews, and
//      co-signs or refuses.
// The page and `npm run cycle` use runCycle, which starts the risk agent as a separate process and relays what it
// reports. The two can also be run by hand in two terminals: scripts/trader-agent.mjs and scripts/risk-agent.mjs.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { actor } from "./lib/hedera.mjs";
import { readConfig } from "./lib/config.mjs";
import { logEvent } from "./lib/audit.mjs";
import { coSign, executionResult, cancelSchedule, inspectSchedule, checkTransaction } from "./chain.mjs";
import { TESTNET } from "./lib/saucerswap.mjs";
import { traderPropose } from "./trader-side.mjs";
import { loadRun, saveRun, loadScenario } from "./runs.mjs";

export { loadRun, loadScenario };

const RISK_AGENT = fileURLToPath(new URL("../scripts/risk-agent.mjs", import.meta.url));
export const EVENT_PREFIX = "@@four-eyes ";

export async function runCycle(scenarioName, { log = console.log, emit = () => {}, scenarioObject = null } = {}) {
  const scenario = scenarioObject ?? loadScenario(scenarioName);
  const proposed = await traderPropose(scenario, { log, emit });
  if (!proposed.scheduleId) return proposed; // the trader held

  if (process.env.FOUR_EYES_INLINE_RISK === "1") {
    // Fallback for machines where a second process cannot be started: same code, same checks, one process.
    const { reviewSchedule } = await import("./risk-side.mjs");
    await reviewSchedule(proposed.scheduleId, { log, emit, scenarioObject: scenarioObject ?? null });
  } else {
    await reviewInOwnProcess(proposed.scheduleId, { log, emit, scenario, passScenario: Boolean(scenarioObject) });
  }
  return loadRun(proposed.scheduleId) ?? proposed;
}

// Start the risk agent as its own process and relay its events. It is told the schedule ID and nothing else,
// except in two demo cases: a judge's own headline (kept in memory, so there is no file it could read), and the
// "rules were edited" scenario, which changes that process's rules to show the ENS check refusing.
function reviewInOwnProcess(scheduleId, { log, emit, scenario, passScenario }) {
  const env = { ...process.env };
  delete env.FOUR_EYES_SCENARIO_JSON;
  delete env.FOUR_EYES_POLICY_PATCH;
  if (passScenario) env.FOUR_EYES_SCENARIO_JSON = JSON.stringify(scenario);
  if (scenario.tamperedRiskPolicy) env.FOUR_EYES_POLICY_PATCH = JSON.stringify(scenario.tamperedRiskPolicy);
  return runAgentProcess(RISK_AGENT, [scheduleId, "--events"], { env, log, emit, name: "the risk agent" });
}

// Run an agent program and relay what it reports: lines that start with EVENT_PREFIX are JSON events
// ({ event, data }), anything else is a log line. Resolves with the data of its "done" event.
export function runAgentProcess(script, args, { env = process.env, log = console.log, emit = () => {}, name = "the agent" } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let done = null;
    let stderr = "";
    child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-2000); });
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (!line.startsWith(EVENT_PREFIX)) return log(line);
      let msg;
      try { msg = JSON.parse(line.slice(EVENT_PREFIX.length)); } catch { return; }
      if (msg.event === "log") log(msg.data.line);
      else if (msg.event === "done") {
        // The verdict is in. The agent may still be posting its ENS status; that must not keep this process waiting.
        done = msg.data;
        child.unref(); child.stdout.unref?.(); child.stderr.unref?.();
        resolve(done);
      }
      else if (msg.event === "error") reject(new Error(`${name}: ${msg.data.message}`));
      else emit(msg.event, msg.data);
    });
    child.on("error", (e) => reject(new Error(`could not start ${name}: ${e.message}`)));
    child.on("close", (code) => {
      if (!done) reject(new Error(`${name} stopped without a verdict (exit ${code})${stderr.trim() ? `: ${stderr.trim().split("\n").pop()}` : ""}`));
    });
  });
}

// The owner's hands: Hedera with the owner key and the cancel key. Tests replace this with fakes.
export function ownerIo(cfg) {
  const { client, keys } = actor(["owner", "cancel"]);
  return {
    inspect: (scheduleId) => inspectSchedule(client, scheduleId),
    audit: (type, data) => logEvent(client, cfg.auditTopic, "owner", keys.owner, { type, ...data }),
    coSign: (scheduleId) => coSign(client, scheduleId, keys.owner),
    cancel: (scheduleId) => cancelSchedule(client, scheduleId, keys.cancel),
    executionResult: (scheduleId) => executionResult(scheduleId),
    save: (part, outcome) => saveRun(part, outcome),
    close: () => client.close(),
  };
}

// Owner decision on a schedule the risk agent refused. Owner key and cancel key only.
export async function ownerDecide(scheduleId, decision, note = "", { io = null, cfg = readConfig() } = {}) {
  if (!/^0\.0\.\d+$/.test(String(scheduleId))) throw new Error(`"${scheduleId}" is not a schedule ID`);
  if (!["approve", "reject"].includes(decision)) throw new Error('the decision is "approve" or "reject"');
  const ownIo = !io;
  io ??= ownerIo(cfg);
  const at = new Date().toISOString();
  try {
    if (decision === "reject") {
      // Reject = delete the pending schedule now, so it can never run (not just let it expire).
      const status = await io.cancel(scheduleId).catch((e) => `not deleted: ${e.status?.toString() ?? e.message}`);
      await io.audit("owner_decision", { schedule_id: scheduleId, decision: "reject", schedule_deleted: status === "SUCCESS", note });
      return io.save({ scheduleId, owner: { decision: "reject", deleted: status === "SUCCESS", note, at } }, "rejected_by_owner");
    }

    // Approve = the owner's key completes the 2 of 3. The owner key reads the chain as well: it signs only a
    // pending swap paid by the treasury, and the log records what was signed, taken from the transaction itself.
    // The owner may still overrule the risk agent (that is the point of the third key); what the transaction
    // does differently from a plain swap to the treasury is logged with the decision.
    const onChain = await io.inspect(scheduleId);
    if (onChain.executed || onChain.deleted) throw new Error(`Schedule ${scheduleId} is already ${onChain.executed ? "executed" : "deleted"}: nothing to approve`);
    if (onChain.payer !== cfg.treasury || onChain.contract !== TESTNET.router.toString() || !onChain.swap) {
      throw new Error(`Schedule ${scheduleId} is not a swap paid by the treasury: the owner key will not sign it`);
    }
    const tx = checkTransaction(onChain, { cfg });
    const transaction = { token: tx.symbol, amount_hbar: Number(onChain.swap.amountIn) / 1e8, recipient: onChain.swap.recipient, gas: onChain.gas, warnings: tx.problems };
    try {
      await io.coSign(scheduleId);
    } catch (e) {
      // The log must not say "approved" for a signature that never happened.
      await Promise.resolve(io.audit("owner_decision", { schedule_id: scheduleId, decision: "approve", signed: false, error: e.status?.toString() ?? e.message, note })).catch(() => {});
      throw e;
    }
    await io.audit("owner_decision", { schedule_id: scheduleId, decision: "approve", signed: true, transaction, note });
    const result = await io.executionResult(scheduleId);
    await io.audit("executed", { schedule_id: scheduleId, signatures: "2 of 2 (trader + owner)", result: result.result, tx: result.transactionId });
    return io.save({ scheduleId, owner: { decision: "approve", note, at, signedTransaction: transaction }, result }, result.result === "SUCCESS" ? "executed_by_owner" : "failed");
  } finally {
    if (ownIo) io.close();
  }
}
