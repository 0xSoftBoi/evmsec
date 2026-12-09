import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress } from "ethers";
import {
  KNOWN_DELEGATES,
  ZERO_ADDRESS,
  classifyDelegation,
  isDelegationDesignator,
  parseDelegation,
} from "./delegation-core.js";
import { codehashOf, entryForAddress } from "./codehash-core.js";

const UNKNOWN_DELEGATE = "0x1111111111111111111111111111111111111111";
const UNKNOWN_CODE = `0xef0100${UNKNOWN_DELEGATE.slice(2)}`;
const KNOWN_DELEGATE = getAddress("0x63c0c19a282a1b52b07dd5a65b58948a07dae32b"); // MetaMask Delegation Framework
const KNOWN_CODE = `0xef0100${KNOWN_DELEGATE.slice(2)}`;
const SOME_CONTRACT_CODE = "0x608060405234801561000f575f5ffd5b50"; // ordinary init/runtime bytes, not a designator
const DELEGATE_CONTRACT_CODE = "0x608060405234801561000f575f5ffd5b50";

test("isDelegationDesignator: true for a valid designator and malformed 0xef code, false otherwise", () => {
  assert.equal(isDelegationDesignator(UNKNOWN_CODE), true);
  assert.equal(isDelegationDesignator(`0xef0100${"11".repeat(19)}`), true);
  assert.equal(isDelegationDesignator("0x"), false);
  assert.equal(isDelegationDesignator(SOME_CONTRACT_CODE), false);
});

test("parseDelegation: empty code is not delegated", () => {
  assert.deepEqual(parseDelegation("0x"), { state: "not-delegated", delegate: null });
  assert.deepEqual(parseDelegation(""), { state: "not-delegated", delegate: null });
});

test("parseDelegation: exact 23-byte 0xef0100 designator yields the delegate, checksummed", () => {
  assert.deepEqual(parseDelegation(UNKNOWN_CODE), { state: "delegated", delegate: UNKNOWN_DELEGATE });
  // case-insensitive prefix and delegate hex
  assert.deepEqual(parseDelegation(UNKNOWN_CODE.toUpperCase().replace("0X", "0x")), {
    state: "delegated",
    delegate: UNKNOWN_DELEGATE,
  });
});

test("parseDelegation: 0xef0100 with a short delegate is malformed, not a delegation", () => {
  assert.equal(parseDelegation(`0xef0100${"11".repeat(19)}`).state, "malformed");
});

test("parseDelegation: 0xef0100 with extra trailing bytes is malformed", () => {
  assert.equal(parseDelegation(`${UNKNOWN_CODE}00`).state, "malformed");
});

test("parseDelegation: other 0xef-prefixed code is malformed (reserved prefix, EIP-3541)", () => {
  assert.equal(parseDelegation("0xef0101" + "11".repeat(20)).state, "malformed");
});

test("parseDelegation: ordinary contract code is a contract, not a delegation", () => {
  assert.deepEqual(parseDelegation(SOME_CONTRACT_CODE), { state: "contract", delegate: null });
});

test("KNOWN_DELEGATES: six audited implementations from ethereum.org", () => {
  assert.equal(Object.keys(KNOWN_DELEGATES).length, 6);
  for (const [addr, info] of Object.entries(KNOWN_DELEGATES)) {
    assert.equal(addr, getAddress(addr), `${addr} must be EIP-55 checksummed`);
    assert.ok(info.name.length > 0);
    assert.ok(info.source.startsWith("https://"));
  }
});

test("KNOWN_DELEGATES: the MetaMask framework address is known, not a denylist entry", () => {
  // The Oct 2026 research report named 0x63c0…ae32b as an Inferno drainer;
  // ethereum.org lists the same address as MetaMask's audited delegation
  // framework. The primary source wins — this test pins that resolution so a
  // future denylist cannot silently re-flag it.
  assert.ok(KNOWN_DELEGATES[KNOWN_DELEGATE]);
  assert.equal(KNOWN_DELEGATES[KNOWN_DELEGATE].name, "MetaMask Delegation Framework");
});

test("classifyDelegation: plain EOA is ok, not delegated", () => {
  const v = classifyDelegation({ code: "0x" });
  assert.equal(v.kind, "not-delegated");
  assert.equal(v.risk, "info");
  assert.equal(v.fail, false);
  assert.equal(v.delegate, null);
});

test("classifyDelegation: contract target is out of scope, not a pass/fail on delegation", () => {
  const v = classifyDelegation({ code: SOME_CONTRACT_CODE });
  assert.equal(v.kind, "contract");
  assert.equal(v.fail, false);
});

test("classifyDelegation: malformed designator is elevated, not critical", () => {
  const v = classifyDelegation({ code: `0xef0100${"11".repeat(19)}` });
  assert.equal(v.kind, "malformed");
  assert.equal(v.risk, "elevated");
  assert.equal(v.fail, false);
});

