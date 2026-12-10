/**
 * Oracle-hygiene classification — pure logic, no network.
 *
 * A stale or broken price feed is one of the top recurring DeFi loss causes:
 * a protocol that reads `latestRoundData()` and trusts it blindly will price
 * collateral off a number that stopped updating hours ago (or went to zero),
 * and on an L2 it will trust prices that were frozen while the sequencer was
 * down. Every one of those failure modes is an *on-chain-readable invariant* —
 * exactly evmsec's lane.
 *
 * This folds a Chainlink-style `latestRoundData()` read (and, on L2s, the
 * sequencer-uptime feed) into a verdict. It never asserts a price is *correct*
 * — it can't see that — only that the feed is fresh, positive, and (on L2)
 * served while the sequencer was reliably up.
 */

export interface RoundData {
  /** the reported answer (price), raw integer at the feed's `decimals`. */
  answer: bigint;
  /** unix seconds when this round was last updated. 0 means the round is incomplete. */
  updatedAt: number;
  /** the round this answer belongs to (older aggregators). */
  roundId?: bigint;
  /** the round in which the answer was actually computed; < roundId means a carried-over stale answer. */
  answeredInRound?: bigint;
}

/**
 * The L2 sequencer-uptime feed (Chainlink): `answer` is 0 when the sequencer is
 * up, 1 when down; `startedAt` is when the current status began. After the
 * sequencer comes back up, prices are not yet trustworthy until a grace period
 * has elapsed.
 */
export interface SequencerStatus {
  /** false when the uptime feed reports the sequencer as down (answer == 1). */
  up: boolean;
  /** unix seconds the current up/down status began (the feed's `startedAt`). */
  since: number;
}

export interface OracleInput {
  round: RoundData;
  /** current time, unix seconds (passed in so the classifier stays pure). */
  now: number;
  /** the feed's heartbeat — the max age (seconds) a fresh answer should ever reach. */
  heartbeatSec: number;
  /** decimals, for display only. */
  decimals?: number;
  /** present only on L2s where a sequencer-uptime feed was supplied. */
  sequencer?: SequencerStatus;
  /** grace period after a sequencer restart before prices are trusted. Default 1h. */
  sequencerGraceSec?: number;
}

export type OracleRisk = "critical" | "elevated" | "info";

export interface OracleVerdict {
  risk: OracleRisk;
  /** true when CI should fail: the feed is unusable (no data, non-positive, or stale past heartbeat). */
  fail: boolean;
  /** age of the latest answer in seconds (now - updatedAt). */
  ageSec: number;
  /** the answer is older than the heartbeat. */
  stale: boolean;
  /** the answer was carried over from an earlier round (answeredInRound < roundId). */
  staleRound: boolean;
  /** the answer is zero or negative — never a valid price. */
  nonPositive: boolean;
  summary: string;
}

export const DEFAULT_SEQUENCER_GRACE = 60 * 60; // 1h, per Chainlink's L2 guidance

/**
 * Single-source / deviation classification — pure logic, no network.
 *
 * Freshness (above) says *when* the price was last written; this says *who*
 * wrote it and whether anyone else agrees. A feed whose aggregator is fed by
 * one oracle is one compromised or stale node away from a wrong price, and a
 * feed that disagrees with a second feed for the same asset is wrong on one
 * side or the other — both are on-chain-readable, and neither is visible in
 * `latestRoundData()` alone.
 *
 * How the count is read (the command's reader, not this classifier): the
 * aggregator behind the feed proxy is resolved via `aggregator()` and then
 * probed for `getTransmitters()` (OCR2 — the current generation on the main
 * feeds, where the count is the transmitter array's length) and, failing
 * that, `oracleCount()` (FluxAggregator, `uint8`). Neither is part of the
 * `AggregatorV3Interface` the proxy exposes, so a count that cannot be read
 * is reported as *unknown*, never as clean.
 */

export type OracleSourceMethod = "ocr2-transmitters" | "flux-oracle-count";

/** Floor below which a feed is effectively single-source. Default 2. */
export const DEFAULT_MIN_ORACLES = 2;
/** Default max disagreement between two feeds for the same asset, percent. */
export const DEFAULT_MAX_DEVIATION_PCT = 2;

