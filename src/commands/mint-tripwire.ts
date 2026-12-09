import { Contract, formatUnits } from "ethers";
import { chain } from "../config.js";
import { ERC20_ABI, ROLES, addressKind, getProvider, requireAddress, withRetry } from "../lib.js";
import { chunkRange as chunk } from "../discovery-core.js";
import {
  classifyMint,
  classifyMints,
  mintKey,
  newMints,
  parseAmountThreshold,
  parseMintLogs,
  type MintAuthContext,
  type MintEvent,
  type TripwireOptions,
} from "../mint-tripwire-core.js";
import { classifyMintSurface } from "../mint-authority-core.js";
import { enumerateRoleHolders } from "../lib.js";
import { readCap, resolveImplementation, resolveRoleHolder } from "../checks/onchain.js";

const USAGE = `usage:
  evmsec mint-tripwire <token> [--chain ethereum] [--scan-blocks 1000]
      [--from-block N] [--to-block N] [--minter 0x..]... [--any-mint]
      [--max-mint <amount>] [--max-mint-pct <n>] [--json]
  evmsec mint-tripwire <token> --watch [--scan-blocks 1000] [--interval 60]
      [--webhook URL] [--minter 0x..]... [--any-mint] [--max-mint <amount>]
      [--max-mint-pct <n>] [--json]

  Push-based unauthorized-mint detection: scans Transfer-from-zero (mint)
  events over a bounded window — chunked to survive node getLogs range caps —
  and classifies each mint against the token's authorized minters (owner /
  MINTER_ROLE holders / masterMinter, plus --minter). A mint by an
  unauthorized address, or a mint that pushes supply past the cap, is
  critical; a mint whose minter cannot be confirmed is a warning that still
  trips the wire — never clean. --watch re-scans from the last checked block
  on an interval and alerts once per mint (deduped by tx + log index).

  The HTTP RPC has no log subscription, so --watch is a log-scan loop (the
  same shape as solvency --watch), not a websocket push: what is push-based
  is the signal — it fires on the mint event itself, not on the backing
  ratio the mint later moves. Thresholds are operator-supplied: without
  --max-mint / --max-mint-pct, size alone never trips; --any-mint trips on
  every mint (for tokens whose supply should only ever burn on this chain).`;

/** getLogs sub-range size (override via EVMSEC_SCAN_CHUNK, as in settlement). */
const SCAN_CHUNK = Number(process.env.EVMSEC_SCAN_CHUNK) || 10_000;
const ZERO = "0x0000000000000000000000000000000000000000";

interface Opts {
  token: string;
  chainKey: string;
  scanBlocks: number;
  fromBlock?: number;
  toBlock?: number;
  minters: string[];
  anyMint: boolean;
  maxMint?: string;
  maxMintPct?: number;
  watch: boolean;
  intervalSec: number;
  webhook?: string;
  json: boolean;
}

function parse(args: string[]): Opts {
  const o: Opts = {
    token: "",
    chainKey: "ethereum",
    scanBlocks: 1000,
    minters: [],
    anyMint: false,
    watch: false,
    intervalSec: 60,
    json: false,
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const need = (flag: string): string => {
      const v = args[++i];
      if (v === undefined || v.startsWith("-")) throw new Error(`${flag} requires a value\n${USAGE}`);
      return v;
    };
    if (a === "--chain") o.chainKey = need(a);
    else if (a === "--scan-blocks") {
      o.scanBlocks = Number(need(a));
      if (!Number.isInteger(o.scanBlocks) || o.scanBlocks < 1)
        throw new Error("--scan-blocks needs a positive integer");
    } else if (a === "--from-block") {
      o.fromBlock = Number(need(a));
      if (!Number.isInteger(o.fromBlock) || o.fromBlock < 0)
        throw new Error("--from-block needs a non-negative integer");
    } else if (a === "--to-block") {
      o.toBlock = Number(need(a));
      if (!Number.isInteger(o.toBlock) || o.toBlock < 0) throw new Error("--to-block needs a non-negative integer");
    } else if (a === "--minter") o.minters.push(requireAddress(need(a), "--minter"));
    else if (a === "--any-mint") o.anyMint = true;
    else if (a === "--max-mint") o.maxMint = need(a);
    else if (a === "--max-mint-pct") {
      o.maxMintPct = Number(need(a));
      if (!Number.isFinite(o.maxMintPct) || o.maxMintPct <= 0 || o.maxMintPct > 100)
        throw new Error("--max-mint-pct needs a number in (0, 100]");
    } else if (a === "--watch") o.watch = true;
    else if (a === "--interval") {
      o.intervalSec = Number(need(a));
      if (!Number.isFinite(o.intervalSec) || o.intervalSec < 5) throw new Error("--interval needs ≥ 5 seconds");
    } else if (a === "--webhook") o.webhook = need(a);
    else if (a === "--json") o.json = true;
    else if (!a.startsWith("-") && !o.token) o.token = requireAddress(a, "token");
    else throw new Error(`unknown flag ${a}\n${USAGE}`);
  }
  if (!o.token) throw new Error(USAGE);
  if (o.fromBlock !== undefined && o.toBlock !== undefined && o.fromBlock > o.toBlock)
    throw new Error("--from-block must be ≤ --to-block");
  return o;
}

