import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  Icon,
  Modal,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
  copyText,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { z } from "zod";
import {
  RETENTION_CHOICES,
  archivedRpc,
  deleteManyRpc,
  deleteOneRpc,
  emptyTrashRpc,
  purgeSettings,
  restoreTrashRpc,
  runNowRpc,
  statusRpc,
  trashRpc,
  type RunSummary,
} from "../shared/purge";

type Status = z.infer<typeof statusRpc.output>;
type Archived = z.infer<typeof archivedRpc.output>;
type ArchivedThread = Archived["threads"][number];
type TrashEntry = z.infer<typeof trashRpc.output>["entries"][number];
type ArchivedFilter = "all" | "due" | "upcoming" | "kept";
type SortMode = "oldest" | "next" | "newest";
type ConfirmState = { kind: "all" } | { kind: "one"; id: string; label: string } | { kind: "bulk"; ids: string[] } | { kind: "emptyTrash" } | null;

const POLL_MS = 30_000;
// Real installs hold hundreds of archived threads (seen: 351); show them all up to a sane cap.
const ARCHIVED_LIMIT = 500;
const TTL_CHOICES = [
  { label: "Never", value: "0" },
  { label: "7 days", value: "7" },
  { label: "30 days", value: "30" },
  { label: "90 days", value: "90" },
  { label: "180 days", value: "180" },
  { label: "1 year", value: "365" },
];
const MAX_PER_RUN_CHOICES = [
  { label: "Unlimited", value: "0" },
  { label: "10 per run", value: "10" },
  { label: "25 per run", value: "25" },
  { label: "50 per run", value: "50" },
  { label: "100 per run", value: "100" },
  { label: "250 per run", value: "250" },
];

const PROVIDER_LABELS: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  pi: "Pi",
  omp: "OMP",
  muse: "Muse",
  antigravity: "Antigravity",
  other: "Other",
};

function providerLabel(provider: string): string {
  return PROVIDER_LABELS[provider] ?? provider;
}

function fmtDate(iso: string): string {
  return new Date(iso).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
}

function fmtMB(bytes: number): string {
  return `${(bytes / 1048576).toFixed(bytes >= 10 * 1048576 ? 0 : 1)} MB`;
}

