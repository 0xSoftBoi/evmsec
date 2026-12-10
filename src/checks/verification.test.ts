import { test } from "node:test";
import assert from "node:assert/strict";
import { CheckContext, CheckOptions } from "../check.js";
import { verificationCheck } from "./verification.js";

const TARGET = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"; // USDC, used as an address only
const CODE = "0x60006000";

interface StubResponse {
  ok: boolean;
  status: number;
  body: unknown;
}

type FetchStub = (url: string) => StubResponse | undefined;

/** Route fetch calls to per-URL stubbed responses; Sourcify vs Etherscan by host. */
function stubFetch(handler: FetchStub): () => void {
  const origFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    calls.push(url);
    const res = handler(url);
    if (!res) throw new Error(`unexpected fetch: ${url}`);
    return { ok: res.ok, status: res.status, json: async () => res.body } as Response;
  }) as typeof fetch;
  (globalThis as unknown as { __evmsecFetchCalls: string[] }).__evmsecFetchCalls = calls;
  return () => {
    globalThis.fetch = origFetch;
  };
}

function fetchCalls(): string[] {
  return (globalThis as unknown as { __evmsecFetchCalls: string[] }).__evmsecFetchCalls ?? [];
}

function ctx(opts: CheckOptions, chainId = 1): CheckContext {
  const chain = { key: "ethereum", name: "Ethereum", chainId, explorer: "" } as never;
  return { provider: {} as never, chain, target: TARGET, code: CODE, opts };
}

function sourcify404(url: string): StubResponse | undefined {
  if (url.includes("sourcify.dev")) return { ok: false, status: 404, body: {} };
  return undefined;
}

function etherscanBody(body: unknown, status = 200): StubResponse {
  return { ok: status >= 200 && status < 300, status, body };
}

async function withEnv(key: string | undefined, fn: () => Promise<void>): Promise<void> {
  const prev = process.env.ETHERSCAN_API_KEY;
  try {
    if (key === undefined) delete process.env.ETHERSCAN_API_KEY;
    else process.env.ETHERSCAN_API_KEY = key;
    await fn();
  } finally {
    if (prev === undefined) delete process.env.ETHERSCAN_API_KEY;
    else process.env.ETHERSCAN_API_KEY = prev;
  }
}

test("verification: Sourcify exact match wins; Etherscan never consulted", async () => {
  const restore = stubFetch((url) => {
    if (url.includes("sourcify.dev")) return { ok: true, status: 200, body: { match: "exact_match" } };
    return undefined;
  });
  try {
    await withEnv("env-key", async () => {
      const rep = await verificationCheck.assess(ctx({ failOn: "critical", etherscanApiKey: "flag-key" }));
      assert.equal(rep.severity, "ok");
      assert.equal(rep.evidence["verified by"], "sourcify");
      assert.equal(fetchCalls().length, 1);
      assert.ok(fetchCalls()[0].includes("sourcify.dev"));
    });
  } finally {
    restore();
  }
});

test("verification: Sourcify miss + Etherscan verified via --etherscan-api-key → ok, provider etherscan", async () => {
  const restore = stubFetch((url) => {
    if (url.includes("sourcify.dev")) return sourcify404(url);
    if (url.includes("api.etherscan.io"))
      return etherscanBody({ status: "1", result: [{ SourceCode: "contract C {}" }] });
    return undefined;
  });
  try {
    await withEnv(undefined, async () => {
      const rep = await verificationCheck.assess(ctx({ failOn: "critical", etherscanApiKey: "flag-key-123" }));
      assert.equal(rep.severity, "ok");
      assert.equal(rep.evidence["verified by"], "etherscan");
      assert.equal(rep.evidence.etherscan, "verified");
      const ethUrl = fetchCalls().find((u) => u.includes("api.etherscan.io"));
      assert.ok(ethUrl?.includes("chainid=1"));
      assert.ok(ethUrl?.includes("apikey=flag-key-123"));
      // The key is only ever in the request URL — never in the report.
      assert.ok(!JSON.stringify(rep).includes("flag-key-123"));
    });
  } finally {
    restore();
  }
});