/** Resolved mint authority for one token, mirroring checks/mint.ts. */
interface Authority {
  ctx: MintAuthContext;
  /** human notes on how the set was resolved (rendered, never hidden). */
  notes: string[];
  capRaw: string | null;
}

async function resolveAuthority(
  provider: ReturnType<typeof getProvider>,
  tokenAddr: string,
  operatorMinters: string[],
): Promise<Authority> {
  const notes: string[] = [];
  const implementation = await resolveImplementation(provider, tokenAddr);
  const code = implementation
    ? await withRetry(() => provider.getCode(implementation), { label: "impl getCode" })
    : await withRetry(() => provider.getCode(tokenAddr), { label: "getCode" });
  const surface = classifyMintSurface(code);
  if (implementation) notes.push(`proxy → implementation ${implementation}`);
  if (!surface.mintable) {
    notes.push("no recognized mint entrypoint in bytecode — any mint here cannot be confirmed from source");
  }

  const authorized = new Set<string>();
  let minterSetKnown = true;
  let hasContractMinter = false;

  const add = async (addr: string | null, role: string): Promise<void> => {
    if (!addr) return;
    authorized.add(addr.toLowerCase());
    if ((await addressKind(provider, addr)) === "contract") hasContractMinter = true;
    notes.push(`${role}: ${addr}`);
  };

  if (surface.hasMasterMinter) {
    // FiatToken (USDC-class): mint is gated by the masterMinter, which
    // configures individual minters — the individual minters are NOT
    // enumerable on-chain. A mint's endpoints can only match the
    // masterMinter itself, so ordinary minter mints read unknown-minter
    // unless the operator passes --minter for them.
    const mm = await resolveRoleHolder(provider, tokenAddr, "masterMinter");
    if (mm) {
      await add(mm.address, "masterMinter");
      notes.push("masterMinter gates individual minters (not enumerable on-chain) — pass --minter for known minters");
    } else {
      minterSetKnown = false;
      notes.push("masterMinter() unread — authorized minter set unknown");
    }
  } else if (surface.authModel === "access-control" || surface.authModel === "ownable+access-control") {
    const found = await enumerateRoleHolders(provider, tokenAddr, ROLES.MINTER);
    if (found.method !== "none") {
      for (const h of found.holders) await add(h, "MINTER_ROLE");
      if (found.holders.length === 0) notes.push("MINTER_ROLE: no current holders");
      if (found.note) notes.push(found.note);
    } else {
      minterSetKnown = false;
      notes.push(`MINTER_ROLE not enumerated — ${found.note ?? "no method worked"}`);
    }
    if (surface.authModel === "ownable+access-control") {
      const owner = await resolveRoleHolder(provider, tokenAddr, "owner");
      if (owner) await add(owner.address, "owner");
    }
  } else if (surface.authModel === "ownable") {
    const owner = await resolveRoleHolder(provider, tokenAddr, "owner");
    if (owner) await add(owner.address, "owner");
    else {
      minterSetKnown = false;
      notes.push("owner() unread — authorized minter set unknown");
    }
  } else if (!surface.mintable) {
    minterSetKnown = false;
  } else {
    minterSetKnown = false;
    notes.push("no recognized auth model in bytecode — authorized minter set unknown");
  }

  for (const m of operatorMinters) {
    authorized.add(m.toLowerCase());
    if ((await addressKind(provider, m)) === "contract") hasContractMinter = true;
    notes.push(`--minter (operator-declared): ${m}`);
  }
  if (operatorMinters.length > 0 && !minterSetKnown) {
    // The operator declared the minter set explicitly; on-chain enumeration
    // is no longer required to classify.
    minterSetKnown = true;
    notes.push("minter set declared by the operator via --minter");
  }

  const capRaw = surface.capped ? await readCap(provider, tokenAddr) : null;
  const cap = capRaw !== null ? BigInt(capRaw) : null;
  if (surface.capped)
    notes.push(capRaw !== null ? `supply cap: ${capRaw} raw units` : "supply cap: getter present, value unread");

  return {
    ctx: { authorized: [...authorized], minterSetKnown, hasContractMinter, cap },
    notes,
    capRaw,
  };
}

