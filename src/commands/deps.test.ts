import { test } from "node:test";
import assert from "node:assert/strict";
import { parse } from "./deps.js";

test("parse: known flags parse", () => {
  const p = parse(["deps.json", "--fail-on", "warning", "--json"]);
  assert.equal(p.file, "deps.json");
  assert.equal(p.failOn, "warning");
  assert.equal(p.json, true);
  assert.equal(p.sarif, false);
});

test("parse: --file sets the manifest", () => {
  const p = parse(["--file", "other.json"]);
  assert.equal(p.file, "other.json");
});

test("parse: unknown flag throws instead of being silently ignored", () => {
  assert.throws(() => parse(["deps.json", "--jsoon"]), /unknown flag "--jsoon"/);
});

test("parse: second manifest path throws instead of silently overwriting the first", () => {
  assert.throws(() => parse(["a.json", "b.json"]), /unexpected argument "b.json"/);
  assert.throws(() => parse(["--file", "a.json", "b.json"]), /unexpected argument "b.json"/);
});
