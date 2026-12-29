/** The entry script this tab reloaded away from, so a stale index.html can't cause a loop. */
const RELOADED_FROM_KEY = "satora_chunk_reload";

/** Safari never fetches a failed module again, so stop retrying after this many. */
const ATTEMPTS_BEFORE_RELOAD = 4;

/**
 * Whether only a reload can still load the chunk: the server is reachable, and
 * a new deploy replaced this tab's entry script or retrying has not helped.
 */
async function needsReload(entry: string, attempt: number): Promise<boolean> {
  try {
    const response = await fetch("/", { cache: "no-store" });
    const html = await response.text();
    return (
      response.ok &&
      html.includes('type="module"') &&
      (!html.includes(entry) || attempt >= ATTEMPTS_BEFORE_RELOAD)
    );
  } catch {
    return false; // offline: keep retrying instead
  }
}

/** Reload the tab where that is the only way on, once per deployed version. */
async function reloadIfNeeded(attempt: number): Promise<boolean> {
  const entry = document
    .querySelector('script[type="module"][src]')
    ?.getAttribute("src");
  if (!entry || sessionStorage.getItem(RELOADED_FROM_KEY) === entry)
    return false;
  if (!(await needsReload(entry, attempt))) return false;
  sessionStorage.setItem(RELOADED_FROM_KEY, entry);
  window.location.reload();
  return true;
}

/**
 * Run a dynamic `import()`, retrying when the connection drops.
 *
 * Pass `mayReload` only where reloading loses nothing (opening a page),
 * never for code loaded in the middle of a swap action.
 */
export async function loadChunk<T>(
  load: () => Promise<T>,
  {
    mayReload = false,
    attempts = 6,
  }: { mayReload?: boolean; attempts?: number } = {},
): Promise<T> {
  for (let attempt = 1; attempt < attempts; attempt++) {
    try {
      return await load();
    } catch (error) {
      console.warn("Loading a part of the app failed, retrying:", error);
      // Keep the caller pending while the page goes away.
      if (mayReload && (await reloadIfNeeded(attempt)))
        return new Promise(() => {});
      const delayMs = Math.min(500 * 2 ** (attempt - 1), 8_000);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  return load();
}
