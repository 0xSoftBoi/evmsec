import { test } from "node:test";
import assert from "node:assert/strict";
import { assessFinality, protocolFinalityPolicy } from "./finality-core.js";

function provider(head: number, finalized: number | null, tagError = false) {
  return {
    getBlockNumber: async () => head,
    getBlock: async (tag: string | number) => {
      if (tag === "finalized") {
        if (tagError) throw new Error("unsupported block tag");
        return finalized === null ? null : ({ number: finalized } as never);
      }
      throw new Error("unexpected block lookup");
    },
  };
}

test("finality: only the explicit finalized tag yields finalized", async () => {
  const result = await assessFinality(provider(120, 110) as never, "ethereum", 100, 12);
  assert.equal(result.status, "finalized");
  assert.equal(result.confirmations, 21);
  assert.equal(result.scope, "execution-chain-only");
});

test("finality: confirmation depth is confirmed, never finalized", async () => {
  const result = await assessFinality(provider(111, 99) as never, "ethereum", 100, 12);
  assert.equal(result.status, "confirmed");
  assert.equal(result.finalizedBlock, 99);
});

test("finality: unsupported finalized tag does not turn depth into finality", async () => {
  const result = await assessFinality(provider(120, null, true) as never, "arbitrum", 100, 12);
  assert.equal(result.status, "confirmed");
  assert.equal(result.finalizedTagSupported, false);
});

test("finality: insufficient confirmations remain pending", async () => {
  const result = await assessFinality(provider(103, 99) as never, "base", 100, 12);
  assert.equal(result.status, "pending");
});

test("finality: invalid depth is rejected", async () => {
  await assert.rejects(() => assessFinality(provider(10, 10) as never, "ethereum", 1, 0), /positive integer/);
});

test("finality: rollup finalized tag is explicitly execution-only", async () => {
  const result = await assessFinality(provider(120, 110) as never, "optimism", 100, 12);
  assert.equal(result.status, "finalized");
  assert.equal(result.chainPolicy, "rollup-execution-tag-only");
  assert.equal(result.settlementFinality, "not-assessed");
  assert.match(result.note, /L1 data availability/);
});

test("finality: Polygon checkpoint semantics are not inferred from execution tag", async () => {
  const result = await assessFinality(provider(120, 110) as never, "polygon", 100, 12);
  assert.equal(result.chainPolicy, "polygon-checkpoint-not-assessed");
  assert.match(result.note, /checkpoint/);
});

test("protocol policy: Across requires deposit ID and HubPool settlement evidence", () => {
  const policy = protocolFinalityPolicy("across");
  assert.equal(policy.messageIdentity, "matched-to-origin-deposit-and-destination-fill");
  assert.match(policy.requiredEvidence, /depositId/);
  assert.match(policy.requiredEvidence, /HubPool/);
});

test("protocol policy: CoW is modeled as same-chain order execution", () => {
  const policy = protocolFinalityPolicy("cow");
  assert.equal(policy.settlementModel, "same-chain-order");
  assert.match(policy.requiredEvidence, /order UID/);
});

test("finality: a finalized tag ahead of the observed head is rejected", async () => {
  const result = await assessFinality(provider(90, 110) as never, "ethereum", 100, 12);
  assert.equal(result.status, "pending");
  assert.equal(result.finalizedBlock, 110);
});
