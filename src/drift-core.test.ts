import { test } from "node:test";
import assert from "node:assert/strict";
import { balanceDropBp, isBalanceDrain, roleFingerprint } from "./drift-core.js";
import { RoleEntry } from "./authority-depth-core.js";

const ETHER = 10n ** 18n;
const bal = (eth: bigint): string => String(eth * ETHER);

test("balanceDropBp: integer basis points, no float drift", () => {
  assert.equal(balanceDropBp(bal(100n), bal(90n)), 1000); // 10.00%
  assert.equal(balanceDropBp(bal(100n), bal(100n)), 0);
  assert.equal(balanceDropBp(bal(100n), bal(110n)), 0); // grew — no drop
  assert.equal(balanceDropBp("0", bal(0n)), null); // zero baseline
  assert.equal(balanceDropBp("not-a-number", bal(0n)), null);
  assert.equal(balanceDropBp(bal(3n), bal(2n)), 3333); // 33.33%, truncated
});

test("isBalanceDrain: default 10% tripwire — over fires, under does not", () => {
  assert.equal(isBalanceDrain(bal(100n), bal(89n)).drain, true);
  assert.equal(isBalanceDrain(bal(100n), bal(90n)).drain, true); // exactly 10% trips
  assert.equal(isBalanceDrain(bal(100n), bal(91n)).drain, false);
  assert.equal(isBalanceDrain(bal(100n), bal(100n)).drain, false);
  assert.equal(isBalanceDrain(bal(100n), bal(150n)).drain, false); // grew
});

test("isBalanceDrain: custom pct threshold is honoured", () => {
  assert.equal(isBalanceDrain(bal(100n), bal(80n), { maxDropPct: 25 }).drain, false);
  assert.equal(isBalanceDrain(bal(100n), bal(74n), { maxDropPct: 25 }).drain, true);
  assert.equal(isBalanceDrain(bal(100n), bal(50n), { maxDropPct: 0 }).drain, true);
});

test("isBalanceDrain: absolute floor is an AND rule — both must be met", () => {
  const floor = { maxDropPct: 10, maxDropWei: String(5n * ETHER) };
  // 50% drop but only 1 ETH — below the 5 ETH floor, no trip.
  assert.equal(isBalanceDrain(bal(2n), bal(1n), floor).drain, false);
  // 50% drop of 10 ETH — both met.
  assert.equal(isBalanceDrain(bal(20n), bal(10n), floor).drain, true);
  // 100% drop of dust (1 wei) with a floor — no trip.
  assert.equal(isBalanceDrain("1", "0", { maxDropPct: 10, maxDropWei: "1000" }).drain, false);
});

test("isBalanceDrain: zero baseline and dust floor never trip", () => {
  assert.equal(isBalanceDrain("0", "0").drain, false);
  assert.equal(isBalanceDrain("0", "0", { maxDropPct: 10 }).dropPct, null);
  const r = isBalanceDrain(bal(1n), "0", { maxDropPct: 10, minBaselineWei: String(2n * ETHER) });
  assert.equal(r.drain, false);
  assert.match(r.reason, /below.*floor/);
});

test("isBalanceDrain: unreadable side is not a verdict", () => {
  assert.equal(isBalanceDrain(undefined, bal(1n)).drain, false);
  assert.equal(isBalanceDrain(bal(1n), undefined).drain, false);
  assert.equal(isBalanceDrain("abc", bal(1n)).drain, false);
});

test("roleFingerprint: deterministic, order-independent, holder-sensitive", () => {
  const roles = (holders: string[]): RoleEntry[] => [
    {
      role: "0x" + "ab".repeat(32),
      label: "MINTER_ROLE",
      holders: holders.map((address) => ({ address, kind: "contract" as const })),
      method: "enumerable",
    },
  ];
  const a = roleFingerprint(roles(["0x1111111111111111111111111111111111111111"]));
  const b = roleFingerprint(roles(["0x1111111111111111111111111111111111111111"]));
  assert.ok(a && /^0x[0-9a-f]{64}$/.test(a));
  assert.equal(a, b);
  // holder order inside a role does not change the fingerprint
  const c = roleFingerprint([
    {
      role: "0x" + "ab".repeat(32),
      label: "MINTER_ROLE",
      holders: [
        { address: "0x2222222222222222222222222222222222222222", kind: "contract" },
        { address: "0x1111111111111111111111111111111111111111", kind: "contract" },
      ],
      method: "enumerable",
    },
  ]);
  const d = roleFingerprint([
    {
      role: "0x" + "ab".repeat(32),
      label: "MINTER_ROLE",
      holders: [
        { address: "0x1111111111111111111111111111111111111111", kind: "contract" },
        { address: "0x2222222222222222222222222222222222222222", kind: "contract" },
      ],
      method: "enumerable",
    },
  ]);
  assert.equal(c, d);
  // a different holder changes it; no roles is null, not a hash
  assert.notEqual(a, roleFingerprint(roles(["0x3333333333333333333333333333333333333333"])));
  assert.equal(roleFingerprint([]), null);
});
