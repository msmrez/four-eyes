// SaucerSwap V2 on Hedera testnet: quotes through the JSON-RPC relay, swap calldata for the router.
import { ethers } from "ethers";
import { AccountId, TokenId, ContractId } from "@hashgraph/sdk";

export const TESTNET = {
  rpc: "https://testnet.hashio.io/api",
  router: ContractId.fromString("0.0.1414040"), // SwapRouter V2
  quoter: ContractId.fromString("0.0.1390002"), // QuoterV2
  whbar: TokenId.fromString("0.0.15058"),
  sauce: TokenId.fromString("0.0.1183558"),
};

export const evm = (id) => "0x" + id.toSolidityAddress();

// Path: token(20) | fee(3) | token(20) ...
export function encodePath(tokens, fees) {
  let hex = "0x";
  tokens.forEach((t, i) => {
    hex += evm(t).slice(2);
    if (i < fees.length) hex += fees[i].toString(16).padStart(6, "0");
  });
  return hex;
}

const quoterAbi = [
  "function quoteExactInput(bytes path, uint256 amountIn) returns (uint256 amountOut, uint160[] sqrtPriceX96AfterList, uint32[] initializedTicksCrossedList, uint256 gasEstimate)",
];
const routerAbi = [
  "function exactInput((bytes path, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum)) payable returns (uint256)",
  "function multicall(bytes[] data) payable returns (bytes[])",
  "function refundETH() payable",
];
export const routerIface = new ethers.Interface(routerAbi);

export async function quote(path, amountIn) {
  const provider = new ethers.JsonRpcProvider(TESTNET.rpc);
  const quoter = new ethers.Contract(evm(TESTNET.quoter), quoterAbi, provider);
  const [amountOut] = await quoter.quoteExactInput.staticCall(path, amountIn);
  return amountOut;
}

// HBAR in: the router wraps the attached HBAR; refundETH returns any leftover.
export function swapHbarForTokenCalldata({ path, recipient, amountIn, amountOutMinimum, deadlineSec = 600 }) {
  const deadline = Math.floor(Date.now() / 1000) + deadlineSec;
  const swap = routerIface.encodeFunctionData("exactInput", [[path, recipient, deadline, amountIn, amountOutMinimum]]);
  const refund = routerIface.encodeFunctionData("refundETH", []);
  return routerIface.encodeFunctionData("multicall", [[swap, refund]]);
}

export const accountEvm = (id) => "0x" + AccountId.fromString(id.toString()).toSolidityAddress();
