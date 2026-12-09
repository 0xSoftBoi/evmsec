import { Check, CheckContext, CheckReport, Severity, report } from "../check.js";
import { isDelegationDesignator } from "../delegation-core.js";
import { addressKind } from "../lib.js";
import { classifyAuthority } from "../authority-core.js";
import { probeTimelock, readSafeComposition, resolveAuthority } from "./onchain.js";

/**
 * Not just *who* controls a contract, but *what kind* of authority it is — the
 * factor that sets the blast radius. A 1-of-N "multisig" is one key; a timelock
 * with a zero delay gives no window to react to a malicious upgrade.
 */
export const authorityCheck: Check = {
  id: "admin-power",
  title: "Admin power",
  applies: (ctx) => ctx.code !== "0x" && !isDelegationDesignator(ctx.code),

  async assess(ctx: CheckContext): Promise<CheckReport> {
    const { provider, target, opts } = ctx;
    const authority = await resolveAuthority(provider, target);

    let isZero = false;
    let isEoa: boolean | undefined;
    let safe: { threshold: number; owners: number } | null = null;
    let safeComposition: Awaited<ReturnType<typeof readSafeComposition>> = null;
    let delaySec: number | null = null;
    if (authority !== null) {
      isZero = /^0x0+$/i.test(authority);
      if (!isZero) {
        isEoa = (await addressKind(provider, authority)) === "eoa";
        if (!isEoa) {
          safeComposition = await readSafeComposition(provider, authority);
          if (safeComposition) safe = { threshold: safeComposition.threshold, owners: safeComposition.owners.length };
          else delaySec = await probeTimelock(provider, authority);
        }
      }
    }

    const verdict = classifyAuthority({
      address: authority,
      isZero,
      isEoa,
      safe,
      timelock: delaySec !== null ? { delaySec } : undefined,
      minDelaySec: opts.minDelaySec,
    });

    const evidence: CheckReport["evidence"] = { authority: authority ?? null, kind: verdict.kind };
    if (safe) evidence.multisig = `${safe.threshold}-of-${safe.owners}`;
    if (safeComposition) {
      evidence["safe modules status"] = safeComposition.modulesStatus;
      evidence["enabled safe modules"] =
        safeComposition.modulesStatus === "complete" ? safeComposition.modules.join(", ") || "none" : null;
      evidence["safe guard"] = safeComposition.guard;
      evidence["safe fallback handler"] = safeComposition.fallbackHandler;
      evidence["safe extensions status"] = safeComposition.extensionsStatus;
    }
    if (delaySec !== null) evidence["timelock delay"] = `${delaySec}s`;

    // "unknown" = we could not resolve a controller via the two patterns this
    // check understands (EIP-1967 admin slot, owner()). We fail *closed* — a
    // security tool shouldn't show a green pass for "I couldn't tell who controls
    // this" — but this is explicitly NOT an accusation: the target may be
    // immutable, renounced elsewhere, or governed by a DAO / AccessControl roles /
    // a Compound-style admin() that this check does not resolve. Expect it on
    // many well-run contracts (Curve, Frax, Balancer all land here). Renounced
    // (zero address) is a clean ok.
    const nonzeroSafeExtension =
      safeComposition !== null &&
      ((safeComposition.guard !== null && !/^0x0+$/i.test(safeComposition.guard)) ||
        (safeComposition.fallbackHandler !== null && !/^0x0+$/i.test(safeComposition.fallbackHandler)));
    const safeCompositionIncomplete =
      safeComposition !== null &&
      (safeComposition.modulesStatus !== "complete" || safeComposition.extensionsStatus !== "complete");
    const moduleRisk =
      safeComposition !== null &&
      (safeComposition.modules.length > 0 || safeCompositionIncomplete || nonzeroSafeExtension);
    const severity: Severity = verdict.fail
      ? "critical"
      : verdict.risk === "elevated" || verdict.kind === "unknown" || moduleRisk
        ? "warning"
        : "ok";

    const notes = [
      "confirm the full privileged-role set against source — this resolves at most one controlling authority.",
    ];
    if (safeComposition && safeComposition.modules.length > 0)
      notes.push(
        "enabled Safe modules are independent execution paths that can bypass the owner threshold; review every module and its permissions.",
      );
    if (safeComposition?.guard && !/^0x0+$/i.test(safeComposition.guard))
      notes.push("A Safe guard is configured. Review its source and execution semantics.");
    if (safeComposition?.fallbackHandler && !/^0x0+$/i.test(safeComposition.fallbackHandler))
      notes.push("A Safe fallback handler is configured. Review its source and exposed fallback behavior.");
    if (safeComposition && safeComposition.extensionsStatus !== "complete")
      notes.push(
        "Safe guard/fallback-handler configuration could not be fully read. Missing values are unknown, not evidence that no extension is configured.",
      );
    if (safeComposition && safeComposition.modulesStatus !== "complete")
      notes.push(
        "Safe module enumeration was not complete. The module list is unknown, not empty; do not treat this authority assessment as complete.",
      );
    if (verdict.kind === "unknown")
      notes.push(
        "NOT ASSESSED — no EIP-1967 admin or owner() found. Could be immutable/renounced, or DAO/AccessControl/custom governance this check doesn't resolve. Inspect manually; don't read this as a confirmed risk.",
      );

    return report({ id: this.id, title: this.title, severity, summary: verdict.summary, evidence, notes });
  },
};
