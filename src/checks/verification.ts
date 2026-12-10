import { Check, CheckContext, CheckReport, report, verdictToSeverity } from "../check.js";
import { isDelegationDesignator } from "../delegation-core.js";
import { EtherscanSignal, MatchLevel, classifyVerification } from "../verification-core.js";

const DEFAULT_SOURCIFY = "https://sourcify.dev/server";
const ETHERSCAN_V2 = "https://api.etherscan.io/v2/api";

/**
 * Is the contract's source verified? A contract holding value whose source isn't
 * published anywhere can only be reviewed as raw bytecode — a yellow flag in its
 * own right, and the reason every other check here is working blind.
 *
 * Consults Sourcify first, then falls back to Etherscan (when an ETHERSCAN_API_KEY
 * is set) so a contract verified on only the explorer isn't flagged unverified.
 */
export const verificationCheck: Check = {
  id: "verification-status",
  title: "Source verification",
  applies: (ctx) => ctx.code !== "0x" && !isDelegationDesignator(ctx.code),

  async assess(ctx: CheckContext): Promise<CheckReport> {
    const base = ctx.opts.sourcify ?? DEFAULT_SOURCIFY;
    const { match, reachable } = await querySourcify(base, ctx.chain.chainId, ctx.target);

    // Only consult Etherscan when Sourcify didn't already confirm a match — no
    // point spending a second request (or an API-key call) on a settled verdict.
    const key = ctx.opts.etherscanApiKey?.trim() || process.env.ETHERSCAN_API_KEY?.trim();
    const etherscan = match ? undefined : await queryEtherscan(ctx.chain.chainId, ctx.target, key);

    const verdict = classifyVerification({ match, reachable, etherscan });

    const evidence: Record<string, string> = {
      status: verdict.status,
      "verified by": verdict.provider,
      "sourcify match": match ?? "none",
    };
    if (etherscan) evidence["etherscan"] = etherscan;

    const notes: string[] = [];
    if (!match && !key) {
      notes.push(
        "Etherscan fallback not consulted — no API key; set ETHERSCAN_API_KEY or pass --etherscan-api-key <key> to check Etherscan too.",
      );
    } else if (etherscan === "unreachable") {
      notes.push(
        "Etherscan query failed (invalid key, rate limit, or an unsupported chain) — that provider's answer is unknown, not a verdict.",
      );
    }

    return report({
      id: this.id,
      title: this.title,
      severity: verdictToSeverity(verdict),
      summary: verdict.summary,
      evidence,
      notes,
    });
  },
};

/** Query Sourcify v2. 200 → match level; 404 → not verified; anything else → unreachable. */
async function querySourcify(
  base: string,
  chainId: number,
  address: string,
): Promise<{ match: MatchLevel; reachable: boolean }> {
  const url = `${base.replace(/\/$/, "")}/v2/contract/${chainId}/${address}`;
  try {
    const res = await httpGet(url);
    if (res.status === 404) return { match: null, reachable: true };
    if (!res.ok) return { match: null, reachable: false };
    const body = (await res.json()) as { match?: MatchLevel };
    return { match: body.match ?? null, reachable: true };
  } catch {
    return { match: null, reachable: false };
  }
}

/**
 * Query Etherscan's multichain v2 API for source-verification status. Requires
 * a key (flag wins over `ETHERSCAN_API_KEY`); without one we return `undefined`
 * so the verdict rests on Sourcify alone rather than guessing. The key travels
 * as an `apikey` query param — that is Etherscan's auth pattern — and is never
 * logged or echoed anywhere in evmsec.
 *
 * Response discipline matters here: Etherscan answers errors (invalid key,
 * rate limit, unsupported chain) with `status: "0"` and `result` as a *string*
 * message, not an array. That is a provider failure — `unreachable` — never
 * evidence the contract is unverified. Only a successful (`status: "1"`)
 * call with a row whose `SourceCode` is a string says anything at all: an
 * empty string says "unverified", a non-empty one says "verified", and a
 * missing, empty, or malformed `result` (no row, or a `SourceCode` that
 * isn't a string — e.g. an array) is `unreachable`, since a malformed
 * provider response must never fail CI as a false "unverified".
 */
async function queryEtherscan(chainId: number, address: string, key?: string): Promise<EtherscanSignal> {
  if (!key) return undefined;
  const url =
    `${ETHERSCAN_V2}?chainid=${chainId}&module=contract&action=getsourcecode` +
    `&address=${address}&apikey=${encodeURIComponent(key)}`;
  try {
    const res = await httpGet(url);
    if (!res.ok) return "unreachable";
    const body = (await res.json()) as {
      status?: string;
      result?: Array<{ SourceCode?: string }> | string;
    };
    if (body.status !== "1") return "unreachable";
    // getsourcecode returns one row on success; SourceCode is empty when unverified.
    // Anything else — a string result, no rows, a missing row, or a SourceCode
    // that isn't a string — is a malformed provider response: unreachable, never
    // "unverified" (and never "verified" for a non-string with a length).
    if (!Array.isArray(body.result) || body.result.length === 0) return "unreachable";
    const src = body.result[0]?.SourceCode;
    if (typeof src !== "string") return "unreachable";
    return src.length > 0 ? "verified" : "unverified";
  } catch {
    return "unreachable";
  }
}

/** GET with a bounded timeout (EVMSEC_HTTP_TIMEOUT_MS, default 12s). */
async function httpGet(url: string): Promise<Response> {
  const timeoutMs = Number(process.env.EVMSEC_HTTP_TIMEOUT_MS ?? 12000);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: ctrl.signal, headers: { accept: "application/json" } });
  } finally {
    clearTimeout(timer);
  }
}
