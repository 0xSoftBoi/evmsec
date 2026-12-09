/**
 * Shared on-chain reads used by more than one check. Kept thin and retry-wrapped;
 * the verdict logic lives in the pure `*-core.ts` modules, not here.
 */

import { Contract, getAddress, keccak256 } from "ethers";
import { Provider } from "../check.js";
import {
  EIP1967,
  ROLE_LABELS,
  ZEPPELINOS,
  addressFromSlot,
  addressKind,
  enumerateRoleHolders,
  requireAddress,
  selectorsPresent,
  withRetry,
} from "../lib.js";
import { RoleHolder } from "../mint-authority-core.js";
import { AuthoritySnapshot, delegationTarget } from "../authority-watch-core.js";
import { RoleEntry } from "../authority-depth-core.js";
import { roleFingerprint } from "../drift-core.js";

/**
 * Resolve a single-address role getter (`owner()`, `pauser()`, `masterMinter()`,
 * `blacklister()`, …) and classify the holder as EOA / contract / renounced.
 * Returns null if the getter reverts or isn't present. Shared by the mint, pause,
 * and freeze checks, which all resolve their authority this way.
 */
export async function resolveRoleHolder(
  provider: Provider,
  target: string,
  getter: string,
): Promise<RoleHolder | null> {
  try {
    const raw = (await withRetry(
      () => new Contract(target, [`function ${getter}() view returns (address)`], provider)[getter](),
      { label: `${getter}()` },
    )) as string;
    const addr = requireAddress(raw, getter);
    const kind = /^0x0+$/i.test(addr) ? "renounced" : await addressKind(provider, addr);
    return { address: addr, kind };
  } catch {
    return null;
  }
}

/** Follow EIP-1967 / legacy zeppelinos implementation slots; null if not a proxy. */
export async function resolveImplementation(provider: Provider, target: string): Promise<string | null> {
  const [implWord, legacyWord] = await Promise.all([
    withRetry(() => provider.getStorage(target, EIP1967.implementation), { label: "impl slot" }),
    withRetry(() => provider.getStorage(target, ZEPPELINOS.implementation), { label: "legacy impl slot" }),
  ]);
  return addressFromSlot(implWord) ?? addressFromSlot(legacyWord);
}

/** The controlling authority: EIP-1967 (or legacy) admin slot, else `owner()`. */
export async function resolveAuthority(provider: Provider, target: string): Promise<string | null> {
  const [adminWord, legacyAdminWord] = await Promise.all([
    withRetry(() => provider.getStorage(target, EIP1967.admin), { label: "admin slot" }),
    withRetry(() => provider.getStorage(target, ZEPPELINOS.admin), { label: "legacy admin slot" }),
  ]);
  const admin = addressFromSlot(adminWord) ?? addressFromSlot(legacyAdminWord);
  if (admin) return admin;

  try {
    const raw = await withRetry(
      () => new Contract(target, ["function owner() view returns (address)"], provider).owner(),
      { label: "owner()" },
    );
    return getAddress(String(raw));
  } catch {
    return null;
  }
}

export interface SafeInfo {
  threshold: number;
  owners: number;
}

/** Read a Gnosis Safe's threshold/owner-count, or null if the address isn't a Safe. */
export async function probeSafe(provider: Provider, addr: string): Promise<SafeInfo | null> {
  try {
    const safe = new Contract(
      addr,
      ["function getThreshold() view returns (uint256)", "function getOwners() view returns (address[])"],
      provider,
    );
    const [threshold, owners] = await Promise.all([
      withRetry(() => safe.getThreshold(), { label: "getThreshold" }),
      withRetry(() => safe.getOwners(), { label: "getOwners" }),
    ]);
    return { threshold: Number(threshold), owners: (owners as string[]).length };
  } catch {
    return null;
  }
}

/** Read a timelock's configured min delay (OZ `getMinDelay` or Compound `delay`), in seconds. */
export async function probeTimelock(provider: Provider, addr: string): Promise<number | null> {
  for (const fn of ["getMinDelay", "delay"] as const) {
    try {
      const d = await withRetry(() => new Contract(addr, [`function ${fn}() view returns (uint256)`], provider)[fn](), {
        label: fn,
      });
      return Number(d);
    } catch {
      // try the next variant
    }
  }
  return null;
}

