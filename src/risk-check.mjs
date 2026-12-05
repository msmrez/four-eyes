// Risk agent (runs in its own process, src/risk-service.mjs, holding only the risk key).
// Inputs from the trader: the schedule ID, what the trader claims it proposed, and the news it cited.
// Everything else the risk agent reads itself: the treasury from the mirror node, the scheduled transaction from
// Hedera, the price impact from the router, the oracle, and the policy published on its ENS name.
import { snapshot, priceImpact } from "./market.mjs";
import { checkRules } from "./policy.mjs";
import { inspectSchedule, matchesProposal, coSign, executionResult } from "./chain.mjs";
import { riskReview } from "./agents/risk.mjs";
import { postStatus } from "./ens/status.mjs";
import { publishedPolicyCheck } from "./ens/policy-check.mjs";
import { setup, makeAudit } from "./lib/run.mjs";
import { hashscan } from "./lib/hedera.mjs";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";

// One review per schedule: a trader cannot resubmit until the model happens to say yes.
const REVIEWED = new URL("../data/risk-reviewed.json", import.meta.url);
const reviewed = new Set(existsSync(REVIEWED) ? JSON.parse(readFileSync(REVIEWED, "utf8")) : []);
const markReviewed = (id) => { reviewed.add(id); mkdirSync(new URL("../data/", import.meta.url), { recursive: true }); writeFileSync(REVIEWED, JSON.stringify([...reviewed])); };
const round2 = (x) => Math.round(x * 100) / 100;

export async function riskCheck({ scheduleId, proposal: claimed, world }, { log = console.log, emit = () => {} } = {}) {
  if (!/^0\.0\.\d+$/.test(String(scheduleId))) throw new Error("bad schedule id");
  if (reviewed.has(scheduleId)) throw new Error(`schedule ${scheduleId} was already reviewed; one review per schedule`);
  markReviewed(scheduleId);
  const { client, cfg, keys } = setup("risk");
  const review = { events: [] };
  const audit = makeAudit({ client, cfg, keys, record: review, log, emit });
  const ens = (text) => postStatus("risk", text, (r) => { log(`  ENS ${r.name}: ${r.error ? "status update failed: " + r.error : "status updated"}`); emit("ens", r); });
  try {
    const news = Array.isArray(world?.news) ? world.news : [];
    const market = await snapshot(cfg, world ?? {});
    const onChain = await inspectSchedule(client, scheduleId);
    // Size comes from the transaction on Hedera and the risk agent's own treasury snapshot, never from the claim.
    // The claim only has to agree with it (onchain_matches_proposal).
    const claimedAmount = /^\d+$/.test(String(claimed?.amountTinybar)) ? BigInt(claimed.amountTinybar) : -1n;
    const amountIn = onChain.swap?.amountIn ?? null;
    const proposal = {
      action: "buy", token: String(claimed?.token ?? ""), newsIds: Array.isArray(claimed?.newsIds) ? claimed.newsIds.map(String) : [],
      reasoning: String(claimed?.reasoning ?? ""),
      amountTinybar: amountIn ?? claimedAmount,
      percentOfTreasury: amountIn != null && market.totalValueHbar > 0 ? round2((Number(amountIn) / 1e8 / market.totalValueHbar) * 100) : 100,
      claimedPercent: Number(claimed?.percentOfTreasury),
    };
    const match = matchesProposal(onChain, { cfg, symbol: proposal.token, amountTinybar: claimedAmount });
    if (!(Math.abs(proposal.claimedPercent - proposal.percentOfTreasury) <= 0.5)) {
      match.ok = false;
      match.problems.push(`on-chain size is ${proposal.percentOfTreasury}% of the treasury, proposal says ${claimed?.percentOfTreasury}%`);
    }
    const impact = await priceImpact(cfg, market, proposal.token, onChain.swap?.amountIn ?? proposal.amountTinybar);
    const publishedPolicy = await publishedPolicyCheck();
    const rules = checkRules({ proposal, market, impact, onChainMatch: match, minOut: onChain.swap?.amountOutMinimum ?? 0n, news, publishedPolicy });
    review.onChain = onChain;
    review.rules = rules;
    emit("rules", { ...rules, impactPct: impact.impactPct, onChain: { payer: onChain.payer, contract: onChain.contract, recipient: onChain.swap?.recipient } });
    log(`Rules: ${rules.rules.map((r) => `${r.passed ? "ok" : "FAIL"} ${r.name}`).join(", ")}`);
    const verdict = await riskReview({ proposal, rules, market, news, impact });
    review.verdict = verdict;
    emit("verdict", verdict);
    log(`Risk: ${verdict.verdict.toUpperCase()} | ${verdict.summary}`);
    await audit("risk", "verdict", {
      schedule_id: scheduleId, verdict: verdict.verdict, impact_pct: impact.impactPct, failed_rules: verdict.failedRules,
      manipulation: verdict.manipulationDetected, reasons: verdict.reasons, summary: verdict.summary,
    });
    ens(`${verdict.verdict === "approve" ? "approved" : "rejected"} schedule ${scheduleId}${verdict.manipulationDetected ? " (manipulation attempt)" : ""}`);
    if (verdict.verdict !== "approve") return { ...review, outcome: "awaiting_owner" };

    // Risk agent signs -> 2 of 3 -> Hedera runs the swap.
    await coSign(client, scheduleId, keys.risk);
    const result = await executionResult(scheduleId);
    review.result = result;
    emit("executed", { ...result, signatures: 2 });
    log(`Executed: ${result.result} ${result.consensusAt ? hashscan("transaction", result.consensusAt) : ""}`);
    await audit("risk", "executed", { schedule_id: scheduleId, signatures: "2 of 2", result: result.result, tx: result.transactionId });
    return { ...review, outcome: result.result === "SUCCESS" ? "executed" : "failed" };
  } finally {
    client.close();
  }
}
