import { getAddress } from "ethers";

/**
 * Authority depth — pure logic, no network.
 *
 * `admin-power` answers "what kind of authority controls this contract" —
 * an EOA, a Safe with a threshold, a timelock. That verdict is incomplete in
 * two directions, and both are the kind of thing that has actually drained
 * protocols:
 *
 *   1. **Safe depth.** A Safe's threshold is meaningless if an enabled module
 *      can execute transactions from the Safe without meeting it
 *      (`execTransactionFromModule` — no signatures, no threshold). A module
 *      is a back door around the m-of-n, by design. A guard is subtler: it
 *      runs `checkTransaction` / `checkAfterExecution` around every Safe
 *      execution, so a malicious (or buggy) guard can trap funds by reverting
 *      every transaction, and a guard that was swapped in silently is a
 *      privileged change the threshold never sees.
 *   2. **Privileged-role graph.** Many contracts gate power through
 *      OpenZeppelin AccessControl roles, not through a single `owner()`.
 *      `admin-power` resolves at most one authority; a token can read "Safe
 *      3-of-5" while a `MINTER_ROLE` EOA can print unbacked supply. The graph
 *      enumerates every role the contract actually uses and its holders.
 *
 * It never asserts "safe" from bytecode or a single read:
 *
 *   - Safe modules: any enabled module is `elevated` — a module bypasses the
 *     threshold by construction, and evmsec keeps **no known-module
 *     allowlist**, so an unknown module is reported as elevated with its
 *     address, not vouched for and not condemned as a drainer. (A module
 *     allowlist would need the same primary-source discipline as the
 *     delegation known list: a canonical Safe module set verified live. No
 *     such list was bundled — see docs/IMPROVEMENTS.md.)
 *   - Safe guard: a non-zero guard is `elevated` — it can block executions.
 *     A guard read that fails (pre-1.3 Safes have no `getGuard`) reads
 *     `unknown`, not "no guard".
 *   - Roles: a role held by an EOA, or a role with a single member, is
 *     `critical` (fail) — a single point of control, the same rule
 *     `admin-power` applies to a 1-of-N Safe. A role whose holders could not
 *     be enumerated is `elevated` — unknown holders are not a pass. Roles
 *     with several contract holders are `elevated`: verify each holder is a
 *     timelock/multisig. A role with no current holders is `info` (nobody
 *     can act through it right now, though an admin could grant it).
 *   - Role labels are best-effort: a role hash is matched against the
 *     well-known OZ labels (`MINTER_ROLE`, …) by re-deriving the hash, and
 *     roles discovered from `RoleGranted` history carry no label at all —
 *     the hash is the identifier, and the label is only a convenience.
 *     A label match does not prove the role does what its name suggests;
 *     confirm against source.
 */

export type DepthRisk = "critical" | "elevated" | "info";

export interface RoleHolderInfo {
  address: string;
  kind: "eoa" | "contract" | "renounced" | "unknown";
}

export interface RoleEntry {
  /** the role's bytes32 identifier. */
  role: string;
  /** well-known label when the hash matches one (e.g. "MINTER_ROLE"), else null. */
  label: string | null;
  holders: RoleHolderInfo[];
  /** how the holders were found — enumerable (reliable), events (best-effort), or none. */
  method: "enumerable" | "events" | "none";
  note?: string;
}

export interface SafeDepthInput {
  /** false when the address under inspection is not a Safe at all. */
  isSafe: boolean;
  /** enabled module addresses (EIP-55). */
  modules: string[];
  /** true when getModulesPaginated answered (false = old Safe, unreadable). */
  modulesRead: boolean;
  /** the guard address, or null when there is none / it could not be read. */
  guard: string | null;
  /** true when getGuard answered (false = pre-1.3 Safe, unreadable). */
  guardRead: boolean;
}

export interface SafeDepthVerdict {
  risk: DepthRisk;
  /** modules are elevated, never a CI failure on their own — see the header. */
  fail: boolean;
  summary: string;
}

export interface RoleGraphVerdict {
  risk: DepthRisk;
  /** true when CI should fail: an EOA holds a privileged role, or a role has a single member. */
  fail: boolean;
  summary: string;
}

export interface AuthorityDepthVerdict {
  safeDepth: SafeDepthVerdict | null;
  roleGraph: RoleGraphVerdict;
  risk: DepthRisk;
  fail: boolean;
  summary: string;
}

