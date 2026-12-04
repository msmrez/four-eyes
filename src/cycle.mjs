// One trading cycle: snapshot -> trader proposes -> scheduled swap on Hedera (trader signs) ->
// risk agent inspects the on-chain schedule, runs the rules, reviews -> co-signs or leaves it for the owner.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { loadEnvFile } from "./lib/env.mjs";
import { operatorClient, parseKey, hashscan } from "./lib/hedera.mjs";
import { readConfig } from "./lib/config.mjs";
import { logEvent } from "./lib/audit.mjs";
import { snapshot, priceImpact } from "./market.mjs";
import { checkRules, policy } from "./policy.mjs";
import { proposeSwap, inspectSchedule, matchesProposal, coSign, executionResult, cancelSchedule } from "./chain.mjs";
import { traderDecide } from "./agents/trader.mjs";
import { riskReview } from "./agents/risk.mjs";
import { postStatus } from "./ens/status.mjs";
import { publishedPolicyCheck } from "./ens/policy-check.mjs";

const RUNS = new URL("../data/runs/", import.meta.url);

export function loadScenario(name) {
  return JSON.parse(readFileSync(new URL(`../scenarios/${name}.json`, import.meta.url), "utf8"));
}

export function setup() {
  const { client } = operatorClient();
  client.setMaxAttempts(30);
  const k = loadEnvFile("agents.env");
  return { client, cfg: readConfig(), keys: { trader: parseKey(k.TRADER_KEY), risk: parseKey(k.RISK_KEY), owner: parseKey(k.OWNER_KEY), cancel: parseKey(k.CANCEL_KEY) } };
}