test("verification: --etherscan-api-key wins over ETHERSCAN_API_KEY", async () => {
  let seenUrl = "";
  const restore = stubFetch((url) => {
    if (url.includes("sourcify.dev")) return sourcify404(url);
    if (url.includes("api.etherscan.io")) {
      seenUrl = url;
      return etherscanBody({ status: "1", result: [{ SourceCode: "contract C {}" }] });
    }
    return undefined;
  });
  try {
    await withEnv("env-key-456", async () => {
      const rep = await verificationCheck.assess(ctx({ failOn: "critical", etherscanApiKey: "flag-key-789" }));
      assert.equal(rep.severity, "ok");
      assert.ok(seenUrl.includes("apikey=flag-key-789"));
      assert.ok(!seenUrl.includes("env-key-456"));
    });
  } finally {
    restore();
  }
});

test("verification: ETHERSCAN_API_KEY alone is enough (no flag)", async () => {
  let seenUrl = "";
  const restore = stubFetch((url) => {
    if (url.includes("sourcify.dev")) return sourcify404(url);
    if (url.includes("api.etherscan.io")) {
      seenUrl = url;
      return etherscanBody({ status: "1", result: [{ SourceCode: "contract C {}" }] });
    }
    return undefined;
  });
  try {
    await withEnv("env-key-456", async () => {
      const rep = await verificationCheck.assess(ctx({ failOn: "critical" }));
      assert.equal(rep.severity, "ok");
      assert.ok(seenUrl.includes("apikey=env-key-456"));
    });
  } finally {
    restore();
  }
});

test("verification: Sourcify miss + Etherscan empty SourceCode → unverified, critical", async () => {
  const restore = stubFetch((url) => {
    if (url.includes("sourcify.dev")) return sourcify404(url);
    if (url.includes("api.etherscan.io")) return etherscanBody({ status: "1", result: [{ SourceCode: "" }] });
    return undefined;
  });
  try {
    await withEnv("k", async () => {
      const rep = await verificationCheck.assess(ctx({ failOn: "critical" }));
      assert.equal(rep.severity, "critical");
      assert.equal(rep.evidence.etherscan, "unverified");
    });
  } finally {
    restore();
  }
});

test("verification: no key → fallback skipped, note says how to enable it", async () => {
  const restore = stubFetch((url) => {
    if (url.includes("sourcify.dev")) return sourcify404(url);
    return undefined;
  });
  try {
    await withEnv(undefined, async () => {
      const rep = await verificationCheck.assess(ctx({ failOn: "critical" }));
      assert.equal(rep.severity, "critical");
      assert.equal(rep.evidence.etherscan, undefined);
      assert.equal(fetchCalls().length, 1); // only Sourcify was called
      assert.ok(rep.notes.some((n) => n.includes("ETHERSCAN_API_KEY")));
      assert.ok(rep.notes.some((n) => n.includes("--etherscan-api-key")));
    });
  } finally {
    restore();
  }
});

test("verification: Sourcify down + Etherscan invalid key (status 0) → unknown, not unverified", async () => {
  const restore = stubFetch((url) => {
    if (url.includes("sourcify.dev")) throw new Error("sourcify down");
    if (url.includes("api.etherscan.io"))
      return etherscanBody({ status: "0", message: "Invalid API Key", result: "Invalid API Key" });
    return undefined;
  });
  try {
    await withEnv("bogus-key", async () => {
      const rep = await verificationCheck.assess(ctx({ failOn: "critical" }));
      // Previously this read "unverified" (CI-failing) — an auth error is not
      // evidence the contract is unverified.
      assert.equal(rep.severity, "ok");
      assert.equal(rep.evidence.status, "unknown");
      assert.equal(rep.evidence.etherscan, "unreachable");
      assert.ok(rep.notes.some((n) => n.includes("invalid key")));
    });
  } finally {
    restore();
  }
});

