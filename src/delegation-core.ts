import { getAddress } from "ethers";
import {
  KNOWN_CODEHASHES,
  codehashOf,
  entryForAddress,
  lookupCodehash,
  type CodehashAllowlist,
} from "./codehash-core.js";

/**
 * EIP-7702 delegation safety — pure logic, no network.
 *
 * Since Pectra (May 2025) an ordinary EOA can hand its execution over to a
 * contract: its code becomes the 23-byte delegation designator
 * `0xef0100 || delegate` (20 bytes), and every call to the account then runs
 * the delegate's code in the account's own storage/balance context. One
 * signature can give a contract control over everything in the account —
 * and the delegation does not expire. The 2026 incident data says this is
 * not theoretical: delegation phishing compromised 450k+ wallets, with 97%
 * of observed delegations malicious (Wintermute, via the Oct 2026 research
 * report `docs/RESEARCH-2026-10-key-compromise.md`).
 *
 * `pq-readiness` already detects the `0xef0100` prefix; this module
 * classifies the target it points at. It never asserts "safe" from bytecode
 * or a single read:
 *
 *   - not-delegated      → plain EOA, nothing delegated (ok)
 *   - delegated-known    → delegate is one of the audited implementations
 *                          listed by ethereum.org (see KNOWN_DELEGATES) AND
 *                          its codehash matches the bundled allowlist entry
 *                          for it (info — see the caveat below)
 *   - delegated-mismatch → delegate address is a known implementation but
 *                          its codehash does NOT match the vetted bytecode
 *                          (critical — the canonical address running
 *                          different code; the redeploy attack a codehash
 *                          exists to catch)
 *   - delegated-unknown  → delegate is a contract evmsec cannot vouch for
 *                          (critical — fail closed; an unknown delegate can
 *                          drain the account the moment it receives funds)
 *   - delegated-eoa      → delegate address has no code on this chain, so
 *                          nothing executes there (elevated — the delegation
 *                          is inert here but live wherever the delegate IS
 *                          deployed, e.g. via a chain-id-0 authorization)
 *   - delegated-zero     → designator points at the zero address (info —
 *                          a zero-address authorization is how a delegation
 *                          is revoked; a synced node clears the code to
 *                          `0x`, so a persisted zero designator is anomalous
 *                          and worth a re-check, not a drain risk)
 *   - malformed          → code starts with the reserved `0xef` prefix but
 *                          is not a valid 23-byte designator (elevated —
 *                          cannot be produced by a real authorization; verify
 *                          against a synced node)
 *   - contract           → target is a contract, not an EOA; delegation
 *                          safety does not apply (info — run `audit` on it)
 *
 * Caveat on "known": a known implementation is audited code, not a safety
 * guarantee for *this* account. The delegate may be a proxy whose logic can
 * be upgraded, and the account's EOA key can still bypass any policy the
 * delegate enforces. "Known" is now codehash-backed, not just address-based
 * (see `codehash-core.ts`): the delegate's codehash must match the bundled
 * allowlist entry for that implementation. An address match with a codehash
 * mismatch is `delegated-mismatch` (critical) — the canonical address
 * running different bytecode is exactly the redeploy attack a codehash
 * exists to catch, and an address-only match would pass it.
 *
 * No denylist is bundled. The Oct 2026 research report proposed one, but
 * its headline entry conflicts with the primary source below: the address it
 * names as Inferno's (`0x63c0c19a282a1b52b07dd5a65b58948a07dae32b`) is the
 * address ethereum.org lists as MetaMask's audited delegation framework.
 * Bundling it as a drainer would flag legitimate MetaMask smart-account
 * users as critical. A denylist ships only when an entry is verified against
 * a primary source that does not conflict — see docs/IMPROVEMENTS.md.
 */

export type DelegationKind =
  | "not-delegated"
  | "delegated-known"
  | "delegated-unknown"
  | "delegated-mismatch"
  | "delegated-eoa"
  | "delegated-zero"
  | "malformed"
  | "contract";

export type DelegationRisk = "critical" | "elevated" | "info";

/**
 * How the delegate's codehash relates to the allowlist, when a delegate
 * contract was actually fetched. "address-and-hash": the delegate address
 * is a known implementation AND its codehash matches that entry.
 * "hash-only": the address is not a known deployment, but the codehash
 * matches a vetted implementation (same bytecode, fresh deployment).
 * "mismatch": the address is a known implementation but its codehash does
 * not match — the canonical address running different bytecode.
 */
export type CodehashMatch = "address-and-hash" | "hash-only" | "mismatch" | "none";

export interface DelegationVerdict {
  kind: DelegationKind;
  risk: DelegationRisk;
  /** true when CI should fail: an unknown (or mismatched) contract controls the account. */
  fail: boolean;
  /** the delegate address, or null when there is none. */
  delegate: string | null;
  /** name of the known implementation, when kind is delegated-known. */
  knownName?: string;
  /** keccak256 of the delegate's runtime code, when it was fetched. */
  delegateCodehash?: string;
  /** how the delegate's codehash relates to the allowlist. */
  codehashMatch?: CodehashMatch;
  summary: string;
}

