import { Check, CheckContext, CheckReport, report, verdictToSeverity } from "../check.js";
import { codehashOf, lookupCodehash } from "../codehash-core.js";
import { isDelegationDesignator } from "../delegation-core.js";
import { classifyAuthorityDepth } from "../authority-depth-core.js";
import { probeSafeDepth, readRoleGraph, resolveAuthority, resolveSafeSingleton } from "./onchain.js";
import { addressKind, withRetry } from "../lib.js";

/**
 * Authority depth — the two directions `admin-power` does not look:
 *
 *   1. Safe depth: the resolved authority (or the target itself, when it IS
 *      a Safe) may have enabled modules that bypass the threshold, or a
 *      guard that can trap funds. A threshold is meaningless if a module
 *      can execute without it.
 *   2. Privileged-role graph: the target's full AccessControl role set and
 *      holders — a contract can read "Safe 3-of-5" while a MINTER_ROLE EOA
 *      can print supply. Roles are discovered from the well-known labels
 *      plus RoleGranted history.
 *
 * A Safe module or guard reads `elevated` (warning), never critical on its
 * own — evmsec keeps no known-module allowlist, so a module is reported
 * with its address, not vouched for. A role held by an EOA, or with a
 * single member, is `critical` (fail) — a single point of control. The
 * Safe's singleton is also verified against the codehash allowlist: a
 * canonical singleton is named in the evidence, an unknown one reads
 * elevated (the Safe may run a custom or older singleton — verify it
 * against source; it is not condemned, and it does not fail CI on its own).
 */
export const authorityDepthCheck: Check = {
  id: "authority-depth",
  title: "Authority depth",
  applies: (ctx) => ctx.code !== "0x" && !isDelegationDesignator(ctx.code),

  async assess(ctx: CheckContext): Promise<CheckReport> {
    const { provider, target, opts } = ctx;

    // Safe depth: the target itself if it is a Safe, else its resolved authority.
    let safeAddress: string | null = null;
    let depth = await probeSafeDepth(provider, target);
    if (depth) {
      safeAddress = target;
    } else {
      const authority = await resolveAuthority(provider, target);
      if (authority !== null && !/^0x0+$/i.test(authority) && (await addressKind(provider, authority)) === "contract") {
        depth = await probeSafeDepth(provider, authority);
        if (depth) safeAddress = authority;
      }
    }

    // Singleton codehash: what implementation does this Safe actually run?
    // The proxy's slot 0 holds the masterCopy; the singleton's own codehash
    // is checked the same way when the target IS the singleton.
    let singleton: string | null = null;
    let singletonName: string | null = null;
    let singletonUnknown = false;
    if (safeAddress) {
      singleton = await resolveSafeSingleton(provider, safeAddress);
      const implAddress = singleton ?? safeAddress;
      try {
        const implCode = await withRetry(() => provider.getCode(implAddress), { label: "getCode singleton" });
        const entry = implCode === "0x" ? null : lookupCodehash(codehashOf(implCode), opts.allowlist);
        if (entry && entry.kind === "safe-singleton") singletonName = entry.name;
        else singletonUnknown = true;
      } catch {
        singletonUnknown = true;
      }
    }

    const graph = await readRoleGraph(provider, target);

    const verdict = classifyAuthorityDepth({
      safeDepth: depth
        ? {
            isSafe: true,
            modules: depth.modules,
            modulesRead: depth.modulesRead,
            guard: depth.guard,
            guardRead: depth.guardRead,
          }
        : { isSafe: false, modules: [], modulesRead: false, guard: null, guardRead: false },
      roles: graph.roles,
    });

    const evidence: CheckReport["evidence"] = {
      safe: safeAddress ?? "none (neither target nor authority is a Safe)",
      modules: depth ? depth.modules.length : "—",
      guard: depth ? (depth.guard ?? "none") : "—",
      singleton: singletonName ?? singleton ?? "—",
      roles: graph.accessControl ? graph.roles.length : "none detected",
    };

    const notes: string[] = [];
    if (singletonName) notes.push(`singleton is the canonical ${singletonName} (codehash match)`);
    else if (singletonUnknown)
      notes.push(
        `singleton ${singleton ?? safeAddress} codehash is not in the allowlist — this Safe may run a custom or older singleton; verify it against source before trusting it (try \`evmsec codehash ${singleton ?? safeAddress}\`)`,
      );
    if (depth && depth.modules.length > 0)
      for (const m of depth.modules)
        notes.push(`enabled module: ${m} — can execute from the Safe without meeting the threshold`);
    if (depth && depth.guard) notes.push(`guard: ${depth.guard} — runs around every Safe execution`);
    if (depth && !depth.modulesRead)
      notes.push("modules unreadable on this Safe — confirm the module set via the Safe app");
    if (depth && !depth.guardRead) notes.push("guard unreadable on this Safe — confirm via the Safe app");
    if (safeAddress === null)
      notes.push("no Safe found at the target or its resolved authority — module/guard depth does not apply here");
    if (graph.accessControl) {
      for (const r of graph.roles) {
        const name = r.label ?? `role ${r.role.slice(0, 10)}…`;
        if (r.method === "none")
          notes.push(`${name}: holders could not be enumerated — ${r.note ?? "no method worked"}`);
        else if (r.holders.length === 0) notes.push(`${name}: no current holders`);
        else for (const h of r.holders) notes.push(`${name}: ${h.address} (${h.kind})`);
      }
      if (graph.eventsFailed)
        notes.push(
          "RoleGranted history scan failed — roles discovered from events may be incomplete; the well-known roles above were still checked",
        );
    } else {
      notes.push(
        "no AccessControl selectors in bytecode — role graph does not apply; confirm the privileged set against source",
      );
    }

    // An unknown singleton is a warning, never a pass and never a failure:
    // a custom or older singleton is unverified, not condemned.
    let severity = verdictToSeverity(verdict);
    if (singletonUnknown && severity === "ok") severity = "warning";

    return report({
      id: this.id,
      title: this.title,
      severity,
      summary: verdict.summary,
      evidence,
      notes,
    });
  },
};