export interface OracleCompareInput {
  answer: bigint;
  decimals?: number;
  /** unix seconds the compare feed's answer was last updated. */
  updatedAt: number;
  now: number;
  heartbeatSec: number;
}

export interface OracleSourceInput {
  /** resolved oracle count; null when neither getter answered. */
  oracleCount: number | null;
  method?: OracleSourceMethod;
  /** floor below which the feed is effectively single-source. Default 2. */
  minOracles?: number;
  /** primary feed answer/decimals, for deviation math. */
  primary: { answer: bigint; decimals?: number };
  /**
   * Second feed for the same asset. `undefined` = none requested;
   * `null` = requested but unreadable (its latestRoundData failed).
   */
  compare?: OracleCompareInput | null;
  /** max disagreement before the feeds are declared in conflict. Default 2%. */
  maxDeviationPct?: number;
}

export interface OracleSourceVerdict {
  risk: OracleRisk;
  /** true when CI should fail: single-source, zero oracles, or feeds in conflict. */
  fail: boolean;
  oracleCount: number | null;
  method?: OracleSourceMethod;
  /** the feed is fed by fewer than `minOracles` oracles but at least one (1 = single-source). A count of 0 is not single-source — nothing feeds the price at all — and is flagged by the 0-oracle finding instead. */
  singleSource: boolean;
  belowFloor: boolean;
  /** the count could not be read — decentralization unverified, never clean. */
  countUnknown: boolean;
  /** |primary − compare| / |primary|, percent (2dp, rounded to nearest), or null when uncheckable. */
  deviationPct: number | null;
  /** deviation past `maxDeviationPct`. */
  deviationOver: boolean;
  /** deviation could not be checked (compare unreadable, stale, or non-positive). */
  deviationUnknown: boolean;
  summary: string;
}

/**
 * |primary − compare| / |primary| in percent (2dp, rounded to nearest),
 * after normalizing both answers to the higher of the two decimal scales.
 * Null when either answer is non-positive or a decimals value is missing —
 * deviation is meaningless then, and the caller reports it as unknown rather
 * than as a number. Display only: the over-threshold verdict never uses this
 * value — see `deviationOverThreshold` — because a 2dp reading floors a true
 * 2.0049% deviation to 2.00% and would let it pass a 2% max.
 */
export function deviationPct(
  primary: { answer: bigint; decimals?: number },
  compare: { answer: bigint; decimals?: number },
): number | null {
  if (primary.answer <= 0n || compare.answer <= 0n) return null;
  if (primary.decimals === undefined || compare.decimals === undefined) return null;
  const scale = Math.max(primary.decimals, compare.decimals);
  const a = primary.answer * 10n ** BigInt(scale - primary.decimals);
  const b = compare.answer * 10n ** BigInt(scale - compare.decimals);
  const diff = a > b ? a - b : b - a;
  // Round to nearest 0.01pp (add half the divisor before dividing).
  return Number((diff * 10000n + a / 2n) / a) / 100;
}

/**
 * Exact over-threshold test for the same deviation, in integer arithmetic:
 * |primary − compare| / |primary| > maxDeviationPct / 100, with the threshold
 * scaled to integer micro-percent so the comparison stays exact. A 2dp
 * reading cannot decide this — a true deviation of 2.0049% reads 2.00% at 2dp
 * and would pass a 2% max. Null when the deviation is uncomputable (same
 * conditions as `deviationPct`).
 */
export function deviationOverThreshold(
  primary: { answer: bigint; decimals?: number },
  compare: { answer: bigint; decimals?: number },
  maxDeviationPct: number,
): boolean | null {
  if (primary.answer <= 0n || compare.answer <= 0n) return null;
  if (primary.decimals === undefined || compare.decimals === undefined) return null;
  const scale = Math.max(primary.decimals, compare.decimals);
  const a = primary.answer * 10n ** BigInt(scale - primary.decimals);
  const b = compare.answer * 10n ** BigInt(scale - compare.decimals);
  const diff = a > b ? a - b : b - a;
  // diff / a > maxDeviationPct / 100  ⟺  diff * 100_000_000 > thresholdMicro * a
  const thresholdMicro = Math.round(maxDeviationPct * 1_000_000);
  return diff * 100_000_000n > BigInt(thresholdMicro) * a;
}

