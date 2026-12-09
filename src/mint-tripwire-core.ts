/**
 * Mint tripwire — pure logic, no network.
 *
 * `solvency` watches the *effect* (backing ratio) by polling `totalSupply`
 * and escrow balances. The tripwire watches the *event*: a `Transfer` from
 * the zero address is a mint, and it fires before the backing math matters —
 * KelpDAO's 116,500 unbacked rsETH and ASI's 260M AGIX were both mints the
 * ratio poller would see late (or never, if the wrapped token isn't in the
 * registry). The log scan that produces the candidates lives in the command;
 * this is the testable classification step.
 *
 * Honest limits, stated here because they shape the verdicts:
 *
 *   - A mint's *minter* is the address that called `mint()` — the immediate
 *     caller, not the log's recipient and not necessarily the tx sender.
 *     Logs alone cannot see the internal call chain, so the command
 *     classifies from the two endpoints a log scan *can* see: the tx sender
 *     (`txFrom`, the initiator) and the tx target (`txTo`, the first contract
 *     in the call chain). A mint is `authorized` when either endpoint is in
 *     the authorized-minter set (direct mint by an EOA minter, or a tx sent
 *     to the bridge contract that mints internally). When neither endpoint
 *     matches and the authorized set holds a contract, the mint *may* have
 *     passed through that contract deeper in the call chain — that reads
 *     `unknown-minter` (warning, trips the wire: an unconfirmed mint never
 *     passes), never clean and never critical on speculation alone. It reads
 *     `unauthorized` (critical) only when every authorized minter is an EOA:
 *     then a direct mint's sender must be one of them, and the sender is
 *     known and isn't.
 *   - A mint by a *stolen* authorized key is indistinguishable from a
 *     legitimate mint by that key — no log classifier can see the theft.
 *     The size checks (`--max-mint`, `--max-mint-pct`) are the tripwire's
 *     answer to that case: a stolen key prints far more than normal flow.
 *   - Thresholds are operator-supplied. There is no universal "normal mint
 *     size": a bridge minting 1M wrapped USDC in one tx can be routine.
 *     Without `--max-mint` / `--max-mint-pct`, size alone never trips.
 */

export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/** One mint event, as the log scan + tx resolution produce it. */
export interface MintEvent {
  /** mint tx hash. */
  tx: string;
  /** block the mint landed in. */
  block: number;
  /** log index within the block (dedup key together with `tx`). */
  logIndex: number;
  /** recipient of the minted tokens (the log's `to` — not the minter). */
  to: string;
  /** amount minted, raw token units. */
  value: bigint;
  /** tx sender (initiator), or null when the tx couldn't be read. */
  txFrom: string | null;
  /** tx target contract, or null for a contract-creation tx / unreadable tx. */
  txTo: string | null;
  /**
   * `totalSupply` at the mint's block, or null when unread (cap check needs
   * it; null means "cap not verifiable for this mint", never "under cap").
   */
  supplyAfter: bigint | null;
}

export type MintVerdictKind =
  "authorized" | "authorized-large" | "any-mint" | "unauthorized" | "past-cap" | "unknown-minter";

export type MintSeverity = "critical" | "warning" | "ok";

export interface MintClassification {
  mint: MintEvent;
  kind: MintVerdictKind;
  severity: MintSeverity;
  /** trips the wire (alerts in watch mode, exits non-zero in scan mode). */
  alert: boolean;
  reason: string;
}

/** What the command resolved about who may mint, before classifying. */
export interface MintAuthContext {
  /** authorized minter addresses (owner / MINTER_ROLE holders / masterMinter / --minter). */
  authorized: string[];
  /** false when the minter set could not be enumerated — no mint can be confirmed. */
  minterSetKnown: boolean;
  /** true when any authorized minter is a contract (call chain may pass through it). */
  hasContractMinter: boolean;
  /** supply cap (`cap()` / `maxSupply()`), or null when the token has none / it couldn't be read. */
  cap: bigint | null;
}

export interface TripwireOptions {
  /** alert on every mint, even authorized ones (tokens that should never mint on this chain). */
  anyMint?: boolean;
  /** alert on an authorized mint of at least this many raw units. */
  maxMint?: bigint | null;
  /** alert on an authorized mint of at least this percent of supply-after-mint (0–100). */
  maxMintPct?: number | null;
}

function lower(a: string): string {
  return a.toLowerCase();
}

/** Dedup key for a mint event: one log, one alert. */
export function mintKey(m: Pick<MintEvent, "tx" | "logIndex">): string {
  return `${m.tx.toLowerCase()}:${m.logIndex}`;
}

