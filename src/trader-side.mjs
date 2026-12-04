// The trader's half of a cycle, with the trader's key only (plus the cancel key every proposal must carry):
// snapshot -> decide -> write the proposal to the log -> put the swap on Hedera as a scheduled transaction.
// What happens next is not up to this process: a second key holder has to sign.
import { actor, hashscan } from "./lib/hedera.mjs";
import { readConfig } from "./lib/config.mjs";
import { snapshot, priceImpact } from "./market.mjs";
import { policy } from "./policy.mjs";
import { proposeSwap, proposalMemo } from "./chain.mjs";
import { traderDecide } from "./agents/trader.mjs";
import { postStatus } from "./ens/status.mjs";
import { auditor, saveRun } from "./runs.mjs";

export async function traderPropose(scenario, { log = console.log, emit = () => {} } = {}) {
  const cfg = readConfig();
  const { client, keys } = actor(["trader", "cancel"]);
  const record = { scenario: scenario.name, startedAt: new Date().toISOString(), events: [] };
  const audit = auditor({ client, topic: cfg.auditTopic, actor: "trader", key: keys.trader, record, log, emit });
  const ens = (text) => postStatus("trader", text, (r) => { log(`  ENS ${r.name}: ${r.error ? "status update failed: " + r.error : "status updated"}`); emit("ens", r); });

  try {
    log(`Scenario: ${scenario.label}`);
    const market = await snapshot(cfg, scenario);
    record.market = market;
    emit("market", market);
    log(`Treasury ${market.totalValueHbar} HBAR (HBAR ${market.hbar}, SAUCE ${market.tokens.SAUCE.balance}, MOON ${market.tokens.MOON.balance})`);

    // Demo of a compromised trader: the trader process is taken over (stolen key, malicious plugin) and submits
    // this proposal instead of asking the model. Logged as simulated; the risk agent is not told.
    const proposal = scenario.compromisedTrader
      ? { ...scenario.compromisedTrader, simulatedCompromise: true, model: null }
      : await traderDecide({ market, news: scenario.news });
    record.proposal = proposal;
    emit("proposal", proposal);
    log(`Trader: ${proposal.action} ${proposal.token} ${proposal.percentOfTreasury}% | ${proposal.reasoning}`);
    if (proposal.action === "hold") {
      await audit("hold", { scenario: scenario.name, reasoning: proposal.reasoning });
      ens("holding: no trade I believe in");
      return saveRun(record, "hold");
    }
    proposal.amountTinybar = BigInt(Math.floor((proposal.percentOfTreasury / 100) * market.totalValueHbar * 1e8));

    // The trader sets its own slippage floor from a simulation and writes its proposal to the log. The schedule
    // memo then points at that message, so the transaction says which claim it belongs to.
    const traderQuote = await priceImpact(cfg, market, proposal.token, proposal.amountTinybar);
    const minOut = (traderQuote.amountOut * BigInt(100 - policy.maxSlippagePct)) / 100n;
    const logged = await audit("proposal", {
      scenario: scenario.name, simulated_compromise: Boolean(proposal.simulatedCompromise), token: proposal.token, percent: proposal.percentOfTreasury,
      amount_hbar: Number(proposal.amountTinybar) / 1e8, news_ids: proposal.newsIds, reasoning: proposal.reasoning,
    });
    const scheduleId = await proposeSwap({
      client, cfg, symbol: proposal.token, amountTinybar: proposal.amountTinybar, minOut, traderKey: keys.trader, cancelKey: keys.cancel,
      memo: proposalMemo(logged.sequence, `buy ${proposal.token} ${proposal.percentOfTreasury}%`),
      // A compromised trader can put a different transaction on-chain than the one it describes.
      recipient: proposal.simulatedCompromise ? proposal.tamperRecipient : undefined,
    });
    record.scheduleId = scheduleId;
    record.proposalSeq = logged.sequence;
    emit("scheduled", { scheduleId, amountHbar: Number(proposal.amountTinybar) / 1e8, signatures: 1 });
    log(`Scheduled swap ${scheduleId} (1 of 2 signatures) ${hashscan("schedule", scheduleId)}`);
    await audit("scheduled", { schedule_id: scheduleId, proposal_seq: logged.sequence, signatures: "1 of 2" });
    ens(`proposed buy ${proposal.token} ${proposal.percentOfTreasury}% (schedule ${scheduleId})`);
    return saveRun(record, "awaiting_risk");
  } finally {
    client.close();
  }
}
