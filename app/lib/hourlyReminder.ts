// Hourly "what are you doing right now?" nudge.
//
// The notification + its hourly schedule are NATIVE (see plugins/withQuickLogOverlay):
// an AlarmManager fires each hour and posts a notification whose TAP starts the
// draw-over overlay Service directly (no activity launch, so the user's foreground
// app never loses focus). This JS module owns the *state* the native side reads:
//   - quicklog-reminder.json: { enabled, cap, wakeMs } - whether the nudge is on, how
//     far back to catch up, and when the last sleep ended. The "which hours still need filling" decision now comes
//     from the shared quicklog-filled.json ledger (see lib/filledHours), which this
//     module refreshes from the encrypted store (seedFilledFromStore) on app open /
//     foreground / after each entry change, so the overlay never re-asks a filled hour.
//   - It arms/disarms the native AlarmManager via the QuickLog native module.
// The expo-background-fetch task is the Doze safety-net that drains the quick-log
// queue when the instant headless wake is throttled, and pushes anything not yet
// on the server. It stays registered whether or not the nudge is on.
import * as BackgroundFetch from "expo-background-fetch";
import * as TaskManager from "expo-task-manager";
import { File, Paths } from "expo-file-system";
import { NativeModules, Platform } from "react-native";
import { getConfig, subscribeConfig } from "./config";
import { subscribeEntries, seedFilledFromStore, loadStore, flushPending } from "./entries";
import { trimFilled } from "./filledHours";

const HOURLY_TASK = "right-now-hourly-update";
const REMINDER_FILE = "quicklog-reminder.json";
const HOUR_MS = 60 * 60 * 1000;
const DEFAULT_CAP = 24;

const QuickLog: {
  arm(): Promise<boolean>;
  disarm(): Promise<boolean>;
  canDrawOverlay(): Promise<boolean>;
  requestOverlayPermission(): Promise<boolean>;
  consumeLaunchRoute(): Promise<string | null>;
  pushTaxonomy(json: string): Promise<boolean>;
  pushReminder(json: string): Promise<boolean>;
  clearPrompt(): Promise<boolean>;
  refreshNotification(): Promise<boolean>;
} | undefined = NativeModules.QuickLog;

/** Answered the hourly prompt in-app: clear the phone notification and tell the
 *  watch to clear its own (so the two devices stay in sync). */
export async function clearHourlyPrompt(): Promise<void> {
  try { await QuickLog?.clearPrompt(); } catch { /* ignore */ }
}

/** If the app was launched via the notification's "Open in app" action, returns
 *  the route to open ("log") once, then clears it. */
export async function consumeQuickLogLaunchRoute(): Promise<string | null> {
  try { return (await QuickLog?.consumeLaunchRoute()) ?? null; } catch { return null; }
}

/** The notification text for an N-hour unlogged streak (kept for any JS-side use). */
export function reminderBody(streak: number): string {
  return streak >= 2
    ? `What have you been doing the last ${streak} hours? Tap to fill them in.`
    : "What are you doing right now? Tap to log this hour.";
}

interface ReminderState { enabled: boolean; cap: number; wakeMs: number }

function writeReminder(state: ReminderState): void {
  try {
    const f = new File(Paths.document, REMINDER_FILE);
    if (!f.exists) f.create();
    f.write(JSON.stringify(state));
    // Mirror to the watch so it knows enable-state + the pending-hour baseline.
    void QuickLog?.pushReminder(JSON.stringify(state));
  } catch { /* best-effort */ }
}

/** Write the reminder-state file from the current config. */
export function writeReminderState(): void {
  const cfg = getConfig();
  writeReminder({
    enabled: !!cfg?.hourlyReminderEnabled,
    cap: cfg?.catchUpWindowHours ?? DEFAULT_CAP,
    wakeMs: cfg?.lastWakeMs ?? 0,
  });
}

/** Whether the OS overlay (draw-over-apps) permission is granted. */
export async function canDrawOverlay(): Promise<boolean> {
  try { return (await QuickLog?.canDrawOverlay()) ?? false; } catch { return false; }
}

/** Open the system "draw over other apps" screen for RightNow. */
export async function requestOverlayPermission(): Promise<void> {
  try { await QuickLog?.requestOverlayPermission(); } catch { /* ignore */ }
}

// #region background safety-net (drain queue + push un-synced changes under Doze)
if (Platform.OS !== "web") {
  TaskManager.defineTask(HOURLY_TASK, async () => {
    try {
      const { restoreSession } = await import("./auth");
      const { drainQuickLogQueue } = await import("./quickLog");
      await restoreSession(); // load the cached DEK into this JS context
      await drainQuickLogQueue(); // overlay/watch answers
      await flushPending(); // loads the store; sends what is flagged, queue or not
      return BackgroundFetch.BackgroundFetchResult.NewData;
    } catch (e) {
      console.error("[background] hourly task failed:", e);
      return BackgroundFetch.BackgroundFetchResult.Failed;
    }
  });
}

async function registerTask() {
  try {
    if (await TaskManager.isTaskRegisteredAsync(HOURLY_TASK)) return;
    await BackgroundFetch.registerTaskAsync(HOURLY_TASK, {
      minimumInterval: 15 * 60,
      stopOnTerminate: false,
      startOnBoot: true,
    });
  } catch { /* unavailable (web) */ }
}
// #endregion

let refreshing = false;

/**
 * Reconcile the native hourly nudge with current state. Call on app start, on
 * foreground, on toggle, and after any entry change. Writes the reminder-state file
 * the native scheduler reads, then arms/disarms the native AlarmManager. Idempotent.
 */
export async function refreshHourlyReminder(now: number = Date.now()): Promise<void> {
  if (refreshing) return;
  refreshing = true;
  try {
    const cfg = getConfig();
    if (!cfg?.hourlyReminderEnabled) {
      writeReminderState();
      await QuickLog?.disarm().catch(() => {});
      await registerTask(); // the sync safety-net runs with the nudge off too
      return;
    }

    // Refresh the shared filled-ledger (which the native overlay reads) from this
    // device's logged hours, and bound it - so the overlay never re-asks a filled hour.
    await loadStore();
    seedFilledFromStore(now);
    trimFilled(now);
    writeReminderState();
    await QuickLog?.arm().catch(() => {});
    // The ledger may have just changed (a sleep-fill / a logged hour) - re-evaluate
    // the live notification so it drops filled hours instead of showing a stale count.
    await QuickLog?.refreshNotification().catch(() => {});
    await registerTask();
  } finally {
    refreshing = false;
  }
}

// Refresh as soon as the user logs (or any entry changes). Debounced so a bulk
// import doesn't thrash the scheduler.
let debounce: ReturnType<typeof setTimeout> | null = null;
subscribeEntries(() => {
  if (!getConfig()?.hourlyReminderEnabled) return;
  if (debounce) clearTimeout(debounce);
  debounce = setTimeout(() => void refreshHourlyReminder(), 800);
});

// A new wake-up time changes what is pending. Written directly, not through
// refreshHourlyReminder, which drops a call made while one is already running.
let seenWakeMs = getConfig()?.lastWakeMs;
subscribeConfig((cfg) => {
  const first = seenWakeMs === undefined; // the initial config load
  if (cfg.lastWakeMs === seenWakeMs) return;
  seenWakeMs = cfg.lastWakeMs;
  if (first) return;
  writeReminderState();
  void QuickLog?.refreshNotification().catch((e) => console.error("[reminder] refresh failed:", e));
});
