import { test } from "node:test";
import assert from "node:assert/strict";
import { parse } from "./audit-bridge.js";

const USAGE = "usage: evmsec audit-bridge <route-id> [--min-delay <hours>] [--fail-on warning] [--json|--sarif]";

test("parse: known flags parse", () => {
  const p = parse(["my-route", "--json"], USAGE);
  assert.equal(p.routeId, "my-route");
  assert.equal(p.json, true);
  assert.equal(p.sarif, false);
  assert.equal(p.failOn, "critical");
});

test("parse: unknown flag throws instead of being silently ignored", () => {
  assert.throws(() => parse(["my-route", "--bogus"], USAGE), /unknown flag "--bogus"/);
});

test("parse: second positional throws instead of being silently ignored", () => {
  assert.throws(() => parse(["route-a", "route-b"], USAGE), /unexpected argument "route-b"/);
});

test("parse: missing route id throws the usage", () => {
  assert.throws(() => parse(["--json"], USAGE), /usage: evmsec audit-bridge/);
});
