import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/** Hours a thread stays archived before deletion. */
export const RETENTION_CHOICES = [
  { hours: 1, label: "1 hour" },
  { hours: 6, label: "6 hours" },
  { hours: 24, label: "1 day" },
  { hours: 72, label: "3 days" },
  { hours: 168, label: "7 days" },
  { hours: 336, label: "14 days" },
  { hours: 720, label: "30 days" },
  { hours: 2160, label: "90 days" },
] as const;

export const CHECK_INTERVAL_MS = 15 * 60_000;

export const purgeSettings = defineSettings({
  id: "purge",
  scope: "host",
  version: 4,
  schema: z.object({
    enabled: z.boolean().default(true),
    retentionHours: z.number().int().min(1).max(8760).default(168),
    deleteTranscripts: z.boolean().default(true),
    /** Provider ids (plus "other") excluded from deletion even on Run now. */
    disabledProviders: z.array(z.string()).default([]),
    /** Thread ids pinned to never delete. */
    pinnedIds: z.array(z.string()).default([]),
    /** Per-provider retention hours overriding retentionHours. */
    providerRetention: z.record(z.string(), z.number().int().min(1).max(87600)).default({}),
    /** Move transcripts (+record copy) to trash instead of permanent deletion. */
    quarantine: z.boolean().default(true),
    /** Max deletions per run; 0 = unlimited. */
    maxPerRun: z.number().int().min(0).max(100000).default(0),
    /** Auto-empty trash entries older than this many days during runs; 0 = never. */
    trashTtlDays: z.number().int().min(0).max(3650).default(0),
  }),
  migrate: (values, fromVersion) => {
    const base = { ...(((values ?? {}) as Record<string, unknown>)) };
    if (fromVersion < 2) base.disabledProviders = [];
    if (fromVersion < 3) Object.assign(base, { pinnedIds: [], providerRetention: {}, quarantine: true, maxPerRun: 0 });
    if (fromVersion < 4) base.trashTtlDays = 0;
    return base;
  },
});

export const runSummary = z.object({
  at: z.string(),
  deletedThreads: z.number(),
  deletedTranscriptFiles: z.number(),
  /** Threads due but skipped because their provider is toggled off. */
  skippedThreads: z.number().default(0),
  /** Threads due but kept because pinned. */
  pinnedThreads: z.number().default(0),
  /** Eligible threads not deleted this run (per-run cap or unarchived mid-run). */
  deferredThreads: z.number().default(0),
  /** Bytes removed from original locations (deleted or moved to trash). */
  freedBytes: z.number().default(0),
  /** Trash entries permanently expired by TTL during this run. */
  expiredTrashEntries: z.number().default(0),
  failures: z.number(),
  error: z.string().nullable(),
});
export type RunSummary = z.infer<typeof runSummary>;

export const statusRpc = defineRpc({
  name: "purge.status",
  input: z.object({}),
  output: z.object({
    lastRun: runSummary.nullable(),
    running: z.boolean(),
    enabled: z.boolean(),
    nextCheckAt: z.string().nullable(),
    archivedThreads: z.number(),
    dueThreads: z.number(),
    history: z.array(runSummary),
    providers: z.array(
      z.object({
        provider: z.string(),
        archivedThreads: z.number(),
        /** Due and eligible (excludes toggled-off providers). */
        dueThreads: z.number(),
      }),
    ),
  }),
});

/** Every archived thread with its deletion countdown. Deletes nothing. */
export const archivedRpc = defineRpc({
  name: "purge.archived",
  input: z.object({}),
  output: z.object({
    threads: z.array(
      z.object({
        id: z.string(),
        provider: z.string().nullable(),
        title: z.string().nullable(),
        archivedAt: z.string(),
        /** archivedAt + retention. */
        dueAt: z.string(),
        /** dueAt - now; negative once due. */
        remainingMs: z.number(),
        /** Retention time has passed (provider toggle not considered). */
        due: z.boolean(),
        /** False when the provider is toggled off (kept regardless of due). */
        providerEnabled: z.boolean(),
        /** True when pinned (kept regardless of due). */
        pinned: z.boolean(),
        sessionId: z.string().nullable(),
      }),
    ),
    totalArchived: z.number(),
    /** Due and provider-enabled: what a run would delete now. */
    totalDue: z.number(),
  }),
});

export const deleteManyRpc = defineRpc({
  name: "purge.delete-many",
  input: z.object({ ids: z.array(z.string()).max(1000) }),
  output: runSummary,
});

export const deleteOneRpc = defineRpc({
  name: "purge.delete-one",
  input: z.object({ id: z.string() }),
  output: runSummary,
});

export const trashRpc = defineRpc({
  name: "purge.trash",
  input: z.object({}),
  output: z.object({
    entries: z.array(
      z.object({
        entryId: z.string(),
        agentId: z.string(),
        provider: z.string().nullable(),
        title: z.string().nullable(),
        trashedAt: z.string(),
        fileCount: z.number(),
        totalBytes: z.number(),
      }),
    ),
  }),
});

export const restoreTrashRpc = defineRpc({
  name: "purge.trash.restore",
  input: z.object({ entryId: z.string() }),
  output: z.object({ ok: z.boolean(), message: z.string().nullable() }),
});

export const emptyTrashRpc = defineRpc({
  name: "purge.trash.empty",
  input: z.object({}),
  output: z.object({ removedEntries: z.number(), freedBytes: z.number() }),
});

export const runNowRpc = defineRpc({
  name: "purge.run",
  input: z.object({}),
  output: runSummary,
});
