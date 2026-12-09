import { keccak256, toUtf8Bytes } from "ethers";
import { RoleEntry } from "./authority-depth-core.js";

/**
 * Drift / baseline track — pure logic, no network.
 *
 * `authority snapshot/check/watch` (see `authority-watch-core.ts`) already
 * diffs the authority-relevant state of monitored addresses. This module is
 * the part of that track that is *not* a plain field equality:
 *
 *   1. **Balance-drain tripwire.** A native balance changes legitimately all
 *      the time (gas top-ups, Safe spending), so a raw balance diff would
 *      fail CI on every run. The tripwire fires only on a *drop* past a
 *      user-supplied threshold: at least `maxDropPct` percent (default 10),
 *      and — when the caller also supplies one — at least `maxDropWei`
 *      absolute. Both conditions must hold when both are given, so a 100%
 *      drop of dust does not page anyone unless the operator asked for it.
 *      The threshold is deliberately operator-supplied: evmsec does not
 *      invent a universal "normal" withdrawal rate. An increase, a flat
 *      balance, and a zero baseline never trip it.
 *   2. **Role fingerprint.** A compact hash of a contract's privileged-role
 *      graph (`role:holder,holder` lines, sorted), so a role grant/revoke
 *      shows up as baseline drift without storing the whole graph in the
 *      baseline file. `null` means "captured, no AccessControl roles";
 *      `undefined` (absence of the field) means "not captured" and is never
 *      diffed — the role-graph read needs archive `eth_getLogs`, which the
 *      default public RPC refuses, so it is opt-in (`--roles`).
 *
 * Bytecode immutability needs no new logic here: `diffSnapshots` already
 * fails on any `codehash` change, and the check renderer labels that drift
 * explicitly. The guard field is a plain diff (see `authority-watch-core.ts`).
 */

export interface BalanceDrainOpts {
  /** percent drop that trips, 0–100. Default 10. */
  maxDropPct?: number;
  /** absolute drop (wei, decimal string) that must also be met, when given. */
  maxDropWei?: string;
  /** baseline balances below this (wei, decimal string) never trip. Default 0. */
  minBaselineWei?: string;
}

export interface BalanceDrainResult {
  drain: boolean;
  /** signed drop in wei (negative = balance grew). 0n when unparseable. */
  dropWei: bigint;
  /** percent drop, or null when the baseline is zero/unparseable. */
  dropPct: number | null;
  reason: string;
}

function parseWei(s: string | undefined): bigint | null {
  if (s === undefined) return null;
  try {
    if (!/^\d+$/.test(s)) return null;
    return BigInt(s);
  } catch {
    return null;
  }
}

/** Percent drop from baseline to current, in basis points (integer math). */
export function balanceDropBp(baseWei: string, currentWei: string): number | null {
  const base = parseWei(baseWei);
  const current = parseWei(currentWei);
  if (base === null || current === null || base <= 0n) return null;
  const drop = base - current;
  if (drop <= 0n) return 0;
  // drop * 10000 / base — integer division, no float until the end.
  return Number((drop * 10000n) / base);
}

/** Fold a baseline/current balance pair into the tripwire verdict. Pure. */
export function isBalanceDrain(
  baseWei: string | undefined,
  currentWei: string | undefined,
  opts: BalanceDrainOpts = {},
): BalanceDrainResult {
  const maxDropPct = opts.maxDropPct ?? 10;
  const base = parseWei(baseWei);
  const current = parseWei(currentWei);
  if (base === null || current === null) {
    return { drain: false, dropWei: 0n, dropPct: null, reason: "balance unreadable on one side — no tripwire verdict" };
  }
  const dropWei = base - current;
  if (base <= 0n) {
    return { drain: false, dropWei, dropPct: null, reason: "baseline balance is zero — no tripwire verdict" };
  }
  if (dropWei <= 0n) {
    return { drain: false, dropWei, dropPct: 0, reason: "balance did not drop" };
  }
  const dropBp = balanceDropBp(baseWei!, currentWei!)!;
  const dropPct = dropBp / 100;
  if (dropPct < maxDropPct) {
    return {
      drain: false,
      dropWei,
      dropPct,
      reason: `balance fell ${dropPct.toFixed(2)}% (${dropWei} wei) — below the ${maxDropPct}% tripwire`,
    };
  }
  if (opts.maxDropWei !== undefined) {
    const floor = parseWei(opts.maxDropWei);
    if (floor !== null && dropWei < floor) {
      return {
        drain: false,
        dropWei,
        dropPct,
        reason: `balance fell ${dropPct.toFixed(2)}% but only ${dropWei} wei — below the ${opts.maxDropWei} wei floor`,
      };
    }
  }
  if (opts.minBaselineWei !== undefined) {
    const floor = parseWei(opts.minBaselineWei);
    if (floor !== null && base < floor) {
      return {
        drain: false,
        dropWei,
        dropPct,
        reason: `baseline balance ${base} wei is below the ${opts.minBaselineWei} wei floor — dust, no tripwire verdict`,
      };
    }
  }
  return {
    drain: true,
    dropWei,
    dropPct,
    reason:
      `balance fell ${dropPct.toFixed(2)}% (${dropWei} wei)` +
      ` — exceeds the ${maxDropPct}% tripwire` +
      (opts.maxDropWei !== undefined ? ` and the ${opts.maxDropWei} wei floor` : ""),
  };
}

/**
 * Compact fingerprint of a privileged-role graph: keccak256 over sorted
 * `role:holder,holder` lines. Order-independent, holder-sensitive. Null
 * when there are no roles at all.
 */
export function roleFingerprint(roles: RoleEntry[]): string | null {
  if (roles.length === 0) return null;
  const lines = roles
    .map(
      (r) =>
        `${r.role.toLowerCase()}:${[...r.holders]
          .map((h) => h.address.toLowerCase())
          .sort()
          .join(",")}`,
    )
    .sort();
  return keccak256(toUtf8Bytes(lines.join("\n")));
}
