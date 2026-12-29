import React, { useCallback, useEffect, useState } from "react";
import { Text, StyleSheet, Button, ScrollView, View, TouchableOpacity, Switch, ActivityIndicator, Alert, Modal } from "react-native";
import { useFocusEffect, useRouter } from "expo-router";
import { useConfig, type ThemePref } from "@/lib/config";
import { SafeAreaView } from "react-native-safe-area-context";
import { Icon } from "@/components/Icon";
import { ScreenContainer } from "@/components/ScreenContainer";
import { scheduleDailyReminder } from "@/lib/notification";
import { applyReminderMode } from "@/lib/reminderMode";
import { logout, useAuth } from "@/lib/auth";
import { fullResync, useSyncStatus, type SyncStatus } from "@/lib/entries";
import { SyncBar } from "@/components/SyncBar";
import { refreshGrants, useApps } from "@/lib/grantStore";
import { isHealthAvailable, openHealthSettings } from "@/lib/health";
import { exportYearPdf, exportYearCsv } from "@/lib/exportYear";
import { syncHealthSleep } from "@/lib/healthSync";
import { sleepSyncStatus } from "@/lib/healthSyncGate";
import { getActivities, activityColor } from "@/lib/activities";
import { useTzStatus, beginManualTrip, resolveTravel, getTravelPreview } from "@/lib/timezone";
import { useTheme, useThemedStyles, type Colors } from "@/lib/theme";

function syncText(s: SyncStatus, lastSyncAt: number, hour24: boolean): string {
  switch (s) {
    case "syncing": return "Syncing…";
    case "ok": return lastSyncAt ? `Synced at ${new Date(lastSyncAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", hour12: !hour24 })}` : "Synced";
    case "offline": return "Offline - will retry when you're back online";
    case "error": return "Not syncing - your session may be invalid. Sign in again.";
    default: return "Not synced yet";
  }
}

const THEME_OPTIONS: { key: ThemePref; label: string }[] = [
  { key: "system", label: "System" },
  { key: "light", label: "Light" },
  { key: "dark", label: "Dark" },
];

function formatHour(hour: number, hour24: boolean): string {
  if (hour24) return `${hour.toString().padStart(2, "0")}:00`;
  const h = hour % 12 || 12;
  return `${h}:00 ${hour < 12 ? "AM" : "PM"}`;
}