export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/** Fold Safe module/guard reads into a verdict. Pure. */
export function classifySafeDepth(input: SafeDepthInput): SafeDepthVerdict | null {
  if (!input.isSafe) return null;

  const parts: string[] = [];
  let risk: DepthRisk = "info";

  if (!input.modulesRead) {
    risk = "elevated";
    parts.push(
      "could not read the enabled modules (this Safe may predate getModulesPaginated) — a module executes from the Safe without meeting the threshold, so an unreadable module set is not a clean bill of health; confirm via the Safe app.",
    );
  } else if (input.modules.length > 0) {
    risk = "elevated";
    const addrs = input.modules.map((m) => getAddress(m)).join(", ");
    parts.push(
      `${input.modules.length} enabled module(s) (${addrs}) — each can execute transactions from the Safe without meeting the threshold, bypassing the m-of-n by design. Verify each module against source; evmsec keeps no known-module allowlist, so none of them is vouched for.`,
    );
  } else {
    parts.push("no enabled modules.");
  }

  if (!input.guardRead) {
    risk = "elevated";
    parts.push(
      "could not read the guard (getGuard and the guard storage slot both failed) — a guard runs around every execution and a malicious one can trap funds; confirm via the Safe app.",
    );
  } else if (input.guard !== null && getAddress(input.guard) !== getAddress(ZERO_ADDRESS)) {
    risk = "elevated";
    parts.push(
      `guard set to ${getAddress(input.guard)} — it runs checkTransaction/checkAfterExecution around every Safe execution and can block transactions; verify it is the expected guard and that it cannot trap funds.`,
    );
  } else {
    parts.push("no guard set.");
  }

  return { risk, fail: false, summary: parts.join(" ") };
}

/** Fold an enumerated role graph into a verdict. Pure. */
export function classifyRoleGraph(roles: RoleEntry[]): RoleGraphVerdict {
  if (roles.length === 0) {
    return {
      risk: "info",
      fail: false,
      summary:
        "no AccessControl roles detected — no RoleGranted history and no known-role holders. The target may use Ownable or custom governance instead; confirm the privileged set against source.",
    };
  }

  const labelOf = (r: RoleEntry): string => r.label ?? `role ${r.role.slice(0, 10)}…`;
  const critical: string[] = [];
  const unenumerable: string[] = [];
  const multiContract: string[] = [];
  const empty: string[] = [];

  for (const r of roles) {
    const name = labelOf(r);
    if (r.method === "none") {
      unenumerable.push(name);
      continue;
    }
    if (r.holders.length === 0) {
      empty.push(name);
      continue;
    }
    const eoaHolders = r.holders.filter((h) => h.kind === "eoa");
    if (eoaHolders.length > 0) {
      critical.push(
        `${name} is held by ${eoaHolders.length} EOA(s) (${eoaHolders.map((h) => h.address).join(", ")}) — a single key holds this privilege`,
      );
      continue;
    }
    if (r.holders.length === 1) {
      critical.push(
        `${name} has a single member (${r.holders[0].address}, ${r.holders[0].kind}) — one address holds this privilege`,
      );
      continue;
    }
    multiContract.push(`${name} (${r.holders.length} holders, all contracts)`);
  }

  if (critical.length > 0) {
    return {
      risk: "critical",
      fail: true,
      summary: `${roles.length} privileged role(s) enumerated. ${critical.join("; ")}.`,
    };
  }

  // The summary stays a summary: per-role detail lives in the notes, not here.
  const parts: string[] = [`${roles.length} privileged role(s) enumerated.`];
  if (unenumerable.length > 0)
    parts.push(
      `${unenumerable.length} could not be enumerated (${unenumerable.join(", ")}) — unknown holders are not a pass; see the notes.`,
    );
  if (multiContract.length > 0)
    parts.push(
      `${multiContract.join("; ")} — verify each holder is a timelock/multisig (try \`evmsec admin-power <holder>\`).`,
    );
  if (empty.length > 0)
    parts.push(
      `${empty.join(", ")}: no current holders — nobody can act through ${empty.length === 1 ? "it" : "them"} right now (an admin could grant the role).`,
    );
  return {
    risk: unenumerable.length > 0 || multiContract.length > 0 ? "elevated" : "info",
    fail: false,
    summary: parts.join(" "),
  };
}

/** Combine the Safe-depth and role-graph verdicts. Pure. */
export function classifyAuthorityDepth(input: {
  safeDepth: SafeDepthInput;
  roles: RoleEntry[];
}): AuthorityDepthVerdict {
  const safeDepth = classifySafeDepth(input.safeDepth);
  const roleGraph = classifyRoleGraph(input.roles);

  const risk: DepthRisk =
    roleGraph.risk === "critical" || safeDepth?.risk === "critical"
      ? "critical"
      : roleGraph.risk === "elevated" || safeDepth?.risk === "elevated"
        ? "elevated"
        : "info";
  const fail = roleGraph.fail || safeDepth?.fail === true;

  const summary = [safeDepth?.summary, roleGraph.summary].filter(Boolean).join(" ");

  return { safeDepth, roleGraph, risk, fail, summary };
}
