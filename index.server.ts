import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  appendHistory,
  archivedList,
  deleteMany,
  deleteOne,
  emptyTrash,
  listTrash,
  purge,
  readHistory,
  readLastRun,
  restoreTrashEntry,
  summarize,
  writeLastRun,
  type PurgeOptions,
} from "./server/purge";
import {
  CHECK_INTERVAL_MS,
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
} from "./shared/purge";

type PurgeValues = PurgeOptions & { enabled: boolean };

function purgeOpts(v: PurgeValues): PurgeOptions {
  return {
    retentionHours: v.retentionHours,
    deleteTranscripts: v.deleteTranscripts,
    disabledProviders: v.disabledProviders,
    pinnedIds: v.pinnedIds,
    providerRetention: v.providerRetention,
    quarantine: v.quarantine,
    maxPerRun: v.maxPerRun,
    trashTtlDays: v.trashTtlDays,
  };
}

function zeroSummary(error: string | null): RunSummary {
  return { at: new Date().toISOString(), deletedThreads: 0, deletedTranscriptFiles: 0, skippedThreads: 0, pinnedThreads: 0, deferredThreads: 0, freedBytes: 0, expiredTrashEntries: 0, failures: 0, error };
}

const FIRST_RUN_MS = 60_000;

// One mutation queue: purge runs, single deletions, trash restore/empty never interleave.
let mutationChain: Promise<unknown> = Promise.resolve();
function serialize<T>(fn: () => Promise<T>): Promise<T> {
  const run = mutationChain.then(fn, fn);
  mutationChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(purgeSettings);
  let running: Promise<RunSummary> | null = null;
  let runningForce = false;
  let nextCheckAt = Date.now() + FIRST_RUN_MS;

  const values = async () => {
    const state = await settings.read();
    return state.status === "ready" ? state.values : null;
  };

  const run = (force: boolean): Promise<RunSummary> => {
    if (running) {
      // A queued automatic check must not swallow an explicit Run now: promote it to forced.
      if (force && !runningForce) {
        runningForce = true;
        return running.then(() => run(true));
      }
      return running;
    }
    runningForce = force;
    running = serialize(async () => {
      const v = await values();
      if (!v || (!v.enabled && !force)) {
        return zeroSummary(v ? "Automatic deletion is off." : "Settings are invalid.");
      }
      let summary: RunSummary;
      try {
        summary = await purge(purgeOpts(v));
      } catch (error) {
        summary = zeroSummary(error instanceof Error ? error.message : String(error));
      }
      await writeLastRun(summary);
      await appendHistory(summary);
      console.log(`archive-purge: deleted ${summary.deletedThreads} threads, ${summary.deletedTranscriptFiles} transcript files, ${summary.failures} failures`);
      return summary;
    }).finally(() => {
      running = null;
      runningForce = false;
    });
    return running;
  };

  const tick = () => {
    nextCheckAt = Date.now() + CHECK_INTERVAL_MS;
    void run(false).catch((error) => console.error("archive-purge:", error));
  };
  let timer: ReturnType<typeof setInterval> | null = null;
  const first = setTimeout(() => {
    tick();
    timer = setInterval(tick, CHECK_INTERVAL_MS);
  }, FIRST_RUN_MS);

  server.handle(statusRpc, async () => {
    const v = await values();
    return {
      lastRun: await readLastRun(),
      running: running !== null,
      enabled: v?.enabled ?? false,
      nextCheckAt: v?.enabled ? new Date(nextCheckAt).toISOString() : null,
      history: await readHistory(),
      ...(await summarize(v?.retentionHours ?? 168, v?.disabledProviders ?? [], v?.pinnedIds ?? [], v?.providerRetention ?? {})),
    };
  });
  server.handle(archivedRpc, async () => {
    const v = await values();
    return v ? archivedList(purgeOpts(v)) : { threads: [], totalArchived: 0, totalDue: 0 };
  });
  server.handle(deleteOneRpc, async ({ id }) =>
    serialize(async () => {
      const v = await values();
      if (!v) return zeroSummary("Settings are invalid.");
      const summary = await deleteOne(id, purgeOpts(v));
      if (summary.deletedThreads || summary.failures || summary.expiredTrashEntries) await appendHistory(summary);
      return summary;
    }),
  );
  server.handle(deleteManyRpc, async ({ ids }) =>
    serialize(async () => {
      const v = await values();
      if (!v) return zeroSummary("Settings are invalid.");
      const summary = await deleteMany(ids, purgeOpts(v));
      if (summary.deletedThreads || summary.failures || summary.expiredTrashEntries) await appendHistory(summary);
      return summary;
    }),
  );
  server.handle(trashRpc, async () => ({ entries: await listTrash() }));
  server.handle(restoreTrashRpc, async ({ entryId }) => serialize(() => restoreTrashEntry(entryId)));
  server.handle(emptyTrashRpc, async () => serialize(() => emptyTrash()));
  server.handle(runNowRpc, () => run(true));

  return () => {
    clearTimeout(first);
    if (timer) clearInterval(timer);
  };
}
