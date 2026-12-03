import type {
  ArkadeToEvmSwapResponse,
  ArkadeToLightningSwapResponse,
  BitcoinToEvmSwapResponse,
  BitcoinToLightningSwapResponse,
  BtcToArkadeSwapResponse,
  EvmToArkadeSwapResponse,
  EvmToBitcoinSwapResponse,
  EvmToLightningSwapResponse,
  GetSwapResponse,
  LightningToArkadeSwapResponse,
  LightningToBitcoinSwapResponse,
  LightningToEvmSwapResponse,
  SwapStatus,
} from "@satora/swap";
import { useLiveQuery } from "dexie-react-hooks";
import { AlertCircle } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router";
import { useAsyncRetry } from "react-use";
import { api, type SwapActions } from "../api";
import { SupportErrorBanner } from "../components/SupportErrorBanner";
import { db } from "../db";
import { useDerivedSwapActions } from "../swapActionCenter";
import { assertNever } from "../utils/assertNever";
import { PayFundingLayout } from "./PayFundingLayout";
import { payFundingExpired, showReportedFunding } from "./payFundingState";
import {
  CctpInboundRecoveryStep,
  DepositArkadeStep,
  DepositBitcoinStep,
  DepositEvmGaslessStep,
  DepositEvmStep,
  RefundArkadeStep,
  RefundBitcoinStep,
  RefundEvmStep,
  RefundedStep,
  RefundLightningStep,
  SuccessStep,
  SwapProcessingStep,
} from "./steps";
import { BridgingCctpStep } from "./steps/BridgingCctpStep";
import { DepositLightningStep } from "./steps/DepositLightningStep";
import { PaySuccessStep } from "./steps/PaySuccessStep";

export type SwapDirection =
  | "btc-to-evm"
  | "evm-to-btc"
  | "btc-to-arkade"
  | "onchain-to-evm"
  | "arkade-to-evm"
  | "evm-to-arkade";

type StepId =
  | "user-deposit"
  | "user-deposit-seen"
  | "server-depositing"
  | "server-deposit"
  | "user-redeem"
  | "server-redeem"
  | "success"
  | "expired"
  | "refundable"
  | "refunded";

function determineStepFromStatus(
  swapData: null | undefined | GetSwapResponse,
): StepId | undefined {
  if (!swapData) {
    return undefined;
  }

  // Get the user-side refund locktime based on swap direction
  const getRefundLocktime = (): number | undefined => {
    switch (swapData.direction) {
      case "btc_to_arkade":
        return swapData.vhtlc_refund_locktime;
      case "bitcoin_to_evm":
        return swapData.evm_refund_locktime;
      case "bitcoin_to_lightning":
        return swapData.btc_refund_locktime;
      case "arkade_to_evm":
        return swapData.vhtlc_refund_locktime;
      case "evm_to_arkade":
        return swapData.evm_refund_locktime;
      case "evm_to_bitcoin":
        return swapData.evm_refund_locktime;
      case "evm_to_lightning":
        return swapData.evm_refund_locktime;
      case "lightning_to_arkade":
        return swapData.vhtlc_refund_locktime;
      case "lightning_to_evm":
        return swapData.evm_refund_locktime;
      case "lightning_to_bitcoin":
        return swapData.btc_refund_locktime;
      case "arkade_to_lightning":
        return swapData.vhtlc_refund_locktime;
    }
  };

  const refundLocktime = getRefundLocktime();
  const refundLocktimeDate = refundLocktime
    ? new Date(Number(refundLocktime) * 1000)
    : undefined;
  const isRefundTimelockExpired =
    refundLocktimeDate !== undefined && refundLocktimeDate < new Date();

  // Arkade-to-EVM swaps support collaborative refund (instant, no locktime
  // wait) but only in statuses where the swap has clearly failed - NOT in `clientfunded` which is
  // the normal progression (server hasn't funded yet).
  //
  // TODO: `clientfunded` could also benefit from a collab refund escape hatch (e.g. if the server
  // is down and never funds the EVM HTLC). The challenge is deciding when to show it - any timeout
  // is arbitrary and risks users refunding a swap that was about to succeed. A possible approach:
  // show a "having trouble? refund now" link after N seconds on the processing screen. For now, if
  // the server truly fails the swap will transition to `clientfundedtoolate` / `expired` and collab
  // refund kicks in then.

  // EVM-sourced swaps refund early too once the server has given them up
  // (`serverwontfund`), and an EVM → Lightning one can instead retry with a
  // new invoice; both live on the refund step.
  const supportsInstantRefund =
    swapData.direction === "arkade_to_evm" ||
    swapData.direction === "arkade_to_lightning" ||
    swapData.direction === "evm_to_arkade" ||
    swapData.direction === "evm_to_bitcoin" ||
    swapData.direction === "evm_to_lightning";

  switch (swapData.status) {
    case "pending":
      return "user-deposit";

    case "clientfundingseen":
      return isRefundTimelockExpired ? "refundable" : "user-deposit-seen";

    case "clientfunded":
    case "serverfunded":
      return isRefundTimelockExpired ? "refundable" : "server-depositing";
    case "serverredeemed":
    case "clientredeemed":
      return "success";
    case "clientredeeming":
      // TODO: Model claim finalization explicitly in the frontend instead of
      // reusing the server-depositing step.
      return "server-depositing";
    case "expired":
      return "expired";
    case "clientfundedserverrefunded":
    case "clientinvalidfunded":
    case "clientfundedtoolate":
      return "refundable";

    case "serverwontfund":
      return supportsInstantRefund || isRefundTimelockExpired
        ? "refundable"
        : "server-depositing";

    case "clientrefundedserverfunded":
    case "clientrefundedserverrefunded":
    case "clientrefunded":
      return "refunded";

    case "clientredeemedandclientrefunded":
      return "refunded";
  }

  return assertNever(
    swapData.status,
    "Unhandled SwapStatus in determineStepFromStatus",
  );
}

