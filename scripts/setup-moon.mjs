// Demo token MOON and a thin MOON/HBAR SaucerSwap V2 pool (full range), so the price impact in the
// attack scene is real. Idempotent: each step is skipped if its result is already in config/testnet.json.
import {
  TokenCreateTransaction, TokenType, TokenSupplyType, TokenAssociateTransaction, TokenId, AccountId,
  AccountAllowanceApproveTransaction, ContractExecuteTransaction, ContractId, Hbar, HbarUnit,
} from "@hashgraph/sdk";
import { ethers } from "ethers";
import { loadEnvFile } from "../src/lib/env.mjs";
import { operatorClient, parseKey, hashscan } from "../src/lib/hedera.mjs";
import { readConfig, updateConfig } from "../src/lib/config.mjs";
import { TESTNET, evm, encodePath, simulateHbarSwap, accountEvm } from "../src/lib/saucerswap.mjs";

const NPM = ContractId.fromString("0.0.1308184"); // SaucerSwapV2NonfungiblePositionManager
const FACTORY = ContractId.fromString("0.0.1197038");
const LP_NFT = TokenId.fromString("0.0.1310436");
const MIRROR = "https://testnet.mirrornode.hedera.com/api/v1";
const FEE = 3000;
const POOL_HBAR = 60n * 100_000_000n; // 60 HBAR (8 decimals)
const PRICE = 10_000n; // MOON per HBAR -> 600,000 MOON in the pool
const MOON_DECIMALS = 6;

const { client, operatorId, operatorKey } = operatorClient();
client.setMaxAttempts(30);
const a = loadEnvFile("agents.env");
const T = parseKey(a.TRADER_KEY), R = parseKey(a.RISK_KEY);
let cfg = readConfig();
const provider = new ethers.JsonRpcProvider(TESTNET.rpc, undefined, { batchMaxCount: 1 });

// Accounts with an EVM alias must be addressed by the alias, not the long-zero form (else INVALID_ALIAS_KEY).
async function accountEvmAddress(account) {
  const j = await (await fetch(`${MIRROR}/accounts/${account}`)).json();
  return j.evm_address;
}

async function hasToken(account, token) {
  const j = await (await fetch(`${MIRROR}/accounts/${account}/tokens?token.id=${token}`)).json();
  return (j.tokens ?? []).length > 0;
}

// 1. MOON token, held by the operator (we are the liquidity provider).
if (!cfg.moonToken) {
  const rx = await (await new TokenCreateTransaction()
    .setTokenName("MOON (Four Eyes demo token)")
    .setTokenSymbol("MOON")
    .setTokenMemo("Test token for the Four Eyes demo. Not a real asset.")
    .setTokenType(TokenType.FungibleCommon)
    .setDecimals(MOON_DECIMALS)
    .setInitialSupply(10_000_000n * 10n ** BigInt(MOON_DECIMALS))
    .setSupplyType(TokenSupplyType.Infinite)
    .setTreasuryAccountId(operatorId)
    .setAdminKey(operatorKey.publicKey)
    .setSupplyKey(operatorKey.publicKey)
    .execute(client)).getReceipt(client);
  cfg = updateConfig({ moonToken: rx.tokenId.toString() });
  console.log("Created MOON", cfg.moonToken, hashscan("token", cfg.moonToken));
}
const MOON = TokenId.fromString(cfg.moonToken);

// 2. Operator can receive the LP position NFT.
if (!(await hasToken(operatorId, LP_NFT))) {
  const rx = await (await new TokenAssociateTransaction().setAccountId(operatorId).setTokenIds([LP_NFT]).execute(client)).getReceipt(client);
  console.log("Associated LP NFT:", rx.status.toString());
}

