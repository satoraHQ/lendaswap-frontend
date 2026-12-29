// Re-export types from SDK - single source of truth
import type {
  Asset,
  BitcoinPaymentRequest,
  BtcToArkadeSwapResponse,
  Chain,
  ClaimResult,
  ContinueRefundedEvmSwapInfo,
  ContinueRefundedEvmSwapResult,
  EvmSigner,
  GetSwapResponse,
  LightningSendQuote,
  LightningSendSourceChain,
  TokenInfo as PureTokenInfo,
  QuoteResponse,
  RecoverAllSwapsResult,
  RefundResult,
  RifRelayConfig,
  Client as SdkClient,
  StatusResponse,
  StoredSwap,
  SwapAction,
  SwapActions,
  SwapStatus,
  SwapStatusHandler,
  TokenId,
  TokenInfo,
  TokenInfos,
  UnsignedPermit2FundingData,
  VhtlcAmounts,
} from "@satora/swap";
import { CLIENT_AGENT, PROTOCOL_HEADERS } from "@satora/swap/light";
import Dexie from "dexie";
import { readStoredConfirmations } from "./utils/bitcoinConfirmations";
import { findRecoveryKey } from "./utils/cctpRecoveryKey";
import { PUBLIC_ARBITRUM_RPC, RPC_OVERRIDES } from "./utils/evmTransport";
import { loadChunk } from "./utils/loadChunk";
import type { PayBackup } from "./utils/payBackup";
import {
  clearPromoCode,
  getPromoCode,
  isPromoCapError,
  isPromoCodeError,
} from "./utils/promoCode";
import { getReferralCode } from "./utils/referralCode";

// Re-export SDK types for use throughout the frontend
export type {
  BtcToArkadeSwapResponse,
  ContinueRefundedEvmSwapInfo,
  ContinueRefundedEvmSwapResult,
  GetSwapResponse,
  LightningSendQuote,
  PureTokenInfo,
  QuoteResponse,
  RecoverAllSwapsResult,
  RefundResult,
  StoredSwap,
  SwapAction,
  SwapActions,
  SwapStatus,
  TokenId,
  TokenInfo,
  TokenInfos,
  VhtlcAmounts,
};
export type Version = { tag: string; commit_hash: string };

export interface EvmTokenInfo {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  logo_uri?: string;
}

export interface EvmTokensResponse {
  chains: Record<string, EvmTokenInfo[]>;
}

export interface SwapRequest {
  // Source amount in sats
  source_amount?: bigint;
  target_address: string;
  // Target amount in the asset of choice, e.g. $1 = 1
  target_amount?: number;
  target_token: TokenId;
  referral_code?: string;
}

// Quote request type
export interface QuoteRequest {
  from: TokenId;
  to: TokenId;
  base_amount: number;
}

/**
 * Request to create an EVM to Arkade swap (Token → BTC).
 */
export interface EvmToArkadeSwapRequest {
  target_address: string;
  source_amount: number;
  source_token: TokenId;
  user_address: string;
  referral_code?: string;
}

/**
 * Request to create an EVM to Lightning swap.
 */
export interface EvmToLightningSwapRequest {
  bolt11_invoice: string;
  source_token: TokenId;
  user_address: string;
  referral_code?: string;
}

/**
 * Request to create an on-chain Bitcoin to Arkade swap.
 */
export interface BtcToArkadeSwapRequest {
  /** User's target Arkade address to receive VTXOs */
  target_arkade_address: string;
  /** Amount user wants to receive on Arkade in satoshis */
  sats_receive: number;
  /** Optional referral code */
  referral_code?: string;
}

/**
 * Request to create an on-chain Bitcoin to EVM swap.
 */
export interface OnchainToEvmSwapRequest {
  /** User's EVM address to receive tokens */
  target_address: string;
  /** Amount of BTC to send in satoshis */
  source_amount: bigint;
  /** Target token (e.g., "usdc_pol", "usdt_pol") */
  target_token: TokenId;
  /** Optional referral code */
  referral_code?: string;
}

// Token utility functions
export { getTokenDisplayName, getTokenIcon } from "./utils/tokenUtils";

// API client for Satora backend
const API_BASE_URL =
  import.meta.env.VITE_LENDASWAP_API_URL || "http://localhost:3333";

export const ARK_SERVER_URL =
  import.meta.env.VITE_ARKADE_URL || "https://arkade.computer";

const ESPLORA_URL =
  import.meta.env.VITE_ESPLORA_URL || "https://mempool.space/api";

// Chain-verified tracking builds the SDK's Bitcoin manager, whose Electrum and
// address defaults are mainnet. On any other network those reads fail (and can
// stop tracking from starting at all), so the network has to be explicit.
const BITCOIN_NETWORK = import.meta.env.VITE_BITCOIN_NETWORK?.trim() || "";

