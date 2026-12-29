import type { UseAppKitAccountReturn } from "@reown/appkit/react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { http } from "viem";
import { mainnet } from "viem/chains";
import { createConfig, WagmiContext } from "wagmi";
import { loadChunk } from "./utils/loadChunk";

type WalletStack = typeof import("./walletSetup");

let stack: WalletStack | undefined;
let pending: Promise<WalletStack> | undefined;
const listeners = new Set<() => void>();

/** Load the wallet stack once. Wrap in `loadChunk` to retry a failed load. */
export function loadWallet(): Promise<WalletStack> {
  pending ??= import("./walletSetup").then(
    (loaded) => {
      stack = loaded;
      for (const listener of listeners) listener();
      return loaded;
    },
    (error) => {
      pending = undefined;
      throw error;
    },
  );
  return pending;
}

function useWalletStack(): WalletStack | undefined {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => stack,
  );
}

/** Whether this browser has a wallet session to restore. */
export function hasWalletSession(): boolean {
  try {
    return (
      localStorage.getItem("@appkit/connection_status") === "connected" ||
      localStorage.getItem("wagmi.recentConnectorId") !== null
    );
  } catch {
    return false;
  }
}

/** No connectors and no storage: wagmi's hooks report "disconnected" with it. */
const disconnectedConfig = createConfig({
  chains: [mainnet],
  transports: { [mainnet.id]: http() },
  storage: null,
  multiInjectedProviderDiscovery: false,
});

/**
 * `WagmiProvider` whose real config arrives with the wallet stack: at once for
 * a returning wallet user, otherwise after `after` (the rest of the boot).
 */
export function WalletProvider({
  children,
  after,
}: {
  children: ReactNode;
  after?: () => Promise<unknown>;
}) {
  const wallet = useWalletStack();

  useEffect(() => {
    const load = () => {
      void loadChunk(loadWallet, { attempts: Number.POSITIVE_INFINITY });
    };
    if (hasWalletSession() || !after) load();
    else after().then(load, load);
  }, [after]);

  return (
    <WagmiContext.Provider value={wallet?.wagmiConfig ?? disconnectedConfig}>
      {children}
    </WagmiContext.Provider>
  );
}

/** AppKit's `useAppKit().open`, loading AppKit first if it isn't there yet. */
export function useAppKit() {
  const open = useCallback(
    async (options?: Parameters<WalletStack["modal"]["open"]>[0]) => {
      const { modal } = await loadChunk(loadWallet, { mayReload: true });
      await modal.open(options);
    },
    [],
  );
  return { open };
}

/** AppKit's `useAppKitAccount` for the Solana namespace. */
export function useSolanaAccount() {
  const wallet = useWalletStack();
  const [account, setAccount] = useState<UseAppKitAccountReturn>();
  useEffect(() => {
    if (!wallet) return;
    setAccount(wallet.modal.getAccount("solana"));
    return wallet.modal.subscribeAccount(setAccount, "solana");
  }, [wallet]);
  return {
    address: account?.address,
    isConnected: account?.isConnected ?? false,
  };
}
