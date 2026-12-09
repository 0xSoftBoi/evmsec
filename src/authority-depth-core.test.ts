import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ZERO_ADDRESS,
  classifyAuthorityDepth,
  classifyRoleGraph,
  classifySafeDepth,
  type RoleEntry,
} from "./authority-depth-core.js";

const EOA_A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const EOA_B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const CONTRACT_A = "0xcccccccccccccccccccccccccccccccccccccccc";
const CONTRACT_B = "0xdddddddddddddddddddddddddddddddddddddddd";
const MODULE = "0x1111111111111111111111111111111111111111";
const GUARD = "0x2222222222222222222222222222222222222222";

const holder = (address: string, kind: "eoa" | "contract"): RoleEntry["holders"][number] => ({ address, kind });
const role = (over: Partial<RoleEntry> & { label: string | null }): RoleEntry => ({
  role: "0x" + "ab".repeat(32),
  holders: [],
  method: "enumerable",
  ...over,
});

// ── Safe depth ──────────────────────────────────────────────────────────────

test("classifySafeDepth: not a Safe returns null", () => {
  assert.equal(
    classifySafeDepth({ isSafe: false, modules: [], modulesRead: false, guard: null, guardRead: false }),
    null,
  );
});

test("classifySafeDepth: clean Safe — no modules, no guard", () => {
  const v = classifySafeDepth({ isSafe: true, modules: [], modulesRead: true, guard: null, guardRead: true });
  assert.ok(v);
  assert.equal(v.risk, "info");
  assert.equal(v.fail, false);
  assert.match(v.summary, /no enabled modules/);
  assert.match(v.summary, /no guard set/);
});

test("classifySafeDepth: zero-address guard reads as no guard", () => {
  const v = classifySafeDepth({
    isSafe: true,
    modules: [],
    modulesRead: true,
    guard: ZERO_ADDRESS,
    guardRead: true,
  });
  assert.ok(v);
  assert.equal(v.risk, "info");
  assert.match(v.summary, /no guard set/);
});

test("classifySafeDepth: enabled module is elevated, not a fail, and named", () => {
  const v = classifySafeDepth({
    isSafe: true,
    modules: [MODULE],
    modulesRead: true,
    guard: null,
    guardRead: true,
  });
  assert.ok(v);
  assert.equal(v.risk, "elevated");
  assert.equal(v.fail, false);
  assert.match(v.summary, /1 enabled module/);
  assert.match(v.summary, new RegExp(MODULE.slice(2), "i"));
  assert.match(v.summary, /bypass/);
});

test("classifySafeDepth: non-zero guard is elevated and named", () => {
  const v = classifySafeDepth({
    isSafe: true,
    modules: [],
    modulesRead: true,
    guard: GUARD,
    guardRead: true,
  });
  assert.ok(v);
  assert.equal(v.risk, "elevated");
  assert.equal(v.fail, false);
  assert.match(v.summary, new RegExp(GUARD.slice(2), "i"));
});

test("classifySafeDepth: unreadable modules/guard read elevated, not clean", () => {
  const v = classifySafeDepth({
    isSafe: true,
    modules: [],
    modulesRead: false,
    guard: null,
    guardRead: false,
  });
  assert.ok(v);
  assert.equal(v.risk, "elevated");
  assert.equal(v.fail, false);
  assert.match(v.summary, /could not read the enabled modules/);
  assert.match(v.summary, /could not read the guard/);
});

// ── Role graph ──────────────────────────────────────────────────────────────

test("classifyRoleGraph: no roles detected is info, not a fail", () => {
  const v = classifyRoleGraph([]);
  assert.equal(v.risk, "info");
  assert.equal(v.fail, false);
});

test("classifyRoleGraph: EOA holder of a role is critical and fails", () => {
  const v = classifyRoleGraph([
    role({ label: "MINTER_ROLE", holders: [holder(EOA_A, "eoa"), holder(CONTRACT_A, "contract")] }),
  ]);
  assert.equal(v.risk, "critical");
  assert.equal(v.fail, true);
  assert.match(v.summary, /MINTER_ROLE/);
  assert.match(v.summary, new RegExp(EOA_A.slice(2), "i"));
});

