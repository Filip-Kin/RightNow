import { expect, test } from "bun:test";
import { shouldAutoSync, sleepSyncStatus, type SyncState } from "./healthSyncGate";

const MIN = 60 * 1000;
const NOW = new Date(2026, 11, 29, 15, 10).getTime();

function state(over: Partial<SyncState> = {}): SyncState {
  return { healthSleepEnabled: true, lastHealthSyncAt: 0, lastHealthSyncAttemptAt: 0, lastHealthSyncError: null, ...over };
}

test("enabled with no successful sync yet still runs (the never-imports bug)", () => {
  expect(shouldAutoSync(state({ lastHealthSyncAt: 0 }), NOW)).toBe(true);
});

test("disabled never runs", () => {
  expect(shouldAutoSync(state({ healthSleepEnabled: false }), NOW)).toBe(false);
});

test("a success throttles for an hour", () => {
  const at = (ago: number) => state({ lastHealthSyncAt: NOW - ago, lastHealthSyncAttemptAt: NOW - ago });
  expect(shouldAutoSync(at(59 * MIN), NOW)).toBe(false);
  expect(shouldAutoSync(at(60 * MIN), NOW)).toBe(true);
});

test("a failure throttles for five minutes only", () => {
  const at = (ago: number) => state({ lastHealthSyncAttemptAt: NOW - ago, lastHealthSyncError: "boom" });
  expect(shouldAutoSync(at(4 * MIN), NOW)).toBe(false);
  expect(shouldAutoSync(at(5 * MIN), NOW)).toBe(true);
});

test("an attempt time in the future does not block", () => {
  expect(shouldAutoSync(state({ lastHealthSyncAttemptAt: NOW + 60 * MIN }), NOW)).toBe(true);
});

test("status line: none, failure, today, another day", () => {
  expect(sleepSyncStatus(state(), true, NOW)).toBe("No sync yet");
  expect(sleepSyncStatus(state({ lastHealthSyncError: "Health Connect unavailable" }), true, NOW))
    .toBe("Sleep sync failed: Health Connect unavailable");
  const today = new Date(2026, 11, 29, 14, 5).getTime();
  expect(sleepSyncStatus(state({ lastHealthSyncAt: today }), true, NOW)).toBe("Last sync 14:05");
  const yesterday = new Date(2026, 11, 28, 14, 5).getTime();
  expect(sleepSyncStatus(state({ lastHealthSyncAt: yesterday }), true, NOW)).toContain("28");
});
