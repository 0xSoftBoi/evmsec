import { runChecks } from "../checks/run.js";
import { authorityDepthCheck } from "../checks/authority-depth.js";

/**
 * `evmsec authority-depth <address>` — what `admin-power` does not see:
 * Safe modules/guard (a module bypasses the threshold; a guard can trap
 * funds) and the full privileged-role graph (every AccessControl role and
 * its holders, not just the one resolved authority).
 *
 * Exit code is non-zero when a privileged role is held by an EOA or has a
 * single member (critical — a single point of control). Enabled modules and
 * a guard read elevated (warning) — use `--fail-on warning` to fail CI on
 * them too.
 */
export function authorityDepth(args: string[]): Promise<void> {
  return runChecks(
    [authorityDepthCheck],
    args,
    "usage: evmsec authority-depth <address> [--chain ethereum] [--fail-on warning] [--json|--sarif]",
  );
}
