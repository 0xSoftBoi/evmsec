import { test } from "node:test";
import assert from "node:assert/strict";
import { assessFinality } from "./finality-core.js";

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
  const result = await assessFinality(provider(120, 110) as never, 100, 12);
  assert.equal(result.status, "finalized");
  assert.equal(result.confirmations, 21);
  assert.equal(result.scope, "execution-chain-only");
});

test("finality: confirmation depth is confirmed, never finalized", async () => {
  const result = await assessFinality(provider(111, 99) as never, 100, 12);
  assert.equal(result.status, "confirmed");
  assert.equal(result.finalizedBlock, 99);
});

test("finality: unsupported finalized tag does not turn depth into finality", async () => {
  const result = await assessFinality(provider(120, null, true) as never, 100, 12);
  assert.equal(result.status, "confirmed");
  assert.equal(result.finalizedTagSupported, false);
});

test("finality: insufficient confirmations remain pending", async () => {
  const result = await assessFinality(provider(103, 99) as never, 100, 12);
  assert.equal(result.status, "pending");
});

test("finality: invalid depth is rejected", async () => {
  await assert.rejects(() => assessFinality(provider(10, 10) as never, 1, 0), /positive integer/);
});
