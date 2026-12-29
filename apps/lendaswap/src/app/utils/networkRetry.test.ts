import { describe, expect, it } from "vitest";
import { isNetworkError } from "./networkRetry";

describe("isNetworkError", () => {
  it.each([
    "Failed to fetch", // Chrome
    "network error", // Chrome, connection lost while reading the body
    "NetworkError when attempting to fetch resource.", // Firefox
    "Load failed", // Safari
    "The Internet connection appears to be offline.", // older Safari
  ])("recognises a request without a response: %s", (message) => {
    expect(isNetworkError(new TypeError(message))).toBe(true);
  });

  it("leaves server refusals and bugs alone", () => {
    expect(
      isNetworkError(new Error('Failed to get quote: "network fee too high"')),
    ).toBe(false);
    expect(
      isNetworkError(new TypeError("Cannot read properties of undefined")),
    ).toBe(false);
  });
});
