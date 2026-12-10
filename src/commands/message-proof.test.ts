import { test } from "node:test";
import assert from "node:assert/strict";
import { parse } from "./message-proof.js";

test("parse: known flags parse", () => {
  const p = parse(["--layer", "hyperlane", "--chain", "base", "--id", "0x1234", "--json"]);
  assert.equal(p.layer, "hyperlane");
  assert.equal(p.chainKey, "base");
  assert.equal(p.id, "0x1234");
  assert.equal(p.json, true);
});

test("parse: unknown flag throws instead of being silently ignored", () => {
  assert.throws(() => parse(["--layer", "hyperlane", "--bogus"]), /unknown flag "--bogus"/);
});

test("parse: stray positional throws (message-proof takes no positionals)", () => {
  assert.throws(() => parse(["extra"]), /unexpected argument "extra"/);
});
