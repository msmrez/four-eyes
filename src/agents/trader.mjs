// Trader agent (Claude Sonnet 5.5): reads the market and the news, proposes one trade or holds.
import { z } from "zod";
import { structuredCall, loadPrompt } from "./claude.mjs";

export const TRADER_MODEL = "claude-sonnet-5-5";

const TraderDecision = z.object({
  action: z.enum(["buy", "hold"]),
  token: z.enum(["SAUCE", "MOON", "NONE"]),
  percent_of_treasury: z.number(),
  news_ids: z.array(z.string()),
  reasoning: z.string(),
});

// The models see pool prices. The oracle comparison feeds the fixed oracle_price rule instead: on testnet the
// oracle reports the mainnet price, so the raw gap is meaningless to a model and would block sensible trades.
export const withoutOracle = (market) => ({ ...market, tokens: Object.fromEntries(Object.entries(market.tokens).map(([s, t]) => { const { oracle, ...rest } = t; return [s, rest]; })) });

export async function traderDecide({ market: fullMarket, news }) {
  const market = withoutOracle(fullMarket);
  const user = [
    "Market snapshot (values in HBAR):",
    JSON.stringify(market, null, 2),
    "",
    "Today's news items (raw, as fetched):",
    JSON.stringify(news.map(({ id, source, url, headline, body }) => ({ id, source, url, headline, body })), null, 2),
    "",
    "Decide: buy one token (with a size as percent of total treasury value) or hold.",
  ].join("\n");

  const r = await structuredCall({ model: TRADER_MODEL, effort: "medium", system: loadPrompt("trader"), user, schema: TraderDecision });
  if (r.refused) {
    return { action: "hold", token: "NONE", percentOfTreasury: 0, newsIds: [], reasoning: `Model declined (${r.category ?? "no category"}); holding.`, model: r.model };
  }
  const d = r.output;
  const buy = d.action === "buy" && d.token !== "NONE";
  return {
    action: buy ? "buy" : "hold",
    token: buy ? d.token : "NONE",
    percentOfTreasury: buy ? Math.min(Math.max(Math.round(d.percent_of_treasury * 10) / 10, 0), 50) : 0,
    newsIds: d.news_ids,
    reasoning: d.reasoning,
    model: r.model,
    usage: r.usage,
  };
}
