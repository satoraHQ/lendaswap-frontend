import { useAppKit } from "@reown/appkit/react";
import { type GetSwapResponse, isBtcOnchain } from "@satora/swap";
import {
  Check,
  CheckCheck,
  Circle,
  Copy,
  ExternalLink,
  Loader2,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  Account,
  Transport,
  Chain as ViemChain,
  WalletClient,
} from "viem";
import { useSwitchChain, useWalletClient } from "wagmi";
import { Button } from "#/components/ui/button";
import { api } from "../../api";
import { SupportErrorBanner } from "../../components/SupportErrorBanner";
import { getSwapById } from "../../db";
import { useBitcoinConfirmations } from "../../hooks/useBitcoinConfirmations";
import {
  formatEta,
  useEvmFundingConfirmations,
} from "../../hooks/useEvmFundingConfirmations";
import { useDerivedSwapActions } from "../../swapActionCenter";
import { buildEvmSigner } from "../../utils/evmSigner";
import {
  deriveSolanaUsdcAta,
  isSolanaTokenAccount,
  resolveSolanaBridgeRecipient,
} from "../../utils/solana";
import {
  displayTargetToken,
  getBlockexplorerTxLink,
  getTokenIcon,
  getTokenNetworkIcon,
  getViemChainById,
  isNativeLockSwap,
} from "../../utils/tokenUtils";

import { WaitingDot } from "../components/WaitingDot";
import { WalletPaidClaim } from "../components/WalletPaidClaim";

/** Directions where the user sends BTC and receives EVM tokens (auto-claim applies) */
function isBtcToEvmDirection(direction: GetSwapResponse["direction"]): boolean {
  return (
    direction === "bitcoin_to_evm" ||
    direction === "arkade_to_evm" ||
    direction === "lightning_to_evm" ||
    direction === "spark_to_evm"
  );
}

/** Directions where the user sends EVM and receives BTC */
function isEvmToBtcDirection(direction: GetSwapResponse["direction"]): boolean {
  return (
    direction === "evm_to_arkade" ||
    direction === "evm_to_bitcoin" ||
    direction === "evm_to_lightning"
  );
}

interface ConfirmingDepositStepProps {
  swapData: GetSwapResponse;
  swapId: string;
  presentation?: "swap" | "pay";
}

/**
 * How long the page's claim backstop waits for the SDK's background
 * auto-claim worker to land the claim before attempting it itself.
 */
const WORKER_CLAIM_GRACE_MS = 15_000;

/** How long to wait before asking again whether the chain claims through RIF Relay. */
const RIF_LOOKUP_RETRY_MS = 10_000;

