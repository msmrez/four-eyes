// Each agent posts a one-line status to its own ENS name (agent-status), signed with its own key.
// Fire-and-forget: a slow or failed Sepolia write never blocks a trade on Hedera.
import { readConfig } from "../lib/config.mjs";
import { provider, agentWallet, setAgentText } from "./ens.mjs";

const W = {}; // one wallet per agent, loaded only when that agent posts (a process never loads another agent's key)
export function postStatus(agent, text, onDone = () => {}) {
  const e = readConfig().ens?.[agent];
  if (!e?.registered) return;
  try {
    W[agent] ??= agentWallet(agent, provider());
    setAgentText(W[agent], e.resolver, e.name, "agent-status", `${text} · ${new Date().toISOString()}`.slice(0, 280))
      .then((rx) => onDone({ agent, name: e.name, tx: rx.hash }))
      .catch((err) => onDone({ agent, name: e.name, error: err.shortMessage ?? err.message }));
  } catch (err) {
    onDone({ agent, name: e.name, error: err.shortMessage ?? err.message });
  }
}
