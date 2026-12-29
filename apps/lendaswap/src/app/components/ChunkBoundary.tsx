import { Component, type ReactNode, Suspense } from "react";

interface ChunkBoundaryProps {
  children: ReactNode;
  /** Shown while the code loads. */
  loading?: ReactNode;
  /** For parts the page works without: show nothing instead of the error. */
  optional?: boolean;
}

/** Keeps a lazily loaded part that fails from blanking the whole app. */
export class ChunkBoundary extends Component<
  ChunkBoundaryProps,
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    const { children, loading = null, optional } = this.props;
    if (!this.state.failed)
      return <Suspense fallback={loading}>{children}</Suspense>;
    if (optional) return null;
    return (
      <div role="alert" className="space-y-4 p-6 text-center">
        <p>
          This page could not be loaded. Your swaps are saved in this browser.
        </p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="rounded-full bg-primary px-5 py-2 font-medium text-primary-foreground"
        >
          Reload
        </button>
      </div>
    );
  }
}
