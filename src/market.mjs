// Market snapshot for both agents: treasury balances, live prices from SaucerSwap (router simulation),
// pool liquidity. The 24h change comes from the demo scenario (testnet has no meaningful price history).
import { TokenId } from "@hashgraph/sdk";
import { MIRROR } from "./lib/audit.mjs";
import { TESTNET, encodePath, simulateHbarSwap, accountEvm } from "./lib/saucerswap.mjs";
import { oracleSnapshot } from "./oracle.mjs";

const PROBE_TINYBAR = 1_000_000n; // 0.01 HBAR: small enough that price impact is negligible

const j = async (url) => (await fetch(url)).json();

export async function poolHbarLiquidity(poolId, whbar) {
  const r = await j(`${MIRROR}/accounts/${poolId}/tokens?token.id=${whbar}`);
  return (r.tokens?.[0]?.balance ?? 0) / 1e8;
}

// account: whose balances to value (the treasury by default). Prices are always probed from the Four Eyes
// treasury, which is associated with every listed token; a price does not depend on who asks.
export async function snapshot(cfg, scenario = {}, { account = cfg.treasury } = {}) {
  const treasury = account;
  const hbar = (await j(`${MIRROR}/balances?account.id=${treasury}`)).balances[0].balance / 1e8;
  const held = Object.fromEntries(((await j(`${MIRROR}/accounts/${treasury}/tokens?limit=100`)).tokens ?? []).map((t) => [t.token_id, t.balance]));

  const tokens = {};
  let totalValueHbar = hbar;
  for (const [symbol, t] of Object.entries(cfg.tokens)) {
    const path = encodePath([TESTNET.whbar, TokenId.fromString(t.id)], [t.fee]);
    const out = await simulateHbarSwap(path, PROBE_TINYBAR, accountEvm(cfg.treasury));
    const tokensPerHbar = Number(out) / 10 ** t.decimals / (Number(PROBE_TINYBAR) / 1e8) / (1 - t.fee / 1e6);
    const balance = (held[t.id] ?? 0) / 10 ** t.decimals;
    const priceHbar = 1 / tokensPerHbar;
    tokens[symbol] = {
      tokenId: t.id,
      priceHbar: round(priceHbar, 8),
      tokensPerHbar: round(tokensPerHbar, 4),
      change24hPct: scenario.priceChange24hPct?.[symbol] ?? 0,
      balance: round(balance, 6),
      valueHbar: round(balance * priceHbar, 4),
      poolLiquidityHbar: round(await poolHbarLiquidity(t.pool, cfg.whbar), 2),
    };
    totalValueHbar += balance * priceHbar;
  }
  const oracle = await oracleSnapshot(Object.keys(cfg.tokens)).catch(() => null);
  for (const [symbol, o] of Object.entries(oracle?.tokens ?? {})) {
    if (o) tokens[symbol].oracle = { priceHbar: round(o.priceHbar, 8), ageMin: o.ageMin, deviationPct: round((tokens[symbol].priceHbar / o.priceHbar - 1) * 100, 1) };
  }
  const usd = oracle?.hbarUsd?.price;
  return { at: new Date().toISOString(), treasury, hbar: round(hbar, 4), totalValueHbar: round(totalValueHbar, 4),
    hbarUsd: usd ? round(usd, 5) : null, totalValueUsd: usd ? round(totalValueHbar * usd, 2) : null, tokens };
}

// Price impact of buying `symbol` with `amountTinybar`, from a simulation of the exact router swap.
// from: the EVM address the swap is simulated from (the treasury by default).
export async function priceImpact(cfg, market, symbol, amountTinybar, { from = accountEvm(cfg.treasury) } = {}) {
  const t = cfg.tokens[symbol];
  const path = encodePath([TESTNET.whbar, TokenId.fromString(t.id)], [t.fee]);
  const out = await simulateHbarSwap(path, amountTinybar, from);
  const expected = (Number(amountTinybar) / 1e8) * market.tokens[symbol].tokensPerHbar;
  const got = Number(out) / 10 ** t.decimals;
  return { amountOut: out, impactPct: round((1 - got / expected) * 100, 2) };
}

const round = (x, d) => Math.round(x * 10 ** d) / 10 ** d;