/**
 * The wizard step from the SDK's chain-derived next action, when the swap is
 * tracked. Chain observation is the source of truth here — it catches locktime
 * flips and counterparty moves without waiting on a server status update. The
 * action's typed fields (`waitingOn`, `outcome`) carry the step almost 1:1;
 * the server `status` refines only what the chain cannot see (whether a
 * Lightning invoice was paid). `undefined` (untracked swap, CCTP recovery)
 * falls back to {@link determineStepFromStatus}.
 */
function determineStepFromActions(
  actions: SwapActions | undefined,
  status: SwapStatus | undefined,
): StepId | undefined {
  const recommended = actions?.actions.find((a) => a.recommended);
  if (!actions || !recommended || !status) return undefined;

  // Statuses where the swap has FAILED with the deposit stuck: the refund page
  // is the right surface even while the timelock still runs — it owns the
  // countdown and, for Arkade legs, the instant collaborative refund the pure
  // resolver doesn't model yet.
  const failed =
    status === "clientfundedserverrefunded" ||
    status === "clientinvalidfunded" ||
    status === "clientfundedtoolate" ||
    status === "serverwontfund";

  switch (recommended.id) {
    case "fund":
      // The chain only knows the client's refund locktime; the server stops
      // watching for a deposit earlier, e.g. when a Lightning invoice lapses.
      return status === "expired" ? "expired" : "user-deposit";
    case "claim":
      // The processing step performs the claim; the action model makes sure we
      // only get here while claiming is actually safe.
      return "server-depositing";
    case "wait":
      if (failed) return "refundable";
      switch (recommended.waitingOn) {
        case "client_payment":
          // The chain can't see whether the Lightning invoice was paid — the
          // server status is the only witness for that split: unpaid means
          // show the invoice, paid means processing.
          return status === "pending" ? "user-deposit" : "server-depositing";
        case "client_funding_confirmation":
          return "user-deposit-seen";
        case "server_funding":
        case "claim_confirmation":
          return "server-depositing";
        case "refund_timelock":
          // Nothing will progress until the refund unlocks — the refund page
          // owns the countdown; a processing spinner would be a lie.
          return "refundable";
      }
      return "server-depositing";
    case "refund_unilateral":
    case "refund_collaborative":
      return "refundable";
    case "recover_cctp_claim":
      // CCTP recovery has its own surface — the status fallback routes there.
      return undefined;
    case "none":
      // Terminal: the resolver says how it ended.
      switch (recommended.outcome) {
        case "completed":
          return "success";
        case "refunded":
          return "refunded";
        case "expired":
          return "expired";
      }
      return undefined;
  }
  return undefined;
}

