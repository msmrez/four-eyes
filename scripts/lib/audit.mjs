// Audit log on Hedera Consensus Service. Each actor signs its own messages with its own key;
// the topic's submit key is 1 of [trader, risk, owner], so nobody else can write to it.
import { TopicMessageSubmitTransaction, TopicId } from "@hashgraph/sdk";

export const MIRROR = "https://testnet.mirrornode.hedera.com/api/v1";

// event: { type: "proposal" | "verdict" | "signature" | "result" | "owner_decision" | ..., ...fields }
export async function logEvent(client, topicId, actor, actorKey, event) {
  const message = JSON.stringify({ v: 1, actor, at: new Date().toISOString(), ...event });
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
    return { sequence: m.sequence_number, consensusAt: m.consensus_timestamp, body };
  });
}
