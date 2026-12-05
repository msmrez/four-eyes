// Live ENS identity check, in the browser: read each agent's ENS records from the ENSv2 beta on Sepolia, and check
// that the address on each name is one of the keys on the Hedera treasury (read from the Hedera mirror node).
// Nothing here is hard-coded except the names and the treasury account to look up.
window.FourEyesENS = (() => {
  const SEPOLIA_RPC = "https://ethereum-sepolia-rpc.publicnode.com";
  const MIRROR = "https://testnet.mirrornode.hedera.com/api/v1";
  const KEYS = ["agent-status", "agent-context", "agent-endpoint[web]", "four-eyes.policy", "description", "hedera.treasury"];

  async function treasuryKeyAddresses(treasury) {
    const j = await (await fetch(`${MIRROR}/accounts/${treasury}`)).json();
    // The account key is a protobuf ThresholdKey; each ECDSA secp256k1 key is field 7 (0x3a), 33 bytes (0x21).
    return [...j.key.key.matchAll(/3a21(0[23][0-9a-f]{64})/gi)].map((m) => window.ethers.computeAddress("0x" + m[1]).toLowerCase());
  }

  async function lookup(names, treasury) {
    const { ethers } = window;
    const provider = new ethers.JsonRpcProvider(SEPOLIA_RPC, "sepolia", { staticNetwork: true, batchMaxCount: 1 });
    const keyAddrs = await treasuryKeyAddresses(treasury).catch(() => []);
    const out = {};
    await Promise.all(names.map(async (name) => {
      try {
        const [address, resolver] = await Promise.all([provider.resolveName(name), provider.getResolver(name)]);
        const records = {};
        await Promise.all(KEYS.map(async (k) => { try { const v = await resolver?.getText(k); if (v) records[k] = v; } catch {} }));
        const idx = address ? keyAddrs.indexOf(address.toLowerCase()) : -1;
        out[name] = { name, address, resolver: resolver?.address ?? null, records, hederaKeyIndex: idx, hederaKeys: keyAddrs.length };
      } catch (e) {
        out[name] = { name, error: e.shortMessage ?? e.message };
      }
    }));
    return out;
  }
  // Follow the chain for one agent: its registration file -> ERC-8004 registry on Hedera -> agent wallet;
  // ENSIP-25 link on the ENS name; ENSIP-28 accounts with consent signatures.
  const HEDERA_RPC = "https://testnet.hashio.io/api";
  const UR_ADDR = "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe";
  const erc7930 = (chainId, address = "") => {
    let ref = BigInt(chainId).toString(16); if (ref.length % 2) ref = "0" + ref;
    const a = address.toLowerCase().replace(/^0x/, "");
    return "0x0001" + "0000" + (ref.length / 2).toString(16).padStart(2, "0") + ref + (a.length / 2).toString(16).padStart(2, "0") + a;
  };
  async function deepCheck(name, registrationUrl, ensAddress) {
    const { ethers } = window;
    const out = { erc8004: null, ensip25: false, ensip28: {} };
    const sep = new ethers.JsonRpcProvider(SEPOLIA_RPC, "sepolia", { staticNetwork: true, batchMaxCount: 1 });
    const ur = new ethers.Contract(UR_ADDR, ["function resolve(bytes name, bytes data) view returns (bytes, address)"], sep);
    const di = new ethers.Interface(["function data(bytes32 node, string key) view returns (bytes)", "function text(bytes32 node, string key) view returns (string)"]);
    const dnsName = ethers.dnsEncode(name), node = ethers.namehash(name);
    const read = async (fn, key) => { try { const [r] = await ur.resolve(dnsName, di.encodeFunctionData(fn, [node, key])); return di.decodeFunctionResult(fn, r)[0]; } catch { return null; } };
    try {
      const file = await (await fetch(registrationUrl, { cache: "no-cache" })).json();
      const reg = file.registrations?.[0];
      const [, chainId, registry] = reg.agentRegistry.split(":");
      const hedera = new ethers.JsonRpcProvider(HEDERA_RPC, Number(chainId), { staticNetwork: true, batchMaxCount: 1 });
      const r = new ethers.Contract(registry, ["function getAgentWallet(uint256) view returns (address)", "function tokenURI(uint256) view returns (string)"], hedera);
      const [wallet, uri] = await Promise.all([r.getAgentWallet(reg.agentId), r.tokenURI(reg.agentId)]);
      out.erc8004 = { agentId: reg.agentId, chainId: Number(chainId), registry, wallet, uri, walletMatches: Boolean(ensAddress) && wallet.toLowerCase() === ensAddress.toLowerCase() };
      out.ensip25 = Boolean(await read("text", `agent-registration[${erc7930(chainId, registry)}][${reg.agentId}]`));
    } catch (e) { out.error = e.message; }
    const coder = ethers.AbiCoder.defaultAbiCoder();
    const types = { Consent: [{ name: "node", type: "bytes32" }, { name: "accountChainId", type: "uint256" }, { name: "account", type: "address" }, { name: "expiresAt", type: "uint256" }] };
    for (const chain of [296, 11155111]) {
      try {
        const listed = await read("data", `accounts[${chain}]`);
        if (!listed || listed === "0x") continue;
        const [acct] = coder.decode(["address"], listed);
        const [exp, sig] = coder.decode(["uint256", "bytes"], await read("data", `accounts[${chain}][${acct.toLowerCase()}]`));
        const now = BigInt(Math.floor(Date.now() / 1000));
        const rec = ethers.verifyTypedData({ name: "ENS Name Owned Accounts", version: "1", chainId: 11155111 }, types, { node, accountChainId: chain, account: acct, expiresAt: exp }, sig);
        out.ensip28[chain] = { account: acct, valid: rec === acct && exp > now && exp - now <= 63072000n };
      } catch { out.ensip28[chain] = { valid: false }; }
    }
    return out;
  }
  // Who wrote a log line. Every line carries the writer's signature over its content (see src/lib/audit.mjs).
  // Recover the signing address and find it among the treasury's keys, whose order is trader, risk, owner.
  // Returns null for an unsigned (older) line; { ok } when the signer is the key of the actor the line names.
  const canonical = (v) => Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
    : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}` : JSON.stringify(v);
  const ROLE_KEY = { trader: 0, risk: 1, owner: 2 };
  let treasuryKeys = null;
  async function logSignature(body, treasury) {
    if (!body || typeof body.sig !== "string") return null;
    let address;
    try { const { sig, ...rest } = body; address = window.ethers.verifyMessage(rest.v === 2 ? JSON.stringify(rest) : canonical(rest), sig).toLowerCase(); } catch { return { ok: false, reason: "the signature is malformed" }; }
    if (!treasuryKeys || !treasuryKeys.length) treasuryKeys = await treasuryKeyAddresses(treasury).catch(() => []);
    if (!treasuryKeys.length) return { ok: null, address, reason: "the treasury keys could not be read right now" };
    const keyIndex = treasuryKeys.indexOf(address);
    if (keyIndex < 0) return { ok: false, address, reason: "signed by a key that is not on the treasury" };
    if (keyIndex !== ROLE_KEY[body.actor]) return { ok: false, address, keyIndex, reason: `signed by key ${keyIndex + 1}, which is not the key of the actor this line names` };
    return { ok: true, address, keyIndex };
  }
  const signatureTag = (s) => !s ? "" : s.ok === true ? ` <span class="tag go" title="signed by treasury key ${s.keyIndex + 1} (${s.address})">signed ✓</span>`
    : s.ok === null ? ` <span class="tag" title="${s.reason}">signed ${s.address.slice(0, 6)}…${s.address.slice(-4)}</span>`
    : ` <span class="tag no" title="${s.reason}">signature does not match</span>`;

  return { lookup, deepCheck, logSignature, signatureTag };
})();
