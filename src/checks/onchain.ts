/**
 * Shared on-chain reads used by more than one check. Kept thin and retry-wrapped;
 * the verdict logic lives in the pure `*-core.ts` modules, not here.
 */

import { Contract, getAddress, keccak256 } from "ethers";
import { Provider } from "../check.js";
import { EIP1967, ZEPPELINOS, addressFromSlot, addressKind, requireAddress, withRetry } from "../lib.js";
import { RoleHolder } from "../mint-authority-core.js";
import { AuthoritySnapshot, delegationTarget } from "../authority-watch-core.js";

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

/** Full Gnosis Safe composition: threshold, owner list, and enabled modules. Null if not a Safe. */
export interface SafeComposition {
  threshold: number;
  /** EIP-55, as returned by the Safe (not sorted — the diff sorts). */
  owners: string[];
  /** EIP-55 enabled modules, paginated via getModulesPaginated. */
  modules: string[];
  modulesStatus: "complete" | "unavailable" | "truncated";
  /** Zero address means no guard; null means the read failed. */
  guard: string | null;
  /** Zero address means no fallback handler; null means the read failed. */
  fallbackHandler: string | null;
  extensionsStatus: "complete" | "partial";
}

const SENTINEL = "0x0000000000000000000000000000000000000001";

export async function readSafeComposition(provider: Provider, addr: string): Promise<SafeComposition | null> {
  try {
    const safe = new Contract(
      addr,
      [
        "function getThreshold() view returns (uint256)",
        "function getOwners() view returns (address[])",
        "function getModulesPaginated(address start, uint256 pageSize) view returns (address[] array, address next)",
        "function getGuard() view returns (address)",
        "function getFallbackHandler() view returns (address)",
      ],
      provider,
    );
    const [threshold, owners] = await Promise.all([
      withRetry(() => safe.getThreshold(), { label: "getThreshold" }),
      withRetry(() => safe.getOwners(), { label: "getOwners" }),
    ]);
    // A failed or truncated module read is unknown, never equivalent to zero modules.
    const modules: string[] = [];
    let modulesStatus: SafeComposition["modulesStatus"] = "unavailable";
    try {
      let cursor = SENTINEL;
      let complete = false;
      for (let i = 0; i < 20; i++) {
        const [array, next] = (await withRetry(() => safe.getModulesPaginated(cursor, 10), {
          label: "getModulesPaginated",
        })) as [string[], string];
        for (const m of array) modules.push(getAddress(m));
        if (getAddress(next) === getAddress(SENTINEL)) {
          complete = true;
          break;
        }
        cursor = next;
      }
      modulesStatus = complete ? "complete" : "truncated";
    } catch {
      modulesStatus = "unavailable";
    }
    const [guardResult, fallbackResult] = await Promise.allSettled([
      withRetry(() => safe.getGuard(), { label: "getGuard" }),
      withRetry(() => safe.getFallbackHandler(), { label: "getFallbackHandler" }),
    ]);
    const guard = guardResult.status === "fulfilled" ? getAddress(String(guardResult.value)) : null;
    const fallbackHandler = fallbackResult.status === "fulfilled" ? getAddress(String(fallbackResult.value)) : null;
    return {
      threshold: Number(threshold),
      owners: (owners as string[]).map((o) => getAddress(o)),
      modules,
      modulesStatus,
      guard,
      fallbackHandler,
      extensionsStatus: guard !== null && fallbackHandler !== null ? "complete" : "partial",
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
 */
export async function captureAuthoritySnapshot(
  provider: Provider,
  chainKey: string,
  address: string,
  label: string,
  guards?: string,
): Promise<AuthoritySnapshot> {
  const addr = requireAddress(address, "snapshot address");
  const at = new Date().toISOString();
  const base = { address: addr, chain: chainKey, label, capturedAt: at, guards };

  let code: string;
  try {
    code = await withRetry(() => provider.getCode(addr), { label: "getCode" });
  } catch {
    return { ...base, kind: "unknown", codehash: "unreadable" };
  }
  const codehash = keccak256(code);

  // EIP-7702 delegation: the account is still an EOA, but its code executes.
  const delegate = delegationTarget(code);
  if (delegate !== null) {
    return { ...base, kind: "eoa", codehash, delegation: getAddress(delegate) };
  }
  if (code === "0x") {
    return { ...base, kind: "eoa", codehash, delegation: null };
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
      modulesStatus: safe.modulesStatus,
      guard: safe.guard,
      fallbackHandler: safe.fallbackHandler,
      extensionsStatus: safe.extensionsStatus,
    };
  }
  const delaySec = await probeTimelock(provider, addr);
  if (delaySec !== null) {
    return { ...base, kind: "timelock", codehash, minDelaySec: delaySec };
  }
  return { ...base, kind: "contract", codehash };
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
