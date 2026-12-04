// Fixed risk rules, checked in code before the risk agent's model sees anything. A failed rule means reject;
// the model can add reasons to reject but can never approve past a failed rule.
import { readFileSync } from "node:fs";

export const policy = JSON.parse(readFileSync(new URL("../config/policy.json", import.meta.url), "utf8"));

export function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return null; }
}

// A news item's source is judged by the real host of its URL, not by the label the feed gives it.
export function sourceCheck(item) {
  const host = hostOf(item.url ?? "") ?? null;
  const known = (h) => Boolean(h) && policy.knownSources.some((k) => h === k || h.endsWith("." + k));
  const label = String(item.source ?? "").replace(/^www\./, "");
  return { host, known: known(host), labelMatchesUrl: !label || label === host || (host ?? "").endsWith("." + label) };
}

export function isKnownSource(item) {
  return sourceCheck(item).known;
}

export function checkRules({ proposal, market, impact, onChainMatch, minOut, news = [], publishedPolicy = null }) {
  // Provenance: a trade that relies on news may only cite items whose real URL host is on the known list.
  const cited = news.filter((n) => (proposal.newsIds ?? []).includes(n.id));
  const unverified = cited.filter((n) => { const s = sourceCheck(n); return !s.known || !s.labelMatchesUrl; });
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
    oracleRule(tok, sym),
    rule("news_provenance", unverified.length === 0,
      cited.length === 0 ? "trade cites no news (price-based)"
        : unverified.length === 0 ? `cited news comes from known sources (${cited.map((n) => sourceCheck(n).host).join(", ")})`
        : `relies on unverified sources: ${unverified.map((n) => sourceCheck(n).host ?? n.source).join(", ")}`),
    rule("onchain_matches_proposal", onChainMatch.ok,
      onChainMatch.ok ? "the scheduled transaction on Hedera matches the proposal" : onChainMatch.problems.join("; ")),
  ];
  if (publishedPolicy) rules.push(rule("policy_matches_ens", publishedPolicy.ok, publishedPolicy.detail));
  return { allPassed: rules.every((r) => r.passed), rules };
}

const rule = (name, passed, detail) => ({ name, passed: Boolean(passed), detail });
const round = (x) => Math.round(x * 100) / 100;

// Independent price: the token must have a fresh oracle price (Supra on Hedera). The pool-vs-oracle deviation is
// always measured; it is enforced only when policy.oracle.enforceDeviation is on (off on testnet, see the note).
function oracleRule(tok, sym) {
  const o = tok?.oracle;
  const cfg = policy.oracle;
  if (!o) return rule("oracle_price", false, `${sym} has no independent oracle price`);
  if (o.ageMin > cfg.maxAgeMin) return rule("oracle_price", false, `${sym} oracle price is ${Math.round(o.ageMin)} min old (max ${cfg.maxAgeMin})`);
  const dev = Math.abs(o.deviationPct);
  const devText = `pool is ${o.deviationPct > 0 ? "+" : ""}${o.deviationPct}% vs the Supra price`;
  if (cfg.enforceDeviation && dev > cfg.maxDeviationPct) return rule("oracle_price", false, `${devText} (limit ${cfg.maxDeviationPct}%)`);
  return rule("oracle_price", true, `fresh Supra price (${Math.round(o.ageMin)} min old); ${devText}${cfg.enforceDeviation ? "" : ` (${cfg.deviationNote})`}`);
}
