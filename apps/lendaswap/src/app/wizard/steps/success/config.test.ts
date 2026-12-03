import { describe, expect, it } from "vitest";
import type { GetSwapResponse } from "../../../api";
import { claimedSats, getDirectionConfig } from "./config";

const swap = {
  direction: "evm_to_bitcoin",
  source_amount: "1000000",
  source_token: { symbol: "USDC", decimals: 6, chain: "Arbitrum" },
  target_amount: "1037162",
  target_token: { symbol: "BTC", decimals: 8, chain: "Bitcoin" },
  btc_htlc_address: "bc1phtlc",
  target_btc_address: "bc1quser",
  btc_claim_txid: "abc",
  created_at: new Date().toISOString(),
} as unknown as GetSwapResponse;

describe("evm_to_bitcoin success config", () => {
  it("shows the user's payout address, not the HTLC", () => {
    expect(getDirectionConfig(swap).targetAddress).toBe("bc1quser");
  });

  it("shows the net amount the claim paid once known", () => {
    expect(getDirectionConfig(swap, 1036000).targetAmount).toBe(
      getDirectionConfig({ ...swap, target_amount: "1036000" } as never)
        .targetAmount,
    );
  });
});

describe("claimedSats", () => {
  it("sums outputs paying the address", () => {
    const tx = {
      vout: [
        { scriptpubkey_address: "bc1quser", value: 1036000 },
        { scriptpubkey_address: "bc1qother", value: 5 },
      ],
    };
    expect(claimedSats(tx, "bc1quser")).toBe(1036000);
    expect(claimedSats(tx, "bc1qnone")).toBeUndefined();
  });
});
