#!/usr/bin/env node
import { solvency } from "./commands/solvency.js";
import { upgradeability } from "./commands/upgradeability.js";
import { settlement } from "./commands/settlement.js";
import { pqReadiness } from "./commands/pq-readiness.js";
import { mintAuthority } from "./commands/mint-authority.js";
import { pauseGuardian } from "./commands/pause-guardian.js";
import { messageProof } from "./commands/message-proof.js";
import { adminPower } from "./commands/admin-power.js";
import { authorityDepth } from "./commands/authority-depth.js";
import { oracleHygiene } from "./commands/oracle-hygiene.js";
import { compilerBugs } from "./commands/compiler-bugs.js";
import { verificationStatus } from "./commands/verification-status.js";
import { freezeAuthority } from "./commands/freeze-authority.js";
import { audit } from "./commands/audit.js";
import { auditBridge } from "./commands/audit-bridge.js";
import { authority } from "./commands/authority.js";
import { delegationSafety } from "./commands/delegation-safety.js";
import { codehash } from "./commands/codehash.js";
import { mintTripwire } from "./commands/mint-tripwire.js";
import { deps } from "./commands/deps.js";
import { serve } from "./commands/serve.js";

const COMMANDS: Record<string, (args: string[]) => Promise<void>> = {
  audit,
  "audit-bridge": auditBridge,
  authority,
  "delegation-safety": delegationSafety,
  codehash,
  deps,
  solvency,
  upgradeability,
  "admin-power": adminPower,
  "authority-depth": authorityDepth,
  "oracle-hygiene": oracleHygiene,
  "compiler-bugs": compilerBugs,
  "verification-status": verificationStatus,
  settlement,
  "pq-readiness": pqReadiness,
  "mint-authority": mintAuthority,
  "mint-tripwire": mintTripwire,
  "pause-guardian": pauseGuardian,
  "freeze-authority": freezeAuthority,
  "message-proof": messageProof,
  serve,
};

