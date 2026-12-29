const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000];

/** Wait before retry number `attempt` (0-based); stays at the longest delay. */
export function retryDelayMs(attempt: number): number {
  return RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
}

/**
 * True when `fetch` got no response at all (offline, DNS, connection reset),
 * as opposed to a server answering with an error. Browsers only report this
 * as a `TypeError` with their own wording, so a `TypeError` thrown by a bug
 * has to be told apart by its message.
 */
export function isNetworkError(error: unknown): boolean {
  return (
    error instanceof TypeError &&
    /failed to fetch|load failed|network|connection|offline|hostname/i.test(
      error.message,
    )
  );
}

/**
 * Wait `delayMs` before retrying a request. The browser coming back online
 * ends the wait early, and it is extended while the browser is offline or the
 * page is hidden. Aborting `signal` ends it at once.
 *
 * Resolves with `true` when the browser came back online meanwhile.
 */
export function waitForRetry(
  delayMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  return new Promise((resolve) => {
    let due = false;
    let cameOnline = false;

    const finish = () => {
      clearTimeout(timer);
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", finishIfReady);
      signal.removeEventListener("abort", finish);
      resolve(cameOnline);
    };
    const finishIfReady = () => {
      if (due && navigator.onLine && !document.hidden) finish();
    };
    const onOnline = () => {
      due = true;
      cameOnline = true;
      finishIfReady();
    };

    const timer = setTimeout(() => {
      due = true;
      finishIfReady();
    }, delayMs);
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", finishIfReady);
    signal.addEventListener("abort", finish);
    if (signal.aborted) finish();
  });
}