export function SwapWizardPage() {
  const { swapId } = useParams<{ swapId: string }>();
  const navigate = useNavigate();
  const location = useLocation();

  //
  useEffect(() => {
    document.title = "Swap in Progress | Satora";
  }, []);

  // Reactively watch for an in-flight CCTP-inbound bridging session on this
  // swap. If one exists and isn't done, the wizard renders BridgingCctpStep
  // in place of the normal deposit step. Deletion inside the step triggers
  // a re-render and the standard flow takes over.
  const cctpSession = useLiveQuery(
    () => (swapId ? db.cctpInboundSessions.get(swapId) : undefined),
    [swapId],
  );
  const hasActiveCctpSession =
    !!cctpSession &&
    cctpSession.phase !== "done" &&
    cctpSession.phase !== "submitted";

  const lastStatusRef = useRef<SwapStatus | null>(null);
  const [displaySwapData, setDisplaySwapData] =
    useState<GetSwapResponse | null>(null);
  const derivedActions = useDerivedSwapActions().get(swapId ?? "");

  const {
    loading: isLoading,
    value: swapData,
    retry,
    error,
  } = useAsyncRetry(async () => {
    if (!swapId) {
      navigate("/", { replace: true });
      return;
    }

    return await api.getSwap(swapId);
  }, [swapId]);

  if (error) {
    // TODO: show error in frontend
    console.error(`Failed fetching swap ${error}`);
  }

  useEffect(() => {
    if (
      swapData?.bitcoinPayout &&
      swapId &&
      location.pathname !== `/pay/${swapId}`
    ) {
      navigate(`/pay/${swapId}`, { replace: true });
    }
  }, [swapData?.bitcoinPayout, swapId, location.pathname, navigate]);

  // Update display data when swap data changes and status is different
  useEffect(() => {
    if (!swapData) return;

    const statusChanged = swapData.response.status !== lastStatusRef.current;

    if (statusChanged || !displaySwapData) {
      console.log(
        `Swap data updated: status=${JSON.stringify(swapData.response.status)}, source=${JSON.stringify(swapData.response.source_token)}, target=${JSON.stringify(swapData.response.target_token)}`,
      );
      lastStatusRef.current = swapData.response.status;
      setDisplaySwapData(swapData.response);
    }
  }, [swapData, displaySwapData]);
  //
  const swapDirectionValue = displaySwapData?.direction;

  // The step: chain-derived next action first (locktime flips and counterparty
  // moves surface without a server round-trip), server status as the fallback
  // for untracked swaps and for terminal rendering.
  const resolvedStep = useMemo(
    () =>
      determineStepFromActions(derivedActions, displaySwapData?.status) ??
      determineStepFromStatus(displaySwapData),
    [derivedActions, displaySwapData],
  );

  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const payDeadline =
    swapData?.bitcoinPayout && displaySwapData?.direction === "evm_to_bitcoin"
      ? displaySwapData.btc_refund_locktime
      : undefined;
  useEffect(() => {
    if (!payDeadline || resolvedStep !== "user-deposit") return;
    setNow(Math.floor(Date.now() / 1000));
    const timer = setInterval(
      () => setNow(Math.floor(Date.now() / 1000)),
      1000,
    );
    return () => clearInterval(timer);
  }, [payDeadline, resolvedStep]);
  const reportedFundingSeen =
    !!swapData?.bitcoinPayout &&
    showReportedFunding(displaySwapData?.status, resolvedStep);
  const currentStep = reportedFundingSeen
    ? "user-deposit-seen"
    : payFundingExpired(resolvedStep, payDeadline, now)
      ? "expired"
      : resolvedStep;

  // Subscribe to swap status updates via WebSocket (replaces 2s polling).
  useEffect(() => {
    if (!swapId || !swapData) return;

    const statusIsTerminal = {
      pending: false,
      clientfundingseen: false,
      clientfunded: false,
      clientrefunded: true,
      serverfunded: false,
      clientredeeming: false,
      clientredeemed: false,
      serverredeemed: true,
      clientfundedserverrefunded: false,
      clientrefundedserverfunded: true,
      clientrefundedserverrefunded: true,
      expired: true,
      clientinvalidfunded: false,
      clientfundedtoolate: false,
      serverwontfund: false,
      clientredeemedandclientrefunded: true,
    } satisfies Record<SwapStatus, boolean>;

    if (displaySwapData && statusIsTerminal[displaySwapData.status]) {
      return;
    }

    let unsubscribe: (() => void) | null = null;
    let cancelled = false;

    // A fresh subscription replays the current status first. That replay is
    // not news: this effect re-subscribes whenever the displayed swap
    // changes, so acting on it would refetch, change the swap, resubscribe
    // and replay again, without end. Every later event is a server write:
    // a status change, or a transaction hash recorded under the same status
    // (the lock it broadcast, the claim it relayed), so refetch on all of
    // them. The step itself reacts to the chain-derived action stream
    // independently.
    let replayed = false;
    api
      .subscribeToSwaps([swapId], (_id, status) => {
        console.log(`ws status update: ${status}`);
        const replay = !replayed;
        replayed = true;
        if (replay && displaySwapData && status === displaySwapData.status) {
          return;
        }
        retry();
      })
      .then((unsub) => {
        if (cancelled) unsub();
        else unsubscribe = unsub;
      })
      .catch((err) =>
        console.error("Failed to subscribe to swap status:", err),
      );

    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [swapId, retry, displaySwapData, swapData]);

  const content = (
    <>
      {/* Error State */}
      {error && (
        <div className="overflow-hidden rounded-2xl border border-border/50 bg-card/80 shadow-xl backdrop-blur-sm">
          <div className="space-y-4 px-6 py-6">
            <SupportErrorBanner
              message="Failed to load swap"
              error={String(error)}
              swapId={swapId}
            />
            <div className="flex gap-3">
              <button
                type="button"
                onClick={() => retry()}
                className="rounded-xl bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
              >
                Retry
              </button>
              <button
                type="button"
                onClick={() => navigate("/")}
                className="rounded-xl border border-input bg-background px-4 py-2 text-sm font-medium hover:bg-accent"
              >
                Go Home
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Swap Not Found State */}
      {!isLoading && !error && !swapData && swapId && (
        <div className="overflow-hidden rounded-2xl border border-border/50 bg-card/80 shadow-xl backdrop-blur-sm">
          <div className="bg-warning/10 space-y-4 px-6 py-6">
            <div className="flex items-center gap-3">
              <AlertCircle className="text-warning h-6 w-6" />
              <h3 className="text-xl font-semibold">Swap Not Found</h3>
            </div>
            <p className="text-muted-foreground">
              The swap with ID{" "}
              <code className="rounded bg-muted px-2 py-1 font-mono text-sm">
                {swapId}
              </code>{" "}
              could not be found.
            </p>
            <div className="flex gap-3">
              <button
                type="button"
                onClick={() => navigate("/")}
                className="rounded-xl bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
              >
                Go Home
              </button>
              <button
                type="button"
                onClick={() => navigate("/swaps")}
                className="rounded-xl border border-input bg-background px-4 py-2 text-sm font-medium hover:bg-accent"
              >
                View All Swaps
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Loading State */}
      {isLoading && !displaySwapData && (
        <div className="rounded-2xl border border-border/50 bg-card/80 shadow-xl backdrop-blur-sm">
          <div className="flex items-center justify-center py-12">
            <div className="h-16 w-16 animate-spin rounded-full border-4 border-muted border-t-foreground" />
          </div>
        </div>
      )}

      {/* Step-specific content */}
      {displaySwapData && !error && (
        <>
          {currentStep === "user-deposit" && hasActiveCctpSession && (
            <BridgingCctpStep
              swapId={displaySwapData.id}
              swapData={
                displaySwapData as
                  | EvmToArkadeSwapResponse
                  | EvmToBitcoinSwapResponse
              }
            />
          )}
          {currentStep === "user-deposit" && !hasActiveCctpSession && (
            <>
              {(swapDirectionValue === "arkade_to_evm" ||
                swapDirectionValue === "arkade_to_lightning") && (
                <DepositArkadeStep
                  swapData={
                    displaySwapData as
                      | ArkadeToEvmSwapResponse
                      | ArkadeToLightningSwapResponse
                  }
                />
              )}
              {(swapDirectionValue === "lightning_to_arkade" ||
                swapDirectionValue === "lightning_to_evm" ||
                swapDirectionValue === "lightning_to_bitcoin") && (
                <DepositLightningStep
                  swapData={
                    displaySwapData as
                      | LightningToArkadeSwapResponse
                      | LightningToEvmSwapResponse
                      | LightningToBitcoinSwapResponse
                  }
                />
              )}
              {(swapDirectionValue === "bitcoin_to_evm" ||
                swapDirectionValue === "btc_to_arkade" ||
                swapDirectionValue === "bitcoin_to_lightning") && (
                <DepositBitcoinStep
                  swapData={
                    displaySwapData as
                      | BtcToArkadeSwapResponse
                      | BitcoinToEvmSwapResponse
                      | BitcoinToLightningSwapResponse
                  }
                  swapId={displaySwapData.id}
                />
              )}
              {(swapDirectionValue === "evm_to_arkade" ||
                swapDirectionValue === "evm_to_bitcoin" ||
                swapDirectionValue === "evm_to_lightning") &&
                ((
                  displaySwapData as
                    | EvmToArkadeSwapResponse
                    | EvmToBitcoinSwapResponse
                    | EvmToLightningSwapResponse
                ).gasless ? (
                  <DepositEvmGaslessStep
                    key={displaySwapData.id}
                    autoFund={!!swapData?.bitcoinPayout}
                    swapData={
                      displaySwapData as
                        | EvmToArkadeSwapResponse
                        | EvmToBitcoinSwapResponse
                        | EvmToLightningSwapResponse
                    }
                    swapId={displaySwapData.id}
                  />
                ) : (
                  <DepositEvmStep
                    swapData={
                      displaySwapData as
                        | EvmToArkadeSwapResponse
                        | EvmToBitcoinSwapResponse
                        | EvmToLightningSwapResponse
                    }
                    swapId={displaySwapData.id}
                  />
                ))}
            </>
          )}

          {currentStep === "server-deposit" && (
            <div className="overflow-hidden rounded-2xl border border-border/50 bg-card/80 shadow-xl backdrop-blur-sm">
              <div className="flex items-center gap-3 border-b border-border/50 bg-muted/30 px-6 py-4">
                <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                  Swap ID:
                </p>
                <code className="flex-1 font-mono text-xs text-foreground">
                  {displaySwapData.id}
                </code>
                <div className="h-2 w-2 animate-pulse rounded-full bg-primary/50" />
              </div>

              <div className="space-y-4 p-6">
                <h3 className="text-xl font-semibold">Processing Swap</h3>
                <p className="text-muted-foreground">
                  Please wait while we confirm your deposit and process the
                  swap...
                </p>
                <div className="flex items-center justify-center py-12">
                  <div className="h-16 w-16 animate-spin rounded-full border-4 border-muted border-t-primary" />
                </div>
              </div>
            </div>
          )}

          {reportedFundingSeen && (
            <div className="space-y-3" role="status">
              <h2 className="text-xl font-semibold">Deposit received</h2>
              <p className="text-muted-foreground">
                The server has seen your funding. Waiting for onchain
                confirmation before continuing.
              </p>
              <p className="text-sm text-muted-foreground">
                Do not send another deposit. This page updates automatically.
              </p>
            </div>
          )}

          {!reportedFundingSeen &&
            swapDirectionValue &&
            (currentStep === "user-deposit-seen" ||
              currentStep === "server-depositing") && (
              <SwapProcessingStep
                presentation={swapData?.bitcoinPayout ? "pay" : "swap"}
                swapData={displaySwapData}
                swapId={displaySwapData.id}
              />
            )}

          {currentStep === "expired" && (
            <div className="space-y-4">
              <div className="overflow-hidden rounded-2xl border border-border/50 bg-card/80 shadow-xl backdrop-blur-sm">
                <div className="flex items-center gap-3 border-b border-border/50 bg-muted/30 px-6 py-4">
                  <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                    Swap ID:
                  </p>
                  <code className="flex-1 font-mono text-xs text-foreground">
                    {displaySwapData.id}
                  </code>
                  <div className="h-2 w-2 animate-pulse rounded-full bg-primary/50" />
                </div>

                <div className="space-y-4 p-6">
                  <h3 className="text-xl font-semibold text-destructive">
                    Swap Expired
                  </h3>
                  <p className="text-muted-foreground">
                    The funding window has expired. Do not send tokens to this
                    payment. Start a new swap to try again.
                  </p>
                </div>
              </div>

              {/* CCTP-inbound recovery: rendered only when a session with a
                  recorded burn_tx_hash exists — the component self-hides
                  otherwise. */}
              {cctpSession?.burn_tx_hash && (
                <CctpInboundRecoveryStep swapId={displaySwapData.id} />
              )}
            </div>
          )}

          {currentStep === "refundable" && (
            <>
              {(swapDirectionValue === "arkade_to_evm" ||
                swapDirectionValue === "arkade_to_lightning") && (
                <RefundArkadeStep
                  swapData={
                    displaySwapData as
                      | ArkadeToEvmSwapResponse
                      | ArkadeToLightningSwapResponse
                  }
                />
              )}

              {(swapDirectionValue === "evm_to_bitcoin" ||
                swapDirectionValue === "evm_to_arkade" ||
                swapDirectionValue === "evm_to_lightning") && (
                <RefundEvmStep
                  gaslessOnly={!!swapData?.bitcoinPayout}
                  swapData={
                    displaySwapData as
                      | EvmToBitcoinSwapResponse
                      | EvmToArkadeSwapResponse
                      | EvmToLightningSwapResponse
                  }
                />
              )}

              {(swapDirectionValue === "lightning_to_arkade" ||
                swapDirectionValue === "lightning_to_evm" ||
                swapDirectionValue === "lightning_to_bitcoin") && (
                <RefundLightningStep
                  swapData={
                    displaySwapData as
                      | LightningToArkadeSwapResponse
                      | LightningToEvmSwapResponse
                      | LightningToBitcoinSwapResponse
                  }
                />
              )}

              {(swapDirectionValue === "btc_to_arkade" ||
                swapDirectionValue === "bitcoin_to_evm" ||
                swapDirectionValue === "bitcoin_to_lightning") && (
                <RefundBitcoinStep
                  swapData={
                    displaySwapData as
                      | BtcToArkadeSwapResponse
                      | BitcoinToEvmSwapResponse
                      | BitcoinToLightningSwapResponse
                  }
                />
              )}
            </>
          )}

          {currentStep === "success" &&
            swapDirectionValue &&
            (swapData?.bitcoinPayout ? (
              <PaySuccessStep
                swap={displaySwapData}
                payout={swapData.bitcoinPayout}
                names={swapData.payRecipientNames}
                usdRate={swapData.payUsdRate}
                claimTxid={swapData.bitcoinClaimBroadcast}
              />
            ) : (
              <SuccessStep
                swapData={displaySwapData}
                claimTxid={swapData?.bitcoinClaimBroadcast}
              />
            ))}

          {currentStep === "refunded" && (
            <RefundedStep swapData={displaySwapData} />
          )}
        </>
      )}
    </>
  );
  return swapData?.bitcoinPayout && displaySwapData ? (
    <PayFundingLayout
      names={swapData.payRecipientNames}
      requestedAmounts={swapData.payRequestedAmounts}
      swap={displaySwapData}
      payout={swapData.bitcoinPayout}
      step={currentStep}
      supersededBy={swapData.supersededBy}
    >
      {content}
    </PayFundingLayout>
  ) : (
    content
  );
}
