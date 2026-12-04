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
  return { lookup };
})();