export default function Settings() {
  const c = useTheme();
  const styles = useThemedStyles(makeStyles);
  const config = useConfig();
  const { email } = useAuth();
  const syncState = useSyncStatus();
  const { transit } = useTzStatus();
  const router = useRouter();
  const connectedApps = useApps().length;
  useFocusEffect(useCallback(() => {
    refreshGrants().catch((e) => console.error("[grants] list failed:", e instanceof Error ? e.message : e));
  }, []));

  const [hcAvailable, setHcAvailable] = useState<boolean | null>(null);
  const [sleepBusy, setSleepBusy] = useState(false);
  const [sleepMsg, setSleepMsg] = useState<string | null>(null);
  const [sleepModal, setSleepModal] = useState(false);
  const [travelModal, setTravelModal] = useState(false);
  const [exportModal, setExportModal] = useState(false);
  const [exportYearN, setExportYearN] = useState(() => new Date().getFullYear());
  const syncing = syncState.status === "syncing";

  function runFullSync() {
    // Progress publishes to the shared store and is shown by <SyncBar/> below.
    void fullResync().catch(() => {});
  }
  useEffect(() => { isHealthAvailable().then(setHcAvailable).catch(() => setHcAvailable(false)); }, []);

  function setReminderHour(next: number) {
    const hour = (next + 24) % 24;
    config.reminderHour = hour;
    scheduleDailyReminder(hour);
  }

  async function runSleepSync(): Promise<void> {
    setSleepBusy(true);
    setSleepMsg(null);
    const r = await syncHealthSleep(Date.now(), { prompt: true, fullHistory: true });
    setSleepBusy(false);
    if (r.ok) {
      setSleepMsg(r.filled > 0 ? `Filled ${r.filled} sleep hour${r.filled === 1 ? "" : "s"}.` : "No new sleep hours to fill.");
      return;
    }
    config.healthSleepEnabled = false;
    const detail = r.reason === "denied" ? "Sleep access wasn't granted." : (r.reason || "Couldn't read sleep data.");
    setSleepMsg(detail);
    // The in-app request can't always surface Health Connect's grant screen
    // (e.g. once dismissed); offer the system screen so access can be granted there.
    Alert.alert(
      "Sleep auto-fill",
      `${detail}\n\nOpen Health Connect to allow RightNow to read your sleep?`,
      [
        { text: "Not now", style: "cancel" },
        { text: "Open Health Connect", onPress: () => { void openHealthSettings(); } },
      ],
    );
  }

  function toggleSleep(next: boolean) {
    setSleepMsg(null);
    if (!next) {
      config.healthSleepEnabled = false;
      return;
    }
    // Enable, then prove the Health Connect path works on this device before
    // leaving it on. runSleepSync() flips the flag back off on any failure, so a
    // refused/unavailable permission never leaves the feature half-enabled.
    config.healthSleepEnabled = true;
    void runSleepSync();
  }

  const reminderMode: "off" | "daily" | "hourly" =
    config.hourlyReminderEnabled ? "hourly" : config.dailyReminderEnabled ? "daily" : "off";

  async function setReminderMode(m: "off" | "daily" | "hourly") {
    await applyReminderMode(m);
  }

  return (
    <ScreenContainer>
    <SafeAreaView style={styles.container} edges={["top"]}>
    <ScrollView contentContainerStyle={styles.scroll}>
      <Text style={styles.heading}>Settings</Text>

      <View style={styles.syncBar}>
        <View style={styles.syncDot}>
          <View style={[styles.dot, { backgroundColor: syncState.status === "ok" ? c.successText : syncState.status === "error" ? c.danger : c.textFaint }]} />
        </View>
        <Text style={styles.syncText} numberOfLines={2}>{syncText(syncState.status, syncState.lastSyncAt, config.hour24)}</Text>
        <TouchableOpacity
          style={[styles.syncBtn, syncing && styles.disabled]}
          disabled={syncing}
          onPress={runFullSync}
        >
          {syncing ? <ActivityIndicator color={c.onPrimary} /> : <Text style={styles.syncBtnText}>Sync now</Text>}
        </TouchableOpacity>
      </View>
      {syncing && (
        <View style={styles.syncProgress}>
          <SyncBar />
        </View>
      )}

      <Text style={styles.label}>Reminders</Text>
      <View style={styles.segment}>
        {([["off", "Off"], ["daily", "Daily"], ["hourly", "Hourly"]] as const).map(([k, lbl]) => (
          <TouchableOpacity
            key={k}
            style={[styles.segItem, reminderMode === k && styles.segItemActive]}
            onPress={() => { void setReminderMode(k); }}
          >
            <Text style={[styles.segText, reminderMode === k && styles.segTextActive]}>{lbl}</Text>
          </TouchableOpacity>
        ))}
      </View>
      {reminderMode === "daily" ? (
        <View style={[styles.rowBetween, { marginTop: 14 }]}>
          <Text style={styles.itemLabel}>Reminder time</Text>
          <View style={styles.row}>
            <TouchableOpacity style={styles.stepper} onPress={() => setReminderHour(config.reminderHour - 1)}>
              <Text style={styles.stepperText}>-</Text>
            </TouchableOpacity>
            <Text style={styles.reminderValue}>{formatHour(config.reminderHour, config.hour24)}</Text>
            <TouchableOpacity style={styles.stepper} onPress={() => setReminderHour(config.reminderHour + 1)}>
              <Text style={styles.stepperText}>+</Text>
            </TouchableOpacity>
          </View>
        </View>
      ) : reminderMode === "hourly" ? (
        <Text style={[styles.sleepDesc, { marginTop: 12 }]}>A nudge at the end of each hour to log the current hour, escalating to "the last N hours" until you catch up.</Text>
      ) : (
        <Text style={[styles.sleepDesc, { marginTop: 12 }]}>No reminders. You can still log anytime.</Text>
      )}

      {hcAvailable ? (
        <TouchableOpacity style={styles.navItem} onPress={() => setSleepModal(true)}>
          <Icon name="bedtime" style={{ color: c.textBody }} />
          <Text style={styles.navText}>Sleep auto-fill</Text>
          <Text style={styles.navStatus}>{config.healthSleepEnabled ? "On" : "Off"}</Text>
          <Icon name="chevron-right" style={{ color: c.textFaint }} />
        </TouchableOpacity>
      ) : null}

      <Text style={styles.label}>Appearance</Text>
      <View style={styles.segment}>
        {THEME_OPTIONS.map((o) => (
          <TouchableOpacity
            key={o.key}
            style={[styles.segItem, config.theme === o.key && styles.segItemActive]}
            onPress={() => { config.theme = o.key; }}
          >
            <Text style={[styles.segText, config.theme === o.key && styles.segTextActive]}>{o.label}</Text>
          </TouchableOpacity>
        ))}
      </View>
      <Text style={styles.label}>Time format</Text>
      <View style={styles.segment}>
        {[
          { value: false, label: "12-hour" },
          { value: true, label: "24-hour" },
        ].map((o) => (
          <TouchableOpacity
            key={o.label}
            style={[styles.segItem, config.hour24 === o.value && styles.segItemActive]}
            onPress={() => { config.hour24 = o.value; }}
          >
            <Text style={[styles.segText, config.hour24 === o.value && styles.segTextActive]}>{o.label}</Text>
          </TouchableOpacity>
        ))}
      </View>

      <Text style={styles.label}>Travel &amp; timezone</Text>
      <View style={styles.row}>
        <Text style={[styles.navText, { flex: 1 }]}>Handle timezone changes</Text>
        <Switch
          value={config.timezoneHandlingEnabled}
          onValueChange={(v) => { config.timezoneHandlingEnabled = v; }}
          trackColor={{ true: c.primary, false: c.border }}
        />
      </View>
      <Text style={styles.hint}>
        Keeps your timeline in local time. Adjusts for daylight saving automatically and, when you
        fly, fits your travel hours onto the grid instead of leaving a gap.
      </Text>
      <TouchableOpacity style={styles.navItem} onPress={() => setTravelModal(true)}>
        <Icon name="flight" style={{ color: c.textBody }} />
        <Text style={styles.navText}>Travel mode</Text>
        <Text style={styles.navStatus}>{transit ? "On" : "Off"}</Text>
        <Icon name="chevron-right" style={{ color: c.textFaint }} />
      </TouchableOpacity>

      <Text style={styles.label}>Data</Text>
      <TouchableOpacity style={styles.navItem} onPress={() => router.push("/activities")}>
        <Icon name="category" style={{ color: c.textBody }} />
        <Text style={styles.navText}>Edit activities</Text>
        <Icon name="chevron-right" style={{ color: c.textFaint }} />
      </TouchableOpacity>
      <TouchableOpacity style={styles.navItem} onPress={() => router.push("/import")}>
        <Icon name="upload-file" style={{ color: c.textBody }} />
        <Text style={styles.navText}>Import data (CSV)</Text>
        <Icon name="chevron-right" style={{ color: c.textFaint }} />
      </TouchableOpacity>
      <TouchableOpacity style={styles.navItem} onPress={() => { setExportYearN(new Date().getFullYear()); setExportModal(true); }}>
        <Icon name="file-download" style={{ color: c.textBody }} />
        <Text style={styles.navText}>Export a year (PDF / CSV)</Text>
        <Icon name="chevron-right" style={{ color: c.textFaint }} />
      </TouchableOpacity>
      <TouchableOpacity style={styles.navItem} onPress={() => router.push("/backup")}>
        <Icon name="backup" style={{ color: c.textBody }} />
        <Text style={styles.navText}>Backup &amp; restore (all data)</Text>
        <Icon name="chevron-right" style={{ color: c.textFaint }} />
      </TouchableOpacity>

      <TouchableOpacity style={styles.navItem} onPress={() => router.push("/connected-apps")}>
        <Icon name="hub" style={{ color: c.textBody }} />
        <Text style={styles.navText}>Connected apps</Text>
        <Text style={styles.navStatus}>{connectedApps}</Text>
        <Icon name="chevron-right" style={{ color: c.textFaint }} />
      </TouchableOpacity>

      <Text style={styles.label}>Account &amp; devices</Text>
      <TouchableOpacity style={styles.navItem} onPress={() => router.push("/account")}>
        <Icon name="lock" style={{ color: c.textBody }} />
        <Text style={styles.navText}>Email &amp; password backup</Text>
        <Icon name="chevron-right" style={{ color: c.textFaint }} />
      </TouchableOpacity>
      <TouchableOpacity style={styles.navItem} onPress={() => router.push("/link")}>
        <Icon name="qr-code-2" style={{ color: c.textBody }} />
        <Text style={styles.navText}>Link a device</Text>
        <Icon name="chevron-right" style={{ color: c.textFaint }} />
      </TouchableOpacity>

      <TouchableOpacity style={styles.navItem} onPress={() => router.push("/privacy")}>
        <Icon name="privacy-tip" style={{ color: c.textBody }} />
        <Text style={styles.navText}>Privacy policy</Text>
        <Icon name="chevron-right" style={{ color: c.textFaint }} />
      </TouchableOpacity>

      <TouchableOpacity style={styles.navItem} onPress={() => router.push("/delete-data")}>
        <Icon name="delete" style={{ color: c.danger }} />
        <Text style={[styles.navText, { color: c.danger }]}>Delete data or account</Text>
        <Icon name="chevron-right" style={{ color: c.textFaint }} />
      </TouchableOpacity>

      <View style={styles.spacer} />
      <View style={styles.account}>
        {email ? <Text style={styles.accountText}>Signed in as {email}</Text> : null}
        <Button title={"Log Out"} color={c.danger} onPress={() => { logout(); }} />
      </View>

      <Modal visible={sleepModal} transparent animationType="fade" onRequestClose={() => setSleepModal(false)}>
        <View style={styles.sleepBackdrop}>
          <View style={styles.sleepCard}>
            <Text style={styles.sleepTitle}>Sleep auto-fill</Text>
            <View style={styles.sleepRow}>
              <Text style={styles.sleepDesc}>
                Mark unlogged hours as sleep from Health Connect. Never overwrites a manual entry.
              </Text>
              <Switch
                value={config.healthSleepEnabled}
                onValueChange={toggleSleep}
                trackColor={{ true: c.primary, false: c.border }}
              />
            </View>
            {config.healthSleepEnabled ? (
              <>
                <View style={styles.sleepActions}>
                  <TouchableOpacity
                    style={[styles.syncBtn, sleepBusy && styles.disabled]}
                    disabled={sleepBusy}
                    onPress={() => { void runSleepSync(); }}
                  >
                    <Text style={styles.syncBtnText}>Sync sleep now</Text>
                  </TouchableOpacity>
                  {sleepBusy ? <ActivityIndicator color={c.primary} /> : null}
                </View>
                <Text style={styles.sleepMsg}>{sleepSyncStatus(config, config.hour24, Date.now())}</Text>
                {sleepMsg ? <Text style={styles.sleepMsg}>{sleepMsg}</Text> : null}
              </>
            ) : null}
            <TouchableOpacity style={styles.sleepDone} onPress={() => setSleepModal(false)}>
              <Text style={styles.sleepDoneText}>Done</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      <Modal visible={travelModal} transparent animationType="fade" onRequestClose={() => setTravelModal(false)}>
        <View style={styles.sleepBackdrop}>
          <View style={styles.sleepCard}>
            {transit ? (
              <>
                <Text style={styles.sleepTitle}>You're traveling</Text>
                <Text style={styles.sleepDesc}>
                  Keep logging as normal - the app works as usual. When you arrive, end travel mode and
                  the hours you logged in transit get fitted onto your grid in your new local time.
                </Text>
                {(() => {
                  const p = getTravelPreview();
                  if (!p) return null;
                  const blocks = (n: number, color: string) => {
                    const cap = 12;
                    const shown = Math.min(n, cap);
                    return (
                      <View style={styles.travelBlocks}>
                        {Array.from({ length: shown }).map((_, i) => (
                          <View key={i} style={[styles.travelBlock, { backgroundColor: color }]} />
                        ))}
                        {n > cap ? <Text style={styles.travelMore}>+{n - cap}</Text> : null}
                        {n === 0 ? <Text style={styles.travelMore}>none yet</Text> : null}
                      </View>
                    );
                  };
                  return (
                    <View style={styles.travelPreview}>
                      <Text style={styles.travelPreviewLabel}>
                        {p.mode === "compress"
                          ? `Flying west: your ${p.logged} travel hours will compress into ${p.fitted} grid hour${p.fitted === 1 ? "" : "s"}.`
                          : p.mode === "expand"
                            ? `Flying east: your ${p.logged} travel hours will stretch into ${p.fitted} grid hours.`
                            : `Your ${p.logged} travel hour${p.logged === 1 ? "" : "s"} fit as-is so far. Cross a timezone and this updates.`}
                      </Text>
                      <View style={styles.travelRow}>
                        <Text style={styles.travelRowLabel}>Logged</Text>
                        {blocks(p.logged, c.textMuted)}
                      </View>
                      <Text style={styles.travelThen}>then fitted to your grid:</Text>
                      <View style={styles.travelRow}>
                        <Text style={styles.travelRowLabel}>Grid</Text>
                        {blocks(p.fitted, c.primary)}
                      </View>
                    </View>
                  );
                })()}
                <TouchableOpacity
                  style={styles.sleepDone}
                  onPress={() => { void resolveTravel("landed"); setTravelModal(false); }}
                >
                  <Text style={styles.sleepDoneText}>End travel & fit my hours</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.travelGhost} onPress={() => setTravelModal(false)}>
                  <Text style={styles.travelGhostText}>Keep traveling</Text>
                </TouchableOpacity>
              </>
            ) : (
              <>
                <Text style={styles.sleepTitle}>Travel mode</Text>
                <Text style={styles.sleepDesc}>
                  RightNow keeps your timeline in your local time. Turn this on before you cross
                  timezones, then keep logging as normal during the trip - the app works as usual.
                </Text>
                <Text style={styles.sleepDesc}>
                  When you arrive, come back here and end travel mode. We fit the hours you logged in
                  transit onto your new local timeline instead of leaving a gap: compressing them if
                  you flew west, stretching them if you flew east.
                </Text>
                <TouchableOpacity style={styles.sleepDone} onPress={() => { void beginManualTrip(); }}>
                  <Text style={styles.sleepDoneText}>Start travel mode</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.travelGhost} onPress={() => setTravelModal(false)}>
                  <Text style={styles.travelGhostText}>Not now</Text>
                </TouchableOpacity>
              </>
            )}
          </View>
        </View>
      </Modal>

      <Modal visible={exportModal} transparent animationType="fade" onRequestClose={() => setExportModal(false)}>
        <View style={styles.sleepBackdrop}>
          <View style={styles.sleepCard}>
            <Text style={styles.sleepTitle}>Export a year</Text>
            <View style={styles.rowBetween}>
              <Text style={styles.itemLabel}>Year</Text>
              <View style={styles.row}>
                <TouchableOpacity style={styles.stepper} onPress={() => setExportYearN((y) => y - 1)}>
                  <Text style={styles.stepperText}>-</Text>
                </TouchableOpacity>
                <Text style={styles.reminderValue}>{exportYearN}</Text>
                <TouchableOpacity style={styles.stepper} onPress={() => setExportYearN((y) => Math.min(new Date().getFullYear(), y + 1))}>
                  <Text style={styles.stepperText}>+</Text>
                </TouchableOpacity>
              </View>
            </View>
            <Text style={styles.sleepSub}>PDF has activities (page 1) and feelings (page 2). CSV is one metric and re-imports cleanly.</Text>
            <View style={styles.exportBtns}>
              <TouchableOpacity style={styles.syncBtn} onPress={() => { void exportYearPdf(exportYearN); }}>
                <Text style={styles.syncBtnText}>PDF</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.syncBtn} onPress={() => { void exportYearCsv(exportYearN, "activity"); }}>
                <Text style={styles.syncBtnText}>CSV · activities</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.syncBtn} onPress={() => { void exportYearCsv(exportYearN, "feeling"); }}>
                <Text style={styles.syncBtnText}>CSV · feelings</Text>
              </TouchableOpacity>
            </View>
            <TouchableOpacity style={styles.sleepDone} onPress={() => setExportModal(false)}>
              <Text style={styles.sleepDoneText}>Done</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    </ScrollView>
    </SafeAreaView>
    </ScreenContainer>
  );
}

