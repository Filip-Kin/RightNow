// Turns the merged records into the app's own export shapes. Pure.
import type { GrantRecord, LiveRecord } from "./client.js";
import { buildBackupJson, buildCsv, FEELING_NAMES, yearDays, type LegendEntry, type Metric } from "./shapes.js";

export type Store = Record<string, LiveRecord>;

/** Merge pulled records by id; a deleted record leaves the store. */
export function mergeRecords(store: Store, records: GrantRecord[]): void {
    for (const r of records) {
        if (r.deleted) delete store[r.recordId];
        else store[r.recordId] = r;
    }
}

function split(store: Store) {
    const entries = [];
    const notes: Record<string, string> = {};
    let activities: { index: number; name: string; color: string }[] = [];
    for (const r of Object.values(store)) {
        if (r.kind === "entry") {
            entries.push({ date: r.date, hour: r.hour, activity: r.activity, feeling: r.feeling ?? null, source: r.source });
        } else if (r.kind === "note") notes[r.date] = r.text;
        else activities = r.activities;
    }
    return { entries, notes, activities };
}

export function toJson(store: Store, exportedAt: string): string {
    const { entries, notes, activities } = split(store);
    return buildBackupJson(activities, entries, notes, exportedAt);
}

/** Calendar years that hold at least one entry or note, oldest first. */
export function storeYears(store: Store): number[] {
    const years = new Set<number>();
    for (const r of Object.values(store)) if (r.kind !== "taxonomy") years.add(Number(r.date.split("-")[0]));
    return [...years].sort((a, b) => a - b);
}

export function toCsv(store: Store, year: number, metric: Metric): string {
    const { entries, notes, activities } = split(store);
    const legend: LegendEntry[] = metric === "feeling"
        ? FEELING_NAMES.map((name, index) => ({ index, name, color: "" }))
        : activities.map((a) => ({ index: a.index, name: a.name, color: a.color }));
    return buildCsv(yearDays(year, metric, entries, notes), legend, metric === "activity");
}
