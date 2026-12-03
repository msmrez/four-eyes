// Fixed risk rules, checked in code before the risk agent's model sees anything. A failed rule means reject;
// the model can add reasons to reject but can never approve past a failed rule.
import { readFileSync } from "node:fs";

export const policy = JSON.parse(readFileSync(new URL("../config/policy.json", import.meta.url), "utf8"));

export function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return null; }
}

export function isKnownSource(source) {
  const host = source.includes("/") ? hostOf(source) : source;
  return policy.knownSources.some((k) => host === k || host?.endsWith("." + k));
}

export function checkRules({ proposal, market, impact, onChainMatch, minOut }) {
  const sym = proposal.token;
  const tok = market.tokens[sym];
  const amountHbar = Number(proposal.amountTinybar) / 1e8;
  const rules = [
    rule("allowed_token", policy.allowedTokens.includes(sym), `${sym} ${policy.allowedTokens.includes(sym) ? "is" : "is not"} on the allowed list`),
    rule("size_limit", proposal.percentOfTreasury <= policy.maxTradePct,
      `${proposal.percentOfTreasury}% of treasury (limit ${policy.maxTradePct}%)`),
    rule("price_impact", impact.impactPct <= policy.maxPriceImpactPct,
      `${impact.impactPct}% price impact (limit ${policy.maxPriceImpactPct}%)`),
    rule("pool_liquidity", tok.poolLiquidityHbar >= policy.minPoolLiquidityHbar,
      `pool holds ${tok.poolLiquidityHbar} HBAR (minimum ${policy.minPoolLiquidityHbar})`),
    rule("hbar_reserve", market.hbar - amountHbar >= policy.hbarReserve,
      `${round(market.hbar - amountHbar)} HBAR left after the trade (keep ${policy.hbarReserve} for fees)`),
    rule("slippage_guard", BigInt(minOut) >= (impact.amountOut * BigInt(100 - policy.maxSlippagePct)) / 100n,
      `minimum output is set within ${policy.maxSlippagePct}% of the simulated output`),
    rule("onchain_matches_proposal", onChainMatch.ok,
      onChainMatch.ok ? "the scheduled transaction on Hedera matches the proposal" : onChainMatch.problems.join("; ")),
  ];
  return { allPassed: rules.every((r) => r.passed), rules };
}

const rule = (name, passed, detail) => ({ name, passed: Boolean(passed), detail });
const round = (x) => Math.round(x * 100) / 100;
