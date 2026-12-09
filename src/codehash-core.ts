import { keccak256 } from "ethers";
import { KNOWN_CODEHASHES, KnownCodehash } from "./data/known-codehashes.js";

/**
 * Codehash allowlist — the shared exact-match primitive.
 *
 * A codehash is keccak256 of a contract's runtime bytecode: the value
 * `extcodehash` returns on-chain, and the same value evmsec already records
 * in authority snapshots. An address says *where* code was deployed; a
 * codehash says *what* the code is. That distinction is the whole point:
 *
 *   - the same audited implementation redeployed at a fresh address has the
 *     same codehash (an address allowlist would miss it);
 *   - the canonical address re-occupied by different bytecode (selfdestruct
 *     + CREATE2) has a different codehash (an address allowlist would pass
 *     it — this is exactly the attack the primitive exists to catch).
 *
 * It never asserts "safe" from a single read:
 *
 *   - known       → the codehash matches a bundled (or user-supplied)
 *                   allowlist entry (ok — the bytecode is the named, vetted
 *                   implementation; its *configuration* still needs
 *                   checking, see the entry's caveat in known-codehashes.ts)
 *   - unknown     → contract code with no allowlist entry (critical — fail
 *                   closed; this command is an assertion, "this address runs
 *                   vetted bytecode", and an unverified answer is a failed
 *                   assertion, not a pass)
 *   - no-code     → no code at the address (an EOA — info, not a contract;
 *                   run `delegation-safety` on it instead)
 *   - designator  → a 23-byte EIP-7702 designator, not contract bytecode
 *                   (info — run `delegation-safety`; a designator's keccak
 *                   is address-specific and will never match an entry, so
 *                   hashing it would be a false "unknown")
 *
 * The bundled list lives in `data/known-codehashes.ts` (13 entries, each
 * verified live on mainnet before bundling). A team pins its own known
 * bytecode without forking the repo via a user allowlist file
 * (`--allowlist path`, parsed by `parseAllowlistFile`): same shape, merged
 * over the bundled list, user entries winning on a codehash collision.
 */

export type { KnownCodehash } from "./data/known-codehashes.js";
export { KNOWN_CODEHASHES, KNOWN_CODEHASH_LIST } from "./data/known-codehashes.js";

/** keccak256 of empty bytes — what extcodehash returns for an EOA. */
export const EMPTY_CODEHASH = keccak256("0x");

export type CodehashKind = "known" | "unknown" | "no-code" | "designator";
export type CodehashRisk = "critical" | "info";

export interface CodehashVerdict {
  kind: CodehashKind;
  risk: CodehashRisk;
  /** true when CI should fail: contract code that is not in the allowlist. */
  fail: boolean;
  /** the codehash that was checked (keccak256 of the runtime code). */
  codehash: string;
  /** the matched allowlist entry, when kind is known. */
  entry?: KnownCodehash;
  summary: string;
}

export type CodehashAllowlist = Readonly<Record<string, KnownCodehash>>;

/** keccak256 of runtime code — identical to extcodehash for deployed code. */
export function codehashOf(code: string): string {
  return keccak256(code === "" ? "0x" : code).toLowerCase();
}

/** Look a codehash up in an allowlist (defaults to the bundled list). */
export function lookupCodehash(
  codehash: string,
  allowlist: CodehashAllowlist = KNOWN_CODEHASHES,
): KnownCodehash | null {
  return allowlist[codehash.toLowerCase()] ?? null;
}

/** Find the allowlist entry whose reference address is `address`, if any. */
export function entryForAddress(
  address: string,
  allowlist: CodehashAllowlist = KNOWN_CODEHASHES,
): KnownCodehash | null {
  const lower = address.toLowerCase();
  for (const e of Object.values(allowlist)) {
    if (e.referenceAddress.toLowerCase() === lower) return e;
  }
  return null;
}

/**
 * True when the code is an EIP-7702 delegation designator (23-byte
 * `0xef0100 || delegate`) rather than contract bytecode. Same rule as
 * `delegation-core.parseDelegation` (which is the authority on designators);
 * duplicated here in miniature so this module does not import it.
 */
export function isDesignatorCode(code: string): boolean {
  const lower = code.toLowerCase();
  return lower.startsWith("0xef0100") && lower.length === 48;
}

export interface ClassifyCodehashInput {
  /** `eth_getCode(target)` — the account's code. */
  code: string;
  /** override the bundled allowlist (user file, tests). */
  allowlist?: CodehashAllowlist;
}

