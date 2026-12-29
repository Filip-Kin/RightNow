// The export file shapes of the app, shared with the CLI so there is one of each:
// the per-year WAYDRN CSV grid and the "rightnow-backup" JSON document. No
// imports, so Metro, Bun and tsc all take this file as it is.

// #region year grid CSV
export interface YearGridDay {
    mD: string; // "M/D"
    weekday: string; // "Sun".."Sat"
    values: (number | null)[]; // 24, the metric index per hour (null = blank)
    note?: string;
}

export interface LegendEntry {
    index: number;
    name: string;
    color: string;
}

export const FEELING_NAMES = ["Terrible", "Poor", "Ok", "Neutral", "Good", "Great"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const HOUR_LABELS = Array.from({ length: 24 }, (_, h) => `${h}:00`);

export type Metric = "activity" | "feeling";

/** Every day of one calendar year, with the metric's value per hour. */
export function yearDays(
    year: number,
    metric: Metric,
    entries: Iterable<{ date: string; hour: number; activity: number | null; feeling?: number | null }>,
    notes: Record<string, string>,
): YearGridDay[] {
    const cells = new Map<string, number | null>();
    for (const e of entries) cells.set(`${e.date}|${e.hour}`, (metric === "feeling" ? e.feeling : e.activity) ?? null);
    const out: YearGridDay[] = [];
    const d = new Date(year, 0, 1);
    while (d.getFullYear() === year) {
        const key = `${year}-${d.getMonth() + 1}-${d.getDate()}`;
        const values = HOUR_LABELS.map((_, h) => cells.get(`${key}|${h}`) ?? null);
        out.push({ mD: `${d.getMonth() + 1}/${d.getDate()}`, weekday: WEEKDAYS[d.getDay()], values, note: notes[key] });
        d.setDate(d.getDate() + 1);
    }
    return out;
}

function csvField(v: string): string {
    return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

/** WAYDRN-format CSV. The legend rides the #/Name columns of the first rows. */
export function buildCsv(days: YearGridDay[], legend: LegendEntry[], includeNotes: boolean): string {
    const header = ["DATE", "DAY", ...HOUR_LABELS, "Notes", "#", "Name"];
    const lines = [header.join(",")];
    days.forEach((d, i) => {
        const leg = legend[i];
        const fields = [
            d.mD,
            d.weekday,
            ...d.values.map((v) => (v == null ? "" : String(v))),
            includeNotes && d.note ? csvField(d.note) : "",
            leg ? String(leg.index) : "",
            leg ? csvField(leg.name) : "",
        ];
        lines.push(fields.join(","));
    });
    return lines.join("\n");
}
// #endregion

// #region backup JSON
export const BACKUP_SCHEMA = "rightnow-backup";
export const BACKUP_VERSION = 1;

interface BackupRow {
    date: string;
    hour: number;
    activity: number | null;
    feeling: number | null;
    source: "manual" | "health" | "transit";
}

/** Chronological compare for "YYYY-M-D" date strings (numeric per field, since the
 *  parts aren't zero-padded so a lexical sort would misorder them). */
export function compareDate(a: string, b: string): number {
    const [ay, am, ad] = a.split("-").map(Number);
    const [by, bm, bd] = b.split("-").map(Number);
    return ay - by || am - bm || ad - bd;
}

/** The backup document: entries and notes in chronological order. */
export function buildBackupJson(
    activities: readonly object[],
    entries: readonly BackupRow[],
    notes: Record<string, string>,
    exportedAt: string,
): string {
    return JSON.stringify({
        schema: BACKUP_SCHEMA,
        version: BACKUP_VERSION,
        exportedAt,
        activities,
        entries: [...entries]
            .sort((a, b) => compareDate(a.date, b.date) || a.hour - b.hour)
            .map((e) => ({ date: e.date, hour: e.hour, activity: e.activity, feeling: e.feeling, source: e.source })),
        notes: Object.entries(notes)
            .sort(([a], [b]) => compareDate(a, b))
            .map(([date, note]) => ({ date, note })),
    }, null, 2);
}
// #endregion