const HELP = `evmsec — a security CLI for EVM chains

usage: evmsec <command> [args]

commands:
  audit <address>               run every applicable check on a contract and
                                  print one report card (non-zero if any fails)
  audit-bridge <route-id>       one report card for a whole bridge route:
                                  solvency + every contract check on each escrow
                                  and the wrapped token (non-zero if any fails)
  authority <snapshot|          signer-set drift monitoring: snapshot a Safe /
  check|watch>                   timelock / authority into a baseline file,
                                 then check (CI) or watch (alert on any drift)
  delegation-safety <eoa>       EIP-7702: is this account handing execution
                                  to a contract, and is that contract vetted?
                                  (non-zero if delegated to an unknown contract)
  codehash <address>            does this address run vetted bytecode? asserts
                                  its codehash matches the allowlist (canonical
                                  Safe singletons, the Safe proxy, the six
                                  audited 7702 delegates) or --allowlist file
                                  (non-zero if the codehash is not listed)
  deps [manifest]               audit your on-chain dependencies (the external
                                  contracts you trust) from a deps.json manifest
  solvency <route-id|--all>     is a lock-and-mint bridge fully backed?
                                  (locked collateral ≥ wrapped supply minted)
  serve                         the Watchtower: live dashboard + REST/SSE API +
                                  monitor over the route registry (see docs/)
  upgradeability <address>      EIP-1967 proxy check: upgradeable? who controls it?
  admin-power <address>         who controls it — EOA / Safe (m-of-n) / timelock?
                                  (classifies the proxy admin or owner; delay-aware)
  authority-depth <address>     what admin-power can't see: Safe modules/guard
                                  (a module bypasses the threshold) and the full
                                  privileged-role graph (every AccessControl role)
  mint-authority <token>        can the wrapped supply be inflated, and by whom?
                                  (mint entrypoints + owner/MINTER_ROLE + cap)
  mint-tripwire <token>         push-based unauthorized-mint detection: scan
                                  Transfer-from-zero events (or --watch them)
                                  and classify each mint against the authorized
                                  minters — unauthorized or past-cap is critical
  pause-guardian <token>        can transfers be frozen, are they now, and who
                                  holds the pause key? (owner/PAUSER_ROLE)
  freeze-authority <token>      can an individual holder be frozen/seized, and
                                  who holds that power? (blacklist/blacklister)
  oracle-hygiene <feed>         is this price feed fresh & safe to read now?
                                  (staleness vs heartbeat, zero answer, L2 sequencer,
                                  oracle count / single-source, 2nd-feed deviation)
  compiler-bugs <address>       was it built with a solc version that has a
                                  known compiler bug? (reads version from metadata)
  verification-status <addr>    is this contract's source verified? (Sourcify,
                                  Etherscan fallback with --etherscan-api-key)
  settlement                    did a cross-chain intent actually get filled?
                                  (--protocol erc7683 --intent-tx --fill-tx)
  message-proof <--layer>       was a cross-chain message validly attested?
                                  (Wormhole VAA / Hyperlane delivered)
  pq-readiness <address>        is this verifier post-quantum ready, or
                                  Shor-breakable? (ECDSA/BLS vs ML-DSA/lattice)

solvency flags:
  --all                         check every route in the registry
  --since <block|date>          forensic: binary-search history for the block
                                  where backing first broke (needs archive RPC)
  --watch                       poll continuously; alert once per breach transition
  --interval <sec>              --watch poll interval (default 60)
  --webhook <url>               --watch: POST a JSON alert on each transition
  --delta <pp>                  --watch: also alert on a sudden backing drop (points)
  --min-ratio <pct>             alert threshold (default 100)
  --json                        machine-readable output (for CI / monitoring)
  ad-hoc:  --lock-chain <c> --escrow 0x.. --token 0x.. --mint-chain <c> --minted 0x..
  (a route's lock may be an array of legs — multi-asset escrows are summed)

global:
  --chain, -c <key>             ethereum, base, arbitrum, optimism, polygon, sepolia, base-sepolia

exit code is non-zero when a bridge is undercollateralized — drop it in a cron.

serve flags:
  --port <n> --host <ip>        default 8787 on 127.0.0.1 (loopback)
  --interval <sec>              sweep cadence (default 60)
  --data-dir <path>             persistence dir (default .evmsec-serve)
  --token <secret>              bearer token for writes (or EVMSEC_TOKEN);
                                  required for writes when exposed off-loopback
  --webhook <url>               POST breach/recovery alerts (same schema as --watch)

examples:
  evmsec audit 0xContract --chain ethereum         # one report card, every check
  evmsec serve --port 8787                         # live dashboard at http://127.0.0.1:8787
  evmsec deps deps.json --fail-on warning          # audit your on-chain dependencies
  evmsec solvency --all
  evmsec solvency my-route --since 2024-01-01      # when did backing break?
  evmsec solvency --lock-chain ethereum --escrow 0xEsc --token 0xUSDC \\
                  --mint-chain polygon --minted 0xWrapped --json
  evmsec upgradeability 0xToken --chain base
  evmsec admin-power 0xProxy --chain ethereum --min-delay 48
  evmsec authority-depth 0xContract --chain ethereum --json
  evmsec mint-authority 0xWrappedToken --chain polygon --json
  evmsec mint-tripwire 0xWrappedToken --chain polygon --scan-blocks 1000
  evmsec mint-tripwire 0xWrappedToken --watch --interval 60 --webhook https://…
  evmsec pause-guardian 0xWrappedToken --chain polygon
  evmsec freeze-authority 0xUSDC --chain ethereum
  evmsec oracle-hygiene 0xFeed --chain ethereum --heartbeat 3600
  evmsec oracle-hygiene 0xFeed --chain arbitrum --sequencer 0xSeqUptimeFeed
  evmsec oracle-hygiene 0xFeed --chain ethereum --compare 0xSecondFeed --max-deviation-pct 2
  evmsec compiler-bugs 0xContract --chain ethereum --json
  evmsec verification-status 0xContract --chain ethereum
    # ETHERSCAN_API_KEY in env enables the Etherscan fallback; prefer the
    # env var over --etherscan-api-key, which exposes the key in shell
    # history, the process list, and npm logs
  evmsec message-proof --layer hyperlane --chain base --id 0xMessageId
  evmsec message-proof --layer wormhole --chain ethereum --vaa 0x01000000... --json
  evmsec settlement --source-chain ethereum --intent-tx 0xOpen \\
                    --fill-tx 0xFill
  evmsec pq-readiness 0xVerifier --chain ethereum --json
  evmsec delegation-safety 0xEOA --chain ethereum --json
  evmsec codehash 0xContract --chain ethereum [--allowlist known.json]
`;

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);

  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    console.log(HELP);
    return;
  }

  const handler = COMMANDS[cmd];
  if (!handler) {
    console.error(`unknown command: ${cmd}\n`);
    console.log(HELP);
    process.exitCode = 1;
    return;
  }

  await handler(args);
}

main().catch((err) => {
  console.error(`error: ${err instanceof Error ? err.message : err}`);
  process.exitCode = 1;
});
