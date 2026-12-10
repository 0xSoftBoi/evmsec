import { test } from "node:test";
import assert from "node:assert/strict";
import { AbiCoder, JsonRpcProvider, Network, id } from "ethers";
import { classifyOracle, classifyOracleSource, deviationOverThreshold, deviationPct } from "./oracle-core.js";
import { resolveOracleCount } from "./commands/oracle-hygiene.js";

const NOW = 1_700_000_000;
const HEARTBEAT = 3600; // 1h

test("classifyOracle: fresh, positive answer → info, no fail", () => {
  const v = classifyOracle({
    round: { answer: 200000000000n, updatedAt: NOW - 60 },
    now: NOW,
    heartbeatSec: HEARTBEAT,
  });
  assert.equal(v.risk, "info");
  assert.equal(v.fail, false);
  assert.equal(v.stale, false);
});

test("classifyOracle: answer past the heartbeat → stale, critical, fails CI", () => {
  const v = classifyOracle({
    round: { answer: 200000000000n, updatedAt: NOW - 2 * HEARTBEAT },
    now: NOW,
    heartbeatSec: HEARTBEAT,
  });
  assert.equal(v.stale, true);
  assert.equal(v.risk, "critical");
  assert.equal(v.fail, true);
});

test("classifyOracle: zero/negative answer → critical, fails CI", () => {
  const zero = classifyOracle({ round: { answer: 0n, updatedAt: NOW - 10 }, now: NOW, heartbeatSec: HEARTBEAT });
  assert.equal(zero.nonPositive, true);
  assert.equal(zero.fail, true);
  const neg = classifyOracle({ round: { answer: -5n, updatedAt: NOW - 10 }, now: NOW, heartbeatSec: HEARTBEAT });
  assert.equal(neg.risk, "critical");
  assert.equal(neg.fail, true);
});

test("classifyOracle: updatedAt == 0 → incomplete round, critical", () => {
  const v = classifyOracle({ round: { answer: 100n, updatedAt: 0 }, now: NOW, heartbeatSec: HEARTBEAT });
  assert.equal(v.fail, true);
  assert.ok(v.summary.includes("incomplete") || v.summary.includes("updatedAt"));
});

test("classifyOracle: answeredInRound < roundId → stale round, elevated (no CI fail)", () => {
  const v = classifyOracle({
    round: { answer: 100n, updatedAt: NOW - 60, roundId: 100n, answeredInRound: 98n },
    now: NOW,
    heartbeatSec: HEARTBEAT,
  });
  assert.equal(v.staleRound, true);
  assert.equal(v.risk, "elevated");
  assert.equal(v.fail, false);
});

test("classifyOracle: L2 sequencer down → critical, fails CI (overrides a fresh price)", () => {
  const v = classifyOracle({
    round: { answer: 200000000000n, updatedAt: NOW - 10 },
    now: NOW,
    heartbeatSec: HEARTBEAT,
    sequencer: { up: false, since: NOW - 30 },
  });
  assert.equal(v.risk, "critical");
  assert.equal(v.fail, true);
  assert.ok(v.summary.toLowerCase().includes("sequencer"));
});

test("classifyOracle: sequencer just restarted within grace → elevated, no fail", () => {
  const v = classifyOracle({
    round: { answer: 200000000000n, updatedAt: NOW - 10 },
    now: NOW,
    heartbeatSec: HEARTBEAT,
    sequencer: { up: true, since: NOW - 120 },
    sequencerGraceSec: 3600,
  });
  assert.equal(v.risk, "elevated");
  assert.equal(v.fail, false);
});

// H7: the sequencer grace window must not mask a broken feed. A stale, zero,
// or missing answer fails even while the sequencer is inside grace.
test("classifyOracle: grace + stale feed → critical, fails CI (grace must not mask staleness)", () => {
  const v = classifyOracle({
    round: { answer: 200000000000n, updatedAt: NOW - 5 * HEARTBEAT },
    now: NOW,
    heartbeatSec: HEARTBEAT,
    sequencer: { up: true, since: NOW - 120 },
    sequencerGraceSec: 3600,
  });
  assert.equal(v.stale, true);
  assert.equal(v.risk, "critical");
  assert.equal(v.fail, true);
  assert.ok(v.summary.includes("heartbeat"));
});

