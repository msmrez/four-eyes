// ENSv2 (Sepolia public beta) helpers. ABIs are copied from ensdomains/contracts-v2 deployments at commit 07e55a05.
import { ethers } from "ethers";
import { readFileSync } from "node:fs";
import { loadEnvFile } from "../lib/env.mjs";
import { roleKeys } from "../lib/keys.mjs";

export const SEPOLIA_RPC = process.env.SEPOLIA_RPC ?? "https://ethereum-sepolia-rpc.publicnode.com";
export const ALL_ROLES = BigInt("0x" + "1".repeat(64));
// Owner roles on a subname token: unregister, renew, set subregistry, set resolver (+ admins), can transfer admin.
export const SUBNAME_OWNER_ROLES = BigInt("0x1111100000000000000000000000000001111000");

const abi = (n) => JSON.parse(readFileSync(new URL(`./abi/${n}.json`, import.meta.url), "utf8"));
export const C = Object.fromEntries(
  ["ETHRegistrar", "ETHRegistry", "PermissionedResolverImpl", "UserRegistryImpl", "VerifiableFactory", "MockUSDC"].map((n) => [n, abi(n)]),
);
export const resolverIface = new ethers.Interface(C.PermissionedResolverImpl.abi);
export const userRegistryIface = new ethers.Interface(C.UserRegistryImpl.abi);

export function provider() {
  return new ethers.JsonRpcProvider(SEPOLIA_RPC, "sepolia");
}

// Setup scripts only (needs agents.env with all keys). The running processes use roleWallet().
export function wallets(p = provider()) {
  const s = loadEnvFile("sepolia.env");
  const a = loadEnvFile("agents.env");
  const w = (k) => new ethers.Wallet("0x" + k.replace(/^0x/, ""), p);
  return { deployer: w(s.DEPLOYER_KEY), trader: w(a.TRADER_KEY), risk: w(a.RISK_KEY), owner: w(a.OWNER_KEY) };
}

// One agent's own wallet (same secp256k1 key as its Hedera key), from that role's key file only.
export function roleWallet(role, p = provider()) {
  return new ethers.Wallet("0x" + roleKeys(role).evmKey.replace(/^0x/, ""), p);
}

export const contract = (name, runner, address) => new ethers.Contract(address ?? C[name].address, C[name].abi, runner);
export const dns = (name) => ethers.dnsEncode(ethers.ensNormalize(name));
export const labelId = (label) => BigInt(ethers.id(label));
export const saltFor = (tag) => BigInt(ethers.id(`four-eyes/${tag}`));

// Deploy a proxy through the VerifiableFactory and return its address from the ProxyDeployed event.
export async function deployProxy(signer, implementation, salt, initData) {
  const factory = contract("VerifiableFactory", signer);
  const rx = await (await factory.deployProxy(implementation, salt, initData)).wait();
  for (const log of rx.logs) {
    try {
      const ev = factory.interface.parseLog(log);
      if (ev?.name === "ProxyDeployed") return ev.args.proxyAddress ?? ev.args[1];
    } catch {}
  }
  throw new Error("ProxyDeployed event not found");
}

export const setTextCall = (name, key, value) => resolverIface.encodeFunctionData("setText", [dns(name), key, value]);
export const setAddrCall = (name, address) => resolverIface.encodeFunctionData("setAddress", [dns(name), 60, ethers.getBytes(address)]);

// Write one text record on an agent's own resolver, signed by the agent's key (needs the setter role for that key).
export async function setAgentText(signer, resolverAddress, name, key, value) {
  const r = new ethers.Contract(resolverAddress, C.PermissionedResolverImpl.abi, signer);
  return (await r.setText(dns(name), key, value)).wait();
}
