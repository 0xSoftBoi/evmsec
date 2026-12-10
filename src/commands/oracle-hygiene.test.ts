import { test } from "node:test";
import assert from "node:assert/strict";
import { parse } from "./oracle-hygiene.js";

const FEED = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";

test("parse: known flags parse", () => {
  const p = parse([FEED, "--chain", "base", "--heartbeat", "60", "--skip-source", "--json"]);
  assert.equal(p.address, FEED);
  assert.equal(p.chainKey, "base");
  assert.equal(p.heartbeatSec, 60);
  assert.equal(p.skipSource, true);
  assert.equal(p.json, true);
});

test("parse: unknown flag throws instead of being silently ignored", () => {
  assert.throws(() => parse([FEED, "--heartbeet", "60"]), /unknown flag "--heartbeet"/);
  assert.throws(() => parse([FEED, "--bogus"]), /unknown flag "--bogus"/);
});

test("parse: unknown flag is not swallowed as the feed address", () => {
  assert.throws(() => parse(["--bogus"]), /unknown flag "--bogus"/);
});

test("parse: second positional throws instead of being silently ignored", () => {
  assert.throws(
    () => parse([FEED, "0x2222222222222222222222222222222222222222"]),
    /unexpected argument "0x2222222222222222222222222222222222222222"/,
  );
});