// ── log scan ─────────────────────────────────────────────────────────────────

interface ScanResult {
  mints: MintEvent[];
  skipped: number;
  failedRanges: Array<[number, number]>;
  scannedRanges: number;
}

async function scanWindow(
  provider: ReturnType<typeof getProvider>,
  tokenAddr: string,
  from: number,
  to: number,
  needSupplyAfter: boolean,
): Promise<ScanResult> {
  const token = new Contract(tokenAddr, ERC20_ABI, provider);
  const filter = token.filters.Transfer(ZERO, null);
  const parsed: Array<{ tx: string; block: number; logIndex: number; to: string; value: bigint }> = [];
  let skipped = 0;
  let scannedRanges = 0;
  const failedRanges: Array<[number, number]> = [];

  for (const [lo, hi] of chunk(from, to, SCAN_CHUNK)) {
    try {
      const logs = await withRetry(() => token.queryFilter(filter, lo, hi), { label: "mint scan" });
      // ethers v6 logs carry the log index as `index`, not `logIndex` —
      // map it, or every real mint reads as malformed.
      const p = parseMintLogs(
        (
          logs as unknown as Array<{
            transactionHash: string;
            blockNumber: number;
            index: number;
            args?: { from?: string; to?: string; value?: bigint };
          }>
        ).map((l) => ({
          transactionHash: l.transactionHash,
          blockNumber: l.blockNumber,
          logIndex: l.index,
          args: l.args,
        })),
      );
      parsed.push(...p.mints);
      skipped += p.skipped;
      scannedRanges++;
    } catch {
      // Node rejected this range (cap/timeout) — record it honestly, keep scanning.
      failedRanges.push([lo, hi]);
    }
  }

  // Resolve the minting tx's endpoints (sender/target) per distinct tx.
  const txCache = new Map<string, { from: string | null; to: string | null }>();
  const supplyCache = new Map<number, bigint | null>();
  const mints: MintEvent[] = [];
  for (const p of parsed) {
    let tx = txCache.get(p.tx.toLowerCase());
    if (!tx) {
      try {
        const t = await withRetry(() => provider.getTransaction(p.tx), { label: "mint tx" });
        tx = { from: t?.from ?? null, to: t?.to ?? null };
      } catch {
        tx = { from: null, to: null };
      }
      txCache.set(p.tx.toLowerCase(), tx);
    }
    let supplyAfter: bigint | null = null;
    if (needSupplyAfter) {
      if (!supplyCache.has(p.block)) {
        try {
          supplyCache.set(
            p.block,
            (await withRetry(() => token.totalSupply({ blockTag: p.block }), {
              label: "totalSupply at block",
            })) as bigint,
          );
        } catch {
          supplyCache.set(p.block, null);
        }
      }
      supplyAfter = supplyCache.get(p.block) ?? null;
    }
    mints.push({ ...p, txFrom: tx.from, txTo: tx.to, supplyAfter });
  }
  return { mints, skipped, failedRanges, scannedRanges };
}

// ── rendering ────────────────────────────────────────────────────────────────

function mintLine(c: ReturnType<typeof classifyMint>, decimals: number): string {
  const m = c.mint;
  const mark = c.severity === "critical" ? "🚨" : c.severity === "warning" ? "⚠" : "✓";
  return (
    `${mark} block ${m.block}  ${formatUnits(m.value, decimals)} → ${m.to}  tx ${m.tx}\n` +
    `    ${c.kind} — ${c.reason}`
  );
}

