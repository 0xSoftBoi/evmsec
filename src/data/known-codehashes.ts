/**
 * Bundled codehash allowlist — known-good bytecode, by extcodehash.
 *
 * A codehash is keccak256 of a contract's runtime bytecode — the value
 * `extcodehash` returns on-chain, and the same value evmsec already
 * records in authority snapshots (`keccak256(getCode(address))`). Unlike an
 * address, a codehash is the bytecode itself: the same implementation
 * redeployed at a fresh address has the same codehash, and the canonical
 * address running different bytecode has a different one. That is the
 * whole point — an address match can be faked by redeploying at a fresh
 * address, and a canonical address can be re-occupied by different code
 * (selfdestruct + CREATE2); a codehash match cannot be faked without the
 * exact vetted bytecode.
 *
 * Every entry below was verified live on Ethereum mainnet with a plain
 * `eth_getCode` + keccak256 before being bundled (blocks 26,594,188 and
 * 26,594,194, 2026-12-09 — see the PR description). No entry is copied
 * from memory or from a secondary summary: the reference address for each
 * entry comes from its primary source (safe-deployments for the Safe
 * singletons, ethereum.org's Pectra EIP-7702 guidelines for the delegates),
 * and the codehash was read off-chain from that address's live code.
 *
 * "Known" means the bytecode is the named, audited/vetted implementation —
 * not "safe for this account". A known Safe singleton can still be
 * configured with a malicious owner set; a known 7702 delegate can still be
 * an upgradeable proxy whose logic changes. Confirm the configuration
 * against source, as every other evmsec check says.
 */

export type KnownCodehashKind = "safe-singleton" | "safe-proxy" | "7702-delegate" | "other";

export interface KnownCodehash {
  /** human name, e.g. "Safe singleton v1.3.0". */
  name: string;
  kind: KnownCodehashKind;
  /** 0x + 64 lowercase hex — keccak256 of the runtime bytecode. */
  codehash: string;
  /**
   * Canonical deployment address the codehash was read from — or, for the
   * proxy entry, the verified example proxy whose code produced it. An
   * address is a pointer to where the bytecode was seen, never the
   * identity: the codehash is.
   */
  referenceAddress: string;
  /** primary source for the reference address (not for the codehash — that was read live). */
  source: string;
  /** mainnet block the code was read at. */
  verifiedAtBlock: number;
  verifiedAt: string;
}

const entry = (
  name: string,
  kind: KnownCodehashKind,
  codehash: string,
  referenceAddress: string,
  source: string,
  verifiedAtBlock: number,
): KnownCodehash => ({
  name,
  kind,
  codehash: codehash.toLowerCase(),
  referenceAddress,
  source,
  verifiedAtBlock,
  verifiedAt: "2026-12-09",
});

