import { test } from "node:test";
import assert from "node:assert/strict";
import { keccak256 } from "ethers";
import {
  EMPTY_CODEHASH,
  classifyCodehash,
  codehashOf,
  entryForAddress,
  isDesignatorCode,
  lookupCodehash,
  mergeAllowlist,
  parseAllowlistFile,
} from "./codehash-core.js";
import { KNOWN_CODEHASHES, KNOWN_CODEHASH_LIST } from "./data/known-codehashes.js";

const SAFE_V130 = "0xbba688fbdb21ad2bb58bc320638b43d94e7d100f6f3ebaab0a4e4de6304b1c2e";
const SOME_CODE = "0x608060405234801561000f575f5ffd5b50";
const SOME_HASH = keccak256(SOME_CODE);
const DESIGNATOR = "0xef01005a7fc11397e9a8ad41bf10bf13f22b0a63f96f6d";
const AMFIRE_HASH = "0x386e55cb86f9a31fdb7926ceab54847aa4542b7a0517216144a956982a21ade3";

test("codehashOf: keccak256 of runtime code; empty code is the empty-codehash", () => {
  assert.equal(codehashOf(SOME_CODE), SOME_HASH);
  assert.equal(codehashOf("0x"), EMPTY_CODEHASH);
  assert.equal(codehashOf(""), EMPTY_CODEHASH);
  assert.equal(EMPTY_CODEHASH, "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470");
});

test("KNOWN_CODEHASHES: 13 bundled entries, all well-formed", () => {
  assert.equal(KNOWN_CODEHASH_LIST.length, 13);
  assert.equal(Object.keys(KNOWN_CODEHASHES).length, 13);
  for (const e of KNOWN_CODEHASH_LIST) {
    assert.match(e.codehash, /^0x[0-9a-f]{64}$/, `${e.name}: codehash shape`);
    assert.equal(e.codehash, e.codehash.toLowerCase());
    assert.match(e.referenceAddress, /^0x[0-9a-fA-F]{40}$/, `${e.name}: reference address shape`);
    assert.ok(e.source.startsWith("https://"), `${e.name}: source is a URL`);
    assert.ok(e.verifiedAtBlock > 0, `${e.name}: verified block recorded`);
    assert.equal(KNOWN_CODEHASHES[e.codehash], e);
  }
  const kinds = KNOWN_CODEHASH_LIST.map((e) => e.kind).sort();
  assert.deepEqual(kinds, [
    "7702-delegate",
    "7702-delegate",
    "7702-delegate",
    "7702-delegate",
    "7702-delegate",
    "7702-delegate",
    "safe-proxy",
    "safe-singleton",
    "safe-singleton",
    "safe-singleton",
    "safe-singleton",
    "safe-singleton",
    "safe-singleton",
  ]);
});

test("KNOWN_CODEHASHES: the six 7702 delegates match delegation-core's known list", async () => {
  const { KNOWN_DELEGATES } = await import("./delegation-core.js");
  const { getAddress } = await import("ethers");
  const delegateEntries = KNOWN_CODEHASH_LIST.filter((e) => e.kind === "7702-delegate");
  assert.equal(delegateEntries.length, 6);
  for (const e of delegateEntries) {
    // KNOWN_DELEGATES is keyed by EIP-55 checksummed address.
    const key = getAddress(e.referenceAddress);
    assert.ok(KNOWN_DELEGATES[key], `${e.name}: reference address is a known delegate`);
    assert.equal(KNOWN_DELEGATES[key].name, e.name);
  }
  for (const addr of Object.keys(KNOWN_DELEGATES)) {
    assert.ok(entryForAddress(addr), `${addr}: every known delegate has a codehash entry`);
  }
});

test("lookupCodehash: case-insensitive, null when absent", () => {
  assert.equal(lookupCodehash(SAFE_V130)?.name, "Safe singleton v1.3.0");
  assert.equal(lookupCodehash(SAFE_V130.toUpperCase().replace("0X", "0x"))?.name, "Safe singleton v1.3.0");
  assert.equal(lookupCodehash(SOME_HASH), null);
});

test("entryForAddress: finds by reference address", () => {
  const e = entryForAddress("0xd9Db270c1B5E3Bd161E8c8503c55cEABeE709552");
  assert.equal(e?.name, "Safe singleton v1.3.0");
  assert.equal(entryForAddress("0x1111111111111111111111111111111111111111"), null);
});

test("isDesignatorCode: only an exact 23-byte 0xef0100 designator", () => {
  assert.equal(isDesignatorCode(DESIGNATOR), true);
  assert.equal(isDesignatorCode(`0xef0100${"11".repeat(20)}`), true);
  // 19-byte delegate: malformed, not a designator.
  assert.equal(isDesignatorCode(`0xef0100${"11".repeat(19)}`), false);
  assert.equal(isDesignatorCode("0x"), false);
  assert.equal(isDesignatorCode(SOME_CODE), false);
  assert.equal(isDesignatorCode(`0xef0101${"11".repeat(20)}`), false);
});

