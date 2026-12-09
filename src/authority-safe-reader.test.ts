import { test } from "node:test";
import assert from "node:assert/strict";
import { AbiCoder, JsonRpcProvider, Network, id } from "ethers";
import {
  captureAuthoritySnapshot,
  probeSafeDepth,
  readSafeComposition,
  resolveSafeSingleton,
} from "./checks/onchain.js";

/**
 * Deterministic tests for the Safe composition reader and the snapshot
 * capture, using a fake provider — no network. The reader's view calls
 * (getThreshold / getOwners / getModulesPaginated / getMinDelay) are answered
 * from scripted encodings, so the pagination, checksumming, and kind
 * detection are all exercised for real.
 */

const SENTINEL = "0x0000000000000000000000000000000000000001";
const OWNER_A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OWNER_B = "0xBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const MODULE_1 = "0x1111111111111111111111111111111111111111";
const MODULE_2 = "0x2222222222222222222222222222222222222222";
const SAFE = "0xcccccccccccccccccccccccccccccccccccccccc";
const TIMELOCK = "0xdddddddddddddddddddddddddddddddddddddddd";
const EOA = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const DELEGATED = "0xffffffffffffffffffffffffffffffffffffffff";
const PLAIN = "0x9999999999999999999999999999999999999999";
const DRAINER = "0x63c0c19a282a1b52b07dd5a65b58948a07dae32b";

const coder = AbiCoder.defaultAbiCoder();
const sel = (sig: string): string => id(sig).slice(0, 10);

class FakeProvider extends JsonRpcProvider {
  constructor(private codes: Map<string, string>) {
    super("http://fake.invalid", 1, { staticNetwork: Network.from(1), batchMaxCount: 1 });
  }
  override async getCode(address: string): Promise<string> {
    return this.codes.get(address.toLowerCase()) ?? "0x";
  }
  override async getBalance(): Promise<bigint> {
    return 100n * 10n ** 18n;
  }
  override async getBlockNumber(): Promise<number> {
    return 26593354;
  }
  override async call(tx: any): Promise<string> {
    const data = String(tx.data ?? "");
    if (data.startsWith(sel("getThreshold()"))) return coder.encode(["uint256"], [2]);
    if (data.startsWith(sel("getOwners()"))) return coder.encode(["address[]"], [[OWNER_A, OWNER_B]]);
    if (data.startsWith(sel("getModulesPaginated(address,uint256)"))) {
      // two pages: SENTINEL -> MODULE_1, next=MODULE_2 -> MODULE_2, next=SENTINEL
      const start = "0x" + data.slice(10 + 24, 10 + 64);
      if (start.toLowerCase() === SENTINEL.toLowerCase())
        return coder.encode(["address[]", "address"], [[MODULE_1], MODULE_2]);
      return coder.encode(["address[]", "address"], [[MODULE_2], SENTINEL]);
    }
    if (data.startsWith(sel("getMinDelay()"))) return coder.encode(["uint256"], [172800]);
    throw new Error(`unexpected call ${data.slice(0, 10)}`);
  }
}

const codes = (entries: Array<[string, string]>): Map<string, string> =>
  new Map(entries.map(([a, c]) => [a.toLowerCase(), c]));

test("readSafeComposition: threshold, owners, and paginated modules", async () => {
  const p = new FakeProvider(codes([[SAFE, "0x6000"]]));
  const comp = await readSafeComposition(p as never, SAFE);
  assert.ok(comp);
  assert.equal(comp.threshold, 2);
  // owners checksummed
  assert.deepEqual(comp.owners, [
    "0xaAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa",
    "0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB",
  ]);
  assert.deepEqual(comp.modules, [
    "0x1111111111111111111111111111111111111111",
    "0x2222222222222222222222222222222222222222",
  ]);
});

test("readSafeComposition: non-Safe contract returns null", async () => {
  class Nope extends FakeProvider {
    override async call(): Promise<string> {
      throw new Error("revert");
    }
  }
  const comp = await readSafeComposition(new Nope(codes([])) as never, PLAIN);
  assert.equal(comp, null);
});

test("captureAuthoritySnapshot: safe kind with full composition", async () => {
  const p = new FakeProvider(codes([[SAFE, "0x6000"]]));
  const s = await captureAuthoritySnapshot(p as never, "ethereum", SAFE, "test safe");
  assert.equal(s.kind, "safe");
  assert.equal(s.threshold, 2);
  assert.equal(s.owners!.length, 2);
  assert.equal(s.modules!.length, 2);
  assert.ok(s.codehash.startsWith("0x"));
});

test("captureAuthoritySnapshot: plain EOA", async () => {
  const p = new FakeProvider(codes([]));
  const s = await captureAuthoritySnapshot(p as never, "ethereum", EOA, "test eoa");
  assert.equal(s.kind, "eoa");
  assert.equal(s.delegation, null);
});

