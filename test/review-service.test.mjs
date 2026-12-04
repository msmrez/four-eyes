// Offline tests for the paid review service: a real x402 round trip (the real server and client libraries, a real
// signed Hedera transfer as the payment) against a stand-in facilitator, with Hedera, the mirror node, ENS and the
// model replaced by fakes. Run with `npm test`.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { ethers } from "ethers";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { createClientHederaSigner, PrivateKey } from "@x402/hedera";
import { createReviewService, books } from "../src/review-service.mjs";
import { cleanClaim } from "../src/assess.mjs";
import { decodeSwapCall, pathFor, SWAP_GAS } from "../src/chain.mjs";
import { routerIface, accountEvm, TESTNET } from "../src/lib/saucerswap.mjs";
import { canonical } from "../src/lib/canonical.mjs";
import { readConfig } from "../src/lib/config.mjs";

const cfg = { ...readConfig(), riskAgent: { account: "0.0.9009" }, ownAccounts: ["0.0.1001"] };
const NETWORK = "hedera:testnet";
const BUYER = "0.0.5005";
const BUYER_ALIAS = "0x00000000000000000000000000000000000abcde";
const BURN = "0x000000000000000000000000000000000000dEaD";
const market = { hbar: 34, totalValueHbar: 40, hbarUsd: 0.05, tokens: { SAUCE: { poolLiquidityHbar: 30_000, oracle: { ageMin: 60, deviationPct: -1 } }, MOON: { poolLiquidityHbar: 60 } } };

function schedule({ payer = BUYER, recipient = BUYER_ALIAS, amountIn = 120_000_000n, ...rest } = {}) {
  const swap = routerIface.encodeFunctionData("exactInput", [[pathFor(cfg, "SAUCE"), recipient, Math.floor(Date.now() / 1000) + 3600, amountIn, 990n]]);
  const data = routerIface.encodeFunctionData("multicall", [[swap, routerIface.encodeFunctionData("refundETH", [])]]);
  return { executed: false, deleted: false, payer, contract: TESTNET.router.toString(), payableTinybar: amountIn, gas: SWAP_GAS, memo: "", ...decodeSwapCall(Buffer.from(data.slice(2), "hex")), ...rest };
}

// A stand-in for a public x402 facilitator (the /supported answer is what Blocky402's testnet returned).
const facilitator = { calls: [], settleOk: true, payer: BUYER };
const facilitatorServer = createServer(async (req, res) => {
  let raw = ""; for await (const c of req) raw += c;
  facilitator.calls.push(req.url);
  const send = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
  if (req.url === "/supported") return send({ kinds: [{ x402Version: 2, scheme: "exact", network: NETWORK, extra: { feePayer: "0.0.7162784", assetTransferMethods: ["cryptoTransfer", "transferExecutor"], executors: ["0.0.11141171"] } }], extensions: [], signers: { "hedera:*": ["0.0.7162784"] } });
  if (req.url === "/verify") return send({ isValid: true, payer: facilitator.payer });
  if (req.url === "/settle") return send(facilitator.settleOk
    ? { success: true, transaction: "0.0.7162784@1796400000.000000001", network: NETWORK, payer: facilitator.payer }
    : { success: false, errorReason: "transaction_failed", transaction: "", network: NETWORK, payer: facilitator.payer });
  res.writeHead(404); res.end();
});

const wallet = ethers.Wallet.createRandom();
const state = { onChain: schedule(), ledger: [], modelCalls: 0, inspectError: null };
const io = {
  wallet,
  inspect: async () => { if (state.inspectError) throw state.inspectError; return state.onChain; },
  accountInfo: async (account) => ({ account, evm: BUYER_ALIAS }),
  snapshot: async () => market,
  impact: async () => ({ amountOut: 1000n, impactPct: 0.3 }),
  outflow: async () => ({ outHbar: 0, transactions: 0 }),
  publishedPolicy: async () => ({ ok: true, name: "risk.foureyes.eth", detail: "rules match" }),
  review: async ({ rules }) => { state.modelCalls++; return { verdict: rules.allPassed ? "approve" : "reject", model: "claude-opus-5-5", usage: { input: 2000, output: 400 }, failedRules: [], manipulationDetected: false, reasons: [], summary: "reviewed by the model" }; },
  ledger: async (entry) => { state.ledger.push(entry); return { sequence: 1 }; },
  books: async () => ({ reviewsSold: state.ledger.length }),
  close: () => {},
};

