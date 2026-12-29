import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadChunk } from "./loadChunk";

const ENTRY = "/assets/index-old.js";
const page = (entry: string) =>
  `<script type="module" crossorigin src="${entry}"></script>`;

describe("loadChunk", () => {
  const reload = vi.fn();
  const stored = new Map<string, string>();
  let served: () => Promise<Response>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    reload.mockReset();
    stored.clear();
    served = async () => new Response(page(ENTRY));
    vi.stubGlobal("document", {
      querySelector: () => ({ getAttribute: () => ENTRY }),
    });
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
    });
    vi.stubGlobal("window", { location: { reload } });
    vi.stubGlobal("fetch", () => served());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("retries a dropped connection without reloading", async () => {
    served = () => Promise.reject(new TypeError("offline"));
    const load = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("dropped"))
      .mockRejectedValueOnce(new TypeError("dropped"))
      .mockResolvedValue("module");
    const result = loadChunk(load, { mayReload: true });
    await vi.runAllTimersAsync();
    expect(await result).toBe("module");
    expect(load).toHaveBeenCalledTimes(3);
    expect(reload).not.toHaveBeenCalled();
  });

  it("gives up after the last attempt with the original error", async () => {
    const load = vi.fn().mockRejectedValue(new TypeError("gone"));
    const result = expect(loadChunk(load, { attempts: 3 })).rejects.toThrow(
      "gone",
    );
    await vi.runAllTimersAsync();
    await result;
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("reloads once when a new deploy replaced this tab's chunks", async () => {
    served = async () => new Response(page("/assets/index-new.js"));
    const load = vi.fn().mockRejectedValue(new TypeError("404"));
    void loadChunk(load, { mayReload: true });
    await vi.runAllTimersAsync();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledTimes(1);

    // Still on the old entry after the reload (stale cache): no loop.
    const again = expect(
      loadChunk(load, { mayReload: true, attempts: 3 }),
    ).rejects.toThrow("404");
    await vi.runAllTimersAsync();
    await again;
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("reloads once when retrying never helps on a live connection", async () => {
    // Safari keeps a failed module failed until the page is reloaded.
    const load = vi.fn().mockRejectedValue(new TypeError("cached failure"));
    void loadChunk(load, { mayReload: true });
    await vi.runAllTimersAsync();
    expect(load.mock.calls.length).toBeGreaterThan(2);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("never reloads for a chunk loaded during a swap action", async () => {
    served = async () => new Response(page("/assets/index-new.js"));
    const load = vi.fn().mockRejectedValue(new TypeError("404"));
    const result = expect(loadChunk(load, { attempts: 2 })).rejects.toThrow();
    await vi.runAllTimersAsync();
    await result;
    expect(reload).not.toHaveBeenCalled();
  });

  it("does not take an error page for a new deploy", async () => {
    served = async () => new Response("bad gateway", { status: 502 });
    const load = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("502"))
      .mockResolvedValue("module");
    const result = loadChunk(load, { mayReload: true });
    await vi.runAllTimersAsync();
    expect(await result).toBe("module");
    expect(reload).not.toHaveBeenCalled();
  });
});