/**
 * Resolve a Safe proxy's singleton (masterCopy): the Safe Proxy contract
 * stores it as its first state variable, storage slot 0. Returns the
 * singleton address, or null when the slot is zero/unreadable. When the
 * target IS the singleton itself, slot 0 holds its own `singleton` variable
 * (or zero) — the caller checks the returned address's codehash either way,
 * so both shapes resolve to "the implementation this Safe runs".
 */
export async function resolveSafeSingleton(provider: Provider, addr: string): Promise<string | null> {
  try {
    const word = await withRetry(() => provider.getStorage(addr, 0), { label: "singleton slot" });
    return addressFromSlot(word);
  } catch {
    return null;
  }
}

/** Full Gnosis Safe composition: threshold, owner list, enabled modules, and guard. Null if not a Safe. */
export interface SafeComposition {
  threshold: number;
  /** EIP-55, as returned by the Safe (not sorted — the diff sorts). */
  owners: string[];
  /** EIP-55 enabled modules, paginated via getModulesPaginated. */
  modules: string[];
  /** The guard address, or null when no guard is set. */
  guard: string | null;
  /** False when the guard could not be read at all (pre-1.3 Safe) — unknown, never "none". */
  guardRead: boolean;
}

const SENTINEL = "0x0000000000000000000000000000000000000001";

/** keccak256("guard_manager.guard.address") — Safe GuardManager storage slot (v1.3.0+). */
export const GUARD_STORAGE_SLOT = "0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8";

export async function readSafeComposition(provider: Provider, addr: string): Promise<SafeComposition | null> {
  try {
    const safe = new Contract(
      addr,
      [
        "function getThreshold() view returns (uint256)",
        "function getOwners() view returns (address[])",
        "function getModulesPaginated(address start, uint256 pageSize) view returns (address[] array, address next)",
        "function getGuard() view returns (address)",
      ],
      provider,
    );
    const [threshold, owners] = await Promise.all([
      withRetry(() => safe.getThreshold(), { label: "getThreshold" }),
      withRetry(() => safe.getOwners(), { label: "getOwners" }),
    ]);
    // Paginate modules; a Safe without the method (very old) reads as no modules.
    const modules: string[] = [];
    try {
      let start = SENTINEL;
      for (let i = 0; i < 20; i++) {
        const [array, next] = (await withRetry(() => safe.getModulesPaginated(start, 10), {
          label: "getModulesPaginated",
        })) as [string[], string];
        for (const m of array) modules.push(getAddress(m));
        if (getAddress(next) === getAddress(SENTINEL)) break;
        start = next;
      }
    } catch {
      // no module support — treat as zero modules rather than "not a Safe"
    }
    // Guard: getGuard() first; Safe v1.3.0's getGuard is internal, so a revert
    // falls back to the guard storage slot (same fallback as probeSafeDepth).
    // A guard that cannot be read at all stays unknown, never "none".
    let guard: string | null = null;
    let guardRead = false;
    try {
      const g = (await withRetry(() => safe.getGuard(), { label: "getGuard" })) as string;
      guard = getAddress(g);
      if (guard === "0x0000000000000000000000000000000000000000") guard = null;
      guardRead = true;
    } catch {
      try {
        const word = await withRetry(() => provider.getStorage(addr, GUARD_STORAGE_SLOT), {
          label: "guard slot",
        });
        guard = addressFromSlot(word);
        guardRead = true;
      } catch {
        // guard stays unread
      }
    }
    return {
      threshold: Number(threshold),
      owners: (owners as string[]).map((o) => getAddress(o)),
      modules,
      guard,
      guardRead,
    };
  } catch {
    return null;
  }
}

/**
 * Capture one address's authority-relevant state for baseline / drift
 * comparison. Kind detection order: 7702-delegated EOA → Safe → timelock →
 * plain EOA → contract. Never throws for an unresolvable address — an
 * unreadable target snapshots as `unknown` so its *appearance* later still
 * diffs (fail visible, not silent).
 *
 * Balance and block number are best-effort (single attempt, no retries):
 * a read failure leaves the field absent rather than failing the snapshot.
 * The role fingerprint is opt-in (`opts.roles`) — the read needs archive
 * `eth_getLogs`, which the default public RPC refuses.
 */
