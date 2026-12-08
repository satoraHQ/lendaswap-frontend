import type { CctpMessageStatus } from "@satora/swap";
import { ArrowRight, Check, ExternalLink, Loader2, X } from "lucide-react";
import type { GetSwapResponse } from "../../../api";
import {
  getBlockexplorerTxLink,
  getTokenNetworkIcon,
} from "../../../utils/tokenUtils";
import { getRangeUsdcUrl } from "./rangeExplorer";

export type BridgeStepState = "done" | "active" | "waiting" | "error";

export interface BridgeStep {
  label: string;
  state: BridgeStepState;
  txHash?: string | null;
  href?: string;
}

/**
 * The three CCTP legs of an outbound payout, derived from the IRIS status:
 * the server's claim burns on the source chain, Circle attests, and the
 * destination mints (Circle's forwarder or the Satora relayer).
 *
 * Only IRIS's terminal `FAILED` (forwarding failed) marks a step as failed.
 * A tracking timeout or network error leaves the steps where they were: the
 * transfer itself is unaffected and still lands.
 */
export function deriveCctpBridgeSteps(params: {
  sourceChain: string;
  targetChain: string;
  targetNetwork: string;
  burnTxHash: string | null | undefined;
  mintTxHash: string | null | undefined;
  status: CctpMessageStatus | null;
}): BridgeStep[] {
  const {
    sourceChain,
    targetChain,
    targetNetwork,
    burnTxHash,
    mintTxHash,
    status,
  } = params;

  const attestation: BridgeStepState =
    status === "COMPLETE" || status === "FORWARDING" || status === "FAILED"
      ? "done"
      : "active";

  const mint: BridgeStepState =
    status === "COMPLETE"
      ? "done"
      : status === "FAILED"
        ? "error"
        : status === "FORWARDING"
          ? "active"
          : "waiting";

  return [
    {
      label: "Claim & burn",
      state: burnTxHash ? "done" : "active",
      txHash: burnTxHash,
      href: burnTxHash
        ? getBlockexplorerTxLink(sourceChain, burnTxHash)
        : undefined,
    },
    {
      label: "Circle attestation",
      state: attestation,
      // Range indexes CCTP messages by their source burn.
      href: burnTxHash ? getRangeUsdcUrl(burnTxHash) : undefined,
    },
    {
      label: `Mint on ${targetNetwork}`,
      state: mint,
      txHash: mint === "done" ? mintTxHash : null,
      href:
        mint === "done" && mintTxHash
          ? getBlockexplorerTxLink(targetChain, mintTxHash)
          : undefined,
    },
  ];
}

function shortHash(hash: string): string {
  return `${hash.slice(0, 6)}…${hash.slice(-4)}`;
}

function StepDot({ state }: { state: BridgeStepState }) {
  switch (state) {
    case "done":
      return (
        <span className="flex h-5 w-5 items-center justify-center rounded-full bg-green-500/15 text-green-600 dark:text-green-400">
          <Check className="h-3 w-3" />
        </span>
      );
    case "active":
      return (
        <span className="flex h-5 w-5 items-center justify-center text-amber-500">
          <Loader2 className="h-4 w-4 animate-spin" />
        </span>
      );
    case "error":
      return (
        <span className="flex h-5 w-5 items-center justify-center rounded-full bg-red-500/15 text-red-600 dark:text-red-400">
          <X className="h-3 w-3" />
        </span>
      );
    default:
      return (
        <span className="flex h-5 w-5 items-center justify-center">
          <span className="bg-muted-foreground/40 h-2 w-2 rounded-full" />
        </span>
      );
  }
}

function stateText(state: BridgeStepState): string {
  switch (state) {
    case "done":
      return "done";
    case "active":
      return "in progress";
    case "error":
      return "failed";
    default:
      return "waiting";
  }
}

function ChainLabel({
  swapData,
  chain,
  name,
  caption,
  align,
}: {
  swapData: GetSwapResponse;
  chain: string;
  name: string;
  caption: string;
  align: "start" | "end";
}) {
  return (
    <div
      className={`flex min-w-0 items-center gap-2 ${align === "end" ? "flex-row-reverse text-right" : ""}`}
    >
      <span className="flex h-7 w-7 shrink-0 items-center justify-center [&_svg]:h-full [&_svg]:w-full">
        {getTokenNetworkIcon({
          ...swapData.target_token,
          chain: chain as typeof swapData.target_token.chain,
        })}
      </span>
      <div className="min-w-0">
        <div className="truncate text-sm font-semibold">{name}</div>
        <div className="text-muted-foreground truncate text-xs">{caption}</div>
      </div>
    </div>
  );
}

/** Route header + step list for an outbound CCTP payout. */
export function CctpBridgeSteps({
  swapData,
  sourceChain,
  sourceNetwork,
  targetChain,
  targetNetwork,
  sentLabel,
  receivedLabel,
  steps,
}: {
  swapData: GetSwapResponse;
  sourceChain: string;
  sourceNetwork: string;
  targetChain: string;
  targetNetwork: string;
  sentLabel: string;
  receivedLabel: string;
  steps: BridgeStep[];
}) {
  return (
    <div className="w-full space-y-3">
      <div className="flex items-center justify-between gap-3">
        <ChainLabel
          swapData={swapData}
          chain={sourceChain}
          name={sourceNetwork}
          caption={sentLabel}
          align="start"
        />
        <ArrowRight className="text-muted-foreground h-4 w-4 shrink-0" />
        <ChainLabel
          swapData={swapData}
          chain={targetChain}
          name={targetNetwork}
          caption={receivedLabel}
          align="end"
        />
      </div>

      <ol className="space-y-2">
        {steps.map((step) => (
          <li
            key={step.label}
            className="border-border/60 bg-background/40 flex items-center gap-3 rounded-md border px-3 py-2.5 text-sm"
          >
            <StepDot state={step.state} />
            <span
              className={`flex-1 ${step.state === "waiting" ? "text-muted-foreground" : "font-medium"}`}
            >
              {step.label}
            </span>
            {step.href ? (
              <a
                href={step.href}
                target="_blank"
                rel="noopener noreferrer"
                className="text-muted-foreground hover:text-foreground flex items-center gap-1.5 font-mono text-xs"
              >
                {step.txHash ? shortHash(step.txHash) : stateText(step.state)}
                <ExternalLink className="h-3 w-3" />
              </a>
            ) : (
              <span className="text-muted-foreground text-xs">
                {stateText(step.state)}
              </span>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}
