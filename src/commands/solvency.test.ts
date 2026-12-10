import { test } from "node:test";
import assert from "node:assert/strict";
import { parse } from "./solvency.js";

test("parse: known flags parse", () => {
  const p = parse(["my-route", "--json"]);
  assert.equal(p.id, "my-route");
  assert.equal(p.json, true);
  assert.equal(p.all, false);
});

test("parse: --all parses", () => {
  const p = parse(["--all"]);
  assert.equal(p.all, true);
  assert.equal(p.id, undefined);
});

test("parse: ad-hoc route flags parse", () => {
  const p = parse([
    "--lock-chain",
    "ethereum",
    "--escrow",
    "0x1111111111111111111111111111111111111111",
    "--token",
    "0x2222222222222222222222222222222222222222",
    "--mint-chain",
    "polygon",
    "--minted",
    "0x3333333333333333333333333333333333333333",
  ]);
  assert.ok(p.adHoc);
  assert.equal(p.adHoc?.id, "ad-hoc");
  assert.equal(p.adHoc?.mint.chain, "polygon");
  assert.equal(p.adHoc?.mint.token, "0x3333333333333333333333333333333333333333");
});

test("parse: unknown flag throws instead of being silently ignored", () => {
  assert.throws(() => parse(["--all", "--bogus"]), /unknown flag "--bogus"/);
});

test("parse: second positional throws instead of being silently ignored", () => {
  assert.throws(() => parse(["route-a", "route-b"]), /unexpected argument "route-b"/);
});
