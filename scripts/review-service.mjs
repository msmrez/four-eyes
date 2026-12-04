// Start the risk agent's paid review service (src/review-service.mjs). It holds the risk key only and is paid
// into the risk agent's own Hedera account (create it once with scripts/setup-risk-account.mjs).
//
//   node scripts/review-service.mjs                 http://127.0.0.1:8788, for local tests with scripts/buy-review.mjs
//   HOST=0.0.0.0 PORT=8788 node scripts/review-service.mjs    reachable by other machines (put TLS in front of it)
import { createReviewService, DEFAULTS } from "../src/review-service.mjs";

const PORT = Number(process.env.PORT ?? DEFAULTS.port);
const HOST = process.env.HOST ?? "127.0.0.1";
const stamp = (line) => console.log(`${new Date().toISOString().slice(11, 19)} ${line}`);

const service = await createReviewService({ log: stamp });
const about = service.about();
service.server.listen(PORT, HOST, () => {
  console.log(`${about.service} review service: http://${HOST}:${PORT}`);
  console.log(`  price ${about.price.hbar} HBAR per review, paid to ${about.payTo} on ${about.network} (x402, facilitator ${about.facilitator})`);
  console.log(`  assessments are signed by ${about.signer}`);
  console.log(`  try it: node scripts/buy-review.mjs <scheduleId>`);
});
