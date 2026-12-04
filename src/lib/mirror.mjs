// Read-only facts from the Hedera mirror node that the risk agent needs and cannot take from anyone's word.
import { MIRROR } from "./audit.mjs";

const HOST = new URL(MIRROR).origin;

export async function getJson(url) {
  const r = await fetch(url);
  if (!r.ok) throw Object.assign(new Error(`mirror node answered ${r.status}`), { status: r.status });
  return r.json();
}

// HBAR that left `account` in the last `hours`: for every transaction, the account's net HBAR change, counted when
// it is negative. A swap paid by the account shows as one debit of the trade amount plus the fee, so this is what
// the account actually lost (trades and fees), whoever proposed it and however it was described.
export async function hbarOutflow(account, { hours = 24, now = Date.now(), fetchJson = getJson, maxPages = 10 } = {}) {
  const since = Math.floor(now / 1000) - hours * 3600;
  let url = `${MIRROR}/transactions?account.id=${account}&timestamp=gte:${since}.000000000&order=desc&limit=100`;
  let out = 0n;
  let transactions = 0;
  for (let page = 0; url; page++) {
    if (page >= maxPages) throw new Error(`more than ${maxPages * 100} transactions in ${hours} h, refusing to guess`);
    const j = await fetchJson(url);
    for (const t of j.transactions ?? []) {
      if (Number(t.consensus_timestamp) < since) continue;
      const net = (t.transfers ?? []).filter((x) => x.account === account).reduce((sum, x) => sum + BigInt(Math.trunc(x.amount)), 0n);
      if (net < 0n) { out -= net; transactions++; }
    }
    url = j.links?.next ? HOST + j.links.next : null;
  }
  return { hours, outTinybar: out, outHbar: Number(out) / 1e8, transactions };
}

// Fees `account` paid as the transaction payer in the last `hours` (its own running costs).
export async function feesPaid(account, { hours = 24 * 30, now = Date.now(), fetchJson = getJson, maxPages = 10 } = {}) {
  const since = Math.floor(now / 1000) - hours * 3600;
  let url = `${MIRROR}/transactions?account.id=${account}&timestamp=gte:${since}.000000000&order=desc&limit=100`;
  let fees = 0n;
  for (let page = 0; url && page < maxPages; page++) {
    const j = await fetchJson(url);
    for (const t of j.transactions ?? []) {
      if (String(t.transaction_id ?? "").startsWith(`${account}-`) && !t.scheduled) fees += BigInt(Math.trunc(t.charged_tx_fee ?? 0));
    }
    url = j.links?.next ? HOST + j.links.next : null;
  }
  return { feesTinybar: fees, feesHbar: Number(fees) / 1e8 };
}

// An account's ids: 0.0.x and its EVM address (the key's address for an alias account, else the long-zero form).
export async function accountInfo(idOrEvmAddress, { fetchJson = getJson } = {}) {
  const j = await fetchJson(`${MIRROR}/accounts/${idOrEvmAddress}?limit=1&transactions=false`);
  return { account: j.account, evm: String(j.evm_address ?? "").toLowerCase(), balanceHbar: (j.balance?.balance ?? 0) / 1e8 };
}