export async function captureAuthoritySnapshot(
  provider: Provider,
  chainKey: string,
  address: string,
  label: string,
  guards?: string,
  opts: { roles?: boolean } = {},
): Promise<AuthoritySnapshot> {
  const addr = requireAddress(address, "snapshot address");
  const at = new Date().toISOString();
  const base: AuthoritySnapshot = {
    address: addr,
    chain: chainKey,
    label,
    capturedAt: at,
    guards,
  } as AuthoritySnapshot;

  // Balance + block: best-effort, in parallel with the code read.
  const [codeResult, balanceResult, blockResult] = await Promise.allSettled([
    withRetry(() => provider.getCode(addr), { label: "getCode" }),
    provider.getBalance(addr),
    provider.getBlockNumber(),
  ]);
  if (balanceResult.status === "fulfilled") base.balanceWei = String(balanceResult.value);
  if (blockResult.status === "fulfilled") base.blockNumber = Number(blockResult.value);

  if (codeResult.status === "rejected") {
    return { ...base, kind: "unknown", codehash: "unreadable" };
  }
  const code = codeResult.value;
  const codehash = keccak256(code);

  // EIP-7702 delegation: the account is still an EOA, but its code executes.
  const delegate = delegationTarget(code);
  if (delegate !== null) {
    return { ...base, kind: "eoa", codehash, delegation: getAddress(delegate) };
  }
  if (code === "0x") {
    return { ...base, kind: "eoa", codehash, delegation: null };
  }

  // Role fingerprint (opt-in): computed for any contract-shaped target;
  // readRoleGraph itself returns accessControl=false for non-AccessControl
  // bytecode, which fingerprints as null ("no roles").
  let fingerprint: string | null | undefined;
  if (opts.roles) {
    try {
      const graph = await readRoleGraph(provider, addr);
      fingerprint = graph.accessControl ? roleFingerprint(graph.roles) : null;
    } catch {
      fingerprint = undefined;
    }
  }

  const safe = await readSafeComposition(provider, addr);
  if (safe) {
    return {
      ...base,
      kind: "safe",
      codehash,
      owners: safe.owners,
      threshold: safe.threshold,
      modules: safe.modules,
      guard: safe.guardRead ? safe.guard : undefined,
      roleFingerprint: fingerprint,
    };
  }
  const delaySec = await probeTimelock(provider, addr);
  if (delaySec !== null) {
    return { ...base, kind: "timelock", codehash, minDelaySec: delaySec, roleFingerprint: fingerprint };
  }
  return { ...base, kind: "contract", codehash, roleFingerprint: fingerprint };
}

/**
 * Safe depth reads: enabled modules + guard. Returns null when the address is
 * not a Safe (getThreshold reverts). The read flags distinguish "none" from
 * "unreadable": pre-1.3 Safes have no getGuard, and very old ones no
 * getModulesPaginated — both read as unknown, never as clean.
 */
export interface SafeDepthRead {
  modules: string[];
  modulesRead: boolean;
  guard: string | null;
  guardRead: boolean;
}

export async function probeSafeDepth(provider: Provider, addr: string): Promise<SafeDepthRead | null> {
  const safe = new Contract(
    addr,
    [
      "function getThreshold() view returns (uint256)",
      "function getModulesPaginated(address start, uint256 pageSize) view returns (address[] array, address next)",
      "function getGuard() view returns (address)",
    ],
    provider,
  );
  try {
    await withRetry(() => safe.getThreshold(), { label: "getThreshold" });
  } catch {
    return null;
  }

  const modules: string[] = [];
  let modulesRead = false;
  try {
    let start = SENTINEL;
    for (let i = 0; i < 20; i++) {
      const [array, next] = (await withRetry(() => safe.getModulesPaginated(start, 10), {
        label: "getModulesPaginated",
      })) as [string[], string];
      for (const m of array) modules.push(getAddress(m));
      if (getAddress(next) === getAddress(SENTINEL)) break;
      start = next;
    }
    modulesRead = true;
  } catch {
    // no module support — modules stay unread, not "none"
  }

  let guard: string | null = null;
  let guardRead = false;
  try {
    const g = (await withRetry(() => safe.getGuard(), { label: "getGuard" })) as string;
    guard = getAddress(g);
    guardRead = true;
    if (guard === "0x0000000000000000000000000000000000000000") guard = null;
  } catch {
    // Safe v1.3.0's getGuard is internal (no public getter), so read the
    // namespaced slot directly — keccak256("guard_manager.guard.address"),
    // safe-global/safe-contracts v1.3.0 contracts/base/GuardManager.sol.
    try {
      const word = await withRetry(() => provider.getStorage(addr, GUARD_STORAGE_SLOT), {
        label: "guard slot",
      });
      guard = addressFromSlot(word);
      guardRead = true;
    } catch {
      // guard stays unread, not "none"
    }
  }

  return { modules, modulesRead, guard, guardRead };
}

