// Glue between the Health facade, the pure sleep mapping, and the entry store.
// Reads recent sleep sessions, maps them to asleep hours, and fills the unlogged
// ones with the configured Sleep activity. Safe to call repeatedly (on toggle,
// on "Sync now", on app foreground and from the headless task); it's a no-op when
// disabled.
import { ensureConfig } from "./config";
import { getDEK } from "./auth";
import { isHealthAvailable, hasSleepPermission, requestSleepPermission, readSleepSessions } from "./health";
import { sleepHours, latestWakeMs } from "./sleepFill";
import { shouldAutoSync, type SyncSource } from "./healthSyncGate";
import { fillHealthSleep } from "./entries";
import { loadFilled } from "./filledHours";

const DAY_MS = 24 * 60 * 60 * 1000;
const BACKFILL_DAYS = 30; // routine (foreground) sync window
// A manual sync backfills the whole history so old nights you missed during manual
// logging get filled too. Far enough back to cover any imported data; Health
// Connect only returns what it actually has, and fill only touches empty hours.
const FULL_HISTORY_START_MS = new Date(2015, 0, 1).getTime();
let inFlight: Promise<HealthSyncResult> | null = null;

export interface HealthSyncResult {
  ok: boolean;
  filled: number;
  // "disabled"/"denied" are sentinels the UI special-cases; anything else is the
  // underlying error message, surfaced so a failure is diagnosable on-device.
  reason?: string;
}

interface SyncOptions {
  // Whether we may show the Health Connect permission UI. Only the explicit
  // Settings actions (toggle / "Sync sleep now") set this; the automatic
  // foreground path NEVER prompts (it only reads if already granted), so a
  // background path can't pop a system dialog or trip the permission flow.
  prompt?: boolean;
  // Backfill the whole history (manual sync) vs. just the recent window (foreground).
  fullHistory?: boolean;
  // Who asked, recorded with the outcome. Defaults to "manual".
  source?: SyncSource;
}

/**
 * Run one sleep sync. `now` is injectable for tests. Returns how many hours were
 * filled. Automatic callers coalesce onto a run already in flight. A manual call
 * waits for it and then runs its own, so it keeps its prompt and full history.
 * Every finished run records its time, source and error in config.
 */
export async function syncHealthSleep(now = Date.now(), opts: SyncOptions = {}): Promise<HealthSyncResult> {
  const source = opts.source ?? "manual";
  const cfg = await ensureConfig();
  if (!cfg.healthSleepEnabled) return { ok: false, filled: 0, reason: "disabled" };
  while (inFlight) {
    const other = await inFlight;
    if (source !== "manual") return other;
  }
  const run = (async (): Promise<HealthSyncResult> => {
    try {
      if (!(await isHealthAvailable())) throw new Error("unavailable");
      const granted = opts.prompt === true ? await requestSleepPermission() : await hasSleepPermission();
      if (!granted) throw new Error("denied");
      const sinceMs = opts.fullHistory ? FULL_HISTORY_START_MS : now - BACKFILL_DAYS * DAY_MS;
      const sessions = await readSleepSessions(sinceMs, now);
      const slots = sleepHours(sessions);
      // The headless process may not have the ledger in memory yet; marking hours
      // into an unloaded ledger would overwrite the file.
      await loadFilled();
      const filled = await fillHealthSleep(slots, 0); // Sleep is permanently activity index 0
      // Dev-only: never log the actual sleep timeline (real health data) to logcat in
      // a release build. Counts only, gated behind __DEV__.
      if (__DEV__) {
        // eslint-disable-next-line no-console
        console.warn("[health] mapped", slots.length, "sleep hours,", filled, "newly filled");
      }
      cfg.lastWakeMs = latestWakeMs(sessions);
      cfg.lastHealthSyncAt = now;
      cfg.lastHealthSyncError = null;
      return { ok: true, filled };
    } catch (e) {
      const reason = (e as Error)?.message || "error";
      console.error(`[health] ${source} sync failed:`, reason);
      cfg.lastHealthSyncError = errorText(reason);
      return { ok: false, filled: 0, reason };
    } finally {
      cfg.lastHealthSyncAttemptAt = now;
      cfg.lastHealthSyncSource = source;
    }
  })();
  inFlight = run;
  try {
    return await run;
  } finally {
    inFlight = null;
  }
}

function errorText(reason: string): string {
  if (reason === "denied") return "Sleep access not granted";
  if (reason === "unavailable") return "Health Connect unavailable";
  return reason;
}

/**
 * Foreground hook: fire-and-forget. Runs whenever sleep auto-fill is on, throttled
 * by shouldAutoSync. It never prompts: without the sleep permission the run is
 * recorded as failed and nothing is read. It does not wait for a successful manual
 * sync first, so a failed first sync during device setup is retried here.
 */
export async function maybeSyncHealthOnForeground(now = Date.now()): Promise<void> {
  // Await the config load: getConfig() is undefined until AsyncStorage resolves, and
  // reading it too early made the whole auto-sync silently no-op (the "sleep only
  // fills on manual sync" regression).
  const cfg = await ensureConfig();
  if (!shouldAutoSync(cfg, now)) return;
  // Locked (no key yet): fillHealthSleep would throw; skip now, a later foreground
  // with the key will run it rather than burning the attempt on a guaranteed failure.
  if (!getDEK()) return;
  await syncHealthSleep(now, { prompt: false, source: "foreground" });
}
