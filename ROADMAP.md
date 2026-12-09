# evmsec roadmap

Each item below is grounded in what already exists (so we build the _unpackaged_
slice, not a duplicate) and scoped with an approach + acceptance criteria.
Effort: **S** ≈ a day, **M** ≈ a few days, **L** ≈ a week+.

---

## 1. `mint-authority <token>` — who can mint this token? ✅ **shipped**

An ERC-20 whose mint is controlled by a single EOA is one key away from infinite
issuance — the same trust question `upgradeability` asks for proxies.

Shipped in `mint-authority` / `mint-authority-core.ts`: follows the proxy to its
implementation, scans bytecode for mint/burn/pause entrypoints and the auth model
(Ownable vs AccessControl), reads `owner()` and classifies it
(renounced / EOA / contract), and exits non-zero when an inflatable supply sits
under a single EOA. Pure classification logic is unit-tested.

Follow-ups since shipped: ✅ `MINTER_ROLE` holders are now enumerated
(AccessControlEnumerable, or `RoleGranted` history as a fallback) and classified
EOA vs contract; ✅ a supply cap (`cap()` / `maxSupply()`) is detected and read;
✅ a FiatToken `masterMinter()` indirection is resolved and classified (it, not
`owner()`, gates minting). No major follow-ups outstanding.

A sibling check, **`pause-guardian <token>`**, also shipped: who can freeze
transfers, is the token paused now, and is the pause key a single EOA.

## 2. `solvency --watch` — alert the moment backing breaks ✅ **shipped**

A lightweight self-hosted alternative to managed monitoring (Hexagate, Forta, OZ
Defender). `evmsec solvency --all --watch --interval 60 [--webhook URL]` polls on
an interval and fires **once per breach transition** (de-duped via
`computeTransitions` in `solvency-core.ts`), recovering quietly; clean shutdown
on SIGINT/SIGTERM. ✅ `--delta <pp>` now also alerts on a sudden backing drop
between observations. ✅ The push-based mint side is covered by
`mint-tripwire` (research report P2): it scans `Transfer`-from-zero events
and classifies each mint against the authorized minters, instead of waiting
for the backing ratio to move. Honest caveat: the HTTP RPC has no log
subscription, so `--watch` is a log-scan loop, not a websocket push — the
signal is event-driven, the transport is polling. Still open: a true log
subscription for escrow `Transfer` / supply-change events (needs a websocket
provider), and an indexer backend for wide historical scans.

## 3. Multi-asset bridges — sum escrows across many tokens ✅ **shipped**

A route's `lock` now accepts an **array of legs** (`{chain, escrow, token}`),
summed — each normalized to 18 dp — against the minted supply (`sumLocked18` in
`solvency-core.ts`). Backward-compatible: single-leg routes are unchanged. Legs
must denominate the same unit as the minted token. Still open: differently-priced
baskets (needs a price oracle) and multiple wrapped tokens on the mint side.

## 4. Community-verified `bridges.json` registry ✅ **shipped**

Machine-enforced so the registry can't silently rot. `validateRegistry`
(`registry-core.ts`, pure + unit-tested) checks top-level shape, kebab-case
unique ids, known chains, **EIP-55 checksummed** escrow/token addresses (single-
and multi-leg), and that a route claiming to be verified cites a primary-source
URL in `notes` (mark a deliberately-illustrative entry `"verified": false` to opt
out). `npm run validate:registry` runs it; CI gates every push/PR on it. Still
open: a JSON Schema file for editor tooling, splitting routes into a `routes/`
dir if it grows, and seeding several verified real routes.

## 5. `settlement`: more intent formats **[L]**

**Why.** v1 is ERC-7683 only; the live volume is in protocol-specific formats,
each with **distinct events**:

- **Across** — `FundsDeposited` (origin) ↔ `FilledRelay` / `FilledV3Relay` (dest)
- **UniswapX** — on-chain Reactor `Fill` events (Dutch orders)
- **CoW Protocol** — `GPv2Settlement` `Trade` events (batch settlement)

**Approach.** A `Protocol` decoder interface — `parseIntent(tx)` and
`parseFill(tx)` → normalized `{ recipient, token, amount, deadline }` — with one
module per protocol under `src/protocols/`. `--protocol across|cow|uniswapx|erc7683`.

**Status.** ✅ Abstraction + **ERC-7683, Across, and CoW** decoders shipped, each
a `Protocol` plugged into the unchanged matching core and selected via
`--protocol`. ⏸ **UniswapX deferred by design**: its Reactor `Fill` event carries
only `(orderHash, filler, swapper, nonce)` — no output token/amount — so the
promised outputs can't be read from logs; verifying it needs the signed order or
the `execute()` calldata, a separate lift. 🔜 Also open: validate each decoder
against a real mainnet settlement (the round-trip tests confirm the decoders
match their declared ABIs; live validation was blocked here by the environment's
`eth_getLogs` restriction).

**Acceptance.** Each protocol verifies a real mainnet settlement; the core
delivery-matching logic is reused unchanged.

## 6. `settlement`: auto-discovery of the fill tx ✅ **shipped**

Omit `--fill-tx` and the tool scans the destination over a bounded `--scan-blocks`
window (chunked via `chunkRange` to survive node `getLogs` caps) for ERC-20
deliveries of the expected token to the recipient, then picks the earliest tx
that satisfies the output (`selectFillTx`, both pure + unit-tested in
`discovery-core.ts`). Degrades to a clear message when nothing matches. Still
open: an optional indexer/Etherscan-API backend for wide historical scans, and
discovery keyed on `orderId` topics where a protocol emits them.

