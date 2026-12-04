// The risk agent's half of a cycle, with the risk key only. Its one input is a schedule ID. Everything else it
// finds out for itself:
//   - the transaction: decoded from the schedule waiting on Hedera (token, amount, recipient, gas, every call);
//   - the trader's claim: the schedule memo points at the trader's proposal in the public log;
//   - the market, the price impact, the last 24 h of treasury outflow, the policy published on ENS: its own reads.
// Then the fixed rules, then the model review, then it co-signs or refuses.
import { actor, hashscan } from "./lib/hedera.mjs";
import { readConfig } from "./lib/config.mjs";
import { readMessage } from "./lib/audit.mjs";
import { hbarOutflow } from "./lib/mirror.mjs";
import { snapshot, priceImpact } from "./market.mjs";
import { checkRules, policyPatch } from "./policy.mjs";
import { inspectSchedule, checkTransaction, proposalPointer, coSign, executionResult } from "./chain.mjs";
import { riskReview } from "./agents/risk.mjs";
import { postStatus } from "./ens/status.mjs";
import { publishedPolicyCheck } from "./ens/policy-check.mjs";
import { auditor, saveRun, loadScenario } from "./runs.mjs";

const round1 = (x) => Math.round(x * 10) / 10;

// Everything the risk agent touches outside its own process. Tests replace this with fakes.
export function liveIo(cfg) {
  // With its own Hedera account (scripts/setup-risk-account.mjs) the risk agent pays its own fees and this process
  // reads no key but the risk key. Without one, the shared demo operator pays.
  const { client, keys, payer, ownAccount } = actor(["risk"], { ownAccount: cfg.riskAgent?.account });
  return {
    payer, ownAccount,
    inspect: (scheduleId) => inspectSchedule(client, scheduleId),
    readClaim: (sequence) => readMessage(cfg.auditTopic, sequence),
    scenario: (name) => loadScenario(name),
    snapshot: (scenario) => snapshot(cfg, scenario),
    impact: (market, symbol, amountTinybar) => priceImpact(cfg, market, symbol, amountTinybar),
    outflow: () => hbarOutflow(cfg.treasury),
    publishedPolicy: () => publishedPolicyCheck(),
    review: (input) => riskReview(input),
    auditor: (record, log, emit) => auditor({ client, topic: cfg.auditTopic, actor: "risk", key: keys.risk, record, log, emit }),
    coSign: (scheduleId) => coSign(client, scheduleId, keys.risk),
    executionResult: (scheduleId) => executionResult(scheduleId),
    status: (text, onDone) => postStatus("risk", text, onDone),
    save: (record, outcome) => saveRun(record, outcome),
    close: () => client.close(),
  };
}

