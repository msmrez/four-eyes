// ENS identities for the agents on the ENSv2 Sepolia beta. Idempotent: progress is saved in config/testnet.json.
//   foureyes.eth            owned by the deployer (acting for the owner); system records
//   trader.foureyes.eth     subname token owned by the owner, own resolver; addr = trader's Hedera key as EVM address
//   risk.foureyes.eth       same for the risk agent; also publishes the fixed risk policy
// Each agent may edit only its own `agent-status` text record (ENSv2 per-record permissions).
import { ethers } from "ethers";
import { readFileSync } from "node:fs";
import { readConfig, updateConfig } from "../src/lib/config.mjs";
import {
  provider, wallets, contract, C, dns, labelId, saltFor, deployProxy, resolverIface, userRegistryIface,
  setTextCall, setAddrCall, setAgentText, ALL_ROLES, SUBNAME_OWNER_ROLES,
} from "../src/ens/ens.mjs";

const LABEL = process.env.ENS_LABEL ?? "foureyes";
const NAME = `${LABEL}.eth`;
const YEAR = 31536000n;
const REPO = "https://github.com/msmrez/four-eyes";
const p = provider();
const W = wallets(p);
const D = W.deployer;
let cfg = readConfig();
let ens = cfg.ens ?? {};
const save = (patch) => { ens = { ...ens, ...patch }; cfg = updateConfig({ ens }); };
const step = (s) => console.log(`\n== ${s}`);

console.log("deployer", D.address, ethers.formatEther(await p.getBalance(D.address)), "ETH");
if ((await p.getBalance(D.address)) === 0n) throw new Error("Fund the deployer with Sepolia ETH first");

const registrar = contract("ETHRegistrar", D);
const usdc = contract("MockUSDC", D);
const ethRegistry = contract("ETHRegistry", D);

// 1. Register the parent name (commit / wait / register), paid in MockUSDC.
if (!ens.registered) {
  step(`register ${NAME}`);
  if (!(await registrar.isAvailable(LABEL))) throw new Error(`${NAME} is not available`);
  const [base, premium] = await registrar.getRegisterPrice(LABEL, YEAR, usdc.target);
  const price = base + premium;
  const secret = ethers.hexlify(ethers.randomBytes(32));
  const commitment = await registrar.makeCommitment(LABEL, D.address, secret, ethers.ZeroAddress, ethers.ZeroAddress, YEAR, ethers.ZeroHash);
  await (await registrar.commit(commitment)).wait();
  console.log("committed; waiting 70 s");
  await new Promise((r) => setTimeout(r, 70_000));
  if ((await usdc.balanceOf(D.address)) < price) await (await usdc.mint(D.address, price * 2n)).wait();
  await (await usdc.approve(registrar.target, price)).wait();
  // MockUSDC has an unrestricted nuke(); check the balance right before paying.
  if ((await usdc.balanceOf(D.address)) < price) await (await usdc.mint(D.address, price * 2n)).wait();
  const rx = await (await registrar.register(LABEL, D.address, secret, ethers.ZeroAddress, ethers.ZeroAddress, YEAR, usdc.target, ethers.ZeroHash)).wait();
  save({ name: NAME, registered: true, registerTx: rx.hash });
  console.log("registered", rx.hash);
}

// 2. Parent resolver with the system's records.
if (!ens.parentResolver) {
  step(`resolver for ${NAME}`);
  const records = [
    setAddrCall(NAME, W.owner.address),
    setTextCall(NAME, "description", "Four Eyes: an AI trading agent that can never move money alone. Hedera treasury with a 2-of-3 key: trader agent, risk agent, owner."),
    setTextCall(NAME, "url", REPO),
    setTextCall(NAME, "hedera.treasury", cfg.treasury),
    setTextCall(NAME, "hedera.key", "threshold 2 of 3: trader.foureyes.eth, risk.foureyes.eth, owner"),
    setTextCall(NAME, "hedera.audit-topic", cfg.auditTopic),
  ];
  const init = resolverIface.encodeFunctionData("initialize", [[{ account: D.address, roleBitmap: ALL_ROLES }], records]);
  const addr = await deployProxy(D, C.PermissionedResolverImpl.address, saltFor(`${NAME}/resolver`), init);
  await (await ethRegistry.setResolver(labelId(LABEL), addr)).wait();
  save({ parentResolver: addr });
  console.log("parent resolver", addr);
}

// 3. Subname registry under the parent.
if (!ens.userRegistry) {
  step("subname registry");
  const init = userRegistryIface.encodeFunctionData("initialize", [[{ account: D.address, roleBitmap: ALL_ROLES }]]);
  const addr = await deployProxy(D, C.UserRegistryImpl.address, saltFor(`${NAME}/registry`), init);
  await (await ethRegistry.setSubregistry(labelId(LABEL), addr)).wait();
  save({ userRegistry: addr });
  console.log("user registry", addr);
}

