import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ZERO_ADDRESS,
  classifyMint,
  classifyMints,
  mintKey,
  mintShareBp,
  newMints,
  parseAmountThreshold,
  parseMintLogs,
  type MintAuthContext,
  type MintEvent,
} from "./mint-tripwire-core.js";

const BRIDGE = "0x000000000000000000000000000000000000b1d9";
const MINTER_EOA = "0x00000000000000000000000000000000000000a1";
const ATTACKER = "0x00000000000000000000000000000000000000a7";
const RECIPIENT = "0x00000000000000000000000000000000000000b2";
const TOKEN = "0x00000000000000000000000000000000000000c3";
const TX = "0x" + "ab".repeat(32);

function mint(over: Partial<MintEvent> = {}): MintEvent {
  return {
    tx: TX,
    block: 100,
    logIndex: 0,
    to: RECIPIENT,
    value: 1000n,
    txFrom: MINTER_EOA,
    txTo: TOKEN,
    supplyAfter: 1_000_000n,
    ...over,
  };
}

const EOA_SET: MintAuthContext = {
  authorized: [MINTER_EOA],
  minterSetKnown: true,
  hasContractMinter: false,
  cap: null,
};

const CONTRACT_SET: MintAuthContext = {
  authorized: [BRIDGE],
  minterSetKnown: true,
  hasContractMinter: true,
  cap: null,
};

// ── parseMintLogs ────────────────────────────────────────────────────────────

test("parseMintLogs: keeps only Transfer-from-zero logs, in order", () => {
  const { mints, skipped } = parseMintLogs([
    { transactionHash: TX, blockNumber: 1, logIndex: 0, args: { from: ZERO_ADDRESS, to: RECIPIENT, value: 5n } },
    { transactionHash: TX, blockNumber: 1, logIndex: 1, args: { from: MINTER_EOA, to: RECIPIENT, value: 5n } },
    { transactionHash: TX, blockNumber: 2, logIndex: 0, args: { from: ZERO_ADDRESS, to: RECIPIENT, value: 7n } },
  ]);
  assert.equal(mints.length, 2);
  assert.equal(mints[0]?.value, 5n);
  assert.equal(mints[1]?.block, 2);
  assert.equal(skipped, 0);
});

test("parseMintLogs: malformed mint logs are counted, never thrown", () => {
  const { mints, skipped } = parseMintLogs([
    { transactionHash: TX, blockNumber: 1, logIndex: 0, args: { from: ZERO_ADDRESS, to: "not-an-address", value: 5n } },
    { transactionHash: TX, blockNumber: 1, logIndex: 1, args: { from: ZERO_ADDRESS, to: RECIPIENT } },
    { transactionHash: TX, blockNumber: 1, logIndex: 2, args: { from: ZERO_ADDRESS, to: RECIPIENT, value: "nope" } },
    { transactionHash: TX, blockNumber: 1, logIndex: 3, args: { from: ZERO_ADDRESS, to: RECIPIENT, value: -5n } },
  ]);
  assert.deepEqual(mints, []);
  assert.equal(skipped, 4);
});

// ── classifyMint ─────────────────────────────────────────────────────────────

test("classifyMint: authorized direct mint by an EOA minter is ok, no alert", () => {
  const c = classifyMint(mint(), EOA_SET);
  assert.equal(c.kind, "authorized");
  assert.equal(c.severity, "ok");
  assert.equal(c.alert, false);
});

test("classifyMint: mint via a tx sent to the authorized bridge contract is authorized", () => {
  const c = classifyMint(mint({ txFrom: ATTACKER, txTo: BRIDGE }), CONTRACT_SET);
  assert.equal(c.kind, "authorized");
  assert.equal(c.alert, false);
});

test("classifyMint: unauthorized mint is critical when every authorized minter is an EOA", () => {
  const c = classifyMint(mint({ txFrom: ATTACKER, txTo: TOKEN }), EOA_SET);
  assert.equal(c.kind, "unauthorized");
  assert.equal(c.severity, "critical");
  assert.equal(c.alert, true);
});

test("classifyMint: same endpoints read unknown-minter when an authorized minter is a contract", () => {
  const c = classifyMint(mint({ txFrom: ATTACKER, txTo: TOKEN }), CONTRACT_SET);
  assert.equal(c.kind, "unknown-minter");
  assert.equal(c.severity, "warning");
  assert.equal(c.alert, true, "unconfirmed mint trips the wire");
  assert.match(c.reason, /call chain/);
});

test("classifyMint: unenumerable minter set reads unknown-minter, never clean", () => {
  const c = classifyMint(mint(), { ...EOA_SET, minterSetKnown: false });
  assert.equal(c.kind, "unknown-minter");
  assert.equal(c.severity, "warning");
  assert.equal(c.alert, true);
});