/** The mints in `events` not already in `seen` (by `mintKey`). Pure. */
export function newMints(seen: ReadonlySet<string>, events: readonly MintEvent[]): MintEvent[] {
  return events.filter((m) => !seen.has(mintKey(m)));
}

/**
 * Parse an operator-supplied amount threshold ("1000", "1000.5", "1e6" is
 * rejected — plain decimals only) into raw token units. Returns null on bad
 * input; the command rejects it as a flag error.
 */
export function parseAmountThreshold(input: string, decimals: number): bigint | null {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(input.trim());
  if (!m) return null;
  const frac = (m[2] ?? "").slice(0, decimals);
  const padded = frac.padEnd(decimals, "0");
  try {
    return BigInt(m[1]) * 10n ** BigInt(decimals) + (padded === "" ? 0n : BigInt(padded));
  } catch {
    return null;
  }
}

/** Basis points of `value` against `supply` (integer math), or null when unknowable. */
export function mintShareBp(value: bigint, supplyAfter: bigint | null): number | null {
  if (supplyAfter === null || supplyAfter <= 0n || value < 0n) return null;
  return Number((value * 10000n) / supplyAfter);
}

/** Is `addr` in the authorized set (case-insensitive)? */
function isAuthorized(addr: string | null, authorized: ReadonlySet<string>): boolean {
  return addr !== null && authorized.has(lower(addr));
}

/** Classify one mint against the resolved authority, cap, and thresholds. Pure. */
export function classifyMint(mint: MintEvent, ctx: MintAuthContext, opts: TripwireOptions = {}): MintClassification {
  const authorized = new Set(ctx.authorized.map(lower));
  const fail = (kind: MintVerdictKind, severity: MintSeverity, reason: string): MintClassification => ({
    mint,
    kind,
    severity,
    alert: true,
    reason,
  });

  // 1) Past the supply cap — the strongest signal: a cap that doesn't bind
  // means the cap is not enforced, whatever key minted.
  if (ctx.cap !== null && mint.supplyAfter !== null && mint.supplyAfter > ctx.cap) {
    return fail(
      "past-cap",
      "critical",
      `supply after mint (${mint.supplyAfter}) exceeds the cap (${ctx.cap}) — the cap is not enforced`,
    );
  }

  // 2) Is the minter authorized? Endpoints the log scan can see: tx sender
  // (initiator) and tx target (first contract in the call chain). An
  // unenumerable minter set dominates any endpoint match — the list is
  // unreliable, so no mint can be confirmed against it.
  if (!ctx.minterSetKnown) {
    return fail(
      "unknown-minter",
      "warning",
      "authorized minter set could not be enumerated — this mint cannot be confirmed (never clean)",
    );
  }
  const endpointAuthorized = isAuthorized(mint.txFrom, authorized) || isAuthorized(mint.txTo, authorized);
  if (!endpointAuthorized) {
    if (mint.txFrom === null && mint.txTo === null) {
      return fail(
        "unknown-minter",
        "warning",
        "mint transaction could not be read — the initiating minter is unknown (never clean)",
      );
    }
    if (ctx.hasContractMinter) {
      return fail(
        "unknown-minter",
        "warning",
        "neither the tx sender nor the tx target is an authorized minter, but an authorized minter is a " +
          "contract — the mint may have passed through it deeper in the call chain; confirm via trace",
      );
    }
    return fail(
      "unauthorized",
      "critical",
      `mint initiated by ${mint.txFrom ?? "unknown"} (tx target ${mint.txTo ?? "none"}) — neither is an ` +
        `authorized minter and every authorized minter is an EOA`,
    );
  }

  // 3) Authorized minter — only size / any-mint policy can still trip it.
  if (opts.anyMint) {
    return fail(
      "any-mint",
      "critical",
      "any mint trips the wire for this token (--any-mint: supply should only burn here)",
    );
  }
  if (opts.maxMint !== null && opts.maxMint !== undefined && mint.value >= opts.maxMint) {
    return fail(
      "authorized-large",
      "critical",
      `authorized mint of ${mint.value} raw units meets the --max-mint threshold (${opts.maxMint})`,
    );
  }
  if (opts.maxMintPct !== null && opts.maxMintPct !== undefined) {
    const bp = mintShareBp(mint.value, mint.supplyAfter);
    if (bp !== null && bp >= Math.round(opts.maxMintPct * 100)) {
      return fail(
        "authorized-large",
        "critical",
        `authorized mint is ${(bp / 100).toFixed(2)}% of supply after mint — meets the --max-mint-pct threshold (${opts.maxMintPct}%)`,
      );
    }
  }
  return {
    mint,
    kind: "authorized",
    severity: "ok",
    alert: false,
    reason: "mint by an authorized minter, within thresholds",
  };
}