function remainingLabel(ms: number): string {
  if (ms <= 0) return "due now";
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** Hero-sized countdown: "3d 4h 12m". */
function longRemaining(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  if (days > 0) return `${days}d ${hours}h ${mins}m`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function threadLabel(t: ArchivedThread): string {
  return t.title ?? `${providerLabel(t.provider ?? "other")} · ${t.id.slice(0, 8)}`;
}

function bucketOf(t: ArchivedThread): Exclude<ArchivedFilter, "all"> {
  if (!t.providerEnabled || t.pinned) return "kept";
  return t.due ? "due" : "upcoming";
}

function countsText(run: RunSummary): string {
  const bits = [`${run.deletedThreads} threads`, `${run.deletedTranscriptFiles} transcript files`];
  if (run.freedBytes) bits.push(fmtMB(run.freedBytes));
  if (run.expiredTrashEntries) bits.push(`${run.expiredTrashEntries} trash expired`);
  if (run.skippedThreads) bits.push(`${run.skippedThreads} skipped (provider off)`);
  if (run.pinnedThreads) bits.push(`${run.pinnedThreads} pinned kept`);
  if (run.deferredThreads) bits.push(`${run.deferredThreads} deferred`);
  if (run.failures) bits.push(`${run.failures} failed`);
  return bits.join(", ");
}

function describe(run: RunSummary | null): string {
  if (!run) return "Not run yet";
  const when = new Date(run.at).toLocaleString();
  return run.error ? `${when}: ${run.error}` : `${when}: ${countsText(run)}`;
}

export function SettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(purgeSettings);
  const getStatus = useRpc(statusRpc);
  const getArchived = useRpc(archivedRpc);
  const getTrash = useRpc(trashRpc);
  const runNow = useRpc(runNowRpc);
  const deleteOne = useRpc(deleteOneRpc);
  const deleteMany = useRpc(deleteManyRpc);
  const restoreEntry = useRpc(restoreTrashRpc);
  const emptyTrash = useRpc(emptyTrashRpc);
  const toast = useToast();
  const [status, setStatus] = useState<Status | null>(null);
  const [archived, setArchived] = useState<Archived | null>(null);
  const [trashEntries, setTrashEntries] = useState<TrashEntry[] | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ArchivedFilter>("all");
  const [sort, setSort] = useState<SortMode>("oldest");
  const [confirm, setConfirm] = useState<ConfirmState>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  const refresh = useCallback(() => {
    const failed = (e: unknown) => setError(String(e));
    void getStatus({}).then(setStatus, failed);
    void getArchived({}).then((r) => {
      setArchived(r);
      setSelectedIds((prev) => prev.filter((id) => r.threads.some((t) => t.id === id)));
    }, failed);
    void getTrash({}).then((r) => setTrashEntries(r.entries), failed);
  }, [getStatus, getArchived, getTrash]);

  const revision = settings.status === "ready" ? settings.revision : null;
  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, POLL_MS);
    return () => clearInterval(timer);
  }, [refresh, revision]);

  if (settings.status !== "ready") {
    const message = settings.status === "loading" ? "Loading…" : settings.error;
    return (
      <View style={{ padding: 16 }}>
        <Text style={{ color: theme.colors.foregroundMuted }}>{message}</Text>
      </View>
    );
  }

  const c = theme.colors;
  const values = settings.values;
  const update = (patch: Partial<typeof values>) => void settings.save({ ...values, ...patch }, settings.revision);
  const hours = String(values.retentionHours);
  const retentionOptions: { label: string; value: string }[] = RETENTION_CHOICES.map((choice) => ({ label: choice.label, value: String(choice.hours) }));
  if (!retentionOptions.some((o) => o.value === hours)) retentionOptions.push({ label: `${hours} hours`, value: hours });
  const ttlOptions = TTL_CHOICES.some((o) => o.value === String(values.trashTtlDays)) ? TTL_CHOICES : [...TTL_CHOICES, { label: `${values.trashTtlDays} days`, value: String(values.trashTtlDays) }];
  const maxOptions = MAX_PER_RUN_CHOICES.some((o) => o.value === String(values.maxPerRun))
    ? MAX_PER_RUN_CHOICES
    : [...MAX_PER_RUN_CHOICES, { label: `${values.maxPerRun} per run`, value: String(values.maxPerRun) }];
  const cutoff = new Date(Date.now() - values.retentionHours * 3_600_000).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
  const retentionMs = values.retentionHours * 3_600_000;

  const threads = archived?.threads ?? [];
  const totalArchived = archived?.totalArchived ?? status?.archivedThreads ?? 0;
  const totalDue = archived?.totalDue ?? status?.dueThreads ?? 0;
  const nextUp = threads.filter((t) => !t.due && t.providerEnabled && !t.pinned).sort((a, b) => a.remainingMs - b.remainingMs)[0] ?? null;
  const keptCount = threads.filter((t) => !t.providerEnabled || t.pinned).length;
  const enabledProviders = (status?.providers ?? []).filter((p) => !values.disabledProviders.includes(p.provider)).length;

  const needle = query.trim().toLowerCase();
  const visible = threads
    .filter((t) => (filter === "all" ? true : bucketOf(t) === filter) && (!needle || `${t.title ?? ""} ${t.provider ?? ""} ${t.id}`.toLowerCase().includes(needle)))
    .sort((a, b) =>
      sort === "next" ? a.dueAt.localeCompare(b.dueAt) : sort === "newest" ? b.archivedAt.localeCompare(a.archivedAt) : a.archivedAt.localeCompare(b.archivedAt),
    );

  const toggleProvider = (provider: string, enabled: boolean) =>
    update({ disabledProviders: enabled ? values.disabledProviders.filter((p) => p !== provider) : [...values.disabledProviders, provider] });
  const togglePin = (t: ArchivedThread) =>
    update({ pinnedIds: t.pinned ? values.pinnedIds.filter((id) => id !== t.id) : [...values.pinnedIds, t.id] });
  const validSelected = selectedIds.filter((id) => threads.some((t) => t.id === id));
  const toggleSelect = (id: string) =>
    setSelectedIds((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      if (prev.length >= 1000) {
        toast.error("Select up to 1000 threads at a time");
        return prev;
      }
      return [...prev, id];
    });
  const pinSelected = async () => {
    const ok = await settings.save({ ...values, pinnedIds: [...new Set([...values.pinnedIds, ...validSelected])] }, settings.revision);
    if (ok) {
      toast.show(`Pinned ${validSelected.length} thread${validSelected.length === 1 ? "" : "s"}`);
      setSelectedIds([]);
    } else {
      toast.error("Couldn't save pins — try again");
    }
  };
  const doDeleteMany = (ids: string[]) => {
    setRunning(true);
    setError(null);
    deleteMany({ ids })
      .then((summary) => {
        reportSummary(summary);
        setSelectedIds([]);
        refresh();
      }, (e: unknown) => setError(String(e)))
      .finally(() => setRunning(false));
  };

  const reportSummary = (summary: RunSummary) => {
    if (summary.error) toast.error(summary.error);
    else if (summary.failures) toast.error(`Deleted ${summary.deletedThreads} thread${summary.deletedThreads === 1 ? "" : "s"}, ${summary.failures} failed`);
    else toast.show(`Deleted ${summary.deletedThreads} thread${summary.deletedThreads === 1 ? "" : "s"}${summary.skippedThreads ? `, ${summary.skippedThreads} skipped (provider off)` : ""}`);
  };

  const doRunNow = () => {
    setRunning(true);
    setError(null);
    runNow({})
      .then((summary) => {
        reportSummary(summary);
        refresh();
      }, (e: unknown) => setError(String(e)))
      .finally(() => setRunning(false));
  };

  const doDeleteOne = (id: string) => {
    setRunning(true);
    setError(null);
    deleteOne({ id })
      .then((summary) => {
        reportSummary(summary);
        refresh();
      }, (e: unknown) => setError(String(e)))
      .finally(() => setRunning(false));
  };

  const doRestore = (entry: TrashEntry) => {
    restoreEntry({ entryId: entry.entryId }).then(
      (r) => {
        if (r.ok) toast.show(`Restored ${entry.title ?? entry.agentId.slice(0, 8)}`);
        else toast.error(r.message ?? "Restore failed");
        refresh();
      },
      (e: unknown) => setError(String(e)),
    );
  };

  const executeConfirm = () => {
    const pending = confirm;
    setConfirm(null);
    if (!pending) return;
    if (pending.kind === "all") doRunNow();
    else if (pending.kind === "bulk") doDeleteMany(pending.ids);
    else if (pending.kind === "one") doDeleteOne(pending.id);
    else
      void emptyTrash({}).then((r) => {
        toast.show(`Trash emptied (${r.removedEntries} entries, ${fmtMB(r.freedBytes)} freed)`);
        refresh();
      }, (e: unknown) => setError(String(e)));
  };

  const copyReport = () => {
    const text = visible
      .map((t) => `${threadLabel(t)} | ${providerLabel(t.provider ?? "other")} | archived ${fmtDate(t.archivedAt)} | ${bucketOf(t) === "kept" ? "kept" : t.due ? "due now" : `deletes ${fmtDate(t.dueAt)}`}`)
      .join("\n");
    void copyText(text).then(() => toast.show(`Copied ${visible.length} threads`), (e: unknown) => toast.error(String(e)));
  };

  const heroColor = totalDue > 0 ? c.statusDanger : c.foreground;
  const heroBig = !archived ? "…" : totalDue > 0 ? "Due now" : nextUp ? longRemaining(nextUp.remainingMs) : "Nothing pending";
  const heroSub = !archived
    ? "Loading archived threads…"
    : totalDue > 0
      ? `${totalDue} archived thread${totalDue === 1 ? "" : "s"} ready to delete${values.enabled ? "" : " · automatic deletion is off"}`
      : nextUp
        ? `${threadLabel(nextUp)} · ${providerLabel(nextUp.provider ?? "other")} · deletes ${fmtDate(nextUp.dueAt)}`
        : totalArchived === 0
          ? "Archive a thread and its deletion countdown will appear here."
          : "Everything archived is kept (provider off or pinned) or already counted below.";

  const tile = (value: string, label: string, valueColor = c.foreground) => (
    <View style={{ flex: 1, backgroundColor: c.surface1, borderColor: c.border, borderWidth: 1, borderRadius: 12, paddingVertical: 12, paddingHorizontal: 10, alignItems: "center" }}>
      <Text style={{ color: valueColor, fontSize: 22, fontWeight: "700" }}>{value}</Text>
      <Text style={{ color: c.foregroundMuted, fontSize: 10, fontWeight: "600", letterSpacing: 0.8, marginTop: 2 }}>{label}</Text>
    </View>
  );

  const chip = (label: string, active: boolean, onPress: () => void) => (
    <Pressable
      key={label}
      accessibilityRole="button"
      onPress={onPress}
      style={{
        backgroundColor: active ? c.accent : c.surface2,
        borderRadius: 999,
        paddingVertical: 5,
        paddingHorizontal: 11,
      }}
    >
      <Text style={{ color: active ? c.accentForeground : c.foregroundMuted, fontSize: 12, fontWeight: "700" }}>{label}</Text>
    </Pressable>
  );

  const archivedRow = (t: ArchivedThread, first: boolean) => {
    const kept = !t.providerEnabled || t.pinned;
    const stateColor = kept ? c.border : t.due ? c.statusDanger : c.accent;
    const threadRetentionMs = (values.providerRetention[t.provider ?? "other"] ?? values.retentionHours) * 3_600_000;
    const elapsed = Math.min(1, Math.max(0, 1 - t.remainingMs / threadRetentionMs));
    const rightMain = t.pinned ? "Pinned" : !t.providerEnabled ? "Kept" : t.due ? "Due now" : remainingLabel(t.remainingMs);
    const rightSub = t.pinned ? "never deletes" : !t.providerEnabled ? "provider off" : fmtDate(t.dueAt);
    return (
      <View
        key={t.id}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          paddingVertical: 12,
          paddingHorizontal: 14,
          borderTopWidth: first ? 0 : 1,
          borderTopColor: c.border,
          backgroundColor: validSelected.includes(t.id) ? c.surface2 : undefined,
        }}
      >
        <Pressable
          accessibilityRole="checkbox"
          accessibilityState={{ checked: validSelected.includes(t.id) }}
          accessibilityLabel={validSelected.includes(t.id) ? "Deselect thread" : "Select thread"}
          onPress={() => toggleSelect(t.id)}
          style={{
            width: 22,
            height: 22,
            borderRadius: 6,
            borderWidth: 2,
            borderColor: validSelected.includes(t.id) ? c.accent : c.border,
            backgroundColor: validSelected.includes(t.id) ? c.accent : "transparent",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {validSelected.includes(t.id) && <Icon name="Check" size={13} color={c.accentForeground} />}
        </Pressable>
        <View style={{ width: 4, alignSelf: "stretch", borderRadius: 2, backgroundColor: stateColor }} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text numberOfLines={1} style={{ color: kept ? c.foregroundMuted : c.foreground, fontSize: 15, fontWeight: "600" }}>
            {threadLabel(t)}
          </Text>
          <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 12, marginTop: 2 }}>
            {providerLabel(t.provider ?? "other")} · archived {fmtDate(t.archivedAt)}
          </Text>
          {!kept && !t.due && (
            <View style={{ height: 4, borderRadius: 2, backgroundColor: c.surface2, marginTop: 8, overflow: "hidden" }}>
              <View style={{ height: 4, borderRadius: 2, backgroundColor: c.accent, width: `${Math.round(elapsed * 100)}%` }} />
            </View>
          )}
        </View>
        <View style={{ alignItems: "flex-end" }}>
          <View style={{ flexDirection: "row", gap: 2 }}>
            <Pressable accessibilityRole="button" accessibilityLabel={t.pinned ? "Unpin thread" : "Pin thread (never delete)"} onPress={() => togglePin(t)} style={{ padding: 5 }}>
              <Icon name="Pin" size={16} color={t.pinned ? c.accent : c.foregroundMuted} />
            </Pressable>
            <Pressable accessibilityRole="button" accessibilityLabel="Delete this thread now" onPress={() => setConfirm({ kind: "one", id: t.id, label: threadLabel(t) })} style={{ padding: 5 }}>
              <Icon name="Trash2" size={16} color={c.foregroundMuted} />
            </Pressable>
          </View>
          <Text style={{ color: kept ? c.foregroundMuted : t.due ? c.statusDanger : c.foreground, fontSize: 14, fontWeight: "700", marginTop: 2 }}>{rightMain}</Text>
          <Text style={{ color: c.foregroundMuted, fontSize: 11, marginTop: 2 }}>{rightSub}</Text>
        </View>
      </View>
    );
  };

  const canRun = !running && !!status && totalDue > 0;
  const quarantineNote = !values.quarantine
    ? values.deleteTranscripts
      ? " Transcripts are permanently deleted."
      : " Only Paseo records are deleted; transcripts stay in place."
    : values.deleteTranscripts
      ? " Transcripts and record copies go to trash first and can be restored."
      : " Record copies go to trash first and can be restored; transcripts stay in place.";
  const bulkCount = confirm?.kind === "bulk" ? confirm.ids.length : 0;
  const confirmBody =
    confirm?.kind === "bulk"
      ? `Delete ${bulkCount} selected thread${bulkCount === 1 ? "" : "s"} now, ignoring retention times, pins and provider exclusions?${quarantineNote}`
      : confirm?.kind === "all"
      ? `This deletes ${totalDue} due thread${totalDue === 1 ? "" : "s"}${values.maxPerRun ? ` (at most ${values.maxPerRun} this run)` : ""}. Providers toggled off and pinned threads are kept.${quarantineNote}`
      : confirm?.kind === "one"
        ? `Delete "${confirm.label}" now, ignoring its retention time?${quarantineNote}`
        : "Permanently delete everything in trash? This cannot be undone.";
  const confirmLabel =
    confirm?.kind === "all" ? `Delete ${totalDue} threads` : confirm?.kind === "bulk" ? `Delete ${bulkCount} threads` : confirm?.kind === "one" ? "Delete thread" : "Empty trash";

  return (
    <View style={{ paddingBottom: 24 }}>
      {/* Hero: next deletion countdown */}
      <View style={{ backgroundColor: c.surface1, borderColor: c.border, borderWidth: 1, borderRadius: 14, padding: 16, marginBottom: 12 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Icon name="Clock" size={15} color={heroColor} />
          <Text style={{ color: c.foregroundMuted, fontSize: 11, fontWeight: "700", letterSpacing: 1.2 }}>NEXT DELETION</Text>
          <View style={{ flex: 1 }} />
          {!values.enabled ? (
            <Text style={{ color: c.foregroundMuted, fontSize: 11, fontWeight: "700", letterSpacing: 0.8 }}>PAUSED</Text>
          ) : totalDue > 0 ? (
            <View style={{ backgroundColor: c.statusDanger, borderRadius: 999, paddingVertical: 3, paddingHorizontal: 9 }}>
              <Text style={{ color: c.accentForeground, fontSize: 11, fontWeight: "800", letterSpacing: 0.6 }}>{totalDue} DUE</Text>
            </View>
          ) : null}
        </View>
        <Text style={{ color: heroColor, fontSize: 34, fontWeight: "800", marginTop: 10 }}>{heroBig}</Text>
        <Text style={{ color: c.foregroundMuted, fontSize: 13, marginTop: 4 }}>{heroSub}</Text>
        {nextUp && totalDue === 0 && (
          <View style={{ height: 6, borderRadius: 3, backgroundColor: c.surface2, marginTop: 14, overflow: "hidden" }}>
            <View style={{ height: 6, borderRadius: 3, backgroundColor: c.accent, width: `${Math.round(Math.min(1, Math.max(0, 1 - nextUp.remainingMs / ((values.providerRetention[nextUp.provider ?? "other"] ?? values.retentionHours) * 3_600_000))) * 100)}%` }} />
          </View>
        )}
      </View>

      {/* Stat tiles */}
      <View style={{ flexDirection: "row", gap: 8, marginBottom: 20 }}>
        {tile(String(totalArchived), "ARCHIVED")}
        {tile(String(totalDue), "DUE NOW", totalDue > 0 ? c.statusDanger : c.foreground)}
        {tile(String(keptCount), "KEPT")}
        {tile(String(enabledProviders), "PROVIDERS ON")}
      </View>

      <SettingsSection title="Automatic deletion">
        <SettingsCard>
          <SettingsSwitch
            label="Delete archived threads"
            hint="Permanently deletes threads once they have been archived longer than the time below."
            value={values.enabled}
            onValueChange={(enabled) => update({ enabled })}
            error={settings.saveError}
          />
          <SettingsSelect
            label="Delete after"
            hint={`Threads archived before ${cutoff} are deleted, unless a provider has its own time below.`}
            value={hours}
            options={retentionOptions}
            onValueChange={(v) => update({ retentionHours: Number(v) })}
          />
          <SettingsSwitch
            label="Delete transcripts too"
            hint="Also removes the Claude, Codex, Pi, OMP, Muse and Antigravity session files for those threads."
            value={values.deleteTranscripts}
            onValueChange={(deleteTranscripts) => update({ deleteTranscripts })}
          />
          <SettingsSwitch
            label="Move to trash first"
            hint="Transcripts and a record copy go to a restorable trash instead of being permanently deleted. Turn off for immediate permanent deletion."
            value={values.quarantine}
            onValueChange={(quarantine) => update({ quarantine })}
            error={settings.saveError}
          />
          <SettingsSelect
            label="Max deletions per run"
            hint="Safety cap. Extra due threads wait for the next run."
            value={String(values.maxPerRun)}
            options={maxOptions}
            onValueChange={(v) => update({ maxPerRun: Number(v) })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Providers">
        <SettingsCard>
          {!status ? (
            <SettingsRow label="Providers" hint="Loading…" />
          ) : status.providers.length === 0 ? (
            <SettingsRow label="No providers yet" hint="Providers appear here once threads exist." />
          ) : (
            status.providers.map((p) => {
              const on = !values.disabledProviders.includes(p.provider);
              const hasOverride = p.provider in values.providerRetention;
              const perProvider = hasOverride ? String(values.providerRetention[p.provider]) : "__global";
              const baseOpts = retentionOptions.some((o) => o.value === perProvider) ? retentionOptions : [...retentionOptions, { label: `${perProvider} hours`, value: perProvider }];
              const opts = [{ label: "Use global retention", value: "__global" }, ...baseOpts];
              return (
                <View key={p.provider}>
                  <SettingsSwitch
                    label={providerLabel(p.provider)}
                    hint={`${p.archivedThreads} archived · ${p.dueThreads} due${on ? "" : " · excluded from deletion"}`}
                    value={on}
                    disabled={!values.enabled}
                    onValueChange={(enabled) => toggleProvider(p.provider, enabled)}
                    error={settings.saveError}
                  />
                  <SettingsSelect
                    label={`Delete ${providerLabel(p.provider)} after`}
                    hint="Overrides the global time for this provider. Use global retention to follow the setting above."
                    value={perProvider}
                    options={opts}
                    disabled={!on || !values.enabled}
                    onValueChange={(v) => {
                      if (v === "__global") {
                        const next = { ...values.providerRetention };
                        delete next[p.provider];
                        update({ providerRetention: next });
                      } else {
                        update({ providerRetention: { ...values.providerRetention, [p.provider]: Number(v) } });
                      }
                    }}
                  />
                </View>
              );
            })
          )}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Archived threads" trailing={archived ? <Icon name="Archive" size={15} color={c.foregroundMuted} /> : undefined}>
        <SettingsCard>
          {!archived ? (
            <SettingsRow label="Archived threads" hint="Loading…" />
          ) : totalArchived === 0 ? (
            <SettingsRow label="No archived threads" hint="Archive a thread and it will appear here with its deletion countdown." />
          ) : (
            <>
              <View style={{ paddingHorizontal: 14, paddingTop: 12, paddingBottom: 4, gap: 10 }}>
                <TextInput value={query} onChangeText={setQuery} placeholder="Search title, provider, id…" placeholderTextColor={c.foregroundMuted} style={{ color: c.foreground, fontSize: 14 }} />
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  {chip("All", filter === "all", () => setFilter("all"))}
                  {chip("Due", filter === "due", () => setFilter("due"))}
                  {chip("Upcoming", filter === "upcoming", () => setFilter("upcoming"))}
                  {chip("Kept", filter === "kept", () => setFilter("kept"))}
                </View>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
                  {chip("Oldest first", sort === "oldest", () => setSort("oldest"))}
                  {chip("Next deletion", sort === "next", () => setSort("next"))}
                  {chip("Newest first", sort === "newest", () => setSort("newest"))}
                  <View style={{ flex: 1 }} />
                  <Pressable accessibilityRole="button" onPress={copyReport} style={{ paddingVertical: 5, paddingHorizontal: 8 }}>
                    <Text style={{ color: c.accent, fontSize: 12, fontWeight: "700" }}>Copy report</Text>
                  </Pressable>
                </View>
                {(filter !== "all" || needle) && (
                  <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
                    Showing {visible.length} of {totalArchived}
                  </Text>
                )}
                {validSelected.length > 0 ? (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 14, backgroundColor: c.surface2, borderRadius: 10, paddingVertical: 8, paddingHorizontal: 12 }}>
                    <Text style={{ color: c.foreground, fontSize: 13, fontWeight: "800" }}>{validSelected.length} selected</Text>
                    <Pressable accessibilityRole="button" onPress={pinSelected}>
                      <Text style={{ color: c.accent, fontSize: 13, fontWeight: "700" }}>Pin</Text>
                    </Pressable>
                    <Pressable accessibilityRole="button" onPress={() => setConfirm({ kind: "bulk", ids: [...validSelected] })}>
                      <Text style={{ color: c.statusDanger, fontSize: 13, fontWeight: "700" }}>Delete</Text>
                    </Pressable>
                    <View style={{ flex: 1 }} />
                    <Pressable accessibilityRole="button" onPress={() => setSelectedIds([])}>
                      <Text style={{ color: c.foregroundMuted, fontSize: 13, fontWeight: "700" }}>Clear</Text>
                    </Pressable>
                  </View>
                ) : (
                  visible.length > 0 && (
                    <Pressable accessibilityRole="button" onPress={() => setSelectedIds(visible.slice(0, ARCHIVED_LIMIT).map((t) => t.id))} style={{ alignSelf: "flex-start" }}>
                      <Text style={{ color: c.accent, fontSize: 12, fontWeight: "700" }}>Select shown ({Math.min(visible.length, ARCHIVED_LIMIT)})</Text>
                    </Pressable>
                  )
                )}
              </View>
              {visible.length === 0 ? (
                <SettingsRow label="Nothing matches" hint="No archived threads match this filter." />
              ) : (
                visible.slice(0, ARCHIVED_LIMIT).map((t, i) => archivedRow(t, i === 0))
              )}
              {visible.length > ARCHIVED_LIMIT && <SettingsRow label={`+${visible.length - ARCHIVED_LIMIT} more`} hint="Oldest archived threads shown first." />}
            </>
          )}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Trash" trailing={<Icon name="Trash2" size={15} color={c.foregroundMuted} />}>
        <SettingsCard>
          <SettingsSelect
            label="Auto-empty trash after"
            hint="Older trash entries are permanently deleted during runs."
            value={String(values.trashTtlDays)}
            options={ttlOptions}
            onValueChange={(v) => update({ trashTtlDays: Number(v) })}
          />
          {!trashEntries ? (
            <SettingsRow label="Trash" hint="Loading…" />
          ) : trashEntries.length === 0 ? (
            <SettingsRow label="Trash is empty" hint="Deleted transcripts land here first when Move to trash is on, and can be restored." />
          ) : (
            <>
              {trashEntries.map((entry) => (
                <View key={entry.entryId} style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 10, paddingHorizontal: 14 }}>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text numberOfLines={1} style={{ color: c.foreground, fontSize: 14, fontWeight: "600" }}>
                      {entry.title ?? `${providerLabel(entry.provider ?? "other")} · ${entry.agentId.slice(0, 8)}`}
                    </Text>
                    <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 12, marginTop: 2 }}>
                      {providerLabel(entry.provider ?? "other")} · trashed {fmtDate(entry.trashedAt)} · {entry.fileCount} files · {fmtMB(entry.totalBytes)}
                    </Text>
                  </View>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Restore this thread"
                    onPress={() => doRestore(entry)}
                    style={{ borderColor: c.accent, borderWidth: 1, borderRadius: 999, paddingVertical: 5, paddingHorizontal: 12 }}
                  >
                    <Text style={{ color: c.accent, fontSize: 12, fontWeight: "800" }}>Restore</Text>
                  </Pressable>
                </View>
              ))}
              <SettingsAction
                label="Empty trash"
                hint="Permanently deletes everything in trash. This cannot be undone."
                actionLabel="Empty"
                onPress={() => setConfirm({ kind: "emptyTrash" })}
              />
            </>
          )}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Status">
        <SettingsCard>
          <SettingsRow
            label="Running"
            hint={
              !status
                ? "Loading…"
                : status.nextCheckAt
                  ? `Yes. Next check ${new Date(status.nextCheckAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}, then every 15 minutes`
                  : "Paused. Automatic deletion is off."
            }
          />
          <SettingsRow label="Last run" hint={describe(status?.lastRun ?? null)} error={error} />
          {(status?.history ?? []).slice(0, 5).map((h, i) => (
            <SettingsRow key={`${h.at}-${i}`} label={new Date(h.at).toLocaleString()} hint={countsText(h)} />
          ))}
        </SettingsCard>
      </SettingsSection>

      {/* Run now */}
      <View style={{ marginTop: 16 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: !canRun }}
          disabled={!canRun}
          onPress={() => setConfirm({ kind: "all" })}
          style={{
            backgroundColor: totalDue > 0 ? c.statusDanger : c.surface2,
            borderRadius: 12,
            paddingVertical: 14,
            alignItems: "center",
            opacity: canRun ? 1 : 0.45,
          }}
        >
          <Text style={{ color: totalDue > 0 ? c.accentForeground : c.foregroundMuted, fontSize: 15, fontWeight: "800", letterSpacing: 0.4 }}>
            {running ? "Running…" : totalDue > 0 ? `Delete ${totalDue} due thread${totalDue === 1 ? "" : "s"} now` : "Run now"}
          </Text>
        </Pressable>
        <Text style={{ color: c.foregroundMuted, fontSize: 12, textAlign: "center", marginTop: 8 }}>
          {totalDue > 0
            ? "Deletes due threads even when automatic deletion is off. Providers toggled off are always kept."
            : "Nothing is due right now. Providers toggled off are always kept."}
        </Text>
      </View>

      <Modal title={confirm?.kind === "emptyTrash" ? "Empty trash?" : "Delete threads?"} open={confirm !== null} onOpenChange={(open) => { if (!open) setConfirm(null); }}>
        <Modal.Content>
          <Text style={{ color: c.foreground, fontSize: 14, lineHeight: 20 }}>{confirmBody}</Text>
          <SettingsAction label="Cancel" hint="Nothing will be deleted." actionLabel="Cancel" onPress={() => setConfirm(null)} />
          <SettingsAction label="Confirm" hint="" actionLabel={confirmLabel} onPress={executeConfirm} />
        </Modal.Content>
      </Modal>
    </View>
  );
}
