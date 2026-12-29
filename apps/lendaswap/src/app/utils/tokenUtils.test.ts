import {
  type BridgeTokenInfo,
  type Chain,
  getCctpBridgeTokens,
  getUsdt0BridgeTokens,
} from "@satora/swap";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { getTokenIcon, getTokenNetworkIcon } from "./tokenUtils";

const token = (
  chain: string,
  symbol: string,
  token_id = "0x01",
): BridgeTokenInfo => ({
  chain: chain as Chain,
  symbol,
  token_id,
  name: symbol,
  decimals: 8,
});

/** What the server offers: BTC plus the token list in `swap/src/oneinch.rs`. */
const serverTokens = [
  ...["Lightning", "Bitcoin", "Arkade"].map((c) => token(c, "BTC", "btc")),
  ...["30", "31"].map((c) => token(c, "RBTC")),
  ...["USDC", "USDT0", "WBTC"].map((s) => token("137", s)),
  ...["USDC", "USDT", "WBTC", "cirBTC", "XAUt", "tBTC", "EURC", "USAT"].map(
    (s) => token("1", s),
  ),
  ...["USDC", "USDT0", "WBTC", "tBTC", "EURe"].map((s) => token("42161", s)),
];

const offered = [
  ...serverTokens,
  ...getCctpBridgeTokens(),
  ...getUsdt0BridgeTokens(),
];

const unknown = token("123456789", "NOPE");
const placeholder = getTokenIcon(unknown).type;

describe("token icons", () => {
  // Vitest runs without svgr, so our own SVGs have no component to report.
  beforeAll(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("uses one placeholder for an unknown token and network", () => {
    expect(placeholder).toBeTypeOf("function");
    expect(getTokenNetworkIcon(unknown).type).toBe(placeholder);
  });

  it("has an icon for every offered token", () => {
    const missing = offered.filter((t) => getTokenIcon(t).type === placeholder);
    expect(missing).toEqual([]);
  });

  it("has a network badge for every offered token except on Morph", () => {
    const missing = offered.filter(
      (t) => getTokenNetworkIcon(t).type === placeholder,
    );
    expect(missing.map((t) => t.chain)).toEqual(["2818"]);
  });
});