// Electrum-over-WebSocket endpoint (our Fulcrum). When set, the SDK prefers
// it for Bitcoin lookups/broadcasts and gets push-driven funding detection;
// Esplora stays as fallback. Unset = pure Esplora behavior.
const ELECTRUM_WS_URL = import.meta.env.VITE_ELECTRUM_WS_URL?.trim() || "";

const REF_CODE = import.meta.env.VITE_REF_CODE || "";

const REQUEST_SOURCE = import.meta.env.VITE_REQUEST_SOURCE?.trim() || "";

function apiHeaders(extra?: HeadersInit): HeadersInit {
  const headers = new Headers(extra);
  headers.set("X-Lendaswap-Client", CLIENT_AGENT);
  for (const [name, value] of Object.entries(PROTOCOL_HEADERS)) {
    headers.set(name, value);
  }
  if (REQUEST_SOURCE) headers.set("X-Request-Source", REQUEST_SOURCE);
  return headers;
}

// Account-abstraction config. Plain chain reads never go to the bundler URL:
// it may carry a provider key, and a rotated key fails every read (the
// provider's 401 has no CORS headers, so the browser reports a CORS error).
// Local E2E splits Anvil RPC from alto bundler via VITE_AA_RPC_URL.
const AA_BUNDLER_URL = import.meta.env.VITE_AA_BUNDLER_URL?.trim() || "";
const AA_RPC_URL =
  import.meta.env.VITE_AA_RPC_URL?.trim() ||
  RPC_OVERRIDES[42161] ||
  PUBLIC_ARBITRUM_RPC;
const AA_POLICY_ID = import.meta.env.VITE_AA_POLICY_ID?.trim() || "";
// Local stacks only: alto has no paymaster, so the UserOp sender pays its own
// prefund. Hosted builds leave this unset and rely on the paymaster policy.
const AA_ALLOW_SELF_PAID = import.meta.env.VITE_AA_ALLOW_SELF_PAID === "true";

// Chain-verified tracking reads EVM legs through the SDK's own readers, which
// default to public RPCs. Point them at the same override wagmi uses so a
// local fork's HTLCs are visible to the tracker too.
const EVM_RPC_OVERRIDE: Record<number, string> | null =
  Object.keys(RPC_OVERRIDES).length > 0 ? RPC_OVERRIDES : null;

/**
 * The SDK, loaded after first paint. It runs the auto-claim worker, so keep
 * trying for as long as the tab is open. Until it is here no swap action can
 * be in progress, so replacing a stale tab loses nothing.
 */
let sdkPromise: Promise<typeof import("./sdk")> | undefined;
export function loadSdk() {
  sdkPromise ??= loadChunk(() => import("./sdk"), {
    attempts: Number.POSITIVE_INFINITY,
    mayReload: true,
  });
  return sdkPromise;
}

/**
 * A read the swap form needs before the SDK has loaded: the request the SDK's
 * own client sends, retried like a chunk when the connection drops.
 */
function bootFetch(path: string): Promise<Response> {
  return loadChunk(() =>
    fetch(`${API_BASE_URL}${path}`, { headers: apiHeaders() }),
  );
}

async function bootRead<T>(path: string): Promise<T> {
  const response = await bootFetch(path);
  if (!response.ok)
    throw new Error(`Failed to load ${path}: ${response.status}`);
  return response.json();
}

// Lazy-initialized SDK client. Cache the in-flight PROMISE, not the built
// instance: concurrent first callers (app boot fires several api calls at
// once) must all get the same client, or state bound to one instance — like
// started tracking — is invisible through another.
let sdkClientPromise: Promise<SdkClient> | null = null;

function getClients(): Promise<SdkClient> {
  sdkClientPromise ??= buildClient().catch((err) => {
    sdkClientPromise = null; // let a later call retry
    throw err;
  });
  return sdkClientPromise;
}

/**
 * Quote with `promoCode`. If the server rejects the code (expired, used up,
 * ...), forget it and quote at the normal fee instead of failing; clearing it
 * also re-renders the promo badge away. If only the amount is above the
 * code's cap, quote at the normal fee but keep the code for a smaller swap.
 */
async function withPromoFallback<T>(
  promoCode: string | null | undefined,
  quote: (promoCode: string | undefined) => Promise<T>,
): Promise<T> {
  if (!promoCode) return quote(undefined);
  try {
    return await quote(promoCode);
  } catch (error) {
    if (!isPromoCodeError(error)) throw error;
    if (!isPromoCapError(error)) clearPromoCode();
    return quote(undefined);
  }
}

