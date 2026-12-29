import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QuoteResponse } from "../api";
import { type UseQuoteParams, type UseQuoteResult, useQuote } from "./useQuote";

const { getQuote } = vi.hoisted(() => ({ getQuote: vi.fn() }));
vi.mock("../api", () => ({ api: { getQuote } }));

const PAIR = {
  sourceChain: "Lightning",
  sourceToken: "btc",
  targetChain: "42161",
  targetToken: "0xaf88",
  bridgeRecipientSetup: false,
} as UseQuoteParams;

const quoteFor = (net_target_amount: number) =>
  ({ net_target_amount }) as unknown as QuoteResponse;
const networkError = () => new TypeError("Failed to fetch");

let page: EventTarget & { hidden: boolean };
let browser: { onLine: boolean };
let root: Root;
let hook: UseQuoteResult;

function Probe(params: UseQuoteParams) {
  hook = useQuote(params);
  return null;
}
function render(params: UseQuoteParams) {
  return act(async () => root.render(createElement(Probe, params)));
}
const refresh = (sourceAmount: number) =>
  act(async () => {
    hook.refresh({ sourceAmount });
  });
const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

beforeEach(async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});
  getQuote.mockReset();

  // The hook renders nothing, so React only needs event targets, not a DOM.
  page = Object.assign(new EventTarget(), { hidden: false, nodeType: 9 });
  browser = { onLine: true };
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }),
  );
  vi.stubGlobal("document", page);
  vi.stubGlobal("navigator", browser);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    nodeName: "DIV",
    tagName: "DIV",
    ownerDocument: page,
  });
  root = createRoot(container as unknown as HTMLElement);
  await render(PAIR);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("useQuote without a network", () => {
  it("retries after 1, 2, 4, 8, then every 15s until it gets a quote", async () => {
    getQuote.mockRejectedValue(networkError());
    await refresh(330_000);
    let calls = 1;
    for (const seconds of [1, 2, 4, 8, 15, 15]) {
      await advance(seconds * 1_000 - 1);
      expect(getQuote).toHaveBeenCalledTimes(calls);
      await advance(1);
      expect(getQuote).toHaveBeenCalledTimes(++calls);
      expect(hook.statusOf({ sourceAmount: 330_000 })).toBe("loading");
    }

    getQuote.mockResolvedValue(quoteFor(160));
    await advance(15_000);
    expect(hook.quote).toEqual(quoteFor(160));
    expect(hook.statusOf({ sourceAmount: 330_000 })).toBe("ready");
    await advance(60_000);
    expect(getQuote).toHaveBeenCalledTimes(calls + 1);
  });

  it("retries at once when the browser comes back online", async () => {
    getQuote.mockRejectedValueOnce(networkError());
    getQuote.mockResolvedValue(quoteFor(160));
    await refresh(330_000);
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    expect(getQuote).toHaveBeenCalledTimes(2);
    expect(hook.quote).toEqual(quoteFor(160));
  });

  it("sends nothing while offline or hidden", async () => {
    getQuote.mockRejectedValueOnce(networkError());
    getQuote.mockResolvedValue(quoteFor(160));
    browser.onLine = false;
    page.hidden = true;
    await refresh(330_000);
    await advance(60_000);
    browser.onLine = true;
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    expect(getQuote).toHaveBeenCalledTimes(1);
    page.hidden = false;
    await act(async () => {
      page.dispatchEvent(new Event("visibilitychange"));
    });
    expect(getQuote).toHaveBeenCalledTimes(2);
  });

  it("never has two requests in flight", async () => {
    getQuote.mockRejectedValueOnce(networkError());
    getQuote.mockReturnValue(new Promise(() => {}));
    await refresh(330_000);
    await advance(1_000);
    window.dispatchEvent(new Event("online"));
    await advance(60_000);
    expect(getQuote).toHaveBeenCalledTimes(2);
  });

  it("drops the retry for a newer quote", async () => {
    getQuote.mockRejectedValueOnce(networkError());
    getQuote.mockResolvedValue(quoteFor(63));
    await refresh(330_000);
    await refresh(130_000);
    await advance(60_000);
    expect(getQuote.mock.calls.map(([r]) => r.sourceAmount)).toEqual([
      330_000, 130_000,
    ]);
    expect(hook.quote).toEqual(quoteFor(63));
  });

  it("stops retrying when cancelled, on a pair change and on unmount", async () => {
    getQuote.mockRejectedValue(networkError());
    await refresh(330_000);
    hook.cancel();
    await advance(60_000);
    expect(getQuote).toHaveBeenCalledTimes(1);

    await refresh(330_000);
    expect(getQuote).toHaveBeenCalledTimes(2);
    await render({ ...PAIR, targetToken: "0xfd08" });
    await advance(60_000);
    expect(getQuote).toHaveBeenCalledTimes(2);

    await refresh(330_000);
    expect(getQuote).toHaveBeenCalledTimes(3);
    await act(async () => root.unmount());
    await advance(60_000);
    expect(getQuote).toHaveBeenCalledTimes(3);
  });
});

describe("useQuote never passes an old quote off as current", () => {
  beforeEach(async () => {
    getQuote.mockResolvedValueOnce(quoteFor(63));
    await refresh(130_000);
    expect(hook.statusOf({ sourceAmount: 130_000 })).toBe("ready");
  });

  it("before and while another amount is quoted", async () => {
    expect(hook.statusOf({ sourceAmount: 330_000 })).toBe("loading");
    expect(hook.statusOf({ targetAmount: 130_000 })).toBe("loading");
    getQuote.mockRejectedValue(networkError());
    await refresh(330_000);
    await advance(30_000);
    expect(hook.statusOf({ sourceAmount: 330_000 })).toBe("loading");
  });

  it.each([
    "Failed to get quote: 400 amount too small",
    "Failed to get quote: 500 Internal Server Error",
  ])("after the server answered: %s", async (message) => {
    getQuote.mockRejectedValue(new Error(message));
    await refresh(330_000);
    await advance(60_000);
    expect(hook.statusOf({ sourceAmount: 330_000 })).toBe("failed");
    // A refusal is an answer: no retry on its own, but the next call asks.
    expect(getQuote).toHaveBeenCalledTimes(2);
    getQuote.mockResolvedValue(quoteFor(160));
    await refresh(330_000);
    expect(hook.statusOf({ sourceAmount: 330_000 })).toBe("ready");
  });

  it("when an option that changes the price changes", async () => {
    await render({ ...PAIR, promoCode: "SUMMER" });
    expect(hook.statusOf({ sourceAmount: 130_000 })).toBe("loading");
  });
});
