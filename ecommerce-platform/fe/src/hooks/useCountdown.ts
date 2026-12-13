import { useEffect, useState } from "react";

/** Milliseconds remaining until `targetIso`, updated every second; 0 once passed. */
export function useCountdown(targetIso: string | undefined): number {
  const target = targetIso ? new Date(targetIso).getTime() : 0;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!target || target <= Date.now()) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [target]);

  return Math.max(0, target - now);
}
