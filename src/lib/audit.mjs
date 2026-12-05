// Audit log on Hedera Consensus Service. The topic's submit key is 1 of [trader, risk, owner], so nobody else can
// write to it. That alone does not say WHICH of the three wrote a message (the mirror node does not show who signed),
// so since v2 every message also carries its author's own signature: EIP-191 over the exact message bytes, with the
// same secp256k1 key the actor holds on the treasury. Anyone can recover the signer and compare it with the address on
// the actor's ENS name (the public page does this in the browser).
import { TopicMessageSubmitTransaction, TopicId } from "@hashgraph/sdk";
import { ethers } from "ethers";

export const MIRROR = "https://testnet.mirrornode.hedera.com/api/v1";

// event: { type: "proposal" | "verdict" | "signature" | "result" | "owner_decision" | ..., ...fields }
export async function logEvent(client, topicId, actor, actorKey, event) {
  // Trim first (leaving room for the signature), then sign the exact bytes, then append the signature as the last field.
  const base = JSON.stringify(fit({ v: 2, topic: topicId.toString(), actor, at: new Date().toISOString(), ...event }, 860));
  const sig = new ethers.Wallet("0x" + actorKey.toStringRaw()).signMessageSync(base);
  const message = `${base.slice(0, -1)},"sig":"${sig}"}`;
  const tx = await new TopicMessageSubmitTransaction()
    .setTopicId(TopicId.fromString(topicId.toString()))
    .setMessage(message)
    .freezeWith(client);
  await tx.sign(actorKey);
  const receipt = await (await tx.execute(client)).getReceipt(client);
  return { sequence: Number(receipt.topicSequenceNumber), status: receipt.status.toString() };
}

// Read the log back from the mirror node (in consensus order).
export async function readLog(topicId, { limit = 100 } = {}) {
  const r = await fetch(`${MIRROR}/topics/${topicId}/messages?limit=${limit}&order=asc`);
  const j = await r.json();
  return (j.messages ?? []).map((m) => {
    let body;
    try { body = JSON.parse(Buffer.from(m.message, "base64").toString("utf8")); } catch { body = null; }
    const raw = Buffer.from(m.message, "base64").toString("utf8");
    return { sequence: m.sequence_number, consensusAt: m.consensus_timestamp, body, raw, signer: signerOf(raw) };
  });
}

// The address that signed a v2 message, or null for older unsigned ones. The signed bytes are the message without
// its trailing ,"sig":"0x…" field.
const SIGNED = /^([\s\S]*),"sig":"(0x[0-9a-fA-F]{130})"\}$/;
export function signerOf(raw) {
  const m = SIGNED.exec(raw);
  if (!m) return null;
  try { return ethers.verifyMessage(`${m[1]}}`, m[2]); } catch { return null; }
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
