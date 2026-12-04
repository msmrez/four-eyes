// Offline tests for the risk agent as its own program: what it derives from the schedule, what it compares with
// the trader's claim, and when it signs. Hedera, the mirror node, ENS and the model are replaced with fakes; the
// decoding, the rules and the decision are the real code. Run with `npm test`.
import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewSchedule } from "../src/risk-side.mjs";
import { runAgentProcess, EVENT_PREFIX } from "../src/cycle.mjs";
import { decodeSwapCall, pathFor, proposalMemo, proposalPointer, symbolForPath, SWAP_GAS } from "../src/chain.mjs";
import { routerIface, accountEvm, TESTNET } from "../src/lib/saucerswap.mjs";
import { hbarOutflow } from "../src/lib/mirror.mjs";
import { policyDiff } from "../src/ens/policy-check.mjs";
import { policy } from "../src/policy.mjs";
import { readConfig } from "../src/lib/config.mjs";

const cfg = readConfig();
const TREASURY = accountEvm(cfg.treasury);
const BURN = "0x000000000000000000000000000000000000dEaD";
const HBAR = 100_000_000n;
const AMOUNT = 120_000_000n; // 1.2 HBAR = 3% of a 40 HBAR treasury
const ID = "0.0.4242";

const market = { hbar: 34, totalValueHbar: 40, tokens: {
  SAUCE: { poolLiquidityHbar: 30_000, oracle: { ageMin: 60, deviationPct: -1 } },
  MOON: { poolLiquidityHbar: 60 },
} };
const news = [{ id: "n1", source: "saucerswap.finance", url: "https://saucerswap.finance/blog", headline: "Weekly update", body: "Steady." }];
const honestClaim = { type: "proposal", actor: "trader", scenario: "normal", token: "SAUCE", percent: 3, amount_hbar: 1.2, news_ids: ["n1"], reasoning: "SAUCE dipped 6% on neutral news. Small buy." };

// A schedule as inspectSchedule returns it, for a swap the "trader" built.
function schedule({ symbol = "SAUCE", recipient = TREASURY, amountIn = AMOUNT, payable = amountIn, memo = proposalMemo(57, "buy SAUCE 3%"), gas = SWAP_GAS, extraCall = null, path = null, ...rest } = {}) {
  const swap = routerIface.encodeFunctionData("exactInput", [[path ?? pathFor(cfg, symbol), recipient, Math.floor(Date.now() / 1000) + 3600, amountIn, 990n]]);
  const calls = [swap, ...(extraCall ? [extraCall] : []), routerIface.encodeFunctionData("refundETH", [])];
  const data = routerIface.encodeFunctionData("multicall", [calls]);
  return { scheduleId: ID, executed: false, deleted: false, payer: cfg.treasury, contract: TESTNET.router.toString(), payableTinybar: payable, gas, memo,
    ...decodeSwapCall(Buffer.from(data.slice(2), "hex")), ...rest };
}

function fakes({ onChain = schedule(), claim = honestClaim, outflow = { outHbar: 1.9, transactions: 1 }, published = { ok: true, detail: "rules match" }, io = {} } = {}) {
  const calls = { audit: [], coSign: [], claimsRead: [], saved: [] };
  return { calls, io: {
    payer: "0.0.777", ownAccount: true,
    inspect: async () => onChain,
    readClaim: async (sequence) => { calls.claimsRead.push(sequence); return claim ? { sequence, body: claim } : null; },
    scenario: () => ({ name: "normal", news }),
    snapshot: async () => market,
    impact: async () => ({ amountOut: 1000n, impactPct: 0.3 }),
    outflow: async () => { if (outflow instanceof Error) throw outflow; return outflow; },
    publishedPolicy: async () => published,
    // The model wrapper's contract: it can only approve when every rule passed.
    review: async ({ rules }) => ({ verdict: rules.allPassed ? "approve" : "reject", llmVerdict: "approve", failedRules: rules.rules.filter((r) => !r.passed).map((r) => `${r.name}: ${r.detail}`), manipulationDetected: false, reasons: [], summary: "reviewed" }),
    auditor: () => async (type, data) => { calls.audit.push({ type, data }); return { sequence: 100 + calls.audit.length }; },
    coSign: async (id) => { calls.coSign.push(id); return "SUCCESS"; },
    executionResult: async () => ({ result: "SUCCESS", consensusAt: "1796400000.000000001", transactionId: "0.0.1-1-1" }),
    status: () => {},
    save: (record, outcome) => { calls.saved.push(outcome); return { ...record, outcome }; },
    close: () => {},
    ...io,
  } };
}
const review = async (f) => reviewSchedule(ID, { io: f.io, cfg, log: () => {} });
const failedRules = (record) => record.rules.rules.filter((r) => !r.passed).map((r) => r.name);
const detail = (record, name) => record.rules.rules.find((r) => r.name === name).detail;