export interface KnownDelegate {
  name: string;
  /** upstream source repo for the implementation. */
  source: string;
}

/**
 * Audited EIP-7702 implementations, as listed by ethereum.org's Pectra
 * EIP-7702 guidelines ("Known implementations … that have been audited"):
 * https://ethereum.org/roadmap/pectra/7702/#known-implementations
 * (read 2026-12-09). Each address below was verified live to hold code on
 * Ethereum mainnet before being bundled — see the PR description for the
 * check. "Known" means audited and named, not "safe for this account"
 * (see the caveat above).
 */
export const KNOWN_DELEGATES: Record<string, KnownDelegate> = {
  [getAddress("0x000000009B1D0aF20D8C6d0A44e162d11F9b8f00")]: {
    name: "Uniswap Calibur",
    source: "https://github.com/Uniswap/calibur",
  },
  [getAddress("0x69007702764179f14F51cdce752f4f775d74E139")]: {
    name: "Alchemy Modular Account",
    source: "https://github.com/alchemyplatform/modular-account",
  },
  [getAddress("0x5A7FC11397E9a8AD41BF10bf13F22B0a63f96f6d")]: {
    name: "Ambire",
    source: "https://github.com/AmbireTech/ambire-common",
  },
  [getAddress("0x63c0c19a282a1b52b07dd5a65b58948a07dae32b")]: {
    name: "MetaMask Delegation Framework",
    source: "https://github.com/MetaMask/delegation-framework",
  },
  [getAddress("0x4Cd241E8d1510e30b2076397afc7508Ae59C66c9")]: {
    name: "Ethereum Foundation AA team",
    // ethereum.org names the team, not a repo, for this row — cite the list itself.
    source: "https://ethereum.org/roadmap/pectra/7702/#known-implementations",
  },
  [getAddress("0x17c11FDdADac2b341F2455aFe988fec4c3ba26e3")]: {
    name: "Luganodes Pectra Batch Contract",
    source: "https://github.com/Luganodes/Pectra-Batch-Contract",
  },
};

export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export type DelegationParse =
  | { state: "not-delegated"; delegate: null }
  | { state: "delegated"; delegate: string }
  | { state: "malformed"; delegate: null }
  | { state: "contract"; delegate: null };

/**
 * Parse account code into a delegation state. Pure. The designator rule is
 * exactly the one `authority-watch-core.delegationTarget` already uses:
 * `0xef0100` + 20 bytes, 23 bytes total — anything else is not a delegation.
 */
export function parseDelegation(code: string): DelegationParse {
  if (!code || code === "0x") return { state: "not-delegated", delegate: null };
  const lower = code.toLowerCase();
  if (lower.startsWith("0xef0100")) {
    // "0x" (2) + "ef0100" (6) + address (40) = 48 chars exactly.
    if (lower.length === 48) return { state: "delegated", delegate: getAddress(`0x${lower.slice(8)}`) };
    return { state: "malformed", delegate: null };
  }
  // 0xef is a reserved prefix (EIP-3541): no contract can be deployed with
  // code starting 0xef, so such code is not a valid delegation either.
  if (lower.startsWith("0xef")) return { state: "malformed", delegate: null };
  return { state: "contract", delegate: null };
}

/**
 * True when the account's code is an EIP-7702 delegation designator (or a
 * malformed `0xef`-prefixed blob) rather than contract bytecode. Contract
 * checks must not run on it: it is a 23-byte pointer to the delegate, not
 * the code that executes — scanning it for selectors or reading a solc
 * version from it is nonsense (and `verification-status` would fail it as
 * "unverified source" for an account that is not a contract at all).
 */
export function isDelegationDesignator(code: string): boolean {
  const state = parseDelegation(code).state;
  return state === "delegated" || state === "malformed";
}

export interface ClassifyDelegationInput {
  /** `eth_getCode(target)` — the account's code. */
  code: string;
  /**
   * `eth_getCode(delegate)` on the same chain, or null when the delegate has
   * no code there. Omit (undefined) only when the delegate's code was not
   * fetched — the classifier then reports the delegate as unverified rather
   * than guessing.
   */
  delegateCode?: string | null;
  /**
   * keccak256 of the delegate's runtime code, when known without fetching
   * the code itself (tests). Computed from `delegateCode` when omitted.
   */
  delegateCodehash?: string | null;
  /** override the bundled known list (tests); defaults to KNOWN_DELEGATES. */
  knownDelegates?: Readonly<Record<string, KnownDelegate>>;
  /** override the bundled codehash allowlist (tests); defaults to KNOWN_CODEHASHES. */
  allowlist?: CodehashAllowlist;
}

