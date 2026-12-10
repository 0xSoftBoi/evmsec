import { test } from "node:test";
import assert from "node:assert/strict";
import { parse } from "./run.js";

const USAGE = "usage: evmsec verification-status <address>";
const ADDR = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"; // USDC, used as an address only

test("parse: blank --etherscan-api-key is rejected, not silently replaced by the env var", () => {
  assert.throws(() => parse([ADDR, "--etherscan-api-key", ""], USAGE), /requires a key/);
  assert.throws(() => parse([ADDR, "--etherscan-api-key", "   "], USAGE), /requires a key/);
});

test("parse: missing --etherscan-api-key value is rejected", () => {
  assert.throws(() => parse([ADDR, "--etherscan-api-key"], USAGE), /requires a key/);
});

test("parse: non-blank --etherscan-api-key is accepted", () => {
  const p = parse([ADDR, "--etherscan-api-key", "key-123"], USAGE);
  assert.equal(p.etherscanApiKey, "key-123");
  assert.equal(p.address, ADDR);
});

test("parse: no flag → no key", () => {
  const p = parse([ADDR], USAGE);
  assert.equal(p.etherscanApiKey, undefined);
});

test("parse: known flags parse", () => {
  const p = parse([ADDR, "--chain", "base", "--json"], USAGE);
  assert.equal(p.address, ADDR);
  assert.equal(p.chainKey, "base");
  assert.equal(p.json, true);
  assert.equal(p.sarif, false);
  assert.equal(p.failOn, "critical");
});

test("parse: unknown flag throws instead of being silently ignored", () => {
  assert.throws(() => parse([ADDR, "--jsoon"], USAGE), /unknown flag "--jsoon"/);
  assert.throws(() => parse([ADDR, "--bogus"], USAGE), /unknown flag "--bogus"/);
});

test("parse: second positional throws instead of being silently ignored", () => {
  assert.throws(
    () => parse([ADDR, "0x2222222222222222222222222222222222222222"], USAGE),
    /unexpected argument "0x2222222222222222222222222222222222222222"/,
  );
});

test("parse: missing address throws the usage", () => {
  assert.throws(() => parse(["--json"], USAGE), /usage: evmsec verification-status/);
});
