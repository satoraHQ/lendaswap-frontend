import type { Chain } from "@satora/swap";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type QuoteResponse } from "../api";
import {
  isNetworkError,
  retryDelayMs,
  waitForRetry,
} from "../utils/networkRetry";

export interface UseQuoteParams {
  sourceChain: Chain | undefined;
  sourceToken: string | undefined;
  targetChain: Chain | undefined;
  targetToken: string | undefined;
  /**
   * ATA-existence flag for non-EVM CCTP destinations (Solana). Forwarded
   * to `/quote` so the bridge fee reflects whether Circle has to pre-fund
   * the recipient's USDC account. EVM destinations always pass `false`.
   * Pair changes (chain change, address edit, RPC re-probe) reset the
   * dedupe key so the fee re-renders.
   */
  bridgeRecipientSetup: boolean;
  /**
   * Lightning destination (invoice / address / LNURL) for
   * Arkade → Lightning pairs. When set, the SDK serves the quote from
   * `/quote/lightning-send` with the provider's exact send fee; the
   * dedupe key includes it so edits re-fetch.
   */
  lightningDestination?: string;
  /**
   * Active promo code. Part of the dedupe key, so setting or clearing it
   * re-fetches and the quote always shows the fee `createSwap` will charge.
   */
  promoCode?: string | null;
}

export interface RefreshArgs {
  sourceAmount?: number;
  targetAmount?: number;
}

/**
 * - `"ready"`: `quote` was priced for exactly these args.
 * - `"loading"`: no answer for these args yet (not requested, in flight, or
 *   waiting to retry after a network failure).
 * - `"failed"`: the server refused these args or errored.
 */
export type QuoteStatus = "ready" | "loading" | "failed";

export interface UseQuoteResult {
  /**
   * The latest quote for this pair. It may belong to an earlier amount: only
   * show or use its amounts and fees while `statusOf(args)` is `"ready"`.
   */
  quote: QuoteResponse | undefined;
  /** Whether `quote` answers `args` with the current pair and options. */
  statusOf: (args: RefreshArgs) => QuoteStatus;
  /**
   * Fetch a fresh quote with the given amount. Aborts any in-flight request.
   * Without a response (network failure) it keeps retrying until it gets one
   * or is aborted. Resolves with the new quote (or `undefined` if the request
   * was aborted or refused). The result is also stored in the hook's `quote`
   * state.
   */
  refresh: (args: RefreshArgs) => Promise<QuoteResponse | undefined>;
  /** Abort the request (or its pending retry) that has no answer yet. */
  cancel: () => void;
}

/**
 * Owns quote state for a given asset pair. Each call to `refresh` triggers
 * a new fetch with either source_amount or target_amount; in-flight requests
 * are aborted when superseded, when the asset pair changes or on unmount.
 */
