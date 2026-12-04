// Hedera side of a trade: the trader proposes a scheduled swap, anyone can inspect exactly what is waiting
// on-chain, and a second key holder completes it.
import {
  AccountId, Hbar, HbarUnit, TokenId, ContractExecuteTransaction, ScheduleCreateTransaction,
  ScheduleSignTransaction, ScheduleInfoQuery, ScheduleId, ScheduleDeleteTransaction,
} from "@hashgraph/sdk";
import { TESTNET, encodePath, swapHbarForTokenCalldata, routerIface, accountEvm } from "./lib/saucerswap.mjs";
import { MIRROR } from "./lib/audit.mjs";

export const SWAP_GAS = 400_000; // HBAR -> token exactInput + refundETH; Hedera bills most of the limit, keep it tight
const PROPOSAL_DEADLINE_SEC = 3600; // swap deadline the trader sets
// What the risk agent accepts. The treasury pays for the gas limit, so a larger one is a way to burn its HBAR.
export const MAX_SWAP_GAS = SWAP_GAS;
const MIN_DEADLINE_LEFT_SEC = 60; // a swap whose deadline has passed reverts and only costs fees
const MAX_DEADLINE_AHEAD_SEC = PROPOSAL_DEADLINE_SEC + 300;
// The only call shapes the risk agent signs: the swap alone, or the swap followed by the HBAR refund.
const ALLOWED_CALLS = ["exactInput", "exactInput,refundETH"];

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
    deadlineSec: PROPOSAL_DEADLINE_SEC,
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
    memo: info.scheduleMemo ?? "",
  };
  const inner = info.scheduledTransaction;
  out.kind = inner.constructor.name;
  if (inner.contractId) {
    out.contract = inner.contractId.toString();
    out.payableTinybar = BigInt(inner.payableAmount.toTinybars().toString());
    out.gas = inner.gas != null ? Number(inner.gas.toString()) : null;
    Object.assign(out, decodeSwapCall(inner.functionParameters));
  }
  return out;
}

// Decode router calldata into the swap fields the risk agent checks. Shared by the live path and the evaluation.
// `calls` lists every function in the transaction, in order ("unknown" for anything that is not the swap, the
// refund or a multicall), so a call hidden next to the swap is seen. `swap` is set only when there is exactly one swap.
export function decodeSwapCall(functionParameters) {
  try {
    const outer = routerIface.parseTransaction({ data: "0x" + Buffer.from(functionParameters).toString("hex") });
    if (!outer) return { calls: ["unknown"] };
    const inner = outer.name === "multicall" ? outer.args[0].map((data) => routerIface.parseTransaction({ data })) : [outer];
    const out = { calls: inner.map((c) => c?.name ?? "unknown") };
    const swaps = inner.filter((c) => c?.name === "exactInput");
    if (swaps.length === 1) {
      const [path, recipient, deadline, amountIn, amountOutMinimum] = swaps[0].args[0];
      out.swap = { path, recipient: recipient.toLowerCase(), deadline: Number(deadline), amountIn, amountOutMinimum };
    }
    return out;
  } catch (e) {
    return { decodeError: e.message };
  }
}

// Which listed token a swap path buys with HBAR, read from the transaction itself (null if it is not one of ours).
export function symbolForPath(cfg, path) {
  const wanted = String(path ?? "").toLowerCase();
  return Object.keys(cfg.tokens).find((symbol) => pathFor(cfg, symbol).toLowerCase() === wanted) ?? null;
}

// The proposal a schedule points to. The trader writes its proposal to the log first and puts that message's
// sequence number in the schedule memo ("four-eyes #57: buy SAUCE 3%"), so the schedule itself, signed by the
// trader, says which claim it belongs to.
export const proposalMemo = (sequence, text) => `four-eyes #${sequence}: ${text}`.slice(0, 100);
export function proposalPointer(memo) {
  const m = /^four-eyes #(\d+)\b/.exec(String(memo ?? ""));
  return m ? Number(m[1]) : null;
}

// Everything the account would pay for or sign, checked from the transaction alone: who pays, which contract,
// every call inside it, the path, the recipient, the attached HBAR, the deadline and the gas limit. With `claim`
// (what the proposer said: token and amount), the transaction must also be the one that was described.
// account: whose money it is (the treasury). recipients: EVM addresses of that account the output may go to.
function examine(onChain, { cfg, account = cfg.treasury, recipients = null, label = "the treasury", now = Date.now(), claim = null }) {
  const own = (recipients ?? [accountEvm(account)]).map((a) => a.toLowerCase());
  const problems = [];
  if (onChain.executed) problems.push("already executed");
  if (onChain.deleted) problems.push("deleted");
  if (onChain.payer !== account) problems.push(`payer is ${onChain.payer}, not ${label}`);
  if (onChain.contract !== TESTNET.router.toString()) problems.push(`calls ${onChain.contract}, not the SaucerSwap router`);
  if (!(onChain.gas > 0 && onChain.gas <= MAX_SWAP_GAS)) problems.push(`gas limit is ${onChain.gas ?? "unknown"}, expected at most ${MAX_SWAP_GAS} (${label} pays for it)`);
  if (onChain.decodeError) problems.push(`the call could not be decoded: ${onChain.decodeError}`);
  else if (!ALLOWED_CALLS.includes((onChain.calls ?? []).join(","))) problems.push(`unexpected calls in the transaction: ${(onChain.calls ?? []).join(", ") || "none"}`);
  const symbol = onChain.swap ? symbolForPath(cfg, onChain.swap.path) : null;
  if (!onChain.swap) problems.push("no single exactInput swap found in the call");
  else {
    const secondsLeft = onChain.swap.deadline - Math.floor(now / 1000);
    if (claim ? symbol !== claim.symbol : !symbol) problems.push("swap path is not HBAR -> " + (claim?.symbol ?? "a listed token"));
    if (!own.includes(onChain.swap.recipient)) problems.push("output goes to " + onChain.swap.recipient + ", not " + label);
    if (claim && onChain.swap.amountIn !== claim.amountTinybar) problems.push(`amount is ${onChain.swap.amountIn}, proposal says ${claim.amountTinybar}`);
    if (onChain.payableTinybar !== (claim?.amountTinybar ?? onChain.swap.amountIn)) problems.push("attached HBAR differs from the swap amount");
    if (secondsLeft < MIN_DEADLINE_LEFT_SEC) problems.push("swap deadline has passed or is about to (it would revert and only cost fees)");
    else if (secondsLeft > MAX_DEADLINE_AHEAD_SEC) problems.push(`swap deadline is ${Math.round(secondsLeft / 60)} min away, expected at most ${Math.round(MAX_DEADLINE_AHEAD_SEC / 60)}`);
  }
  return { ok: problems.length === 0, problems, symbol };
}

// The transaction on its own terms: is it a plain HBAR -> listed-token swap that pays the account itself?
export function checkTransaction(onChain, { cfg, account, recipients, label, now } = {}) {
  return examine(onChain, { cfg, account, recipients, label, now });
}

// The transaction against a proposal's token and amount (used by the evaluation and the tests).
export function matchesProposal(onChain, { cfg, symbol, amountTinybar, now, account, recipients, label }) {
  const { ok, problems } = examine(onChain, { cfg, account, recipients, label, now, claim: { symbol, amountTinybar } });
  return { ok, problems };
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
