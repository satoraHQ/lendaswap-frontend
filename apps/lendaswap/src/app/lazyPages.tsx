import { Loader } from "lucide-react";
import { type ComponentType, lazy } from "react";
import { ChunkBoundary } from "./components/ChunkBoundary";
import { loadChunk } from "./utils/loadChunk";
import { loadWallet } from "./wallet";

/**
 * A page loaded on first visit, together with the wallet stack its wagmi and
 * AppKit hooks need. Opening a page is a safe moment to reload the tab.
 */
function lazyPage(load: () => Promise<ComponentType>): ComponentType {
  const Page = lazy(async () => {
    const [page] = await Promise.all([
      loadChunk(load, { mayReload: true }),
      loadChunk(loadWallet, { mayReload: true }),
    ]);
    return { default: page };
  });
  return () => (
    <ChunkBoundary
      loading={
        <Loader
          aria-label="Loading"
          className="mx-auto my-16 h-6 w-6 animate-spin"
        />
      }
    >
      <Page />
    </ChunkBoundary>
  );
}

export const CctpRecoveryPage = lazyPage(() =>
  import("./pages/CctpRecoveryPage").then((m) => m.CctpRecoveryPage),
);
export const ContinueRefundedSwapPage = lazyPage(() =>
  import("./pages/ContinueRefundedSwapPage").then(
    (m) => m.ContinueRefundedSwapPage,
  ),
);
export const PayPage = lazyPage(() =>
  import("./pages/PayPage").then((m) => m.PayPage),
);
export const RefundPage = lazyPage(() =>
  import("./pages/RefundPage").then((m) => m.RefundPage),
);
export const SwapsPage = lazyPage(() =>
  import("./pages/SwapsPage").then((m) => m.SwapsPage),
);
export const SwapWizardPage = lazyPage(() =>
  import("./wizard").then((m) => m.SwapWizardPage),
);
export const TermsOfServicePage = lazyPage(() =>
  import("./pages/TermsOfServicePage").then((m) => m.TermsOfServicePage),
);
export const TrackPage = lazyPage(() =>
  import("./pages/TrackPage").then((m) => m.TrackPage),
);

const Landing = lazy(() =>
  loadChunk(() => import("./components/LandingSection")).then((m) => ({
    default: m.LandingSection,
  })),
);
/** Marketing copy below the form: the form works without it. */
export const LandingSection = () => (
  // The placeholder keeps the footer from jumping when the section arrives.
  <ChunkBoundary optional loading={<div className="min-h-screen" />}>
    <Landing />
  </ChunkBoundary>
);
