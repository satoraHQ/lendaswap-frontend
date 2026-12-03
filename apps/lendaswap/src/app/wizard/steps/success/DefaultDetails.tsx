import { useEffect, useState } from "react";
import type { GetSwapResponse } from "../../../api";
import { paymentExplorer } from "../../../utils/payExecution";
import { claimedSats, getDirectionConfig, getSwapDisplayInfo } from "./config";
import { AddressRow, AmountRow, TxHashRow } from "./DetailRows";
import { SuccessLayout } from "./SuccessLayout";

/**
 * For `evm_to_bitcoin`: what the claim transaction paid the user's address,
 * read from the explorer. `undefined` until known (or if it can't be read).
 */
function useReceivedSats(
  swapData: GetSwapResponse,
  claimTxid: string | undefined,
): number | undefined {
  const [sats, setSats] = useState<number>();
  const isEvmToBitcoin = swapData.direction === "evm_to_bitcoin";
  const address = isEvmToBitcoin ? swapData.target_btc_address : undefined;
  // A speed-up replaces the claim and the server keeps the first txid, so
  // prefer this browser's latest broadcast.
  const txid =
    claimTxid ?? (isEvmToBitcoin ? swapData.btc_claim_txid : undefined);
  const explorer = paymentExplorer(swapData.network);
  useEffect(() => {
    setSats(undefined);
    if (!txid || !address) return;
    let cancelled = false;
    fetch(`${explorer}/api/tx/${encodeURIComponent(txid)}`)
      .then((r) => (r.ok ? r.json() : undefined))
      .then((tx) => {
        if (!cancelled && tx) setSats(claimedSats(tx, address));
      })
      .catch((err) => console.error("Failed to load claim tx:", err));
    return () => {
      cancelled = true;
    };
  }, [txid, address, explorer]);
  return sats;
}

export function DefaultDetails({
  swapData,
  claimTxid,
}: {
  swapData: GetSwapResponse;
  /** Last Bitcoin claim this browser broadcast, if any. */
  claimTxid?: string;
}) {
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

  const receivedSats = useReceivedSats(swapData, claimTxid);
  const config = getDirectionConfig(swapData, receivedSats);
  const { sourceSymbol, targetSymbol, sourceNetwork, targetNetwork } =
    getSwapDisplayInfo(swapData);

  return (
    <SuccessLayout
      swapData={swapData}
      copiedAddress={copiedAddress}
      onCopyAddress={handleCopy}
      sourceSymbol={sourceSymbol}
      targetSymbol={targetSymbol}
    >
      <div className="bg-muted/50 w-full max-w-md space-y-3 rounded-lg p-4">
        <AmountRow label="Amount Sent">
          {config.sourceAmount} {sourceSymbol} on {sourceNetwork}
        </AmountRow>
        <AmountRow label="Amount Received">
          {config.targetAmount} {targetSymbol} on {targetNetwork}
        </AmountRow>

        {config.targetAddress && (
          <AddressRow
            label={
              config.isLightning ? "Sent to Invoice/Address" : "Sent to Address"
            }
            address={config.targetAddress}
            chain={swapData.target_token.chain}
            noLink={config.noAddressLink}
            copiedAddress={copiedAddress}
            onCopy={handleCopy}
          />
        )}

        {config.swapTxId && (
          <TxHashRow
            label="Transaction Hash"
            txHash={config.swapTxId}
            chain={config.swapTxChain ?? swapData.target_token.chain}
            copiedAddress={copiedAddress}
            onCopy={handleCopy}
          />
        )}
      </div>
    </SuccessLayout>
  );
}