test("classifyDelegation: zero-address delegate is the revocation pattern, not a drain risk", () => {
  const v = classifyDelegation({ code: `0xef0100${"00".repeat(20)}`, delegateCode: "0x" });
  assert.equal(v.kind, "delegated-zero");
  assert.equal(v.delegate, ZERO_ADDRESS);
  assert.equal(v.fail, false);
});

test("classifyDelegation: unknown contract delegate is critical and fails", () => {
  const v = classifyDelegation({ code: UNKNOWN_CODE, delegateCode: DELEGATE_CONTRACT_CODE });
  assert.equal(v.kind, "delegated-unknown");
  assert.equal(v.risk, "critical");
  assert.equal(v.fail, true);
  assert.equal(v.delegate, UNKNOWN_DELEGATE);
  assert.ok(v.summary.includes(UNKNOWN_DELEGATE));
});

test("classifyDelegation: delegate code not fetched fails closed (unknown, critical)", () => {
  const v = classifyDelegation({ code: UNKNOWN_CODE });
  assert.equal(v.kind, "delegated-unknown");
  assert.equal(v.fail, true);
});

test("classifyDelegation: delegate with no code on this chain is elevated, not critical", () => {
  for (const delegateCode of [null, "0x"]) {
    const v = classifyDelegation({ code: UNKNOWN_CODE, delegateCode });
    assert.equal(v.kind, "delegated-eoa");
    assert.equal(v.risk, "elevated");
    assert.equal(v.fail, false);
  }
});

test("classifyDelegation: known audited delegate with code on this chain is ok", () => {
  // "Known" is codehash-backed: the delegate code's hash must match the
  // bundled allowlist entry for MetaMask's framework — pass the real hash
  // (a fake code sample can never hash to it).
  const metamaskHash = entryForAddress(KNOWN_DELEGATE)!.codehash;
  const v = classifyDelegation({
    code: KNOWN_CODE,
    delegateCode: DELEGATE_CONTRACT_CODE,
    delegateCodehash: metamaskHash,
  });
  assert.equal(v.kind, "delegated-known");
  assert.equal(v.risk, "info");
  assert.equal(v.fail, false);
  assert.equal(v.knownName, "MetaMask Delegation Framework");
  assert.equal(v.codehashMatch, "address-and-hash");
  assert.equal(v.delegateCodehash, metamaskHash);
});

test("classifyDelegation: same bytecode at a fresh address is known by codehash", () => {
  // The address is not a canonical deployment, but the codehash matches
  // Ambire's vetted bytecode — the implementation, redeployed.
  const ambireHash = entryForAddress("0x5A7FC11397E9a8AD41BF10bf13F22B0a63f96f6d")!.codehash;
  const v = classifyDelegation({
    code: UNKNOWN_CODE,
    delegateCode: DELEGATE_CONTRACT_CODE,
    delegateCodehash: ambireHash,
  });
  assert.equal(v.kind, "delegated-known");
  assert.equal(v.knownName, "Ambire");
  assert.equal(v.codehashMatch, "hash-only");
  assert.equal(v.fail, false);
});

test("classifyDelegation: known address with a mismatched codehash is critical", () => {
  // The canonical address running different bytecode — the redeploy attack
  // a codehash exists to catch. An address-only match would pass it.
  const v = classifyDelegation({
    code: KNOWN_CODE,
    delegateCode: DELEGATE_CONTRACT_CODE,
    delegateCodehash: codehashOf(DELEGATE_CONTRACT_CODE),
  });
  assert.equal(v.kind, "delegated-mismatch");
  assert.equal(v.risk, "critical");
  assert.equal(v.fail, true);
  assert.equal(v.knownName, "MetaMask Delegation Framework");
  assert.equal(v.codehashMatch, "mismatch");
});

test("classifyDelegation: known delegate with no code on this chain is not 'known' here", () => {
  // If the implementation isn't deployed on this chain, nothing executes
  // here — but the delegation may be live elsewhere.
  const v = classifyDelegation({ code: KNOWN_CODE, delegateCode: "0x" });
  assert.equal(v.kind, "delegated-eoa");
  assert.equal(v.fail, false);
});

test("classifyDelegation: a caller-supplied known list overrides the bundled one", () => {
  const hash = codehashOf(DELEGATE_CONTRACT_CODE);
  const v = classifyDelegation({
    code: UNKNOWN_CODE,
    delegateCode: DELEGATE_CONTRACT_CODE,
    knownDelegates: { [UNKNOWN_DELEGATE]: { name: "My vetted delegate", source: "https://example.com" } },
    allowlist: {
      [hash]: {
        name: "My vetted delegate",
        kind: "7702-delegate",
        codehash: hash,
        referenceAddress: UNKNOWN_DELEGATE,
        source: "https://example.com",
        verifiedAtBlock: 0,
        verifiedAt: "",
      },
    },
  });
  assert.equal(v.kind, "delegated-known");
  assert.equal(v.knownName, "My vetted delegate");
  assert.equal(v.fail, false);
});
