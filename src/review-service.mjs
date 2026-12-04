// The risk agent sells reviews: POST /review { scheduleId } costs a fixed price in HBAR, paid per call over x402
// (the "exact" scheme on Hedera: the buyer signs an HBAR transfer to the risk agent's own account, a public
// facilitator checks it, pays the network fee and submits it). The buyer gets back an assessment signed with the
// key behind risk.foureyes.eth. Every sale, with what it cost to produce, goes to the public log.
//
//   GET  /         what this is, the price, where to pay            free
//   GET  /books    revenue and costs so far, with links             free
//   POST /review   { scheduleId, claim?: { reasoning, newsIds, news, token, amountHbar } }   paid
//
// Payment is taken only for a delivered assessment: a bad request, an unknown or finished schedule, or an error
// on our side ends before settlement.
import { createServer } from "node:http";
import { ethers } from "ethers";
import { x402ResourceServer, HTTPFacilitatorClient, x402HTTPResourceServer, FacilitatorResponseError } from "@x402/core/server";
import { ExactHederaScheme } from "@x402/hedera/exact/server";
import { readConfig } from "./lib/config.mjs";
import { actor, hashscan } from "./lib/hedera.mjs";
import { loadRoleKey } from "./lib/env.mjs";
import { logEvent, readLog } from "./lib/audit.mjs";
import { accountInfo, hbarOutflow, feesPaid } from "./lib/mirror.mjs";
import { snapshot, priceImpact } from "./market.mjs";
import { inspectSchedule } from "./chain.mjs";
import { riskReview } from "./agents/risk.mjs";
import { publishedPolicyCheck } from "./ens/policy-check.mjs";
import { assessSchedule, signAssessment } from "./assess.mjs";

export const DEFAULTS = { network: "hedera:testnet", facilitator: "https://api.testnet.blocky402.com", priceHbar: 0.75, port: 8788 };
const HBAR_ASSET = "0.0.0"; // native HBAR in the x402 Hedera scheme; amounts are in tinybars
const MAX_BODY = 32 * 1024;

// The service's hands: Hedera with the risk agent's own account and key, the mirror node, ENS, the model.
export function liveServiceIo(cfg) {
  if (!cfg.riskAgent?.account) throw new Error("The risk agent has no Hedera account of its own yet: run node scripts/setup-risk-account.mjs");
  const { client, keys } = actor(["risk"], { ownAccount: cfg.riskAgent.account });
  return {
    wallet: new ethers.Wallet("0x" + loadRoleKey("risk").replace(/^0x/, "")),
    inspect: (scheduleId) => inspectSchedule(client, scheduleId),
    accountInfo: (account) => accountInfo(account),
    snapshot: (account) => snapshot(cfg, {}, { account }),
    impact: (market, symbol, amountTinybar, from) => priceImpact(cfg, market, symbol, amountTinybar, { from }),
    outflow: (account) => hbarOutflow(account),
    publishedPolicy: () => publishedPolicyCheck(),
    review: (input) => riskReview(input),
    ledger: (entry) => logEvent(client, cfg.auditTopic, "risk", keys.risk, entry),
    books: () => books(cfg),
    close: () => client.close(),
  };
}