test("captureAuthoritySnapshot: 7702-delegated EOA records the delegate", async () => {
  const p = new FakeProvider(codes([[DELEGATED, "0xef0100" + DRAINER.slice(2)]]));
  const s = await captureAuthoritySnapshot(p as never, "ethereum", DELEGATED, "drained?");
  assert.equal(s.kind, "eoa");
  assert.equal(s.delegation!.toLowerCase(), DRAINER.toLowerCase());
});

test("captureAuthoritySnapshot: timelock reads the delay", async () => {
  // timelock probe: getThreshold/getOwners revert for this address
  class Tl extends FakeProvider {
    override async call(tx: any): Promise<string> {
      const data = String(tx.data ?? "");
      if (data.startsWith(sel("getThreshold()")) || data.startsWith(sel("getOwners()"))) throw new Error("revert");
      return super.call(tx);
    }
  }
  const s = await captureAuthoritySnapshot(new Tl(codes([[TIMELOCK, "0x6000"]])) as never, "ethereum", TIMELOCK, "tl");
  assert.equal(s.kind, "timelock");
  assert.equal(s.minDelaySec, 172800);
});

test("probeSafeDepth: modules paginated and guard read", async () => {
  class Guarded extends FakeProvider {
    override async call(tx: any): Promise<string> {
      const data = String(tx.data ?? "");
      if (data.startsWith(sel("getGuard()")))
        return coder.encode(["address"], ["0x2222222222222222222222222222222222222222"]);
      return super.call(tx);
    }
  }
  const d = await probeSafeDepth(new Guarded(codes([[SAFE, "0x6000"]])) as never, SAFE);
  assert.ok(d);
  assert.deepEqual(d.modules, [
    "0x1111111111111111111111111111111111111111",
    "0x2222222222222222222222222222222222222222",
  ]);
  assert.equal(d.modulesRead, true);
  assert.equal(d.guard, "0x2222222222222222222222222222222222222222");
  assert.equal(d.guardRead, true);
});

test("probeSafeDepth: zero guard reads as no guard", async () => {
  class NoGuard extends FakeProvider {
    override async call(tx: any): Promise<string> {
      const data = String(tx.data ?? "");
      if (data.startsWith(sel("getGuard()")))
        return coder.encode(["address"], ["0x0000000000000000000000000000000000000000"]);
      return super.call(tx);
    }
  }
  const d = await probeSafeDepth(new NoGuard(codes([[SAFE, "0x6000"]])) as never, SAFE);
  assert.ok(d);
  assert.equal(d.guard, null);
  assert.equal(d.guardRead, true);
});

test("probeSafeDepth: pre-1.3 Safe without getGuard reads guard as unknown, not none", async () => {
  class OldSafe extends FakeProvider {
    override async call(tx: any): Promise<string> {
      const data = String(tx.data ?? "");
      if (data.startsWith(sel("getGuard()"))) throw new Error("revert");
      return super.call(tx);
    }
  }
  const d = await probeSafeDepth(new OldSafe(codes([[SAFE, "0x6000"]])) as never, SAFE);
  assert.ok(d);
  assert.equal(d.modulesRead, true);
  assert.equal(d.guard, null);
  assert.equal(d.guardRead, false);
});

test("probeSafeDepth: v1.3.0 Safe (getGuard is internal) reads the guard from its storage slot", async () => {
  // Safe v1.3.0 GuardManager.getGuard is internal — the live call reverts.
  // The fallback reads keccak256("guard_manager.guard.address") directly.
  class SlotGuard extends FakeProvider {
    override async call(tx: any): Promise<string> {
      const data = String(tx.data ?? "");
      if (data.startsWith(sel("getGuard()"))) throw new Error("revert");
      return super.call(tx);
    }
    override async getStorage(): Promise<string> {
      return coder.encode(["address"], ["0x2222222222222222222222222222222222222222"]);
    }
  }
  const d = await probeSafeDepth(new SlotGuard(codes([[SAFE, "0x6000"]])) as never, SAFE);
  assert.ok(d);
  assert.equal(d.guard, "0x2222222222222222222222222222222222222222");
  assert.equal(d.guardRead, true);
});

test("GUARD_STORAGE_SLOT is keccak256('guard_manager.guard.address')", async () => {
  const { keccak256, toUtf8Bytes } = await import("ethers");
  const { GUARD_STORAGE_SLOT } = await import("./checks/onchain.js");
  assert.equal(GUARD_STORAGE_SLOT, keccak256(toUtf8Bytes("guard_manager.guard.address")));
});

test("probeSafeDepth: non-Safe contract returns null", async () => {
  class Nope extends FakeProvider {
    override async call(): Promise<string> {
      throw new Error("revert");
    }
  }
  assert.equal(await probeSafeDepth(new Nope(codes([])) as never, PLAIN), null);
});

