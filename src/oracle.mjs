// Supra push oracle on Hedera testnet (SupraSValueFeed). Pair indices from Supra's data feeds list:
// 425 = SAUCE_wHBAR, 432 = HBAR_USD. Feeds update hourly or on a 5% move.
import { ethers } from "ethers";
import { policy } from "./policy.mjs";

const RPC = "https://testnet.hashio.io/api";
export const SUPRA_HEDERA_TESTNET = "0x6Cd59830AAD978446e6cc7f6cc173aF7656Fb917";
const abi = ["function getSvalue(uint256 _pairIndex) view returns (tuple(uint256 round, uint256 decimals, uint256 time, uint256 price))"];
let feed;
const cache = new Map();

export async function supraPrice(pairIndex) {
  const hit = cache.get(pairIndex);
  if (hit && Date.now() - hit.at < 60_000) return hit.value;
  feed ??= new ethers.Contract(SUPRA_HEDERA_TESTNET, abi, new ethers.JsonRpcProvider(RPC, 296, { staticNetwork: true, batchMaxCount: 1 }));
  const r = await feed.getSvalue(pairIndex);
  const value = { pair: pairIndex, price: Number(r.price) / 10 ** Number(r.decimals), time: Number(r.time), ageMin: (Date.now() - Number(r.time)) / 60000 };
  cache.set(pairIndex, { at: Date.now(), value });
  return value;
}

// Oracle view for the market snapshot: token prices in HBAR (where a feed exists) and HBAR in USD.
export async function oracleSnapshot(symbols) {
  const out = { source: `Supra push oracle ${SUPRA_HEDERA_TESTNET} (Hedera testnet)`, tokens: {} };
  try { const h = await supraPrice(policy.oracle.hbarUsdPair); out.hbarUsd = { price: h.price, ageMin: round(h.ageMin) }; } catch { out.hbarUsd = null; }
  for (const s of symbols) {
    const pair = policy.oracle.pairs[s];
    if (pair === undefined) { out.tokens[s] = null; continue; }
    try { const p = await supraPrice(pair); out.tokens[s] = { pair, priceHbar: p.price, ageMin: round(p.ageMin) }; } catch { out.tokens[s] = null; }
  }
  return out;
}
const round = (x) => Math.round(x * 10) / 10;
