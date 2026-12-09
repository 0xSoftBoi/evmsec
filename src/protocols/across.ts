import { Interface, getAddress, keccak256 } from "ethers";
import { bytes32ToAddress } from "../lib.js";
import { ExpectedOutput, LogLike, decodeErc20Transfers, isNativeToken } from "../settlement-core.js";
import { NormalizedOrder, Protocol } from "./types.js";

/**
 * Across SpokePool event ABIs. Kept local to the adapter and sourced from
 * across-protocol/contracts/contracts/interfaces/V3SpokePoolInterface.sol.
 */
const ABI = [
  "event FundsDeposited(bytes32 inputToken, bytes32 outputToken, uint256 inputAmount, uint256 outputAmount, uint256 indexed destinationChainId, uint256 indexed depositId, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityDeadline, bytes32 indexed depositor, bytes32 recipient, bytes32 exclusiveRelayer, bytes message)",
  "event V3FundsDeposited(address inputToken, address outputToken, uint256 inputAmount, uint256 outputAmount, uint256 indexed destinationChainId, uint32 indexed depositId, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityDeadline, address indexed depositor, address recipient, address exclusiveRelayer, bytes message)",
  "event FilledRelay(bytes32 inputToken, bytes32 outputToken, uint256 inputAmount, uint256 outputAmount, uint256 repaymentChainId, uint256 indexed originChainId, uint256 indexed depositId, uint32 fillDeadline, uint32 exclusivityDeadline, bytes32 exclusiveRelayer, bytes32 indexed relayer, bytes32 depositor, bytes32 recipient, bytes32 messageHash, tuple(bytes32 updatedRecipient, bytes32 updatedMessageHash, uint256 updatedOutputAmount, uint8 fillType) relayExecutionInfo)",
  "event FilledV3Relay(address inputToken, address outputToken, uint256 inputAmount, uint256 outputAmount, uint256 repaymentChainId, uint256 indexed originChainId, uint32 indexed depositId, uint32 fillDeadline, uint32 exclusivityDeadline, address exclusiveRelayer, address indexed relayer, address depositor, address recipient, bytes message, tuple(address updatedRecipient, bytes updatedMessage, uint256 updatedOutputAmount, uint8 fillType) relayExecutionInfo)",
];
const iface = new Interface(ABI);
const MODERN_DEPOSIT = iface.getEvent("FundsDeposited")!.topicHash;
const LEGACY_DEPOSIT = iface.getEvent("V3FundsDeposited")!.topicHash;
const MODERN_FILL = iface.getEvent("FilledRelay")!.topicHash;
const LEGACY_FILL = iface.getEvent("FilledV3Relay")!.topicHash;
const ZERO_BYTES32 = `0x${"0".repeat(64)}`;

function hashNonEmptyMessage(message: string): string {
  return message === "0x" ? ZERO_BYTES32 : keccak256(message);
}

function asAddress(value: string, modern: boolean): string {
  return modern ? bytes32ToAddress(value) : getAddress(value);
}

export const across: Protocol = {
  key: "across",
  label: "Across",

  parseIntent(logs: readonly LogLike[], ctx): NormalizedOrder | null {
    for (const log of logs) {
      const topic = log.topics[0];
      if (topic !== MODERN_DEPOSIT && topic !== LEGACY_DEPOSIT) continue;
      const parsed = iface.parseLog({ topics: [...log.topics], data: log.data });
      if (!parsed) continue;
      const a = parsed.args;
      const modern = topic === MODERN_DEPOSIT;
      const outputToken = asAddress(a.outputToken as string, modern);
      const recipient = asAddress(a.recipient as string, modern);
      const depositor = asAddress(a.depositor as string, modern);
      const output: ExpectedOutput = {
        token: outputToken,
        amount: a.outputAmount as bigint,
        recipient,
        chainId: Number(a.destinationChainId),
        native: isNativeToken(outputToken),
      };
      return {
        protocol: "across",
        orderId: String(a.depositId),
        user: depositor,
        fillDeadline: Number(a.fillDeadline),
        originChainId: ctx.srcChainId,
        messageHash: hashNonEmptyMessage(a.message as string),
        outputs: [output],
      };
    }
    return null;
  },

  parseFill(logs: readonly LogLike[], order?: NormalizedOrder) {
    const transfers = decodeErc20Transfers(logs);
    if (!order || order.protocol !== "across" || order.outputs.length !== 1) return transfers;

    let matchedFillEvent = false;
    const expected = order.outputs[0];
    const configuredSpokePool = process.env[`EVMSEC_ACROSS_SPOKE_POOL_${expected.chainId}`];
    if (!configuredSpokePool) return transfers;
    let spokePoolAddress: string;
    try {
      spokePoolAddress = getAddress(configuredSpokePool);
    } catch {
      return transfers;
    }
    for (const log of logs) {
      const topic = log.topics[0];
      if (topic !== MODERN_FILL && topic !== LEGACY_FILL) continue;
      if (log.address.toLowerCase() !== spokePoolAddress.toLowerCase()) continue;
      const parsed = iface.parseLog({ topics: [...log.topics], data: log.data });
      if (!parsed) continue;
      const a = parsed.args;
      const modern = topic === MODERN_FILL;
      const originChainId = Number(a.originChainId);
      const depositId = String(a.depositId);
      if (originChainId !== order.originChainId || depositId !== order.orderId) continue;

      const outputToken = asAddress(a.outputToken as string, modern);
      const recipient = asAddress(a.recipient as string, modern);
      const executionInfo = a.relayExecutionInfo;
      const updatedRecipient = asAddress(executionInfo.updatedRecipient as string, modern);
      const updatedOutputAmount = executionInfo.updatedOutputAmount as bigint;
      const effectiveAmount = updatedOutputAmount > 0n ? updatedOutputAmount : (a.outputAmount as bigint);
      const effectiveMessageHash = modern
        ? (executionInfo.updatedMessageHash as string)
        : hashNonEmptyMessage(executionInfo.updatedMessage as string);
      const originalMessageHash = modern
        ? (a.messageHash as string)
        : hashNonEmptyMessage(a.message as string);

      // The event's execution-info fields are the effective values actually
      // used by the SpokePool transfer path, not merely optional overrides.
      if (updatedRecipient.toLowerCase() !== expected.recipient.toLowerCase()) continue;
      if (outputToken.toLowerCase() !== expected.token.toLowerCase()) continue;
      if (effectiveAmount !== expected.amount) continue;
      if (originalMessageHash.toLowerCase() !== order.messageHash?.toLowerCase()) continue;
      if (effectiveMessageHash.toLowerCase() !== order.messageHash?.toLowerCase()) continue;
      matchedFillEvent = true;
      break;
    }

    return transfers.map((transfer) => ({ ...transfer, identityVerified: matchedFillEvent }));
  },
};
