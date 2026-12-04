// On-chain agent identity, tied together by one key per agent:
//   1. ERC-8004 IdentityRegistry on Hedera testnet: register trader + risk (owned by the human side), and bind each
//      agent's wallet to its own key (setAgentWallet, EIP-712 signed by the agent key).
//   2. ENSIP-25 on Sepolia: agent-registration[<ERC-7930 registry on chain 296>][<agentId>] = "1" on each agent name.
//   3. ENSIP-28: each agent name lists its own account on Hedera testnet (296) and Sepolia, with the account's
//      EIP-712 consent signature (the same key that sits on the Hedera treasury).
//   4. ENSIP-31 + ENSIP-11 on foureyes.eth: the treasury's address on Hedera testnet and accepted assets (HBAR, USDC).
// Idempotent: progress is saved in config/testnet.json (cfg.identity).
import { ethers } from "ethers";
import { writeFileSync, mkdirSync } from "node:fs";
import { AccountId } from "@hashgraph/sdk";
import { loadEnvFile } from "../src/lib/env.mjs";
import { readConfig, updateConfig } from "../src/lib/config.mjs";
import { provider as sepoliaProvider, wallets, contract, C, dns } from "../src/ens/ens.mjs";

const HEDERA_RPC = "https://testnet.hashio.io/api";
const HEDERA_CHAIN = 296;
const SEPOLIA_CHAIN = 11155111;
const REGISTRY = "0x8004A818BFB912233c491871b3d84c89A494BD9e"; // ERC-8004 IdentityRegistry (Hedera testnet, from erc-8004-contracts README)
const SITE = "https://foureyes.cls9.com";
const REPO = "https://github.com/msmrez/four-eyes";
const USDC_HEDERA_TESTNET = "0x0000000000000000000000000000000000001549"; // HTS USDC 0.0.5449 as an EVM address

const registryAbi = [
  "function register(string agentURI) returns (uint256)",
  "function setAgentWallet(uint256 agentId, address newWallet, uint256 deadline, bytes signature)",
  "function getAgentWallet(uint256 agentId) view returns (address)",
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function tokenURI(uint256 tokenId) view returns (string)",
  "event Registered(uint256 indexed agentId, string agentURI, address indexed owner)",
];

// ERC-7930 interoperable address (v1, EVM): version 0x0001 | chainType 0x0000 | len | chainRef | addrLen | addr
export function erc7930(chainId, address = null) {
  let ref = BigInt(chainId).toString(16);
  if (ref.length % 2) ref = "0" + ref;
  const refLen = (ref.length / 2).toString(16).padStart(2, "0");
  const addr = address ? address.toLowerCase().replace(/^0x/, "") : "";
  const addrLen = (addr.length / 2).toString(16).padStart(2, "0");
  return "0x0001" + "0000" + refLen + ref + addrLen + addr;
}

let cfg = readConfig();
let id = cfg.identity ?? {};
const save = (patch) => { id = { ...id, ...patch }; cfg = updateConfig({ identity: id }); };
const ens = cfg.ens;
const sep = sepoliaProvider();
const W = wallets(sep);

// Hedera EVM signer: the operator account (its ECDSA key has an EVM alias), i.e. the human side.
const hedera = new ethers.JsonRpcProvider(HEDERA_RPC, HEDERA_CHAIN, { staticNetwork: true, batchMaxCount: 1 });
const op = new ethers.Wallet("0x" + loadEnvFile("hedera.env").HEDERA_PRIVATE_KEY.replace(/^0x/, ""), hedera);
const registry = new ethers.Contract(REGISTRY, registryAbi, op);
const agentKeys = { trader: W.trader, risk: W.risk };
console.log("Hedera EVM signer", op.address);

