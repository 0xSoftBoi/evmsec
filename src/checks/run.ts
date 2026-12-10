import { readFileSync } from "node:fs";
import { ChainConfig, chain } from "../config.js";
import {
  Check,
  CheckContext,
  CheckOptions,
  CheckReport,
  Provider,
  Severity,
  renderHuman,
  renderJson,
  renderSarif,
  severityRank,
  worstSeverity,
} from "../check.js";
import { KNOWN_CODEHASHES, mergeAllowlist, parseAllowlistFile } from "../codehash-core.js";
import { getProvider, mapWithConcurrency, requireAddress, withRetry } from "../lib.js";

const SEVERITIES: Severity[] = ["critical", "warning", "ok", "skip"];

export interface TargetAssessment {
  ctx: CheckContext;
  reports: CheckReport[];
}

/**
 * Build the shared context for one target (bytecode fetched **once**) and run the
 * applicable checks against it, isolating a per-check failure as a `skip` report.
 * The reusable core behind `runChecks` (CLI), `deps` (many targets), and the MCP
 * server. Returns an empty `reports` array when nothing applies (e.g. a
 * contract target when only the EOA-oriented delegation check was requested).
 */
export async function assessTarget(
  checks: Check[],
  provider: Provider,
  chainCfg: ChainConfig,
  target: string,
  opts: CheckOptions,
): Promise<TargetAssessment> {
  const code = await withRetry(() => provider.getCode(target), { label: "getCode" });
  const ctx: CheckContext = { provider, chain: chainCfg, target, code, opts };
  const applicable = checks.filter((ch) => ch.applies(ctx));
  const concurrency = Math.max(1, Number(process.env.EVMSEC_CONCURRENCY ?? 5));
  const reports = await mapWithConcurrency(applicable, concurrency, async (ch): Promise<CheckReport> => {
    try {
      return await ch.assess(ctx);
    } catch (err) {
      return {
        id: ch.id,
        title: ch.title,
        severity: "skip",
        summary: `could not run: ${err instanceof Error ? err.message : String(err)}`,
        evidence: {},
        notes: [],
      };
    }
  });
  return { ctx, reports };
}

/**
 * The single entry point behind every contract-audit command. Parses args, builds
 * one shared context (bytecode fetched once), runs the given checks, and renders
 * the result as human text, JSON, or SARIF. A standalone command passes one
 * check; `audit` passes the whole registry.
 */
/** Load a user allowlist file (`--allowlist path`) and merge it over the bundled list. */
export function loadAllowlist(path: string): Record<string, import("../codehash-core.js").KnownCodehash> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new Error(`could not read allowlist "${path}"`, { cause: err });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`allowlist "${path}" is not valid JSON: ${err instanceof Error ? err.message : err}`, {
      cause: err,
    });
  }
  const { entries, errors } = parseAllowlistFile(raw);
  if (errors.length) throw new Error(`invalid allowlist "${path}":\n${errors.map((e) => `  - ${e}`).join("\n")}`);
  return mergeAllowlist(entries, KNOWN_CODEHASHES);
}

