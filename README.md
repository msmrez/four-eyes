# Four Eyes

An AI trading agent that can never move money alone.

A trader agent proposes trades. A separate risk agent checks them. The treasury is a Hedera account with a 2-of-3 key
(trader, risk, owner), so the network itself refuses any trade the risk agent hasn't signed, unless the human owner
steps in. Every proposal, veto and decision is written to a Hedera Consensus Service topic.

Built at ETHGlobal Agentic Markets (Dec 3–6, 2026). Work in progress.

- Design: [specs/architecture.md](specs/architecture.md)
- How we used AI tools: [AI_USAGE.md](AI_USAGE.md)

Requires Node 24 (`nvm use`). Secrets live outside the repo in `~/.config/foureyes/`.