function renderHuman(
  tokenAddr: string,
  chainName: string,
  decimals: number,
  authority: Authority,
  window: [number, number],
  scan: ScanResult,
  result: ReturnType<typeof classifyMints>,
): string {
  const lines: string[] = [];
  lines.push(`\n mint-tripwire — ${tokenAddr} on ${chainName}`);
  lines.push("─".repeat(68));
  lines.push(`  window    blocks ${window[0]}–${window[1]} (${scan.scannedRanges} range(s) scanned)`);
  if (scan.failedRanges.length > 0) {
    lines.push(
      `  ⚠ ${scan.failedRanges.length} range(s) could not be scanned (RPC refused getLogs) — ` +
        `mints in ${scan.failedRanges.map(([a, b]) => `${a}–${b}`).join(", ")} were NOT checked; ` +
        `point at an archive/indexer RPC for full coverage`,
    );
  }
  if (scan.skipped > 0) lines.push(`  note      ${scan.skipped} malformed mint log(s) skipped`);
  lines.push(
    `  minters   ${authority.ctx.authorized.length > 0 ? authority.ctx.authorized.join(", ") : "none resolved"}`,
  );
  for (const n of authority.notes) lines.push(`            · ${n}`);
  lines.push("");
  if (result.classifications.length === 0) {
    lines.push("  no mints in the window.");
  } else {
    for (const c of result.classifications) lines.push(mintLine(c, decimals));
  }
  lines.push("");
  lines.push(`  ${result.summary}`);
  lines.push("");
  return lines.join("\n");
}

function renderJson(
  tokenAddr: string,
  chainKey: string,
  decimals: number,
  authority: Authority,
  window: [number, number],
  scan: ScanResult,
  result: ReturnType<typeof classifyMints>,
): string {
  return JSON.stringify(
    {
      tool: "evmsec",
      command: "mint-tripwire",
      token: tokenAddr,
      chain: chainKey,
      window: { from: window[0], to: window[1] },
      scannedRanges: scan.scannedRanges,
      failedRanges: scan.failedRanges,
      skippedLogs: scan.skipped,
      authority: {
        authorizedMinters: authority.ctx.authorized,
        minterSetKnown: authority.ctx.minterSetKnown,
        hasContractMinter: authority.ctx.hasContractMinter,
        cap: authority.capRaw,
        notes: authority.notes,
      },
      mints: result.classifications.map((c) => ({
        tx: c.mint.tx,
        block: c.mint.block,
        logIndex: c.mint.logIndex,
        to: c.mint.to,
        value: c.mint.value.toString(),
        valueFormatted: formatUnits(c.mint.value, decimals),
        txFrom: c.mint.txFrom,
        txTo: c.mint.txTo,
        supplyAfter: c.mint.supplyAfter?.toString() ?? null,
        kind: c.kind,
        severity: c.severity,
        alert: c.alert,
        reason: c.reason,
      })),
      counts: result.counts,
      trip: result.trip,
      ok: !result.trip,
      summary: result.summary,
    },
    null,
    2,
  );
}

async function postWebhook(url: string, payload: unknown): Promise<void> {
  try {
    await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    console.error(`  webhook POST failed: ${e instanceof Error ? e.message : e}`);
  }
}

function sleepInterruptible(ms: number, stopped: () => boolean): Promise<void> {
  const step = 250;
  return (async () => {
    for (let waited = 0; waited < ms && !stopped(); waited += step) {
      await new Promise((r) => setTimeout(r, Math.min(step, ms - waited)));
    }
  })();
}

// ── command ──────────────────────────────────────────────────────────────────

