// Full account backup: export everything (taxonomy + all entries + all notes) to a
// single JSON file, and restore it (e.g. to migrate to a new account). Distinct
// from "Import data (CSV)", which is the per-year WAYDRN spreadsheet migrator.
import React, { useState } from "react";
import { ActivityIndicator, Alert, Platform, ScrollView, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import * as DocumentPicker from "expo-document-picker";
import { File as FsFile } from "expo-file-system";
import { ScreenContainer } from "@/components/ScreenContainer";
import { getAllEntries, getNotes, importEntries, importNotes, loadStore, push, sync, useEntries, useNotes } from "@/lib/entries";
import { getActivities, setActivities, useActivities } from "@/lib/activities";
import { serializeBackup, parseBackup, backupFilename } from "@/lib/backup";
import { saveExport } from "@/lib/share";
import { useTheme, useThemedStyles, type Colors } from "@/lib/theme";

/** Cross-platform confirm (RN Alert on native, window.confirm on web). */
function confirmAsync(title: string, message: string): Promise<boolean> {
  if (Platform.OS === "web") {
    return Promise.resolve(typeof window !== "undefined" ? window.confirm(`${title}\n\n${message}`) : true);
  }
  return new Promise((resolve) => {
    Alert.alert(title, message, [
      { text: "Cancel", style: "cancel", onPress: () => resolve(false) },
      { text: "Restore", style: "destructive", onPress: () => resolve(true) },
    ]);
  });
}

async function readPickedFile(asset: DocumentPicker.DocumentPickerAsset): Promise<string> {
  if (Platform.OS === "web") {
    const f = (asset as unknown as { file?: File }).file;
    if (f) return await f.text();
    return await (await fetch(asset.uri)).text();
  }
  return await new FsFile(asset.uri).text();
}

export default function BackupScreen() {
  const c = useTheme();
  const styles = useThemedStyles(makeStyles);
  // These hooks also trigger loadStore(), so the counts below reflect what an
  // export would actually contain on THIS device.
  const entries = useEntries();
  const notes = useNotes();
  const activities = useActivities();
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ phase: "import" | "sync"; done: number; total: number } | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const noteCount = Object.keys(notes).length;

  async function exportBackup() {
    setError(null); setMsg(null);
    try {
      await loadStore(); // make sure the local store is hydrated before reading it
      const iso = new Date().toISOString();
      const json = serializeBackup(getActivities(), getAllEntries(), getNotes(), iso);
      await saveExport(backupFilename(iso), "application/json", json);
      const entries = getAllEntries().length;
      setMsg(`Exported ${entries} entr${entries === 1 ? "y" : "ies"}, ${getActivities().length} activities, and your notes.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Export failed.");
    }
  }

  async function restoreBackup() {
    setError(null); setMsg(null);
    try {
      const res = await DocumentPicker.getDocumentAsync({ type: ["application/json", "*/*"], copyToCacheDirectory: true });
      if (res.canceled) return;
      const text = await readPickedFile(res.assets[0]);
      const parsed = parseBackup(text);
      const hasData = entries.length > 0;
      if (hasData) {
        const ok = await confirmAsync(
          "Restore over existing data?",
          `Account: ${entries.length} hours. Backup: ${parsed.entries.length} hours. Missing values only.`,
        );
        if (!ok) return;
      }
      setBusy(true);
      // Pull first, so "missing" is judged against the server's data too.
      await sync();
      // An empty account takes the backup's activities; otherwise only new ones are added.
      if (parsed.activities.length) {
        const current = getActivities();
        const added = parsed.activities.filter((a) => !current.some((b) => b.index === a.index));
        if (!hasData) setActivities(parsed.activities);
        else if (added.length) setActivities([...current, ...added]);
      }
      const skipFeeling = new Set(getActivities().filter((a) => a.skipFeeling).map((a) => a.index));
      // Import in yielding batches (a 30k-entry backup used to freeze and then crash
      // the app), keeping each entry's source, with one bar across both phases.
      const n = await importEntries(parsed.entries, (done, total) => setProgress({ phase: "import", done, total }), { skipFeeling });
      const m = await importNotes(parsed.notes, true);
      // Push to the server now (in <=500 batches) with a progress bar, instead of
      // leaving it to the silent background push. Unchanged cells were skipped above.
      await push((done, total) => setProgress({ phase: "sync", done, total }));
      setProgress(null);
      setMsg(`Restored: ${n} hour${n === 1 ? "" : "s"}, ${m} note${m === 1 ? "" : "s"}`);
    } catch (e) {
      setProgress(null);
      setError(e instanceof Error ? e.message : "Restore failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <ScreenContainer maxWidth={720}>
      <SafeAreaView style={styles.container} edges={["bottom"]}>
        <ScrollView contentContainerStyle={{ padding: 16 }}>
          <Text style={styles.hint}>
            A full backup is one JSON file with everything: your activities, every logged hour across all
            years, and all day notes. Use it to keep an off-platform copy or to move your data to another
            account. This is separate from "Import data (CSV)", which is for the old WAYDRN spreadsheets.
          </Text>

          <View style={styles.countBox}>
            <Text style={styles.countText}>On this device</Text>
            <Text style={styles.countBig}>{entries.length} hours · {noteCount} notes · {activities.length} activities</Text>
            {entries.length === 0 && (
              <Text style={styles.countWarn}>
                No data here yet. Export from the device that actually holds your history (e.g. the browser
                you imported on), not a fresh install.
              </Text>
            )}
          </View>

          <Text style={styles.label}>Back up</Text>
          <TouchableOpacity style={styles.primaryBtn} onPress={exportBackup} disabled={busy}>
            <Text style={styles.primaryText}>Export all data</Text>
          </TouchableOpacity>

          <Text style={styles.label}>Restore</Text>
          <Text style={styles.hint}>Missing activities, feelings and notes only</Text>
          <TouchableOpacity style={[styles.outlineBtn, busy && styles.disabled]} onPress={restoreBackup} disabled={busy}>
            {busy ? <ActivityIndicator color={c.primary} /> : <Text style={styles.outlineText}>Restore from backup</Text>}
          </TouchableOpacity>

          {progress && (
            <View style={styles.progressWrap}>
              <Text style={styles.progressText}>{progress.phase === "import" ? "Importing" : "Syncing"} {progress.done}/{progress.total}</Text>
              <View style={styles.progressTrack}>
                <View style={[styles.progressFill, { width: `${progress.total ? Math.round((progress.done / progress.total) * 100) : 0}%` }]} />
              </View>
            </View>
          )}

          {error && <Text style={styles.errorText}>{error}</Text>}
          {msg && <View style={styles.resultBox}><Text style={styles.resultText}>{msg}</Text></View>}
        </ScrollView>
      </SafeAreaView>
    </ScreenContainer>
  );
}

const makeStyles = (c: Colors) => StyleSheet.create({
  container: { flex: 1, backgroundColor: c.bg },
  hint: { color: c.textMuted, fontSize: 13, marginBottom: 12, lineHeight: 18 },
  countBox: { backgroundColor: c.surface, borderRadius: 10, padding: 14, marginBottom: 4 },
  countText: { color: c.textMuted, fontSize: 12, fontWeight: "600", textTransform: "uppercase", letterSpacing: 0.5 },
  countBig: { color: c.text, fontSize: 16, fontWeight: "700", marginTop: 4 },
  countWarn: { color: c.danger, fontSize: 13, marginTop: 8, lineHeight: 18 },
  label: { fontSize: 16, fontWeight: "bold", marginTop: 16, marginBottom: 8, color: c.textBody },
  primaryBtn: { backgroundColor: c.primary, paddingVertical: 12, paddingHorizontal: 20, borderRadius: 8, alignItems: "center", justifyContent: "center" },
  primaryText: { color: c.onPrimary, fontSize: 16, fontWeight: "700" },
  outlineBtn: { borderWidth: 1, borderColor: c.primary, paddingVertical: 12, paddingHorizontal: 20, borderRadius: 8, alignItems: "center", justifyContent: "center" },
  outlineText: { color: c.primary, fontSize: 16, fontWeight: "700" },
  disabled: { opacity: 0.6 },
  progressWrap: { marginTop: 16 },
  progressText: { color: c.textMuted, fontSize: 13, marginBottom: 6 },
  progressTrack: { height: 8, borderRadius: 4, backgroundColor: c.track, overflow: "hidden" },
  progressFill: { height: "100%", backgroundColor: c.primary, borderRadius: 4 },
  errorText: { color: c.danger, marginTop: 14, fontSize: 14 },
  resultBox: { marginTop: 16, padding: 14, backgroundColor: c.successSoft, borderRadius: 8 },
  resultText: { color: c.successText, fontSize: 15, fontWeight: "600" },
});
