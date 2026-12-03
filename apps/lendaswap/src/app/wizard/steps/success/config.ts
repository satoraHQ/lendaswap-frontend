import { toChainName, USDC_ADDRESSES, USDT0_ADDRESSES } from "@satora/swap";
import type { GetSwapResponse } from "../../../api";
import {
  displayDecimals,
  getTargetChainDisplayName,
} from "../../../utils/tokenUtils";

export interface DirectionConfig {
  sourceAmount: string;
  targetAmount: string;
  targetAddress?: string | null;
  isLightning: boolean;
  noAddressLink?: boolean;
  swapTxId?: string | null;
  /** Chain `swapTxId` is on, when it is not the target chain. */
  swapTxChain?: string;
  tweetText: string;
}

export function formatAmount(
  amount: number | string,
  decimals: number,
  maximumFractionDigits = decimals,
): string {
  const value = Number(amount) / 10 ** decimals;
  return value.toLocaleString(undefined, {
    minimumFractionDigits: 0,
    maximumFractionDigits,
  });
}

/**
 * Sats a Bitcoin claim transaction paid to `address`, from an Esplora
 * `/api/tx/{txid}` body. `undefined` when nothing in it pays the address.
 */
export function claimedSats(
  tx: { vout?: { scriptpubkey_address?: string; value?: number }[] },
  address: string,
): number | undefined {
  const outputs = (tx.vout ?? []).filter(
    (o) => o.scriptpubkey_address === address,
  );
  if (outputs.length === 0) return undefined;
  return outputs.reduce((sum, o) => sum + (o.value ?? 0), 0);
}

/**
 * @param receivedSats What the claim transaction actually paid the user, net
 *   of its mining fee. Overrides the quoted `target_amount` (the HTLC
 *   output, before that fee) for `evm_to_bitcoin`.
 */
export function getDirectionConfig(
  swapData: GetSwapResponse,
  receivedSats?: number,
): DirectionConfig {
  const sourceSymbol = swapData.source_token.symbol;
  const targetSymbol = swapData.target_token.symbol;
  const swapDurationSeconds = swapData.created_at
    ? Math.floor((Date.now() - new Date(swapData.created_at).getTime()) / 1000)
    : null;

  const makeTweet = (sent: string, received: string) =>
    `Swapped ${sent} ${sourceSymbol} → ${received} ${targetSymbol} in ${swapDurationSeconds}s on @satoraswaps\n\nTrustless atomic swap via @arkade_os`;

  const sent = formatAmount(
    swapData.source_amount,
    swapData.source_token.decimals,
    displayDecimals(swapData.source_token),
  );
  const received = formatAmount(
    swapData.target_amount,
    swapData.target_token.decimals,
    displayDecimals(swapData.target_token),
  );

  switch (swapData.direction) {
    case "btc_to_arkade":
      return {
        sourceAmount: sent,
        targetAmount: received,
        targetAddress: swapData.target_arkade_address,
        isLightning: false,
        swapTxId: swapData.arkade_claim_txid,
        tweetText: makeTweet(sent, received),
      };
    case "bitcoin_to_evm":
      return {
        sourceAmount: sent,
        targetAmount: received,
        targetAddress:
          swapData.target_evm_address ?? swapData.client_evm_address,
        isLightning: false,
        swapTxId: swapData.evm_claim_txid,
        tweetText: makeTweet(sent, received),
      };
    case "arkade_to_evm": {
      const r = formatAmount(
        swapData.target_amount ?? 0,
        swapData.target_token.decimals,
      );
      return {
        sourceAmount: sent,
        targetAmount: r,
        targetAddress:
          swapData.target_evm_address ?? swapData.client_evm_address,
        isLightning: false,
        swapTxId: swapData.evm_claim_txid,
        tweetText: makeTweet(sent, r),
      };
    }
    case "evm_to_arkade":
      return {
        sourceAmount: sent,
        targetAmount: received,
        targetAddress: swapData.target_arkade_address,
        isLightning: false,
        swapTxId: swapData.btc_claim_txid,
        tweetText: makeTweet(sent, received),
      };
    case "evm_to_bitcoin": {
      // `target_amount` is the HTLC output; the user's claim pays its own
      // mining fee out of it, so show what the claim paid once we know it.
      const net =
        receivedSats === undefined
          ? received
          : formatAmount(
              receivedSats,
              swapData.target_token.decimals,
              displayDecimals(swapData.target_token),
            );
      return {
        sourceAmount: sent,
        targetAmount: net,
        // The user's payout address, not the HTLC it was claimed from.
        targetAddress: swapData.target_btc_address,
        isLightning: false,
        swapTxId: swapData.btc_claim_txid,
        tweetText: makeTweet(sent, net),
      };
    }
    case "lightning_to_arkade":
      return {
        sourceAmount: sent,
        targetAmount: received,
        targetAddress: swapData.target_arkade_address,
        isLightning: false,
        swapTxId: swapData.arkade_claim_txid,
        tweetText: makeTweet(sent, received),
      };
    case "lightning_to_bitcoin":
      return {
        sourceAmount: sent,
        targetAmount: received,
        targetAddress: swapData.target_btc_address,
        isLightning: false,
        swapTxId: swapData.btc_claim_txid,
        tweetText: makeTweet(sent, received),
      };
    case "spark_to_evm":
    case "lightning_to_evm":
      return {
        sourceAmount: sent,
        targetAmount: received,
        targetAddress:
          swapData.target_evm_address ?? swapData.client_evm_address,
        isLightning: false,
        swapTxId: swapData.evm_claim_txid,
        tweetText: makeTweet(sent, received),
      };
    case "bitcoin_to_lightning":
      return {
        sourceAmount: sent,
        targetAmount: received,
        // The payout lands on the user's Lightning invoice — no address
        // to render or link.
        targetAddress: null,
        isLightning: true,
        noAddressLink: true,
        // The server's claim of the user's HTLC, on the source chain.
        swapTxId: swapData.btc_claim_txid,
        swapTxChain: swapData.source_token.chain,
        tweetText: makeTweet(sent, received),
      };
    case "arkade_to_lightning":
      return {
        sourceAmount: sent,
        targetAmount: received,
        // The payout lands on the user's Lightning invoice — no address
        // to render or link.
        targetAddress: null,
        isLightning: true,
        noAddressLink: true,
        swapTxId: swapData.arkade_claim_txid,
        tweetText: makeTweet(sent, received),
      };
    case "evm_to_lightning":
      return {
        sourceAmount: sent,
        targetAmount: received,
        // The payout lands on the user's Lightning invoice — no address
        // to render or link.
        targetAddress: null,
        isLightning: true,
        noAddressLink: true,
        swapTxId: swapData.evm_claim_txid,
        tweetText: makeTweet(sent, received),
      };
  }
}