export async function runChecks(checks: Check[], args: string[], usage: string): Promise<void> {
  const p = parse(args, usage);
  if (p.etherscanApiKey) {
    // A key passed as an argument lands in shell history and the process list,
    // and `npm run` prints the full command (key included) in npm logs. The
    // flag stays for one-off local runs, but the env var is the safe default.
    console.error(
      "warning: --etherscan-api-key exposes the key in shell history and the process list (and in npm logs under `npm run`); prefer ETHERSCAN_API_KEY, especially in CI or on shared hosts.",
    );
  }
  const c = chain(p.chainKey);
  const provider = getProvider(c);
  const target = requireAddress(p.address);
  const opts: CheckOptions = {
    minDelaySec: p.minDelaySec,
    sourcify: p.sourcify,
    etherscanApiKey: p.etherscanApiKey,
    failOn: p.failOn,
    allowlist: p.allowlistPath ? loadAllowlist(p.allowlistPath) : undefined,
  };

  const { ctx, reports } = await assessTarget(checks, provider, c, target, opts);

  if (reports.length === 0) {
    // Only happens when no requested check applies. For the contract-audit
    // family that means the target has no code (an EOA); for the EOA-oriented
    // delegation-safety command it means the opposite — the target is a
    // contract, which has no delegation to classify. Say which it is.
    if (ctx.code === "0x") {
      if (p.json)
        console.log(JSON.stringify({ tool: "evmsec", target, chain: c.key, error: "no code at address" }, null, 2));
      else console.log(`\n${target} on ${c.name} has no code (EOA or self-destructed) — nothing to audit.\n`);
    } else {
      if (p.json)
        console.log(
          JSON.stringify(
            { tool: "evmsec", target, chain: c.key, error: "target is a contract; no requested check applies" },
            null,
            2,
          ),
        );
      else
        console.log(
          `\n${target} on ${c.name} is a contract — the requested check applies to EOAs, not contracts; run \`evmsec audit\` on it instead.\n`,
        );
    }
    process.exitCode = 1;
    return;
  }

  if (p.sarif) console.log(renderSarif(ctx, reports));
  else if (p.json) console.log(renderJson(ctx, reports, p.failOn));
  else console.log(renderHuman(ctx, reports));

  const worst = worstSeverity(reports);
  if (severityRank(worst) >= severityRank(p.failOn)) process.exitCode = 1;
}

interface Parsed {
  address: string;
  chainKey: string;
  json: boolean;
  sarif: boolean;
  minDelaySec?: number;
  sourcify?: string;
  etherscanApiKey?: string;
  allowlistPath?: string;
  failOn: Severity;
}

export function parse(args: string[], usage: string): Parsed {
  let address: string | undefined;
  let chainKey = "ethereum";
  let json = false;
  let sarif = false;
  let minDelaySec: number | undefined;
  let sourcify: string | undefined;
  let etherscanApiKey: string | undefined;
  let allowlistPath: string | undefined;
  let failOn: Severity = "critical";

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--chain" || a === "-c") {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("-"))
        throw new Error("--chain requires a value (e.g. --chain ethereum)");
      chainKey = args[++i];
    } else if (a === "--json") json = true;
    else if (a === "--sarif") sarif = true;
    else if (a === "--min-delay") {
      const hours = Number(args[++i]);
      if (!Number.isFinite(hours) || hours < 0) throw new Error("--min-delay requires a non-negative number of hours");
      minDelaySec = Math.round(hours * 3600);
    } else if (a === "--sourcify") {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("-")) throw new Error("--sourcify requires a server URL");
      sourcify = args[++i];
    } else if (a === "--etherscan-api-key") {
      const next = args[i + 1];
      // A blank value must fail loudly here: without this, an empty flag value
      // would silently fall through to ETHERSCAN_API_KEY downstream, and the
      // error message above would not match the behavior.
      if (next === undefined || next.trim() === "" || next.startsWith("-"))
        throw new Error("--etherscan-api-key requires a key (or set ETHERSCAN_API_KEY)");
      etherscanApiKey = args[++i];
    } else if (a === "--allowlist") {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("-")) throw new Error("--allowlist requires a file path");
      allowlistPath = args[++i];
    } else if (a === "--fail-on") {
      const next = args[++i] as Severity;
      if (!SEVERITIES.includes(next)) throw new Error(`--fail-on must be one of: ${SEVERITIES.join(", ")}`);
      failOn = next;
    } else if (a.startsWith("-")) {
      // A mistyped flag used to be silently ignored — e.g. `--jsoon` ran the
      // check without JSON output, and a stray `--foo` vanished entirely.
      // Fail loudly instead.
      throw new Error(`unknown flag "${a}"\n${usage}`);
    } else if (!address) {
      address = a;
    } else {
      throw new Error(`unexpected argument "${a}"\n${usage}`);
    }
  }

  if (!address) throw new Error(usage);
  return { address, chainKey, json, sarif, minDelaySec, sourcify, etherscanApiKey, allowlistPath, failOn };
}