const LIST: KnownCodehash[] = [
  // ── Safe singletons (safe-global/safe-deployments) ──────────────────────
  entry(
    "Safe singleton v1.0.0",
    "safe-singleton",
    "0xe1f1593df76e69abc2d692792c80f329457551d5e83dde597546a1d58764da80",
    "0xb6029EA3B2c51D09a50B53CA8012FeEB05bDa35A",
    "https://github.com/safe-global/safe-deployments",
    26594188,
  ),
  entry(
    "Safe singleton v1.2.0",
    "safe-singleton",
    "0x2ae2d1231f0d754a7fa4f5e5d0e5554085e1b500d8e09f95aaaaa3f49c0db922",
    "0x6851D6fDFAfD08c0295C392436245E5bc78B0185",
    "https://github.com/safe-global/safe-deployments",
    26594194,
  ),
  entry(
    "Safe singleton v1.3.0",
    "safe-singleton",
    "0xbba688fbdb21ad2bb58bc320638b43d94e7d100f6f3ebaab0a4e4de6304b1c2e",
    "0xd9Db270c1B5E3Bd161E8c8503c55cEABeE709552",
    "https://github.com/safe-global/safe-deployments",
    26594188,
  ),
  entry(
    "Safe singleton v1.3.0 L2",
    "safe-singleton",
    "0x21842597390c4c6e3c1239e434a682b054bd9548eee5e9b1d6a4482731023c0f",
    "0x3E5c63644E683549055b9Be8653de26E0B4CD36E",
    "https://github.com/safe-global/safe-deployments",
    26594194,
  ),
  entry(
    "Safe singleton v1.4.1",
    "safe-singleton",
    "0x1fe2df852ba3299d6534ef416eefa406e56ced995bca886ab7a553e6d0c5e1c4",
    "0x41675C099F32341bf84BFc5382aF534df5C7461a",
    "https://github.com/safe-global/safe-deployments",
    26594188,
  ),
  entry(
    "Safe singleton v1.4.1 L2",
    "safe-singleton",
    "0xb1f926978a0f44a2c0ec8fe822418ae969bd8c3f18d61e5103100339894f81ff",
    "0x29fcB43b46531BcA003ddC8FCB67FFE91900C762",
    "https://github.com/safe-global/safe-deployments",
    26594194,
  ),
  // ── Safe proxy ──────────────────────────────────────────────────────────
  // The proxy is an EIP-1167 minimal proxy whose runtime code embeds the
  // masterCopy (singleton) address, so its codehash is per-singleton. This
  // one was read live from Ethena's former admin Safe
  // (0x3B0AAf6e6fCd4a7cEEf8c92C32DFeA9E64dC1862), whose storage slot 0
  // (masterCopy) reads the v1.3.0 singleton above — the proxy and the
  // singleton it points at were verified together, in the same session.
  entry(
    "Safe proxy (masterCopy v1.3.0 singleton)",
    "safe-proxy",
    "0xb89c1b3bdf2cf8827818646bce9a8f6e372885f8c55e5c07acbd307cb133b000",
    "0x3B0AAf6e6fCd4a7cEEf8c92C32DFeA9E64dC1862",
    "https://github.com/safe-global/safe-deployments",
    26594188,
  ),
  // ── EIP-7702 delegates (ethereum.org Pectra guidelines) ────────────────
  // Reference addresses are the six audited implementations from
  // https://ethereum.org/roadmap/pectra/7702/#known-implementations — the
  // same addresses `delegation-core.ts` already lists as KNOWN_DELEGATES.
  // Each codehash below was read live from that address's code.
  entry(
    "Uniswap Calibur",
    "7702-delegate",
    "0x7fa1bd2edb51499cb83a324acd9d0f35b31774cf8894e26fc13ac0474f4f57a4",
    "0x000000009B1D0aF20D8C6d0A44e162d11F9b8f00",
    "https://github.com/Uniswap/calibur",
    26594188,
  ),
  entry(
    "Alchemy Modular Account",
    "7702-delegate",
    "0xecfc0328ce4d953a4d452e11f54b578fa2d7f2f8126246d1120ca24d11845081",
    "0x69007702764179f14F51cdce752f4f775d74E139",
    "https://github.com/alchemyplatform/modular-account",
    26594188,
  ),
  entry(
    "Ambire",
    "7702-delegate",
    "0x386e55cb86f9a31fdb7926ceab54847aa4542b7a0517216144a956982a21ade3",
    "0x5A7FC11397E9a8AD41BF10bf13F22B0a63f96f6d",
    "https://github.com/AmbireTech/ambire-common",
    26594188,
  ),
  entry(
    "MetaMask Delegation Framework",
    "7702-delegate",
    "0x0b77e469f5603ed1e9ff0e7ee56238b61a8cf7cb3185b33e53e2eeaad50109ab",
    "0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B",
    "https://github.com/MetaMask/delegation-framework",
    26594188,
  ),
  entry(
    "Ethereum Foundation AA team",
    "7702-delegate",
    "0x82c1e6c0f83d22eef579344e8eff26baf24db4dabe5408d681b00d0512bc3ec4",
    "0x4Cd241E8d1510e30b2076397afc7508Ae59C66c9",
    "https://ethereum.org/roadmap/pectra/7702/#known-implementations",
    26594188,
  ),
  entry(
    "Luganodes Pectra Batch Contract",
    "7702-delegate",
    "0xefd29641db95f3a684cb7d7f56821596158b8cf00feb14f46832052fce617e79",
    "0x17c11FDdADac2b341F2455aFe988fec4c3ba26e3",
    "https://github.com/Luganodes/Pectra-Batch-Contract",
    26594188,
  ),
];

/** Bundled allowlist, keyed by lowercase codehash. */
export const KNOWN_CODEHASHES: Record<string, KnownCodehash> = Object.fromEntries(
  LIST.map((e) => [e.codehash.toLowerCase(), e]),
);

/** Bundled allowlist as a list (insertion order: singletons, proxy, delegates). */
export const KNOWN_CODEHASH_LIST: readonly KnownCodehash[] = LIST;
