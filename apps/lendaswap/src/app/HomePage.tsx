import {
  type Asset,
  CCTP_DOMAINS,
  getCctpBridgeTokens,
  getUsdt0BridgeTokens,
  isArkade,
  isBridgeOnlyChain,
  isBtc,
  isBtcOnchain,
  isCctpUsdc,
  isEvmSwapSource,
  isLightning,
  isNativeLockTarget,
  isSolanaToken,
  isSourceEvmChain,
  isTronToken,
  isValidSolanaAddress,
  type TokenInfo,
  toChainName,
} from "@satora/swap/light";
import { ArrowDown, ChevronDown, Loader } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { useAsync } from "react-use";
import { useAccount, useSwitchChain } from "wagmi";
import { Button } from "#/components/ui/button";
import { Skeleton } from "#/components/ui/skeleton";
import { Switch } from "#/components/ui/switch";
import {
  isBolt11Invoice,
  isLightningAddress,
  isLnurl,
} from "../utils/lightningAddress";
import { api, loadSdk } from "./api";
import { AddressInput } from "./components/AddressInput";
import { AmountInput } from "./components/AmountInput";
import { AssetDropDown } from "./components/AssetDropDown";
import { HigherLimitsDialog } from "./components/HigherLimitsDialog";
import { SupportErrorBanner } from "./components/SupportErrorBanner";
import { SwapLimits } from "./components/SwapLimits";
import { SwapSettingsMenu } from "./components/SwapSettingsMenu";
import { updateSwap, upsertCctpInboundSession } from "./db";
import { useArkadeFundingWallet } from "./hooks/useArkadeFundingWallet";
import { useBitcoinConfirmations } from "./hooks/useBitcoinConfirmations";
import { useGaslessFeature } from "./hooks/useGaslessFeature";
import { type RefreshArgs, useQuote } from "./hooks/useQuote";
import { useSwapsPaused } from "./hooks/useSwapsPaused";
import { useTokenBalance } from "./hooks/useTokenBalance";
import { formatSatsForUnit, useBtcUnit } from "./utils/btcUnit";
import { setPromoCode, usePromoCode } from "./utils/promoCode";
import {
  evmSmallestToSats,
  gaslessFeeBtc,
  protocolFeeBtc,
  serverNetworkFeeBtc,
  totalFeeBtc,
} from "./utils/quoteUtils";
import { getReferralCode, setReferralCode } from "./utils/referralCode";
import {
  fillForLimit,
  limitCheckedSats,
  limitSide,
} from "./utils/swapLimitSide";
import { formatTokenUrl, isEvmToken, parseUrlToken } from "./utils/tokenUtils";
import { useAppKit } from "./wallet";

