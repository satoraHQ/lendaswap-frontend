import { useEffect, useState } from "react";

/**
 * Blinking dot showing that a swap page is waiting for something.
 *
 * Toggled once a second by a timer, not animated with CSS: a running CSS
 * animation, even a stepped one, makes the browser composite the page on
 * every frame for as long as the user waits.
 */
export function WaitingDot() {
  const [isDim, setIsDim] = useState(false);
  useEffect(() => {
    const timer = setInterval(() => setIsDim((dim) => !dim), 1_000);
    return () => clearInterval(timer);
  }, []);

  return (
    <div
      className={`h-2 w-2 rounded-full bg-primary/50 ${isDim ? "motion-safe:opacity-50" : ""}`}
    />
  );
}
