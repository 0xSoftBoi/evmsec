import { Check, CheckContext, CheckReport, report } from "../check.js";
import { classifyCodehash, codehashOf, isDesignatorCode } from "../codehash-core.js";

/**
 * Codehash allowlist — does this address run vetted bytecode?
 *
 * An address says *where* code was deployed; the codehash (keccak256 of the
 * runtime bytecode, the `extcodehash` value) says *what* the code is. This
 * check asserts the target's codehash matches the bundled allowlist
 * (`data/known-codehashes.ts` — canonical Safe singletons, the Safe proxy,
 * and the six audited EIP-7702 delegates, each verified live on mainnet
 * before bundling), merged with a user file when `--allowlist` is given.
 *
 * Deliberately NOT a member of the `audit` family: `audit` runs on any
 * contract, and "not in a 13-entry allowlist" is the normal state of most
 * contracts — adding it there would turn every audit warning-red for
 * something that is not a finding. This is an assertion command instead:
 * use it where the claim matters ("is this the canonical Safe singleton?",
 * "is this dependency the vetted bytecode?"), where an unknown codehash
 * failing CI is the correct outcome. The wire-ins are where the primitive
 * earns its keep inside the family: `delegation-safety` now backs its
 * known-delegate verdict with a codehash match (and fails on an
 * address-known/codehash-mismatch), and `authority-depth` verifies the
 * Safe singleton's codehash.
 */
export const codehashCheck: Check = {
  id: "codehash",
  title: "Codehash allowlist",
  // Applies to contracts and to 7702 designators (which assess as "skip" —
  // a designator is not bytecode, so there is nothing to match; see below).
  // It does not apply to EOAs (no code): runChecks reports those itself.
  applies: (ctx) => ctx.code !== "0x",

  async assess(ctx: CheckContext): Promise<CheckReport> {
    const { code, opts } = ctx;

    if (isDesignatorCode(code)) {
      return report({
        id: this.id,
        title: this.title,
        severity: "skip",
        summary:
          "code is an EIP-7702 delegation designator, not contract bytecode — a designator's keccak can never match an allowlist entry; run `evmsec delegation-safety` to classify the delegate.",
        evidence: { codehash: codehashOf(code), kind: "designator" },
        notes: [],
      });
    }

    const verdict = classifyCodehash({ code, allowlist: opts.allowlist });

    const evidence: CheckReport["evidence"] = {
      codehash: verdict.codehash,
      kind: verdict.kind,
    };
    if (verdict.entry) {
      evidence.knownAs = verdict.entry.name;
      evidence.referenceAddress = verdict.entry.referenceAddress;
      evidence.verifiedAtBlock = verdict.entry.verifiedAtBlock;
    }

    const notes =
      verdict.kind === "known"
        ? [
            "known is the bytecode, not the configuration — confirm owners, roles, and thresholds against source.",
            `source: ${verdict.entry?.source ?? ""}`,
          ]
        : verdict.kind === "unknown"
          ? [
              "unknown is not proof of malice — it is an unverified assertion. Verify the code against source (or pin it in your own allowlist with --allowlist) before interacting with it.",
            ]
          : [];

    return report({
      id: this.id,
      title: this.title,
      severity: verdict.fail ? "critical" : "ok",
      summary: verdict.summary,
      evidence,
      notes,
    });
  },
};