export function useQuote(params: UseQuoteParams): UseQuoteResult {
  const {
    sourceChain,
    sourceToken,
    targetChain,
    targetToken,
    bridgeRecipientSetup,
    lightningDestination,
    promoCode,
  } = params;
  const [quote, setQuote] = useState<QuoteResponse | undefined>();
  // The last answered request, so callers can tell whose amounts `quote` has.
  const [answered, setAnswered] = useState<{ key: string; ok: boolean }>();
  const abortRef = useRef<AbortController | null>(null);
  // Dedupe key for the last in-flight or completed request. Prevents firing
  // a duplicate API call when the effect re-runs with identical args
  // (e.g. React StrictMode dev double-invoke).
  const lastRequestKeyRef = useRef<string | null>(null);
  // Mirror of the latest successful quote, readable inside `refresh`.
  // Needed so dedupe-hit callers get the cached response back rather than
  // `undefined`, which would otherwise lose the caller's follow-up state
  // sync if an earlier in-flight request was cancelled between
  // fetch-started and fetch-settled.
  const quoteRef = useRef<QuoteResponse | undefined>(undefined);

  const cancel = useCallback(() => {
    if (!abortRef.current) return;
    abortRef.current.abort();
    abortRef.current = null;
    lastRequestKeyRef.current = null;
  }, []);
  useEffect(() => cancel, [cancel]);

  // Reset state when the asset pair changes so a stale quote from the previous
  // pair doesn't leak through. `bridgeRecipientSetup` flipping doesn't
  // require resetting `quote` — the dedupe key in `refresh` already
  // includes it, so a fresh fetch fires while the previous quote's limits
  // stay on screen.
  useEffect(() => {
    if (!sourceChain || !sourceToken || !targetChain || !targetToken) {
      return;
    }
    cancel();
    lastRequestKeyRef.current = null;
    quoteRef.current = undefined;
    setQuote(undefined);
    setAnswered(undefined);
  }, [sourceChain, sourceToken, targetChain, targetToken, cancel]);

  const keyOf = useCallback(
    (args: RefreshArgs) =>
      `${sourceChain}|${sourceToken}|${targetChain}|${targetToken}|s=${args.sourceAmount ?? ""}|t=${args.targetAmount ?? ""}|setup=${bridgeRecipientSetup}|ln=${lightningDestination ?? ""}|promo=${promoCode ?? ""}`,
    [
      sourceChain,
      sourceToken,
      targetChain,
      targetToken,
      bridgeRecipientSetup,
      lightningDestination,
      promoCode,
    ],
  );

  const statusOf = (args: RefreshArgs): QuoteStatus => {
    if (answered?.key !== keyOf(args)) return "loading";
    return answered.ok ? "ready" : "failed";
  };

  const refresh = useCallback(
    async (args: RefreshArgs): Promise<QuoteResponse | undefined> => {
      if (!sourceChain || !sourceToken || !targetChain || !targetToken) {
        return undefined;
      }
      if (args.sourceAmount == null && args.targetAmount == null) {
        return undefined;
      }

      // Dedupe: skip the network call if the last request was for the
      // same args and pair. Return the cached quote (not undefined) so
      // callers re-invoking after a cancelled in-flight request still
      // get the response back and can run their follow-up side-effects
      // (e.g. syncing the opposite amount into UI state).
      const key = keyOf(args);
      if (lastRequestKeyRef.current === key) {
        return quoteRef.current;
      }
      lastRequestKeyRef.current = key;

      abortRef.current?.abort();
      const abort = new AbortController();
      abortRef.current = abort;
      setAnswered(undefined);

      for (let attempt = 0; ; attempt++) {
        try {
          const q = await api.getQuote({
            lightningDestination,
            sourceChain,
            sourceToken,
            targetChain,
            targetToken,
            sourceAmount: args.sourceAmount,
            targetAmount: args.targetAmount,
            bridgeRecipientSetup,
            promoCode,
          });
          if (abort.signal.aborted) {
            return undefined;
          }
          abortRef.current = null;
          quoteRef.current = q;
          setQuote(q);
          setAnswered({ key, ok: true });
          return q;
        } catch (err) {
          if (abort.signal.aborted) {
            return undefined;
          }
          console.error("Quote fetch failed:", err);
          if (!isNetworkError(err)) {
            // The server answered. Clear the dedupe key so the next call can
            // ask again.
            abortRef.current = null;
            lastRequestKeyRef.current = null;
            setAnswered({ key, ok: false });
            return undefined;
          }
          const cameOnline = await waitForRetry(
            retryDelayMs(attempt),
            abort.signal,
          );
          if (abort.signal.aborted) {
            return undefined;
          }
          // The first request after reconnecting can still fail: start over
          // with the short delays.
          if (cameOnline) attempt = -1;
        }
      }
    },
    [
      sourceChain,
      sourceToken,
      targetChain,
      targetToken,
      bridgeRecipientSetup,
      lightningDestination,
      promoCode,
      keyOf,
    ],
  );

  return { quote, statusOf, refresh, cancel };
}
