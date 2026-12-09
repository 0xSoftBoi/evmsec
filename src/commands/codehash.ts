import { runChecks } from "../checks/run.js";
import { codehashCheck } from "../checks/codehash.js";

/**
 * `evmsec codehash <address>` — does this address run vetted bytecode?
 *
 * Asserts the target's codehash (keccak256 of its runtime bytecode, the
 * `extcodehash` value) matches the bundled allowlist — canonical Safe
 * singletons, the Safe proxy, and the six audited EIP-7702 delegates — or a
 * user-supplied allowlist file (`--allowlist path`, merged over the bundled
 * list; see `codehash-core.ts` for the file shape).
 *
 * Exit code is non-zero when the code is a contract whose codehash is not
 * in the allowlist (critical — the assertion failed). A match exits zero.
 * An EOA has no bytecode to match (exit 1, "no code"), and a 7702
 * designator is skipped with a pointer to `delegation-safety`.
 */
export function codehash(args: string[]): Promise<void> {
  return runChecks(
    [codehashCheck],
    args,
    "usage: evmsec codehash <address> [--chain ethereum] [--allowlist path] [--fail-on warning] [--json|--sarif]",
  );
}
