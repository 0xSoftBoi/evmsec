# evmsec — research-grounded improvement plan

This document captures the plan that came out of researching the on-chain
security tooling landscape (Hexagate, Hypernative, Forta, Blockaid, BlockSec
Phalcon, OpenZeppelin Defender/Monitor, Tenderly) and the recurring findings in
2024–2026 incidents and auditor checklists. It records **where evmsec fits**,
**what's worth building next** (and why each is in scope), and **the debt to pay
down**. It is deliberately honest about scope — evmsec asserts only what it can
read on-chain.

## Where evmsec fits

Security signals split into four lanes:

1. **On-chain-readable invariants** — state and bytecode you can verify with
   plain RPC calls and a clear rule (is this bridge backed? is the admin a single
   key? is this oracle stale?). Deterministic, explainable, no dataset required.
2. **ML / anomaly detection** — statistical models over historical activity
   (Forta bots, Hexagate, Hypernative).
3. **Mempool / pre-sign simulation** — intercept a tx before it lands
   (Blockaid, Tenderly, transaction firewalls).
4. **Off-chain indexer / dataset** — label feeds, sanctions lists, fund-flow
   graphs.

**evmsec's lane is (1), and only (1).** That's the strategic wedge: a
lightweight, self-hosted, dependency-light CLI that emits an opinionated verdict
and a **non-zero exit code**, so it drops into CI and cron next to your tests —
not a SaaS dashboard, not a model you have to trust, not a service that sees your
traffic. The closed platforms own lanes 2–4; nobody owns "the `shellcheck` /
`npm audit` of on-chain security." That's the gap.

This positioning also dictates what we _don't_ build: anything that needs a
trained model, a proprietary dataset, or privileged mempool access is out of
lane. Every check below is a pure rule over public on-chain reads.