// Build query string from amounts and target address
function buildQueryParams(
  srcAmt?: number,
  tgtAmt?: number,
  address?: string,
): string {
  const params = new URLSearchParams();
  if (srcAmt != null) params.set("sourceAmount", String(srcAmt));
  if (tgtAmt != null) params.set("targetAmount", String(tgtAmt));
  if (address) params.set("address", address);
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

const DEFAULT_USDC_POLYGON = "polygon:USDC";
const DEFAULT_BTC_LIGHTNING = "lightning:BTC";

/** Find a token in the list by its URL form ("lightning:BTC", "polygon:USDC"). */
function findToken(tokens: TokenInfo[], url: string): TokenInfo | undefined {
  const parsed = parseUrlToken(url);
  if (!parsed) return undefined;
  return tokens.find(
    (t) =>
      t.chain.toLowerCase() === parsed.chain.toLowerCase() &&
      t.symbol.toLowerCase() === parsed.symbol.toLowerCase(),
  );
}

// The canonical defaults (Lightning source, Polygon USDC target) can be
// disabled server-side, so fall back to whatever the server actually offers,
// preferring a pair that is valid with the other side when known.

function pickFallbackSource(
  tokens: TokenInfo[],
  routes: OnchainLightningRoutes,
  target?: TokenInfo,
): TokenInfo | undefined {
  const candidates = [
    tokens.find((t) => isLightning(t)),
    tokens.find((t) => isBtcOnchain(t)),
    tokens.find((t) => isArkade(t)),
    ...tokens.filter((t) => isEvmSwapSource(t.chain, t.token_id)),
  ].filter((t): t is TokenInfo => t !== undefined);
  if (target) {
    const valid = candidates.find((c) => isValidPair(c, target, routes));
    if (valid) return valid;
  }
  return candidates[0];
}

function pickFallbackTarget(
  tokens: TokenInfo[],
  routes: OnchainLightningRoutes,
  source?: TokenInfo,
): TokenInfo | undefined {
  const nonBridge = tokens.filter((t) => !isBridgeOnlyChain(t.chain));
  const candidates = [
    findToken(nonBridge, DEFAULT_USDC_POLYGON),
    ...nonBridge.filter((t) => isEvmToken(t.chain)),
    nonBridge.find((t) => isLightning(t)),
    nonBridge.find((t) => isArkade(t)),
  ].filter((t): t is TokenInfo => t !== undefined);
  if (source) {
    const valid = candidates.find((c) => isValidPair(source, c, routes));
    if (valid) return valid;
  }
  return candidates[0];
}

/**
 * On-chain BTC ⇄ Lightning routes the server lists in `/swap-pairs`. A
 * deployment enables them separately from their chains, so `/tokens` alone
 * cannot tell whether they are offered.
 */
type OnchainLightningRoutes = { toLightning: boolean; fromLightning: boolean };

/** Check if a source→target pair is a valid swap direction */
function isValidPair(
  source: TokenInfo,
  target: TokenInfo,
  routes: OnchainLightningRoutes,
): boolean {
  if (isTronToken(source.chain)) return false;
  if (isTronToken(target.chain)) return isBtc(source);
  // EVM → EVM: not allowed
  if (isEvmToken(source.chain) && isEvmToken(target.chain)) return false;
  // A native lock (RBTC) is served towards every BTC leg.
  if (isNativeLockSource(source)) {
    return isLightning(target) || isArkade(target) || isBtcOnchain(target);
  }
  // BTC → BTC: onchain/lightning → arkade, arkade → lightning, and
  // onchain ⇄ lightning where the server offers it
  if (isBtc(source) && isBtc(target)) {
    if ((isBtcOnchain(source) || isLightning(source)) && isArkade(target))
      return true;
    if (isArkade(source) && isLightning(target)) return true;
    if (isBtcOnchain(source) && isLightning(target)) return routes.toLightning;
    if (isLightning(source) && isBtcOnchain(target))
      return routes.fromLightning;
    return false;
  }
  return true;
}

// Valid targets for a given source:
//  - BTC onchain → Arkade + Lightning (if offered) + all EVM tokens
//  - Lightning → Arkade + BTC onchain (if offered) + all EVM tokens
//  - Arkade → Lightning + all EVM tokens
//  - EVM token → all BTC tokens
function getAvailableTargetAssets(
  btcTokens: TokenInfo[],
  evmTokens: TokenInfo[],
  allTokens: TokenInfo[],
  routes: OnchainLightningRoutes,
  sourceAsset?: TokenInfo,
): TokenInfo[] {
  const sort = (list: TokenInfo[]) =>
    list.sort((a, b) => a.symbol.localeCompare(b.symbol));

  // Bridge-only tokens (USDC on Base, Optimism, etc.). Rootstock is a bridge
  // destination for USDT0 but settles its own coin: RBTC is already in
  // `evmTokens`, so it is not a bridge token as well.
  const bridgeTokens = allTokens.filter(
    (t) =>
      isBridgeOnlyChain(t.chain) &&
      !isNativeLockTarget(t.chain, String(t.token_id)),
  );

  if (!sourceAsset) {
    return sort([...allTokens]);
  }

  if (isBtcOnchain(sourceAsset)) {
    // Onchain BTC → EVM tokens + Arkade + Lightning + CCTP bridge tokens
    const btcTargets = btcTokens.filter(
      (t) => isArkade(t) || (routes.toLightning && isLightning(t)),
    );
    return sort([...evmTokens, ...btcTargets, ...bridgeTokens]);
  }

  if (isLightning(sourceAsset)) {
    // Lightning → EVM tokens + Arkade + onchain BTC + CCTP bridge tokens
    const btcTargets = btcTokens.filter(
      (t) => isArkade(t) || (routes.fromLightning && isBtcOnchain(t)),
    );
    return sort([...evmTokens, ...btcTargets, ...bridgeTokens]);
  }

  if (isArkade(sourceAsset)) {
    // Arkade → EVM tokens + Lightning + CCTP bridge tokens
    const lightningTokens = btcTokens.filter((t) => isLightning(t));
    return sort([...evmTokens, ...lightningTokens, ...bridgeTokens]);
  }

  if (isNativeLockSource(sourceAsset)) {
    return sort(btcTokens);
  }

  if (isEvmToken(sourceAsset.chain)) {
    return sort([...btcTokens]);
  }

  return sort([...allTokens]);
}

/**
 * The coin of a native-lock chain (RBTC on Rootstock) as a swap source: one
 * payable transaction locks it, so there is no relayed (gasless) funding,
 * and the wallet pays gas from the same balance.
 */
function isNativeLockSource(token: TokenInfo): boolean {
  return isNativeLockTarget(token.chain, token.token_id);
}

/**
 * Gas a native-lock source keeps back from "Max": Rootstock gas is cheap
 * (about 0.06 gwei × 250k gas for the lock), so 0.0001 RBTC covers the lock
 * and a refund with room to spare.
 */
const NATIVE_LOCK_GAS_RESERVE_WEI = 100_000_000_000_000n;

export function HomePage() {
  const navigate = useNavigate();
  const params = useParams<{ sourceToken?: string; targetToken?: string }>();
  const {
    address: connectedAddress,
    isConnected: isWeb3WalletConnected,
    chain: web3WalletConnectedChain,
  } = useAccount();

  const { switchChainAsync } = useSwitchChain();
  const { open: openConnectModal } = useAppKit();
  // Embedded Lendasat wallet or connected Inscrib3 wallet: either one gives
  // us an Arkade address to receive into.
  const { address: arkAddress } = useArkadeFundingWallet();

  useEffect(() => {
    document.title = "Satora - Lightning-Fast Bitcoin Atomic Swaps";
    // Have the deposit page ready before a swap can be created.
    loadSdk()
      .then(() => import("./wizard"))
      .catch(() => {}); // opening the page retries
  }, []);

  // Parse URL params like "lightning:btc" or "polygon:0x1234" into {chain, address}
  const urlSourceToken = params.sourceToken
    ? parseUrlToken(params.sourceToken)
    : undefined;
  const urlTargetToken = params.targetToken
    ? parseUrlToken(params.targetToken)
    : undefined;

  const [searchParams] = useSearchParams();

  // Initialize amounts from URL search params (e.g. ?sourceAmount=100&targetAmount=0.005)
  // Only the amount of the last edited field is used as entered; the other
  // side always comes from the quote (see `sourceAmount`/`targetAmount`).
  const [enteredSourceAmount, setSourceAmountState] = useState<
    number | undefined
  >(() => {
    const v = searchParams.get("sourceAmount");
    return v ? Number(v) : undefined;
  });
  const [enteredTargetAmount, setTargetAmountState] = useState<
    number | undefined
  >(() => {
    const v = searchParams.get("targetAmount");
    return v ? Number(v) : undefined;
  });
  const [isCreatingSwap, setIsCreatingSwap] = useState(false);

  const [lastEditedField, setLastEditedField] = useState<
    "sourceAsset" | "targetAsset"
  >(() => {
    // If only targetAmount is provided via URL, treat it as the edited field
    // so the "target edited → derive source" effect fires correctly
    const hasSrc = searchParams.get("sourceAmount");
    const hasTgt = searchParams.get("targetAmount");
    return !hasSrc && hasTgt ? "targetAsset" : "sourceAsset";
  });
  const [targetAddress, setTargetAddress] = useState<string>(
    () => searchParams.get("address") ?? "",
  );
  const [isAddressValid, setIsAddressValid] = useState(true);
  const [swapError, setSwapError] = useState("");
  const gaslessFeatureEnabled = useGaslessFeature();
  const [gaslessEnabled, setGaslessEnabled] = useState(false);

  // Sync targetAddress from URL when search params change (e.g. user edits URL bar)
  const urlAddress = searchParams.get("address");
  useEffect(() => {
    if (urlAddress != null) {
      setTargetAddress(urlAddress);
    }
  }, [urlAddress]); // eslint-disable-line react-hooks/exhaustive-deps

  // Persist referral code: URL param takes priority, then fall back to localStorage.
  // The initializer ensures localStorage is populated synchronously on first mount
  // (before any swap can be triggered). The useEffect handles subsequent in-app
  // navigation that changes ?ref= without a full page reload.
  const urlRef = searchParams.get("ref");
  const [_referralCode] = useState(() => {
    if (urlRef) {
      setReferralCode(urlRef);
      return urlRef;
    }
    return getReferralCode();
  });
  useEffect(() => {
    if (urlRef) {
      setReferralCode(urlRef);
    }
  }, [urlRef]);

  // Promo link (`?promo=CODE`): set before the first quote runs. The quote
  // carries what the code gives (shown as a badge); an unusable code is
  // dropped by `api.getQuote`, which re-quotes at the normal fee.
  const urlPromo = searchParams.get("promo");
  useState(() => {
    if (urlPromo) setPromoCode(urlPromo);
  });
  useEffect(() => {
    if (urlPromo) setPromoCode(urlPromo);
  }, [urlPromo]);
  const promoCode = usePromoCode();

  const {
    value: maybeAvailableTokens,
    loading: tokensLoading,
    error: tokensLoadingError,
  } = useAsync(async () => {
    return api.getTokens();
  });

  if (tokensLoadingError) {
    console.error(tokensLoadingError);
  }

  const { value: swapPairs } = useAsync(async () => {
    return api.getSwapPairs();
  });
  const onchainLightningRoutes = useMemo<OnchainLightningRoutes>(() => {
    const offered = (source: string, target: string) =>
      swapPairs?.pairs.some(
        (pair) => pair.source === source && pair.target === target,
      ) ?? false;
    return {
      toLightning: offered("Bitcoin", "Lightning"),
      fromLightning: offered("Lightning", "Bitcoin"),
    };
  }, [swapPairs]);

  const allAvailableTokens = useMemo(() => {
    // Spark is hidden from the swap form even when the server offers it.
    const btc = (maybeAvailableTokens?.btc_tokens || []).filter(
      (t) => String(t.chain).toLowerCase() !== "spark",
    );
    const evm = maybeAvailableTokens?.evm_tokens || [];
    // Add USDC on all CCTP bridge destination chains (Base, Optimism, etc.)
    // and USDT0 on the LayerZero OFT chains. These builders return
    // `BridgeTokenInfo` (wide `chain`, incl. Solana/bridge chains); the dropdown
    // and target-asset plumbing here are still typed on the narrow `TokenInfo`,
    // so narrow at this one boundary — the runtime values are unchanged.
    // TODO: widen the frontend token types to `BridgeTokenInfo`.
    const cctpBridgeTokens = getCctpBridgeTokens() as TokenInfo[];
    const usdt0BridgeTokens = getUsdt0BridgeTokens() as TokenInfo[];
    return [...btc, ...evm, ...cctpBridgeTokens, ...usdt0BridgeTokens];
  }, [maybeAvailableTokens]);

  const sourceAsset = allAvailableTokens.find(
    (t) =>
      t.chain.toLowerCase() === urlSourceToken?.chain.toLowerCase() &&
      t.symbol.toLowerCase() === urlSourceToken?.symbol.toLowerCase(),
  );
  const targetAsset = allAvailableTokens.find(
    (t) =>
      t.chain.toLowerCase() === urlTargetToken?.chain.toLowerCase() &&
      t.symbol.toLowerCase() === urlTargetToken?.symbol.toLowerCase(),
  );

  // RBTC claimed through RIF Relay is paid to the wallet that signs the
  // claim, so on such a chain the payout address is the connected wallet.
  const rifTargetChainId =
    targetAsset &&
    isNativeLockTarget(targetAsset.chain, String(targetAsset.token_id)) &&
    Number.isInteger(Number(targetAsset.chain))
      ? Number(targetAsset.chain)
      : undefined;
  const [rifTarget, setRifTarget] = useState(false);
  useEffect(() => {
    setRifTarget(false);
    if (rifTargetChainId === undefined) return;
    let cancelled = false;
    api
      .getRifRelay(rifTargetChainId)
      .then((relay) => !cancelled && setRifTarget(relay !== undefined))
      .catch((error) => console.warn("RIF Relay lookup failed:", error));
    return () => {
      cancelled = true;
    };
  }, [rifTargetChainId]);
  const rifPayoutMismatch =
    rifTarget &&
    (!connectedAddress ||
      targetAddress.toLowerCase() !== connectedAddress.toLowerCase());

  // The URL (including the hardcoded "/" redirect) may name a token the
  // server has disabled (e.g. Lightning). Once tokens have loaded, replace
  // any side that doesn't resolve with an available fallback.
  const urlSourceParam = params.sourceToken;
  const urlTargetParam = params.targetToken;
  useEffect(() => {
    if (tokensLoading || allAvailableTokens.length === 0) return;
    if (!urlSourceParam || !urlTargetParam) return;
    if (sourceAsset && targetAsset) return;

    const fallbackSource =
      sourceAsset ??
      pickFallbackSource(
        allAvailableTokens,
        onchainLightningRoutes,
        targetAsset,
      );
    const fallbackTarget =
      targetAsset &&
      (!fallbackSource ||
        isValidPair(fallbackSource, targetAsset, onchainLightningRoutes))
        ? targetAsset
        : pickFallbackTarget(
            allAvailableTokens,
            onchainLightningRoutes,
            fallbackSource,
          );
    if (!fallbackSource || !fallbackTarget) return;

    const src = formatTokenUrl(fallbackSource);
    const tgt = formatTokenUrl(fallbackTarget);
    if (src === urlSourceParam && tgt === urlTargetParam) return;
    navigate(`/${src}/${tgt}`, { replace: true });
  }, [
    tokensLoading,
    allAvailableTokens,
    onchainLightningRoutes,
    urlSourceParam,
    urlTargetParam,
    sourceAsset,
    targetAsset,
    navigate,
  ]);

  // ── Target address auto-fill / clear ─────────────────────────────────
  // When the target token type changes (EVM ↔ BTC), clear the address so
  // an EVM address doesn't linger in a BTC field and vice-versa.
  // When switching to an EVM target, auto-fill from the connected wallet.

  const isEvmTarget = targetAsset ? isEvmToken(targetAsset.chain) : false;
  // Only an on-chain Bitcoin payout is gated by a confirmation depth.
  const { confirmations, setConfirmations } = useBitcoinConfirmations();
  const targetChainKey = targetAsset?.chain;

  const isInitialTargetChainSet = useRef(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: only re-run when target chain changes, not on every dep change
  useEffect(() => {
    if (!targetChainKey) return;

    // On initial page load, preserve any address provided via URL params
    if (!isInitialTargetChainSet.current) {
      isInitialTargetChainSet.current = true;
      if (urlAddress) return;
    }

    if (isEvmTarget) {
      // Switching to an EVM target - auto-fill wallet address
      const maybeWeb3Address = connectedAddress?.toString();
      if (maybeWeb3Address && isWeb3WalletConnected) {
        setTargetAddress(maybeWeb3Address);
      } else {
        setTargetAddress("");
      }
    } else if (targetAsset && isArkade(targetAsset) && arkAddress) {
      // A connected Arkade wallet provides the address — auto-fill it.
      setTargetAddress(arkAddress);
    } else {
      // Switching to a BTC target - clear any stale EVM address
      setTargetAddress("");
    }
    // Deliberately not keyed on `arkAddress`: a wallet connecting or
    // disconnecting must not wipe an address the user typed. The effect
    // below handles those transitions.
  }, [targetChainKey]);

  // Also react to the Arkade wallet while the target is Arkade: fill an
  // empty field on connect, follow the wallet when its active account
  // changes, and clear the field on disconnect. An address the user typed
  // themselves (one that never came from the wallet) is left alone.
  const isArkadeTarget = targetAsset ? isArkade(targetAsset) : false;
  const previousArkAddress = useRef<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only re-run on wallet connect/disconnect/account events
  useEffect(() => {
    const previous = previousArkAddress.current;
    previousArkAddress.current = arkAddress;
    if (!isArkadeTarget) return;
    const fieldHoldsWalletAddress =
      previous !== null && targetAddress === previous;
    if (arkAddress && (!targetAddress || fieldHoldsWalletAddress)) {
      setTargetAddress(arkAddress);
    } else if (!arkAddress && fieldHoldsWalletAddress) {
      setTargetAddress("");
    }
  }, [arkAddress]);

  // Also react to wallet connect/disconnect while target is EVM
  // biome-ignore lint/correctness/useExhaustiveDependencies: only re-run on wallet connect/disconnect events
  useEffect(() => {
    if (!isEvmTarget) return;
    const maybeWeb3Address = connectedAddress?.toString();
    if (maybeWeb3Address && isWeb3WalletConnected && !targetAddress) {
      setTargetAddress(maybeWeb3Address);
    } else if (!isWeb3WalletConnected && targetAddress === connectedAddress) {
      setTargetAddress("");
    }
  }, [connectedAddress, isWeb3WalletConnected]);

  const availableTargetTokens = getAvailableTargetAssets(
    maybeAvailableTokens?.btc_tokens || [],
    maybeAvailableTokens?.evm_tokens || [],
    allAvailableTokens,
    onchainLightningRoutes,
    sourceAsset,
  );

  const [feeExpanded, setFeeExpanded] = useState(false);

  // CCTP-only source detection is now handled entirely inside the SDK:
  // `Client.getQuote` rewrites the chain/token + pads or nets amounts
  // by the CCTPv2 fast-transfer fee, and surfaces the fee via the
  // `quote.bridge_fee` field. We pass the user's actual source asset
  // straight through.
  const sourceTokenId = sourceAsset?.token_id;
  const sourceChain = sourceAsset?.chain;
  const sourceDecimals = sourceAsset?.decimals;
  const isSourceBtc = sourceAsset ? isBtc(sourceAsset) : false;
  const isSourceEvm = sourceAsset ? isEvmToken(sourceAsset.chain) : false;
  const isNativeSource = sourceAsset ? isNativeLockSource(sourceAsset) : false;
  const gaslessOffered = isSourceEvm && !isNativeSource;
  // `needsCctpQuoteRewrite` kept for the `createSwap` branch below,
  // which still builds its own Arbitrum-side call + CCTP session.
  const needsCctpQuoteRewrite = sourceAsset
    ? isCctpUsdc(sourceAsset) && !isSourceEvmChain(sourceAsset.chain)
    : false;

  // Reset gasless toggle when the source cannot be funded through the relay
  useEffect(() => {
    if (!gaslessOffered) setGaslessEnabled(false);
  }, [gaslessOffered]);

  const targetTokenId = targetAsset?.token_id;
  const targetChain = targetAsset?.chain;

  // Solana destinations: probe RPC for whether the recipient already has
  // a USDC ATA. The result flips the bridge fee in the quote between the
  // standard (~$0.30) and ATA-setup (~$0.48) variants. Default `true`
  // (paranoid: assume ATA missing) for Solana whenever the probe hasn't
  // confirmed otherwise — under-charging would cause the burn to underflow
  // when the ATA actually needs creating. EVM destinations always `false`.
  const isSolanaTarget = !!targetChain && isSolanaToken(targetChain);
  const [bridgeRecipientSetup, setBridgeRecipientSetup] =
    useState<boolean>(false);

  useEffect(() => {
    if (!isSolanaTarget) {
      setBridgeRecipientSetup(false);
      return;
    }
    if (!isValidSolanaAddress(targetAddress)) {
      setBridgeRecipientSetup(true);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const { deriveSolanaUsdcAta, solanaAtaExists } = await import(
          "./utils/solana"
        );
        const ata = await deriveSolanaUsdcAta(targetAddress);
        const exists = await solanaAtaExists(ata);
        if (!cancelled) setBridgeRecipientSetup(!exists);
      } catch (err) {
        if (!cancelled) {
          console.warn(
            "Solana ATA probe failed in quote path; assuming ATA missing:",
            err,
          );
          setBridgeRecipientSetup(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isSolanaTarget, targetAddress]);

  // Arkade, on-chain BTC or EVM → Lightning with a concrete destination: the
  // SDK serves the quote from /quote/lightning-send (provider's real send
  // fee) instead of the flat estimate. Single quote path, so the amount sync
  // below renders the exact lock amount with no estimate/exact race.
  const isLightningSendQuote =
    !!sourceAsset &&
    !!targetAsset &&
    (isArkade(sourceAsset) ||
      isBtcOnchain(sourceAsset) ||
      isEvmSwapSource(sourceAsset.chain, sourceAsset.token_id)) &&
    isLightning(targetAsset);
  const isLnDestination =
    !!targetAddress &&
    (isBolt11Invoice(targetAddress) ||
      isLightningAddress(targetAddress) ||
      isLnurl(targetAddress));
  const lightningDestination =
    isLightningSendQuote && isAddressValid && isLnDestination
      ? targetAddress
      : undefined;

  const swapsPaused = useSwapsPaused();

  const {
    quote,
    statusOf: quoteStatusOf,
    refresh: refreshQuote,
    cancel: cancelQuote,
  } = useQuote({
    sourceChain,
    sourceToken: sourceTokenId,
    targetChain,
    targetToken: targetTokenId,
    bridgeRecipientSetup,
    lightningDestination,
    promoCode,
  });
  // Only show what the active code gives; a cleared code hides the badge
  // even while the last quote still carries it.
  const promo = quote?.promo?.code === promoCode ? quote?.promo : undefined;
  // The displayed quote was priced with a code that is no longer active
  // (e.g. one a rejected create just cleared): wait for the requote. A quote
  // without a promo while a code is active (the amount is above its cap) is
  // fine: create then sends no code and charges the fee shown.
  const quotePromoStale =
    quote?.promo != null && quote.promo.code !== promoCode;
  // Create with the code the shown quote was priced with, never another.
  const createPromoCode = quotePromoStale ? undefined : quote?.promo?.code;

  // Determine which side is pinned and what to send.
  // If the pinned side has no value, fetch with a small default just to
  // populate the fees/limits panel; the opposite side then stays empty.
  const isSourcePinned = lastEditedField === "sourceAsset";
  const pinnedAmount = isSourcePinned
    ? enteredSourceAmount
    : enteredTargetAmount;
  const hasPinnedAmount = pinnedAmount != null && pinnedAmount > 0;
  const quoteArgs = useMemo<RefreshArgs>(() => {
    if (!hasPinnedAmount) {
      return {
        sourceAmount: isSourceBtc ? 10_000 : 10 ** (sourceDecimals ?? 0),
      };
    }
    return isSourcePinned
      ? { sourceAmount: pinnedAmount }
      : { targetAmount: pinnedAmount };
  }, [
    hasPinnedAmount,
    isSourcePinned,
    pinnedAmount,
    isSourceBtc,
    sourceDecimals,
  ]);

  // The side that isn't pinned comes from the quote, and only while that
  // quote answers the current input: never an amount from an earlier one.
  const quoteStatus = quoteStatusOf(quoteArgs);
  const isQuoteReady = quoteStatus === "ready";
  const isLoadingQuote =
    !!sourceAsset && !!targetAsset && quoteStatus === "loading";
  const quotedAmount = (amount: number | string | undefined) => {
    if (!isQuoteReady || !hasPinnedAmount || amount == null) return undefined;
    return Number.isFinite(Number(amount)) ? Number(amount) : undefined;
  };
  const sourceAmount = isSourcePinned
    ? enteredSourceAmount
    : quotedAmount(quote?.net_source_amount);
  const targetAmount = isSourcePinned
    ? quotedAmount(quote?.net_target_amount)
    : enteredTargetAmount;

  // Debounced quote fetch - fires 300ms after the last amount change.
  // Uses the user's actual amount so amount-dependent fees (like CCTP bridge
  // fee) are accurate.
  useEffect(() => {
    const timer = window.setTimeout(() => refreshQuote(quoteArgs), 300);
    return () => {
      clearTimeout(timer);
      cancelQuote();
    };
  }, [quoteArgs, refreshQuote, cancelQuote]);

  // Debounced sync of amounts + address to URL (avoids navigating on every keystroke)
  const { sourceToken: urlSource, targetToken: urlTarget } = params;
  useEffect(() => {
    if (!urlSource || !urlTarget) return;
    const timeout = setTimeout(() => {
      const path = `/${urlSource}/${urlTarget}`;
      // Only persist the user-edited amount; the other is derived from the quote
      const syncSrcAmt =
        lastEditedField === "sourceAsset" ? sourceAmount : undefined;
      const syncTgtAmt =
        lastEditedField === "targetAsset" ? targetAmount : undefined;
      navigate(
        `${path}${buildQueryParams(syncSrcAmt, syncTgtAmt, targetAddress)}`,
        { replace: true },
      );
    }, 500);
    return () => clearTimeout(timeout);
  }, [
    sourceAmount,
    targetAmount,
    targetAddress,
    lastEditedField,
    urlSource,
    urlTarget,
    navigate,
  ]);

  // Navigate to a new source/target token pair (URL is the source of truth)
  function navigateToTokens(
    source: TokenInfo,
    target: TokenInfo,
    srcAmt?: number,
    tgtAmt?: number,
    address?: string,
  ) {
    const path = `/${formatTokenUrl(source)}/${formatTokenUrl(target)}`;
    // Only persist the user-edited amount; the other is derived from the quote
    const syncSrcAmt =
      lastEditedField === "sourceAsset" ? (srcAmt ?? sourceAmount) : undefined;
    const syncTgtAmt =
      lastEditedField === "targetAsset" ? (tgtAmt ?? targetAmount) : undefined;
    navigate(
      `${path}${buildQueryParams(syncSrcAmt, syncTgtAmt, address ?? targetAddress)}`,
      {
        replace: true,
      },
    );
  }

  const { balance: sourceBalance } = useTokenBalance(sourceAsset);
  const { balance: targetBalance } = useTokenBalance(targetAsset);

  const formatBalance = (balance: bigint | undefined, token: TokenInfo) => {
    if (balance === undefined) return undefined;
    const value = Number(balance) / 10 ** token.decimals;
    return value.toLocaleString(undefined, { maximumFractionDigits: 5 });
  };

  const isInitialLoading = tokensLoading;

  // ── EVM chain switching ──────────────────────────────────────────────
  // Determine which EVM chain the current asset pair requires, then
  // auto-switch the wallet. If the switch fails (user rejects, wallet
  // doesn't support it, etc.) we surface a manual fallback button.

  // Only require a chain switch for source EVM chains or target chains that
  // are NOT bridge-only (bridge targets don't need the wallet on that chain -
  // CCTP handles delivery automatically).
  const requiredEvmChain =
    sourceAsset && isEvmSwapSource(sourceAsset.chain, sourceAsset.token_id)
      ? sourceAsset.chain
      : targetAsset &&
          isEvmToken(targetAsset.chain) &&
          !isBridgeOnlyChain(targetAsset.chain)
        ? targetAsset.chain
        : undefined;

  const requiredChainId = requiredEvmChain
    ? Number(requiredEvmChain)
    : undefined;

  const isWrongChain =
    !gaslessEnabled &&
    requiredChainId !== undefined &&
    web3WalletConnectedChain !== undefined &&
    web3WalletConnectedChain.id !== requiredChainId;

  const [chainSwitchFailed, setChainSwitchFailed] = useState(false);

  const requestChainSwitch = useCallback(() => {
    if (!requiredChainId || !switchChainAsync) return;
    setChainSwitchFailed(false);
    switchChainAsync({ chainId: requiredChainId }).catch(() =>
      setChainSwitchFailed(true),
    );
  }, [requiredChainId, switchChainAsync]);

  // Auto-switch when the required chain changes
  useEffect(() => {
    if (isWrongChain) requestChainSwitch();
  }, [isWrongChain, requestChainSwitch]);

  // Clear failure state once the wallet is on the correct chain
  useEffect(() => {
    if (!isWrongChain) setChainSwitchFailed(false);
  }, [isWrongChain]);

  const requiredChainName = requiredEvmChain && toChainName(requiredEvmChain);

  const createSwap = async () => {
    if (!sourceAsset || !targetAsset) {
      return;
    }

    // CCTP-inbound source (USDC on Base / Optimism / Linea / etc.): the
    // backend doesn't accept these as source chains, so the SDK auto-remaps
    // to Arbitrum USDC and populates `bridge_source_chain` on our behalf.
    // We still persist a local session (swap_id + source chain) for the
    // wizard's BridgingCctpStep - the stored swap now reports the gross
    // burn on the source chain directly via `source_amount`.
    if (
      isCctpUsdc(sourceAsset) &&
      !isSourceEvmChain(sourceAsset.chain) &&
      sourceAmount != null
    ) {
      try {
        setIsCreatingSwap(true);
        setSwapError("");
        const sourceChainName = toChainName(sourceAsset.chain);
        const sourceDomain =
          CCTP_DOMAINS[sourceChainName as keyof typeof CCTP_DOMAINS];
        if (sourceDomain === undefined) {
          throw new Error(`No CCTP domain for source chain ${sourceChainName}`);
        }

        // The BTC variants (Lightning / Arkade / on-chain) all use the literal
        // "btc" token id; reuse `targetAsset.token_id` instead of hard-coding.
        const backendTarget: Asset = {
          chain: targetAsset.chain,
          tokenId: targetAsset.token_id,
        };

        // A BOLT11 invoice fixes the payout, so the SDK prices the source
        // side itself and refuses any amount next to it. Lightning
        // addresses / LNURLs are resolved server-side via LNURL-pay and
        // require `targetAmount` (sats). Arkade / onchain BTC swaps keep
        // using the user's source-chain USDC amount.
        const isInvoice =
          isLightning(targetAsset) && isBolt11Invoice(targetAddress);
        const useTargetAmount =
          isLightning(targetAsset) &&
          (isLightningAddress(targetAddress) || isLnurl(targetAddress)) &&
          targetAmount != null;

        const swap = await api.createSwap({
          promoCode: createPromoCode,
          // `api.createSwap` accepts either `Asset` or `TokenInfo` via
          // `sourceAsset`; we pass the legacy shape so the SDK auto-detects
          // the CCTP-only source and populates `inboundBridgeParams`.
          sourceAsset,
          target: backendTarget,
          ...(isInvoice
            ? {}
            : useTargetAmount
              ? { targetAmount: Number(targetAmount) }
              : { sourceAmount: Number(sourceAmount) }),
          targetAddress,
          gasless: true,
        });

        // The backend now returns `source_amount` as the gross burn on the
        // source chain (CCTP fee already baked in). Persist it verbatim.
        const burnAmountUsdc = BigInt(swap.source_amount);
        if (burnAmountUsdc <= 0n) {
          throw new Error(
            `Amount too small to cover CCTP fee (burn=${burnAmountUsdc}).`,
          );
        }

        await upsertCctpInboundSession({
          swap_id: swap.id,
          source_chain: sourceChainName,
          source_domain: sourceDomain,
          source_amount: burnAmountUsdc.toString(),
          source_token: formatTokenUrl(sourceAsset),
          target_token: formatTokenUrl(targetAsset),
          target_address: targetAddress,
          phase: "swap_created",
        });

        navigate(`/swap/${swap.id}/wizard`);
      } catch (e) {
        console.error("CCTP-inbound swap creation failed:", e);
        setSwapError(String(e));
      } finally {
        setIsCreatingSwap(false);
      }
      return;
    }

    try {
      setIsCreatingSwap(true);

      let selectedSourceAmount: number | undefined;
      let selectedTargetAmount: number | undefined;
      if (lastEditedField === "sourceAsset") {
        selectedSourceAmount = sourceAmount;
      } else {
        selectedTargetAmount = targetAmount;
      }

      // A BOLT11 invoice fixes the payout: the SDK refuses a source amount
      // next to it, whichever side the user edited last.
      if (isLightning(targetAsset) && isBolt11Invoice(targetAddress)) {
        selectedSourceAmount = undefined;
      }

      // BTC → Arkade backend requires targetAmount (sats_receive).
      // The quote already computed it, so always pass it through.
      // Lightning → Arkade is NOT included: it takes exactly one of
      // source/target, so it sends whichever side the user pinned.
      if (
        isBtcOnchain(sourceAsset) &&
        isArkade(targetAsset) &&
        selectedTargetAmount == null
      ) {
        selectedTargetAmount = targetAmount;
      }

      // Lightning addresses (user@domain) and LNURLs are resolved server-side
      // via LNURL-pay. When the user pinned the target side, pass the quoted
      // targetAmount through; when they pinned the source side, keep sending
      // only sourceAmount because Arkade → Lightning accepts either side, but
      // not both.
      if (
        isLightning(targetAsset) &&
        (isLightningAddress(targetAddress) || isLnurl(targetAddress)) &&
        selectedSourceAmount == null &&
        selectedTargetAmount == null
      ) {
        selectedTargetAmount = targetAmount;
      }

      // Bridge-only chain remapping (e.g. USDC on Base → Arbitrum USDC + CCTP bridge)
      // is handled automatically by the SDK's createSwap method.
      // For Solana destinations, forward the ATA-existence hint we
      // resolved at quote time so the bridge fee committed at creation
      // matches what calldata-fetch will rebuild later — and pin the claim
      // recipient (the destination USDC ATA) on the stored swap, so a bare
      // claim (e.g. the SDK's background auto-claim) can route the burn.
      let bridgeRecipient: string | undefined;
      let bridgeRecipientWallet: string | undefined;
      if (isSolanaTarget && isValidSolanaAddress(targetAddress)) {
        const { deriveSolanaUsdcAta } = await import("./utils/solana");
        bridgeRecipient = await deriveSolanaUsdcAta(targetAddress);
        bridgeRecipientWallet = bridgeRecipientSetup
          ? targetAddress
          : undefined;
      }
      const swap = await api.createSwap({
        promoCode: createPromoCode,
        sourceAsset,
        targetAsset,
        sourceAmount: selectedSourceAmount,
        targetAmount: selectedTargetAmount,
        targetAddress,
        userAddress: connectedAddress,
        gasless: gaslessEnabled,
        bridgeRecipientSetup,
        bridgeRecipient,
        bridgeRecipientWallet,
      });
      // Pin the create-time ATA-existence answer locally so the claim
      // path uses the same hookData / maxFee variant we just funded for.
      // Best-effort: failure to write doesn't block the swap (claim
      // falls back to re-probing with a console warning).
      await updateSwap(swap.id, {
        bridge_recipient_setup: bridgeRecipientSetup,
      }).catch((err) =>
        console.warn(
          "Failed to pin bridge_recipient_setup for swap",
          swap.id,
          err,
        ),
      );
      navigate(`/swap/${swap.id}/wizard`);
    } catch (e) {
      console.error(e);
      setSwapError(`${e}`);
    } finally {
      setIsCreatingSwap(false);
    }
  };

  const isWeb3WalletNeeded =
    (sourceAsset && isEvmToken(sourceAsset.chain) && !gaslessEnabled) ||
    rifTarget;
  const isConnectionStillNeeded = isWeb3WalletNeeded && !isWeb3WalletConnected;

  // Compute the BTC-equivalent amount in sats for limit validation
  // Limits from the quote are always in sats
  const btcAmountSats = useMemo(() => {
    if (!quote) return undefined;
    if (isSourceBtc && sourceAmount != null) {
      return sourceAmount;
    }
    if (!isSourceBtc && targetAmount != null) {
      return targetAmount;
    }
    if (!isSourceBtc && sourceAmount != null) {
      const exchangeRate = Number(quote.exchange_rate);
      if (exchangeRate === 0) return undefined;
      return Math.round(
        evmSmallestToSats(sourceAmount, exchangeRate, sourceDecimals ?? 0),
      );
    }
    return undefined;
  }, [quote, sourceAmount, targetAmount, isSourceBtc, sourceDecimals]);

  // Advertised pair limits (static server config). Prefer the live quote's
  // limits; before an amount is entered, fall back to /swap-pairs.
  const swapLimits = useMemo(() => {
    if (quote) return { min: quote.min_amount, max: quote.max_amount };
    const pair = swapPairs?.pairs.find(
      (p) => p.source === sourceChain && p.target === targetChain,
    );
    return pair ? { min: pair.min_sats, max: pair.max_sats } : undefined;
  }, [quote, swapPairs, sourceChain, targetChain]);

  const { unit: btcUnit } = useBtcUnit();
  const btcUnitLabel = btcUnit === "sats" ? "sats" : "BTC";

  // Check min/max against the same amount the server checks on this route,
  // not just the BTC leg (e.g. BTC → Arkade is checked on what you receive).
  const side = limitSide(
    isSourceBtc,
    targetAsset ? isBtc(targetAsset) : false,
    targetAsset ? isLightning(targetAsset) : false,
  );
  // Native BTC amounts are already sats; fall back to the BTC-leg estimate.
  const checkedSats =
    limitCheckedSats(
      side,
      isSourceBtc ? sourceAmount : undefined,
      targetAmount,
      quote ?? undefined,
    ) ?? btcAmountSats;

  const isBelowMin =
    quote != null &&
    checkedSats != null &&
    checkedSats < quote.min_amount &&
    checkedSats > 0;
  const isAboveMax =
    quote != null && checkedSats != null && checkedSats > quote.max_amount;
  const isOutOfLimits = isBelowMin || isAboveMax;

  // Check if the user has insufficient balance for the source token (EVM only)
  const insufficientBalance =
    sourceBalance !== undefined &&
    sourceAmount != null &&
    sourceAmount > 0 &&
    sourceBalance < BigInt(Math.round(sourceAmount));

  // Skeleton loader for initial loading state
  if (isInitialLoading) {
    return (
      <div className="flex animate-pulse flex-col p-3">
        {/* Sell skeleton */}
        <div className="rounded-2xl bg-muted p-4 pb-5">
          <div className="mb-3 h-4 w-8 rounded bg-muted-foreground/20" />
          <div className="flex items-center justify-between gap-4">
            <div className="h-10 flex-1 rounded-lg bg-muted-foreground/20" />
            <div className="h-10 w-28 rounded-full bg-muted-foreground/20" />
          </div>
        </div>
        {/* Arrow skeleton */}
        <div className="relative z-10 -my-3 flex justify-center">
          <div className="h-10 w-10 rounded-xl bg-background p-1">
            <div className="h-full w-full rounded-lg bg-muted" />
          </div>
        </div>
        {/* Buy skeleton */}
        <div className="rounded-2xl bg-muted p-4 pt-5">
          <div className="mb-3 h-4 w-8 rounded bg-muted-foreground/20" />
          <div className="flex items-center justify-between gap-4">
            <div className="h-10 flex-1 rounded-lg bg-muted-foreground/20" />
            <div className="h-10 w-28 rounded-full bg-muted-foreground/20" />
          </div>
        </div>
        {/* Address skeleton */}
        <div className="mt-3 rounded-2xl bg-muted p-4">
          <div className="mb-3 h-4 w-32 rounded bg-muted-foreground/20" />
          <div className="h-12 w-full rounded-xl bg-muted-foreground/20" />
        </div>
        {/* Button skeleton */}
        <div className="mt-3 h-14 w-full rounded-2xl bg-muted-foreground/20" />
      </div>
    );
  }

  const buttonDisabled =
    swapsPaused ||
    rifPayoutMismatch ||
    !targetAddress ||
    !isAddressValid ||
    isCreatingSwap ||
    quotePromoStale ||
    !isQuoteReady ||
    isOutOfLimits ||
    insufficientBalance ||
    (!sourceAmount && !targetAmount);

  const gaslessFeeEstimate =
    gaslessFeatureEnabled && quote && gaslessFeeBtc(quote);
  const totalFee = quote && totalFeeBtc(btcAmountSats, quote, gaslessEnabled);
  const networkFee = quote && serverNetworkFeeBtc(quote);
  const protocolFee = quote && protocolFeeBtc(btcAmountSats, quote);

  return (
    <div className="flex flex-col p-3">
      <SwapSettingsMenu
        confirmations={confirmations}
        onChange={setConfirmations}
      >
        {swapLimits && (
          <SwapLimits
            min={swapLimits.min}
            max={swapLimits.max}
            onSelect={(sats, bound) => {
              // Fill the field the server checks on this route, so the
              // filled amount is one creation accepts.
              const fill = fillForLimit(side, sats, bound, quote ?? undefined);
              if (fill.field === "source") {
                setLastEditedField("sourceAsset");
                setSourceAmountState(fill.amount);
              } else {
                setLastEditedField("targetAsset");
                setTargetAmountState(fill.amount);
              }
            }}
          />
        )}
      </SwapSettingsMenu>
      {/* Sell/Buy container with arrow */}
      <div className="relative">
        {/* Sell */}
        <div className="group/sell overflow-hidden rounded-2xl bg-muted p-4 pb-5 dark:border dark:border-white/[0.07] dark:bg-[#1C1F1D]/75 dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.06)] dark:backdrop-blur-xl dark:backdrop-saturate-[1.4]">
          <div className="mb-2 flex items-center justify-between">
            <div className="text-sm text-muted-foreground">Sell</div>
            {sourceBalance !== undefined && sourceAsset && (
              <div className="flex gap-1 opacity-0 transition-opacity group-hover/sell:opacity-100">
                {([25, 50, 75, 100] as const).map((pct) => (
                  <button
                    key={pct}
                    type="button"
                    onClick={() => {
                      setLastEditedField("sourceAsset");
                      const spendable = isNativeSource
                        ? sourceBalance > NATIVE_LOCK_GAS_RESERVE_WEI
                          ? sourceBalance - NATIVE_LOCK_GAS_RESERVE_WEI
                          : 0n
                        : sourceBalance;
                      const amt = (spendable * BigInt(pct)) / 100n;
                      setSourceAmountState(Number(amt));
                    }}
                    className="rounded-full bg-background px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground"
                  >
                    {pct === 100 ? "Max" : `${pct}%`}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="flex items-center justify-between gap-4">
            <AmountInput
              value={sourceAmount}
              onChange={(value) => {
                setLastEditedField("sourceAsset");
                setSourceAmountState(value);
              }}
              decimals={sourceAsset?.decimals}
              isLoading={isLoadingQuote && lastEditedField !== "sourceAsset"}
              symbol={sourceAsset?.symbol}
              error={insufficientBalance}
            />
            <div className="shrink-0">
              <AssetDropDown
                value={sourceAsset}
                availableAssets={allAvailableTokens.filter(
                  (t) =>
                    !isBridgeOnlyChain(t.chain) ||
                    isCctpUsdc(t) ||
                    isNativeLockSource(t),
                )}
                label="sell"
                onChange={(asset) => {
                  setSwapError("");
                  const src = formatTokenUrl(asset);
                  if (
                    targetAsset &&
                    isValidPair(asset, targetAsset, onchainLightningRoutes)
                  ) {
                    navigateToTokens(asset, targetAsset);
                  } else {
                    // Invalid pair or no target - pick a sensible default
                    const fallback = pickFallbackTarget(
                      allAvailableTokens,
                      onchainLightningRoutes,
                      asset,
                    );
                    const defaultTarget = fallback
                      ? formatTokenUrl(fallback)
                      : isBtc(asset)
                        ? DEFAULT_USDC_POLYGON
                        : DEFAULT_BTC_LIGHTNING;
                    navigate(`/${src}/${defaultTarget}`, { replace: true });
                  }
                }}
              />
            </div>
          </div>
          <div className="mt-1.5 flex justify-end">
            <span
              className={`text-xs ${insufficientBalance ? "text-destructive" : "text-muted-foreground"}`}
            >
              {sourceAsset && sourceBalance !== undefined
                ? `${formatBalance(sourceBalance, sourceAsset)} ${sourceAsset.symbol}`
                : "\u00A0"}
            </span>
          </div>
        </div>

        {/* Swap button - absolutely positioned (like Uniswap) */}
        <button
          type="button"
          data-no-press
          onClick={() => {
            if (!sourceAsset || !targetAsset) return;
            if (!isValidPair(targetAsset, sourceAsset, onchainLightningRoutes))
              return;

            // Swap source and target tokens + amounts
            setSourceAmountState(targetAmount);
            setTargetAmountState(sourceAmount);
            // Without a quote only the entered side has an amount: keep it
            // pinned on its new side.
            if (isSourcePinned ? targetAmount == null : sourceAmount == null) {
              setLastEditedField(
                isSourcePinned ? "targetAsset" : "sourceAsset",
              );
            }
            setTargetAddress("");
            navigateToTokens(
              targetAsset,
              sourceAsset,
              targetAmount,
              sourceAmount,
              "",
            );
          }}
          className={`group/swap absolute left-1/2 top-1/2 z-10 -translate-x-1/2 -translate-y-1/2 ${!sourceAsset || !targetAsset || !isValidPair(targetAsset, sourceAsset, onchainLightningRoutes) ? "cursor-not-allowed opacity-50" : ""}`}
        >
          <div className="rounded-xl bg-background p-1 transition-transform duration-200 ease-out group-hover/swap:scale-110 group-active/swap:scale-125">
            <div className="rounded-lg bg-muted p-1.5 transition-colors group-hover/swap:bg-muted/80">
              <ArrowDown className="h-5 w-5 text-muted-foreground" />
            </div>
          </div>
        </button>

        {/* Buy */}
        <div className="mt-1 overflow-hidden rounded-2xl bg-muted p-4 pt-5 dark:border dark:border-white/[0.07] dark:bg-[#1C1F1D]/75 dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.06)] dark:backdrop-blur-xl dark:backdrop-saturate-[1.4]">
          <div className="mb-2 text-sm text-muted-foreground">Buy</div>
          <div className="flex items-center justify-between gap-4">
            <AmountInput
              value={targetAmount}
              onChange={(value) => {
                setLastEditedField("targetAsset");
                setTargetAmountState(value);
              }}
              decimals={targetAsset?.decimals ?? 8}
              isLoading={isLoadingQuote && lastEditedField !== "targetAsset"}
              symbol={targetAsset?.symbol}
            />
            <div className="shrink-0">
              <AssetDropDown
                availableAssets={availableTargetTokens}
                value={targetAsset}
                onChange={(asset) => {
                  setSwapError("");
                  const tgt = formatTokenUrl(asset);
                  if (
                    sourceAsset &&
                    isValidPair(sourceAsset, asset, onchainLightningRoutes)
                  ) {
                    navigateToTokens(sourceAsset, asset);
                  } else {
                    // Invalid pair or no source - pick a sensible default
                    const fallback = pickFallbackSource(
                      allAvailableTokens,
                      onchainLightningRoutes,
                      asset,
                    );
                    const defaultSource = fallback
                      ? formatTokenUrl(fallback)
                      : isBtc(asset)
                        ? DEFAULT_USDC_POLYGON
                        : DEFAULT_BTC_LIGHTNING;
                    navigate(`/${defaultSource}/${tgt}`, { replace: true });
                  }
                }}
                label="buy"
              />
            </div>
          </div>
          <div className="mt-1.5 flex justify-end">
            <span className="text-xs text-muted-foreground">
              {targetAsset && targetBalance !== undefined
                ? `${formatBalance(targetBalance, targetAsset)} ${targetAsset.symbol}`
                : "\u00A0"}
            </span>
          </div>
        </div>
      </div>

      {/* Address Input */}

      <div className="pt-3">
        <AddressInput
          value={targetAddress}
          onChange={setTargetAddress}
          targetToken={targetAsset}
          setBitcoinAmount={(amount) => {
            setLastEditedField("targetAsset");
            setTargetAmountState(amount);
          }}
          setAddressIsValid={setIsAddressValid}
          disabled={false}
          targetAmountSats={
            targetAsset && isBtc(targetAsset) ? targetAmount : undefined
          }
        />
        {rifTarget && (
          <div
            className={`pt-1 text-xs ${rifPayoutMismatch && connectedAddress ? "text-destructive" : "text-muted-foreground"}`}
          >
            You claim the RBTC by signing with your connected wallet, which
            receives it. No gas needed: the relayer's fee is paid out of the
            RBTC.
            {rifPayoutMismatch &&
              connectedAddress &&
              " The payout address must be the connected wallet."}
          </div>
        )}
        {/*Fees - below inputs, above Continue button*/}
        {(isLoadingQuote || quote) && (
          <div className="space-y-1 pt-2 text-xs text-muted-foreground/70">
            {!isLoadingQuote && isBelowMin && (
              <div className="text-destructive">
                Amount too low - minimum is{" "}
                {formatSatsForUnit(quote.min_amount, btcUnit)} {btcUnitLabel}
              </div>
            )}
            {!isLoadingQuote && isAboveMax && btcAmountSats != null && (
              <div className="text-destructive">
                Amount too high - maximum is{" "}
                {formatSatsForUnit(quote.max_amount, btcUnit)} {btcUnitLabel}.
                <div className="mt-2">
                  <HigherLimitsDialog
                    requestedSats={btcAmountSats}
                    maximumSats={quote.max_amount}
                    route={`${sourceAsset?.symbol ?? "Source"} on ${sourceAsset ? toChainName(sourceAsset.chain) : "unknown network"} → ${targetAsset?.symbol ?? "Target"} on ${targetAsset ? toChainName(targetAsset.chain) : "unknown network"}`}
                  />
                </div>
              </div>
            )}
            <div
              className={
                quoteStatus === "failed"
                  ? "hidden"
                  : "flex flex-col items-end space-y-1"
              }
            >
              <button
                type="button"
                className="flex items-center gap-0.5 transition-colors hover:text-muted-foreground"
                onClick={() => setFeeExpanded((v) => !v)}
              >
                Total Fee:{" "}
                {isLoadingQuote ? (
                  <Skeleton className="inline-block h-3 w-20" />
                ) : (
                  <>{totalFee} BTC</>
                )}
                <ChevronDown
                  className={`h-3 w-3 text-muted-foreground opacity-70 transition-transform ${feeExpanded ? "rotate-180" : ""}`}
                />
              </button>
              {feeExpanded && (
                <div className="space-y-0.5 text-right text-muted-foreground/50">
                  {isLoadingQuote ? (
                    <>
                      <Skeleton className="ml-auto h-3 w-32" />
                      <Skeleton className="ml-auto h-3 w-28" />
                    </>
                  ) : (
                    <>
                      <div>Network Fee: {networkFee} BTC</div>
                      {gaslessOffered && gaslessFeeEstimate && (
                        <div className="flex items-center justify-end gap-1.5">
                          <span>
                            Gasless Fee:{" "}
                            {gaslessEnabled ? gaslessFeeEstimate : "0.00000000"}{" "}
                            BTC
                          </span>
                          <Switch
                            checked={gaslessEnabled}
                            onCheckedChange={setGaslessEnabled}
                            className="scale-75"
                          />
                        </div>
                      )}
                      {quote && (
                        <div>
                          Protocol Fee (
                          {(quote.protocol_fee_rate * 100).toFixed(2)}
                          %): {protocolFee} BTC
                        </div>
                      )}
                      {promo && (
                        <div className="text-green-600 dark:text-green-400">
                          Promo {promo.code}:{" "}
                          {(promo.fee_rate * 100).toFixed(2)}% fee on swaps up
                          to {formatSatsForUnit(promo.max_amount_sats, btcUnit)}{" "}
                          {btcUnitLabel}
                        </div>
                      )}
                      {quote?.bridge_fee != null &&
                        (needsCctpQuoteRewrite ? (
                          <div>
                            Bridge Fee: ~{(quote.bridge_fee / 1e6).toFixed(4)}{" "}
                            USDC (deducted from source amount)
                          </div>
                        ) : (
                          <div>
                            Max Bridge Fee: ~
                            {(quote.bridge_fee / 1e6).toFixed(4)}{" "}
                            {targetAsset?.symbol ?? "tokens"} (deducted from
                            received amount)
                          </div>
                        ))}
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
        <div className="pt-2">
          {isConnectionStillNeeded ? (
            <Button
              onClick={() => openConnectModal().catch(console.error)}
              className="h-12 w-full"
            >
              Connect Wallet
            </Button>
          ) : isWrongChain && chainSwitchFailed ? (
            <Button onClick={requestChainSwitch} className="h-12 w-full">
              Switch to {requiredChainName}
            </Button>
          ) : isWrongChain ? (
            <Button disabled className="h-12 w-full">
              <Loader className="h-4 w-4 animate-spin" />
              Switching Network...
            </Button>
          ) : (
            <Button
              onClick={createSwap}
              disabled={buttonDisabled}
              className="h-12 w-full"
            >
              {isCreatingSwap ? (
                <>
                  <Loader className="h-4 w-4 animate-spin" />
                  Please Wait
                </>
              ) : swapsPaused ? (
                <>Swapping is paused at the moment</>
              ) : insufficientBalance && sourceAsset ? (
                <>Insufficient {sourceAsset.symbol}</>
              ) : (
                <>Continue</>
              )}
            </Button>
          )}
        </div>
        {/*Swap Error Display*/}
        {swapError && (
          <div className="pt-2">
            <SupportErrorBanner
              message="Failed to create swap"
              error={swapError}
            />
          </div>
        )}
      </div>
    </div>
  );
}