const makeStyles = (c: Colors) => StyleSheet.create({
  container: { flex: 1, backgroundColor: c.bg },
  scroll: { padding: 16, paddingBottom: 40 },
  heading: { fontSize: 28, fontWeight: "800", marginBottom: 16, color: c.text },
  syncBar: { flexDirection: "row", alignItems: "center", gap: 10, backgroundColor: c.surface, borderRadius: 10, padding: 12 },
  syncDot: { width: 14, alignItems: "center" },
  dot: { width: 10, height: 10, borderRadius: 5 },
  syncText: { flex: 1, fontSize: 13, color: c.textBody, lineHeight: 17 },
  syncBtn: { borderWidth: 1, borderColor: c.primary, borderRadius: 8, paddingVertical: 6, paddingHorizontal: 12, minWidth: 84, alignItems: "center" },
  syncProgress: { marginTop: 8, gap: 6 },
  syncProgressTrack: { height: 6, borderRadius: 3, backgroundColor: c.surface2, overflow: "hidden" },
  syncProgressFill: { height: 6, borderRadius: 3, backgroundColor: c.primary },
  syncProgressText: { fontSize: 12, color: c.textMuted },
  syncBtnText: { color: c.primary, fontWeight: "700", fontSize: 13 },
  disabled: { opacity: 0.5 },
  segment: { flexDirection: "row", borderWidth: 1, borderColor: c.border, borderRadius: 8, overflow: "hidden", alignSelf: "flex-start" },
  segItem: { paddingVertical: 8, paddingHorizontal: 18, backgroundColor: c.card },
  segItemActive: { backgroundColor: c.primary },
  segText: { fontSize: 14, fontWeight: "600", color: c.textBody },
  segTextActive: { color: c.onPrimary },
  label: { fontSize: 16, fontWeight: "bold", marginTop: 20, marginBottom: 8, color: c.textBody },
  hint: { fontSize: 12, color: c.textMuted, lineHeight: 17, marginTop: 6, marginBottom: 4 },
  row: { flexDirection: "row", alignItems: "center", gap: 16 },
  stepper: { width: 44, height: 44, borderRadius: 22, backgroundColor: c.primary, alignItems: "center", justifyContent: "center" },
  stepperText: { color: c.onPrimary, fontSize: 24, fontWeight: "700", lineHeight: 26 },
  reminderValue: { fontSize: 18, fontWeight: "600", color: c.text, minWidth: 90, textAlign: "center" },
  sleepRow: { flexDirection: "row", alignItems: "center", gap: 12 },
  sleepDesc: { flex: 1, fontSize: 13, color: c.textBody, lineHeight: 18 },
  sleepSub: { fontSize: 14, fontWeight: "600", color: c.textBody, marginTop: 14, marginBottom: 8 },
  chipsWrap: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  chip: { flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 6, paddingHorizontal: 12, borderRadius: 16, borderWidth: 1, borderColor: c.border, backgroundColor: c.card },
  chipActive: { borderColor: c.primary, backgroundColor: c.surface },
  chipDot: { width: 10, height: 10, borderRadius: 5 },
  chipText: { fontSize: 13, color: c.textBody },
  chipTextActive: { color: c.text, fontWeight: "700" },
  sleepActions: { flexDirection: "row", alignItems: "center", gap: 12, marginTop: 14 },
  sleepMsg: { fontSize: 13, color: c.textMuted, marginTop: 10 },
  navItem: { flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: c.cardBorder },
  navText: { flex: 1, fontSize: 16, color: c.text },
  navStatus: { fontSize: 14, color: c.textMuted },
  rowBetween: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  itemLabel: { fontSize: 16, color: c.text },
  exportBtns: { flexDirection: "row", flexWrap: "wrap", gap: 10, marginTop: 14 },
  sleepBackdrop: { flex: 1, backgroundColor: c.backdrop, justifyContent: "center", padding: 24 },
  sleepCard: { backgroundColor: c.card, borderRadius: 14, padding: 20 },
  sleepTitle: { fontSize: 20, fontWeight: "800", color: c.text, marginBottom: 12 },
  sleepDone: { marginTop: 18, alignSelf: "flex-end", paddingVertical: 8, paddingHorizontal: 18, borderRadius: 8, backgroundColor: c.primary },
  sleepDoneText: { color: c.onPrimary, fontWeight: "700", fontSize: 15 },
  travelPreview: { marginTop: 16, padding: 14, borderRadius: 10, backgroundColor: c.bg, borderWidth: 1, borderColor: c.cardBorder },
  travelPreviewLabel: { fontSize: 13, color: c.text, fontWeight: "600", marginBottom: 12, lineHeight: 18 },
  travelRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  travelRowLabel: { width: 44, fontSize: 12, color: c.textMuted },
  travelBlocks: { flex: 1, flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 4 },
  travelBlock: { width: 12, height: 18, borderRadius: 3 },
  travelMore: { fontSize: 12, color: c.textMuted, marginLeft: 2 },
  travelThen: { fontSize: 12, color: c.textMuted, marginVertical: 6, marginLeft: 44 },
  travelGhost: { marginTop: 6, alignSelf: "center", padding: 10 },
  travelGhostText: { color: c.textMuted, fontSize: 14, fontWeight: "600" },
  spacer: { height: 28 },
  account: { marginTop: 28, paddingTop: 24, borderTopWidth: 1, borderTopColor: c.cardBorder },
  accountText: { fontSize: 14, color: c.textMuted, marginBottom: 8 },
});