test("verification: Sourcify down + Etherscan rate-limited (status 0) → unknown", async () => {
  const restore = stubFetch((url) => {
    if (url.includes("sourcify.dev")) return { ok: false, status: 500, body: {} };
    if (url.includes("api.etherscan.io"))
      return etherscanBody({ status: "0", message: "Max rate limit reached", result: "Max rate limit reached" });
    return undefined;
  });
  try {
    await withEnv("k", async () => {
      const rep = await verificationCheck.assess(ctx({ failOn: "critical" }));
      assert.equal(rep.severity, "ok");
      assert.equal(rep.evidence.status, "unknown");
    });
  } finally {
    restore();
  }
});

test("verification: Sourcify down + Etherscan says unverified → unknown, not unverified", async () => {
  const restore = stubFetch((url) => {
    if (url.includes("sourcify.dev")) throw new Error("sourcify down");
    if (url.includes("api.etherscan.io")) return etherscanBody({ status: "1", result: [{ SourceCode: "" }] });
    return undefined;
  });
  try {
    await withEnv("k", async () => {
      const rep = await verificationCheck.assess(ctx({ failOn: "critical" }));
      // Mirror of the #56 Etherscan-unreachable rule: Sourcify never answered,
      // so Etherscan's "unverified" cannot settle the verdict alone — Sourcify
      // might hold the source. Previously this read "unverified" (CI-failing).
      assert.equal(rep.severity, "ok");
      assert.equal(rep.evidence.status, "unknown");
      assert.equal(rep.evidence.etherscan, "unverified");
    });
  } finally {
    restore();
  }
});

test("verification: Sourcify down + Etherscan verified → ok, provider etherscan", async () => {
  const restore = stubFetch((url) => {
    if (url.includes("sourcify.dev")) throw new Error("sourcify down");
    if (url.includes("api.etherscan.io"))
      return etherscanBody({ status: "1", result: [{ SourceCode: "contract C {}" }] });
    return undefined;
  });
  try {
    await withEnv("k", async () => {
      const rep = await verificationCheck.assess(ctx({ failOn: "critical" }));
      assert.equal(rep.severity, "ok");
      assert.equal(rep.evidence["verified by"], "etherscan");
    });
  } finally {
    restore();
  }
});

test("verification: Etherscan HTTP 500 → unreachable, verdict unknown (fallback incomplete)", async () => {
  const restore = stubFetch((url) => {
    if (url.includes("sourcify.dev")) return sourcify404(url);
    if (url.includes("api.etherscan.io")) return etherscanBody({}, 500);
    return undefined;
  });
  try {
    await withEnv("k", async () => {
      const rep = await verificationCheck.assess(ctx({ failOn: "critical" }));
      // Previously this read "critical" on Sourcify's no-match alone — but the
      // fallback was attempted and failed, so Etherscan might hold the source.
      assert.equal(rep.severity, "ok");
      assert.equal(rep.evidence.status, "unknown");
      assert.equal(rep.evidence.etherscan, "unreachable");
    });
  } finally {
    restore();
  }
});

test("verification: malformed Etherscan status-1 (missing result) → unreachable, unknown", async () => {
  const restore = stubFetch((url) => {
    if (url.includes("sourcify.dev")) return sourcify404(url);
    if (url.includes("api.etherscan.io")) return etherscanBody({ status: "1" });
    return undefined;
  });
  try {
    await withEnv("k", async () => {
      const rep = await verificationCheck.assess(ctx({ failOn: "critical" }));
      assert.equal(rep.severity, "ok");
      assert.equal(rep.evidence.status, "unknown");
      assert.equal(rep.evidence.etherscan, "unreachable");
    });
  } finally {
    restore();
  }
});

test("verification: malformed Etherscan status-1 (empty result array) → unreachable, unknown", async () => {
  const restore = stubFetch((url) => {
    if (url.includes("sourcify.dev")) return sourcify404(url);
    if (url.includes("api.etherscan.io")) return etherscanBody({ status: "1", result: [] });
    return undefined;
  });
  try {
    await withEnv("k", async () => {
      const rep = await verificationCheck.assess(ctx({ failOn: "critical" }));
      assert.equal(rep.severity, "ok");
      assert.equal(rep.evidence.status, "unknown");
      assert.equal(rep.evidence.etherscan, "unreachable");
    });
  } finally {
    restore();
  }
});