// 1. ERC-8004 registration + agent wallet binding
for (const agent of ["trader", "risk"]) {
  const uri = `${SITE}/agents/${agent}.json`;
  if (!id[agent]?.agentId) {
    const rx = await (await registry.register(uri, { gasLimit: 600_000 })).wait();
    const ev = rx.logs.map((l) => { try { return registry.interface.parseLog(l); } catch { return null; } }).find((e) => e?.name === "Registered");
    save({ [agent]: { agentId: ev.args.agentId.toString(), agentURI: uri, registerTx: rx.hash } });
    console.log(agent, "registered as agent", id[agent].agentId);
  }
  const agentId = BigInt(id[agent].agentId);
  const wallet = agentKeys[agent];
  if ((await registry.getAgentWallet(agentId)).toLowerCase() !== wallet.address.toLowerCase()) {
    const block = await hedera.getBlock("latest");
    const deadline = BigInt(block.timestamp) + 240n;
    const sig = await wallet.signTypedData(
      { name: "ERC8004IdentityRegistry", version: "1", chainId: HEDERA_CHAIN, verifyingContract: REGISTRY },
      { AgentWalletSet: [{ name: "agentId", type: "uint256" }, { name: "newWallet", type: "address" }, { name: "owner", type: "address" }, { name: "deadline", type: "uint256" }] },
      { agentId, newWallet: wallet.address, owner: op.address, deadline },
    );
    const rx = await (await registry.setAgentWallet(agentId, wallet.address, deadline, sig, { gasLimit: 300_000 })).wait();
    save({ [agent]: { ...id[agent], walletTx: rx.hash } });
    console.log(agent, "wallet bound to", wallet.address);
  }
}

// 2. Registration files (served by the site) + domain verification file
const policy = (await import("../config/policy.json", { with: { type: "json" } })).default;
const reg = (agent) => [{ agentId: Number(id[agent].agentId), agentRegistry: `eip155:${HEDERA_CHAIN}:${REGISTRY}` }];
const files = {
  trader: {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "Four Eyes trader",
    description: "Proposes trades for a Hedera treasury with a 2-of-3 key. Signs as key 1. Cannot move funds alone: every trade needs the risk agent's or the owner's signature.",
    image: `${SITE}/eyes.svg`,
    services: [{ name: "ENS", endpoint: ens.trader.name, version: "v1" }, { name: "web", endpoint: `${SITE}/app` }],
    x402Support: false, active: true, registrations: reg("trader"),
    supportedTrust: ["reputation"],
  },
  risk: {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "Four Eyes risk agent",
    description: `Independent risk verification. Decodes the scheduled transaction on Hedera, runs fixed rules (max ${policy.maxTradePct}% per trade, ${policy.maxPriceImpactPct}% price impact, known sources only), then reviews with Claude Opus. Signs as key 2 of 3, or refuses.`,
    image: `${SITE}/eyes.svg`,
    services: [{ name: "ENS", endpoint: ens.risk.name, version: "v1" }, { name: "web", endpoint: `${SITE}/app` }],
    x402Support: false, active: true, registrations: reg("risk"),
    supportedTrust: ["reputation"],
  },
};
const webDir = new URL("../web/", import.meta.url);
mkdirSync(new URL("agents/", webDir), { recursive: true });
mkdirSync(new URL(".well-known/", webDir), { recursive: true });
for (const a of ["trader", "risk"]) writeFileSync(new URL(`agents/${a}.json`, webDir), JSON.stringify(files[a], null, 2));
writeFileSync(new URL(".well-known/agent-registration.json", webDir), JSON.stringify({ registrations: [...reg("trader"), ...reg("risk")] }, null, 2));
console.log("wrote web/agents/*.json and web/.well-known/agent-registration.json");

// 3. ENS records (signed by the deployer, which holds the resolver roles)
const coder = ethers.AbiCoder.defaultAbiCoder();
const iface = new ethers.Interface(C.PermissionedResolverImpl.abi);
const registry7930 = erc7930(HEDERA_CHAIN, REGISTRY);
const expiresAt = BigInt(Math.floor(Date.now() / 1000) + 180 * 24 * 3600); // consent valid ~6 months

async function consent(wallet, name, accountChainId) {
  return wallet.signTypedData(
    { name: "ENS Name Owned Accounts", version: "1", chainId: SEPOLIA_CHAIN },
    { Consent: [{ name: "node", type: "bytes32" }, { name: "accountChainId", type: "uint256" }, { name: "account", type: "address" }, { name: "expiresAt", type: "uint256" }] },
    { node: ethers.namehash(name), accountChainId, account: wallet.address, expiresAt },
  );
}

