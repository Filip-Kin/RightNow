// Settings -> Connected apps: external apps that may read a copy of the data,
// sealed to their own key (see lib/grantStore).
import React, { useCallback, useState } from "react";
import { ActivityIndicator, Alert, Platform, ScrollView, StyleSheet, Switch, Text, TextInput, TouchableOpacity, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useFocusEffect } from "expo-router";
import * as Clipboard from "expo-clipboard";
import QRCode from "react-native-qrcode-svg";
import { parseConnectString } from "rightnow-client/grant-crypto";
import { QrScanner } from "@/components/QrScanner";
import { ScreenContainer } from "@/components/ScreenContainer";
import { sync, syncFresh } from "@/lib/entries";
import { addApp, refreshGrants, removeApp, useApps, type ConnectedApp } from "@/lib/grantStore";
import { fieldsLabel, parseStartDate } from "@/lib/grants";
import { useConfig } from "@/lib/config";
import { useTheme, useThemedStyles, type Colors } from "@/lib/theme";

const reasonOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

function confirmRemove(name: string): Promise<boolean> {
  const title = `Remove ${name}`;
  const message = "Data already read stays with the app";
  if (Platform.OS === "web") {
    return Promise.resolve(typeof window !== "undefined" ? window.confirm(`${title}\n\n${message}`) : false);
  }
  return new Promise((resolve) => Alert.alert(title, message, [
    { text: "Cancel", style: "cancel", onPress: () => resolve(false) },
    { text: "Remove", style: "destructive", onPress: () => resolve(true) },
  ]));
}

/** "From YYYY-MM-DD", with a non-breaking space and hyphens so a narrow row
 *  moves it to the next line whole. */
function fromLabel(date: string): string {
  return `From ${date.replace(/-(\d)(?!\d)/g, "-0$1")}`.replace(/ /g, "\u00a0").replace(/-/g, "\u2011");
}

/** The app's name if the text is a connect code, else null. */
function connectName(text: string): string | null {
  try { return parseConnectString(text).name; } catch { return null; }
}

