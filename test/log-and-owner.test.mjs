// Offline tests for two things a reader of the log relies on: who wrote a line, and what the owner key signs.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { PrivateKey } from "@hashgraph/sdk";
import { signedLogMessage, logSigner } from "../src/lib/audit.mjs";
import { keyAddresses } from "../src/lib/mirror.mjs";
import { ownerDecide } from "../src/cycle.mjs";
import { decodeSwapCall, pathFor, SWAP_GAS } from "../src/chain.mjs";
import { routerIface, accountEvm, TESTNET } from "../src/lib/saucerswap.mjs";
import { readConfig } from "../src/lib/config.mjs";

const cfg = readConfig();
const addressOf = (key) => "0x" + key.publicKey.toEvmAddress();

test("log: every line is signed by its writer and fits one HCS chunk", () => {
  const trader = PrivateKey.generateECDSA(), risk = PrivateKey.generateECDSA();
  const text = signedLogMessage("trader", trader, { type: "proposal", token: "SAUCE", percent: 3, amount_hbar: 1.2, news_ids: ["n1"], reasoning: "dip buy", full_sha256: "ab".repeat(32) });
  const line = JSON.parse(text);
  assert.equal(logSigner(line).toLowerCase(), addressOf(trader));
  assert.notEqual(logSigner(line).toLowerCase(), addressOf(risk));
  assert.ok(Buffer.byteLength(text) <= 1024);

  // A long line is shortened first and signed after, so the signature covers exactly what is published.
  const long = signedLogMessage("risk", risk, { type: "verdict", summary: "s".repeat(3000), reasons: ["r".repeat(2000), "q".repeat(1500)], full_sha256: "cd".repeat(32) });
  assert.ok(Buffer.byteLength(long) <= 1024, `line is ${Buffer.byteLength(long)} bytes`);
  assert.equal(logSigner(JSON.parse(long)).toLowerCase(), addressOf(risk));
  assert.equal(JSON.parse(long).full_sha256, "cd".repeat(32));
});

test("log: a changed line, or a line naming someone else, no longer matches its writer", () => {
  const trader = PrivateKey.generateECDSA(), risk = PrivateKey.generateECDSA();
  const line = JSON.parse(signedLogMessage("risk", risk, { type: "verdict", schedule_id: "0.0.1", verdict: "reject" }));
  assert.notEqual(logSigner({ ...line, verdict: "approve" })?.toLowerCase(), addressOf(risk));
  // The trader writes a line that claims to be the risk agent's: the signature is the trader's, not the risk agent's.
  const forged = JSON.parse(signedLogMessage("risk", trader, { type: "verdict", schedule_id: "0.0.1", verdict: "approve" }));
  assert.equal(logSigner(forged).toLowerCase(), addressOf(trader));
  assert.equal(logSigner({ type: "hello" }), null);
  assert.equal(logSigner({ type: "hello", sig: "0x1234" }), null);
});

test("log: the treasury's keys, in order, are the trader's and the risk agent's ENS addresses", () => {
  // The key of 0.0.11716263 exactly as the mirror node returns it (a 2-of-3 list of three secp256k1 keys).
  const real = "2a730802126f0a233a21020ec24eb78960b25e4a6f7c59cdda3682abe697679415d53f5ec5540b4143bc1a0a233a210204afb5adad39242d9480fe2449859a60260b249c781c0e808f459dce56c4c7c00a233a2103a22641681747bc34d3fb18b90cc3684abd877e0c9da6adef216d79eedc4fd38d";
  const keys = keyAddresses(real);
  assert.equal(keys.length, 3);
  assert.deepEqual([keys[0], keys[1]], [cfg.ens.trader.address, cfg.ens.risk.address]);
  assert.deepEqual(keyAddresses(null), []);
});

test("log: a line's SHA-256 can be recomputed from the published record", () => {
  const full = { type: "verdict", schedule_id: "0.0.1", verdict: "reject", reasons: ["a", "b"] };
  const sha = createHash("sha256").update(JSON.stringify(full)).digest("hex");
  const { actor, at, ...fromRecord } = { actor: "risk", at: "2026-12-05T00:00:00.000Z", ...full }; // as stored in a run's events
  assert.equal(createHash("sha256").update(JSON.stringify(fromRecord)).digest("hex"), sha);
});