async function buildClient(): Promise<SdkClient> {
  const { Client, IdbSwapStorage, IdbWalletStorage } = await loadSdk();
  const walletStorage = new IdbWalletStorage();

  let builder = Client.builder()
    .withBaseUrl(API_BASE_URL)
    .withEsploraUrl(ESPLORA_URL)
    .withSignerStorage(walletStorage)
    .withArkadeServerUrl(ARK_SERVER_URL)
    .withSwapStorage(new IdbSwapStorage())
    .withReferralCode(REF_CODE)
    // Hints alone carry no depth, so the payout-security setting needs the
    // chain monitors. This is the SDK's "rely on the hint, verify against the
    // chain" mode, not the old chain-only polling: hints still drive the
    // timing, and only swaps holding funds on-chain are re-read on a timer.
    // It applies to every direction, not just Bitcoin payouts, and costs one
    // chain read per at-risk leg per interval where hint tracking cost none.
    .withChainVerifiedTracking()
    // Seeded here, not only pushed from the settings hook: tracking starts as
    // soon as the client exists, and a page reload on the wizard would
    // otherwise auto-claim at 0-conf before the hook's value lands.
    .withBitcoinMinConfirmations(readStoredConfirmations())
    // Background auto-claim: the SDK worker claims a swap the moment the chain
    // confirms it's claimable — even when the user isn't on the processing
    // page. The page's own claim effect stays for one swap class: BTC→USDC on
    // Solana via CCTP, where the (Arbitrum) claim must carry the user's Solana
    // USDC ATA as `bridgeRecipient` — resolved by the page from state pinned
    // at create time. The worker's bare claim can't supply it, and the SDK
    // throws on such a claim without a recipient, so the worker fails loudly
    // there instead of burning toward an unknown destination.
    .withAutoClaim();

  if (BITCOIN_NETWORK) {
    builder = builder.withBitcoinNetwork(
      BITCOIN_NETWORK as Parameters<typeof builder.withBitcoinNetwork>[0],
    );
  }

  if (ELECTRUM_WS_URL) {
    builder = builder.withElectrumWsUrl(ELECTRUM_WS_URL);
  }

  if (EVM_RPC_OVERRIDE) {
    builder = builder.withEvmRpcUrls(EVM_RPC_OVERRIDE);
  }

  if (REQUEST_SOURCE) {
    builder = builder.withDefaultHeaders({
      "X-Request-Source": REQUEST_SOURCE,
    });
  }

  if (AA_BUNDLER_URL) {
    builder = builder.withAa({
      bundlerUrl: AA_BUNDLER_URL,
      rpcUrl: AA_RPC_URL,
      ...(AA_POLICY_ID ? { paymasterPolicyId: AA_POLICY_ID } : {}),
      ...(!AA_POLICY_ID && AA_ALLOW_SELF_PAID
        ? { allowSelfPaidFunding: true }
        : {}),
    });
  }

  const client = await builder.build();

  // If wallet was migrated from v2 (legacy WASM SDK), recover swaps from server.
  if (walletStorage.migratedFromLegacy) {
    console.log("Migrated wallet from v2 - recovering swaps from server");
    const recovery = await client.recoverAllSwaps();
    if (!recovery.complete) {
      console.warn(
        "Migrated wallet recovery stopped before completion:",
        recovery.errorMessage,
      );
    }
  }

  return client;
}

// Chain tracking (the SDK's derived next-action model). Started once, lazily,
// by the first action subscriber; a start failure resets so the next
// subscriber retries — the rest of the app works from server status without it.
let trackingReady: Promise<void> | null = null;

function ensureTracking(client: SdkClient): Promise<void> {
  trackingReady ??= client.startTracking().catch((err) => {
    trackingReady = null;
    throw err;
  });
  return trackingReady;
}