/**
 * Fold a resolved oracle count (and an optional second feed) into a verdict.
 * Pure. A count below the floor is critical — one node setting the price is
 * a live centralization failure, the same class as a stale feed. An unreadable
 * count is elevated, never clean: the tool cannot verify the feed is sourced
 * from more than one node. A deviation past the threshold is critical even
 * when the count is healthy — the two feeds cannot both be right.
 */
export function classifyOracleSource(input: OracleSourceInput): OracleSourceVerdict {
  const minOracles = input.minOracles ?? DEFAULT_MIN_ORACLES;
  const maxDeviationPct = input.maxDeviationPct ?? DEFAULT_MAX_DEVIATION_PCT;
  const findings: string[] = [];
  let risk: OracleRisk = "info";
  let fail = false;

  const countUnknown = input.oracleCount === null;
  const belowFloor = input.oracleCount !== null && input.oracleCount >= 0 && input.oracleCount < minOracles;
  // 0 oracles is not single-source — nothing feeds the price at all. It is
  // still below the floor (and critical, via the 0-oracle branch below); only
  // the label changes.
  const singleSource = belowFloor && input.oracleCount !== 0;

  if (countUnknown) {
    risk = "elevated";
    findings.push(
      "oracle count could not be read from the aggregator (neither getTransmitters nor oracleCount answered) — the feed's decentralization is unverified; treat as unknown, never clean.",
    );
  } else if (input.oracleCount === 0) {
    risk = "critical";
    fail = true;
    findings.push(
      "aggregator reports 0 oracles — no node is feeding this price, so any answer it serves cannot be fresh.",
    );
  } else if (belowFloor) {
    risk = "critical";
    fail = true;
    findings.push(
      `only ${input.oracleCount} oracle${input.oracleCount === 1 ? "" : "s"} feed${
        input.oracleCount === 1 ? "s" : ""
      } this aggregator (floor: ${minOracles}) — effectively single-source; one compromised or stale node sets the price.`,
    );
  } else {
    findings.push(
      `${input.oracleCount} oracles feed this aggregator${
        input.method === "ocr2-transmitters"
          ? " (OCR2 transmitters)"
          : input.method === "flux-oracle-count"
            ? " (Flux oracleCount)"
            : ""
      } — above the ${minOracles}-oracle floor.`,
    );
  }

  let deviation: number | null = null;
  let deviationOver = false;
  let deviationUnknown = false;
  if (input.compare === undefined) {
    // No second feed requested — no deviation verdict.
  } else if (input.compare === null) {
    deviationUnknown = true;
    if (risk !== "critical") risk = "elevated";
    findings.push("compare feed could not be read — deviation cannot be checked.");
  } else {
    const age = Math.max(0, input.compare.now - input.compare.updatedAt);
    const staleCompare = input.compare.updatedAt <= 0 || age > input.compare.heartbeatSec;
    if (staleCompare) {
      deviationUnknown = true;
      if (risk !== "critical") risk = "elevated";
      findings.push(
        `compare feed is stale/incomplete (age ${fmtAge(age)} vs ${fmtAge(input.compare.heartbeatSec)} heartbeat) — deviation cannot be checked.`,
      );
    } else {
      deviation = deviationPct(input.primary, input.compare);
      if (deviation === null) {
        deviationUnknown = true;
        if (risk !== "critical") risk = "elevated";
        findings.push(
          "deviation cannot be computed (non-positive answer or unknown decimals) — compare feed unusable for cross-checking.",
        );
      } else if (deviationOverThreshold(input.primary, input.compare, maxDeviationPct)) {
        deviationOver = true;
        risk = "critical";
        fail = true;
        // The 2dp reading is display-only and can equal the max while the true
        // deviation is past it (e.g. 2.0049% reads 2.00%), so the finding
        // states the verdict without restating the rounded number as if it
        // were the deviation.
        findings.push(
          `feeds disagree past the ${maxDeviationPct}% maximum (2dp reading: ${deviation}%) — the two feeds for this asset cannot both be right; one of them is wrong or stale.`,
        );
      } else {
        findings.push(`feeds agree within ${deviation}% (max ${maxDeviationPct}%).`);
      }
    }
  }

  return {
    risk,
    fail,
    oracleCount: input.oracleCount,
    method: input.method,
    singleSource,
    belowFloor,
    countUnknown,
    deviationPct: deviation,
    deviationOver,
    deviationUnknown,
    summary: findings.join(" "),
  };
}