test("classifyOracle: grace + zero answer → critical, fails CI (grace must not mask non-positive)", () => {
  const v = classifyOracle({
    round: { answer: 0n, updatedAt: NOW - 10 },
    now: NOW,
    heartbeatSec: HEARTBEAT,
    sequencer: { up: true, since: NOW - 120 },
    sequencerGraceSec: 3600,
  });
  assert.equal(v.nonPositive, true);
  assert.equal(v.risk, "critical");
  assert.equal(v.fail, true);
});

test("classifyOracle: grace + updatedAt == 0 → critical, fails CI (grace must not mask no-data)", () => {
  const v = classifyOracle({
    round: { answer: 100n, updatedAt: 0 },
    now: NOW,
    heartbeatSec: HEARTBEAT,
    sequencer: { up: true, since: NOW - 120 },
    sequencerGraceSec: 3600,
  });
  assert.equal(v.risk, "critical");
  assert.equal(v.fail, true);
  assert.ok(v.summary.includes("incomplete") || v.summary.includes("updatedAt"));
});

test("classifyOracle: sequencer up well past grace → falls through to freshness (info)", () => {
  const v = classifyOracle({
    round: { answer: 200000000000n, updatedAt: NOW - 10 },
    now: NOW,
    heartbeatSec: HEARTBEAT,
    sequencer: { up: true, since: NOW - 10 * 3600 },
    sequencerGraceSec: 3600,
  });
  assert.equal(v.risk, "info");
  assert.equal(v.fail, false);
});

test("classifyOracle: sequencer down takes precedence over a stale price", () => {
  const v = classifyOracle({
    round: { answer: 200000000000n, updatedAt: NOW - 5 * HEARTBEAT },
    now: NOW,
    heartbeatSec: HEARTBEAT,
    sequencer: { up: false, since: NOW - 30 },
  });
  assert.equal(v.fail, true);
  assert.ok(v.summary.toLowerCase().includes("sequencer"));
});

// ── single-source / deviation (classifyOracleSource) ──────────────────────

const PRIMARY = { answer: 200000000000n, decimals: 8 }; // $2,000.00 at 8dp

test("classifyOracleSource: 31 oracles → info, no fail", () => {
  const v = classifyOracleSource({ oracleCount: 31, method: "ocr2-transmitters", primary: PRIMARY });
  assert.equal(v.risk, "info");
  assert.equal(v.fail, false);
  assert.equal(v.singleSource, false);
  assert.equal(v.deviationPct, null);
});

test("classifyOracleSource: 1 oracle → critical, fails CI, single-source", () => {
  const v = classifyOracleSource({ oracleCount: 1, method: "flux-oracle-count", primary: PRIMARY });
  assert.equal(v.risk, "critical");
  assert.equal(v.fail, true);
  assert.equal(v.singleSource, true);
  assert.ok(v.summary.includes("1 oracle"));
});

test("classifyOracleSource: 0 oracles → critical, fails CI, but not single-source", () => {
  const v = classifyOracleSource({ oracleCount: 0, primary: PRIMARY });
  assert.equal(v.risk, "critical");
  assert.equal(v.fail, true);
  // Labelling only: 0 oracles means nothing feeds the price at all — it is
  // not a single source, and the verdict was already critical.
  assert.equal(v.singleSource, false);
  assert.equal(v.belowFloor, true);
});

test("classifyOracleSource: unreadable count → elevated unknown, never clean, no fail", () => {
  const v = classifyOracleSource({ oracleCount: null, primary: PRIMARY });
  assert.equal(v.risk, "elevated");
  assert.equal(v.fail, false);
  assert.equal(v.countUnknown, true);
  assert.ok(v.summary.includes("could not be read"));
});

test("classifyOracleSource: --min-oracles floor is enforced", () => {
  const below = classifyOracleSource({ oracleCount: 2, minOracles: 3, primary: PRIMARY });
  assert.equal(below.fail, true);
  assert.equal(below.belowFloor, true);
  const atFloor = classifyOracleSource({ oracleCount: 5, minOracles: 5, primary: PRIMARY });
  assert.equal(atFloor.fail, false);
  assert.equal(atFloor.risk, "info");
});

