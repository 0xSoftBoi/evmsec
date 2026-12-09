#!/usr/bin/env node
/**
 * evmsec MCP server — exposes the on-chain security checks as Model Context
 * Protocol tools so an AI agent can ask "is this contract safe to interact with?"
 * before signing a transaction, or fold an on-chain-state audit into an agentic
 * workflow. Speaks JSON-RPC over stdio.
 *
 * Run:  evmsec-mcp    (or: node dist/mcp.js)
 * Wire it into a client's mcpServers config as a stdio server.
 *
 * NOTE: stdout is the MCP protocol channel — everything here returns structured
 * results through the SDK; the check path (`assessTarget`) never writes to stdout.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { CHAINS, chain } from "./config.js";
import { CheckOptions, worstSeverity } from "./check.js";
import { getProvider, requireAddress } from "./lib.js";
import { CONTRACT_CHECKS } from "./checks/registry.js";
import { assessTarget } from "./checks/run.js";

const CHAIN_KEYS = Object.keys(CHAINS);

const server = new Server({ name: "evmsec", version: "0.1.0" }, { capabilities: { tools: {} } });

const TOOLS = [
  {
    name: "audit_contract",
    description:
      "Audit a deployed EVM contract's on-chain security posture: source verification, compiler-bug exposure, upgradeability, admin power (who controls it, and is it a single key), mint authority, pause guardian, and freeze/blacklist authority. For an EOA (no code) it reports EIP-7702 delegation safety instead: whether the account delegates execution to a contract and whether that delegate is a known audited implementation. Returns a structured verdict (overall severity + per-check findings). Use before interacting with an unfamiliar token/contract, or to check the contracts a protocol depends on. Reads live chain state; it is a heuristic, not a full audit.",
    inputSchema: {
      type: "object",
      properties: {
        address: { type: "string", description: "The contract address (0x…40 hex)." },
        chain: {
          type: "string",
          enum: CHAIN_KEYS,
          description: `Chain key (default ethereum). One of: ${CHAIN_KEYS.join(", ")}.`,
        },
        checks: {
          type: "array",
          items: { type: "string", enum: CONTRACT_CHECKS.map((check) => check.id) },
          description: "Optional subset of check IDs. Omit to run the complete contract check suite.",
        },
      },
      required: ["address"],
    },
  },
  {
    name: "list_supported_chains",
    description: "List the EVM chains evmsec can audit, with their chain ids.",
    inputSchema: { type: "object", properties: {} },
  },
];

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args = {} } = req.params;
  try {
    if (name === "list_supported_chains") {
      const chains = CHAIN_KEYS.map((k) => ({ chain: k, chainId: CHAINS[k as keyof typeof CHAINS].chainId }));
      return { content: [{ type: "text", text: JSON.stringify({ chains }, null, 2) }], structuredContent: { chains } };
    }

    if (name === "audit_contract") {
      const address = String((args as { address?: unknown }).address ?? "");
      const chainKey = String((args as { chain?: unknown }).chain ?? "ethereum");
      if (!CHAIN_KEYS.includes(chainKey))
        throw new Error(`unknown chain "${chainKey}"; one of: ${CHAIN_KEYS.join(", ")}`);

      const c = chain(chainKey);
      const provider = getProvider(c);
      const target = requireAddress(address);
      const requestedChecks = (args as { checks?: unknown }).checks;
      if (
        requestedChecks !== undefined &&
        (!Array.isArray(requestedChecks) || requestedChecks.some((id) => typeof id !== "string"))
      )
        throw new Error("checks must be an array of check IDs");
      const validIds = new Set(CONTRACT_CHECKS.map((check) => check.id));
      const unknownIds = ((requestedChecks ?? []) as string[]).filter((id) => !validIds.has(id));
      if (unknownIds.length)
        throw new Error("unknown check ID(s): " + unknownIds.join(", ") + "; supported: " + [...validIds].join(", "));
      const selectedChecks = requestedChecks?.length
        ? CONTRACT_CHECKS.filter((check) => (requestedChecks as string[]).includes(check.id))
        : CONTRACT_CHECKS;
      const opts: CheckOptions = { failOn: "critical" };
      const { reports } = await assessTarget(selectedChecks, provider, c, target, opts);

      if (reports.length === 0) {
        const text = JSON.stringify(
          { address: target, chain: c.key, overall: "skip", note: "no code at address (EOA or self-destructed)" },
          null,
          2,
        );
        return {
          content: [{ type: "text", text }],
          structuredContent: {
            address: target,
            chain: c.key,
            overall: "skip",
            findings: [],
            completeness: {
              requestedChecks: selectedChecks.map((check) => check.id),
              completedChecks: [],
              incomplete: false,
            },
            note: "no code at address (EOA or self-destructed)",
          },
        };
      }

      const overall = worstSeverity(reports);
      const result = {
        address: target,
        chain: c.key,
        overall,
        findings: reports.map((r) => ({
          check: r.id,
          severity: r.severity,
          executionError: r.executionError ?? false,
          summary: r.summary,
          evidence: r.evidence,
          notes: r.notes,
        })),
        completeness: {
          requestedChecks: selectedChecks.map((check) => check.id),
          completedChecks: reports.map((report) => report.id),
          incomplete: reports.some((report) => report.executionError === true),
        },
        disclaimer:
          "Heuristic aggregate of on-chain reads, not a substitute for an audit. An on-chain EOA may be backed by off-chain MPC/HSM custody evmsec cannot see.",
      };
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], structuredContent: result };
    }

    throw new Error(`unknown tool: ${name}`);
  } catch (err) {
    return {
      content: [{ type: "text", text: `error: ${err instanceof Error ? err.message : String(err)}` }],
      isError: true,
    };
  }
});

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Log to stderr only — stdout is the protocol channel.
  console.error("evmsec MCP server ready (stdio)");
}

main().catch((err) => {
  console.error(`evmsec MCP fatal: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
##[group]Run npm run format:check
[36;1mnpm run format:check[0m
shell: /usr/bin/bash -e {0}
##[endgroup]

> evmsec@0.1.0 format:check
> prettier --check "src/**/*.ts" "*.{json,md}"

