// Pure decisions about the automatic sleep sync. No native imports, so it is
// unit-testable.

const SUCCESS_WAIT_MS = 60 * 60 * 1000;
const FAILURE_WAIT_MS = 5 * 60 * 1000;

export type SyncSource = "manual" | "foreground" | "background";

export interface SyncState {
  healthSleepEnabled: boolean;
  lastHealthSyncAt: number; // last successful read (0 = never)
  lastHealthSyncAttemptAt: number; // last finished run, successful or not (0 = never)
  lastHealthSyncError: string | null; // null when the last run succeeded
}

/** Foreground throttle: an hour after a success, five minutes after a failure.
 *  Never having succeeded does not block a run. A clock set back does not either. */
export function shouldAutoSync(cfg: SyncState, now: number): boolean {
  if (!cfg.healthSleepEnabled) return false;
  const wait = cfg.lastHealthSyncError ? FAILURE_WAIT_MS : SUCCESS_WAIT_MS;
  const since = now - cfg.lastHealthSyncAttemptAt;
  return since < 0 || since >= wait;
}

/** The status line in the Sleep auto-fill dialog. */
export function sleepSyncStatus(cfg: SyncState, hour24: boolean, now: number): string {
  if (cfg.lastHealthSyncError) return `Sleep sync failed: ${cfg.lastHealthSyncError}`;
  if (!(cfg.lastHealthSyncAt > 0)) return "No sync yet";
  const at = new Date(cfg.lastHealthSyncAt);
  const time = at.toLocaleTimeString([], { hour: hour24 ? "2-digit" : "numeric", minute: "2-digit", hourCycle: hour24 ? "h23" : "h12" });
  if (at.toDateString() === new Date(now).toDateString()) return `Last sync ${time}`;
  return `Last sync ${at.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}
