import {
  type CctpChainName,
  type CctpMessageStatus,
  toChain,
  toChainName,
  trackCctpMessage,
} from "@satora/swap";
import { Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { GetSwapResponse } from "../../../api";
import { CctpBridgeSteps, deriveCctpBridgeSteps } from "./CctpBridgeSteps";
import {
  getBridgeInfo,
  getDirectionConfig,
  getSwapDisplayInfo,
} from "./config";
import { AddressRow, AmountRow, CrossChainStatusRow } from "./DetailRows";
import { SuccessLayout } from "./SuccessLayout";

export function CctpDetails({ swapData }: { swapData: GetSwapResponse }) {
  const [copiedAddress, setCopiedAddress] = useState<string | null>(null);
  const handleCopy = async (address: string) => {
    try {
      await navigator.clipboard.writeText(address);
      setCopiedAddress(address);
      setTimeout(() => setCopiedAddress(null), 2000);
    } catch (err) {
      console.error("Failed to copy:", err);
    }
  };

  const config = getDirectionConfig(swapData);
  const { sourceSymbol, targetSymbol, sourceNetwork, targetNetwork } =
    getSwapDisplayInfo(swapData);
  const bridgeInfo = getBridgeInfo(swapData);
  const bridgeTxHash = bridgeInfo.claimTxHash;

  // CCTP tracking state
  const [cctpStatus, setCctpStatus] = useState<CctpMessageStatus | null>(null);
  const [cctpAmount, setCctpAmount] = useState<string | null>(null);
  const [cctpFee, setCctpFee] = useState<string | null>(null);
  const [cctpError, setCctpError] = useState<string | null>(null);
  // Set when the server relayed the mint itself (Polygon, Ethereum).
  const recordedMintTx =
    "bridge_target_txid" in swapData
      ? (swapData.bridge_target_txid ?? null)
      : null;
  const [mintTxHash, setMintTxHash] = useState<string | null>(recordedMintTx);

  // Once any run reaches COMPLETE the delivery is a settled on-chain fact;
  // a later run erroring (remount, poll timeout, IRIS hiccup) must never
  // regress the display. Ref rather than state so racing closures see it.
  const completeRef = useRef(false);

  useEffect(() => {
    if (!bridgeTxHash || !bridgeInfo.sourceChainName) return;
    let cancelled = false;
    const abort = new AbortController();

    trackCctpMessage({
      sourceChain: bridgeInfo.sourceChainName as CctpChainName,
      txHash: bridgeTxHash,
      pollIntervalMs: 5_000,
      timeoutMs: 600_000,
      signal: abort.signal,
      onStatusChange: (status) => {
        if (!cancelled) setCctpStatus(status);
      },
    })
      .then((result) => {
        completeRef.current = true;
        if (!cancelled) {
          setCctpStatus("COMPLETE");
          setCctpAmount(result.amount ?? null);
          setCctpFee(result.feeExecuted ?? null);
          if (result.forwardTxHash) setMintTxHash(result.forwardTxHash);
          setCctpError(null);
        }
      })
      .catch((err) => {
        if (!cancelled && !completeRef.current) setCctpError(String(err));
      });

    return () => {
      cancelled = true;
      abort.abort();
    };
  }, [bridgeTxHash, bridgeInfo.sourceChainName]);

  // Derive cross-chain status for the shared component. COMPLETE wins over
  // a recorded error: arrival is a settled fact, later tracking noise isn't.
  // A mint the server already recorded is a settled fact; IRIS lagging
  // behind it (404 → PENDING) must not regress the display.
  const effectiveStatus: CctpMessageStatus | null = recordedMintTx
    ? "COMPLETE"
    : cctpStatus;
  const bridgeStatusKind: "pending" | "complete" | "error" =
    effectiveStatus === "COMPLETE"
      ? "complete"
      : cctpError
        ? "error"
        : "pending";

  const sourceChainId = toChain(bridgeInfo.sourceChainName ?? "Arbitrum");
  const sourceChainLabel = toChainName(sourceChainId);
  const targetChainId = toChain(targetNetwork);
  const steps = deriveCctpBridgeSteps({
    sourceChain: sourceChainId,
    targetChain: targetChainId,
    targetNetwork,
    burnTxHash: bridgeTxHash,
    mintTxHash,
    status: effectiveStatus,
  });
  const fmtUsdc = (units: string) =>
    (Number(units) / 1e6).toLocaleString(undefined, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 6,
    });

  const statusText =
    cctpStatus === "CONFIRMING"
      ? "Confirming..."
      : cctpStatus === "FORWARDING"
        ? `Forwarding to ${targetNetwork}...`
        : `Bridging to ${targetNetwork}...`;

  const description =
    effectiveStatus === "COMPLETE" ? (
      <>
        Arrived on {targetNetwork}.
        {cctpAmount && (
          <>
            {" "}
            Received {fmtUsdc(cctpAmount)} {targetSymbol}.
          </>
        )}
      </>
    ) : cctpError ? (
      <>
        Tracking failed. Your funds are safe - CCTP will deliver them to{" "}
        {targetNetwork} automatically.
      </>
    ) : (
      <>
        Bridging from {bridgeInfo.sourceChainName} to {targetNetwork} via CCTP.
        Usually 1-2 min.
      </>
    );

  return (
    <SuccessLayout
      swapData={swapData}
      copiedAddress={copiedAddress}
      onCopyAddress={handleCopy}
      sourceSymbol={sourceSymbol}
      targetSymbol={targetSymbol}
      targetChainOverride={toChain(targetNetwork)}
      inProgress={
        bridgeStatusKind === "complete"
          ? undefined
          : {
              title: `Bridging to ${targetNetwork}…`,
              subtitle: `Swap done. Circle is moving your ${targetSymbol} to ${targetNetwork}. You can close this page; it arrives on its own.`,
            }
      }
    >
      <div className="bg-muted/50 w-full max-w-md space-y-3 rounded-lg p-4">
        <AmountRow label="Amount Sent">
          {config.sourceAmount} {sourceSymbol} on {sourceNetwork}
        </AmountRow>
        <AmountRow label="Amount Received">
          {effectiveStatus !== "COMPLETE" ? (
            <span className="flex items-center gap-1.5">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-amber-500" />
              <span className="text-muted-foreground">pending</span>
            </span>
          ) : cctpAmount ? (
            <>
              {(Number(cctpAmount) / 1e6).toLocaleString(undefined, {
                minimumFractionDigits: 2,
                maximumFractionDigits: 6,
              })}{" "}
              {targetSymbol} on {targetNetwork}
            </>
          ) : (
            <>
              {config.targetAmount} {targetSymbol} on {targetNetwork}
            </>
          )}
        </AmountRow>

        {config.targetAddress && (
          <AddressRow
            label="Sent to Address"
            address={config.targetAddress}
            chain={toChain(targetNetwork)}
            copiedAddress={copiedAddress}
            onCopy={handleCopy}
          />
        )}

        <div className="border-border border-t pt-3">
          <CctpBridgeSteps
            swapData={swapData}
            sourceChain={sourceChainId}
            sourceNetwork={sourceChainLabel}
            targetChain={targetChainId}
            targetNetwork={targetNetwork}
            sentLabel={`${config.targetAmount} ${targetSymbol}`}
            receivedLabel={
              effectiveStatus === "COMPLETE"
                ? cctpAmount
                  ? `${fmtUsdc(cctpAmount)} ${targetSymbol}`
                  : "Delivered"
                : "Pending"
            }
            steps={steps}
          />
        </div>

        <AmountRow label="Bridge">Circle CCTP · Fast</AmountRow>
        {cctpFee && (
          <AmountRow label="Bridge fee">
            {fmtUsdc(cctpFee)} {targetSymbol}
          </AmountRow>
        )}
        {bridgeStatusKind === "pending" && (
          <AmountRow label="Estimated time">~1 min</AmountRow>
        )}

        <CrossChainStatusRow
          status={bridgeStatusKind}
          statusText={statusText}
          description={description}
        />
      </div>
    </SuccessLayout>
  );
}
