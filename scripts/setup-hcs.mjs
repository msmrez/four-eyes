// Creates the audit topic (once) and writes a test message from each actor.
import { TopicCreateTransaction, KeyList } from "@hashgraph/sdk";
import { loadEnvFile } from "../src/lib/env.mjs";
import { operatorClient, parseKey, hashscan } from "../src/lib/hedera.mjs";
import { readConfig, updateConfig } from "../src/lib/config.mjs";
import { logEvent, readLog } from "../src/lib/audit.mjs";

const { client } = operatorClient();
client.setMaxAttempts(30);
const a = loadEnvFile("agents.env");
const T = parseKey(a.TRADER_KEY), R = parseKey(a.RISK_KEY), O = parseKey(a.OWNER_KEY);

let cfg = readConfig();
if (!cfg.treasury) cfg = updateConfig({ treasury: a.TREASURY_ID });

if (!cfg.auditTopic) {
  const tx = await new TopicCreateTransaction()
    .setTopicMemo("Four Eyes audit log")
    .setSubmitKey(new KeyList([T.publicKey, R.publicKey, O.publicKey], 1))
    .setAdminKey(O.publicKey)
    .freezeWith(client);
  await tx.sign(O);
  const rx = await (await tx.execute(client)).getReceipt(client);
  cfg = updateConfig({ auditTopic: rx.topicId.toString() });
  console.log("Created topic", cfg.auditTopic, hashscan("topic", cfg.auditTopic));
}

for (const [actor, key] of [["trader", T], ["risk", R], ["owner", O]]) {
  const r = await logEvent(client, cfg.auditTopic, actor, key, { type: "hello", note: "setup check" });
  console.log(actor, "->", r);
}

await new Promise((r) => setTimeout(r, 6000));
const log = await readLog(cfg.auditTopic);
console.log("Mirror node has", log.length, "messages. Last:", JSON.stringify(log.at(-1)?.body));
client.close();
