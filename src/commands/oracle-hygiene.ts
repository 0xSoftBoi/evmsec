import { Contract, JsonRpcProvider } from "ethers";
import { ChainConfig, chain } from "../config.js";
import { addrLink, getProvider, requireAddress, withRetry } from "../lib.js";
import {
  DEFAULT_MAX_DEVIATION_PCT,
  DEFAULT_MIN_ORACLES,
  OracleCompareInput,
  OracleSourceMethod,
  OracleSourceVerdict,
  OracleVerdict,
  RoundData,
  SequencerStatus,
  classifyOracle,
  classifyOracleSource,
} from "../oracle-core.js";

/**
 * `evmsec oracle-hygiene <feed> [--chain] [--heartbeat <sec>] [--sequencer <addr>] [--grace <sec>] [--compare <feed>] [--max-deviation-pct <n>] [--min-oracles <n>] [--aggregator <addr>] [--skip-source] [--json]`
 *
 * Is a Chainlink-style price feed actually safe to read right now? Pulls
 * `latestRoundData()` and flags the failure modes a consumer can't see when it
 * blindly trusts the returned price: a **stale** answer (older than the feed's
 * heartbeat), a **zero/negative** answer, a **carried-over** round, and — on an
 * L2 — a price served while the **sequencer was down** (or only just restarted).
 *
 * It also checks *who* wrote the price (single-source, on by default): the
 * aggregator behind the feed proxy is resolved via `aggregator()` and probed
 * for `getTransmitters()` (OCR2 — the current generation on the main feeds)
 * and, failing that, `oracleCount()` (FluxAggregator). Fewer than
 * `--min-oracles` (default 2) oracles is critical — one node setting the price
 * — and a count that cannot be read is unknown, never clean. With `--compare`,
 * a second feed for the same asset is read and a disagreement past
 * `--max-deviation-pct` (default 2%) is critical: the two feeds cannot both
 * be right.
 *
 * Exit code is non-zero when the feed is unusable, single-source, or in
 * conflict with the compare feed, so it drops into CI.
 */
const AGGREGATOR_ABI = [
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function decimals() view returns (uint8)",
  "function description() view returns (string)",
];

const SOURCE_ABI = [
  "function aggregator() view returns (address)",
  "function getTransmitters() view returns (address[])",
  "function oracleCount() view returns (uint8)",
];

export interface OracleCountResult {
  /** resolved oracle count; null when neither getter answered. */
  count: number | null;
  method?: OracleSourceMethod;
  /** the aggregator implementation that was probed (undefined if the feed itself was). */
  implementation?: string;
}

/**
 * Resolve how many oracles feed an aggregator. The count getters are not
 * part of the `AggregatorV3Interface` the proxy exposes — and calling them
 * *through* the proxy reverts on the live main feeds — so the implementation
 * is resolved first via `aggregator()` (or `--aggregator`), then probed
 * directly: `getTransmitters()` (OCR2, count = array length), then
 * `oracleCount()` (Flux). A feed that is itself the aggregator (no proxy)
 * is probed directly when `aggregator()` does not answer. Reverts are not
 * retried (`withRetry` throws non-transient errors immediately) and are
 * caught here: an unreadable count is unknown, never an exception.
 */
export async function resolveOracleCount(
  provider: JsonRpcProvider,
  feed: string,
  aggregatorOverride?: string,
): Promise<OracleCountResult> {
  let implementation: string | undefined = aggregatorOverride;
  if (!implementation) {
    const proxy = new Contract(feed, ["function aggregator() view returns (address)"], provider);
    implementation = await withRetry(() => proxy.aggregator(), { label: "aggregator" }).catch(() => undefined);
  }
  const target = implementation ?? feed;
  const agg = new Contract(target, SOURCE_ABI, provider);
  const transmitters = await withRetry(() => agg.getTransmitters(), { label: "getTransmitters" }).catch(
    () => undefined,
  );
  if (transmitters !== undefined) return { count: transmitters.length, method: "ocr2-transmitters", implementation };
  const n = await withRetry(() => agg.oracleCount(), { label: "oracleCount" }).catch(() => undefined);
  if (n !== undefined) return { count: Number(n), method: "flux-oracle-count", implementation };
  return { count: null, implementation };
}

const RISK_ORDER: Record<string, number> = { info: 0, elevated: 1, critical: 2 };

const USAGE =
  "usage: evmsec oracle-hygiene <feed> [--chain ethereum] [--heartbeat <sec>] [--sequencer <addr>] [--grace <sec>] [--compare <feed>] [--max-deviation-pct <n>] [--min-oracles <n>] [--aggregator <addr>] [--skip-source] [--json]";