/** Fold account code (+ an allowlist) into a verdict. Pure. */
export function classifyCodehash(input: ClassifyCodehashInput): CodehashVerdict {
  const code = input.code === "" ? "0x" : input.code;
  const codehash = codehashOf(code);

  if (code === "0x") {
    return {
      kind: "no-code",
      risk: "info",
      fail: false,
      codehash,
      summary:
        "no code at this address (EOA, or self-destructed) — there is no bytecode to match against the allowlist; run `evmsec delegation-safety` on it instead.",
    };
  }

  if (isDesignatorCode(code)) {
    return {
      kind: "designator",
      risk: "info",
      fail: false,
      codehash,
      summary:
        "code is an EIP-7702 delegation designator (0xef0100 || delegate), not contract bytecode — its keccak is address-specific and can never match an allowlist entry; run `evmsec delegation-safety` to classify the delegate.",
    };
  }

  const entry = lookupCodehash(codehash, input.allowlist);
  if (entry) {
    return {
      kind: "known",
      risk: "info",
      fail: false,
      codehash,
      entry,
      summary: `codehash matches ${entry.name} (${entry.kind}) — the vetted bytecode, verified live on mainnet at block ${entry.verifiedAtBlock}. Known is the bytecode, not the configuration: confirm owners/roles/thresholds against source.`,
    };
  }

  return {
    kind: "unknown",
    risk: "critical",
    fail: true,
    codehash,
    summary: `codehash ${codehash} is not in the allowlist — this bytecode is not a vetted implementation evmsec knows. Do not assume it is the contract you think it is: verify the code against source before interacting with it.`,
  };
}

// ── User allowlist files ────────────────────────────────────────────────────

/**
 * Parse a user-supplied allowlist file (JSON). Accepted shape:
 * `{ "entries": [{ "codehash": "0x…", "name": "…", "kind": "safe-singleton" | "safe-proxy" | "7702-delegate" | "other", "referenceAddress": "0x…", "source": "https://…" }] }`
 * — or a bare array of entries. `codehash` and `name` are required;
 * `referenceAddress` defaults to the zero address (no canonical deployment
 * known) and `source` to "" (cite one when you have it). Returns the parsed
 * entries plus every problem found; invalid entries are dropped, never
 * silently kept.
 */
export function parseAllowlistFile(raw: unknown): {
  entries: KnownCodehash[];
  errors: string[];
} {
  const entries: KnownCodehash[] = [];
  const errors: string[] = [];

  const list: unknown = Array.isArray(raw)
    ? raw
    : raw !== null && typeof raw === "object"
      ? (raw as Record<string, unknown>).entries
      : undefined;
  if (!Array.isArray(list)) {
    return { entries, errors: ['allowlist must be a JSON array of entries, or an object with an "entries" array'] };
  }

  const seen = new Map<string, string>();
  for (let i = 0; i < list.length; i++) {
    const item = list[i] as Record<string, unknown>;
    const where = `entries[${i}]`;
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      errors.push(`${where}: not an object`);
      continue;
    }
    const codehash = typeof item.codehash === "string" ? item.codehash.toLowerCase() : "";
    if (!/^0x[0-9a-f]{64}$/.test(codehash)) {
      errors.push(`${where}: codehash must be 0x + 64 hex characters`);
      continue;
    }
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (!name) {
      errors.push(`${where}: name is required`);
      continue;
    }
    const kindRaw = typeof item.kind === "string" ? item.kind : "other";
    const kind: KnownCodehash["kind"] | null =
      kindRaw === "safe-singleton" || kindRaw === "safe-proxy" || kindRaw === "7702-delegate" || kindRaw === "other"
        ? kindRaw
        : null;
    if (kind === null) {
      errors.push(`${where}: kind must be one of safe-singleton, safe-proxy, 7702-delegate, other`);
      continue;
    }
    const referenceAddress =
      typeof item.referenceAddress === "string" && /^0x[0-9a-fA-F]{40}$/.test(item.referenceAddress)
        ? item.referenceAddress
        : "0x0000000000000000000000000000000000000000";
    const prev = seen.get(codehash);
    if (prev !== undefined && prev !== name) {
      errors.push(`${where}: codehash ${codehash} already listed as "${prev}" — one name per codehash`);
      continue;
    }
    seen.set(codehash, name);
    entries.push({
      name,
      kind,
      codehash,
      referenceAddress,
      source: typeof item.source === "string" ? item.source : "",
      verifiedAtBlock: typeof item.verifiedAtBlock === "number" ? item.verifiedAtBlock : 0,
      verifiedAt: typeof item.verifiedAt === "string" ? item.verifiedAt : "",
    });
  }
  return { entries, errors };
}

/**
 * Merge a user allowlist over the bundled one. User entries win on a
 * codehash collision (a team re-pinning its own bytecode), and are added
 * otherwise. Pure.
 */
export function mergeAllowlist(
  userEntries: readonly KnownCodehash[],
  bundled: CodehashAllowlist = KNOWN_CODEHASHES,
): Record<string, KnownCodehash> {
  const merged: Record<string, KnownCodehash> = { ...bundled };
  for (const e of userEntries) merged[e.codehash.toLowerCase()] = e;
  return merged;
}