test("deviationPct: normalizes across decimals", () => {
  assert.equal(
    deviationPct({ answer: 200000000000n, decimals: 8 }, { answer: 2000000000000000000000n, decimals: 18 }),
    0,
  );
  assert.equal(deviationPct({ answer: 200000000000n, decimals: 8 }, { answer: 201000000000n, decimals: 8 }), 0.5);
  assert.equal(deviationPct({ answer: 200000000000n, decimals: 8 }, { answer: 0n, decimals: 8 }), null);
  assert.equal(deviationPct({ answer: 200000000000n, decimals: 8 }, { answer: 201000000000n }), null);
});

test("deviationPct: rounds to nearest 0.01pp (does not floor)", () => {
  // True deviation 0.505% → 0.51, not 0.50.
  assert.equal(deviationPct({ answer: 200000000000n, decimals: 8 }, { answer: 201010000000n, decimals: 8 }), 0.51);
  // True deviation 2.0049% → 2.00 at 2dp (the display value, not the verdict).
  assert.equal(deviationPct({ answer: 200000000000n, decimals: 8 }, { answer: 204009800000n, decimals: 8 }), 2);
});

test("deviationOverThreshold: exact integer comparison, no 2dp truncation", () => {
  const primary = { answer: 200000000000n, decimals: 8 };
  assert.equal(
    deviationOverThreshold(primary, { answer: 204009800000n, decimals: 8 }, 2),
    true, // 2.0049% > 2%
  );
  assert.equal(
    deviationOverThreshold(primary, { answer: 204000000000n, decimals: 8 }, 2),
    false, // exactly 2% is not over
  );
  assert.equal(
    deviationOverThreshold(primary, { answer: 201000000000n, decimals: 8 }, 2),
    false, // 0.5% < 2%
  );
  assert.equal(deviationOverThreshold(primary, { answer: 0n, decimals: 8 }, 2), null);
  assert.equal(deviationOverThreshold(primary, { answer: 201000000000n }, 2), null);
});

test("classifyOracleSource: deviation under threshold → info", () => {
  const v = classifyOracleSource({
    oracleCount: 21,
    primary: PRIMARY,
    compare: { answer: 201000000000n, decimals: 8, updatedAt: NOW - 60, now: NOW, heartbeatSec: HEARTBEAT },
  });
  assert.equal(v.deviationPct, 0.5);
  assert.equal(v.deviationOver, false);
  assert.equal(v.fail, false);
});

test("classifyOracleSource: deviation over threshold → critical, fails CI", () => {
  const v = classifyOracleSource({
    oracleCount: 21,
    primary: PRIMARY,
    compare: { answer: 210000000000n, decimals: 8, updatedAt: NOW - 60, now: NOW, heartbeatSec: HEARTBEAT },
    maxDeviationPct: 2,
  });
  assert.equal(v.deviationPct, 5);
  assert.equal(v.deviationOver, true);
  assert.equal(v.risk, "critical");
  assert.equal(v.fail, true);
});

test("classifyOracleSource: deviation exactly at threshold is not over", () => {
  const v = classifyOracleSource({
    oracleCount: 21,
    primary: PRIMARY,
    compare: { answer: 204000000000n, decimals: 8, updatedAt: NOW - 60, now: NOW, heartbeatSec: HEARTBEAT },
    maxDeviationPct: 2,
  });
  assert.equal(v.deviationPct, 2);
  assert.equal(v.deviationOver, false);
  assert.equal(v.fail, false);
});

test("classifyOracleSource: deviation just over threshold (2.0049% vs 2% max) → over, fails CI", () => {
  // The old bigint division floored the true 2.0049% deviation to a 2.00%
  // reading and compared the reading, so this passed. The verdict is now an
  // exact integer comparison: 2.0049% is past a 2% max even though the 2dp
  // display still reads 2.
  const v = classifyOracleSource({
    oracleCount: 21,
    primary: PRIMARY,
    compare: { answer: 204009800000n, decimals: 8, updatedAt: NOW - 60, now: NOW, heartbeatSec: HEARTBEAT },
    maxDeviationPct: 2,
  });
  assert.equal(v.deviationPct, 2);
  assert.equal(v.deviationOver, true);
  assert.equal(v.risk, "critical");
  assert.equal(v.fail, true);
});