test("verification: malformed Etherscan status-1 (SourceCode not a string) → unreachable, unknown", async () => {
  const restore = stubFetch((url) => {
    if (url.includes("sourcify.dev")) return sourcify404(url);
    if (url.includes("api.etherscan.io")) return etherscanBody({ status: "1", result: [{ SourceCode: ["text"] }] });
    return undefined;
  });
  try {
    await withEnv("k", async () => {
      const rep = await verificationCheck.assess(ctx({ failOn: "critical" }));
      // Previously a non-string SourceCode with a length read as "verified".
      assert.equal(rep.severity, "ok");
      assert.equal(rep.evidence.status, "unknown");
      assert.equal(rep.evidence.etherscan, "unreachable");
    });
  } finally {
    restore();
  }
});

test("verification: malformed Etherscan status-1 (row without SourceCode) → unreachable, unknown", async () => {
  const restore = stubFetch((url) => {
    if (url.includes("sourcify.dev")) throw new Error("sourcify down");
    if (url.includes("api.etherscan.io")) return etherscanBody({ status: "1", result: [{}] });
    return undefined;
  });
  try {
    await withEnv("k", async () => {
      const rep = await verificationCheck.assess(ctx({ failOn: "critical" }));
      assert.equal(rep.severity, "ok");
      assert.equal(rep.evidence.status, "unknown");
      assert.equal(rep.evidence.etherscan, "unreachable");
    });
  } finally {
    restore();
  }
});

test("verification: malformed Etherscan body (status 1, string result) → unreachable", async () => {
  const restore = stubFetch((url) => {
    if (url.includes("sourcify.dev")) throw new Error("sourcify down");
    if (url.includes("api.etherscan.io")) return etherscanBody({ status: "1", result: "weird" });
    return undefined;
  });
  try {
    await withEnv("k", async () => {
      const rep = await verificationCheck.assess(ctx({ failOn: "critical" }));
      assert.equal(rep.severity, "ok");
      assert.equal(rep.evidence.status, "unknown");
      assert.equal(rep.evidence.etherscan, "unreachable");
    });
  } finally {
    restore();
  }
});

test("verification: Etherscan API key is URL-encoded in the request URL", async () => {
  let seenUrl = "";
  const restore = stubFetch((url) => {
    if (url.includes("sourcify.dev")) return sourcify404(url);
    if (url.includes("api.etherscan.io")) {
      seenUrl = url;
      return etherscanBody({ status: "1", result: [{ SourceCode: "contract C {}" }] });
    }
    return undefined;
  });
  try {
    await withEnv(undefined, async () => {
      // A key containing & = + would otherwise split the query string and
      // corrupt the request (or leak key material into a bogus parameter).
      const rep = await verificationCheck.assess(ctx({ failOn: "critical", etherscanApiKey: "k&y=1+2" }));
      assert.equal(rep.severity, "ok");
      assert.ok(seenUrl.includes("apikey=k%26y%3D1%2B2"));
      assert.ok(!seenUrl.includes("apikey=k&y"));
    });
  } finally {
    restore();
  }
});

test("verification: Etherscan query uses the target chain's chainid", async () => {
  let seenUrl = "";
  const restore = stubFetch((url) => {
    if (url.includes("sourcify.dev")) return sourcify404(url);
    if (url.includes("api.etherscan.io")) {
      seenUrl = url;
      return etherscanBody({ status: "1", result: [{ SourceCode: "contract C {}" }] });
    }
    return undefined;
  });
  try {
    await withEnv("k", async () => {
      const rep = await verificationCheck.assess(ctx({ failOn: "critical" }, 10));
      assert.equal(rep.severity, "ok");
      assert.ok(seenUrl.includes("chainid=10"));
      assert.ok(!seenUrl.includes("chainid=1&"));
    });
  } finally {
    restore();
  }
});