**Acceptance.** `settlement` resolves the fill without `--fill-tx` for recent
intents; clearly reports when it can't and falls back to manual.

## 7. Cross-chain message-proof verification ✅ **shipped** (Wormhole + Hyperlane)

Confirms a _validly attested message_ crossed, not just that tokens arrived —
shipped as the standalone `message-proof` command (the attestation is a different
axis from intent fills, so it's its own command rather than bolted onto
`settlement`). Each layer is one destination-chain `eth_call`:

- **Wormhole** — `Core.parseAndVerifyVM(vaa)` checks the guardian signatures.
- **Hyperlane** — `Mailbox.delivered(messageId)` (ISM-verified + executed).

`status = verified` only when the on-chain attestation confirms; a tampered VAA
reads `unverified`. Verifier addresses are bundled (and were each verified live)
for ethereum/base/arbitrum/optimism/polygon, overridable with `--contract`. The
VAA parser + classifiers are pure and unit-tested; validated end-to-end on
mainnet (real VAA verifies, tampered VAA rejected).

⏸ **LayerZero deferred**: a specific message's DVN attestation can't be confirmed
by a single view — it needs the message's `Origin` (srcEid, sender, nonce), the
`payloadHash`, and the receiver's configured DVN set / verification state on the
EndpointV2. A separate lift; the `MessageLayer` interface is ready for it.

## 8. `settlement diagnose` — why didn't this intent settle? ✅ **shipped**

`settlement diagnose` correlates the intent against the destination and
classifies the failure mode — `never-filled` / `underfilled` / `filled-late` /
`settled` — with on-chain evidence (the completing tx, how late, how short),
exiting non-zero on anything but settled. Classifier is pure + unit-tested
(`diagnose-core.ts`). Still open: distinguishing a **wrong-recipient** fill from
never-filled (needs a full token-transfer scan / indexer — currently folded into
`never-filled` with a note), and reusing the `--since` bisection for
continuous-state intents.

**Acceptance.** Given an unsettled intent, output the specific failure mode with
the supporting on-chain evidence.

## 9. `admin-power` — what _kind_ of authority controls a contract? ✅ **shipped**

`upgradeability` resolves _who_ the admin is; `admin-power` classifies _what kind_
it is — the factor that actually sets the blast radius. Resolves the controlling
authority (EIP-1967 / legacy proxy admin slot, else `owner()`) and classifies it
as a single **EOA** (critical), a **Gnosis Safe** (reads threshold/owners — 1-of-N
is treated as a single key), a **timelock** (reads OZ `getMinDelay()` / Compound
`delay()` — flags a zero or too-short delay against a `--min-delay` floor), an
unrecognized **contract** (elevated — inspect), or **renounced**. Exits non-zero
when a single key controls it. Pure logic in `authority-core.ts` is unit-tested.

✅ **`authority-depth` — shipped.** The depth `admin-power` does not see:
Safe module/guard introspection (an enabled module executes from the Safe
without meeting the threshold — elevated; a non-zero guard can block
executions — elevated; unreadable modules/guard read unknown, never clean)
and a full privileged-role graph (every AccessControl role — well-known
labels plus roles discovered from `RoleGranted` history — with holders
classified EOA/contract; an EOA holder or a single-member role is critical
and fails CI). No known-module allowlist is bundled: an unknown module is
reported elevated with its address, not vouched for. Pure logic in
`authority-depth-core.ts` is unit-tested; readers (`probeSafeDepth`,
`readRoleGraph`) in `src/checks/onchain.ts` are covered by deterministic
fake-provider tests; the six incident fixtures were re-captured live with
`authority-depth: ok` recorded. ✅ **Codehash allowlist — shipped.**
`codehash <address>` asserts a target's `extcodehash` against the bundled
allowlist (13 entries: canonical Safe singletons, the Safe proxy, the six
audited 7702 delegates — each verified live on mainnet before bundling),
with `--allowlist` for user-pinned bytecode. It backs the two verdicts
above: `delegation-safety`'s known verdict is now codehash-backed (an
address-known/codehash-mismatch is critical), and `authority-depth`
verifies the Safe singleton's codehash (canonical singleton named in the
evidence; unknown reads elevated). See `codehash-core.ts`,
`data/known-codehashes.ts`, and [docs/IMPROVEMENTS.md](./docs/IMPROVEMENTS.md)
item 4.

---

## Beyond v1 — the research-grounded plan

A broader set of on-chain-readable checks (oracle hygiene, compiler-bug exposure,
EIP-7702 delegation safety — ✅ shipped as `delegation-safety`, see above —,
source-verification status, drift/baseline tracking — ✅ shipped as the
`authority` track extended with guard, balance-drain tripwire, role
fingerprint, and `--update-baseline`, see docs/IMPROVEMENTS.md item 3) plus
distribution work (npm, GitHub Action, Docker, SARIF, an
`evmsec audit <address>` meta-command) is scoped in
[docs/IMPROVEMENTS.md](./docs/IMPROVEMENTS.md), along with where evmsec sits in
the monitoring landscape and the validation debt to pay down.

---

Contributions welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md). Each item above
has a tracking issue.