test("classifyOracleSource: stale compare feed → deviation unknown, elevated", () => {
  const v = classifyOracleSource({
    oracleCount: 21,
    primary: PRIMARY,
    compare: { answer: 201000000000n, decimals: 8, updatedAt: NOW - 5 * HEARTBEAT, now: NOW, heartbeatSec: HEARTBEAT },
  });
  assert.equal(v.deviationPct, null);
  assert.equal(v.deviationUnknown, true);
  assert.equal(v.risk, "elevated");
  assert.equal(v.fail, false);
});

test("classifyOracleSource: unreadable compare feed → deviation unknown, elevated", () => {
  const v = classifyOracleSource({ oracleCount: 21, primary: PRIMARY, compare: null });
  assert.equal(v.deviationUnknown, true);
  assert.equal(v.risk, "elevated");
  assert.equal(v.fail, false);
});

test("classifyOracleSource: no compare requested → no deviation verdict", () => {
  const v = classifyOracleSource({ oracleCount: 21, primary: PRIMARY });
  assert.equal(v.deviationPct, null);
  assert.equal(v.deviationUnknown, false);
  assert.equal(v.risk, "info");
});

// ── oracle-count reader (FakeProvider, no network) ────────────────────────

const coder = AbiCoder.defaultAbiCoder();
const sel = (sig: string): string => id(sig).slice(0, 10);
const FEED = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const IMPL = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const TX_A = "0x1111111111111111111111111111111111111111";
const TX_B = "0x2222222222222222222222222222222222222222";
const TX_C = "0x3333333333333333333333333333333333333333";

interface FakeSourceOpts {
  aggregator?: string | null;
  transmitters?: string[] | null;
  oracleCount?: number | null;
}

class FakeSourceProvider extends JsonRpcProvider {
  constructor(private opts: FakeSourceOpts) {
    super("http://fake.invalid", 1, { staticNetwork: Network.from(1), batchMaxCount: 1 });
  }
  override async call(tx: any): Promise<string> {
    const data = String(tx.data ?? "");
    if (data.startsWith(sel("aggregator()"))) {
      if (this.opts.aggregator === null || this.opts.aggregator === undefined) throw new Error("execution reverted");
      return coder.encode(["address"], [this.opts.aggregator]);
    }
    if (data.startsWith(sel("getTransmitters()"))) {
      if (this.opts.transmitters === null || this.opts.transmitters === undefined)
        throw new Error("execution reverted");
      return coder.encode(["address[]"], [this.opts.transmitters]);
    }
    if (data.startsWith(sel("oracleCount()"))) {
      if (this.opts.oracleCount === null || this.opts.oracleCount === undefined) throw new Error("execution reverted");
      return coder.encode(["uint8"], [this.opts.oracleCount]);
    }
    throw new Error(`unexpected call ${data.slice(0, 10)}`);
  }
}

test("resolveOracleCount: OCR2 proxy — aggregator() then getTransmitters()", async () => {
  const p = new FakeSourceProvider({ aggregator: IMPL, transmitters: [TX_A, TX_B, TX_C] });
  const r = await resolveOracleCount(p as never, FEED);
  assert.equal(r.count, 3);
  assert.equal(r.method, "ocr2-transmitters");
  assert.equal(r.implementation?.toLowerCase(), IMPL.toLowerCase());
});

test("resolveOracleCount: Flux aggregator — oracleCount() fallback", async () => {
  const p = new FakeSourceProvider({ aggregator: null, transmitters: null, oracleCount: 7 });
  const r = await resolveOracleCount(p as never, FEED);
  assert.equal(r.count, 7);
  assert.equal(r.method, "flux-oracle-count");
  assert.equal(r.implementation, undefined);
});

test("resolveOracleCount: nothing answers → null count (unknown, not an exception)", async () => {
  const p = new FakeSourceProvider({ aggregator: null, transmitters: null, oracleCount: null });
  const r = await resolveOracleCount(p as never, FEED);
  assert.equal(r.count, null);
  assert.equal(r.method, undefined);
});

test("resolveOracleCount: --aggregator override wins over the proxy", async () => {
  const p = new FakeSourceProvider({ aggregator: IMPL, transmitters: [TX_A, TX_B] });
  const r = await resolveOracleCount(p as never, FEED, "0xcccccccccccccccccccccccccccccccccccccccc");
  assert.equal(r.count, 2);
  assert.equal(r.implementation?.toLowerCase(), "0xcccccccccccccccccccccccccccccccccccccccc");
});