// Revenue and costs, from public records only: sales from the log, network fees from the account's transactions.
export async function books(cfg, { log = readLog, fees = feesPaid } = {}) {
  const sales = (await log(cfg.auditTopic, { limit: 100 })).map((m) => m.body).filter((b) => b?.type === "review_sold");
  const sum = (xs, f) => Math.round(xs.reduce((a, x) => a + (Number(f(x)) || 0), 0) * 1e6) / 1e6;
  const outside = sales.filter((s) => s.external);
  const account = cfg.riskAgent?.account ?? null;
  const network = account ? await fees(account).catch(() => null) : null;
  const revenueHbar = sum(sales, (s) => s.price_hbar);
  const modelCostHbar = sum(sales, (s) => s.cost_hbar);
  return {
    agent: cfg.ens?.risk?.name ?? "risk agent", account, accountOnHashScan: account ? hashscan("account", account) : null,
    reviewsSold: sales.length, revenueHbar,
    fromOutsidePayers: { reviews: outside.length, revenueHbar: sum(outside, (s) => s.price_hbar) },
    ourOwnTestPayments: { reviews: sales.length - outside.length, revenueHbar: sum(sales.filter((s) => !s.external), (s) => s.price_hbar) },
    costs: { modelHbar: modelCostHbar, networkFeesHbar: network?.feesHbar ?? null },
    netHbar: Math.round((revenueHbar - modelCostHbar - (network?.feesHbar ?? 0)) * 1e6) / 1e6,
    ledger: hashscan("topic", cfg.auditTopic),
    note: "Only payments from accounts that are not ours count as revenue from customers; our own test payments are listed apart. Model cost is an estimate from token counts; network fees are what the agent's account was charged.",
  };
}

