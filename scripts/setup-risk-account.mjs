// Give the risk agent a Hedera account of its own. Idempotent.
//
// Until now the risk agent was only a key on the treasury, and the human's operator account paid for everything
// it did. With its own account it:
//   - pays its own fees (co-signing, log messages), so its process needs the risk key and nothing else;
//   - can be paid: reviews sold over x402 land here (scripts/review-service.mjs);
//   - shows up under its own name in the log (the mirror node records who paid for each message).
// The account's key is the risk key, and its EVM address is the address risk.foureyes.eth resolves to.
import { AccountCreateTransaction, Hbar } from "@hashgraph/sdk";
import { operatorClient, parseKey, hashscan } from "../src/lib/hedera.mjs";
import { loadRoleKey } from "../src/lib/env.mjs";
import { readConfig, updateConfig } from "../src/lib/config.mjs";
import { accountInfo } from "../src/lib/mirror.mjs";

const FUND_HBAR = Number(process.env.FUND_HBAR ?? 10);
const cfg = readConfig();
const { client, operatorId } = operatorClient();
client.setMaxAttempts(30);
const R = parseKey(loadRoleKey("risk"));
const evm = "0x" + R.publicKey.toEvmAddress();

let account = cfg.riskAgent?.account;
if (account) {
  console.log(`The risk agent already has account ${account}`);
} else {
  // Someone may already have sent HBAR to this address, which creates the account.
  const existing = await accountInfo(evm).catch(() => null);
  if (existing?.account) {
    account = existing.account;
    console.log(`Found an existing account for ${evm}: ${account}`);
  } else {
    const tx = await new AccountCreateTransaction()
      .setECDSAKeyWithAlias(R.publicKey)
      .setInitialBalance(new Hbar(FUND_HBAR))
      .setAccountMemo("Four Eyes risk agent (risk.foureyes.eth)")
      .freezeWith(client);
    await tx.sign(R); // the new account's key must agree to be its alias
    account = (await (await tx.execute(client)).getReceipt(client)).accountId.toString();
    console.log(`Created ${account} with ${FUND_HBAR} HBAR`, hashscan("account", account));
  }
}
if (cfg.ens?.risk?.address && cfg.ens.risk.address.toLowerCase() !== evm.toLowerCase()) {
  console.log(`WARNING: ${cfg.ens.risk.name} resolves to ${cfg.ens.risk.address}, but the risk key's address is ${evm}`);
}
// ownAccounts: payments from these are our own tests, never counted as revenue from customers.
const ownAccounts = [...new Set([...(cfg.ownAccounts ?? []), operatorId.toString(), cfg.treasury, account])];
updateConfig({ riskAgent: { account, evm }, ownAccounts });
console.log(`config/testnet.json: riskAgent.account = ${account} (EVM ${evm}); ownAccounts = ${ownAccounts.join(", ")}`);
console.log("From now on the risk agent pays its own fees and can be paid: node scripts/review-service.mjs");
client.close();