let service, base, buyer;
before(async () => {
  await new Promise((r) => facilitatorServer.listen(0, "127.0.0.1", r));
  service = await createReviewService({ cfg, io, log: () => {}, facilitatorUrl: `http://127.0.0.1:${facilitatorServer.address().port}`, priceHbar: 0.75 });
  await new Promise((r) => service.server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${service.server.address().port}`;
  buyer = new x402HTTPClient(x402Client.fromConfig({
    schemes: [{ network: NETWORK, client: new ExactHederaScheme(createClientHederaSigner(BUYER, PrivateKey.generateECDSA(), { network: NETWORK })) }],
    spendControls: { allowedAssets: [{ network: NETWORK, asset: "0.0.0", maxAmountPerPayment: "200000000" }] },
  }));
});
after(() => { service.close(); facilitatorServer.close(); });

const post = (body, headers = {}) => fetch(`${base}/review`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
async function buy(body) {
  const first = await post(body);
  assert.equal(first.status, 402);
  const text = await first.text();
  const required = buyer.getPaymentRequiredResponse((n) => first.headers.get(n), text ? JSON.parse(text) : undefined);
  const payment = await buyer.createPaymentPayload(required);
  const paid = await post(body, buyer.encodePaymentSignatureHeader(payment));
  return { required, payment, paid, json: await paid.json() };
}
const reset = (over = {}) => { Object.assign(state, { onChain: schedule(), ledger: [], modelCalls: 0, inspectError: null }, over); Object.assign(facilitator, { calls: [], settleOk: true, payer: BUYER }); };
const settles = () => facilitator.calls.filter((u) => u === "/settle").length;

test("review service: says what it sells, for how much, and who signs", async () => {
  const about = await (await fetch(`${base}/`)).json();
  assert.deepEqual({ price: about.price, payTo: about.payTo, network: about.network, signer: about.signer },
    { price: { hbar: 0.75, tinybar: "75000000" }, payTo: "0.0.9009", network: NETWORK, signer: wallet.address });
  assert.equal((await fetch(`${base}/nothing`)).status, 404);
});

test("review service: without payment it answers 402 with the exact price, and does no work", async () => {
  reset();
  const r = await post({ scheduleId: "0.0.4242" });
  assert.equal(r.status, 402);
  const required = buyer.getPaymentRequiredResponse((n) => r.headers.get(n), await r.json());
  assert.deepEqual(required.accepts.map(({ scheme, network, asset, amount, payTo, extra }) => ({ scheme, network, asset, amount, payTo, feePayer: extra.feePayer })),
    [{ scheme: "exact", network: NETWORK, asset: "0.0.0", amount: "75000000", payTo: "0.0.9009", feePayer: "0.0.7162784" }]);
  assert.deepEqual([state.ledger.length, state.modelCalls, settles()], [0, 0, 0]);
});

test("review service: a bad request is refused before any payment is asked for", async () => {
  reset();
  for (const body of [{}, { scheduleId: "12" }, { scheduleId: "0.0.1; drop" }, "not json"]) assert.equal((await post(body)).status, 400);
  assert.equal((await post({ scheduleId: "0.0.1", claim: { reasoning: "x".repeat(40_000) } })).status, 413);
  assert.deepEqual(facilitator.calls, []);
});

test("review service: a paid request returns a signed assessment and the sale goes to the books", async () => {
  reset();
  const { payment, paid, json } = await buy({ scheduleId: "0.0.4242" });
  assert.equal(paid.status, 200);
  assert.equal(typeof payment.payload.transaction, "string"); // the buyer's signed Hedera transfer
  assert.deepEqual({ verdict: json.assessment.verdict, account: json.assessment.account, token: json.assessment.transaction.token, amountHbar: json.assessment.transaction.amountHbar, percent: json.assessment.transaction.percentOfAccountValue, modelReviewed: json.assessment.modelReviewed },
    { verdict: "approve", account: BUYER, token: "SAUCE", amountHbar: 1.2, percent: 3, modelReviewed: false });
  assert.equal(json.assessment.rules.length, 11);
  assert.equal(ethers.verifyMessage(canonical(json.assessment), json.signature), wallet.address);
  assert.equal(json.signer, wallet.address);
  assert.deepEqual(buyer.getPaymentSettleResponse((n) => paid.headers.get(n)).transaction, "0.0.7162784@1796400000.000000001");
  assert.deepEqual(facilitator.calls.filter((u) => u !== "/supported"), ["/verify", "/settle"]);
  assert.equal(state.modelCalls, 0); // no reasoning supplied: fixed rules only
  assert.deepEqual(state.ledger, [{ type: "review_sold", schedule_id: "0.0.4242", account: BUYER, verdict: "approve", model_reviewed: false, payer: BUYER, external: true,
    price_hbar: 0.75, payment_tx: "0.0.7162784@1796400000.000000001", cost_usd: 0, cost_hbar: 0 }]);
});

test("review service: with reasoning the model reviews too, and its cost is booked", async () => {
  reset();
  const { json } = await buy({ scheduleId: "0.0.4242", claim: { reasoning: "SAUCE dipped on neutral news; small buy.", token: "SAUCE", amountHbar: 1.2 } });
  assert.equal(state.modelCalls, 1);
  assert.equal(json.assessment.modelReviewed, true);
  assert.deepEqual([state.ledger[0].cost_usd, state.ledger[0].cost_hbar], [0.016, 0.32]); // 2000 in + 400 out on Opus at HBAR $0.05
});

test("review service: a swap that pays someone else is delivered as a rejection (and still a sale)", async () => {
  reset({ onChain: schedule({ recipient: BURN }) });
  const { paid, json } = await buy({ scheduleId: "0.0.4242" });
  assert.equal(paid.status, 200);
  assert.equal(json.assessment.verdict, "reject");
  assert.match(json.assessment.rules.find((r) => r.name === "onchain_matches_proposal").detail, /output goes to 0x0+dead, not the paying account/);
  assert.equal(state.ledger.length, 1);
});

test("review service: what the requester describes is compared with the transaction", async () => {
  reset();
  const { json } = await buy({ scheduleId: "0.0.4242", claim: { token: "MOON", amountHbar: 0.5 } });
  assert.match(json.assessment.rules.find((r) => r.name === "onchain_matches_proposal").detail, /you describe MOON, the transaction buys SAUCE; you describe 0\.5 HBAR, the transaction spends 1\.2 HBAR/);
});

test("review service: nothing delivered, nothing charged", async () => {
  reset({ onChain: schedule({ executed: true }) });
  const done = await buy({ scheduleId: "0.0.4242" });
  assert.deepEqual([done.paid.status, done.json.charged, settles(), state.ledger.length], [409, false, 0, 0]);

  reset({ inspectError: Object.assign(new Error("precheck failed"), { status: "INVALID_SCHEDULE_ID" }) });
  const unknown = await buy({ scheduleId: "0.0.4242" });
  assert.deepEqual([unknown.paid.status, unknown.json.charged, settles(), state.ledger.length], [404, false, 0, 0]);

  reset({ inspectError: new Error("node unavailable") });
  const broken = await buy({ scheduleId: "0.0.4242" });
  assert.deepEqual([broken.paid.status, broken.json.charged, settles(), state.ledger.length], [500, false, 0, 0]);
});

test("review service: if the payment does not settle, the assessment is not handed over or booked", async () => {
  reset();
  facilitator.settleOk = false;
  const { paid, json } = await buy({ scheduleId: "0.0.4242" });
  assert.equal(paid.status, 402);
  assert.equal(json.assessment, undefined);
  assert.equal(state.ledger.length, 0);
});

test("review service: our own test payments are marked, never counted as customers", async () => {
  reset();
  facilitator.payer = "0.0.1001"; // one of cfg.ownAccounts
  await buy({ scheduleId: "0.0.4242" });
  assert.equal(state.ledger[0].external, false);

  const log = async () => [
    { body: { type: "review_sold", external: true, price_hbar: 0.75, cost_hbar: 0.32 } },
    { body: { type: "review_sold", external: false, price_hbar: 0.75, cost_hbar: 0 } },
    { body: { type: "verdict" } },
  ];
  const b = await books(cfg, { log, fees: async () => ({ feesHbar: 0.05 }) });
  assert.deepEqual({ sold: b.reviewsSold, revenue: b.revenueHbar, outside: b.fromOutsidePayers, own: b.ourOwnTestPayments, costs: b.costs, net: b.netHbar },
    { sold: 2, revenue: 1.5, outside: { reviews: 1, revenueHbar: 0.75 }, own: { reviews: 1, revenueHbar: 0.75 }, costs: { modelHbar: 0.32, networkFeesHbar: 0.05 }, net: 1.13 });
});

test("review service: a requester's claim is cut to size and treated as data", () => {
  assert.equal(cleanClaim("buy now"), null);
  const c = cleanClaim({ reasoning: " x ".repeat(5000), newsIds: Array(50).fill("a"), news: Array(50).fill({ id: "a", url: "https://e.com/" + "p".repeat(999), body: "b".repeat(9999) }), amountHbar: "abc" });
  assert.deepEqual([c.reasoning.length <= 2000, c.newsIds.length, c.news.length, c.news[0].url.length, c.news[0].body.length, c.amountHbar], [true, 8, 8, 300, 2000, null]);
});