export default function ConnectedApps() {
  const c = useTheme();
  const styles = useThemedStyles(makeStyles);
  const config = useConfig();
  const apps = useApps();

  const [adding, setAdding] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [code, setCode] = useState("");
  const [feeling, setFeeling] = useState(false);
  const [notes, setNotes] = useState(false);
  const [startDate, setStartDate] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [grantCode, setGrantCode] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  function reset() {
    setAdding(false); setScanning(false); setCode(""); setFeeling(false); setNotes(false);
    setStartDate(""); setError(null); setGrantCode(null); setCopied(false);
  }

  // The screen stays mounted in the tab navigator: a shown code must not survive
  // leaving it.
  useFocusEffect(useCallback(() => {
    refreshGrants().then(() => setListError(null)).catch((e) => {
      console.error("[grants] list failed:", reasonOf(e));
      setListError(`Refresh failed: ${reasonOf(e)}`);
    });
    void sync(); // sends anything still waiting, and a history left unfinished
    return reset;
  }, []));

  async function connect() {
    setError(null);
    const fromDate = startDate.trim() ? parseStartDate(startDate) : null;
    if (startDate.trim() && !fromDate) { setError("Start date: not a date"); return; }
    setBusy(true);
    try {
      const made = await addApp(code, { activity: true, feeling, notes, fromDate });
      reset();
      setGrantCode(made);
      void syncFresh(); // sends the history
    } catch (e) {
      console.error("[grants] connect failed:", reasonOf(e));
      setError(`Connection failed: ${reasonOf(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function remove(app: ConnectedApp) {
    if (!(await confirmRemove(app.name))) return;
    try {
      await removeApp(app.id);
      setListError(null);
    } catch (e) {
      console.error("[grants] removal failed:", reasonOf(e));
      setListError(`Removal failed: ${reasonOf(e)}`);
    }
  }

  async function copy(text: string) {
    try {
      await Clipboard.setStringAsync(text);
      setCopied(true);
    } catch (e) {
      console.error("[grants] copy failed:", reasonOf(e));
      setError(`Copy failed: ${reasonOf(e)}`);
    }
  }

  const lastRead = (at: number | null) => at
    ? `Last read ${new Date(at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hour12: !config.hour24 })}`
    : "Never read";
  const sending = (a: ConnectedApp) => {
    const count = a.progress ? ` ${a.progress.done} / ${a.progress.total}` : "";
    if (!a.complete) return `Sending history${count}`;
    return count ? `Sending${count}` : null;
  };
  const failure = (a: ConnectedApp) => {
    if (a.error) return `Sending failed: ${a.error}`;
    if (!a.refused) return null;
    return `Sending failed: ${a.refused.reason} (${a.refused.count} record${a.refused.count === 1 ? "" : "s"})`;
  };
  const name = connectName(code);

  const toggle = (label: string, value: boolean, onChange?: (v: boolean) => void) => (
    <View style={styles.toggleRow}>
      <Text style={styles.itemLabel}>{label}</Text>
      <Switch
        accessibilityLabel={label}
        value={value}
        onValueChange={onChange}
        disabled={!onChange}
        trackColor={{ true: c.primary, false: c.border }}
      />
    </View>
  );

  return (
    <ScreenContainer>
      <SafeAreaView style={styles.safe} edges={["bottom"]}>
        <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
          {grantCode ? (
            <>
              <Text style={styles.heading}>Grant code</Text>
              <Text style={styles.meta}>Shown once</Text>
              <View style={styles.qrBox}>
                <QRCode value={grantCode} size={232} />
              </View>
              <Text selectable style={styles.codeText}>{grantCode}</Text>
              {error ? <Text style={styles.error} accessibilityLiveRegion="polite">{error}</Text> : null}
              <TouchableOpacity style={styles.button} onPress={() => { void copy(grantCode); }}>
                <Text style={styles.buttonText}>{copied ? "Copied" : "Copy"}</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.ghost} onPress={reset}>
                <Text style={styles.ghostText}>Done</Text>
              </TouchableOpacity>
            </>
          ) : adding ? (
            <>
              <Text style={styles.label}>Connect code</Text>
              <TextInput
                accessibilityLabel="Connect code"
                style={styles.input}
                value={code}
                onChangeText={setCode}
                autoCapitalize="none"
                autoCorrect={false}
              />
              {name ? <Text style={styles.meta}>{name}</Text> : null}
              {scanning ? (
                <View style={styles.scanBox}>
                  <QrScanner onScan={(value) => { setCode(value); setScanning(false); }} />
                </View>
              ) : null}
              <TouchableOpacity style={styles.ghost} onPress={() => setScanning((s) => !s)}>
                <Text style={styles.ghostText}>{scanning ? "Close scanner" : "Scan QR"}</Text>
              </TouchableOpacity>

              <Text style={styles.label}>Shared fields</Text>
              {toggle("Activity and sleep", true)}
              {toggle("Feeling", feeling, setFeeling)}
              {toggle("Notes", notes, setNotes)}

              <Text style={styles.label}>Start date (optional)</Text>
              <TextInput
                accessibilityLabel="Start date"
                style={styles.input}
                value={startDate}
                onChangeText={setStartDate}
                placeholder="YYYY-MM-DD"
                placeholderTextColor={c.textFaint}
                autoCorrect={false}
              />
              {error ? <Text style={styles.error} accessibilityLiveRegion="polite">{error}</Text> : null}
              <TouchableOpacity style={[styles.button, (!name || busy) && styles.buttonDisabled]} disabled={!name || busy} onPress={() => { void connect(); }}>
                {busy ? <ActivityIndicator color={c.onPrimary} /> : <Text style={styles.buttonText}>Connect</Text>}
              </TouchableOpacity>
              <TouchableOpacity style={styles.ghost} onPress={reset}>
                <Text style={styles.ghostText}>Cancel</Text>
              </TouchableOpacity>
            </>
          ) : (
            <>
              {listError ? <Text style={styles.error} accessibilityLiveRegion="polite">{listError}</Text> : null}
              {apps.length === 0 ? <Text style={styles.empty}>No connected apps</Text> : null}
              {apps.map((a) => (
                <View key={a.id} style={styles.appRow}>
                  <View style={styles.appText}>
                    <Text style={styles.appName}>{a.name}</Text>
                    <Text style={styles.meta}>{fieldsLabel(a.scope)}{a.scope.fromDate ? ` · ${fromLabel(a.scope.fromDate)}` : ""}</Text>
                    <Text style={styles.meta}>{lastRead(a.lastPullAt)}</Text>
                    {sending(a) ? <Text style={styles.meta}>{sending(a)}</Text> : null}
                    {failure(a) ? <Text style={styles.rowError}>{failure(a)}</Text> : null}
                  </View>
                  <TouchableOpacity accessibilityLabel={`Remove ${a.name}`} onPress={() => { void remove(a); }} hitSlop={10}>
                    <Text style={styles.remove}>Remove</Text>
                  </TouchableOpacity>
                </View>
              ))}
              <TouchableOpacity style={styles.button} onPress={() => setAdding(true)}>
                <Text style={styles.buttonText}>Add app</Text>
              </TouchableOpacity>
            </>
          )}
        </ScrollView>
      </SafeAreaView>
    </ScreenContainer>
  );
}

const makeStyles = (c: Colors) => StyleSheet.create({
  safe: { flex: 1, backgroundColor: c.bg },
  scroll: { padding: 16, paddingBottom: 40 },
  heading: { fontSize: 20, fontWeight: "800", color: c.text },
  label: { fontSize: 16, fontWeight: "bold", marginTop: 16, marginBottom: 8, color: c.textBody },
  itemLabel: { fontSize: 16, color: c.text },
  toggleRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingVertical: 8 },
  input: { height: 48, borderColor: c.border, borderWidth: 1, borderRadius: 10, paddingHorizontal: 14, fontSize: 16, color: c.text, backgroundColor: c.inputBg },
  meta: { fontSize: 13, color: c.textMuted, marginTop: 4 },
  empty: { fontSize: 15, color: c.textMuted, textAlign: "center", paddingVertical: 24 },
  appRow: { flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: c.cardBorder },
  appText: { flex: 1, minWidth: 0 },
  appName: { fontSize: 16, fontWeight: "700", color: c.text },
  remove: { color: c.danger, fontSize: 14, fontWeight: "700" },
  button: { height: 50, backgroundColor: c.primary, borderRadius: 10, alignItems: "center", justifyContent: "center", marginTop: 16 },
  buttonDisabled: { backgroundColor: c.primaryDisabled },
  buttonText: { color: c.onPrimary, fontSize: 16, fontWeight: "700" },
  ghost: { paddingVertical: 12, alignItems: "center" },
  ghostText: { color: c.primary, fontSize: 14, fontWeight: "600" },
  scanBox: { height: 300, borderRadius: 12, borderWidth: 1, borderColor: c.border, overflow: "hidden", marginTop: 10 },
  // QR stays dark-on-white for reliable scanning regardless of theme.
  qrBox: { alignSelf: "center", backgroundColor: "#fff", padding: 16, borderRadius: 12, marginVertical: 16 },
  codeText: { fontFamily: "monospace", fontSize: 13, color: c.text, backgroundColor: c.surface, borderRadius: 10, padding: 12, lineHeight: 20 },
  error: { color: c.danger, fontSize: 14, marginTop: 12, textAlign: "center" },
  rowError: { color: c.danger, fontSize: 13, marginTop: 4 },
});