test("classifyCodehash: known codehash is ok", () => {
  const singleton = KNOWN_CODEHASH_LIST.find((e) => e.name === "Safe singleton v1.3.0")!;
  const v = classifyCodehash({ code: SOME_CODE, allowlist: { [SOME_HASH]: singleton } });
  assert.equal(v.kind, "known");
  assert.equal(v.fail, false);
  assert.equal(v.entry?.name, "Safe singleton v1.3.0");
});

test("classifyCodehash: unknown contract code is critical and fails", () => {
  const v = classifyCodehash({ code: SOME_CODE });
  assert.equal(v.kind, "unknown");
  assert.equal(v.risk, "critical");
  assert.equal(v.fail, true);
  assert.equal(v.codehash, SOME_HASH);
  assert.ok(v.summary.includes(SOME_HASH));
});

test("classifyCodehash: no code is info, not a failure", () => {
  for (const code of ["0x", ""]) {
    const v = classifyCodehash({ code });
    assert.equal(v.kind, "no-code");
    assert.equal(v.fail, false);
    assert.equal(v.codehash, EMPTY_CODEHASH);
  }
});

test("classifyCodehash: designator is info, never hashed into an unknown", () => {
  const v = classifyCodehash({ code: DESIGNATOR });
  assert.equal(v.kind, "designator");
  assert.equal(v.fail, false);
  assert.ok(v.summary.includes("delegation-safety"));
});

test("classifyCodehash: user allowlist can vouch for code the bundle does not know", () => {
  const custom = {
    [SOME_HASH]: {
      name: "Our timelock",
      kind: "other" as const,
      codehash: SOME_HASH,
      referenceAddress: "0x0000000000000000000000000000000000000000",
      source: "https://example.com",
      verifiedAtBlock: 0,
      verifiedAt: "",
    },
  };
  const v = classifyCodehash({ code: SOME_CODE, allowlist: custom });
  assert.equal(v.kind, "known");
  assert.equal(v.entry?.name, "Our timelock");
});

test("parseAllowlistFile: valid entries, both shapes", () => {
  const ok = {
    entries: [
      { codehash: SOME_HASH, name: "Our timelock", kind: "other", source: "https://example.com" },
      { codehash: AMFIRE_HASH, name: "Ambire copy" },
    ],
  };
  const r1 = parseAllowlistFile(ok);
  assert.deepEqual(r1.errors, []);
  assert.equal(r1.entries.length, 2);
  assert.equal(r1.entries[0].kind, "other");
  assert.equal(r1.entries[1].referenceAddress, "0x0000000000000000000000000000000000000000");

  const r2 = parseAllowlistFile([{ codehash: SOME_HASH, name: "Bare array" }]);
  assert.deepEqual(r2.errors, []);
  assert.equal(r2.entries.length, 1);
});

test("parseAllowlistFile: invalid entries are dropped with reasons", () => {
  const { entries, errors } = parseAllowlistFile({
    entries: [
      { codehash: "0x1234", name: "short hash" },
      { codehash: SOME_HASH },
      { codehash: SOME_HASH, name: "dup a" },
      { codehash: SOME_HASH, name: "dup b" },
      { codehash: AMFIRE_HASH, name: "bad kind", kind: "timelock" },
      "not an object",
      { codehash: AMFIRE_HASH, name: "good one" },
    ],
  });
  assert.equal(entries.length, 2);
  assert.equal(entries[0].name, "dup a");
  assert.equal(entries[1].name, "good one");
  assert.ok(errors.length >= 4, errors.join("; "));
  assert.deepEqual(parseAllowlistFile("nope").errors, [
    'allowlist must be a JSON array of entries, or an object with an "entries" array',
  ]);
});

test("mergeAllowlist: user entries win on collision, bundled entries survive", () => {
  const merged = mergeAllowlist([
    {
      name: "Our v1.3.0",
      kind: "safe-singleton" as const,
      codehash: SAFE_V130,
      referenceAddress: "0x0000000000000000000000000000000000000000",
      source: "",
      verifiedAtBlock: 0,
      verifiedAt: "",
    },
    {
      name: "Our timelock",
      kind: "other" as const,
      codehash: SOME_HASH,
      referenceAddress: "0x0000000000000000000000000000000000000000",
      source: "",
      verifiedAtBlock: 0,
      verifiedAt: "",
    },
  ]);
  assert.equal(merged[SAFE_V130].name, "Our v1.3.0");
  assert.equal(merged[SOME_HASH].name, "Our timelock");
  assert.equal(merged[AMFIRE_HASH].name, "Ambire");
});