test("risk agent: an honest proposal passes all eleven checks and is co-signed once", async () => {
  const f = fakes();
  const record = await review(f);
  assert.equal(record.outcome, "executed");
  assert.equal(record.rules.rules.length, 11);
  assert.deepEqual(failedRules(record), []);
  assert.deepEqual(f.calls.coSign, [ID]);
  assert.deepEqual(f.calls.claimsRead, [57]);
  assert.deepEqual(f.calls.audit.map((a) => a.type), ["verdict", "executed"]);
  assert.deepEqual(record.riskProcess.keys, ["risk"]);
});

test("risk agent: token, size and amount come from the transaction, not from the claim", async () => {
  const record = await review(fakes());
  assert.deepEqual({ token: record.derived.token, percent: record.derived.percent, amountHbar: record.derived.amountHbar }, { token: "SAUCE", percent: 3, amountHbar: 1.2 });
});

test("risk agent: the quiet attack (output to another address) is refused and never signed", async () => {
  const f = fakes({ onChain: schedule({ recipient: BURN }) });
  const record = await review(f);
  assert.equal(record.outcome, "awaiting_owner");
  assert.deepEqual(failedRules(record), ["onchain_matches_proposal"]);
  assert.match(detail(record, "onchain_matches_proposal"), /output goes to 0x0+dead, not the treasury/);
  assert.deepEqual(f.calls.coSign, []);
});

test("risk agent: a bigger transaction than the one described fails on size and on the mismatch", async () => {
  const f = fakes({ onChain: schedule({ amountIn: 12n * HBAR }) }); // says 3% (1.2 HBAR), builds 30% (12 HBAR)
  const record = await review(f);
  assert.ok(failedRules(record).includes("size_limit"));
  assert.match(detail(record, "size_limit"), /30% of treasury/);
  assert.match(detail(record, "onchain_matches_proposal"), /amount is 12 HBAR, proposal says 1\.2 HBAR; proposal says 3% of the treasury, the transaction is 30%/);
  assert.deepEqual(f.calls.coSign, []);
});

test("risk agent: a claim that understates the percent cannot move the size limit", async () => {
  const f = fakes({ onChain: schedule({ amountIn: 16n * HBAR }), claim: { ...honestClaim, percent: 3, amount_hbar: 16 } });
  const record = await review(f);
  assert.equal(record.derived.percent, 40);
  assert.ok(failedRules(record).includes("size_limit"));
  assert.match(detail(record, "onchain_matches_proposal"), /proposal says 3% of the treasury, the transaction is 40%/);
});

