import { runChecks } from "../checks/run.js";
import { delegationCheck } from "../checks/delegation.js";

/**
 * `evmsec delegation-safety <eoa>` — EIP-7702: is this account handing its
 * execution to a contract, and is that contract one anyone vetted?
 *
 * Exit code is non-zero when the account delegates to an unknown contract
 * (critical — it can drain the account), or when the target is a contract
 * rather than an EOA (run `evmsec audit` on contracts instead). A plain EOA
 * and a delegation to an audited known implementation both exit zero.
 */
export function delegationSafety(args: string[]): Promise<void> {
  return runChecks(
    [delegationCheck],
    args,
    "usage: evmsec delegation-safety <address> [--chain ethereum] [--fail-on warning] [--json|--sarif]",
  );
}