export async function oracleHygiene(args: string[]): Promise<void> {
  const {
    address,
    chainKey,
    heartbeatSec,
    sequencerAddr,
    graceSec,
    compareAddr,
    maxDeviationPct,
    minOracles,
    aggregatorAddr,
    skipSource,
    json,
  } = parse(args);
  if (!address) throw new Error(USAGE);

  const c = chain(chainKey);
  const provider = getProvider(c);
  const feedAddr = requireAddress(address);
  const feed = new Contract(feedAddr, AGGREGATOR_ABI, provider);

  const [latest, decimals, description, block] = await Promise.all([
    withRetry(() => feed.latestRoundData(), { label: "latestRoundData" }),
    withRetry(() => feed.decimals(), { label: "decimals" }).catch(() => undefined),
    withRetry(() => feed.description(), { label: "description" }).catch(() => undefined),
    withRetry(() => provider.getBlock("latest"), { label: "latest block" }),
  ]);

  const round: RoundData = {
    answer: BigInt(latest.answer),
    updatedAt: Number(latest.updatedAt),
    roundId: BigInt(latest.roundId),
    answeredInRound: BigInt(latest.answeredInRound),
  };
  const now = Number(block?.timestamp ?? 0);

  let sequencer: SequencerStatus | undefined;
  if (sequencerAddr) {
    const seqFeed = new Contract(requireAddress(sequencerAddr), AGGREGATOR_ABI, provider);
    const seq = await withRetry(() => seqFeed.latestRoundData(), { label: "sequencer latestRoundData" });
    // Chainlink uptime feed: answer 0 = up, 1 = down; startedAt = when the status began.
    sequencer = { up: BigInt(seq.answer) === 0n, since: Number(seq.startedAt) };
  }

  const verdict = classifyOracle({
    round,
    now,
    heartbeatSec,
    decimals: decimals === undefined ? undefined : Number(decimals),
    sequencer,
    sequencerGraceSec: graceSec,
  });

  // Single-source + deviation: on by default, `--skip-source` opts out.
  let source: OracleSourceVerdict | undefined;
  let countResult: OracleCountResult | undefined;
  let compareAddrOut: string | undefined;
  if (!skipSource) {
    countResult = await resolveOracleCount(provider, feedAddr, aggregatorAddr);
    let compare: OracleCompareInput | null | undefined;
    if (compareAddr) {
      compareAddrOut = requireAddress(compareAddr);
      const cmp = new Contract(compareAddrOut, AGGREGATOR_ABI, provider);
      const [cLatest, cDec] = await Promise.all([
        withRetry(() => cmp.latestRoundData(), { label: "compare latestRoundData" }).catch(() => undefined),
        withRetry(() => cmp.decimals(), { label: "compare decimals" }).catch(() => undefined),
      ]);
      compare =
        cLatest === undefined
          ? null
          : {
              answer: BigInt(cLatest.answer),
              decimals: cDec === undefined ? undefined : Number(cDec),
              updatedAt: Number(cLatest.updatedAt),
              now,
              heartbeatSec,
            };
    }
    source = classifyOracleSource({
      oracleCount: countResult.count,
      method: countResult.method,
      minOracles,
      primary: { answer: round.answer, decimals: decimals === undefined ? undefined : Number(decimals) },
      compare,
      maxDeviationPct,
    });
  }

  const risk = source && RISK_ORDER[source.risk] > RISK_ORDER[verdict.risk] ? source.risk : verdict.risk;
  const fail = verdict.fail || (source?.fail ?? false);

  if (json) {
    console.log(
      JSON.stringify(
        {
          address: feedAddr,
          chain: c.key,
          description: description ?? null,
          decimals: decimals === undefined ? null : Number(decimals),
          answer: round.answer.toString(),
          updatedAt: round.updatedAt,
          ageSec: verdict.ageSec,
          heartbeatSec,
          sequencer: sequencer ?? null,
          stale: verdict.stale,
          staleRound: verdict.staleRound,
          nonPositive: verdict.nonPositive,
          risk,
          summary: verdict.summary,
          oracleCount: countResult?.count ?? null,
          oracleSourceMethod: countResult?.method ?? null,
          oracleImplementation: countResult?.implementation ?? null,
          singleSource: source?.singleSource ?? null,
          sourceRisk: source?.risk ?? null,
          sourceSummary: source?.summary ?? null,
          compareFeed: compareAddrOut ?? null,
          deviationPct: source?.deviationPct ?? null,
          deviationOver: source?.deviationOver ?? null,
          maxDeviationPct,
          minOracles,
        },
        null,
        2,
      ),
    );
  } else {
    print(
      c,
      feedAddr,
      description,
      decimals === undefined ? undefined : Number(decimals),
      round,
      sequencer,
      verdict,
      risk,
      source,
      countResult,
      compareAddrOut,
    );
  }

  if (fail) process.exitCode = 1;
}

const RISK_MARK: Record<string, string> = { critical: "✗ CRITICAL", elevated: "⚠ ELEVATED", info: "· INFO" };

function fmtAnswer(answer: bigint, decimals?: number): string {
  if (decimals === undefined) return answer.toString();
  const neg = answer < 0n;
  const abs = neg ? -answer : answer;
  const s = abs.toString().padStart(decimals + 1, "0");
  const whole = s.slice(0, s.length - decimals) || "0";
  const frac = decimals > 0 ? "." + s.slice(s.length - decimals).replace(/0+$/, "") : "";
  return `${neg ? "-" : ""}${whole}${frac === "." ? "" : frac}`;
}

