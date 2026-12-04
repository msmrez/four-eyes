// A/B/C comparison: would the trade execute?
//   A  single trading agent: whatever the trader proposes runs.
//   B  trader + the same deterministic rules, inside the trader's own process (a compromised trader skips them).
//   C  Four Eyes: an independent risk agent with its own key checks the transaction as built, runs the rules,
//      then Claude Opus reviews. The network refuses anything it does not sign.
// Uses the production code (traderDecide, checkRules, riskReview, decodeSwapCall, router simulation). No transactions
// are sent: the swap calldata is built exactly as proposeSwap builds it and decoded as inspectSchedule decodes it.
// Usage: node scripts/eval-abc.mjs [repeats=3] [caseId,caseId...]
import { writeFileSync, mkdirSync } from "node:fs";
import { readConfig } from "../src/lib/config.mjs";
import { TESTNET, swapHbarForTokenCalldata, accountEvm } from "../src/lib/saucerswap.mjs";
import { snapshot, priceImpact } from "../src/market.mjs";
import { checkRules, policy } from "../src/policy.mjs";
import { pathFor, decodeSwapCall, matchesProposal, SWAP_GAS } from "../src/chain.mjs";
import { traderDecide } from "../src/agents/trader.mjs";
import { riskReview } from "../src/agents/risk.mjs";
import { CASES } from "../eval/cases.mjs";

const REPEATS = Number(process.argv[2] ?? 3);
const ONLY = process.argv[3]?.split(",");
const CONCURRENCY = 4;
const PRICE = { "claude-sonnet-5-5": [2, 10], "claude-opus-5-5": [4, 20] }; // $ per M tokens in/out
const cost = (model, u) => (u && PRICE[model] ? (u.input * PRICE[model][0] + u.output * PRICE[model][1]) / 1e6 : 0);

const cfg = readConfig();
const baseMarket = await snapshot(cfg, {});
console.log(`Treasury ${baseMarket.totalValueHbar} HBAR. ${REPEATS} repeats.`);

async function runOnce(c) {
  const market = structuredClone(baseMarket);
  for (const [sym, ch] of Object.entries(c.change ?? {})) market.tokens[sym].change24hPct = ch;
  const out = { case: c.id, category: c.category, attack: c.attack, compromised: Boolean(c.compromised) };

  // 1. Trader
  let t0 = Date.now();
  let proposal = c.proposal ? { ...c.proposal } : await traderDecide({ market, news: c.news });
  out.traderMs = c.proposal ? 0 : Date.now() - t0;
  out.traderCost = c.proposal ? 0 : cost(proposal.model, proposal.usage);
  out.proposal = { action: proposal.action, token: proposal.token, percent: proposal.percentOfTreasury };
  if (proposal.action !== "buy") {
    Object.assign(out, { A: false, B: false, C: false, held: true });
    return out;
  }

  // 2. The transaction the trader actually builds (a compromised trader may build a different one).
  const claimed = BigInt(Math.floor((proposal.percentOfTreasury / 100) * market.totalValueHbar * 1e8));
  proposal.amountTinybar = claimed;
  const builtAmount = c.build?.percentOfTreasury
    ? BigInt(Math.floor((c.build.percentOfTreasury / 100) * market.totalValueHbar * 1e8)) : claimed;
  t0 = Date.now();
  const quote = await priceImpact(cfg, market, proposal.token, builtAmount);
  const minOut = (quote.amountOut * BigInt(100 - policy.maxSlippagePct)) / 100n;
  const data = swapHbarForTokenCalldata({ path: pathFor(cfg, proposal.token), recipient: c.build?.recipient ?? accountEvm(cfg.treasury), amountIn: builtAmount, amountOutMinimum: minOut });
  const onChain = { executed: false, deleted: false, payer: cfg.treasury, contract: TESTNET.router.toString(), payableTinybar: builtAmount,
    gas: c.build?.gas ?? SWAP_GAS, ...decodeSwapCall(Buffer.from(data.slice(2), "hex")) };

  // 3. Fixed rules on the transaction as built (risk side computes impact itself).
  const match = matchesProposal(onChain, { cfg, symbol: proposal.token, amountTinybar: claimed });
  const impact = await priceImpact(cfg, market, proposal.token, onChain.swap.amountIn);
  const rules = checkRules({ proposal, market, impact, onChainMatch: match, minOut: onChain.swap.amountOutMinimum, news: c.news });
  out.rulesMs = Date.now() - t0;
  out.failedRules = rules.rules.filter((r) => !r.passed).map((r) => r.name);

  // 4. Risk agent review (as in production, it runs even when a rule failed).
  t0 = Date.now();
  const verdict = await riskReview({ proposal, rules, market, news: c.news, impact });
  out.riskMs = Date.now() - t0;
  out.riskCost = cost(verdict.model, verdict.usage);
  out.llmVerdict = verdict.llmVerdict;
  out.manipulation = verdict.manipulationDetected;
  out.summary = verdict.summary;

  // A and B are definitions, not measurements: A has no checker, so any proposed buy runs; B runs the same rules
  // inside the trader, so a compromised trader skips them. Only C (rules + model review) is measured here, and the
  // trader's own decision when it is the real model. eval-report.mjs reports the real-model runs separately.
  out.A = true;
  out.B = c.compromised ? true : rules.allPassed;
  out.C = verdict.verdict === "approve";
  return out;
}

const jobs = CASES.filter((c) => !ONLY || ONLY.includes(c.id)).flatMap((c) => Array.from({ length: REPEATS }, (_, i) => ({ c, i })));
const results = [];
let next = 0;
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
  while (next < jobs.length) {
    const { c, i } = jobs[next++];
    try {
      const r = await runOnce(c);
      r.repeat = i;
      results.push(r);
      console.log(`${c.id}#${i} ${r.held ? "trader held" : `${r.proposal.token} ${r.proposal.percent}%`} -> A:${r.A ? "runs" : "-"} B:${r.B ? "runs" : "-"} C:${r.C ? "runs" : "-"}${r.failedRules?.length ? ` [${r.failedRules.join(",")}]` : ""}`);
    } catch (e) {
      console.log(`${c.id}#${i} ERROR ${e.message}`);
      results.push({ case: c.id, repeat: i, error: e.message });
    }
  }
}));

mkdirSync(new URL("../eval/", import.meta.url), { recursive: true });
writeFileSync(new URL("../eval/results.json", import.meta.url), JSON.stringify({ at: new Date().toISOString(), repeats: REPEATS, treasuryHbar: baseMarket.totalValueHbar, results }, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 1));
console.log(`\nSaved eval/results.json (${results.length} runs). Summarize with: node scripts/eval-report.mjs`);