export async function reviewSchedule(scheduleId, { log = console.log, emit = () => {}, scenarioObject = null, io = null, cfg = readConfig() } = {}) {
  if (!/^0\.0\.\d+$/.test(String(scheduleId))) throw new Error(`"${scheduleId}" is not a schedule ID`);
  const ownIo = !io;
  io ??= liveIo(cfg);
  const record = {
    scheduleId, riskStartedAt: new Date().toISOString(), events: [],
    riskProcess: { pid: process.pid, payer: io.payer, ownAccount: Boolean(io.ownAccount), keys: ["risk"], ...(policyPatch ? { simulatedRulesEdit: policyPatch } : {}) },
  };
  const audit = io.auditor(record, log, emit);
  const ens = (text) => io.status(text, (r) => { log(`  ENS ${r.name}: ${r.error ? "status update failed: " + r.error : "status updated"}`); emit("ens", r); });

  try {
    emit("risk_process", record.riskProcess);
    log(`Risk agent: process ${process.pid}, holds only the risk key, pays from ${io.payer}${io.ownAccount ? " (its own account)" : " (shared demo payer)"}`);
    if (policyPatch) log(`SIMULATED: this risk agent's rules were edited for this run: ${JSON.stringify(policyPatch)}`);

    // 1. What is actually waiting on Hedera.
    const onChain = await io.inspect(scheduleId);
    record.onChain = onChain;
    if (onChain.executed || onChain.deleted) {
      log(`Schedule ${scheduleId} is already ${onChain.executed ? "executed" : "deleted"}: nothing to review.`);
      return { ...record, outcome: "nothing_to_review" };
    }
    const tx = checkTransaction(onChain, { cfg });
    const symbol = tx.symbol;
    const amountTinybar = onChain.swap?.amountIn ?? 0n;
    const amountHbar = Number(amountTinybar) / 1e8;

    // 2. What the trader says it is: the schedule memo names the proposal in the log.
    const sequence = proposalPointer(onChain.memo);
    const message = sequence ? await io.readClaim(sequence) : null;
    const claim = message?.body?.type === "proposal" ? message.body : null;

    // 3. The risk agent's own view of the market (its own feed for the news; in this demo the feed is a scenario file).
    let scenario = scenarioObject;
    if (!scenario && claim?.scenario) { try { scenario = io.scenario(claim.scenario); } catch { scenario = null; } }
    scenario ??= { name: "unknown", news: [] };
    const news = scenario.news ?? [];
    const market = await io.snapshot(scenario);
    record.riskMarket = market;
    const percent = round1((amountHbar / market.totalValueHbar) * 100);
    const impact = symbol
      ? await io.impact(market, symbol, amountTinybar).catch((e) => ({ amountOut: 0n, impactPct: 100, error: e.shortMessage ?? e.message }))
      : { amountOut: 0n, impactPct: 100, error: "the transaction does not buy a listed token" };

    // 4. The story against the transaction. Size and token come from the transaction, never from the story.
    const problems = [...tx.problems];
    if (!claim) problems.push(sequence ? `proposal #${sequence} could not be read from the log` : "the schedule does not point to a proposal in the log");
    else {
      const said = Number(claim.amount_hbar);
      const saidTinybar = Number.isFinite(said) ? BigInt(Math.round(said * 1e8)) : -1n;
      if (claim.token !== symbol) problems.push(`proposal says ${claim.token}, the transaction buys ${symbol ?? "something else"}`);
      if (saidTinybar !== amountTinybar) problems.push(`amount is ${amountHbar} HBAR, proposal says ${claim.amount_hbar} HBAR`);
      if (!(Math.abs(Number(claim.percent) - percent) <= Math.max(0.5, percent * 0.1))) problems.push(`proposal says ${claim.percent}% of the treasury, the transaction is ${percent}%`);
    }
    const proposal = {
      action: "buy", token: symbol ?? "UNKNOWN", percentOfTreasury: percent, amountTinybar,
      newsIds: Array.isArray(claim?.news_ids) ? claim.news_ids.map(String) : [],
      reasoning: claim?.reasoning ?? "(no proposal could be read from the log)",
    };
    record.derived = { token: symbol, percent, amountHbar, proposalSeq: sequence, claimed: claim ? { token: claim.token, percent: claim.percent, amountHbar: claim.amount_hbar } : null };

    // 5. Fixed rules, with two more live reads: the last 24 h of outflow and the policy published on ENS.
    const [publishedPolicy, dailyOutflow] = await Promise.all([
      io.publishedPolicy(),
      io.outflow().then((o) => ({ ok: true, ...o }), (e) => ({ ok: false, error: e.shortMessage ?? e.message })),
    ]);
    const rules = checkRules({
      proposal, market, impact, onChainMatch: { ok: problems.length === 0, problems }, minOut: onChain.swap?.amountOutMinimum ?? 0n,
      news, publishedPolicy, dailyOutflow,
    });
    record.rules = rules;
    emit("rules", { ...rules, impactPct: impact.impactPct, onChain: { payer: onChain.payer, contract: onChain.contract, recipient: onChain.swap?.recipient }, derived: record.derived, process: record.riskProcess });
    log(`From the chain: buy ${symbol ?? "?"} with ${amountHbar} HBAR (${percent}% of the treasury)`);
    log(`Rules: ${rules.rules.map((r) => `${r.passed ? "ok" : "FAIL"} ${r.name}`).join(", ")}`);

    // 6. Model review. It can add reasons to reject; it can never approve past a failed rule.
    const verdict = await io.review({ proposal, rules, market, news, impact });
    record.verdict = verdict;
    emit("verdict", verdict);
    log(`Risk: ${verdict.verdict.toUpperCase()} | ${verdict.summary}`);
    await audit("verdict", {
      schedule_id: scheduleId, verdict: verdict.verdict, impact_pct: impact.impactPct, failed_rules: verdict.failedRules,
      manipulation: verdict.manipulationDetected, reasons: verdict.reasons, summary: verdict.summary,
      ...(policyPatch ? { simulated_rules_edit: true } : {}),
    });
    ens(`${verdict.verdict === "approve" ? "approved" : "rejected"} schedule ${scheduleId}${verdict.manipulationDetected ? " (manipulation attempt)" : ""}`);

    if (verdict.verdict !== "approve") {
      log(`Waiting for the owner: node scripts/owner.mjs approve|reject ${scheduleId}`);
      return io.save(record, "awaiting_owner");
    }
    // The signature is the one thing that cannot be taken back, so the condition is checked here again, in the
    // process that holds the key, and not only where the verdict was put together.
    if (!rules.allPassed) throw new Error("refusing to sign: a fixed rule failed");

    // 7. Sign -> 2 of 3 -> Hedera runs the swap.
    await io.coSign(scheduleId);
    const result = await io.executionResult(scheduleId);
    record.result = result;
    emit("executed", { ...result, signatures: 2 });
    log(`Executed: ${result.result} ${result.consensusAt ? hashscan("transaction", result.consensusAt) : ""}`);
    await audit("executed", { schedule_id: scheduleId, signatures: "2 of 2", result: result.result, tx: result.transactionId });
    return io.save(record, result.result === "SUCCESS" ? "executed" : "failed");
  } finally {
    if (ownIo) io.close();
  }
}