export async function mintTripwire(args: string[]): Promise<void> {
  const opts = parse(args);
  const c = chain(opts.chainKey);
  const provider = getProvider(c);
  const tokenAddr = requireAddress(opts.token, "token");
  const code = await withRetry(() => provider.getCode(tokenAddr), { label: "getCode" });
  if (code === "0x")
    throw new Error(`${tokenAddr} on ${c.name} has no code (EOA or self-destructed) — nothing to watch`);

  const token = new Contract(tokenAddr, ERC20_ABI, provider);
  const decimals = Number(await withRetry(() => token.decimals(), { label: "decimals" }));
  const authority = await resolveAuthority(provider, tokenAddr, opts.minters);

  const tripOpts: TripwireOptions = { anyMint: opts.anyMint };
  if (opts.maxMint !== undefined) {
    const raw = parseAmountThreshold(opts.maxMint, decimals);
    if (raw === null) throw new Error(`--max-mint "${opts.maxMint}" is not a plain decimal amount`);
    tripOpts.maxMint = raw;
  }
  if (opts.maxMintPct !== undefined) tripOpts.maxMintPct = opts.maxMintPct;

  const head = await withRetry(() => provider.getBlockNumber(), { label: "head" });
  const to = opts.toBlock ?? head;
  if (to > head) throw new Error(`--to-block (${to}) is past head (${head}) on ${c.name}`);
  const from = opts.fromBlock ?? Math.max(0, to - Math.max(1, opts.scanBlocks));

  if (!opts.watch) {
    const scan = await scanWindow(provider, tokenAddr, from, to, authority.ctx.cap !== null);
    if (scan.scannedRanges === 0) {
      throw new Error(
        `could not scan any log range in blocks ${from}–${to} — this RPC refuses eth_getLogs. ` +
          `Point ${c.key.toUpperCase().replace(/-/g, "_")}_RPC_URL at an archive/indexer RPC and retry.`,
      );
    }
    const result = classifyMints(scan.mints, authority.ctx, tripOpts);
    if (opts.json) console.log(renderJson(tokenAddr, c.key, decimals, authority, [from, to], scan, result));
    else console.log(renderHuman(tokenAddr, c.name, decimals, authority, [from, to], scan, result));
    if (result.trip) process.exitCode = 1;
    return;
  }

  // --watch: initial scan of the window (alerts at startup on a
  // pre-existing bad mint), then re-scan only new blocks each interval.
  // Each mint alerts once, deduped by tx + log index.
  let stop = false;
  const onSignal = (): void => {
    stop = true;
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  const seen = new Set<string>();
  console.error(
    `watching mints of ${tokenAddr} on ${c.name} every ${opts.intervalSec}s ` +
      `(window ${from}–${to}${opts.webhook ? ", webhook on" : ""}) — Ctrl-C to stop`,
  );

  const at = (): string => new Date().toISOString();
  const alert = async (classification: ReturnType<typeof classifyMint>): Promise<void> => {
    const m = classification.mint;
    const payload = {
      tool: "evmsec",
      event: "mint-tripwire",
      at: at(),
      token: tokenAddr,
      chain: c.key,
      tx: m.tx,
      block: m.block,
      to: m.to,
      value: m.value.toString(),
      valueFormatted: formatUnits(m.value, decimals),
      kind: classification.kind,
      severity: classification.severity,
      reason: classification.reason,
    };
    if (opts.json) console.log(JSON.stringify(payload));
    else console.log(`🚨 ${payload.at}  MINT-TRIP  ${mintLine(classification, decimals)}`);
    if (opts.webhook) await postWebhook(opts.webhook, payload);
  };

  let cursor = from; // next block to scan
  while (!stop) {
    const headNow = await withRetry(() => provider.getBlockNumber(), { label: "head" }).catch(() => cursor - 1);
    if (headNow >= cursor) {
      const scan = await scanWindow(provider, tokenAddr, cursor, headNow, authority.ctx.cap !== null);
      if (scan.scannedRanges === 0) {
        console.error(
          `  ${at()}  scan failed — this RPC refuses eth_getLogs in ${cursor}–${headNow}; ` +
            `point at an archive/indexer RPC for coverage (retrying next tick)`,
        );
      } else {
        const fresh = newMints(seen, scan.mints);
        for (const m of fresh) seen.add(mintKey(m));
        const result = classifyMints(fresh, authority.ctx, tripOpts);
        for (const cl of result.alerts) await alert(cl);
        if (scan.failedRanges.length > 0) {
          console.error(
            `  ${at()}  ${scan.failedRanges.length} range(s) unscanned in ${cursor}–${headNow} ` +
              `(RPC refused getLogs) — mints there were NOT checked`,
          );
        }
      }
      cursor = headNow + 1;
    }
    if (stop) break;
    await sleepInterruptible(opts.intervalSec * 1000, () => stop);
  }
  console.error("\nstopped.");
}