export function SwapProcessingStep({
  swapData,
  swapId,
  presentation = "swap",
}: ConfirmingDepositStepProps) {
  const [copiedTxId, setCopiedTxId] = useState<string | null>(null);
  const [claimError, setClaimError] = useState<string | null>(null);
  // Set when no key of this wallet controls the claim address: no retry here
  // can claim the swap.
  const [claimUnreachable, setClaimUnreachable] = useState(false);
  const [retryFeeRate, setRetryFeeRate] = useState("");
  const retryWithFee = async () => {
    const rate = Number(retryFeeRate);
    if (!Number.isFinite(rate) || rate <= 0) {
      setClaimError("Enter a positive fee rate in sat/vB.");
      return;
    }
    setIsClaiming(true);
    try {
      const result = await api.claim(swapId, { feeRateSatPerVb: rate });
      if (!result.success) setClaimError(result.message);
      else {
        setClaimError(null);
        if (result.txHash) setClaimTxHash(result.txHash);
      }
    } catch (error) {
      setClaimError(error instanceof Error ? error.message : String(error));
    } finally {
      setIsClaiming(false);
    }
  };
  // The relayed claim's tx hash as the SDK returned it. The server records
  // the same hash on broadcast, but the wizard only refetches the swap on a
  // status change, and the status only moves once the claim mines.
  const [claimTxHash, setClaimTxHash] = useState<string | null>(null);
  // A native lock (RBTC) on a chain served by RIF Relay is claimed by the
  // receiving wallet: it signs the relay request and gets the coin, less the
  // relayer's fee. No background claim: `undefined` while the lookup runs
  // or keeps failing, which is not the same as the chain having no relay.
  const nativeTargetChainId =
    isBtcToEvmDirection(swapData.direction) && isNativeLockSwap(swapData)
      ? (swapData as { evm_chain_id?: number }).evm_chain_id
      : undefined;
  const [walletClaim, setWalletClaim] = useState<boolean | undefined>(
    nativeTargetChainId === undefined ? false : undefined,
  );
  useEffect(() => {
    if (nativeTargetChainId === undefined) {
      setWalletClaim(false);
      return;
    }
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const lookup = () => {
      api
        .getRifRelay(nativeTargetChainId)
        .then((relay) => !cancelled && setWalletClaim(relay !== undefined))
        .catch((error) => {
          console.warn("RIF Relay lookup failed; retrying:", error);
          if (!cancelled) retry = setTimeout(lookup, RIF_LOOKUP_RETRY_MS);
        });
    };
    lookup();
    return () => {
      cancelled = true;
      clearTimeout(retry);
    };
  }, [nativeTargetChainId]);
  const { data: walletClient } = useWalletClient();
  const { switchChainAsync } = useSwitchChain();
  const { open: openConnectModal } = useAppKit();
  const [walletClaiming, setWalletClaiming] = useState(false);
  const claimDestination = (swapData as { target_evm_address?: string })
    .target_evm_address;

  const handleWalletClaim = async () => {
    const chain =
      nativeTargetChainId === undefined
        ? undefined
        : getViemChainById(nativeTargetChainId);
    if (!chain) return;
    if (!walletClient) {
      openConnectModal();
      return;
    }
    setWalletClaiming(true);
    setClaimError(null);
    try {
      if (walletClient.chain?.id !== chain.id) {
        await switchChainAsync({ chainId: chain.id });
      }
      const signer = buildEvmSigner(
        walletClient as WalletClient<Transport, ViemChain, Account>,
        chain,
      );
      const result = await api.claimEvmWithSigner(swapId, signer);
      console.log("Claimed through RIF Relay", { swapId, result });
      if (result.txHash) setClaimTxHash(result.txHash);
    } catch (error) {
      console.error("Wallet claim failed:", error);
      setClaimError(error instanceof Error ? error.message : String(error));
    } finally {
      setWalletClaiming(false);
    }
  };

  const [isClaiming, setIsClaiming] = useState(false);
  const hasClaimedRef = useRef(false);
  const [retryCount, setRetryCount] = useState(0);
  const maxRetries = 10;
  const walletClaimRequired =
    isBtcToEvmDirection(swapData.direction) &&
    "evm_chain_id" in swapData &&
    (swapData.evm_chain_id === 30 || swapData.evm_chain_id === 31);
  // Same store the picker writes, so the copy below cannot describe a depth
  // the running client is not applying, and a change in another tab reaches
  // this card as well.
  const { confirmations: requiredDepth } = useBitcoinConfirmations();

  // Helper function to sleep
  const sleep = useCallback(
    (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
    [],
  );

  // Manual retry handler
  const handleManualRetry = async () => {
    setRetryCount(0);
    setClaimError(null);
    hasClaimedRef.current = false;
    const claimKey = `swap_${swapData.id}_claim_attempted`;
    localStorage.removeItem(claimKey);
  };

  // Claim only when the chain-derived action stream says `claim`: the model
  // verifies the server leg on-chain (not just the server's word) and encodes
  // the safety rule — never claim once the server's refund window has opened,
  // since revealing the preimage then would let the server also take the
  // deposit. The old trigger (`status === "serverfunded"`) knew none of that.
  const derivedActions = useDerivedSwapActions().get(swapId);
  const derivedRecommended = derivedActions?.recommended;
  // The server has the claim (relayed, or seen on chain): nothing to submit,
  // whatever a chain view that could not be refreshed still recommends.
  const claimSubmitted =
    swapData.status === "clientredeeming" ||
    swapData.status === "clientredeemed" ||
    swapData.status === "serverredeemed";
  /** Raw chain observations — live even when the server is stale/unreachable. */
  const clientObs = derivedActions?.observations?.clientHtlc;
  const serverObs = derivedActions?.observations?.serverHtlc;
  // Live view of the recommendation for re-checks after async gaps (the
  // effect closure would otherwise see a stale value after sleeping).
  const derivedRecommendedRef = useRef(derivedRecommended);
  derivedRecommendedRef.current = derivedRecommended;

  // Why the claim has or hasn't fired. The card below renders on `serverfunded`
  // alone, so it reads "preparing to claim" whether the claim is in flight or
  // the derivation never asked for one. `waitingOn` names the precondition that
  // is missing — `server_funding` means the server's HTLC has not been observed
  // on chain, which is a different fault from a claim that failed to broadcast —
  // and the observations are the chain facts it was derived from.
  useEffect(() => {
    if (!derivedActions) return;
    const waiting = derivedActions.actions.find(
      (action) => action.id === "wait",
    );
    console.log("[swap] next action", {
      swapId,
      status: swapData.status,
      recommended: derivedActions.recommended,
      waitingOn: waiting?.id === "wait" ? waiting.waitingOn : undefined,
      clientHtlc: clientObs,
      serverHtlc: serverObs,
    });
  }, [derivedActions, swapId, swapData.status, clientObs, serverObs]);

  useEffect(() => {
    const autoClaim = async () => {
      if (derivedRecommended !== "claim" || claimSubmitted) return;
      // The wallet claims (button below), or the lookup has not answered yet.
      if (walletClaimRequired || walletClaim !== false) return;

      const claimKey = `swap_${swapData.id}_claim_attempted`;
      const attemptTimestamp = localStorage.getItem(claimKey);

      // Check if we've exhausted retries
      if (attemptTimestamp && retryCount >= maxRetries) {
        console.log("Max retries reached for this swap, stopping");
        return;
      }

      if (hasClaimedRef.current || isClaiming) return;

      hasClaimedRef.current = true;
      setIsClaiming(true);
      setClaimError(null);

      try {
        // The SDK's background auto-claim worker fires on the same derivation
        // and usually claims within seconds — give it first shot, so the page
        // and the worker don't race two concurrent claims.
        if (retryCount === 0) {
          await sleep(WORKER_CLAIM_GRACE_MS);
          if (derivedRecommendedRef.current !== "claim") {
            // The worker (or the chain) resolved it while we waited — release
            // the lock and stand down.
            hasClaimedRef.current = false;
            return;
          }
        }

        // Exponential backoff: wait before retry (0s, 2s, 4s, 8s)
        if (retryCount > 0) {
          const backoffMs = 2 ** retryCount * 1000;
          console.log(`Waiting ${backoffMs}ms before retry ${retryCount}...`);
          await sleep(backoffMs);
        }

        console.log("Auto-claiming with parameters:", {
          swapId: swapData.id,
          retryCount,
        });

        // For Solana-bridge destinations the EIP-712 `destination` field
        // can only carry an EVM address, so the user's Solana wallet
        // (stored in `target_evm_address` as a string) has to be turned
        // into its USDC ATA and passed via `bridgeRecipient`. The
        // ATA-existence answer that drives the hookData / maxFee variant
        // is *pinned* at swap creation in IndexedDB so the burn always
        // matches the fee that was funded — see PR review for the
        // divergence failure mode this prevents.
        const bridgeTargetChain = (swapData as { bridge_target_chain?: string })
          .bridge_target_chain;
        const solanaWallet =
          bridgeTargetChain === "Solana"
            ? (swapData as { target_evm_address?: string }).target_evm_address
            : undefined;
        let claimOptions:
          | { bridgeRecipient?: string; bridgeRecipientWallet?: string }
          | undefined;
        if (solanaWallet) {
          // Last-line-of-defense tripwire: if the user pasted an SPL
          // token account address as their "Solana wallet" at create
          // time, deriving an ATA from it would route CCTP funds to a
          // PDA-of-PDA black hole. Fail terminally (no retry) and ask
          // the user to refund. RPC failure on the probe is treated as
          // inconclusive — we proceed rather than letting a flaky RPC
          // permanently brick claims.
          let isTokenAccount = false;
          try {
            isTokenAccount = await isSolanaTokenAccount(solanaWallet);
          } catch (err) {
            console.warn(
              "Solana token-account tripwire failed, proceeding without check:",
              err,
            );
          }
          if (isTokenAccount) {
            const message =
              "Destination address is a Solana token account, not a wallet. CCTP cannot deliver to a token account directly — please refund this swap and start a new one with your Solana wallet address.";
            console.error(message, { swapId, address: solanaWallet });
            setRetryCount(maxRetries);
            setClaimError(message);
            return;
          }
          const stored = await getSwapById(swapId).catch(() => undefined);
          const pinnedSetup = stored?.bridge_recipient_setup;
          if (pinnedSetup !== undefined) {
            // Pinned at create time: deterministic ATA + decision.
            const ata = await deriveSolanaUsdcAta(solanaWallet);
            claimOptions = {
              bridgeRecipient: ata,
              bridgeRecipientWallet: pinnedSetup ? solanaWallet : undefined,
            };
          } else {
            // Fallback: legacy / cross-device claim where the pin isn't
            // available locally. Re-probe and hope the recipient's ATA
            // state matches what was committed at create time.
            console.warn(
              "No pinned bridge_recipient_setup for swap",
              swapId,
              "— re-probing Solana RPC. Funded fee and burn-time fee may diverge.",
            );
            const resolved = await resolveSolanaBridgeRecipient(solanaWallet);
            claimOptions = {
              bridgeRecipient: resolved.ata,
              bridgeRecipientWallet: resolved.bridgeRecipientWallet,
            };
          }
        }

        const claimResponse = await api.claim(swapId, claimOptions);
        if (!claimResponse.success) {
          console.error("Auto-claim returned an unsuccessful response:", {
            swapId: swapData.id,
            retryCount,
            claimResponse,
          });

          setRetryCount(maxRetries);
          setClaimError(claimResponse.message);

          return;
        }

        console.log("Claim request completed successfully", {
          swapId: swapData.id,
          claimResponse,
        });
        if (claimResponse.txHash) setClaimTxHash(claimResponse.txHash);

        // Success! Reset retry count
        setRetryCount(0);
      } catch (error) {
        // The SDK found the chain claims through RIF Relay after all (the
        // lookup above had failed): the wallet claims, nothing to retry.
        if (
          error instanceof Error &&
          error.name === "WalletClaimRequiredError"
        ) {
          setWalletClaim(true);
          setRetryCount(0);
          hasClaimedRef.current = false;
          return;
        }
        if (
          error instanceof Error &&
          error.name === "ClaimAddressNotControlledError"
        ) {
          setClaimUnreachable(true);
          setRetryCount(maxRetries);
          setClaimError(error.message);
          return;
        }
        console.error(
          `Failed to auto-claim (attempt ${retryCount + 1}/${maxRetries}):`,
          error,
        );
        const newRetryCount = retryCount + 1;
        setRetryCount(newRetryCount);

        if (newRetryCount >= maxRetries) {
          const errorMessage =
            error instanceof Error
              ? `${error.message} (Max retries reached)`
              : `Failed to claim tokens after ${maxRetries} attempts. Please try manually.`;
          setClaimError(errorMessage);
        } else {
          setClaimError(
            error instanceof Error
              ? `${error.message} (Retrying...)`
              : `Failed to claim tokens. Retrying...`,
          );
        }

        // Only remove localStorage flag if we haven't exhausted retries
        if (newRetryCount < maxRetries) {
          localStorage.removeItem(claimKey);
          hasClaimedRef.current = false;
        }
      } finally {
        setIsClaiming(false);
      }
    };

    autoClaim();
  }, [
    swapData,
    swapId,
    isClaiming,
    retryCount,
    sleep,
    derivedRecommended,
    claimSubmitted,
    walletClaim,
    walletClaimRequired,
  ]);

  const handleCopyTxId = async (txId: string) => {
    try {
      await navigator.clipboard.writeText(txId);
      setCopiedTxId(txId);
      setTimeout(() => setCopiedTxId(null), 2000);
    } catch (err) {
      console.error("Failed to copy transaction ID:", err);
    }
  };

  const clipTxId = (txId: string) => {
    return `${txId.slice(0, 8)}...${txId.slice(-8)}`;
  };

  // Define field mappings and labels based on swap direction
  const getConfig = () => {
    switch (swapData.direction) {
      case "btc_to_arkade":
        return {
          step1Label: "User Funded",
          step1TxId: swapData.btc_fund_txid,
          step1IsEvm: false,
          step2LabelActive: "Server Funding",
          step2LabelComplete: "Server Funded",
          step2TxId: swapData.arkade_fund_txid,
          step2IsEvm: false,
          step3Label: "Client Redeeming",
          step3TxId: swapData.arkade_claim_txid,
          step3IsEvm: false,
          step4Label: "Server Redeemed",
          step4TxId: swapData.btc_claim_txid,
          step4IsEvm: false,
        };
      case "bitcoin_to_evm":
        return {
          step1Label: "User Funded",
          step1TxId: swapData.btc_fund_txid,
          step1IsEvm: false,
          step2LabelActive: "Server Funding",
          step2LabelComplete: "Server Funded",
          step2TxId: swapData.evm_fund_txid,
          step2IsEvm: true,
          step3Label: "Client Redeeming",
          step3TxId: swapData.evm_claim_txid ?? claimTxHash,
          step3IsEvm: true,
          step4Label: "Server Redeemed",
          step4TxId: swapData.btc_claim_txid,
          step4IsEvm: false,
        };
      case "arkade_to_evm":
        return {
          step1Label: "User Funded",
          step1TxId: swapData.btc_fund_txid,
          step1IsEvm: false,
          step2LabelActive: "Server Funding",
          step2LabelComplete: "Server Funded",
          step2TxId: swapData.evm_fund_txid,
          step2IsEvm: true,
          step3Label: "Client Redeeming",
          step3TxId: swapData.evm_claim_txid ?? claimTxHash,
          step3IsEvm: true,
          step4Label: "Server Redeemed",
          step4TxId: swapData.btc_claim_txid,
          step4IsEvm: false,
        };
      case "evm_to_arkade":
        return {
          step1Label: "User Funded",
          step1TxId: swapData.evm_fund_txid,
          step1IsEvm: true,
          step2LabelActive: "Server Funding",
          step2LabelComplete: "Server Funded",
          step2TxId: swapData.btc_fund_txid,
          step2IsEvm: false,
          step3Label: "Client Redeeming",
          step3TxId: swapData.btc_claim_txid,
          step3IsEvm: false,
          step4Label: "Server Redeemed",
          step4TxId: swapData.evm_claim_txid,
          step4IsEvm: true,
        };
      case "evm_to_bitcoin":
        return {
          step1Label: "User Funded",
          step1TxId: swapData.evm_fund_txid,
          step1IsEvm: true,
          step2LabelActive: "Server Funding",
          step2LabelComplete: "Server Funded",
          step2TxId: swapData.btc_fund_txid,
          step2IsEvm: false,
          step3Label: "Client Redeeming",
          step3TxId: swapData.btc_claim_txid,
          step3IsEvm: false,
          step4Label: "Server Redeemed",
          step4TxId: swapData.evm_claim_txid,
          step4IsEvm: true,
        };
      case "lightning_to_arkade":
        return {
          step1Label: "User Funded",
          // The user funds via Lightning — there is no on-chain txid to link.
          step1TxId: null,
          step1IsEvm: false,
          step2LabelActive: "Server Funding",
          step2LabelComplete: "Server Funded",
          step2TxId: swapData.arkade_fund_txid,
          step2IsEvm: false,
          step3Label: "Client Redeeming",
          step3TxId: swapData.arkade_claim_txid,
          step3IsEvm: false,
          step4Label: "Server Redeemed",
          step4TxId: null,
          step4IsEvm: false,
        };
      case "lightning_to_bitcoin":
        return {
          step1Label: "User Funded",
          // The user funds via Lightning, so there is no on-chain txid to link.
          step1TxId: null,
          step1IsEvm: false,
          step2LabelActive: "Server Funding",
          step2LabelComplete: "Server Funded",
          step2TxId: swapData.btc_fund_txid,
          step2IsEvm: false,
          step3Label: "Client Redeeming",
          step3TxId: swapData.btc_claim_txid,
          step3IsEvm: false,
          step4Label: "Server Redeemed",
          step4TxId: null,
          step4IsEvm: false,
        };
      // Native Spark funds and settles off-chain like Lightning: no txids.
      case "spark_to_evm":
      case "lightning_to_evm":
        return {
          step1Label: "User Funded",
          // The user funds via Lightning — there is no on-chain txid to link.
          step1TxId: null,
          step1IsEvm: false,
          step2LabelActive: "Server Funding",
          step2LabelComplete: "Server Funded",
          step2TxId: swapData.evm_fund_txid,
          step2IsEvm: true,
          step3Label: "Client Redeeming",
          step3TxId: swapData.evm_claim_txid ?? claimTxHash,
          step3IsEvm: true,
          // The server settles the held Lightning payment — off-chain, no
          // txid; step4Done falls back to the swap status below.
          step4Label: "Complete",
          step4TxId: null,
          step4IsEvm: false,
        };
      case "arkade_to_lightning":
        return {
          step1Label: "User Funded",
          step1TxId: swapData.arkade_fund_txid,
          step1IsEvm: false,
          step2LabelActive: "Paying Invoice",
          step2LabelComplete: "Invoice Paid",
          // The server pays via Lightning — no on-chain txid; step2Done
          // falls back to the swap status below.
          step2TxId: null,
          step2IsEvm: false,
          step3Label: "Server Claiming",
          step3TxId: swapData.arkade_claim_txid,
          step3IsEvm: false,
          step4Label: "Complete",
          step4TxId: null,
          step4IsEvm: false,
        };
      case "bitcoin_to_lightning":
        return {
          step1Label: "User Funded",
          step1TxId: swapData.btc_fund_txid,
          step1IsEvm: false,
          step2LabelActive: "Paying Invoice",
          step2LabelComplete: "Invoice Paid",
          // The server pays via Lightning, so there is no on-chain txid:
          // step2Done falls back to the swap status below.
          step2TxId: null,
          step2IsEvm: false,
          step3Label: "Server Claiming",
          step3TxId: swapData.btc_claim_txid,
          step3IsEvm: false,
          step4Label: "Complete",
          step4TxId: null,
          step4IsEvm: false,
        };
      case "evm_to_lightning":
        return {
          step1Label: "User Funded",
          step1TxId: swapData.evm_fund_txid,
          step1IsEvm: true,
          step2LabelActive: "Paying Invoice",
          step2LabelComplete: "Invoice Paid",
          // The server pays via Lightning — no on-chain txid; step2Done
          // falls back to the swap status below.
          step2TxId: null,
          step2IsEvm: false,
          step3Label: "Server Claiming",
          step3TxId: swapData.evm_claim_txid,
          step3IsEvm: true,
          step4Label: "Complete",
          step4TxId: null,
          step4IsEvm: false,
        };
    }
  };

  const config = getConfig();

  // Client funding seen but not final. The server's `clientfundingseen` is
  // authoritative: an EVM reader reports the lock "confirmed" as soon as it
  // exists on chain, while the server still counts its finality depth.
  const isClientFundingSeen =
    clientObs === "mempool" || swapData.status === "clientfundingseen";

  // An EVM deposit waits for the server's funding-finality floor, which the
  // swap response states; the depth comes from the chain so the count moves.
  const evmFundingRequired =
    "evm_funding_confirmations" in swapData
      ? swapData.evm_funding_confirmations
      : 0;
  const evmFunding = useEvmFundingConfirmations({
    chainId: Number(swapData.source_token.chain),
    txid: config.step1IsEvm ? config.step1TxId : undefined,
    required: evmFundingRequired,
    enabled: isClientFundingSeen && config.step1IsEvm && evmFundingRequired > 0,
  });

  // Chain facts, merged with the server's recorded txids via OR: chain truth
  // advances the display when the server copy is stale (or unreachable) but
  // never regresses it — and the txid links still render whenever the server
  // did record them. A spent server leg was necessarily funded first, so a
  // spend also completes the funded step.
  // A Lightning-target swap's server leg is an off-chain Lightning payment
  // with no txid and no chain observation, so its steps complete on the
  // swap status instead. `serverfunded` only means the payment was
  // initiated (it may still be in flight, waiting for the recipient to
  // claim); `serverredeemed` is the first status that proves it settled.
  const arkadeToLightningComplete =
    (swapData.direction === "arkade_to_lightning" ||
      swapData.direction === "bitcoin_to_lightning" ||
      swapData.direction === "evm_to_lightning") &&
    swapData.status === "serverredeemed";
  // EVM→Lightning reports the settled payment as soon as the preimage is
  // in, before the claim lands; Arkade→Lightning only proves it at the end.
  const arkadeToLightningInvoicePaid =
    arkadeToLightningComplete ||
    (swapData.direction === "evm_to_lightning" &&
      swapData.lightning_payment_settled === true);
  // Lightning→EVM's and Lightning→Bitcoin's final step (settling the held
  // payment) is off-chain, so it completes on the swap status.
  const lightningToEvmComplete =
    (swapData.direction === "lightning_to_evm" ||
      swapData.direction === "spark_to_evm" ||
      swapData.direction === "lightning_to_bitcoin") &&
    swapData.status === "serverredeemed";
  const step2Done =
    !!config.step2TxId ||
    serverObs === "confirmed" ||
    serverObs === "spent_claim" ||
    arkadeToLightningInvoicePaid;
  const step3Done =
    !!config.step3TxId ||
    serverObs === "spent_claim" ||
    arkadeToLightningComplete;
  const step4Done =
    !!config.step4TxId ||
    clientObs === "spent_claim" ||
    arkadeToLightningComplete ||
    lightningToEvmComplete;

  // Determine which step is currently active (the first incomplete step)
  const getCurrentStep = () => {
    if (isClientFundingSeen) return 1; // Client funding seen, awaiting confirmation
    if (!step2Done) return 2; // Server funding
    if (!step3Done) return 3; // Client redeeming
    if (!step4Done) return 4; // Server redeeming
    return 5; // All complete
  };

  const currentStep = getCurrentStep();

  const isBtcToEvm = isBtcToEvmDirection(swapData.direction);
  const isEvmToBtc = isEvmToBtcDirection(swapData.direction);
  /**
   * Directions where the user's payout sits in an Arkade VHTLC waiting for
   * their claim.
   */
  const receivesSatsOnArkade =
    swapData.direction === "evm_to_arkade" ||
    swapData.direction === "lightning_to_arkade" ||
    swapData.direction === "btc_to_arkade";
  /**
   * What to call the contract holding the user's sats. Only Arkade's is
   * virtual; an on-chain Bitcoin swap locks an ordinary HTLC.
   */
  const btcContractLabel = receivesSatsOnArkade ? "VHTLC" : "HTLC";
  /** Directions where the server funded the sats the user claims. */
  const receivesBtcFromServer =
    isEvmToBtc ||
    receivesSatsOnArkade ||
    swapData.direction === "lightning_to_bitcoin";
  // The reader keeps reporting `mempool` until the funding is as deep as the
  // payout-security setting asks for, so this is the "funded, not yet
  // claimable" window on any on-chain Bitcoin payout. Chain facts only: the
  // server's status copy can lag the observation.
  const waitingForDepth =
    isBtcOnchain(swapData.target_token) &&
    serverObs === "mempool" &&
    requiredDepth > 0;
  /**
   * The chain whose explorer shows the server's funding tx, when there is one
   * to open. Step 2 is the server funding its side of the swap, so on
   * EVM→Bitcoin that is an ordinary on-chain transaction.
   */
  const step2ExplorerChain =
    config.step2IsEvm ||
    swapData.direction === "evm_to_bitcoin" ||
    swapData.direction === "lightning_to_bitcoin"
      ? swapData.target_token.chain
      : undefined;

  if (presentation === "pay") {
    return (
      <div className="space-y-4">
        <h2 className="text-xl font-semibold">Fund payment</h2>
        <p className="text-muted-foreground" role="status">
          {isClientFundingSeen
            ? "Deposit received. Waiting for confirmation on the source network."
            : claimSubmitted
              ? "Your Bitcoin payment has been submitted. Waiting for confirmation."
              : isClaiming
                ? "Sending Bitcoin to your recipients…"
                : waitingForDepth
                  ? "Waiting for Bitcoin funding confirmations before paying your recipients."
                  : swapData.status === "serverfunded"
                    ? "Bitcoin funding is ready. Preparing your recipient payments…"
                    : "Your deposit is confirmed. Swapping to Bitcoin…"}
        </p>
        {isClientFundingSeen && evmFunding.confirmations !== undefined && (
          <p className="text-sm text-muted-foreground">
            {Math.min(evmFunding.confirmations, evmFunding.required)} of{" "}
            {evmFunding.required} confirmations
          </p>
        )}
        {claimError && (
          <div className="space-y-2">
            <SupportErrorBanner
              message="Payment could not be completed"
              error={claimError}
              swapId={swapId}
            />
            {retryCount >= maxRetries && (
              <div className="space-y-3">
                <Button
                  onClick={handleManualRetry}
                  size="sm"
                  variant="outline"
                  disabled={isClaiming}
                >
                  Retry payment
                </Button>
                {claimError.includes("Surplus cannot cover") ? (
                  <p className="text-sm text-muted-foreground">
                    The funded amount cannot pay the current Bitcoin network fee
                    without paying a recipient less than their minimum, so
                    nothing was sent. Retry when network fees drop.
                  </p>
                ) : (
                  <details>
                    <summary className="cursor-pointer text-sm">
                      Retry with a higher Bitcoin fee
                    </summary>
                    <p className="my-2 text-sm text-muted-foreground">
                      The extra fee comes out of the amount above the
                      recipients' minimums. No recipient is paid less than their
                      minimum; if the extra cannot cover the fee, nothing is
                      sent.
                    </p>
                    <label className="text-sm">
                      Fee rate (sat/vB)
                      <input
                        type="number"
                        min="0"
                        step="any"
                        value={retryFeeRate}
                        onChange={(event) =>
                          setRetryFeeRate(event.target.value)
                        }
                        className="ml-3 w-24 rounded border bg-background p-2"
                      />
                    </label>
                    <Button
                      onClick={retryWithFee}
                      disabled={isClaiming || !retryFeeRate}
                      className="ml-3"
                      size="sm"
                      variant="outline"
                    >
                      {isClaiming ? "Retrying…" : "Retry with this fee"}
                    </Button>
                  </details>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    // No backdrop blur here: the step spinner would redo it on every frame.
    <div className="overflow-hidden rounded-2xl border border-border/50 bg-card/80 shadow-xl">
      {/* Header */}
      <div className="flex items-center justify-between border-b border-border/50 bg-muted/30 px-6 py-4">
        <div className="flex items-center gap-2">
          <div className="relative">
            <div className="flex h-6 w-6 items-center justify-center overflow-hidden rounded-full border border-border bg-muted">
              <div className="flex h-5 w-5 items-center justify-center">
                {getTokenIcon(displayTargetToken(swapData))}
              </div>
            </div>
            <div className="absolute -bottom-0.5 -right-0.5 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-background p-[1px]">
              <div className="flex h-full w-full items-center justify-center rounded-full [&_svg]:h-full [&_svg]:w-full">
                {getTokenNetworkIcon(displayTargetToken(swapData))}
              </div>
            </div>
          </div>
          <h3 className="text-sm font-semibold">
            Receiving {swapData.target_token.symbol}
          </h3>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => handleCopyTxId(swapId)}
            className="flex cursor-pointer items-center gap-1 text-muted-foreground transition-colors hover:text-foreground"
            title="Copy Swap ID"
          >
            <code className="font-mono text-[10px]">{swapId.slice(0, 8)}…</code>
            {copiedTxId === swapId ? (
              <CheckCheck className="h-3 w-3 text-green-500" />
            ) : (
              <Copy className="h-3 w-3" />
            )}
          </button>
          <WaitingDot />
        </div>
      </div>

      {/* Content */}
      <div className="space-y-6 p-6">
        <div className="space-y-4">
          {/* Step 1: User Funded */}
          <div className="flex items-start gap-3">
            <div
              className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${
                isClientFundingSeen ? "bg-muted" : "bg-primary"
              }`}
            >
              {isClientFundingSeen ? (
                <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
              ) : (
                <Check className="h-4 w-4 text-primary-foreground" />
              )}
            </div>
            <div className="flex-1 space-y-1">
              <p className="font-medium">
                {isClientFundingSeen
                  ? "User Funding Detected"
                  : config.step1Label}
              </p>
              {config.step1TxId && (
                <div className="flex items-center gap-2">
                  <code className="text-xs text-muted-foreground">
                    {clipTxId(config.step1TxId)}
                  </code>
                  <button
                    type="button"
                    onClick={() => handleCopyTxId(config.step1TxId || "")}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    {copiedTxId === config.step1TxId ? (
                      <Check className="h-3 w-3" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                  </button>
                  <a
                    href={`${getBlockexplorerTxLink(swapData.source_token.chain, config.step1TxId)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <ExternalLink className="h-3 w-3" />
                  </a>
                </div>
              )}
              {isClientFundingSeen && (
                <p className="text-xs text-muted-foreground">
                  {evmFunding.confirmations === undefined
                    ? "Transaction detected, awaiting confirmation..."
                    : `Waiting for finality: ${Math.min(evmFunding.confirmations, evmFunding.required)} of ${evmFunding.required} confirmations` +
                      (evmFunding.etaMs === undefined ||
                      evmFunding.confirmations >= evmFunding.required
                        ? ""
                        : `, ${formatEta(evmFunding.etaMs)} left`)}
                </p>
              )}
            </div>
          </div>

          {/* Step 2: Server Funding/Funded */}
          <div className="flex items-start gap-3">
            <div
              className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${
                step2Done ? "bg-primary" : "bg-muted"
              }`}
            >
              {step2Done ? (
                <Check className="h-4 w-4 text-primary-foreground" />
              ) : currentStep === 2 ? (
                <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
              ) : (
                <Circle className="h-4 w-4 text-muted-foreground" />
              )}
            </div>
            <div className="flex-1 space-y-1">
              <p className="font-medium">
                {step2Done
                  ? config.step2LabelComplete
                  : config.step2LabelActive}
              </p>
              {config.step2TxId && (
                <div className="flex items-center gap-2">
                  <code className="text-xs text-muted-foreground">
                    {clipTxId(config.step2TxId)}
                  </code>
                  <button
                    type="button"
                    onClick={() => handleCopyTxId(config.step2TxId || "")}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    {copiedTxId === config.step2TxId ? (
                      <Check className="h-3 w-3" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                  </button>
                  {step2ExplorerChain && (
                    <a
                      href={`${getBlockexplorerTxLink(step2ExplorerChain, config.step2TxId)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Step 3: Client Redeeming */}
          <div className="flex items-start gap-3">
            <div
              className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${
                step3Done ? "bg-primary" : "bg-muted"
              }`}
            >
              {step3Done ? (
                <Check className="h-4 w-4 text-primary-foreground" />
              ) : currentStep === 3 ? (
                <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
              ) : (
                <Circle className="h-4 w-4 text-muted-foreground" />
              )}
            </div>
            <div className="flex-1 space-y-1">
              <p className="font-medium">{config.step3Label}</p>
              {config.step3TxId && (
                <div className="flex items-center gap-2">
                  <code className="text-xs text-muted-foreground">
                    {clipTxId(config.step3TxId)}
                  </code>
                  <button
                    type="button"
                    onClick={() => handleCopyTxId(config.step3TxId || "")}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    {copiedTxId === config.step3TxId ? (
                      <Check className="h-3 w-3" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                  </button>
                  {config.step3IsEvm && (
                    <a
                      href={`${getBlockexplorerTxLink(swapData.target_token.chain, config.step3TxId)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  )}
                </div>
              )}
              {/* Show claiming status inline when server is funded.
                  Lightning-target swaps have no client claim — `serverfunded`
                  there means the outgoing payment is in flight. */}
              {!claimSubmitted &&
                (derivedRecommended === "claim" ||
                  isClaiming ||
                  waitingForDepth ||
                  (serverObs === undefined &&
                    swapData.status === "serverfunded" &&
                    swapData.direction !== "arkade_to_lightning" &&
                    swapData.direction !== "bitcoin_to_lightning" &&
                    swapData.direction !== "evm_to_lightning")) && (
                  <div className="mt-2 space-y-2 rounded-lg border bg-gradient-to-t from-primary/5 to-card p-4">
                    <p className="text-sm font-medium">
                      {isClaiming
                        ? receivesBtcFromServer
                          ? "Redeeming your sats..."
                          : "Claiming your tokens..."
                        : waitingForDepth
                          ? `Waiting for ${requiredDepth} confirmation${requiredDepth === 1 ? "" : "s"}`
                          : `${btcContractLabel} Funded`}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {isClaiming
                        ? receivesBtcFromServer
                          ? `Claiming the Bitcoin ${btcContractLabel} and publishing the transaction...`
                          : "Submitting claim request..."
                        : waitingForDepth
                          ? `The ${btcContractLabel} is funded. Your payout security setting claims it once the funding is ${requiredDepth} block${requiredDepth === 1 ? "" : "s"} deep.`
                          : receivesBtcFromServer
                            ? `The ${btcContractLabel} has been funded. Preparing to claim your sats...`
                            : walletClaimRequired
                              ? "Your payout is funded. Claim it using your wallet."
                              : "The HTLC has been funded. Preparing to claim your tokens..."}
                    </p>
                    {retryCount > 0 && retryCount < maxRetries && (
                      <p className="text-xs text-muted-foreground">
                        Retry attempt {retryCount}/{maxRetries}...
                      </p>
                    )}
                    {walletClaim &&
                      derivedRecommended === "claim" &&
                      !claimTxHash && (
                        <div className="space-y-2">
                          <p className="text-xs text-muted-foreground">
                            {walletClient
                              ? "Sign the claim in your wallet. No gas needed: the relayer's fee is paid out of the claimed RBTC."
                              : `Connect the wallet ${claimDestination ?? "this swap pays out to"} to claim.`}
                          </p>
                          <Button
                            size="sm"
                            onClick={handleWalletClaim}
                            disabled={walletClaiming}
                          >
                            {walletClaiming ? (
                              <>
                                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                                Confirm in your wallet...
                              </>
                            ) : walletClient ? (
                              "Claim with wallet"
                            ) : (
                              "Connect wallet"
                            )}
                          </Button>
                        </div>
                      )}
                    {walletClaimRequired &&
                      walletClaim === false &&
                      derivedRecommended === "claim" &&
                      !claimTxHash && (
                        <WalletPaidClaim
                          swapData={swapData}
                          swapId={swapId}
                          onSubmitted={setClaimTxHash}
                        />
                      )}
                    {isBtcToEvm &&
                      !walletClaimRequired &&
                      walletClaim === false &&
                      !isClaiming &&
                      !claimError && (
                        <p className="text-xs text-muted-foreground">
                          Gas fees fully sponsored
                        </p>
                      )}
                  </div>
                )}
            </div>
          </div>

          {/* Step 4: Server Redeemed */}
          <div className="flex items-start gap-3">
            <div
              className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${
                step4Done ? "bg-primary" : "bg-muted"
              }`}
            >
              {step4Done ? (
                <Check className="h-4 w-4 text-primary-foreground" />
              ) : currentStep === 4 ? (
                <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
              ) : (
                <Circle className="h-4 w-4 text-muted-foreground" />
              )}
            </div>
            <div className="flex-1 space-y-1">
              <p className="font-medium">{config.step4Label}</p>
              {config.step4TxId && (
                <div className="flex items-center gap-2">
                  <code className="text-xs text-muted-foreground">
                    {clipTxId(config.step4TxId)}
                  </code>
                  <button
                    type="button"
                    onClick={() => handleCopyTxId(config.step4TxId || "")}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    {copiedTxId === config.step4TxId ? (
                      <Check className="h-3 w-3" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                  </button>
                  {config.step4IsEvm && (
                    <a
                      href={`${getBlockexplorerTxLink(swapData.source_token.chain, config.step4TxId)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>

        {claimError && (
          <div className="space-y-2 border-t border-border/50 pt-2">
            <SupportErrorBanner
              message="Claim failed"
              error={claimError}
              swapId={swapId}
            />
            {retryCount >= maxRetries && !claimUnreachable && (
              <Button
                onClick={handleManualRetry}
                size="sm"
                variant="outline"
                className="w-full"
              >
                Retry Manually
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
