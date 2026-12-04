// Buy one review from the risk agent's service, the way another agent would: ask, get "402 Payment Required" with
// the price, sign an HBAR payment, ask again, get the signed assessment. Then check the signature.
//
//   node scripts/buy-review.mjs <scheduleId> [--url http://127.0.0.1:8788] [--reasoning "why this trade"]
//
// Who pays: BUYER_ACCOUNT_ID and BUYER_PRIVATE_KEY from the environment (an outside customer), otherwise the
// operator account in ~/.config/foureyes/hedera.env. The second is our own money: the service marks such a sale
// as "our own test payment", not as revenue from a customer.
import { ethers } from "ethers";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { createClientHederaSigner, PrivateKey } from "@x402/hedera";
import { loadEnvFile } from "../src/lib/env.mjs";
import { readConfig } from "../src/lib/config.mjs";
import { canonical } from "../src/lib/canonical.mjs";

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const scheduleId = args.find((a) => /^0\.0\.\d+$/.test(a));
if (!scheduleId) {
  console.error('Usage: node scripts/buy-review.mjs <scheduleId> [--url http://127.0.0.1:8788] [--reasoning "why this trade"]');
  process.exit(1);
}
const url = (flag("--url") ?? "http://127.0.0.1:8788").replace(/\/$/, "") + "/review";
const reasoning = flag("--reasoning");
const NETWORK = "hedera:testnet";
const MAX_TINYBAR = 200_000_000n; // never pay more than 2 HBAR for one review

const env = loadEnvFile("hedera.env");
const accountId = process.env.BUYER_ACCOUNT_ID ?? env.HEDERA_ACCOUNT_ID;
const keyText = (process.env.BUYER_PRIVATE_KEY ?? env.HEDERA_PRIVATE_KEY ?? "").trim().replace(/^0x/, "");
if (!accountId || !keyText) throw new Error("No buyer: set BUYER_ACCOUNT_ID and BUYER_PRIVATE_KEY, or fill ~/.config/foureyes/hedera.env");
const key = keyText.length > 64 && keyText.startsWith("30") ? PrivateKey.fromStringDer(keyText) : PrivateKey.fromStringECDSA(keyText);

const client = new x402HTTPClient(x402Client.fromConfig({
  schemes: [{ network: NETWORK, client: new ExactHederaScheme(createClientHederaSigner(accountId, key, { network: NETWORK })) }],
  // HBAR has to be allowed explicitly, with a ceiling: the client refuses any price above it.
  spendControls: { allowedAssets: [{ network: NETWORK, asset: "0.0.0", maxAmountPerPayment: MAX_TINYBAR.toString() }] },
}));

const request = (headers = {}) => fetch(url, {
  method: "POST", headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify({ scheduleId, ...(reasoning ? { claim: { reasoning } } : {}) }),
});

const first = await request();
if (first.status !== 402) {
  console.error(`Expected "402 Payment Required", got ${first.status}: ${(await first.text()).slice(0, 300)}`);
  process.exit(1);
}
const firstBody = await first.text();
const required = client.getPaymentRequiredResponse((name) => first.headers.get(name), firstBody ? JSON.parse(firstBody) : undefined);
const offer = required.accepts[0];
console.log(`Price: ${Number(offer.amount) / 1e8} HBAR to ${offer.payTo} on ${offer.network} (network fee paid by ${offer.extra?.feePayer})`);

const payment = await client.createPaymentPayload(required); // a signed transfer the facilitator may submit, once
const paid = await request(client.encodePaymentSignatureHeader(payment));
const text = await paid.text();
if (!paid.ok) {
  console.error(`Not delivered (${paid.status}), so not charged: ${text.slice(0, 400)}`);
  process.exit(1);
}
const settlement = client.getPaymentSettleResponse((name) => paid.headers.get(name));
const { assessment, signature, signer } = JSON.parse(text);

console.log(`Paid from ${accountId}: ${settlement.transaction}`);
console.log(`Verdict on ${assessment.scheduleId} (payer ${assessment.account}): ${assessment.verdict.toUpperCase()}${assessment.modelReviewed ? "" : " (fixed rules only)"}`);
console.log(`  ${assessment.summary}`);
for (const r of assessment.rules) console.log(`  ${r.passed ? "ok  " : "FAIL"} ${r.name}: ${r.detail}`);

// Who signed it? Recover the address from the signature, then compare with what the ENS name resolves to.
const recovered = ethers.verifyMessage(canonical(assessment), signature);
console.log(`Signature: ${recovered === signer ? "valid" : "INVALID"}, made by ${recovered}`);
const ens = readConfig().ens?.risk;
if (ens?.name) {
  const onEns = await new ethers.JsonRpcProvider(process.env.SEPOLIA_RPC ?? "https://ethereum-sepolia-rpc.publicnode.com", "sepolia").resolveName(ens.name).catch(() => null);
  console.log(onEns ? `${ens.name} resolves to ${onEns}: ${onEns.toLowerCase() === recovered.toLowerCase() ? "the same key signed this assessment" : "NOT the signer"}` : `(could not resolve ${ens.name} right now; config says ${ens.address})`);
}
