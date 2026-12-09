import type { JsonRpcProvider } from "ethers";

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
  note: string;
}

/**
 * Assess a receipt block conservatively.
 *
 * A confirmation-depth threshold can only produce "confirmed". "Finalized"
 * requires the RPC's explicit finalized block tag to cover the receipt block.
 * If neither signal can be obtained, return "unknown" rather than pass.
 */
export async function assessFinality(
  provider: Pick<JsonRpcProvider, "getBlockNumber" | "getBlock">,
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
  };

  if (finalizedBlock !== null && finalizedBlock >= blockNumber) {
    return {
      ...common,
      status: "finalized",
      note: "The execution-chain RPC finalized tag covers this block. This does not prove L1 settlement or bridge-message identity.",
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