export const api = {
  /**
   * Save Pay display metadata on the stored payment. Re-reads the record just
   * before writing and sets only these fields, so an SDK write in between
   * (such as a submitted claim) is kept.
   */
  async savePayMetadata(
    id: string,
    metadata: {
      recipientNames?: string[];
      usdRate?: number;
      requestedAmounts?: string[];
    },
  ): Promise<void> {
    const { IdbSwapStorage } = await loadSdk();
    const storage = new IdbSwapStorage();
    const latest = await storage.get(id);
    if (!latest?.bitcoinPayout) return;
    await storage.store({
      ...latest,
      ...(metadata.recipientNames && {
        payRecipientNames: metadata.recipientNames,
      }),
      ...(metadata.requestedAmounts && {
        payRequestedAmounts: metadata.requestedAmounts,
      }),
      ...(metadata.usdRate !== undefined &&
        Number.isFinite(metadata.usdRate) &&
        metadata.usdRate > 0 && { payUsdRate: metadata.usdRate }),
    });
  },

  async exportPayBackup(
    id: string,
    recipientNames?: string[],
    usdRate?: number,
    requestedAmounts?: string[],
  ): Promise<PayBackup> {
    const client = await getClients();
    const { IdbWalletStorage, validatePayBackup, withPayRecoveryAddress } =
      await loadSdk();
    const stored = await client.getStoredSwap(id);
    const swap = stored ? withPayRecoveryAddress(stored) : null;
    if (!swap?.bitcoinPayout)
      throw new Error("Payment not found in this browser.");
    if (recipientNames) swap.payRecipientNames = recipientNames;
    if (requestedAmounts) swap.payRequestedAmounts = requestedAmounts;
    if (usdRate !== undefined && Number.isFinite(usdRate) && usdRate > 0)
      swap.payUsdRate = usdRate;
    const wallet = new IdbWalletStorage();
    const backup: PayBackup = {
      format: "satora-pay-recovery",
      version: 1,
      exportedAt: new Date().toISOString(),
      network: await api.getBitcoinNetwork(),
      apiUrl: API_BASE_URL,
      wallet: {
        mnemonic: client.getMnemonic(),
        keyIndex: await wallet.getKeyIndex(),
      },
      swap,
      recipientNames:
        recipientNames ??
        (swap as StoredSwap & { payRecipientNames?: string[] })
          .payRecipientNames ??
        swap.bitcoinPayout.recipients.map(() => ""),
    };
    const validated = validatePayBackup(backup);
    await api.savePayMetadata(id, {
      recipientNames,
      usdRate,
      requestedAmounts,
    });
    return validated;
  },

  async importPayBackup(input: unknown): Promise<string> {
    const { mergePayBackup, validatePayBackup, verifyBackupSwap } =
      await loadSdk();
    const backup = validatePayBackup(input);
    if (backup.network !== (await api.getBitcoinNetwork()))
      throw new Error("This backup belongs to a different Bitcoin network.");
    // Fetch only by ID; recovery secrets never leave this browser.
    const response = await fetch(`${API_BASE_URL}/swap/${backup.swap.swapId}`, {
      headers: apiHeaders(),
    });
    if (!response.ok)
      throw new Error(
        "Could not verify this swap with the configured server. Check the server and try again.",
      );
    const live: GetSwapResponse = await response.json();
    verifyBackupSwap(backup, live);
    const client = await getClients();
    client.stopTracking();
    // Commit the seed, derivation counter and payment together. Never replace
    // another wallet with saved swaps, or regress a newer local swap snapshot.
    const db = new Dexie("lendaswap-v3");
    db.version(1).stores({ wallet: "key", swaps: "swapId" });
    try {
      await db.transaction(
        "rw",
        db.table("wallet"),
        db.table("swaps"),
        async () => {
          const wallet = db.table("wallet");
          const swaps = db.table("swaps");
          const seed = (await wallet.get("mnemonic"))?.value;
          const index = (await wallet.get("keyIndex"))?.value ?? 0;
          if (
            seed &&
            seed !== backup.wallet.mnemonic &&
            (index > 0 || (await swaps.count()) > 0)
          )
            throw new Error(
              "This browser has a different wallet. Import in a separate browser profile to keep its existing payments safe.",
            );
          const existing: StoredSwap | undefined = await swaps.get(
            backup.swap.swapId,
          );
          const merged = mergePayBackup(existing, backup);
          await wallet.put({ key: "mnemonic", value: backup.wallet.mnemonic });
          await wallet.put({
            key: "keyIndex",
            value: Math.max(
              seed === backup.wallet.mnemonic ? index : 0,
              backup.wallet.keyIndex,
              backup.swap.keyIndex + 1,
            ),
          });
          await swaps.put({
            ...merged,
            response: live,
            updatedAt: Date.now(),
          });
        },
      );
    } catch (error) {
      await client.startTracking();
      throw error;
    } finally {
      db.close();
    }
    return backup.swap.swapId;
  },

  async setBitcoinMinConfirmations(minConfirmations: number): Promise<void> {
    const client = await getClients();
    client.setBitcoinMinConfirmations(minConfirmations);
  },

  async loadMnemonic(mnemonic: string): Promise<void> {
    const client = await getClients();
    await client.loadMnemonic(mnemonic);
  },

  async getBitcoinNetwork(): Promise<string> {
    const response = await fetch(`${API_BASE_URL}/tokens`, {
      headers: apiHeaders(),
    });
    if (!response.ok) throw new Error("Could not load Bitcoin network");
    const data = await response.json();
    if (typeof data.bitcoin_network !== "string") {
      // Older hosted backends omit this field; only use an explicit network setting.
      if (["mainnet", "testnet", "signet", "regtest"].includes(BITCOIN_NETWORK))
        return BITCOIN_NETWORK;
      throw new Error(
        "Backend does not report its Bitcoin network. Configure the Bitcoin network before creating a payment.",
      );
    }
    return data.bitcoin_network;
  },

  async getTokens(): Promise<TokenInfos> {
    return bootRead("/tokens");
  },

  async getSwapPairs(): ReturnType<SdkClient["getSwapPairs"]> {
    return bootRead("/swap-pairs");
  },

  async getStatus(): Promise<StatusResponse> {
    const response = await bootFetch("/status");
    // 503 carries the same body: the kill switch must be read from it too.
    if (!response.ok && response.status !== 503)
      throw new Error(`Failed to get status: ${response.status}`);
    return response.json();
  },

  async getEvmTokens(): Promise<EvmTokensResponse> {
    const response = await fetch(`${API_BASE_URL}/evm-tokens`, {
      headers: apiHeaders(),
    });
    if (!response.ok)
      throw new Error(`Failed to fetch EVM tokens: ${response.status}`);
    return response.json();
  },

  async getQuote(request: {
    sourceChain: Chain;
    sourceToken: string;
    targetChain: Chain;
    targetToken: string;
    sourceAmount?: number;
    targetAmount?: number;
    bridgeRecipientSetup?: boolean;
    /**
     * Lightning destination (invoice / address / LNURL) for
     * Arkade → Lightning pairs — switches the quote to the exact
     * provider send fee instead of the estimate.
     */
    lightningDestination?: string;
    /** Promo code to price with; pass the same one to `createSwap`. */
    promoCode?: string | null;
  }): Promise<QuoteResponse> {
    const { promoCode: requestedPromo, ...quoteRequest } = request;
    const referralCode = getReferralCode();
    const client = await getClients();
    const quote = (promoCode: string | undefined) =>
      client.getQuote({
        ...quoteRequest,
        referralCode: referralCode || undefined,
        promoCode,
      });
    return await withPromoFallback(requestedPromo, quote);
  },

  /**
   * Exact Arkade/EVM → Lightning quote from a concrete destination — prices
   * the swap with the provider's real Lightning send fee, unlike
   * `getQuote`, whose network fee for these routes is an estimate.
   */
  async getLightningSendQuote(request: {
    sourceChain?: LightningSendSourceChain;
    sourceToken?: string;
    lightningInvoice?: string;
    lightningAddress?: string;
    lnurl?: string;
    /** Source token's smallest unit: sats for Arkade, token units for EVM. */
    sourceAmount?: bigint | number | string;
    targetAmountSats?: number;
  }): Promise<LightningSendQuote> {
    const referralCode = getReferralCode();
    const client = await getClients();
    const quote = (promoCode: string | undefined) =>
      client.getLightningSendQuote({
        ...request,
        referralCode: referralCode || undefined,
        promoCode,
      });
    return await withPromoFallback(getPromoCode(), quote);
  },

  async createSwap(request: {
    bitcoinPayout?: BitcoinPaymentRequest;
    source?: Asset;
    target?: Asset;
    sourceAsset?: TokenInfo;
    targetAsset?: TokenInfo;
    sourceAmount?: number;
    targetAmount?: number;
    targetAddress: string;
    userAddress?: string;
    gasless?: boolean;
    /** Fund from an expired payment's deposit account (Pay retries). */
    fundFromSwapId?: string;
    bridgeRecipientSetup?: boolean;
    bridgeRecipient?: string;
    bridgeRecipientWallet?: string;
    /** The promo code the displayed quote was priced with. */
    promoCode?: string | null;
  }): Promise<GetSwapResponse> {
    const referralCode = getReferralCode();
    const client = await getClients();
    const createSwap = () =>
      client.createSwap({
        bitcoinPayout: request.bitcoinPayout,
        source: request.source,
        target: request.target,
        sourceAsset: request.sourceAsset,
        targetAsset: request.targetAsset,
        sourceAmount: request.sourceAmount,
        targetAmount: request.targetAmount,
        targetAddress: request.targetAddress,
        userAddress: request.userAddress,
        referralCode: referralCode || undefined,
        promoCode: request.promoCode || undefined,
        gasless: request.gasless,
        fundFromSwapId: request.fundFromSwapId,
        bridgeRecipientSetup: request.bridgeRecipientSetup,
        bridgeRecipient: request.bridgeRecipient,
        bridgeRecipientWallet: request.bridgeRecipientWallet,
      });
    let result: Awaited<ReturnType<typeof createSwap>>;
    try {
      result = await createSwap();
    } catch (error) {
      // The server refused the promo (used up meanwhile, swap too large,
      // ...): drop it so the next quote is at the normal fee, and surface
      // the reason. Never retry silently at a different fee than shown.
      if (
        request.promoCode &&
        isPromoCodeError(error) &&
        !isPromoCapError(error)
      )
        clearPromoCode();
      throw error;
    }
    // A promo link is good for one swap.
    if (request.promoCode) clearPromoCode();
    return result.response as GetSwapResponse;
  },

  /**
   * Load a swap owned by this wallet.
   *
   * Refreshes the server copy into local IndexedDB (best effort — server
   * errors are logged and swallowed so the stale local copy is still
   * returned), then reads back the `StoredSwap`, which includes
   * wallet-only fields (preimage, derived keys, direction) not present in
   * the raw server response.
   *
   * Throws if the swap is not in local storage. Use this for swaps the
   * current wallet created or recovered — it is NOT suitable for looking
   * up arbitrary swap IDs, since those won't have local keys.
   */
  async getSwap(id: string): Promise<StoredSwap> {
    const client = await getClients();

    try {
      await client.getSwap(id, { updateStorage: true });
    } catch (error) {
      console.error(`Failed refreshing swap from server ${error}`);
    }
    const stored = await client.getStoredSwap(id);
    if (!stored) {
      throw new Error("Swap not found");
    }
    return stored;
  },

  /**
   * Local-only read of a stored swap — no server round-trip. Used where a
   * label/lookup must not block on (or fail with) the network, e.g. the
   * action-center toasts. `undefined` if this wallet doesn't know the swap.
   */
  async getStoredSwapLocal(id: string): Promise<StoredSwap | undefined> {
    const client = await getClients();
    return (await client.getStoredSwap(id)) ?? undefined;
  },

  /**
   * Fetch the server's view of any swap by ID.
   *
   * Hits `GET /swap/{id}` directly and returns the raw `GetSwapResponse`
   * without touching local storage. No preimage/keys are included, so
   * you cannot claim or refund with this result — it is read-only.
   *
   * Use this for public lookups (e.g. the /track page) where the swap
   * may belong to another wallet. Throws on network or 404 errors.
   */
  async fetchSwap(id: string): Promise<GetSwapResponse> {
    const client = await getClients();
    return await client.getSwap(id);
  },

  subscribeToSwaps(
    ids: string[],
    onUpdate: SwapStatusHandler,
  ): Promise<() => void> {
    return getClients().then((client) =>
      client.subscribeToSwaps(ids, onUpdate),
    );
  },

  async listAllSwaps(): Promise<StoredSwap[]> {
    const client = await getClients();
    return await client.listAllSwaps();
  },

  /**
   * Subscribe to the SDK's chain-derived next actions. Starts tracking on
   * first use, replays the current action per tracked swap, then fires on
   * every change. Resolves to an unsubscribe fn; rejects if tracking couldn't
   * start.
   */
  async subscribeToActions(
    onActions: (swapId: string, actions: SwapActions) => void,
  ): Promise<() => void> {
    const client = await getClients();
    await ensureTracking(client);
    return client.subscribeToActions(onActions);
  },

  async claim(
    id: string,
    options?: {
      bridgeRecipient?: string;
      bridgeRecipientWallet?: string;
      signer?: EvmSigner;
      feeRateSatPerVb?: number;
    },
  ): Promise<ClaimResult> {
    const client = await getClients();
    return await client.claim(id, options);
  },

  /**
   * The RIF Relay native locks on EVM chain `chainId` are claimed through,
   * or `undefined` where the server relays the claim.
   */
  async getRifRelay(chainId: number): Promise<RifRelayConfig | undefined> {
    const client = await getClients();
    return await client.getRifRelay(chainId);
  },

  /**
   * Claim an EVM-targeted swap with the connected wallet. On a RIF Relay
   * chain the wallet signs the relay request and receives the coin, less
   * the relayer's fee; it needs no gas of its own.
   */
  async claimEvmWithSigner(
    id: string,
    signer: EvmSigner,
  ): Promise<{ txHash?: string; message: string }> {
    const client = await getClients();
    return await client.claimEvmWithSigner(id, signer);
  },

  async amountsForSwap(id: string): Promise<VhtlcAmounts> {
    const client = await getClients();
    return await client.amountsForSwap(id);
  },

  /**
   * Current Bitcoin MTP (median time past) in ms — the clock BTC/Arkade HTLC
   * refund locktimes are enforced against. Lags wall clock by ~30–90 min, so
   * unlock countdowns must use this, not `Date.now()`.
   */
  async getMtpMs(): Promise<number> {
    const client = await getClients();
    return (await client.getMtp()).mtp * 1000;
  },

  async refundVhtlc(id: string, refundAddress: string): Promise<string> {
    const client = await getClients();
    const result = await client.refundSwap(id, {
      destinationAddress: refundAddress,
    });
    if (result.success && result.txId) {
      return result.txId;
    }
    throw Error(`Unable to refund: ${id}. Due to ${result.message}`);
  },

  async refundOnchainHtlc(
    swapId: string,
    refundAddress: string,
  ): Promise<string> {
    const client = await getClients();
    const result = await client.refundSwap(swapId, {
      destinationAddress: refundAddress,
    });
    if (result.success && result.txId && result.broadcast) {
      return result.txId;
    }
    throw new Error(
      `Unable to refund: ${swapId}. ${result.message}. Raw TX '${result.txHex}'`,
    );
  },

  async getPermit2FundingParamsUnsigned(
    swapId: string,
    chainId: number,
  ): Promise<UnsignedPermit2FundingData> {
    const client = await getClients();
    return await client.getPermit2FundingParamsUnsigned(swapId, chainId);
  },

  async fundSwap(
    swapId: string,
    signer: EvmSigner,
    options?: {
      /** The source amount the server quoted for this attempt. */
      onQuote?: (quote: { sourceAmount: bigint }) => void;
    },
  ): Promise<{ txHash: string }> {
    const client = await getClients();
    return await client.fundSwap(swapId, signer, options);
  },

  async refundEvmSwap(
    swapId: string,
  ): Promise<NonNullable<RefundResult["evmRefundData"]>> {
    const client = await getClients();
    const result = await client.refundSwap(swapId, {});
    if (result.evmRefundData) {
      return result.evmRefundData;
    }
    throw new Error(
      `Unable to get EVM refund data for: ${swapId}. ${result.message}`,
    );
  },

  async refundEvmWithSigner(
    swapId: string,
    signer: EvmSigner,
  ): Promise<{ txHash: string }> {
    const client = await getClients();
    return await client.refundEvmWithSigner(swapId, signer);
  },

  async refundEvmGasless(
    swapId: string,
  ): Promise<{ txHash: string; confirmed: boolean }> {
    const response = await fetch(
      `${API_BASE_URL}/api/swap/${encodeURIComponent(swapId)}/refund-evm-gasless`,
      { method: "POST", headers: apiHeaders() },
    );
    if (!response.ok) {
      throw new Error(
        `Gasless refund failed: ${response.status} ${await response.text()}`,
      );
    }
    const result = (await response.json()) as {
      tx_hash: string;
      confirmed?: boolean;
    };
    return { txHash: result.tx_hash, confirmed: result.confirmed === true };
  },

  async refundEvmSponsored(
    swapId: string,
  ): Promise<{ txHash: string; userOpHash: string }> {
    const client = await getClients();
    return await client.refundEvmSponsored(swapId);
  },

  async collabRefundEvmSwap(
    swapId: string,
  ): Promise<{ id: string; txHash: string; message: string }> {
    const client = await getClients();
    return await client.collabRefundEvmSwap(swapId);
  },

  async collabRefundEvmWithSigner(
    swapId: string,
    signer: EvmSigner,
  ): Promise<{ txHash: string }> {
    const client = await getClients();
    return await client.collabRefundEvmWithSigner(swapId, signer);
  },

  /** Gasless EVM → Lightning swap the server could not pay: move the lock to a new invoice (SDK key, sponsored). */
  async retrySwapWithInvoice(
    swapId: string,
    invoice: string,
  ): Promise<{ txHash: string; newPreimageHash: string; newTimelock: number }> {
    const client = await getClients();
    return await client.retrySwapWithInvoice(swapId, invoice);
  },

  /** Wallet-funded EVM → Lightning swap the server could not pay: the wallet authorizes and sends the move. */
  async retrySwapWithInvoiceWithSigner(
    swapId: string,
    invoice: string,
    signer: EvmSigner,
  ): Promise<{ txHash: string; newPreimageHash: string; newTimelock: number }> {
    const client = await getClients();
    return await client.retrySwapWithInvoiceWithSigner(swapId, invoice, signer);
  },

  // Return type derived through the SDK client so it names types via
  // `@satora/swap` (portable) rather than the old SDK's nested, non-portable
  // declaration paths — otherwise TS2742 on the inferred type.
  buildCollabRefundEvmTypedData(
    swapId: string,
  ): ReturnType<SdkClient["buildCollabRefundEvmTypedData"]> {
    return getClients().then((client) =>
      client.buildCollabRefundEvmTypedData(swapId),
    );
  },

  /** POST a pre-signed collab refund (for wallet-funded swaps where the wallet signs the EIP-712 digest). */
  async submitCollabRefundEvm(
    swapId: string,
    body: Parameters<SdkClient["submitCollabRefundEvm"]>[1],
  ): Promise<{ id: string; txHash: string; message: string }> {
    const client = await getClients();
    return await client.submitCollabRefundEvm(swapId, body);
  },

  async getVersion(): Promise<{ tag: string; commit_hash: string }> {
    return bootRead("/version");
  },

  async recoverAllSwaps(): Promise<RecoverAllSwapsResult> {
    const client = await getClients();
    return await client.recoverAllSwaps();
  },

  async getMnemonic(): Promise<string> {
    const client = await getClients();
    return client.getMnemonic();
  },

  async getUserIdXpub() {
    const client = await getClients();
    return client.getUserIdXpub();
  },

  async clearSwapStorage(): Promise<void> {
    const client = await getClients();
    await client.clearSwapStorage();
  },

  async deleteSwap(id: string): Promise<void> {
    const client = await getClients();
    await client.deleteSwap(id);
  },

  async fundSwapGasless(swapId: string): Promise<{ txHash: string }> {
    const client = await getClients();
    return await client.fundSwapGasless(swapId);
  },

  /**
   * How `fundSwapGasless` would fund a gasless swap on `chainId`. Throws
   * when the chain needs the SDK's sponsored funding but the client has no
   * AA config — checked before the deposit address is shown, so no deposit
   * is requested that could not be moved afterwards.
   */
  async gaslessFundingPlan(
    chainId: number,
  ): Promise<{ mode: "sponsored" | "self-paid" | "relay" }> {
    const client = await getClients();
    return client.gaslessFundingPlan(chainId);
  },

  async getSwapAndLockUseropCalldata(swapId: string): Promise<{
    coordinator_address: string;
    permit2_address: string;
    source_token_address: string;
    source_amount: string;
    lock_token_address: string;
    preimage_hash: string;
    claim_address: string;
    timelock: number;
    calls: Array<{ target: string; value: string; call_data: string }>;
    calls_hash: string;
    relay_fee?: string;
    aa: {
      entry_point: string;
      delegation_target: string;
    };
  }> {
    const resp = await fetch(
      `${API_BASE_URL}/swap/${swapId}/swap-and-lock-calldata-userop`,
      { headers: apiHeaders() },
    );
    if (!resp.ok) {
      throw new Error(
        `Failed to get userop calldata: ${resp.status} ${await resp.text()}`,
      );
    }
    return resp.json();
  },

  /** The hash lock and funding terms this client fixed for an EVM-sourced swap. */
  async getEvmFundingExpectation(swapId: string) {
    const client = await getClients();
    return await client.getEvmFundingExpectation(swapId);
  },

  async getSwapDepositorKey(
    swapId: string,
  ): Promise<{ privateKey: string; address: string }> {
    const client = await getClients();
    return await client.getSwapDepositorKey(swapId);
  },

  async getEvmDepositorKey(): Promise<{
    privateKey: string;
    address: string;
  }> {
    const client = await getClients();
    return client.getEvmDepositorKey();
  },

  async getCctpRecoveryKey(destination: string) {
    const client = await getClients();
    const { deriveEvmAddress } = await loadSdk();
    return findRecoveryKey(
      destination,
      client.getEvmDepositorKey(),
      (index) => {
        const { secretKey } = client.deriveSwapParamsAtIndex(index);
        const privateKey = `0x${Array.from(secretKey, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
        return { privateKey, address: deriveEvmAddress(secretKey) };
      },
    );
  },

  async getRefundedEvmSwapContinuation(
    swapId: string,
  ): Promise<ContinueRefundedEvmSwapInfo> {
    const client = await getClients();
    const { privateKey } = await client.getSwapDepositorKey(swapId);
    const { buildDepositorSigner } = await loadSdk();
    const signer = buildDepositorSigner(privateKey, AA_RPC_URL || undefined);
    return await client.getRefundedEvmSwapContinuation(swapId, signer);
  },

  async continueRefundedEvmSwap(
    swapId: string,
    targetAddress: string,
  ): Promise<ContinueRefundedEvmSwapResult> {
    const client = await getClients();
    const { privateKey } = await client.getSwapDepositorKey(swapId);
    const { buildDepositorSigner } = await loadSdk();
    const signer = buildDepositorSigner(privateKey, AA_RPC_URL || undefined);
    return await client.continueRefundedEvmSwap(swapId, {
      targetAddress,
      signer,
    });
  },

  async hasReceivedVtxo(swapId: string): Promise<boolean> {
    const client = await getClients();
    return await client.hasReceivedVtxo(swapId);
  },

  async continueArkadeClaimSwap(swapId: string): Promise<{
    success: boolean;
    message: string;
    txId?: string;
    claimAmount?: bigint;
  }> {
    const client = await getClients();
    return await client.continueArkadeClaimSwap(swapId);
  },
};
