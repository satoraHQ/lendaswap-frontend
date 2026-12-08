import type { CctpMessageStatus } from "@satora/swap";
import { describe, expect, it } from "vitest";
import { deriveCctpBridgeSteps } from "./CctpBridgeSteps";

const BURN = `0x${"a".repeat(64)}`;
const MINT = `0x${"b".repeat(64)}`;

function states(status: CctpMessageStatus | null, mint: string | null = null) {
  return deriveCctpBridgeSteps({
    sourceChain: "42161",
    targetChain: "137",
    targetNetwork: "Polygon",
    burnTxHash: BURN,
    mintTxHash: mint,
    status,
  }).map((s) => s.state);
}

describe("deriveCctpBridgeSteps", () => {
  it("waits on the attestation before IRIS knows the burn", () => {
    expect(states(null)).toEqual(["done", "active", "waiting"]);
    expect(states("PENDING")).toEqual(["done", "active", "waiting"]);
    expect(states("CONFIRMING")).toEqual(["done", "active", "waiting"]);
  });

  it("moves to the mint once attested", () => {
    expect(states("FORWARDING")).toEqual(["done", "done", "active"]);
  });

  it("marks every step done on delivery and links the mint", () => {
    const steps = deriveCctpBridgeSteps({
      sourceChain: "42161",
      targetChain: "137",
      targetNetwork: "Polygon",
      burnTxHash: BURN,
      mintTxHash: MINT,
      status: "COMPLETE",
    });
    expect(steps.map((s) => s.state)).toEqual(["done", "done", "done"]);
    expect(steps[0].href).toBe(`https://arbiscan.io/tx/${BURN}`);
    expect(steps[2].href).toBe(`https://polygonscan.com/tx/${MINT}`);
  });

  it("fails only the mint when forwarding fails", () => {
    expect(states("FAILED")).toEqual(["done", "done", "error"]);
  });
});
