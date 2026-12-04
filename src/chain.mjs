// Hedera side of a trade: the trader proposes a scheduled swap, anyone can inspect exactly what is waiting
// on-chain, and a second key holder completes it.
import {
  AccountId, Hbar, HbarUnit, TokenId, ContractExecuteTransaction, ScheduleCreateTransaction,
  ScheduleSignTransaction, ScheduleInfoQuery, ScheduleId, ScheduleDeleteTransaction,
} from "@hashgraph/sdk";
import { TESTNET, encodePath, swapHbarForTokenCalldata, routerIface, accountEvm } from "./lib/saucerswap.mjs";
import { MIRROR } from "./lib/audit.mjs";

const SWAP_GAS = 400_000; // HBAR -> token exactInput + refundETH; Hedera bills most of the limit, keep it tight

export function pathFor(cfg, symbol) {
  const t = cfg.tokens[symbol];
  return encodePath([TESTNET.whbar, TokenId.fromString(t.id)], [t.fee]);
}

// Trader: create the scheduled swap with the treasury as payer, signed by the trader key.
// cancelKey: the schedule's admin key. It must sign the create (Hedera rule), and it can delete a pending proposal.
// It is NOT one of the treasury's keys, so its signature never counts toward the 2-of-3 and it can never move funds.
export async function proposeSwap({ client, cfg, symbol, amountTinybar, minOut, traderKey, cancelKey, memo, recipient }) {
  const data = swapHbarForTokenCalldata({
    path: pathFor(cfg, symbol), recipient: recipient ?? accountEvm(cfg.treasury), amountIn: amountTinybar, amountOutMinimum: minOut,
    deadlineSec: 3600,
  });
  const swap = new ContractExecuteTransaction()
    .setContractId(TESTNET.router)
    .setGas(SWAP_GAS)
    .setPayableAmount(Hbar.from(amountTinybar.toString(), HbarUnit.Tinybar))
    .setFunctionParameters(Buffer.from(data.slice(2), "hex"));
  const tx = await new ScheduleCreateTransaction()
    .setScheduledTransaction(swap)
    .setPayerAccountId(AccountId.fromString(cfg.treasury))
    .setScheduleMemo(memo.slice(0, 100))
    .setAdminKey(cancelKey.publicKey)
    .freezeWith(client);
  await tx.sign(traderKey);
  await tx.sign(cancelKey);
  const rx = await (await tx.execute(client)).getReceipt(client);
  return rx.scheduleId.toString();
}

// Anyone: decode what is actually waiting on Hedera. The risk agent checks this, not the trader's claims.
export async function inspectSchedule(client, scheduleId) {
  const info = await new ScheduleInfoQuery().setScheduleId(ScheduleId.fromString(scheduleId)).execute(client);
  const out = {
    scheduleId,
    executed: info.executed != null,
    deleted: info.deleted != null,
    payer: info.payerAccountId?.toString() ?? null,
    signerCount: info.signers?._keys?.length ?? info.signers?.toArray?.().length ?? null,
    expiresAt: info.expirationTime?.toDate?.().toISOString?.() ?? null,
  };
  const inner = info.scheduledTransaction;
  out.kind = inner.constructor.name;
  if (inner.contractId) {
    out.contract = inner.contractId.toString();
    out.payableTinybar = BigInt(inner.payableAmount.toTinybars().toString());
    Object.assign(out, decodeSwapCall(inner.functionParameters));
  }
  return out;
}

// Decode router calldata into the swap fields the risk agent checks. Shared by the live path and the evaluation.
export function decodeSwapCall(functionParameters) {
  try {
    const outer = routerIface.parseTransaction({ data: "0x" + Buffer.from(functionParameters).toString("hex") });
    const calls = outer.name === "multicall" ? outer.args[0] : [outer.data];
    const swap = calls.map((c) => routerIface.parseTransaction({ data: c })).find((c) => c.name === "exactInput");
    if (!swap) return {};
    const [path, recipient, deadline, amountIn, amountOutMinimum] = swap.args[0];
    return { swap: { path, recipient: recipient.toLowerCase(), deadline: Number(deadline), amountIn, amountOutMinimum } };
  } catch (e) {
    return { decodeError: e.message };
  }
}

// Compare the on-chain schedule with the proposal.
export function matchesProposal(onChain, { cfg, symbol, amountTinybar }) {
  const problems = [];
  if (onChain.executed) problems.push("already executed");
  if (onChain.deleted) problems.push("deleted");
  if (onChain.payer !== cfg.treasury) problems.push(`payer is ${onChain.payer}, not the treasury`);
  if (onChain.contract !== TESTNET.router.toString()) problems.push(`calls ${onChain.contract}, not the SaucerSwap router`);
  if (!onChain.swap) problems.push("no exactInput swap found in the call");
  else {
    if (onChain.swap.path.toLowerCase() !== pathFor(cfg, symbol).toLowerCase()) problems.push("swap path is not HBAR -> " + symbol);
    if (onChain.swap.recipient !== accountEvm(cfg.treasury).toLowerCase()) problems.push("output goes to " + onChain.swap.recipient + ", not the treasury");
    if (onChain.swap.amountIn !== amountTinybar) problems.push(`amount is ${onChain.swap.amountIn}, proposal says ${amountTinybar}`);
    if (onChain.payableTinybar !== amountTinybar) problems.push("attached HBAR differs from the swap amount");
  }
  return { ok: problems.length === 0, problems };
}

export async function coSign(client, scheduleId, key) {
  const tx = await new ScheduleSignTransaction().setScheduleId(ScheduleId.fromString(scheduleId)).freezeWith(client);
  await tx.sign(key);
  const rx = await (await tx.execute(client)).getReceipt(client);
  return rx.status.toString();
}

// After execution: inner transaction result from the mirror node (retries while the mirror catches up).
export async function executionResult(scheduleId) {
  for (let i = 0; i < 10; i++) {
    const s = await (await fetch(`${MIRROR}/schedules/${scheduleId}`)).json();
    if (s.executed_timestamp) {
      const t = await (await fetch(`${MIRROR}/transactions?timestamp=${s.executed_timestamp}`)).json();
      const tx = t.transactions?.[0];
      if (tx) return { result: tx.result, consensusAt: s.executed_timestamp, transactionId: tx.transaction_id };
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  return { result: "UNKNOWN" };
}

// Owner: delete a pending proposal right away (emergency stop). Signed by the cancel key.
export async function cancelSchedule(client, scheduleId, cancelKey) {
  const tx = await new ScheduleDeleteTransaction().setScheduleId(ScheduleId.fromString(scheduleId)).freezeWith(client);
  await tx.sign(cancelKey);
  return (await (await tx.execute(client)).getReceipt(client)).status.toString();
}
