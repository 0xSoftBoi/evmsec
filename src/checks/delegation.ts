import { Check, CheckContext, CheckReport, Severity, report } from "../check.js";
import { withRetry } from "../lib.js";
import { classifyDelegation, isDelegationDesignator, parseDelegation } from "../delegation-core.js";

/**
 * EIP-7702 delegation safety — is this EOA handing its execution to a
 * contract, and is that contract one anyone vetted? A delegated account runs
 * the delegate's code in its own storage/balance context, so an unknown
 * delegate can drain it the moment it receives funds. The one check in the
 * family that applies to EOAs (no code) rather than contracts.
 */
export const delegationCheck: Check = {
  id: "delegation-safety",
  title: "Delegation safety",
  applies: (ctx) => ctx.code === "0x" || isDelegationDesignator(ctx.code),

  async assess(ctx: CheckContext): Promise<CheckReport> {
    const { provider, code, opts } = ctx;
    const parsed = parseDelegation(code);

    let delegateCode: string | null | undefined;
    if (parsed.state === "delegated" && parsed.delegate !== "0x0000000000000000000000000000000000000000") {
      delegateCode = await withRetry(() => provider.getCode(parsed.delegate), {
        label: `getCode delegate ${parsed.delegate}`,
      });
    }

    const verdict = classifyDelegation({ code, delegateCode, allowlist: opts.allowlist });

    const severity: Severity = verdict.fail ? "critical" : verdict.risk === "elevated" ? "warning" : "ok";

    const evidence: CheckReport["evidence"] = {
      delegated: verdict.delegate !== null,
      delegate: verdict.delegate ?? null,
    };
    if (verdict.knownName) evidence.implementation = verdict.knownName;
    if (verdict.delegateCodehash) evidence.delegateCodehash = verdict.delegateCodehash;
    if (verdict.codehashMatch) evidence.codehashMatch = verdict.codehashMatch;

    const notes = [
      "delegation is per-chain: a chain-id-0 authorization applies on every EIP-7702 chain, so check the other chains this account uses.",
    ];
    if (verdict.kind === "delegated-unknown")
      notes.push(
        "revoke inside your wallet by authorizing the zero address — and if you did not set this delegation up yourself, treat the key as exposed and move funds to a fresh account; removing the delegation alone does not help while an attacker has the key.",
      );
    if (verdict.kind === "delegated-mismatch")
      notes.push(
        "the address is right but the bytecode is not — revoke the delegation (authorize the zero address) and move funds to a fresh account; do not re-delegate to this address until its code matches the vetted implementation again.",
      );
    if (verdict.kind === "delegated-known")
      notes.push(
        "known means audited and named by ethereum.org, with its codehash matching the vetted bytecode — not safe for this account: confirm it is the implementation your wallet set up, and check whether it is an upgradeable proxy.",
      );

    return report({ id: this.id, title: this.title, severity, summary: verdict.summary, evidence, notes });
  },
};
