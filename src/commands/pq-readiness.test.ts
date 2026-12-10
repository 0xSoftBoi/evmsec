import { test } from "node:test";
import assert from "node:assert/strict";
import { parse } from "./pq-readiness.js";

const TARGET = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";

test("parse: known flags parse", () => {
  const p = parse([TARGET, "--chain", "base", "--json"]);
  assert.equal(p.address, TARGET);
  assert.equal(p.chainKey, "base");
  assert.equal(p.json, true);
});

test("parse: unknown flag throws instead of being silently ignored", () => {
  assert.throws(() => parse([TARGET, "--bogus"]), /unknown flag "--bogus"/);
});

test("parse: unknown flag is not swallowed as the address", () => {
  assert.throws(() => parse(["--bogus"]), /unknown flag "--bogus"/);
});

test("parse: second positional throws instead of being silently ignored", () => {
  assert.throws(
    () => parse([TARGET, "0x2222222222222222222222222222222222222222"]),
    /unexpected argument "0x2222222222222222222222222222222222222222"/,
  );
});