export interface TripwireResult {
  classifications: MintClassification[];
  /** mints that trip the wire (critical or unconfirmed). */
  alerts: MintClassification[];
  counts: Record<MintVerdictKind, number>;
  /** true when the run trips (scan exits non-zero / watch alerts). */
  trip: boolean;
  summary: string;
}

/** Classify a batch of mints and fold them into a run verdict. Pure. */
export function classifyMints(
  mints: readonly MintEvent[],
  ctx: MintAuthContext,
  opts: TripwireOptions = {},
): TripwireResult {
  const classifications = mints.map((m) => classifyMint(m, ctx, opts));
  const counts: Record<MintVerdictKind, number> = {
    authorized: 0,
    "authorized-large": 0,
    "any-mint": 0,
    unauthorized: 0,
    "past-cap": 0,
    "unknown-minter": 0,
  };
  for (const c of classifications) counts[c.kind]++;
  const alerts = classifications.filter((c) => c.alert);
  const trip = alerts.length > 0;
  const parts: string[] = [`${mints.length} mint(s) scanned`];
  if (counts["unauthorized"] > 0) parts.push(`${counts["unauthorized"]} unauthorized`);
  if (counts["past-cap"] > 0) parts.push(`${counts["past-cap"]} past cap`);
  if (counts["unknown-minter"] > 0) parts.push(`${counts["unknown-minter"]} unconfirmed minter`);
  if (counts["authorized-large"] > 0) parts.push(`${counts["authorized-large"]} large authorized`);
  if (counts["any-mint"] > 0) parts.push(`${counts["any-mint"]} any-mint`);
  if (counts["authorized"] > 0) parts.push(`${counts["authorized"]} authorized`);
  return {
    classifications,
    alerts,
    counts,
    trip,
    summary: trip
      ? `TRIPWIRE: ${parts.join(", ")} — unauthorized / past-cap / unconfirmed mint detected`
      : `${parts.join(", ")} — no mint trips the wire`,
  };
}

// ── log parsing ─────────────────────────────────────────────────────────────

/**
 * A raw Transfer log as ethers `queryFilter` returns it (only the fields we
 * read). `from` must be the zero address for a mint; anything else is a
 * plain transfer and is dropped, not an error.
 */
export interface RawTransferLog {
  transactionHash: string;
  blockNumber: number;
  logIndex: number;
  args?: { from?: string; to?: string; value?: bigint | number | string };
}

export interface ParsedMints {
  /** Transfer-from-zero logs, in scan order. */
  mints: Array<{ tx: string; block: number; logIndex: number; to: string; value: bigint }>;
  /** logs dropped as malformed (bad address / missing or unparsable value). */
  skipped: number;
}

/**
 * Keep the mints out of a batch of Transfer logs. Malformed logs are counted
 * in `skipped`, never thrown — one bad log must not abort a scan.
 */
export function parseMintLogs(logs: readonly RawTransferLog[]): ParsedMints {
  const mints: ParsedMints["mints"] = [];
  let skipped = 0;
  for (const l of logs) {
    const from = l.args?.from;
    const to = l.args?.to;
    const raw = l.args?.value;
    if (
      typeof from !== "string" ||
      from.toLowerCase() !== ZERO_ADDRESS ||
      typeof to !== "string" ||
      !/^0x[0-9a-fA-F]{40}$/.test(to) ||
      typeof l.transactionHash !== "string" ||
      !Number.isInteger(l.blockNumber) ||
      !Number.isInteger(l.logIndex)
    ) {
      // Non-mint transfers are expected here (the filter is from=zero, so
      // most drops are malformed logs); count them either way.
      if (typeof from === "string" && from.toLowerCase() === ZERO_ADDRESS) skipped++;
      continue;
    }
    let value: bigint;
    try {
      value = typeof raw === "bigint" ? raw : BigInt(raw as string | number);
    } catch {
      skipped++;
      continue;
    }
    if (value < 0n) {
      skipped++;
      continue;
    }
    mints.push({ tx: l.transactionHash, block: l.blockNumber, logIndex: l.logIndex, to, value });
  }
  return { mints, skipped };
}