// 3. Pool + full-range position.
if (!cfg.moonPool) {
  const moonAmount = (POOL_HBAR * PRICE * 10n ** BigInt(MOON_DECIMALS)) / 100_000_000n;
  await (await new AccountAllowanceApproveTransaction()
    .approveTokenAllowance(MOON, operatorId, AccountId.fromString(NPM.toString()), moonAmount)
    .execute(client)).getReceipt(client);

  // Fees are set in US tinycents; convert with the network exchange rate.
  const factory = new ethers.Contract(evm(FACTORY), [
    "function mintFee() view returns (uint256)", "function poolCreateFee() view returns (uint256)",
  ], provider);
  const [mintFee, createFee] = [await factory.mintFee(), await factory.poolCreateFee()];
  const rate = (await (await fetch(`${MIRROR}/network/exchangerate`)).json()).current_rate;
  const toTinybar = (tc) => (tc * BigInt(rate.hbar_equivalent)) / BigInt(rate.cent_equivalent);
  const fees = toTinybar(createFee) + toTinybar(mintFee);
  const payable = POOL_HBAR + (fees * 115n) / 100n; // buffer; refundETH returns the rest
  console.log(`Pool fees ~${Number(fees) / 1e8} HBAR, sending ${Number(payable) / 1e8} HBAR`);

  // token0 must be the lower address: WHBAR (0.0.15058) < MOON.
  const [t0, t1] = [evm(TESTNET.whbar), evm(MOON)];
  if (BigInt(t0) >= BigInt(t1)) throw new Error("token order assumption broken");
  // price = token1/token0 in smallest units = PRICE * 10^6 / 10^8
  const rawPriceNum = PRICE * 10n ** BigInt(MOON_DECIMALS), rawPriceDen = 100_000_000n;
  const sqrtPriceX96 = sqrtBig((rawPriceNum << 192n) / rawPriceDen);

  const npm = new ethers.Interface([
    "function createAndInitializePoolIfNecessary(address token0,address token1,uint24 fee,uint160 sqrtPriceX96) payable returns (address)",
    "function mint((address token0,address token1,uint24 fee,int24 tickLower,int24 tickUpper,uint256 amount0Desired,uint256 amount1Desired,uint256 amount0Min,uint256 amount1Min,address recipient,uint256 deadline)) payable returns (uint256,uint128,uint256,uint256)",
    "function refundETH() payable",
    "function multicall(bytes[] data) payable returns (bytes[])",
  ]);
  const deadline = Math.floor(Date.now() / 1000) + 900;
  const calls = [
    npm.encodeFunctionData("createAndInitializePoolIfNecessary", [t0, t1, FEE, sqrtPriceX96]),
    npm.encodeFunctionData("mint", [[t0, t1, FEE, -887220, 887220, POOL_HBAR, moonAmount, 0, 0, await accountEvmAddress(operatorId), deadline]]),
    npm.encodeFunctionData("refundETH", []),
  ];
  const data = npm.encodeFunctionData("multicall", [calls]);
  const resp = await new ContractExecuteTransaction()
    .setContractId(NPM)
    .setGas(9_000_000)
    .setPayableAmount(Hbar.from(payable.toString(), HbarUnit.Tinybar))
    .setFunctionParameters(Buffer.from(data.slice(2), "hex"))
    .execute(client);
  const rx = await resp.getReceipt(client);
  console.log("Create pool + mint:", rx.status.toString(), resp.transactionId.toString());

  const factoryPool = new ethers.Contract(evm(FACTORY), ["function getPool(address,address,uint24) view returns (address)"], provider);
  // The JSON-RPC relay reads mirror-node state, which lags consensus by a few seconds.
  let poolAddr = ethers.ZeroAddress;
  for (let i = 0; i < 15 && poolAddr === ethers.ZeroAddress; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    poolAddr = await factoryPool.getPool(t0, t1, FEE);
  }
  if (poolAddr === ethers.ZeroAddress) throw new Error("pool not visible on the relay yet; rerun to finish");
  const poolId = (await (await fetch(`${MIRROR}/contracts/${poolAddr}`)).json()).contract_id;
  cfg = updateConfig({ moonPool: { evm: poolAddr, id: poolId, fee: FEE } });
  console.log("Pool", cfg.moonPool);
}

// 4. The Four Eyes treasury can hold MOON.
if (!(await hasToken(cfg.treasury, MOON))) {
  const tx = await new TokenAssociateTransaction().setAccountId(AccountId.fromString(cfg.treasury)).setTokenIds([MOON]).freezeWith(client);
  await tx.sign(T); await tx.sign(R);
  console.log("Treasury associated MOON:", (await (await tx.execute(client)).getReceipt(client)).status.toString());
}

// 5. Price impact check.
const path = encodePath([TESTNET.whbar, MOON], [FEE]);
for (const hbar of [1n, 2n, 16n]) {
  const amountIn = hbar * 100_000_000n;
  const out = await simulateHbarSwap(path, amountIn, accountEvm(cfg.treasury));
  const spotOut = (amountIn * PRICE * 10n ** BigInt(MOON_DECIMALS)) / 100_000_000n;
  const impact = 1 - Number(out) / Number(spotOut);
  console.log(`${hbar} HBAR -> ${Number(out) / 1e6} MOON, price impact incl. 0.3% fee: ${(impact * 100).toFixed(1)}%`);
}
client.close();

function sqrtBig(n) {
  if (n < 2n) return n;
  let x = BigInt(Math.floor(Math.sqrt(Number(n))));
  for (;;) { const y = (x + n / x) >> 1n; if (y >= x) { // settle on floor sqrt
      while (x * x > n) x--; while ((x + 1n) * (x + 1n) <= n) x++; return x; } x = y; }
}
