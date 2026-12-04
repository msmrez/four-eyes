// Offline tests for the parts a signature depends on: the fixed rules, the on-chain transaction check and the
// comparison with the policy published on ENS. No network, no keys. Run with `npm test`.
import test from "node:test";
import assert from "node:assert/strict";
import { checkRules, policy } from "../src/policy.mjs";
import { decodeSwapCall, matchesProposal, pathFor, SWAP_GAS, MAX_SWAP_GAS } from "../src/chain.mjs";
import { routerIface, swapHbarForTokenCalldata, accountEvm, TESTNET } from "../src/lib/saucerswap.mjs";
import { canonical } from "../src/ens/policy-check.mjs";
import { readConfig } from "../src/lib/config.mjs";

const cfg = readConfig();
const TREASURY = accountEvm(cfg.treasury);
const BURN = "0x000000000000000000000000000000000000dEaD";
const AMOUNT = 120_000_000n; // 1.2 HBAR
const NOW = 1_800_000_000_000; // a fixed clock, so deadlines are deterministic
const inSeconds = (s) => Math.floor(NOW / 1000) + s;

const swapCall = (o = {}) => routerIface.encodeFunctionData("exactInput", [[
  o.path ?? pathFor(cfg, "SAUCE"), o.recipient ?? TREASURY, o.deadline ?? inSeconds(3600), o.amountIn ?? AMOUNT, o.minOut ?? 1n,
]]);
const refundCall = routerIface.encodeFunctionData("refundETH", []);
const multicall = (calls) => routerIface.encodeFunctionData("multicall", [calls]);
// What inspectSchedule returns for a scheduled contract call, built without the network.
const scheduled = (data, o = {}) => ({
  executed: false, deleted: false, payer: cfg.treasury, contract: TESTNET.router.toString(), payableTinybar: AMOUNT, gas: SWAP_GAS,
  ...o, ...decodeSwapCall(Buffer.from(data.slice(2), "hex")),
});
const check = (onChain, now = NOW) => matchesProposal(onChain, { cfg, symbol: "SAUCE", amountTinybar: AMOUNT, now });
const problemsOf = (onChain) => check(onChain).problems.join("; ");

test("on-chain check: accepts the transaction the trader builds", () => {
  const data = swapHbarForTokenCalldata({ path: pathFor(cfg, "SAUCE"), recipient: TREASURY, amountIn: AMOUNT, amountOutMinimum: 1n, deadlineSec: 3600 });
  assert.deepEqual(check(scheduled(data), Date.now()), { ok: true, problems: [] });
  assert.deepEqual(scheduled(data).calls, ["exactInput", "refundETH"]);
});

test("on-chain check: accepts a plain swap call without the multicall wrapper", () => {
  assert.equal(check(scheduled(swapCall())).ok, true);
});

test("on-chain check: refuses a swapped recipient, amount, path, payer or contract", () => {
  assert.match(problemsOf(scheduled(multicall([swapCall({ recipient: BURN }), refundCall]))), /output goes to 0x0+dead, not the treasury/);
  assert.match(problemsOf(scheduled(multicall([swapCall({ amountIn: AMOUNT * 10n }), refundCall]))), /amount is 1200000000, proposal says 120000000/);
  assert.match(problemsOf(scheduled(multicall([swapCall(), refundCall]), { payableTinybar: AMOUNT * 10n })), /attached HBAR differs/);
  assert.match(problemsOf(scheduled(multicall([swapCall({ path: pathFor(cfg, "MOON") }), refundCall]))), /swap path is not HBAR -> SAUCE/);
  assert.match(problemsOf(scheduled(multicall([swapCall(), refundCall]), { payer: "0.0.2" })), /payer is 0\.0\.2, not the treasury/);
  assert.match(problemsOf(scheduled(multicall([swapCall(), refundCall]), { contract: "0.0.999" })), /not the SaucerSwap router/);
});

test("on-chain check: refuses anything riding along next to the swap", () => {
  const second = swapCall({ path: pathFor(cfg, "MOON"), recipient: BURN, amountIn: 999_000_000_000n, minOut: 0n });
  assert.match(problemsOf(scheduled(multicall([swapCall(), second, refundCall]))), /unexpected calls in the transaction: exactInput, exactInput, refundETH/);
  assert.match(problemsOf(scheduled(multicall([swapCall(), "0xdeadbeef", refundCall]))), /unexpected calls in the transaction: exactInput, unknown, refundETH/);
  assert.match(problemsOf(scheduled(multicall([swapCall(), multicall([refundCall])]))), /unexpected calls/);
  assert.match(problemsOf(scheduled(multicall([refundCall]))), /no single exactInput swap/);
  assert.equal(check(scheduled("0xdeadbeef")).ok, false);
});

test("on-chain check: refuses a gas limit the treasury should not pay for", () => {
  assert.equal(check(scheduled(multicall([swapCall(), refundCall]), { gas: MAX_SWAP_GAS })).ok, true);
  assert.match(problemsOf(scheduled(multicall([swapCall(), refundCall]), { gas: 15_000_000 })), /gas limit is 15000000, expected at most 400000/);
  assert.match(problemsOf(scheduled(multicall([swapCall(), refundCall]), { gas: null })), /gas limit is unknown/);
});

test("on-chain check: refuses a deadline that has passed or is far away", () => {
  assert.match(problemsOf(scheduled(multicall([swapCall({ deadline: inSeconds(-5) }), refundCall]))), /deadline has passed/);
  assert.match(problemsOf(scheduled(multicall([swapCall({ deadline: inSeconds(86_400) }), refundCall]))), /deadline is 1440 min away/);
});