test("classifyRoleGraph: a role with a single contract member fails", () => {
  const v = classifyRoleGraph([role({ label: "DEFAULT_ADMIN_ROLE", holders: [holder(CONTRACT_A, "contract")] })]);
  assert.equal(v.risk, "critical");
  assert.equal(v.fail, true);
  assert.match(v.summary, /single member/);
});

test("classifyRoleGraph: several contract holders is elevated, not a fail", () => {
  const v = classifyRoleGraph([
    role({ label: "DEFAULT_ADMIN_ROLE", holders: [holder(CONTRACT_A, "contract"), holder(CONTRACT_B, "contract")] }),
  ]);
  assert.equal(v.risk, "elevated");
  assert.equal(v.fail, false);
  assert.match(v.summary, /2 holders, all contracts/);
});

test("classifyRoleGraph: a role with no holders is info", () => {
  const v = classifyRoleGraph([role({ label: "MINTER_ROLE", holders: [] })]);
  assert.equal(v.risk, "info");
  assert.equal(v.fail, false);
  assert.match(v.summary, /no current holders/);
});

test("classifyRoleGraph: unenumerable role is elevated with its note", () => {
  const v = classifyRoleGraph([role({ label: "PAUSER_ROLE", holders: [], method: "none", note: "getLogs capped" })]);
  assert.equal(v.risk, "elevated");
  assert.equal(v.fail, false);
  assert.match(v.summary, /could not be enumerated/);
});

test("classifyRoleGraph: unlabeled event-discovered role is identified by hash", () => {
  const v = classifyRoleGraph([role({ role: "0x" + "cd".repeat(32), label: null, holders: [holder(EOA_B, "eoa")] })]);
  assert.equal(v.risk, "critical");
  assert.equal(v.fail, true);
  assert.match(v.summary, /role 0xcdcdcdcd…/);
});

test("classifyRoleGraph: critical beats elevated across roles", () => {
  const v = classifyRoleGraph([
    role({ label: "MINTER_ROLE", holders: [holder(CONTRACT_A, "contract"), holder(CONTRACT_B, "contract")] }),
    role({ label: "PAUSER_ROLE", holders: [holder(EOA_A, "eoa")] }),
  ]);
  assert.equal(v.risk, "critical");
  assert.equal(v.fail, true);
});

// ── Combined ────────────────────────────────────────────────────────────────

test("classifyAuthorityDepth: clean Safe + no roles is info", () => {
  const v = classifyAuthorityDepth({
    safeDepth: { isSafe: true, modules: [], modulesRead: true, guard: null, guardRead: true },
    roles: [],
  });
  assert.equal(v.risk, "info");
  assert.equal(v.fail, false);
  assert.ok(v.safeDepth);
  assert.match(v.summary, /no enabled modules/);
});

test("classifyAuthorityDepth: module (elevated) + EOA role holder (critical) → critical + fail", () => {
  const v = classifyAuthorityDepth({
    safeDepth: { isSafe: true, modules: [MODULE], modulesRead: true, guard: null, guardRead: true },
    roles: [role({ label: "MINTER_ROLE", holders: [holder(EOA_A, "eoa")] })],
  });
  assert.equal(v.risk, "critical");
  assert.equal(v.fail, true);
  assert.match(v.summary, /enabled module/);
  assert.match(v.summary, /MINTER_ROLE/);
});

test("classifyAuthorityDepth: non-Safe target, role graph still classified", () => {
  const v = classifyAuthorityDepth({
    safeDepth: { isSafe: false, modules: [], modulesRead: false, guard: null, guardRead: false },
    roles: [role({ label: "MINTER_ROLE", holders: [holder(CONTRACT_A, "contract"), holder(CONTRACT_B, "contract")] })],
  });
  assert.equal(v.safeDepth, null);
  assert.equal(v.risk, "elevated");
  assert.equal(v.fail, false);
});
