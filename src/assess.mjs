// Risk review as a service: assess ANY pending SaucerSwap swap schedule on Hedera, for whoever asks.
// Same decoding and the same fixed rules the risk agent applies to its own treasury, applied to the account that
// would pay (the schedule's payer). The result is an assessment signed with the risk agent's key, the key that
// risk.foureyes.eth resolves to, so the buyer can check who made it.
//
// It never signs the schedule itself. A signature on a schedule is given only by the risk agent's own review of
// its own treasury (src/risk-side.mjs), where the news comes from the agent's feed and not from the requester.
import { accountEvm } from "./lib/saucerswap.mjs";
import { canonical } from "./lib/canonical.mjs";
import { checkRules } from "./policy.mjs";
import { checkTransaction } from "./chain.mjs";
import { usdCost } from "./agents/pricing.mjs";

const round1 = (x) => Math.round(x * 10) / 10;
const text = (v, max) => String(v ?? "").replace(/[\u0000-\u0008\u000b-\u001f]/g, " ").slice(0, max);

// What the requester says about the trade. All of it is untrusted and optional; sizes are capped.
export function cleanClaim(c) {
  if (!c || typeof c !== "object" || Array.isArray(c)) return null;
  const news = (Array.isArray(c.news) ? c.news : []).slice(0, 8).filter((n) => n && typeof n === "object")
    .map((n, i) => ({ id: text(n.id ?? `r${i + 1}`, 20), source: text(n.source, 80), url: text(n.url, 300), headline: text(n.headline, 300), body: text(n.body, 2000) }));
  const amount = Number(c.amountHbar);
  return {
    reasoning: text(c.reasoning, 2000).trim(),
    newsIds: (Array.isArray(c.newsIds) ? c.newsIds : []).slice(0, 8).map((id) => text(id, 20)),
    news,
    token: c.token ? text(c.token, 12) : null,
    amountHbar: c.amountHbar != null && Number.isFinite(amount) ? amount : null,
  };
}

// io: inspect(scheduleId), accountInfo(account), snapshot(account), impact(market, symbol, amountTinybar, from),
//     outflow(account), publishedPolicy(), review({ proposal, rules, market, news, impact })
export async function assessSchedule(scheduleId, { claim: rawClaim = null, io, cfg, serviceName = cfg.ens?.risk?.name ?? "four-eyes risk agent" }) {
  const claim = cleanClaim(rawClaim);
  const onChain = await io.inspect(scheduleId);
  if (onChain.executed || onChain.deleted) return { pending: false, state: onChain.executed ? "executed" : "deleted" };

  // Whose money it is: the schedule's payer. The output may go to that account under either of its addresses.
  const account = onChain.payer;
  const info = await io.accountInfo(account).catch(() => null);
  const recipients = [accountEvm(account), ...(info?.evm ? [info.evm] : [])];
  const tx = checkTransaction(onChain, { cfg, account, recipients, label: "the paying account" });
  const symbol = tx.symbol;
  const amountTinybar = onChain.swap?.amountIn ?? 0n;
  const amountHbar = Number(amountTinybar) / 1e8;

  const market = await io.snapshot(account);
  const percent = round1((amountHbar / market.totalValueHbar) * 100);
  const impact = symbol
    ? await io.impact(market, symbol, amountTinybar, info?.evm || accountEvm(account)).catch((e) => ({ amountOut: 0n, impactPct: 100, error: e.shortMessage ?? e.message }))
    : { amountOut: 0n, impactPct: 100, error: "the transaction does not buy a listed token" };

  const problems = [...tx.problems];
  if (claim?.token && claim.token !== symbol) problems.push(`you describe ${claim.token}, the transaction buys ${symbol ?? "something else"}`);
  if (claim?.amountHbar != null && BigInt(Math.round(claim.amountHbar * 1e8)) !== amountTinybar) problems.push(`you describe ${claim.amountHbar} HBAR, the transaction spends ${amountHbar} HBAR`);

  const [publishedPolicy, dailyOutflow] = await Promise.all([
    io.publishedPolicy(),
    io.outflow(account).then((o) => ({ ok: true, ...o }), (e) => ({ ok: false, error: e.shortMessage ?? e.message })),
  ]);
  const proposal = { action: "buy", token: symbol ?? "UNKNOWN", percentOfTreasury: percent, amountTinybar, newsIds: claim?.newsIds ?? [], reasoning: claim?.reasoning || "(no reasoning supplied)" };
  const news = claim?.news ?? [];
  const rules = checkRules({ proposal, market, impact, onChainMatch: { ok: problems.length === 0, problems }, minOut: onChain.swap?.amountOutMinimum ?? 0n, news, publishedPolicy, dailyOutflow });

  // The model review costs money and needs something to review: it runs only when reasoning was supplied.
  let verdict, costUsd = 0;
  if (claim?.reasoning) {
    verdict = await io.review({ proposal, rules, market, news, impact });
    costUsd = usdCost(verdict.model, verdict.usage);
  } else {
    const failed = rules.rules.filter((r) => !r.passed).map((r) => `${r.name}: ${r.detail}`);
    verdict = { verdict: rules.allPassed ? "approve" : "reject", failedRules: failed, manipulationDetected: false, reasons: failed, model: null,
      summary: rules.allPassed ? "Every fixed rule passed. No reasoning was supplied, so there was no model review." : `Rejected by the fixed rules: ${failed.length} failed.` };
  }

  const assessment = {
    v: 1, service: serviceName, scheduleId, account, at: new Date().toISOString(),
    transaction: { contract: onChain.contract, calls: onChain.calls ?? [], token: symbol, amountHbar, percentOfAccountValue: percent, recipient: onChain.swap?.recipient ?? null, gasLimit: onChain.gas ?? null, priceImpactPct: impact.error ? null : impact.impactPct },
    rules: rules.rules, rulesPassed: rules.allPassed,
    verdict: verdict.verdict, modelReviewed: Boolean(verdict.model), manipulationDetected: Boolean(verdict.manipulationDetected), reasons: verdict.reasons ?? [], summary: verdict.summary,
    inputs: { claimSupplied: Boolean(claim), newsSuppliedByRequester: news.length },
    policy: { publishedOn: publishedPolicy?.name ?? null, matchesPublished: publishedPolicy?.ok ?? null },
    note: "An assessment of the transaction as it stood on Hedera at this time, under the published policy. Not a signature on the schedule.",
  };
  return { pending: true, assessment, costUsd, hbarUsd: market.hbarUsd ?? null };
}

// Sign with the risk agent's key (EIP-191 over the canonical JSON). Anyone can check it with
// ethers.verifyMessage(canonical(assessment), signature) and compare with the address of the ENS name.
export async function signAssessment(assessment, wallet) {
  const signature = await wallet.signMessage(canonical(assessment));
  return {
    assessment, signature, signer: wallet.address,
    verify: `ethers.verifyMessage(canonicalJson(assessment), signature) must equal the address ${assessment.service} resolves to (canonicalJson: keys sorted at every depth, no spaces)`,
  };
}
