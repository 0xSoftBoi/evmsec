import { test } from "node:test";
import assert from "node:assert/strict";
import { parse } from "./settlement.js";

test("parse: known flags parse, including the diagnose subcommand", () => {
  const p = parse(["diagnose", "--source-chain", "ethereum", "--intent-tx", "0x1234", "--json"]);
  assert.equal(p.diagnose, true);
  assert.equal(p.sourceChain, "ethereum");
  assert.equal(p.intentTx, "0x1234");
  assert.equal(p.json, true);
  assert.equal(p.finalityDepth, 12);
  assert.equal(p.scanBlocks, 50_000);
});

test("parse: unknown flag throws instead of being silently ignored", () => {
  assert.throws(() => parse(["--source-chain", "ethereum", "--bogus"]), /unknown flag "--bogus"/);
});

test("parse: stray positional throws (settlement takes no positionals besides diagnose)", () => {
  assert.throws(() => parse(["frobnicate"]), /unexpected argument "frobnicate"/);
});
