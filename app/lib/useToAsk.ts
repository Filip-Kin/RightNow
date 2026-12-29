// The reactive to-ask list. Separate from filledHours so that module stays free of
// config (and its native storage) and can be unit tested.
import { useEffect, useState } from "react";
import { getConfig, subscribeConfig } from "./config";
import { getToAsk, loadFilled, subscribeFilled, type HourSlot } from "./filledHours";
import { useDate } from "./time";

/** Re-evaluates each hour and whenever the ledger or config (wake-up time) changes. */
export function useToAsk(windowHours: number): HourSlot[] {
  useDate("hourly"); // re-render only; the clock is read fresh below
  const [, force] = useState(0);
  useEffect(() => {
    loadFilled();
    const rerender = () => force((n) => n + 1);
    const offFilled = subscribeFilled(rerender);
    const offConfig = subscribeConfig(rerender);
    return () => { offFilled(); offConfig(); };
  }, []);
  return getToAsk(Date.now(), windowHours, getConfig()?.lastWakeMs ?? 0);
}
