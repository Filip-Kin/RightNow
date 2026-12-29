// Custom entry point. Registers the headless JS task BEFORE expo-router's entry
// loads, so the native HeadlessJsTaskService (started by the quick-log overlay or
// the Wear OS listener) can invoke it to drain the plaintext answer queue into the
// encrypted store even when the app UI is killed.
//
// A background launch never renders the app, so anything it needs is imported here:
// the random-values polyfill (sealing a record needs it) and the module that
// defines the background-fetch task.
import "react-native-get-random-values";
import { AppRegistry, NativeModules, Platform } from "react-native";
import "./lib/hourlyReminder";

// Global JS error handler: log any uncaught JS error so it's diagnosable instead of
// vanishing, then delegate to the previous handler so we don't change fatal behavior.
// This covers the JS layer only; native-module crashes bypass JS entirely.
{
  const EU = global.ErrorUtils;
  if (EU && typeof EU.setGlobalHandler === "function") {
    const prev = typeof EU.getGlobalHandler === "function" ? EU.getGlobalHandler() : null;
    EU.setGlobalHandler((error, isFatal) => {
      try { console.error("[global-js-error]", isFatal ? "FATAL" : "non-fatal", error); } catch {}
      if (prev) prev(error, isFatal);
    });
  }
}

if (Platform.OS === "android") {
  // Name must match the task the native MyHeadlessJsService returns from
  // getTaskConfig() (see the withQuickLogOverlay config plugin).
  AppRegistry.registerHeadlessTask("RightNowQuickLogDrain", () => async () => {
    try {
      const { restoreSession } = await import("./lib/auth");
      const { drainQuickLogQueue } = await import("./lib/quickLog");
      await restoreSession(); // load the cached DEK into memory for this JS context
      await drainQuickLogQueue();
    } catch (e) {
      // Leave the queue for the next wake / background-fetch.
      console.error("[headless] drain failed:", e);
    }
    // Fill sleep from Health Connect in the background, so the hourly nudge (which
    // the alarm kicks this task from) stops nagging for hours you were asleep - and
    // then ask the native scheduler to drop those hours from the live notification.
    // Runs on every wake while sleep auto-fill is on (not throttled here), never
    // prompts, and is skipped without the key. The outcome is recorded in config.
    try {
      const { ensureConfig, getConfig } = await import("./lib/config");
      await ensureConfig();
      const cfg = getConfig();
      const { getDEK } = await import("./lib/auth");
      if (cfg?.healthSleepEnabled && getDEK()) {
        const { syncHealthSleep } = await import("./lib/healthSync");
        await syncHealthSleep(Date.now(), { prompt: false, source: "background" });
        const { flushFilled } = await import("./lib/filledHours");
        await flushFilled(); // ledger on disk before native re-reads it
      }
      // The wake-up time must be on disk before native re-reads it.
      const { writeReminderState } = await import("./lib/hourlyReminder");
      writeReminderState();
      // Recompute/cancel the posted notification against the (now sleep-filled) ledger.
      try { await NativeModules.QuickLog?.refreshNotification?.(); } catch { /* older native */ }
    } catch (e) {
      // Health unavailable / locked: the notification isn't refreshed this tick.
      console.error("[headless] sleep fill failed:", e);
    }
    // Send what the sleep fill wrote (and anything older) before the task ends.
    try {
      const { flushPending } = await import("./lib/entries");
      await flushPending();
    } catch (e) {
      console.error("[headless] push failed:", e);
    }
  });
}

// Hand off to expo-router's normal entry (registers the main app component).
import "expo-router/entry";