if (!id.ensDone) {
  for (const agent of ["trader", "risk"]) {
    const name = ens[agent].name;
    const w = agentKeys[agent];
    const acct = w.address.toLowerCase();
    const calls = [
      iface.encodeFunctionData("setText", [dns(name), `agent-registration[${registry7930}][${id[agent].agentId}]`, "1"]),
      iface.encodeFunctionData("setData", [dns(name), "accounts-chains", coder.encode(["uint256", "uint256"], [HEDERA_CHAIN, SEPOLIA_CHAIN])]),
    ];
    for (const chain of [HEDERA_CHAIN, SEPOLIA_CHAIN]) {
      const sig = await consent(w, name, chain);
      calls.push(iface.encodeFunctionData("setData", [dns(name), `accounts[${chain}]`, coder.encode(["address"], [w.address])]));
      calls.push(iface.encodeFunctionData("setData", [dns(name), `accounts[${chain}][${acct}]`, coder.encode(["uint256", "bytes"], [expiresAt, sig])]));
    }
    const r = new ethers.Contract(ens[agent].resolver, C.PermissionedResolverImpl.abi, W.deployer);
    await (await r.multicall(calls)).wait();
    console.log(name, "ENSIP-25 + ENSIP-28 records set");
  }
  // foureyes.eth: treasury address on Hedera testnet (ENSIP-11 coin type) + payment preference (ENSIP-31)
  const treasuryEvm = "0x" + AccountId.fromString(cfg.treasury).toSolidityAddress();
  const hederaCoinType = (0x80000000 | HEDERA_CHAIN) >>> 0;
  const pref = erc7930(HEDERA_CHAIN) + erc7930(HEDERA_CHAIN, USDC_HEDERA_TESTNET).slice(2);
  const parent = new ethers.Contract(ens.parentResolver, C.PermissionedResolverImpl.abi, W.deployer);
  await (await parent.multicall([
    iface.encodeFunctionData("setAddress", [dns(ens.name), hederaCoinType, ethers.getBytes(treasuryEvm)]),
    iface.encodeFunctionData("setData", [dns(ens.name), "payment-preference", pref]),
  ])).wait();
  save({ ensDone: true, registry7930, treasuryEvm, hederaCoinType, paymentPreference: pref, consentExpiresAt: expiresAt.toString() });
  console.log(ens.name, "Hedera address + payment preference set");
}

// 4. Verify: read back through the Universal Resolver and check the consent signatures.
const UR = new ethers.Contract("0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe", ["function resolve(bytes name, bytes data) view returns (bytes, address)"], sep);
const dataIface = new ethers.Interface(["function data(bytes32 node, string key) view returns (bytes)", "function text(bytes32 node, string key) view returns (string)"]);
async function readData(name, key) {
  const [res] = await UR.resolve(dns(name), dataIface.encodeFunctionData("data", [ethers.namehash(name), key]));
  return dataIface.decodeFunctionResult("data", res)[0];
}
async function readText(name, key) {
  const [res] = await UR.resolve(dns(name), dataIface.encodeFunctionData("text", [ethers.namehash(name), key]));
  return dataIface.decodeFunctionResult("text", res)[0];
}
for (const agent of ["trader", "risk"]) {
  const name = ens[agent].name;
  const reg8004 = await readText(name, `agent-registration[${registry7930}][${id[agent].agentId}]`);
  const onchainWallet = await registry.getAgentWallet(BigInt(id[agent].agentId));
  for (const chain of [HEDERA_CHAIN, SEPOLIA_CHAIN]) {
    const [listed] = coder.decode(["address"], await readData(name, `accounts[${chain}]`));
    const [exp, sig] = coder.decode(["uint256", "bytes"], await readData(name, `accounts[${chain}][${listed.toLowerCase()}]`));
    const recovered = ethers.verifyTypedData(
      { name: "ENS Name Owned Accounts", version: "1", chainId: SEPOLIA_CHAIN },
      { Consent: [{ name: "node", type: "bytes32" }, { name: "accountChainId", type: "uint256" }, { name: "account", type: "address" }, { name: "expiresAt", type: "uint256" }] },
      { node: ethers.namehash(name), accountChainId: chain, account: listed, expiresAt: exp }, sig);
    console.log(`${name} accounts[${chain}] ${listed} consent ${recovered === listed ? "VALID" : "INVALID"}`);
  }
  console.log(`${name} ENSIP-25 -> ${reg8004 ? "verified" : "missing"}; ERC-8004 agent ${id[agent].agentId} wallet ${onchainWallet} ${onchainWallet.toLowerCase() === agentKeys[agent].address.toLowerCase() ? "= agent key" : "MISMATCH"}`);
}
console.log("payment-preference", await readData(ens.name, "payment-preference"));