/** Fold the account code (+ the delegate's code) into a verdict. Pure. */
export function classifyDelegation(input: ClassifyDelegationInput): DelegationVerdict {
  const parsed = parseDelegation(input.code);

  if (parsed.state === "not-delegated") {
    return {
      kind: "not-delegated",
      risk: "info",
      fail: false,
      delegate: null,
      summary: "plain EOA — no EIP-7702 delegation; no contract code runs on this account.",
    };
  }

  if (parsed.state === "contract") {
    return {
      kind: "contract",
      risk: "info",
      fail: false,
      delegate: null,
      summary:
        "target is a contract, not an EOA — EIP-7702 delegation applies to EOAs, so there is nothing to classify here; run `evmsec audit` on it instead.",
    };
  }

  if (parsed.state === "malformed") {
    return {
      kind: "malformed",
      risk: "elevated",
      fail: false,
      delegate: null,
      summary:
        "code starts with the reserved 0xef prefix but is not a valid 23-byte 0xef0100 delegation designator — no real authorization produces this; re-check against a synced node before trusting the account.",
    };
  }

  const delegate = parsed.delegate;
  if (delegate === ZERO_ADDRESS) {
    return {
      kind: "delegated-zero",
      risk: "info",
      fail: false,
      delegate,
      summary:
        "delegation points at the zero address — the revocation pattern. A synced node clears the code to 0x on revocation, so if this persists, re-check the account; no delegate contract can act on it as it stands.",
    };
  }

  if (input.delegateCode === undefined) {
    return {
      kind: "delegated-unknown",
      risk: "critical",
      fail: true,
      delegate,
      summary: `delegated to ${delegate}, and the delegate's code was not fetched — failing closed: an unverified delegate can drain the account. Re-run with the delegate's code readable.`,
    };
  }

  if (input.delegateCode === null || input.delegateCode === "0x") {
    return {
      kind: "delegated-eoa",
      risk: "elevated",
      fail: false,
      delegate,
      summary: `delegated to ${delegate}, which has no code on this chain — nothing executes here, but the delegation is live wherever that address IS a contract (a chain-id-0 authorization applies on every EIP-7702 chain). Check the other chains this account uses.`,
    };
  }

  // Known is codehash-backed, not address-based: the delegate's codehash
  // must match a vetted 7702-delegate entry. The address is a cross-check,
  // not the identity — the same bytecode at a fresh address is still the
  // audited implementation, and the canonical address running different
  // bytecode is a mismatch (critical), not a pass.
  const allowlist = input.allowlist ?? KNOWN_CODEHASHES;
  const delegateCodehash =
    input.delegateCodehash !== undefined
      ? input.delegateCodehash
      : input.delegateCode !== undefined && input.delegateCode !== null
        ? codehashOf(input.delegateCode)
        : null;
  const hashEntry = delegateCodehash ? lookupCodehash(delegateCodehash, allowlist) : null;
  const addressEntry = entryForAddress(delegate, allowlist);
  const known = (input.knownDelegates ?? KNOWN_DELEGATES)[delegate];

  if (hashEntry && hashEntry.kind === "7702-delegate") {
    const via = addressEntry?.codehash === hashEntry.codehash ? "address-and-hash" : "hash-only";
    return {
      kind: "delegated-known",
      risk: "info",
      fail: false,
      delegate,
      knownName: hashEntry.name,
      delegateCodehash: delegateCodehash ?? undefined,
      codehashMatch: via,
      summary:
        via === "address-and-hash"
          ? `delegated to ${hashEntry.name} (${delegate}) — an audited implementation listed by ethereum.org, and its codehash matches the vetted bytecode. Known is not a safety guarantee: confirm this is the implementation your wallet set up, and that it is not an upgradeable proxy whose logic can change.`
          : `delegated to ${delegate} — its codehash matches ${hashEntry.name}, an audited implementation listed by ethereum.org, though the address is not that implementation's canonical deployment (same bytecode, fresh deployment). Known is not a safety guarantee: confirm this is the implementation your wallet set up, and that it is not an upgradeable proxy whose logic can change.`,
    };
  }

  if (known) {
    // The address is a known implementation, but its code is not the vetted
    // bytecode — the canonical address running different code. Fail closed:
    // this is the redeploy attack the codehash primitive exists to catch.
    return {
      kind: "delegated-mismatch",
      risk: "critical",
      fail: true,
      delegate,
      knownName: known.name,
      delegateCodehash: delegateCodehash ?? undefined,
      codehashMatch: "mismatch",
      summary: `delegated to ${delegate} — the address of ${known.name}, an audited implementation listed by ethereum.org, but its codehash ${delegateCodehash} does NOT match the vetted bytecode for it. The canonical address is running different code (redeployed bytecode). Do not trust this delegation: revoke it (authorize the zero address) and move funds to a fresh account.`,
    };
  }

  return {
    kind: "delegated-unknown",
    risk: "critical",
    fail: true,
    delegate,
    delegateCodehash: delegateCodehash ?? undefined,
    codehashMatch: "none",
    summary: `delegated to unknown contract ${delegate} — no audited implementation matches it (neither its address nor its codehash ${delegateCodehash}). A malicious delegate runs every time the account is called or receives ETH and can drain it. If you did not set this up through your wallet, treat the key as exposed: revoke the delegation (authorize the zero address) and move funds to a fresh account.`,
  };
}
