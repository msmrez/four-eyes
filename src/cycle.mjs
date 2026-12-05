// Trader process (holds only the trader key and the cancel key): snapshot -> trader proposes -> scheduled swap on
// Hedera (trader signs) -> asks the risk agent to check it. The risk agent is a separate process with its own key
// (src/risk-service.mjs); it reads the schedule from Hedera itself and co-signs or leaves it for the owner.
import { readFileSync } from "node:fs";
import { hashscan } from "./lib/hedera.mjs";
import { snapshot, priceImpact } from "./market.mjs";
import { policy } from "./policy.mjs";
import { proposeSwap } from "./chain.mjs";
import { traderDecide } from "./agents/trader.mjs";
import { postStatus } from "./ens/status.mjs";
import { setup, makeAudit, finish, bigintJson } from "./lib/run.mjs";

export const RISK_URL = process.env.RISK_URL ?? "http://127.0.0.1:8788";

export function loadScenario(name) {
  return JSON.parse(readFileSync(new URL(`../scenarios/${name}.json`, import.meta.url), "utf8"));
}

export async function runCycle(scenarioName, { log = console.log, emit = () => {}, scenarioObject = null } = {}) {
  const { client, cfg, keys } = setup("trader");
  const scenario = scenarioObject ?? loadScenario(scenarioName);
  const record = { scenario: scenario.name, startedAt: new Date().toISOString(), events: [] };
  const audit = makeAudit({ client, cfg, keys, record, log, emit });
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

    // 2. Hand over to the risk agent, a separate process with its own key. Only the schedule ID, the claimed proposal
    // and the cited news cross over; if the risk process is down or errors, the trade waits with 1 signature.
    const world = { name: scenario.name, priceChange24hPct: scenario.priceChange24hPct, news: scenario.news };
    let review;
    try {
      const claim = { token: proposal.token, percentOfTreasury: proposal.percentOfTreasury, amountTinybar: proposal.amountTinybar, newsIds: proposal.newsIds, reasoning: proposal.reasoning };
      review = await requestReview({ scheduleId, proposal: claim, world }, { log, emit });
    } catch (e) {
      log(`Risk agent unavailable: ${e.message}. The trade waits with 1 signature.`);
      return finish(record, "awaiting_owner");
    }
    Object.assign(record, { onChain: review.onChain, rules: review.rules, verdict: review.verdict, result: review.result });
    record.events.push(...review.events);
    if (review.outcome === "awaiting_owner") log(`Waiting for the owner (approve or reject on the page, or node scripts/owner.mjs approve|reject ${scheduleId})`);
    return finish(record, review.outcome);
  } finally {
    client.close();
  }
}

// POST to the risk process; it streams newline-delimited JSON: log lines, UI events, then its review.
async function requestReview(body, { log, emit }) {
  let res;
  try {
    res = await fetch(`${RISK_URL}/review`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body, bigintJson) });
  } catch (e) {
    throw new Error(`not reachable at ${RISK_URL} (start everything with npm start)`);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const dec = new TextDecoder();
  let buf = "", review = null;
  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true });
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      const m = JSON.parse(line);
      if (m.kind === "log") log(m.line);
      else if (m.kind === "emit") emit(m.event, m.data);
      else if (m.kind === "review") review = m.review;
      else if (m.kind === "error") throw new Error(m.message);
    }
  }
  if (!review) throw new Error("closed without a verdict");
  return review;
}