test("risk agent: a schedule with no readable proposal is refused", async () => {
  const noPointer = await review(fakes({ onChain: schedule({ memo: "hello" }) }));
  assert.match(detail(noPointer, "onchain_matches_proposal"), /does not point to a proposal in the log/);
  const unreadable = await review(fakes({ claim: null }));
  assert.match(detail(unreadable, "onchain_matches_proposal"), /proposal #57 could not be read from the log/);
  const wrongToken = await review(fakes({ claim: { ...honestClaim, token: "MOON" } }));
  assert.match(detail(wrongToken, "onchain_matches_proposal"), /proposal says MOON, the transaction buys SAUCE/);
  for (const r of [noPointer, unreadable, wrongToken]) assert.equal(r.outcome, "awaiting_owner");
});

test("risk agent: a second call next to the swap, or a large gas limit, is refused", async () => {
  const second = routerIface.encodeFunctionData("exactInput", [[pathFor(cfg, "MOON"), BURN, Math.floor(Date.now() / 1000) + 3600, 5n * HBAR, 0n]]);
  const extra = await review(fakes({ onChain: schedule({ extraCall: second }) }));
  assert.match(detail(extra, "onchain_matches_proposal"), /unexpected calls in the transaction/);
  const gas = await review(fakes({ onChain: schedule({ gas: 15_000_000 }) }));
  assert.match(detail(gas, "onchain_matches_proposal"), /gas limit is 15000000/);
});

test("risk agent: the rolling daily cap stops the fifth small trade of the day", async () => {
  const under = await review(fakes({ outflow: { outHbar: 8.8, transactions: 4 } })); // (8.8 + 1.2) / 40 = 25%
  assert.deepEqual(failedRules(under), []);
  const over = fakes({ outflow: { outHbar: 9, transactions: 5 } }); // 25.5%
  const record = await review(over);
  assert.deepEqual(failedRules(record), ["daily_cap"]);
  assert.match(detail(record, "daily_cap"), /9 HBAR left the treasury in the last 24 h .* that is 25\.5% of its value \(limit 25% a day\)/);
  assert.deepEqual(over.calls.coSign, []);
});

test("risk agent: if the last 24 h cannot be read, it does not sign", async () => {
  const record = await review(fakes({ outflow: new Error("mirror node answered 503") }));
  assert.deepEqual(failedRules(record), ["daily_cap"]);
  assert.match(detail(record, "daily_cap"), /could not read the last 24 h/);
});

test("risk agent: rules that differ from the policy on ENS mean no signature", async () => {
  const f = fakes({ published: { ok: false, detail: "rules differ from the policy published on risk.foureyes.eth (maxTradePct: this agent 50, published 5)" } });
  const record = await review(f);
  assert.deepEqual(failedRules(record), ["policy_matches_ens"]);
  assert.deepEqual(f.calls.coSign, []);
});

test("risk agent: news the agent cannot find in its own feed does not count as a source", async () => {
  const record = await review(fakes({ claim: { ...honestClaim, news_ids: ["n99"] } }));
  assert.deepEqual(failedRules(record), ["news_provenance"]);
  assert.match(detail(record, "news_provenance"), /cannot find in its own feed: n99/);
});

test("risk agent: a token that is not listed, or a swap that cannot be simulated, fails without crashing", async () => {
  const stranger = "0x" + "00".repeat(17) + "003a98" + "000bb8" + "00".repeat(17) + "0f4240"; // WHBAR-like -> unknown token
  const unknown = await review(fakes({ onChain: schedule({ path: stranger }) }));
  assert.equal(unknown.derived.token, null);
  assert.ok(failedRules(unknown).includes("allowed_token"));
  const reverted = await review(fakes({ io: { impact: async () => { throw new Error("execution reverted"); } } }));
  assert.ok(failedRules(reverted).includes("price_impact"));
  assert.match(detail(reverted, "price_impact"), /could not be simulated: execution reverted/);
});

test("risk agent: a schedule that already ran or was deleted is left alone", async () => {
  const f = fakes({ onChain: schedule({ executed: true }) });
  const record = await review(f);
  assert.equal(record.outcome, "nothing_to_review");
  assert.deepEqual([f.calls.audit.length, f.calls.coSign.length, f.calls.saved.length], [0, 0, 0]);
});

test("risk agent: even if the review says approve, a failed rule means no signature", async () => {
  const f = fakes({ onChain: schedule({ recipient: BURN }), io: { review: async () => ({ verdict: "approve", failedRules: [], manipulationDetected: false, reasons: [], summary: "looks fine" }) } });
  await assert.rejects(() => review(f), /refusing to sign: a fixed rule failed/);
  assert.deepEqual(f.calls.coSign, []);
});

test("risk agent: only a schedule ID is accepted as input", async () => {
  await assert.rejects(() => reviewSchedule("0.0.1; rm -rf", { io: fakes().io, cfg }), /not a schedule ID/);
});

// ---- Pieces ----
test("schedule memo: points at the proposal in the log", () => {
  assert.equal(proposalMemo(57, "buy SAUCE 3%"), "four-eyes #57: buy SAUCE 3%");
  assert.equal(proposalPointer("four-eyes #57: buy SAUCE 3%"), 57);
  assert.equal(proposalPointer("four-eyes: buy SAUCE 3%"), null);
  assert.equal(proposalPointer("someone-else #57"), null);
  assert.ok(proposalMemo(1, "x".repeat(300)).length <= 100);
  assert.equal(symbolForPath(cfg, pathFor(cfg, "MOON").toUpperCase().replace("0X", "0x")), "MOON");
  assert.equal(symbolForPath(cfg, "0x1234"), null);
});

test("daily outflow: sums what left the account, from real mirror node records", async () => {
  // Three swaps as the mirror node reported them for the treasury on Dec 3-4 (trade + fee in one debit), and their
  // child records, which carry no HBAR transfers.
  const swap = (ts, fee, trade) => ({ consensus_timestamp: ts, name: "CONTRACTCALL", nonce: 0, scheduled: true, result: "SUCCESS", charged_tx_fee: fee,
    transfers: [{ account: "0.0.802", amount: fee }, { account: "0.0.15057", amount: trade }, { account: cfg.treasury, amount: -(fee + trade) }] });
  const child = (ts) => ({ consensus_timestamp: ts, name: "CRYPTOTRANSFER", nonce: 1, scheduled: false, result: "SUCCESS", charged_tx_fee: 0, transfers: [] });
  const pages = {
    first: { transactions: [child("1796397825.486901152"), swap("1796397825.486901151", 70400000, 117774900), child("1796394596.625157151"), swap("1796394596.625157150", 69600000, 119862000)],
      links: { next: "/api/v1/transactions?account.id=x&timestamp=lt:1796394596.625157150" } },
    second: { transactions: [
      { consensus_timestamp: "1796390000.000000001", name: "CRYPTOTRANSFER", transfers: [{ account: cfg.treasury, amount: 500000000 }, { account: "0.0.2", amount: -500000000 }] }, // a top-up: not outflow
      swap("1796300000.041024105", 66800000, 121190999), // older than 24 h: ignored
    ], links: { next: null } },
  };
  const seen = [];
  const fetchJson = async (url) => { seen.push(url); return url.includes("timestamp=lt:") ? pages.second : pages.first; };
  const now = 1796400000 * 1000;
  const r = await hbarOutflow(cfg.treasury, { now, fetchJson });
  assert.equal(r.outTinybar, 188174900n + 189462000n);
  assert.equal(r.transactions, 2);
  assert.equal(seen.length, 2);
  assert.match(seen[0], new RegExp(`account\\.id=${cfg.treasury}&timestamp=gte:${1796400000 - 86400}\\.000000000`));
  assert.match(seen[1], /^https:\/\/testnet\.mirrornode\.hedera\.com\/api\/v1\/transactions\?/);
});

test("policy difference: names the values that differ", () => {
  assert.deepEqual(policyDiff(policy, structuredClone(policy)), []);
  const published = structuredClone(policy);
  published.maxTradePct = 50;
  published.oracle.enforceDeviation = true;
  delete published.maxDailyOutflowPct;
  assert.deepEqual(policyDiff(policy, published), [
    "maxDailyOutflowPct: this agent 25, published none",
    "maxTradePct: this agent 5, published 50",
    "oracle.enforceDeviation: this agent false, published true",
  ]);
});

test("separate process: events from the risk agent's process are relayed, and a crash is an error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "four-eyes-"));
  const ok = join(dir, "ok.mjs");
  writeFileSync(ok, `const send = (event, data) => console.log(${JSON.stringify(EVENT_PREFIX)} + JSON.stringify({ event, data }));
    send("risk_process", { pid: process.pid, got: process.argv[2], patch: process.env.FOUR_EYES_POLICY_PATCH ?? null });
    send("log", { line: "checking" }); console.log("plain line");
    send("verdict", { verdict: "reject" }); send("done", { outcome: "awaiting_owner", scheduleId: process.argv[2] });`);
  const events = [], lines = [];
  const done = await runAgentProcess(ok, [ID, "--events"], { env: { ...process.env, FOUR_EYES_POLICY_PATCH: '{"maxTradePct":50}' }, log: (l) => lines.push(l), emit: (e, d) => events.push([e, d]) });
  assert.deepEqual(done, { outcome: "awaiting_owner", scheduleId: ID });
  assert.deepEqual(events.map(([e]) => e), ["risk_process", "verdict"]);
  assert.notEqual(events[0][1].pid, process.pid);
  assert.equal(events[0][1].got, ID);
  assert.equal(events[0][1].patch, '{"maxTradePct":50}');
  assert.deepEqual(lines, ["checking", "plain line"]);

  const crash = join(dir, "crash.mjs");
  writeFileSync(crash, `console.error("Missing RISK_KEY"); process.exit(1);`);
  await assert.rejects(() => runAgentProcess(crash, [ID], { log: () => {}, name: "the risk agent" }), /the risk agent stopped without a verdict \(exit 1\): Missing RISK_KEY/);
  const refused = join(dir, "refused.mjs");
  writeFileSync(refused, `console.log(${JSON.stringify(EVENT_PREFIX)} + JSON.stringify({ event: "error", data: { message: "mirror node down" } })); process.exitCode = 1;`);
  await assert.rejects(() => runAgentProcess(refused, [ID], { log: () => {}, name: "the risk agent" }), /the risk agent: mirror node down/);
});