test("captureAuthoritySnapshot: records balance and block number", async () => {
  const p = new FakeProvider(codes([[SAFE, "0x6000"]]));
  const s = await captureAuthoritySnapshot(p as never, "ethereum", SAFE, "test safe");
  assert.equal(s.balanceWei, String(100n * 10n ** 18n));
  assert.equal(s.blockNumber, 26593354);
});

test("captureAuthoritySnapshot: Safe guard read via getGuard", async () => {
  class Guarded extends FakeProvider {
    override async call(tx: any): Promise<string> {
      const data = String(tx.data ?? "");
      if (data.startsWith(sel("getGuard()")))
        return coder.encode(["address"], ["0x2222222222222222222222222222222222222222"]);
      return super.call(tx);
    }
  }
  const s = await captureAuthoritySnapshot(new Guarded(codes([[SAFE, "0x6000"]])) as never, "ethereum", SAFE, "safe");
  assert.equal(s.guard, "0x2222222222222222222222222222222222222222");
});

test("captureAuthoritySnapshot: zero guard reads as no guard", async () => {
  class NoGuard extends FakeProvider {
    override async call(tx: any): Promise<string> {
      const data = String(tx.data ?? "");
      if (data.startsWith(sel("getGuard()")))
        return coder.encode(["address"], ["0x0000000000000000000000000000000000000000"]);
      return super.call(tx);
    }
  }
  const s = await captureAuthoritySnapshot(new NoGuard(codes([[SAFE, "0x6000"]])) as never, "ethereum", SAFE, "safe");
  assert.equal(s.guard, null);
});

test("captureAuthoritySnapshot: v1.3.0 Safe reads the guard from its storage slot", async () => {
  class SlotGuard extends FakeProvider {
    override async call(tx: any): Promise<string> {
      const data = String(tx.data ?? "");
      if (data.startsWith(sel("getGuard()"))) throw new Error("revert");
      return super.call(tx);
    }
    override async getStorage(): Promise<string> {
      return coder.encode(["address"], ["0x2222222222222222222222222222222222222222"]);
    }
  }
  const s = await captureAuthoritySnapshot(new SlotGuard(codes([[SAFE, "0x6000"]])) as never, "ethereum", SAFE, "safe");
  assert.equal(s.guard, "0x2222222222222222222222222222222222222222");
});

test("captureAuthoritySnapshot: --roles fingerprints a non-AccessControl contract as no roles", async () => {
  // The scripted fake answers Safe/timelock calls for every address, so force
  // a plain-contract path by reverting those probes, as the timelock test does.
  class PlainContract extends FakeProvider {
    override async call(tx: any): Promise<string> {
      const data = String(tx.data ?? "");
      if (
        data.startsWith(sel("getThreshold()")) ||
        data.startsWith(sel("getOwners()")) ||
        data.startsWith(sel("getMinDelay()"))
      )
        throw new Error("revert");
      return super.call(tx);
    }
    override async getStorage(): Promise<string> {
      return "0x" + "00".repeat(32);
    }
  }
  const s = await captureAuthoritySnapshot(
    new PlainContract(codes([[PLAIN, "0x6000"]])) as never,
    "ethereum",
    PLAIN,
    "plain",
    undefined,
    { roles: true },
  );
  assert.equal(s.kind, "contract");
  assert.equal(s.roleFingerprint, null);
});

test("captureAuthoritySnapshot: unknown when code is unreadable", async () => {
  class Broken extends FakeProvider {
    override async getCode(): Promise<string> {
      throw new Error("rpc down");
    }
  }
  const s = await captureAuthoritySnapshot(new Broken(codes([])) as never, "ethereum", PLAIN, "broken");
  assert.equal(s.kind, "unknown");
  assert.equal(s.codehash, "unreadable");
});

const SINGLETON = "0xd9Db270c1B5E3Bd161E8c8503c55cEABeE709552";

test("resolveSafeSingleton: slot 0 masterCopy, zero slot, and unreadable slot", async () => {
  const word = (addr: string): string => "0x" + "00".repeat(12) + addr.slice(2).toLowerCase();
  class SlotProvider extends FakeProvider {
    constructor(private slotWord: string | null) {
      super(codes([]));
    }
    override async getStorage(): Promise<string> {
      if (this.slotWord === null) throw new Error("rpc down");
      return this.slotWord;
    }
  }
  // Proxy: slot 0 holds the v1.3.0 singleton.
  assert.equal(
    await resolveSafeSingleton(new SlotProvider(word(SINGLETON)) as never, SAFE),
    "0xd9Db270c1B5E3Bd161E8c8503c55cEABeE709552",
  );
  // Zero slot: no masterCopy recorded.
  assert.equal(
    await resolveSafeSingleton(new SlotProvider(word("0x0000000000000000000000000000000000000000")) as never, SAFE),
    null,
  );
  // Unreadable slot: unknown, never a made-up address.
  assert.equal(await resolveSafeSingleton(new SlotProvider(null) as never, SAFE), null);
});
