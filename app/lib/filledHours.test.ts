import { expect, test, beforeEach } from "bun:test";
import {
  markFilled, clearFilled, isFilled, trimFilled, elapsedUnfilled, getToAsk, floorMs, __resetForTest,
} from "./filledHours";
import { latestWakeMs } from "./sleepFill";

const HOUR = 60 * 60 * 1000;
// A fixed "now" so the window math is deterministic: 2026-06-03 12:30 local.
const NOW = new Date(2026, 5, 3, 12, 30, 0, 0).getTime();

function keyset(slots: { date: string; hour: number }[]) {
  return slots.map((s) => `${s.date}|${s.hour}`);
}

beforeEach(() => {
  __resetForTest(); // sync reset of the in-memory ledger between tests
});

test("elapsedUnfilled returns every fully-elapsed hour in the window when nothing is filled", () => {
  const ask = elapsedUnfilled(NOW, 24);
  expect(ask.length).toBe(24);
  // Oldest first, ending at the just-elapsed hour (11:00 block, since 12:00 is in progress).
  expect(ask[ask.length - 1]).toEqual({ date: "2026-6-3", hour: 11 });
  expect(ask[0]).toEqual({ date: "2026-6-2", hour: 12 });
});

test("the in-progress hour is never asked", () => {
  const ask = elapsedUnfilled(NOW, 24);
  expect(keyset(ask)).not.toContain("2026-6-3|12");
});

test("a filled hour drops out of the ask list", () => {
  markFilled("2026-6-3", 11);
  markFilled("2026-6-3", 9);
  const ask = elapsedUnfilled(NOW, 24);
  expect(isFilled("2026-6-3", 11)).toBe(true);
  expect(keyset(ask)).not.toContain("2026-6-3|11");
  expect(keyset(ask)).not.toContain("2026-6-3|9");
  expect(keyset(ask)).toContain("2026-6-3|10"); // the gap between them is still asked
  expect(ask.length).toBe(22);
});

test("clearFilled re-surfaces an hour", () => {
  markFilled("2026-6-3", 10);
  expect(elapsedUnfilled(NOW, 24).map((s) => `${s.date}|${s.hour}`)).not.toContain("2026-6-3|10");
  clearFilled("2026-6-3", 10);
  expect(elapsedUnfilled(NOW, 24).map((s) => `${s.date}|${s.hour}`)).toContain("2026-6-3|10");
});

test("trimFilled drops entries older than 25h but keeps recent ones", () => {
  markFilled("2026-6-3", 11); // ~1.5h ago
  markFilled("2026-6-2", 9); // ~27.5h ago -> outside the 25h keep window
  trimFilled(NOW);
  expect(isFilled("2026-6-3", 11)).toBe(true);
  expect(isFilled("2026-6-2", 9)).toBe(false);
});

test("filling non-consecutive interior hours never re-counts them (the overcount bug)", () => {
  // Mirrors: app logs the older 2 of a 3-hour gap; the most recent stays open.
  markFilled("2026-6-3", 9);
  markFilled("2026-6-3", 10);
  const ask = elapsedUnfilled(NOW, 3); // window covers 9:00, 10:00, 11:00 blocks
  expect(keyset(ask)).toEqual(["2026-6-3|11"]); // only the genuinely-open hour
});

// #region wake-up floor
const at = (day: number, hour: number, min = 0) => new Date(2026, 5, day, hour, min).getTime();
/** Hours `from`..`to` inclusive on June `day`, as ask-list keys. */
const range = (day: number, from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => `2026-6-${day}|${from + i}`);
const ask = (now: number, wakeMs: number, cap = 24) => keyset(getToAsk(now, cap, wakeMs));

test("asks from the hour of waking up", () => {
  expect(ask(at(3, 15, 10), at(3, 7, 20))).toEqual(range(3, 7, 14));
});

test("a wake hour already logged as sleep is skipped", () => {
  markFilled("2026-6-3", 7);
  expect(ask(at(3, 15, 10), at(3, 7, 40))).toEqual(range(3, 8, 14));
});

test("no sleep data asks from 06:00", () => {
  expect(ask(at(3, 15, 10), 0)).toEqual(range(3, 6, 14));
});

test("no sleep data before 06:00 asks from yesterday 06:00", () => {
  const got = ask(at(3, 2, 30), 0);
  expect(got).toEqual([...range(2, 6, 23), ...range(3, 0, 1)]);
  expect(got.length).toBe(20);
});

test("a wake-up from yesterday is stale after today's 06:00", () => {
  expect(ask(at(3, 9, 10), at(2, 8))).toEqual(range(3, 6, 8));
});

test("up all night asks from yesterday's wake-up", () => {
  expect(ask(at(3, 3, 10), at(2, 11))).toEqual([...range(2, 11, 23), ...range(3, 0, 2)]);
});

test("a wake-up in the future is ignored", () => {
  expect(ask(at(3, 9, 10), at(3, 10))).toEqual(range(3, 6, 8));
});

test("a nap does not move the wake-up", () => {
  const wake = latestWakeMs([
    { start: at(2, 23, 30), end: at(3, 7) },
    { start: at(3, 13, 30), end: at(3, 15) },
  ]);
  expect(wake).toBe(at(3, 7));
  expect(latestWakeMs([{ start: at(3, 13, 30), end: at(3, 15) }])).toBe(0);
  expect(latestWakeMs([{ start: at(3, 1), end: at(3, 4) }])).toBe(at(3, 4));
});

test("a wake-up more than 24 h old falls to the 06:00 rule", () => {
  expect(ask(at(3, 7, 10), at(2, 5))).toEqual(["2026-6-3|6"]);
});

test("the cap wins over an older wake-up", () => {
  expect(floorMs(at(3, 21, 10), 12, at(3, 7))).toBe(at(3, 9));
  expect(ask(at(3, 21, 10), at(3, 7), 12)).toEqual(range(3, 9, 20));
});
// #endregion
