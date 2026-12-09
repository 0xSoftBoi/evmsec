import type { JsonRpcProvider } from "ethers";
import type { ChainKey } from "./config.js";

export type FinalityStatus = "pending" | "confirmed" | "finalized" | "unknown";

export interface FinalityAssessment {
  status: FinalityStatus;
  blockNumber: number;
  headBlock: number;
  confirmations: number;
  requiredConfirmations: number;
  finalizedBlock: number | null;
  finalizedTagSupported: boolean;
  /** Finalized here means the execution chain's RPC finalized tag, not bridge-message settlement. */
  scope: "execution-chain-only";
  chainPolicy: "ethereum-consensus-tag" | "rollup-execution-tag-only" | "polygon-checkpoint-not-assessed";
  settlementFinality: "not-assessed";
  note: string;
}

/**
 * Assess a receipt block conservatively.
 *
 * A confirmation-depth threshold can only produce "confirmed". "Finalized"
 * requires the RPC's explicit finalized block tag to cover the receipt block.
 * If neither signal can be obtained, return "unknown" rather than pass.
 */
const CHAIN_FINALITY_POLICY: Record<ChainKey, FinalityAssessment["chainPolicy"]> = {
  ethereum: "ethereum-consensus-tag",
  sepolia: "ethereum-consensus-tag",
  base: "rollup-execution-tag-only",
  "base-sepolia": "rollup-execution-tag-only",
  arbitrum: "rollup-execution-tag-only",
  optimism: "rollup-execution-tag-only",
  linea: "rollup-execution-tag-only",
  scroll: "rollup-execution-tag-only",
  polygon: "polygon-checkpoint-not-assessed",
};

export async function assessFinality(
  provider: Pick<JsonRpcProvider, "getBlockNumber" | "getBlock">,
  chain: ChainKey,
  blockNumber: number,
  requiredConfirmations: number,
): Promise<FinalityAssessment> {
  if (!Number.isSafeInteger(blockNumber) || blockNumber < 0) throw new Error("invalid receipt block number");
  if (!Number.isSafeInteger(requiredConfirmations) || requiredConfirmations < 1)
    throw new Error("finality confirmations must be a positive integer");

  const [headBlock, finalizedResult] = await Promise.all([
    provider.getBlockNumber(),
    provider.getBlock("finalized").then(
      (block) => ({ supported: true, number: block?.number ?? null }),
      () => ({ supported: false, number: null }),
    ),
  ]);
  const confirmations = Math.max(0, headBlock - blockNumber + 1);
  const finalizedBlock = finalizedResult.number;
  const common = {
    blockNumber,
    headBlock,
    confirmations,
    requiredConfirmations,
    finalizedBlock,
    finalizedTagSupported: finalizedResult.supported,
    scope: "execution-chain-only" as const,
    chainPolicy: CHAIN_FINALITY_POLICY[chain],
    settlementFinality: "not-assessed" as const,
  };

  if (finalizedBlock !== null && finalizedBlock >= blockNumber && finalizedBlock <= headBlock && headBlock >= blockNumber) {
    return {
      ...common,
      status: "finalized",
      note: chainPolicyNote(CHAIN_FINALITY_POLICY[chain]),
    };
  }
  if (confirmations >= requiredConfirmations) {
    return {
      ...common,
      status: "confirmed",
      note: finalizedResult.supported
        ? "Confirmation threshold reached, but the RPC finalized tag does not yet cover this block."
        : "Confirmation threshold reached; this RPC does not expose a usable finalized block tag.",
    };
  }
  if (finalizedResult.supported || confirmations > 0) {
    return {
      ...common,
      status: "pending",
      note: "The block has not reached the configured confirmation threshold or the RPC finalized tag.",
    };
  }
  return {
    ...common,
    status: "unknown",
    note: "Could not establish confirmations or finalized status for this receipt block.",
  };
}

function chainPolicyNote(policy: FinalityAssessment["chainPolicy"]): string {
  switch (policy) {
    case "ethereum-consensus-tag":
      return "The execution-chain finalized tag covers this block. Protocol settlement finality is a separate assessment.";
    case "rollup-execution-tag-only":
      return "The rollup execution-chain finalized tag covers this block; L1 data availability, challenge/proof finality, and bridge-message identity are not assessed.";
    case "polygon-checkpoint-not-assessed":
      return "The execution-chain finalized tag covers this block; Polygon checkpoint/finality semantics and bridge-message identity are not assessed.";
  }
}

export interface ProtocolFinalityPolicy {
  protocol: string;
  settlementModel: "cross-chain-message" | "same-chain-order";
  messageIdentity: "not-verified-by-current-adapter" | "matched-to-origin-deposit-and-destination-fill";
  settlementFinality: "not-assessed";
  requiredEvidence: string;
}

/** Explicitly state what each current protocol adapter does not establish. */
export function protocolFinalityPolicy(protocol: string): ProtocolFinalityPolicy {
  switch (protocol) {
    case "erc7683":
      return {
        protocol,
        settlementModel: "cross-chain-message",
        messageIdentity: "not-verified-by-current-adapter",
        settlementFinality: "not-assessed",
        requiredEvidence: "Destination fill event and orderId/settler linkage, plus any protocol-specific settlement proof.",
      };
    case "across":
      return {
        protocol,
        settlementModel: "cross-chain-message",
        messageIdentity: "matched-to-origin-deposit-and-destination-fill",
        settlementFinality: "not-assessed",
        requiredEvidence: "Origin deposit and destination FilledRelay/FilledV3Relay must match originChainId, depositId, output token, recipient, amount, and message hash; the fill event emitter must match EVMSEC_ACROSS_SPOKE_POOL_<destinationChainId>. HubPool/root-bundle settlement and relayer repayment remain unverified.",
      };
    case "cow":
      return {
        protocol,
        settlementModel: "same-chain-order",
        messageIdentity: "not-verified-by-current-adapter",
        settlementFinality: "not-assessed",
        requiredEvidence: "GPv2 Trade event matched to the exact order UID and verified receiver semantics in the same canonical transaction.",
      };
    default:
      return {
        protocol,
        settlementModel: "cross-chain-message",
        messageIdentity: "not-verified-by-current-adapter",
        settlementFinality: "not-assessed",
        requiredEvidence: "Protocol-specific destination execution event bound to the origin message/order ID and canonical settlement proof.",
      };
  }
}