export async function createReviewService({ cfg = readConfig(), io, log = console.log, facilitatorUrl, payTo, priceHbar, network } = {}) {
  io ??= liveServiceIo(cfg);
  const conf = { ...DEFAULTS, ...(cfg.review ?? {}) };
  network ??= conf.network;
  payTo ??= cfg.riskAgent?.account;
  priceHbar ??= conf.priceHbar;
  facilitatorUrl ??= conf.facilitator;
  if (!payTo) throw new Error("No account to be paid to (cfg.riskAgent.account)");
  const priceTinybar = BigInt(Math.round(priceHbar * 1e8));
  const serviceName = cfg.ens?.risk?.name ?? "four-eyes risk agent";
  const ownAccounts = new Set([cfg.treasury, payTo, ...(cfg.ownAccounts ?? [])]);

  const resourceServer = new x402ResourceServer(new HTTPFacilitatorClient({ url: facilitatorUrl })).register(network, new ExactHederaScheme());
  const paid = new x402HTTPResourceServer(resourceServer, {
    "POST /review": {
      accepts: { scheme: "exact", network, payTo, price: { asset: HBAR_ASSET, amount: priceTinybar.toString() } },
      description: "Independent risk review of a scheduled SaucerSwap swap on Hedera: the transaction decoded from the schedule, fixed rules, optional model review. Signed assessment.",
      mimeType: "application/json", serviceName,
    },
  });
  await paid.initialize(); // asks the facilitator what it supports (network, fee payer)

  const json = (res, status, body, headers = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  };
  const about = () => ({
    service: serviceName, what: "Risk review of a pending SaucerSwap swap schedule on Hedera, as a signed assessment. It never signs your schedule.",
    price: { hbar: priceHbar, tinybar: priceTinybar.toString() }, payTo, network, protocol: "x402 v2, scheme exact, asset 0.0.0 (HBAR)", facilitator: facilitatorUrl,
    signer: io.wallet.address, signerIs: `the address ${serviceName} resolves to`,
    call: 'POST /review {"scheduleId":"0.0.x","claim":{"reasoning":"why this trade","newsIds":["a"],"news":[{"id":"a","source":"example.com","url":"https://example.com/x","headline":"...","body":"..."}]}} (claim is optional; without reasoning only the fixed rules run)',
    books: "/books",
  });

  async function review(req, res, url) {
    let raw = "";
    for await (const chunk of req) { raw += chunk; if (raw.length > MAX_BODY) return json(res, 413, { error: "request body too large" }); }
    let body;
    try { body = raw ? JSON.parse(raw) : {}; } catch { return json(res, 400, { error: "the body must be JSON" }); }
    if (!/^0\.0\.\d{1,12}$/.test(String(body?.scheduleId ?? ""))) return json(res, 400, { error: 'scheduleId is required, like "0.0.12345"' });

    const header = (name) => { const v = req.headers[name.toLowerCase()]; return Array.isArray(v) ? v[0] : v; };
    const adapter = {
      getHeader: header, getMethod: () => req.method, getPath: () => url.pathname, getUrl: () => url.toString(),
      getAcceptHeader: () => header("accept") ?? "", getUserAgent: () => header("user-agent") ?? "",
      getQueryParams: () => Object.fromEntries(url.searchParams), getQueryParam: (n) => url.searchParams.get(n) ?? undefined, getBody: () => body,
    };
    const context = { adapter, path: url.pathname, decodedPath: url.pathname, method: req.method, paymentHeader: header("payment-signature") || header("x-payment") };
    const result = await paid.processHTTPRequest(context);
    if (result.type === "payment-error") return json(res, result.response.status, result.response.body ?? {}, result.response.headers);
    if (result.type !== "payment-verified") return json(res, 500, { error: "this route should require payment" });

    // The payment is valid but not yet taken. Do the work; take the payment only for a delivered assessment.
    const noCharge = async (status, message, error) => {
      await result.cancellationDispatcher.cancel(error ? { reason: "handler_threw", error } : { reason: "handler_failed", responseStatus: status }).catch(() => {});
      return json(res, status, { error: message, charged: false });
    };
    let out;
    try {
      out = await assessSchedule(body.scheduleId, { claim: body.claim, io, cfg, serviceName });
    } catch (e) {
      const unknown = /INVALID_SCHEDULE_ID|SCHEDULE_DELETED/.test(String(e.status ?? e.message));
      log(`review of ${body.scheduleId} failed: ${e.message}`);
      return noCharge(unknown ? 404 : 500, unknown ? `no schedule ${body.scheduleId} on ${network}` : "the review could not be completed", e);
    }
    if (!out.pending) return noCharge(409, `schedule ${body.scheduleId} is already ${out.state}: nothing to review`);

    const signed = await signAssessment(out.assessment, io.wallet);
    const responseBody = Buffer.from(JSON.stringify(signed));
    const settle = await paid.processSettlement(result.paymentPayload, result.paymentRequirements, result.declaredExtensions,
      { request: context, responseBody, responseHeaders: { "content-type": "application/json" } }, undefined, result.beforeHandlerSettlement);
    if (!settle.success) return json(res, settle.response.status, settle.response.body ?? {}, settle.response.headers);

    // Books: one public line per sale, with what it cost. A failed log write does not undo a delivered review.
    const costHbar = out.hbarUsd ? Math.round((out.costUsd / out.hbarUsd) * 1e6) / 1e6 : null;
    await Promise.resolve(io.ledger({
      type: "review_sold", schedule_id: body.scheduleId, account: out.assessment.account, verdict: out.assessment.verdict, model_reviewed: out.assessment.modelReviewed,
      payer: settle.payer ?? null, external: Boolean(settle.payer) && !ownAccounts.has(settle.payer), price_hbar: priceHbar, payment_tx: settle.transaction ?? null,
      cost_usd: Math.round(out.costUsd * 1e5) / 1e5, cost_hbar: costHbar,
    })).catch((e) => log(`sale of ${body.scheduleId} not written to the log: ${e.message}`));
    log(`sold a review of ${body.scheduleId} to ${settle.payer}: ${out.assessment.verdict}, ${priceHbar} HBAR, payment ${settle.transaction}`);
    return json(res, 200, responseBody.toString(), { ...settle.headers, "cache-control": "private, no-store" });
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);
      if (req.method === "GET" && url.pathname === "/") return json(res, 200, about());
      if (req.method === "GET" && url.pathname === "/books") return json(res, 200, await io.books());
      if (req.method === "POST" && url.pathname === "/review") return await review(req, res, url);
      return json(res, 404, { error: "not found", try: "GET /" });
    } catch (e) {
      if (res.headersSent) return res.end();
      if (e instanceof FacilitatorResponseError) return json(res, 502, { error: `payment facilitator: ${e.message}`, charged: false });
      log(`error: ${e.stack ?? e.message}`);
      return json(res, 500, { error: "internal error", charged: false });
    }
  });
  return { server, about, priceTinybar, close: () => { server.close(); io.close?.(); } };
}