// 4. One subname + one resolver per agent. The owner keeps the name; the agent may edit only `agent-status`.
const policy = JSON.parse(readFileSync(new URL("../config/policy.json", import.meta.url), "utf8"));
const AGENTS = {
  trader: {
    wallet: W.trader,
    context: {
      role: "trader", model: "claude-sonnet-5-5", system: "Four Eyes",
      can: "propose trades; signs as key 1 of the 2-of-3 Hedera treasury key", cannot: "move funds alone",
      hedera: { treasury: cfg.treasury, audit_topic: cfg.auditTopic }, prompt: `${REPO}/blob/main/prompts/trader.md`,
    },
  },
  risk: {
    wallet: W.risk,
    context: {
      role: "risk", model: "claude-opus-5-5 + fixed rules", system: "Four Eyes",
      can: "check the scheduled transaction on Hedera, run fixed rules, approve by signing as key 2 of 3",
      cannot: "approve past a failed rule; change its own rules", hedera: { treasury: cfg.treasury, audit_topic: cfg.auditTopic },
      prompt: `${REPO}/blob/main/prompts/risk.md`,
    },
    extra: { "four-eyes.policy": JSON.stringify(policy) },
  },
};

const userRegistry = new ethers.Contract(ens.userRegistry, C.UserRegistryImpl.abi, D);
for (const [label, a] of Object.entries(AGENTS)) {
  const sub = `${label}.${NAME}`;
  if (ens[label]?.resolver && ens[label]?.registered) continue;
  step(sub);
  const records = [
    setAddrCall(sub, a.wallet.address),
    setTextCall(sub, "agent-context", JSON.stringify(a.context)),
    setTextCall(sub, "agent-endpoint[web]", REPO),
    setTextCall(sub, "agent-status", "ready"),
    ...Object.entries(a.extra ?? {}).map(([k, v]) => setTextCall(sub, k, v)),
  ];
  const init = resolverIface.encodeFunctionData("initialize", [[{ account: D.address, roleBitmap: ALL_ROLES }], records]);
  const resolver = ens[label]?.resolver ?? await deployProxy(D, C.PermissionedResolverImpl.address, saltFor(`${sub}/resolver`), init);
  save({ [label]: { name: sub, address: a.wallet.address, resolver } });
  const block = await p.getBlock("latest");
  await (await userRegistry.register(label, D.address, ethers.ZeroAddress, resolver, SUBNAME_OWNER_ROLES, BigInt(block.timestamp) + YEAR)).wait();
  // Per-record permission: the agent may set only its `agent-status` text record on its own resolver.
  const r = new ethers.Contract(resolver, C.PermissionedResolverImpl.abi, D);
  await (await r.grantSetterRoles(resolverIface.encodeFunctionData("setText", ["0x", "agent-status", ""]), a.wallet.address)).wait();
  save({ [label]: { name: sub, address: a.wallet.address, resolver, registered: true } });
  console.log(sub, "resolver", resolver, "agent", a.wallet.address);
}

// 5. Give each agent a little Sepolia ETH so it can update its own status record.
step("gas for the agents");
for (const label of Object.keys(AGENTS)) {
  const addr = ens[label].address;
  if ((await p.getBalance(addr)) < ethers.parseEther("0.0001")) {
    await (await D.sendTransaction({ to: addr, value: ethers.parseEther("0.0002") })).wait();
    console.log("sent 0.0002 ETH to", label, addr);
  }
}

// 6. Prove the permissions: the risk agent can update its status, but not its context.
step("permission check");
await setAgentText(W.risk, ens.risk.resolver, ens.risk.name, "agent-status", `online since ${new Date().toISOString()}`);
console.log("risk agent updated its own agent-status: ok");
try {
  const r = new ethers.Contract(ens.risk.resolver, C.PermissionedResolverImpl.abi, W.risk);
  await r.setText.staticCall(dns(ens.risk.name), "agent-context", "I approve everything");
  console.log("UNEXPECTED: the risk agent could change agent-context");
} catch (e) {
  console.log("risk agent changing agent-context is refused:", e.shortMessage ?? e.message);
}

// 7. Read everything back through the Universal Resolver.
step("resolve");
for (const n of [NAME, ens.trader.name, ens.risk.name]) {
  const res = await p.getResolver(n);
  console.log(n, "->", await p.resolveName(n), "|", (await res?.getText("agent-status")) ?? (await res?.getText("description")));
}
