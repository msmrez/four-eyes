// Audit log on Hedera Consensus Service. The topic's submit key is 1 of [trader, risk, owner], so nobody else can
// write to it. That alone says "one of the three wrote this line", not which one, so every line also carries the
// writer's own signature over its content, made with the key that actor holds on the treasury.
import { TopicMessageSubmitTransaction, TopicId } from "@hashgraph/sdk";
import { ethers } from "ethers";
import { canonical } from "./canonical.mjs";

export const MIRROR = "https://testnet.mirrornode.hedera.com/api/v1";

const SIGNATURE_ROOM = 150; // bytes of the 1024-byte chunk kept free for the signature

// One line of the log: the event, cut to fit one HCS chunk, then signed by the actor (EIP-191 over the canonical
// JSON of the line without `sig`). To check a line, recover the address from `sig` and compare it with the keys on
// the treasury, or with the address the actor's ENS name resolves to (logSigner below, web/ens.js in the browser,
// scripts/verify-log.mjs for the whole log).
export function signedLogMessage(actor, actorKey, event, at = new Date().toISOString()) {
  const body = fit({ v: 1, actor, at, ...event }, 1000 - SIGNATURE_ROOM);
  let sig = null;
  try { sig = new ethers.Wallet("0x" + actorKey.toStringRaw()).signMessageSync(canonical(body)); } catch { /* not a secp256k1 key: the line goes out unsigned */ }
  return JSON.stringify(sig ? { ...body, sig } : body);
}

// The address that signed a log line (a parsed message), or null if it is unsigned or the signature is malformed.
// v2 lines (HCS #53-#66, written on 2026-12-05 by an earlier build) were signed over their exact JSON text instead of
// the canonical form: the same text is the parsed line re-serialized without `sig` (key order survives parsing).
export const signedText = (body) => (body?.v === 2 ? JSON.stringify(body) : canonical(body));
export function logSigner(message) {
  const { sig, ...body } = message ?? {};
  if (typeof sig !== "string") return null;
  try { return ethers.verifyMessage(signedText(body), sig); } catch { return null; }
}

// event: { type: "proposal" | "verdict" | "signature" | "result" | "owner_decision" | ..., ...fields }
export async function logEvent(client, topicId, actor, actorKey, event) {
  const message = signedLogMessage(actor, actorKey, event);
  const tx = await new TopicMessageSubmitTransaction()
    .setTopicId(TopicId.fromString(topicId.toString()))
    .setMessage(message)
    .freezeWith(client);
  await tx.sign(actorKey);
  const receipt = await (await tx.execute(client)).getReceipt(client);
  return { sequence: Number(receipt.topicSequenceNumber), status: receipt.status.toString() };
}

const decode = (m) => {
  let body;
  try { body = JSON.parse(Buffer.from(m.message, "base64").toString("utf8")); } catch { body = null; }
  return { sequence: m.sequence_number, consensusAt: m.consensus_timestamp, payer: m.payer_account_id ?? null, body };
};

// Read the log back from the mirror node: the newest `limit` messages, oldest first. (Asking for the oldest ones
// would hide every new message once the topic holds more than `limit`.)
export async function readLog(topicId, { limit = 100 } = {}) {
  const r = await fetch(`${MIRROR}/topics/${topicId}/messages?limit=${limit}&order=desc`);
  const j = await r.json();
  return (j.messages ?? []).map(decode).reverse();
}

// One message by its sequence number. The mirror node is a few seconds behind consensus, so a message that was
// just written may not be there yet: retry for a while before giving up (returns null).
export async function readMessage(topicId, sequence, { tries = 20, waitMs = 1500 } = {}) {
  for (let i = 0; i < tries; i++) {
    const r = await fetch(`${MIRROR}/topics/${topicId}/messages/${sequence}`).catch(() => null);
    if (r?.ok) return decode(await r.json());
    if (i < tries - 1) await new Promise((done) => setTimeout(done, waitMs));
  }
  return null;
}

// Keep an HCS message under one chunk (1024 bytes) by shortening the longest strings.
export function fit(event, max = 1000) {
  const e = JSON.parse(JSON.stringify(event));
  const size = () => Buffer.byteLength(JSON.stringify(e));
  for (let guard = 0; size() > max && guard < 200; guard++) {
    let best = null;
    const visit = (obj, key) => {
      const v = obj[key];
      if (typeof v === "string" && key !== "full_sha256" && (!best || v.length > best.obj[best.key].length)) best = { obj, key };
      else if (v && typeof v === "object") for (const k of Object.keys(v)) visit(v, k);
    };
    for (const k of Object.keys(e)) visit(e, k);
    if (!best || best.obj[best.key].length < 20) break;
    const s = best.obj[best.key];
    best.obj[best.key] = s.slice(0, Math.floor(s.length * 0.8)) + "…";
  }
  return e;
}
