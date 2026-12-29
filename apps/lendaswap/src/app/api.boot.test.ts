import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sdk = {
  loads: 0,
  failures: 0,
  withAutoClaim: vi.fn(),
  startTracking: vi.fn(async () => {}),
};

function sdkModule() {
  sdk.loads++;
  if (sdk.loads <= sdk.failures) throw new Error("chunk dropped");
  const client = {
    startTracking: sdk.startTracking,
    subscribeToActions: () => () => {},
  };
  // Every builder step chains; `build` yields the client.
  const builder: object = new Proxy(
    {},
    {
      get: (_target, step) => {
        if (step === "then") return undefined;
        if (step === "build") return async () => client;
        return (...args: unknown[]) => {
          if (step === "withAutoClaim") sdk.withAutoClaim(...args);
          return builder;
        };
      },
    },
  );
  return {
    Client: { builder: () => builder },
    IdbSwapStorage: class {},
    IdbWalletStorage: class {
      migratedFromLegacy = false;
    },
  };
}

// The first import of the whole api module is slow on a busy machine.
describe("api at app start", { timeout: 30_000 }, () => {
  beforeEach(() => {
    vi.resetModules();
    // Registered per test: vitest otherwise reuses the first test's module.
    vi.doMock("./sdk", sdkModule);
    sdk.loads = 0;
    sdk.failures = 0;
    sdk.withAutoClaim.mockClear();
    sdk.startTracking.mockClear();
    vi.stubGlobal("localStorage", { getItem: () => null });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("starts auto-claim without waiting for any server read or quote", async () => {
    vi.stubGlobal("fetch", () => new Promise(() => {})); // server never answers
    const { api } = await import("./api");
    void api.getTokens();
    await api.subscribeToActions(() => {});
    expect(sdk.withAutoClaim).toHaveBeenCalledTimes(1);
    expect(sdk.startTracking).toHaveBeenCalledTimes(1);
  });

  it("still starts auto-claim when the SDK chunk first fails to load", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("document", { querySelector: () => null });
    sdk.failures = 1;
    const { api } = await import("./api");
    await api.subscribeToActions(() => {});
    expect(sdk.loads).toBeGreaterThan(1);
    expect(sdk.startTracking).toHaveBeenCalledTimes(1);
  });

  it("serves the form's reads without loading the SDK", async () => {
    const fetched = vi.fn(async () => Response.json({ pairs: [] }));
    vi.stubGlobal("fetch", fetched);
    const { api } = await import("./api");
    await Promise.all([
      api.getTokens(),
      api.getSwapPairs(),
      api.getStatus(),
      api.getVersion(),
    ]);
    expect(fetched).toHaveBeenCalledTimes(4);
    expect(sdk.loads).toBe(0);
  });

  it("asks again for the tokens when the connection drops", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetched = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValue(Response.json({ btc_tokens: [], evm_tokens: [] }));
    vi.stubGlobal("fetch", fetched);
    const { api } = await import("./api");
    expect(await api.getTokens()).toEqual({ btc_tokens: [], evm_tokens: [] });
    expect(fetched).toHaveBeenCalledTimes(2);
  });

  it("reads the pause switch from an unhealthy status response", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json({ healthy: false, swaps_paused: true }, { status: 503 }),
    );
    const { api } = await import("./api");
    expect((await api.getStatus()).swaps_paused).toBe(true);
  });
});