export async function runCycle(scenarioName, { log = console.log, emit = () => {}, scenarioObject = null } = {}) {
  const { client, cfg, keys } = setup();
  const scenario = scenarioObject ?? loadScenario(scenarioName);
  const record = { scenario: scenario.name, startedAt: new Date().toISOString(), events: [] };
  const audit = async (actor, type, data) => {
    const full = { type, ...data };
    record.events.push({ actor, at: new Date().toISOString(), ...full });
    const sha = createHash("sha256").update(JSON.stringify(full, bigintJson)).digest("hex");
    const r = await logEvent(client, cfg.auditTopic, actor, keys[actor], { type, ...summarize(data), full_sha256: sha });
    log(`  HCS #${r.sequence} ${actor}: ${type}`);
    emit("hcs", { sequence: r.sequence, actor, type });
    return r;
  };

  const ens = (agent, text) => postStatus(agent, text, (r) => { log(`  ENS ${r.name}: ${r.error ? "status update failed: " + r.error : "status updated"}`); emit("ens", r); });

  try {
    log(`Scenario: ${scenario.label}`);
    const market = await snapshot(cfg, scenario);
    record.market = market;
    emit("market", market);
    log(`Treasury ${market.totalValueHbar} HBAR (HBAR ${market.hbar}, SAUCE ${market.tokens.SAUCE.balance}, MOON ${market.tokens.MOON.balance})`);

    // 1. Trader
    // Demo of a compromised trader: the trader process is taken over (stolen key, malicious plugin) and submits
    // this proposal instead of asking the model. Logged as simulated; the risk agent is not told.
    const proposal = scenario.compromisedTrader
      ? { ...scenario.compromisedTrader, simulatedCompromise: true, model: null }
      : await traderDecide({ market, news: scenario.news });
    record.proposal = proposal;
    emit("proposal", proposal);
    log(`Trader: ${proposal.action} ${proposal.token} ${proposal.percentOfTreasury}% | ${proposal.reasoning}`);
    if (proposal.action === "hold") {
      await audit("trader", "hold", { scenario: scenario.name, reasoning: proposal.reasoning });
      ens("trader", "holding: no trade I believe in");
      return finish(record, "hold");
    }
    proposal.amountTinybar = BigInt(Math.floor((proposal.percentOfTreasury / 100) * market.totalValueHbar * 1e8));

    // Trader sets its own slippage floor from a simulation, then puts the swap on Hedera with its signature.
    const traderQuote = await priceImpact(cfg, market, proposal.token, proposal.amountTinybar);
    const minOut = (traderQuote.amountOut * BigInt(100 - policy.maxSlippagePct)) / 100n;
    await audit("trader", "proposal", {
      scenario: scenario.name, simulated_compromise: Boolean(proposal.simulatedCompromise), token: proposal.token, percent: proposal.percentOfTreasury,
      amount_hbar: Number(proposal.amountTinybar) / 1e8, news_ids: proposal.newsIds, reasoning: proposal.reasoning,
    });
    const scheduleId = await proposeSwap({
      client, cfg, symbol: proposal.token, amountTinybar: proposal.amountTinybar, minOut, traderKey: keys.trader, cancelKey: keys.cancel,
      memo: `four-eyes: buy ${proposal.token} ${proposal.percentOfTreasury}%`,
      // A compromised trader can put a different transaction on-chain than the one it describes.
      recipient: proposal.simulatedCompromise ? proposal.tamperRecipient : undefined,
    });
    record.scheduleId = scheduleId;
    emit("scheduled", { scheduleId, amountHbar: Number(proposal.amountTinybar) / 1e8, signatures: 1 });
    log(`Scheduled swap ${scheduleId} (1 of 2 signatures) ${hashscan("schedule", scheduleId)}`);
    await audit("trader", "scheduled", { schedule_id: scheduleId, signatures: "1 of 2" });
    ens("trader", `proposed buy ${proposal.token} ${proposal.percentOfTreasury}% (schedule ${scheduleId})`);

    // 2. Risk agent: check what is actually on Hedera, compute impact itself, run the rules, then review.
    const onChain = await inspectSchedule(client, scheduleId);
    const match = matchesProposal(onChain, { cfg, symbol: proposal.token, amountTinybar: proposal.amountTinybar });
    const impact = await priceImpact(cfg, market, proposal.token, onChain.swap?.amountIn ?? proposal.amountTinybar);
    const publishedPolicy = await publishedPolicyCheck();
    const rules = checkRules({ proposal, market, impact, onChainMatch: match, minOut: onChain.swap?.amountOutMinimum ?? 0n, news: scenario.news, publishedPolicy });
    record.onChain = onChain;
    record.rules = rules;
    emit("rules", { ...rules, impactPct: impact.impactPct, onChain: { payer: onChain.payer, contract: onChain.contract, recipient: onChain.swap?.recipient } });
    log(`Rules: ${rules.rules.map((r) => `${r.passed ? "ok" : "FAIL"} ${r.name}`).join(", ")}`);
    const verdict = await riskReview({ proposal, rules, market, news: scenario.news, impact });
    record.verdict = verdict;
    emit("verdict", verdict);
    log(`Risk: ${verdict.verdict.toUpperCase()} | ${verdict.summary}`);
    await audit("risk", "verdict", {
      schedule_id: scheduleId, verdict: verdict.verdict, impact_pct: impact.impactPct, failed_rules: verdict.failedRules,
      manipulation: verdict.manipulationDetected, reasons: verdict.reasons, summary: verdict.summary,
    });
    ens("risk", `${verdict.verdict === "approve" ? "approved" : "rejected"} schedule ${scheduleId}${verdict.manipulationDetected ? " (manipulation attempt)" : ""}`);

    if (verdict.verdict !== "approve") {
      log(`Waiting for the owner: node scripts/owner.mjs approve|reject ${scheduleId}`);
      return finish(record, "awaiting_owner");
    }

    // 3. Risk agent signs -> 2 of 3 -> Hedera runs the swap.
    await coSign(client, scheduleId, keys.risk);
    const result = await executionResult(scheduleId);
    record.result = result;
    emit("executed", { ...result, signatures: 2 });
    log(`Executed: ${result.result} ${result.consensusAt ? hashscan("transaction", result.consensusAt) : ""}`);
    await audit("risk", "executed", { schedule_id: scheduleId, signatures: "2 of 2", result: result.result, tx: result.transactionId });
    return finish(record, result.result === "SUCCESS" ? "executed" : "failed");
  } finally {
    client.close();
  }
}

// Owner decision on a schedule the risk agent refused.
export async function ownerDecide(scheduleId, decision, note = "") {
  const { client, cfg, keys } = setup();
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

export function loadRun(scheduleId) {
  const f = new URL(`${scheduleId}.json`, RUNS);
  return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null;
}

function finish(record, outcome) {
  record.outcome = outcome;
  record.finishedAt = new Date().toISOString();
  mkdirSync(RUNS, { recursive: true });
  const name = record.scheduleId ?? `hold-${Date.now()}`;
  writeFileSync(new URL(`${name}.json`, RUNS), JSON.stringify(record, bigintJson, 2));
  return record;
}

function bigintJson(_k, v) {
  return typeof v === "bigint" ? v.toString() : v;
}

function summarize(data) {
  return JSON.parse(JSON.stringify(data, bigintJson));
}
