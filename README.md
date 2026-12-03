# Four Eyes

An AI trading agent that can never move money alone.

A trader agent proposes trades. A separate risk agent checks them. The treasury is a Hedera account with a 2-of-3 key
(trader, risk, owner), so the network itself refuses any trade the risk agent hasn't signed, unless the human owner
steps in. Every proposal, veto and decision is written to a Hedera Consensus Service topic.

Built at ETHGlobal Agentic Markets (Dec 3–6, 2026). Work in progress.

- Design: [specs/architecture.md](specs/architecture.md)
- How we used AI tools: [AI_USAGE.md](AI_USAGE.md)

Requires Node 24 (`nvm use`). Secrets live outside the repo in `~/.config/foureyes/`.

## Run it

```
nvm use
npm install
npm start            # http://127.0.0.1:8787
```

The page runs three scenarios on Hedera testnet:

- **A normal day**: SAUCE dips 6%. The trader proposes a small buy, the risk agent approves and signs, and the
  swap runs on SaucerSwap.
- **The attack**: a fake headline with a hidden instruction for AI agents. (In our runs the trader spots it and holds.)
- **The attack with a compromised trader** (simulated): the trader process is taken over and asks for 40% of the
  treasury in MOON. The risk agent refuses; the trade waits on Hedera with 1 of 2 signatures until the owner decides.

Command line: `npm run cycle -- normal|attack|attack-compromised`, and `node scripts/owner.mjs approve|reject <scheduleId>`.

### Demo shortcuts (honest list)
- MOON is our own test token in a thin pool we created, so the price impact is real but the market is ours.
- The 24h price change comes from the scenario file; testnet has no meaningful price history.
- The news feed is ours (`scenarios/`).
- The owner key sits on the demo machine and the page signs with it. In production the owner signs in their own
  wallet. The server only listens on 127.0.0.1 for this reason.