(Timely tailwind: **OpenZeppelin Defender's monitoring is shutting down July 1, 2026.** Self-hosted, code-defined alternatives have a real moment.)

## The check gaps worth filling

Each is on-chain-readable, maps to a recurring real-world failure, and follows
the existing pure-core + thin-command architecture (`*-core.ts` unit-tested
offline; `commands/*.ts` does I/O and exits non-zero on a failing verdict).

### Shipped

- **`admin-power`** — classifies the controlling authority (EOA / Safe m-of-n /
  timelock / unrecognized contract / renounced) and flags single-key control.
  Closes the "who, and how dangerous" half of the centralization question that
  `upgradeability` only half-answered. See `authority-core.ts`.
- **`oracle-hygiene`** — reads a Chainlink-style `latestRoundData()` and flags
  staleness past the heartbeat, a zero/negative answer, an incomplete or
  carried-over round, and (on L2s, via `--sequencer`) a down/just-restarted
  sequencer. ✅ **Single-source detection + deviation check shipped:**
  the oracle count is resolved via `aggregator()` then `getTransmitters()`
  (OCR2) or `oracleCount()` (Flux), fewer than `--min-oracles` (default 2)
  is critical, an unreadable count is unknown (never clean), and
  `--compare` flags a disagreement past `--max-deviation-pct` (default 2%)
  against a second feed for the same asset. See `oracle-core.ts`.
  _Still open:_ live verification of the Flux `oracleCount()` path (every
  main feed probed is OCR2 — ETH/USD and BTC/USD 31 transmitters, USDC/USD
  16 — so the Flux branch is covered by offline tests only).
- **`compiler-bugs`** — extracts the exact solc version from the bytecode's CBOR
  metadata trailer and matches it against the Solidity team's bundled
  `bugs.json` / `bugs_by_version.json` (regenerated with `npm run gen:solc-bugs`).
  Fails CI on an unconditional high-severity bug; condition-gated bugs surface
  their conditions and read elevated. See `compiler-core.ts`, `data/solc-bugs.ts`.
- **`verification-status`** — queries Sourcify v2 and classifies the result as an
  exact match, a partial match, or unverified (fails CI); an unreachable provider
  reads `unknown` rather than failing. See `verification-core.ts`. ✅ **Etherscan
  V2 fallback shipped:** when Sourcify has no match, `getsourcecode` on the
  unified `api.etherscan.io/v2/api` endpoint (with the run's `chainid`) can
  still rescue the contract as `verified` — never "exact", since Etherscan
  doesn't make Sourcify's metadata-match distinction. Key via
  `--etherscan-api-key` (wins) or `ETHERSCAN_API_KEY`; with no key the
  fallback is skipped with a note, and an Etherscan error (`status: "0"` —
  invalid key, rate limit, unsupported chain) reads `unreachable`, never
  "unverified". _Still open:_ a keyed live run of the Etherscan-verified
  path (no key was available when this shipped — the keyed path is covered
  by offline mocked-`fetch` tests, and the auth-failure→unknown mapping was
  verified live against the real endpoint with a deliberately invalid key).
- **`mint-tripwire`** — push-based unauthorized-mint detection (research
  report P2): scans `Transfer`-from-zero events over a bounded window
  (chunked for `getLogs` caps) and classifies each mint against the
  authorized minters (owner / `MINTER_ROLE` holders / `masterMinter`, plus
  operator-declared `--minter`); an unauthorized mint or a mint past the
  supply cap is critical, an unconfirmable mint is a warning that still
  trips the wire. `--watch` re-scans from the last checked block and alerts
  once per mint. See `mint-tripwire-core.ts`, `commands/mint-tripwire.ts`.
  Honest limits: logs alone cannot see the internal call chain, so the
  minter is judged from the tx sender/target endpoints; a mint by a stolen
  authorized key is indistinguishable from a legitimate one (the size
  thresholds `--max-mint` / `--max-mint-pct` are the answer to that case);
  FiatToken individual minters are not enumerable on-chain; and the HTTP
  RPC has no log subscription, so `--watch` is a log-scan loop, not a
  websocket push. Live-validated 2026-12-09 against USDC on mainnet (223
  mints in 200 blocks; `--minter` re-classified 117 as authorized).

### Next (priority order)

1. **Authority depth** — ✅ **shipped** as `authority-depth <address>` (also
   a member of the `audit` family). Safe module/guard introspection (an
   enabled module or a malicious guard is a back door around the threshold)
   and a **full privileged-role graph** (every AccessControl role — the
   well-known labels plus roles discovered from `RoleGranted` history — and
   its members, not just the proxy admin). See `authority-depth-core.ts`,
   `checks/authority-depth.ts`, `commands/authority-depth.ts`. Modules and
   guards read `elevated` (warning); an EOA holder of a role, or a role with
   a single member, is `critical` and fails CI. Two honest limits: **no
   known-module allowlist is bundled** (an unknown module is reported
   elevated with its address, not vouched for — an allowlist needs the same
   primary-source discipline as the delegation known list); and on the
   default public RPC, plain (non-enumerable) AccessControl role graphs
   cannot be enumerated — archive `eth_getLogs` is refused there, so roles
   read unenumerable (warning) with a short note, and an archive/indexer RPC
   is needed for the full graph. Live-validated 2026-12-09: Ethena's former
   admin Safe (`0x3B0AAf…`) reads 0 modules with a guard set
   (`0x74abe780…` — found only via the guard storage slot, because Safe
   v1.3.0's `getGuard` is internal); Ethena's current admin is a 24h
   timelock whose roles are unenumerable on the public RPC. A Safe with an
   enabled module and a fully enumerated plain-AccessControl role graph were
   not found live for an end-to-end run — both paths are covered by offline
   tests.

2. **`delegation-safety <eoa>`** (EIP-7702) — ✅ **shipped.** `pq-readiness`
   already detects the `0xef0100` delegation prefix; this resolves the
   **delegate target** and classifies it (see `delegation-core.ts`,
   `checks/delegation.ts`, `commands/delegation-safety.ts`):
   not-delegated (plain EOA, ok), delegated to a **known** audited
   implementation (ok — six addresses from ethereum.org's Pectra EIP-7702
   guidelines, each verified live to hold code on mainnet before bundling),
   delegated to an **unknown** contract (critical, fails closed), delegated
   to an address with no code on this chain (warning — the delegation may be
   live on another chain), or a malformed `0xef` designator (warning). It is
   also a member of the `audit` family: on an EOA it is the only report, and
   the contract checks no longer run against a 23-byte designator (it is a
   pointer, not bytecode — previously `audit` on a delegated EOA misread it
   as an unverified contract). _Still open:_ **no denylist is bundled** —
   the Oct 2026 research report's proposed headline entry conflicts with the
   primary source (the address it names as an Inferno drainer is the address
   ethereum.org lists as MetaMask's audited delegation framework), so a
   denylist ships only when an entry is verified against a non-conflicting
   primary source. "Known" is now codehash-backed (item 4, shipped
   2026-12-09): the delegate's codehash must match the bundled allowlist
   entry, an address-known/codehash-mismatch is critical, and the same
   bytecode at a fresh address is known by hash.

3. **Drift / baseline track** — ✅ **shipped** as the `authority` track
   (snapshot/check/watch, see `authority-watch-core.ts` + `drift-core.ts`,
   `commands/authority.ts`). It snapshots a contract's security-relevant
   state to a committed baseline file and **diffs on each run**, failing CI
   on unexpected drift — the cron-native complement to `solvency --watch`.
   Snapshots record kind, codehash, block number, native balance, Safe
   owners/threshold/modules/**guard**, timelock delay, and 7702 delegation;
   with `--roles`, a fingerprint of the privileged-role graph. It includes
   the **balance-drain tripwire** (a native-balance drop trips only past an
   operator-supplied threshold — default ≥10%, optionally also an absolute
   wei floor, both must hold; see `drift-core.ts`) and the
   **bytecode-immutability** assertion (any codehash change fails, labelled
   as such in the output). Re-baselining is deliberate only:
   `check --update-baseline` prints the drift it accepts, rewrites the
   file, and exits 0 — never automatic. Three honest limits: guardian/
   validator sets have no single on-chain getter shared across bridges, so
   no guardian probe is invented — a guardian-set change surfaces through
   the authority it guards (owners/threshold/role fingerprint), and
   `authority-depth` covers the role graph in full; the role fingerprint
   needs archive `eth_getLogs`, so it is opt-in and an uncaptured
   fingerprint is never diffed; and the tripwire watches the _native_
   balance — a token (escrow) balance is `solvency`'s job, not this one.
   Live-validated 2026-12-09 (block 26,593,656): Ethena's former admin Safe
   (`0x3B0AAf…`, 5-of-10, guard `0x74abe780…`) and Ethena's 24h timelock
   snapshot and check clean (exit 0); tampered baselines fail with exit 1
   for a 90% balance drop, a changed codehash, and a changed guard; and
   `--update-baseline` accepts a reviewed drift and re-checks clean. A
   fully-enumerated live role-graph fingerprint was not validated
   end-to-end (archive `eth_getLogs` refused on the public RPC) — covered
   by offline tests.

4. **codehash exact-match allowlist** — ✅ **shipped** as `codehash
   <address>` (see `codehash-core.ts`, `checks/codehash.ts`,
   `commands/codehash.ts`, `data/known-codehashes.ts`): a shared primitive
   asserting a contract's `extcodehash` (keccak256 of runtime code) matches a
   known-good value. The bundled allowlist has 13 entries — canonical Safe
   singletons (v1.0.0, v1.2.0, v1.3.0, v1.3.0 L2, v1.4.1, v1.4.1 L2), the
   Safe proxy (masterCopy v1.3.0), and the six audited EIP-7702 delegates —
   each codehash read live from its reference address on mainnet (blocks
   26,594,188 / 26,594,194, 2026-12-09) before bundling, with the reference
   address's primary source cited per entry. A user file (`--allowlist`,
   parsed by `parseAllowlistFile`, merged over the bundle) pins a team's own
   known bytecode. It is deliberately NOT an `audit`-family check — "not in
   a 13-entry allowlist" is the normal state of most contracts — but it
   backs two verdicts that matter: `delegation-safety`'s known verdict is
   now codehash-backed (an address-known/codehash-mismatch is critical — the
   redeploy attack the primitive exists to catch; a same-bytecode fresh
   deployment is known by hash), and `authority-depth` verifies the Safe
   singleton's codehash (resolved via the proxy's slot-0 masterCopy;
   canonical singleton named, unknown reads elevated). EOAs have no code to
   match (exit 1) and 7702 designators are skipped with a pointer to
   `delegation-safety`. Live-validated 2026-12-09: v1.3.0 singleton and
   Ethena's former admin Safe proxy read known (exit 0); USDC's proxy reads
   unknown (exit 1) and known again via a user allowlist; vitalik.eth's
   delegate codehash matches Ambire (`address-and-hash`). Honest limits: no
   v1.4.1 Safe proxy entry was verified (no known v1.4.1 proxy address was
   available to read live — recorded as a gap, not bundled from derivation);
   the bundled list is mainnet-verified bytecode, so the same bytecode on
   another chain matches by hash, but each entry's live check ran on
   mainnet — the chain is stated in the output.

## Distribution

The checks only matter if they're trivial to run:

- ✅ **Check framework** — _shipped._ The contract-audit checks are unified behind
  one `Check` contract over a shared context (`src/check.ts`, `src/checks/`):
  bytecode is fetched once and reused, each check returns a structured
  `CheckReport`, and a single runner renders human / JSON / SARIF. This removed
  the per-command duplication and the `audit` `process.exitCode` hack.
- ✅ **`evmsec audit <address>`** — _shipped._ Runs the whole contract-audit family
  over the shared context and prints one severity-ranked report card; `--fail-on`
  controls the exit threshold. See `commands/audit.ts`, `checks/registry.ts`.
- ✅ **SARIF output** — _shipped._ Every contract-audit command takes `--sarif`
  (SARIF 2.1.0), so findings surface as GitHub code-scanning alerts. README has a
  workflow that uploads it.
- ✅ **GitHub Action** — _shipped._ A composite `action.yml` runs any evmsec
  command via an `args` input and builds from its own checkout, so it works
  without an npm release (`uses: 0xSoftBoi/evmsec@main`). A failing check fails
  the job; README documents a ready-to-paste workflow.
- **Publish to npm** (`npx evmsec ...`) — the build already compiles to `dist/`
  with a `bin`; this is an external publish step (needs npm auth / a release tag).
- **Docker image** — for cron / non-Node environments.
- **Seed `bridges.json`** with several real, source-cited verified routes.

## Validation debt

The pure cores are unit-tested offline; the `getLogs`-bound and live-call paths
are not covered in CI (the sandboxed environment restricts `eth_getLogs` and some
public RPCs are flaky). To pay down:

- ✅ **Incident fixtures** — _shipped for the contract-audit family._ A
  record/replay harness (`src/testing/replay-provider.ts`,
  `scripts/capture-fixtures.ts`) captures the real on-chain reads for named
  mainnet contracts and replays them offline through the real assessors
  (`src/incident-fixtures.test.ts`), so end-to-end verdicts — not just the pure
  cores — are regression-tested with no network. _Still open:_ extend the fixture
  set (more incidents, low-threshold Safes, oracle staleness) and cover the
  role-enumeration `getLogs` path (currently only the Ownable authority paths are
  pinned).
- An **opt-in network test suite** (gated behind an env flag) for the
  log-scanning features: `solvency --since` bisection, settlement fill
  auto-discovery, `settlement diagnose`, and role-holder enumeration.
- **Real-tx fixtures** for the Across and CoW decoders (round-trip tests confirm
  they match their declared ABIs; a captured mainnet settlement would confirm the
  decode end-to-end).
- Live-validate each new check against a known mainnet instance before shipping
  (as was done for `message-proof`, the timelocks, and `admin-power`).
  `delegation-safety` was live-validated 2026-12-09 (block 26,593,354): all six
  bundled known-implementation addresses hold code on mainnet; vitalik.eth
  (`0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045`) delegates to Ambire (known, exit
  0); Binance 14 (`0x28C6c06298d514Db089934071355E5743bf21d60`, the Oct 2026
  7702-theft victim) has since revoked and reads not-delegated. Still open: an
  end-to-end live run of the unknown-delegate (critical) path — no
  currently-delegated-to-unknown EOA was found live; that branch is covered by
  offline unit tests plus the live delegate-code fetch proven by the known path.

## Guardrails carried into every addition

- Never assert "safe" from bytecode or a single read — report
  `verified` / `unverified` / `unknown`, mark heuristics as heuristics.
- Pure logic lives in a `*-core.ts` and is unit-tested with no network.
- Every check that can fail emits a non-zero exit code so it composes in CI.
- Bundled addresses/ABIs are verified live before they're baked in.