/**
 * The server serializes `chain` as SCREAMING CASE ("ARBITRUM"), but the
 * SDK's CCTP tables key on title case ("Arbitrum") — normalize here so
 * `trackCctpMessage` can resolve the source domain.
 */
function toCctpCase(chain: string): string {
  return chain.charAt(0).toUpperCase() + chain.slice(1).toLowerCase();
}

export function getBridgeInfo(swapData: GetSwapResponse) {
  switch (swapData.direction) {
    case "arkade_to_evm":
    case "bitcoin_to_evm":
    case "lightning_to_evm":
    case "spark_to_evm":
      return {
        bridgeTargetChain: swapData.bridge_target_chain,
        claimTxHash: swapData.evm_claim_txid,
        sourceChainName: toCctpCase(swapData.chain),
      };
    default:
      return {
        bridgeTargetChain: null,
        claimTxHash: null,
        sourceChainName: null,
      };
  }
}

export function getBridgeType(
  swapData: GetSwapResponse,
): "cctp" | "usdt0" | null {
  const info = getBridgeInfo(swapData);
  if (!info.bridgeTargetChain) return null;

  const tokenId = swapData.target_token.token_id.toLowerCase();
  if (
    Object.values(USDC_ADDRESSES).some((addr) => addr.toLowerCase() === tokenId)
  ) {
    return "cctp";
  }
  if (
    Object.values(USDT0_ADDRESSES).some(
      (addr) => addr.toLowerCase() === tokenId,
    )
  ) {
    return "usdt0";
  }
  return null;
}

export function getSwapDisplayInfo(swapData: GetSwapResponse) {
  return {
    sourceSymbol: swapData.source_token.symbol,
    targetSymbol: swapData.target_token.symbol,
    sourceNetwork: toChainName(swapData.source_token.chain),
    targetNetwork: getTargetChainDisplayName(swapData),
  };
}