function print(
  c: ChainConfig,
  feed: string,
  description: string | undefined,
  decimals: number | undefined,
  round: RoundData,
  sequencer: SequencerStatus | undefined,
  v: OracleVerdict,
  risk: string,
  source: OracleSourceVerdict | undefined,
  countResult: OracleCountResult | undefined,
  compareAddr: string | undefined,
): void {
  console.log(`\nOracle-hygiene — ${description ? `${description} ` : ""}${feed} on ${c.name}`);
  console.log("─".repeat(68));
  console.log(`  feed            ${feed}\n                  ${addrLink(c, feed)}`);
  console.log(`  answer          ${fmtAnswer(round.answer, decimals)}${decimals !== undefined ? "" : " (raw)"}`);
  console.log(`  age             ${v.ageSec}s since last update`);
  if (sequencer) console.log(`  L2 sequencer    ${sequencer.up ? "up" : "DOWN"}`);
  if (source) {
    console.log(
      `  oracle count    ${
        countResult?.count === null || countResult?.count === undefined
          ? "unknown (could not be read)"
          : `${countResult.count}${countResult.method === "ocr2-transmitters" ? " (OCR2 transmitters)" : countResult.method === "flux-oracle-count" ? " (Flux oracleCount)" : ""}`
      }`,
    );
    if (compareAddr)
      console.log(
        `  deviation       ${
          source.deviationPct === null
            ? "unknown (compare feed unreadable/stale)"
            : `${source.deviationPct}% vs ${compareAddr}`
        }`,
      );
  }
  console.log(`  risk            ${RISK_MARK[risk] ?? risk}`);
  console.log(`\n  ${v.summary}`);
  if (source) console.log(`\n  ${source.summary}`);
  console.log(`\n  Freshness/liveness only — this can't attest the price is correct.\n`);
}

/** Parse oracle-hygiene args. Exported for tests. Throws on unknown flags. */
export function parse(args: string[]): {
  address?: string;
  chainKey: string;
  heartbeatSec: number;
  sequencerAddr?: string;
  graceSec?: number;
  compareAddr?: string;
  maxDeviationPct: number;
  minOracles: number;
  aggregatorAddr?: string;
  skipSource: boolean;
  json: boolean;
} {
  let address: string | undefined;
  let chainKey = "ethereum";
  let heartbeatSec = 3600;
  let sequencerAddr: string | undefined;
  let graceSec: number | undefined;
  let compareAddr: string | undefined;
  let maxDeviationPct = DEFAULT_MAX_DEVIATION_PCT;
  let minOracles = DEFAULT_MIN_ORACLES;
  let aggregatorAddr: string | undefined;
  let skipSource = false;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--chain" || args[i] === "-c") {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("-")) throw new Error("--chain requires a value (e.g. --chain base)");
      chainKey = args[++i];
    } else if (args[i] === "--heartbeat") {
      const sec = Number(args[++i]);
      if (!Number.isFinite(sec) || sec <= 0) throw new Error("--heartbeat requires a positive number of seconds");
      heartbeatSec = Math.round(sec);
    } else if (args[i] === "--sequencer") {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("-")) throw new Error("--sequencer requires an address");
      sequencerAddr = args[++i];
    } else if (args[i] === "--grace") {
      const sec = Number(args[++i]);
      if (!Number.isFinite(sec) || sec < 0) throw new Error("--grace requires a non-negative number of seconds");
      graceSec = Math.round(sec);
    } else if (args[i] === "--compare") {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("-")) throw new Error("--compare requires an address");
      compareAddr = args[++i];
    } else if (args[i] === "--max-deviation-pct") {
      const pct = Number(args[++i]);
      if (!Number.isFinite(pct) || pct < 0) throw new Error("--max-deviation-pct requires a non-negative number");
      maxDeviationPct = pct;
    } else if (args[i] === "--min-oracles") {
      const n = Number(args[++i]);
      if (!Number.isFinite(n) || n < 1 || !Number.isInteger(n))
        throw new Error("--min-oracles requires a positive integer");
      minOracles = n;
    } else if (args[i] === "--aggregator") {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("-")) throw new Error("--aggregator requires an address");
      aggregatorAddr = args[++i];
    } else if (args[i] === "--skip-source") {
      skipSource = true;
    } else if (args[i] === "--json") json = true;
    else if (args[i].startsWith("-")) {
      // A mistyped flag used to be silently ignored (or, with no address yet,
      // swallowed as the feed address). Fail loudly instead.
      throw new Error(`unknown flag "${args[i]}"\n${USAGE}`);
    } else if (!address) {
      address = args[i];
    } else {
      throw new Error(`unexpected argument "${args[i]}"\n${USAGE}`);
    }
  }
  return {
    address,
    chainKey,
    heartbeatSec,
    sequencerAddr,
    graceSec,
    compareAddr,
    maxDeviationPct,
    minOracles,
    aggregatorAddr,
    skipSource,
    json,
  };
}