const ACCESS_CONTROL_SELECTORS = new Set(["91d14854", "248a9ca3", "2f2ff15d"]); // hasRole / getRoleAdmin / grantRole

export interface RoleGraphRead {
  /** false when the target shows no AccessControl selectors at all. */
  accessControl: boolean;
  roles: RoleEntry[];
  /** true when the RoleGranted history scan failed — discovery may be incomplete. */
  eventsFailed: boolean;
}

/**
 * Enumerate the full privileged-role graph of an AccessControl target: the
 * well-known roles (DEFAULT_ADMIN / MINTER / PAUSER / BURNER, by re-derived
 * hash) plus any role discovered from RoleGranted history. Each role's
 * holders are classified EOA vs contract. Returns accessControl=false when
 * the (implementation) bytecode has no AccessControl selectors at all.
 */
export async function readRoleGraph(provider: Provider, target: string): Promise<RoleGraphRead> {
  const implementation = await resolveImplementation(provider, target);
  const scanned = implementation
    ? await withRetry(() => provider.getCode(implementation), { label: "impl getCode" })
    : await withRetry(() => provider.getCode(target), { label: "getCode" });
  if (selectorsPresent(scanned, ACCESS_CONTROL_SELECTORS).size === 0) {
    return { accessControl: false, roles: [], eventsFailed: false };
  }

  const roles: RoleEntry[] = [];
  const seen = new Set<string>();

  // enumerateRoleHolders surfaces the raw RPC error, which can be a
  // multi-hundred-character JSON blob. Keep the useful signal, not the dump:
  // the common failure is a public RPC refusing archive getLogs.
  const shortNote = (note: string | undefined): string | undefined => {
    if (!note) return undefined;
    if (/archive|getLogs|403 Forbidden/i.test(note))
      return "this RPC blocks archive getLogs — try an archive/indexer RPC";
    return note.length > 200 ? `${note.slice(0, 200)}…` : note;
  };

  const addRole = async (role: string, label: string | null): Promise<void> => {
    if (seen.has(role.toLowerCase())) return;
    seen.add(role.toLowerCase());
    const found = await enumerateRoleHolders(provider, target, role);
    if (found.method === "none") {
      roles.push({ role, label, holders: [], method: "none", note: shortNote(found.note) });
      return;
    }
    const holders: RoleEntry["holders"] = [];
    for (const a of found.holders) holders.push({ address: a, kind: await addressKind(provider, a) });
    roles.push({ role, label, holders, method: found.method, note: found.note });
  };

  for (const [hash, label] of Object.entries(ROLE_LABELS)) await addRole(hash, label);

  // Discover roles actually used: RoleGranted history, any role.
  let eventsFailed = false;
  try {
    const c = new Contract(
      target,
      ["event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)"],
      provider,
    );
    const logs = await withRetry(() => c.queryFilter(c.filters.RoleGranted(), 0, "latest"), {
      label: "RoleGranted logs",
    });
    const discovered = new Set<string>();
    for (const l of logs) {
      const r = (l as unknown as { args?: { role?: string } }).args?.role;
      if (r) discovered.add(r.toLowerCase());
    }
    for (const r of [...discovered].sort()) {
      await addRole(r, ROLE_LABELS[r] ?? null);
    }
  } catch {
    eventsFailed = true;
  }

  roles.sort((a, b) => (a.label ?? a.role).localeCompare(b.label ?? b.role));
  return { accessControl: true, roles, eventsFailed };
}

/** Best-effort read of a supply cap (`cap()` / `maxSupply()`) as a string, or null. */
export async function readCap(provider: Provider, target: string): Promise<string | null> {
  const token = new Contract(
    target,
    ["function cap() view returns (uint256)", "function maxSupply() view returns (uint256)"],
    provider,
  );
  for (const fn of ["cap", "maxSupply"] as const) {
    try {
      return String((await withRetry(() => token[fn](), { label: fn })) as bigint);
    } catch {
      // try the next getter
    }
  }
  return null;
}
