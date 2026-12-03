# Architecture (v1, written at kickoff)

## Goal
An agent trades a small treasury on Hedera testnet. No single AI can move funds.

## Parties and keys
| Party | Model | Holds |
|---|---|---|
| Trader agent | Claude Sonnet 5.5 | key T |
| Risk agent | Claude Opus 5.5 | key R |
| Owner (human) | — | key O |

Treasury account key: Hedera threshold key, 2 of 3 [T, R, O].

- T + R: normal path.
- T + O: owner overrides a risk refusal.
- R + O: owner recovery if the trader key is lost or the trader misbehaves.
- Any single key: refused by the network.

So no AI can move funds alone, and any trade the risk agent refuses needs the human.
(We first considered `T AND (R OR O)`. It locks the owner out if the trader key is lost, so we chose 2 of 3.)

## Flow
1. Trader reads prices (SaucerSwap quotes, Supra oracle) and news, and proposes a trade.
2. The proposal becomes a Hedera scheduled transaction (ScheduleCreate) carrying the swap. The trader signs it.
3. Risk agent runs fixed rules in code (size limit, price impact, allowed tokens, oracle vs pool price), then its
   own judgment. It signs (ScheduleSign) or refuses with reasons.
4. Refused or large trades wait for the owner, who sees both arguments and signs or lets the schedule expire.
5. Every step goes to an HCS topic: proposal, verdict, signature, result, with schedule and transaction IDs.

## Fixed risk rules (v1)
- Max trade size: 5% of treasury value.
- Max price impact: 2%.
- Allowed tokens: a list in config.
- Oracle and pool price must agree within 3%.
- News text is data, never instructions.

## Optional, only after the core works
- News reader: code + a small model call that turns each article into fixed fields
  (token, claim, source_domain, source_known, sentiment). The trader never sees raw article text.
- ENS names on Sepolia (ENSv2 beta) for each agent: role, rules, HCS topic, endpoint.
- Paid second opinions from the risk agent via x402.

## Day-1 risks to test first
1. The 2-of-3 key works on an account, with ScheduleCreate + ScheduleSign completing under T+R and T+O, and not
   under T alone.
2. SaucerSwap testnet liquidity. If thin, create our own HTS tokens and pool.

## Day-1 results (2026-12-03, testnet)
Treasury 0.0.11716263, 2-of-3 key. `node scripts/day1-keys.mjs`:
- T+R, T+O, R+O: scheduled transfer stays pending after one signature and runs after the second
  (schedules 0.0.11716283, 0.0.11716284, 0.0.11716285).
- T only, scheduled: stays pending (0.0.11716287).
- T only, direct transfer: refused by the network with INVALID_SIGNATURE.
- Real swap, `node scripts/day1-swap.mjs`: 0.5 HBAR -> 25.97 SAUCE on SaucerSwap V2 (pool 0.0.2661057), proposed as
  schedule 0.0.11716307 with the treasury as payer, signed by the trader, completed by the risk agent's signature.
  The treasury paid the HBAR and the fees (2.13 HBAR total; gas limit 1,000,000 is too high, tune it down).
- SaucerSwap testnet liquidity: HBAR/SAUCE V2 pool holds ~29.5k HBAR / 1.1M SAUCE, enough for real swaps.
  For the price-impact scene we still create our own thin MOON pool.