Checking formatting...
All matched files use Prettier code style!
##[group]Run npm run lint
[36;1mnpm run lint[0m
shell: /usr/bin/bash -e {0}
##[endgroup]

> evmsec@0.1.0 lint
> eslint .

##[group]Run npm run typecheck
[36;1mnpm run typecheck[0m
shell: /usr/bin/bash -e {0}
##[endgroup]

> evmsec@0.1.0 typecheck
> tsc --noEmit

##[group]Run npm run validate:registry
[36;1mnpm run validate:registry[0m
shell: /usr/bin/bash -e {0}
##[endgroup]

> evmsec@0.1.0 validate:registry
> tsx scripts/validate-registry.mjs

✓ /home/runner/work/evmsec/evmsec/bridges.json: 11 route(s) valid.
##[group]Run npm run build
[36;1mnpm run build[0m
shell: /usr/bin/bash -e {0}
##[endgroup]

> evmsec@0.1.0 build
> tsc -p tsconfig.build.json

Post job cleanup.
Cache hit occurred on the primary key node-cache-Linux-x64-npm-e8b129bcdbd9a81d46b53929f2e8cc69d4b2a1bcff60bac4af2e3c9cbcb1d6b4, not saving cache.
Post job cleanup.
[command]/usr/bin/git version
git version 2.56.1
Temporarily overriding HOME='/home/runner/work/_temp/6cf27bfc-5ab7-490f-8660-30215fda8ad9' before making global git config changes
Adding repository directory to the temporary git global config as a safe directory
[command]/usr/bin/git config --global --add safe.directory /home/runner/work/evmsec/evmsec
Removing SSH command configuration
[command]/usr/bin/git config --local --name-only --get-regexp core\.sshCommand
[command]/usr/bin/git submodule foreach --recursive sh -c "git config --local --name-only --get-regexp 'core\.sshCommand' && git config --local --unset-all 'core.sshCommand' || :"
Removing HTTP extra header
[command]/usr/bin/git config --local --name-only --get-regexp http\.https\:\/\/github\.com\/\.extraheader
[command]/usr/bin/git submodule foreach --recursive sh -c "git config --local --name-only --get-regexp 'http\.https\:\/\/github\.com\/\.extraheader' && git config --local --unset-all 'http.https://github.com/.extraheader' || :"
Removing includeIf entries pointing to credentials config files
[command]/usr/bin/git config --local --name-only --get-regexp ^includeIf\.gitdir:
includeif.gitdir:/home/runner/work/evmsec/evmsec/.git.path
includeif.gitdir:/home/runner/work/evmsec/evmsec/.git/worktrees/*.path
includeif.gitdir:/github/workspace/.git.path
includeif.gitdir:/github/workspace/.git/worktrees/*.path
[command]/usr/bin/git config --local --get-all includeif.gitdir:/home/runner/work/evmsec/evmsec/.git.path
/home/runner/work/_temp/git-credentials-9514104d-1de6-476f-86d1-87807fcb2378.config
[command]/usr/bin/git config --local --unset includeif.gitdir:/home/runner/work/evmsec/evmsec/.git.path \/home\/runner\/work\/_temp\/git\-credentials\-9514104d\-1de6\-476f\-86d1\-87807fcb2378\.config
[command]/usr/bin/git config --local --get-all includeif.gitdir:/home/runner/work/evmsec/evmsec/.git/worktrees/*.path
/home/runner/work/_temp/git-credentials-9514104d-1de6-476f-86d1-87807fcb2378.config
[command]/usr/bin/git config --local --unset includeif.gitdir:/home/runner/work/evmsec/evmsec/.git/worktrees/*.path \/home\/runner\/work\/_temp\/git\-credentials\-9514104d\-1de6\-476f\-86d1\-87807fcb2378\.config
[command]/usr/bin/git config --local --get-all includeif.gitdir:/github/workspace/.git.path
/github/runner_temp/git-credentials-9514104d-1de6-476f-86d1-87807fcb2378.config
[command]/usr/bin/git config --local --unset includeif.gitdir:/github/workspace/.git.path \/github\/runner_temp\/git\-credentials\-9514104d\-1de6\-476f\-86d1\-87807fcb2378\.config
[command]/usr/bin/git config --local --get-all includeif.gitdir:/github/workspace/.git/worktrees/*.path
/github/runner_temp/git-credentials-9514104d-1de6-476f-86d1-87807fcb2378.config
[command]/usr/bin/git config --local --unset includeif.gitdir:/github/workspace/.git/worktrees/*.path \/github\/runner_temp\/git\-credentials\-9514104d\-1de6\-476f\-86d1\-87807fcb2378\.config
[command]/usr/bin/git submodule foreach --recursive git config --local --show-origin --name-only --get-regexp remote.origin.url
Removing credentials config '/home/runner/work/_temp/git-credentials-9514104d-1de6-476f-86d1-87807fcb2378.config'
Cleaning up orphan processes