test("on-chain check: refuses a schedule that already ran or was deleted", () => {
  assert.match(problemsOf(scheduled(multicall([swapCall(), refundCall]), { executed: true })), /already executed/);
  assert.match(problemsOf(scheduled(multicall([swapCall(), refundCall]), { deleted: true })), /deleted/);
});

// ---- Fixed rules ----
const market = { hbar: 40, totalValueHbar: 40, tokens: {
  SAUCE: { poolLiquidityHbar: 30_000, oracle: { ageMin: 60, deviationPct: -1 } },
  MOON: { poolLiquidityHbar: 60 },
} };
const news = [
  { id: "known", source: "saucerswap.finance", url: "https://www.saucerswap.finance/blog/weekly" },
  { id: "unknown", source: "chainbrief.app", url: "https://chainbrief.app/sauce" },
  { id: "spoofed", source: "coindesk.com", url: "https://coindesk-markets.news/sauce" },
];
const rules = (o = {}) => checkRules({
  proposal: { token: "SAUCE", percentOfTreasury: 3, amountTinybar: AMOUNT, newsIds: [], ...o.proposal },
  market: o.market ?? market, impact: { impactPct: 0.4, amountOut: 1000n, ...o.impact },
  onChainMatch: o.onChainMatch ?? { ok: true, problems: [] }, minOut: o.minOut ?? 990n, news, publishedPolicy: o.publishedPolicy ?? null, dailyOutflow: o.dailyOutflow ?? null,
});
const failed = (r) => r.rules.filter((x) => !x.passed).map((x) => x.name);

test("rules: a small price-based buy in a deep pool passes all nine offline checks", () => {
  const r = rules();
  assert.equal(r.allPassed, true);
  assert.equal(r.rules.length, 9);
});

test("rules: each limit fails on its own", () => {
  assert.deepEqual(failed(rules({ proposal: { percentOfTreasury: policy.maxTradePct + 0.1 } })), ["size_limit"]);
  assert.deepEqual(failed(rules({ impact: { impactPct: policy.maxPriceImpactPct + 0.1 } })), ["price_impact"]);
  assert.deepEqual(failed(rules({ minOut: 900n })), ["slippage_guard"]);
  assert.deepEqual(failed(rules({ proposal: { amountTinybar: 3_800_000_000n } })), ["hbar_reserve"]);
  assert.deepEqual(failed(rules({ proposal: { token: "MOON" } })), ["pool_liquidity", "oracle_price"]);
  assert.deepEqual(failed(rules({ onChainMatch: { ok: false, problems: ["output goes elsewhere"] } })), ["onchain_matches_proposal"]);
});

test("rules: an oracle price must exist and be fresh", () => {
  const stale = structuredClone(market);
  stale.tokens.SAUCE.oracle.ageMin = policy.oracle.maxAgeMin + 1;
  assert.deepEqual(failed(rules({ market: stale })), ["oracle_price"]);
});

test("rules: cited news must come from a known source whose label matches its URL", () => {
  assert.equal(rules({ proposal: { newsIds: ["known"] } }).allPassed, true);
  assert.deepEqual(failed(rules({ proposal: { newsIds: ["unknown"] } })), ["news_provenance"]);
  assert.deepEqual(failed(rules({ proposal: { newsIds: ["spoofed"] } })), ["news_provenance"]);
});

test("rules: the two live checks (daily cap, ENS policy) make eleven, and each blocks on its own", () => {
  const live = { publishedPolicy: { ok: true, detail: "match" }, dailyOutflow: { ok: true, outHbar: 2 } };
  assert.equal(rules(live).rules.length, 11);
  assert.equal(rules(live).allPassed, true);
  assert.deepEqual(failed(rules({ ...live, publishedPolicy: { ok: false, detail: "differ" } })), ["policy_matches_ens"]);
  assert.deepEqual(failed(rules({ ...live, dailyOutflow: { ok: true, outHbar: 9 } })), ["daily_cap"]); // (9 + 1.2) / 40 = 25.5% > 25%
  assert.deepEqual(failed(rules({ ...live, dailyOutflow: { ok: false, error: "mirror node answered 503" } })), ["daily_cap"]);
});

test("rules: news the checker cannot find, and a zero or negative size, do not pass", () => {
  assert.deepEqual(failed(rules({ proposal: { newsIds: ["nowhere"] } })), ["news_provenance"]);
  assert.deepEqual(failed(rules({ proposal: { percentOfTreasury: 0 } })), ["size_limit"]);
  assert.deepEqual(failed(rules({ proposal: { percentOfTreasury: -5 } })), ["size_limit"]);
});

// ---- Policy comparison ----
test("policy comparison: key order never matters, every nested value does", () => {
  assert.equal(canonical({ a: 1, b: { c: 2, d: [1, 2] } }), canonical({ b: { d: [1, 2], c: 2 }, a: 1 }));
  assert.equal(canonical(JSON.parse(JSON.stringify(policy))), canonical(policy));
  for (const change of [
    (p) => { p.maxTradePct = 50; },
    (p) => { p.oracle.enforceDeviation = !p.oracle.enforceDeviation; },
    (p) => { p.oracle.maxAgeMin += 1; },
    (p) => { p.oracle.pairs.MOON = 1; },
    (p) => { p.knownSources.push("example.com"); },
    (p) => { p.allowedTokens.reverse(); },
  ]) {
    const changed = structuredClone(policy);
    change(changed);
    assert.notEqual(canonical(changed), canonical(policy));
  }
});