function fmtAge(sec: number): string {
  if (sec < 0) return "0s";
  if (sec < 90) return `${sec}s`;
  const m = sec / 60;
  if (m < 90) return `${m.toFixed(m < 10 ? 1 : 0)}m`;
  const h = sec / 3600;
  if (h < 48) return `${h.toFixed(1)}h`;
  return `${(h / 24).toFixed(1)}d`;
}

/**
 * Fold the latest round (and optional sequencer status) into a hygiene verdict.
 * Pure. Precedence: sequencer-down → no-data → non-positive → stale → stale-round
 * → (sequencer in grace) → healthy.
 */
export function classifyOracle(input: OracleInput): OracleVerdict {
  const { round, now, heartbeatSec } = input;
  const ageSec = Math.max(0, now - round.updatedAt);
  const stale = round.updatedAt > 0 && ageSec > heartbeatSec;
  const nonPositive = round.answer <= 0n;
  const staleRound =
    round.roundId !== undefined && round.answeredInRound !== undefined && round.answeredInRound < round.roundId;

  const base = { ageSec, stale, staleRound, nonPositive };

  // L2 sequencer down takes precedence — a fresh-looking price means nothing if
  // the chain it priced was offline. The grace downgrade below deliberately
  // runs AFTER the feed-health checks: a stale / zero / missing answer must
  // still fail even while the sequencer is inside its grace window (H7).
  if (input.sequencer && !input.sequencer.up) {
    return {
      ...base,
      risk: "critical",
      fail: true,
      summary: "L2 sequencer is DOWN per the uptime feed — prices are frozen and must not be trusted.",
    };
  }

  if (round.updatedAt <= 0) {
    return {
      ...base,
      risk: "critical",
      fail: true,
      summary: "latestRoundData() returned updatedAt == 0 — the round is incomplete / there is no answer to trust.",
    };
  }

  if (nonPositive) {
    return {
      ...base,
      risk: "critical",
      fail: true,
      summary: `feed answer is ${round.answer.toString()} (≤ 0) — never a valid price; a consumer dividing by or pricing off this is exploitable.`,
    };
  }

  if (stale) {
    return {
      ...base,
      risk: "critical",
      fail: true,
      summary: `latest answer is ${fmtAge(ageSec)} old — past the ${fmtAge(
        heartbeatSec,
      )} heartbeat; the feed has stopped updating and consumers are pricing off stale data.`,
    };
  }

  if (staleRound) {
    return {
      ...base,
      risk: "elevated",
      fail: false,
      summary: `answeredInRound (${round.answeredInRound}) < roundId (${round.roundId}) — the answer was carried over from an earlier round; treat as potentially stale.`,
    };
  }

  // Sequencer grace: only an otherwise-healthy feed is downgraded to
  // elevated here. Anything above already returned, so a stale / zero /
  // missing answer can no longer be masked by a recent sequencer restart.
  if (input.sequencer) {
    const grace = input.sequencerGraceSec ?? DEFAULT_SEQUENCER_GRACE;
    const upFor = Math.max(0, now - input.sequencer.since);
    if (upFor < grace) {
      return {
        ...base,
        risk: "elevated",
        fail: false,
        summary: `L2 sequencer came back up ${fmtAge(upFor)} ago — within the ${fmtAge(
          grace,
        )} grace window; prices may not be reliable yet.`,
      };
    }
  }

  return {
    ...base,
    risk: "info",
    fail: false,
    summary: `feed is fresh — last updated ${fmtAge(ageSec)} ago, within the ${fmtAge(
      heartbeatSec,
    )} heartbeat, with a positive answer. (Freshness only; this can't attest the price is correct or sourced from enough nodes.)`,
  };
}
