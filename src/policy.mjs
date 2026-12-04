// Fixed risk rules, checked in code before the risk agent's model sees anything. A failed rule means reject;
// the model can add reasons to reject but can never approve past a failed rule.
import { readFileSync } from "node:fs";

const filePolicy = JSON.parse(readFileSync(new URL("../config/policy.json", import.meta.url), "utf8"));

// Demo only. FOUR_EYES_POLICY_PATCH='{"maxTradePct":50}' changes this process's rules without touching the file, to
// show what happens when someone edits a risk agent's rules: they stop matching the policy published on its ENS
// name, and the agent refuses to sign (rule policy_matches_ens). A run with a patch is marked as simulated.
export const policyPatch = (() => {
  const raw = process.env.FOUR_EYES_POLICY_PATCH;
  if (!raw) return null;
  const patch = JSON.parse(raw);
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("FOUR_EYES_POLICY_PATCH must be a JSON object");
  return patch;
})();
export const policy = policyPatch ? { ...filePolicy, ...policyPatch } : filePolicy;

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

// dailyOutflow: what left the treasury in the last 24 h, read from the mirror node ({ ok, outHbar } or { ok: false,
// error }). publishedPolicy: the comparison with the policy on ENS. Both are live reads; when one is not passed
// (the offline evaluation), its rule is not applied.
export function checkRules({ proposal, market, impact, onChainMatch, minOut, news = [], publishedPolicy = null, dailyOutflow = null }) {
  // Provenance: a trade that relies on news may only cite items whose real URL host is on the known list, and
  // only items the checker can see in its own feed.
  const citedIds = proposal.newsIds ?? [];
  const cited = news.filter((n) => citedIds.includes(n.id));
  const missing = citedIds.filter((id) => !news.some((n) => n.id === id));
  const unverified = cited.filter((n) => { const s = sourceCheck(n); return !s.known || !s.labelMatchesUrl; });
  const sym = proposal.token;
  const tok = market.tokens[sym];
  const amountHbar = Number(proposal.amountTinybar) / 1e8;
  const impactOk = !impact.error && impact.impactPct <= policy.maxPriceImpactPct;
  const rules = [
    rule("allowed_token", policy.allowedTokens.includes(sym), `${sym} ${policy.allowedTokens.includes(sym) ? "is" : "is not"} on the allowed list`),
    rule("size_limit", proposal.percentOfTreasury > 0 && proposal.percentOfTreasury <= policy.maxTradePct,
      `${proposal.percentOfTreasury}% of treasury (limit ${policy.maxTradePct}%)`),
    rule("price_impact", impactOk,
      impact.error ? `the swap could not be simulated: ${impact.error}` : `${impact.impactPct}% price impact (limit ${policy.maxPriceImpactPct}%)`),
    rule("pool_liquidity", (tok?.poolLiquidityHbar ?? 0) >= policy.minPoolLiquidityHbar,
      `pool holds ${tok?.poolLiquidityHbar ?? 0} HBAR (minimum ${policy.minPoolLiquidityHbar})`),
    rule("hbar_reserve", market.hbar - amountHbar >= policy.hbarReserve,
      `${round(market.hbar - amountHbar)} HBAR left after the trade (keep ${policy.hbarReserve} for fees)`),
    rule("slippage_guard", !impact.error && BigInt(minOut) >= (impact.amountOut * BigInt(100 - policy.maxSlippagePct)) / 100n,
      `minimum output is set within ${policy.maxSlippagePct}% of the simulated output`),
    oracleRule(tok, sym),
    rule("news_provenance", unverified.length === 0 && missing.length === 0,
      missing.length ? `cites news the risk agent cannot find in its own feed: ${missing.join(", ")}`
        : cited.length === 0 ? "trade cites no news (price-based)"
        : unverified.length === 0 ? `cited news comes from known sources (${cited.map((n) => sourceCheck(n).host).join(", ")})`
        : `relies on unverified sources: ${unverified.map((n) => sourceCheck(n).host ?? n.source).join(", ")}`),
    rule("onchain_matches_proposal", onChainMatch.ok,
      onChainMatch.ok ? "the scheduled transaction on Hedera matches the proposal" : onChainMatch.problems.join("; ")),
  ];
  if (dailyOutflow) rules.push(dailyCapRule(dailyOutflow, market, amountHbar));
  if (publishedPolicy) rules.push(rule("policy_matches_ens", publishedPolicy.ok, publishedPolicy.detail));
  return { allPassed: rules.every((r) => r.passed), rules };
}

const rule = (name, passed, detail) => ({ name, passed: Boolean(passed), detail });
const round = (x) => Math.round(x * 100) / 100;

// Rolling cap: everything that left the treasury in the last 24 h (trades and fees), plus this trade, as a share
// of the treasury's value. The per-trade limit alone would let a hacked trader empty it one small trade at a time.
function dailyCapRule(outflow, market, amountHbar) {
  const limit = policy.maxDailyOutflowPct;
  if (!outflow.ok) return rule("daily_cap", false, `could not read the last 24 h from the mirror node (${outflow.error})`);
  const pct = round(((outflow.outHbar + amountHbar) / market.totalValueHbar) * 100);
  return rule("daily_cap", pct <= limit,
    `${round(outflow.outHbar)} HBAR left the treasury in the last 24 h (trades and fees); with this trade that is ${pct}% of its value (limit ${limit}% a day)`);
}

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