// ---- Owner ----
const TREASURY = accountEvm(cfg.treasury);
function schedule({ recipient = TREASURY, payer = cfg.treasury, contract = TESTNET.router.toString(), ...rest } = {}) {
  const swap = routerIface.encodeFunctionData("exactInput", [[pathFor(cfg, "SAUCE"), recipient, Math.floor(Date.now() / 1000) + 3000, 120_000_000n, 990n]]);
  const data = routerIface.encodeFunctionData("multicall", [[swap, routerIface.encodeFunctionData("refundETH", [])]]);
  return { executed: false, deleted: false, payer, contract, payableTinybar: 120_000_000n, gas: SWAP_GAS, memo: "", ...decodeSwapCall(Buffer.from(data.slice(2), "hex")), ...rest };
}
function owner({ onChain = schedule(), signFails = false, cancelFails = false } = {}) {
  const steps = [];
  return { steps, io: {
    inspect: async () => { steps.push("inspect"); return onChain; },
    audit: async (type, data) => { steps.push({ type, ...data }); },
    coSign: async () => { steps.push("sign"); if (signFails) throw Object.assign(new Error("failed"), { status: "INVALID_SIGNATURE" }); },
    cancel: async () => { steps.push("cancel"); if (cancelFails) throw Object.assign(new Error("failed"), { status: "SCHEDULE_ALREADY_EXECUTED" }); return "SUCCESS"; },
    executionResult: async () => ({ result: "SUCCESS", transactionId: "0.0.1-1-1" }),
    save: (part, outcome) => ({ ...part, outcome }),
    close: () => {},
  } };
}
const logged = (o) => o.steps.filter((s) => typeof s === "object");

test("owner: approval signs first and logs after, with what was signed read from the transaction", async () => {
  const o = owner();
  const record = await ownerDecide("0.0.4242", "approve", "ok", { io: o.io, cfg });
  assert.equal(record.outcome, "executed_by_owner");
  assert.deepEqual(o.steps.map((s) => (typeof s === "string" ? s : s.type)), ["inspect", "sign", "owner_decision", "executed"]);
  assert.deepEqual(logged(o)[0], { type: "owner_decision", schedule_id: "0.0.4242", decision: "approve", signed: true,
    transaction: { token: "SAUCE", amount_hbar: 1.2, recipient: TREASURY.toLowerCase(), gas: SWAP_GAS, warnings: [] }, note: "ok" });
});

test("owner: overruling a refused trade is allowed, and the log says what was wrong with it", async () => {
  const o = owner({ onChain: schedule({ recipient: "0x000000000000000000000000000000000000dEaD" }) });
  await ownerDecide("0.0.4242", "approve", "", { io: o.io, cfg });
  assert.match(logged(o)[0].transaction.warnings.join("; "), /output goes to 0x0+dead, not the treasury/);
});

test("owner: if the signature fails, the log does not say approved", async () => {
  const o = owner({ signFails: true });
  await assert.rejects(() => ownerDecide("0.0.4242", "approve", "", { io: o.io, cfg }));
  assert.deepEqual(logged(o), [{ type: "owner_decision", schedule_id: "0.0.4242", decision: "approve", signed: false, error: "INVALID_SIGNATURE", note: "" }]);
});

test("owner: the owner key signs only a pending swap paid by the treasury", async () => {
  for (const onChain of [schedule({ payer: "0.0.2" }), schedule({ contract: "0.0.999" }), schedule({ executed: true }), schedule({ deleted: true }),
    { executed: false, deleted: false, payer: cfg.treasury, contract: null, kind: "TopicDeleteTransaction" }]) {
    const o = owner({ onChain });
    await assert.rejects(() => ownerDecide("0.0.4242", "approve", "", { io: o.io, cfg }), /will not sign it|nothing to approve/);
    assert.deepEqual(o.steps, ["inspect"]);
  }
  await assert.rejects(() => ownerDecide("nope", "approve"), /not a schedule ID/);
  await assert.rejects(() => ownerDecide("0.0.1", "maybe"), /"approve" or "reject"/);
});

test("owner: reject deletes the schedule and logs whether that worked", async () => {
  const o = owner();
  assert.equal((await ownerDecide("0.0.4242", "reject", "no", { io: o.io, cfg })).outcome, "rejected_by_owner");
  assert.deepEqual(o.steps, ["cancel", { type: "owner_decision", schedule_id: "0.0.4242", decision: "reject", schedule_deleted: true, note: "no" }]);
  const late = owner({ cancelFails: true });
  await ownerDecide("0.0.4242", "reject", "", { io: late.io, cfg });
  assert.equal(logged(late)[0].schedule_deleted, false);
});

// v2 lines (HCS #53-#66) were signed over their exact JSON text, with `sig` appended as the last field.
test("logSigner accepts the v2 line format (signed over the exact JSON text)", async () => {
  const { ethers } = await import("ethers");
  const { logSigner } = await import("../src/lib/audit.mjs");
  const w = ethers.Wallet.createRandom();
  const base = JSON.stringify({ v: 2, topic: "0.0.1", actor: "risk", at: "2026-12-05T00:00:00Z", type: "verdict", reasons: ["é ✓"] });
  const line = JSON.parse(`${base.slice(0, -1)},"sig":"${w.signMessageSync(base)}"}`);
  assert.equal(logSigner(line), w.address);
  assert.notEqual(logSigner({ ...line, type: "verdicts" }), w.address);
});
