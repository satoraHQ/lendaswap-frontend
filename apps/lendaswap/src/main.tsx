import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import * as ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router";
import App from "./app/App";
import { ArkadeWalletProvider } from "./app/ArkadeWalletContext";
import { loadSdk } from "./app/api";
import { NwcProvider } from "./app/NwcContext";
import { ThemeProvider } from "./app/utils/theme-provider";
import { WalletBridgeProvider } from "./app/WalletBridgeContext";
import { WalletProvider } from "./app/wallet";
import { getSpeedWalletParams } from "./utils/speedWallet";

// Capture Speed Wallet params IMMEDIATELY before any routing/redirects happen.
// This persists them to sessionStorage so they survive React Router redirects.
getSpeedWalletParams();

const queryClient = new QueryClient();

// @ts-expect-error
const root = ReactDOM.createRoot(document.getElementById("root"));

root.render(
  <StrictMode>
    <BrowserRouter>
      <WalletProvider after={loadSdk}>
        <QueryClientProvider client={queryClient}>
          <div className="radix-themes">
            <ThemeProvider>
              <WalletBridgeProvider>
                <ArkadeWalletProvider>
                  <NwcProvider>
                    <App />
                  </NwcProvider>
                </ArkadeWalletProvider>
              </WalletBridgeProvider>
            </ThemeProvider>
          </div>
        </QueryClientProvider>
      </WalletProvider>
    </BrowserRouter>
  </StrictMode>,
);