test("classifyMint: unreadable mint tx reads unknown-minter", () => {
  const c = classifyMint(mint({ txFrom: null, txTo: null }), EOA_SET);
  assert.equal(c.kind, "unknown-minter");
  assert.equal(c.alert, true);
});

test("classifyMint: supply after mint past the cap is critical, even for an authorized minter", () => {
  const c = classifyMint(mint({ supplyAfter: 2_000_000n }), { ...EOA_SET, cap: 1_500_000n });
  assert.equal(c.kind, "past-cap");
  assert.equal(c.severity, "critical");
  assert.equal(c.alert, true);
});

test("classifyMint: cap is not checked when supply-after is unread", () => {
  const c = classifyMint(mint({ supplyAfter: null }), { ...EOA_SET, cap: 500n });
  assert.equal(c.kind, "authorized");
  assert.equal(c.alert, false);
});

test("classifyMint: --any-mint trips on an authorized mint", () => {
  const c = classifyMint(mint(), EOA_SET, { anyMint: true });
  assert.equal(c.kind, "any-mint");
  assert.equal(c.severity, "critical");
  assert.equal(c.alert, true);
});

test("classifyMint: authorized mint at/above --max-mint is critical, below is ok", () => {
  assert.equal(classifyMint(mint({ value: 1000n }), EOA_SET, { maxMint: 1000n }).kind, "authorized-large");
  assert.equal(classifyMint(mint({ value: 999n }), EOA_SET, { maxMint: 1000n }).kind, "authorized");
});

test("classifyMint: authorized mint at/above --max-mint-pct of supply is critical", () => {
  // 1000 of 1,000,000 = 0.10%
  assert.equal(classifyMint(mint(), EOA_SET, { maxMintPct: 0.1 }).kind, "authorized-large");
  assert.equal(classifyMint(mint(), EOA_SET, { maxMintPct: 0.11 }).kind, "authorized");
  assert.equal(
    classifyMint(mint({ supplyAfter: null }), EOA_SET, { maxMintPct: 0.01 }).kind,
    "authorized",
    "no supply-after → pct unknowable → no trip",
  );
});

// ── batch + helpers ──────────────────────────────────────────────────────────

test("classifyMints: batch verdict trips on any alert, counts every kind", () => {
  const r = classifyMints(
    [
      mint({ supplyAfter: 4n }),
      mint({ tx: "0x" + "cd".repeat(32), txFrom: ATTACKER, supplyAfter: 4n }),
      mint({ tx: "0x" + "ef".repeat(32), supplyAfter: 9n }),
    ],
    { ...EOA_SET, cap: 5n },
    {},
  );
  assert.equal(r.trip, true);
  assert.equal(r.counts.authorized, 1);
  assert.equal(r.counts.unauthorized, 1);
  assert.equal(r.counts["past-cap"], 1);
  assert.equal(r.alerts.length, 2);
  assert.match(r.summary, /unauthorized/);
});

test("classifyMints: all-authorized batch does not trip", () => {
  const r = classifyMints([mint(), mint({ logIndex: 1 })], EOA_SET);
  assert.equal(r.trip, false);
  assert.equal(r.alerts.length, 0);
});

test("newMints: only unseen tx+logIndex pairs are new (dedup for --watch)", () => {
  const seen = new Set([mintKey(mint())]);
  const fresh = newMints(seen, [mint(), mint({ logIndex: 1 }), mint({ tx: "0x" + "cd".repeat(32) })]);
  assert.equal(fresh.length, 2);
  assert.equal(fresh[0]?.logIndex, 1);
});

test("mintShareBp: basis points of a mint against supply-after", () => {
  assert.equal(mintShareBp(1000n, 1_000_000n), 10);
  assert.equal(mintShareBp(0n, 1_000_000n), 0);
  assert.equal(mintShareBp(1000n, null), null);
  assert.equal(mintShareBp(1000n, 0n), null);
});

test("parseAmountThreshold: plain decimals into raw units, bad input rejected", () => {
  assert.equal(parseAmountThreshold("1000", 6), 1_000_000_000n);
  assert.equal(parseAmountThreshold("1.5", 6), 1_500_000n);
  assert.equal(parseAmountThreshold("0.000001", 6), 1n);
  assert.equal(parseAmountThreshold("0.0000001", 6), 0n, "sub-unit fraction truncates");
  assert.equal(parseAmountThreshold("1e6", 6), null);
  assert.equal(parseAmountThreshold("-5", 6), null);
  assert.equal(parseAmountThreshold("abc", 6), null);
  assert.equal(parseAmountThreshold("", 6), null);
});
