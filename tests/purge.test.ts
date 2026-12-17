import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

// Module constants (HOME, PASEO_HOME) are read at import time, so set env first.
const root = await mkdtemp(join(tmpdir(), "archive-purge-test-"));
const HOME_DIR = join(root, "home");
const PASEO_HOME_DIR = join(root, "paseo-home");
const CUSTOM_SESSIONS = join(root, "custom-sessions");
process.env.HOME = HOME_DIR;
process.env.PASEO_HOME = PASEO_HOME_DIR;
process.env.PI_CODING_AGENT_SESSION_DIR = CUSTOM_SESSIONS;
for (const key of ["PI_CODING_AGENT_DIR", "PI_CONFIG_DIR", "OMP_PROFILE", "PI_PROFILE", "XDG_DATA_HOME", "CLAUDE_CONFIG_DIR"]) delete process.env[key];

const fakeCli = join(root, "fake-paseo");
await mkdir(HOME_DIR, { recursive: true });
await writeFile(fakeCli, '#!/bin/sh\nrm -f "$PASEO_HOME"/agents/*/"$2".json\n');
await chmod(fakeCli, 0o755);
process.env.PASEO_CLI = fakeCli;

// Static import cannot work here: it hoists above the env setup, but purge.ts reads HOME/PASEO_HOME at module load.
const { appendHistory, archivedList, deleteMany, deleteOne, emptyTrash, handlePathOf, listTrash, ompSessionRoots, purge, readHistory, restoreTrashEntry, summarize } = await import("../server/purge.ts");

after(() => rm(root, { recursive: true, force: true }));

const OLD = new Date(Date.now() - 30 * 24 * 3_600_000).toISOString();
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;

async function fixtureFile(path: string) {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, "{}\n");
  return path;
}

async function agent(name: string, archivedAt: string | null, sessionId: string, sessionFile: string, provider?: string) {
  const dir = join(PASEO_HOME_DIR, "agents", "ws");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${name}.json`), JSON.stringify({ id: name, archivedAt, provider, persistence: { sessionId, nativeHandle: sessionFile } }));
}

test("handlePathOf only accepts path-like handles", async () => {
  assert.equal(handlePathOf({ nativeHandle: "/tmp/x.jsonl" }), "/tmp/x.jsonl");
  assert.equal(handlePathOf({ nativeHandle: "~/x.jsonl" }), join(HOME_DIR, "x.jsonl"));
  assert.equal(handlePathOf({ nativeHandle: "plugin:{}" }), null);
  assert.equal(handlePathOf({ nativeHandle: "opaque-id" }), null);
  assert.equal(handlePathOf({}), null);
});

test("ompSessionRoots honors env overrides and rejects bad profiles", async () => {
  const roots = await ompSessionRoots({ PI_CODING_AGENT_DIR: "~/custom-agent", OMP_PROFILE: "../evil" });
  assert.ok(roots.includes(join(HOME_DIR, "custom-agent", "sessions")));
  assert.ok(!roots.some((r) => r.includes("evil")));
  const profileRoots = await ompSessionRoots({ OMP_PROFILE: "work" });
  assert.ok(profileRoots.includes(join(HOME_DIR, ".omp", "profiles", "work", "agent", "sessions")));
});

test("purge deletes due OMP transcripts but never sessions a kept thread still uses", async () => {
  const dueFile = await fixtureFile(join(HOME_DIR, ".omp", "agent", "sessions", "--proj--", `2026-01-01T00-00-00-000Z_${id(1)}.jsonl`));
  const keptFile = await fixtureFile(join(HOME_DIR, ".omp", "agent", "sessions", "--proj--", `2026-01-01T00-00-00-000Z_${id(2)}.jsonl`));
  const profileFile = await fixtureFile(join(HOME_DIR, ".omp", "profiles", "work", "agent", "sessions", "--proj--", `2026-01-01T00-00-00-000Z_${id(3)}.jsonl`));
  const envFile = await fixtureFile(join(CUSTOM_SESSIONS, "--proj--", `2026-01-01T00-00-00-000Z_${id(4)}.jsonl`));
  const exactFile = await fixtureFile(join(root, "elsewhere", `2026-01-01T00-00-00-000Z_${id(5)}.jsonl`));
  const exactSidecar = await fixtureFile(join(root, "elsewhere", `2026-01-01T00-00-00-000Z_${id(5)}`, "changes.jsonl"));
  const sharedDueFile = await fixtureFile(join(HOME_DIR, ".omp", "agent", "sessions", "--proj--", `2026-01-01T00-00-00-000Z_${id(6)}.jsonl`));
  const sharedKeptFile = await fixtureFile(join(HOME_DIR, ".omp", "agent", "sessions", "--proj--", `2026-01-01T00-00-00-000Z_${id(6)}-copy.jsonl`));
  const sharedExactFile = await fixtureFile(join(root, "elsewhere", `${id(7)}.jsonl`));

  await agent("due", OLD, id(1), dueFile);
  await agent("kept", null, id(2), keptFile);
  await agent("due-profile", OLD, id(3), profileFile);
  await agent("due-env", OLD, id(4), envFile);
  await agent("due-exact", OLD, id(5), exactFile);
  await agent("due-shared-id", OLD, id(6), sharedDueFile);
  await agent("kept-shared-id", null, id(6), sharedKeptFile);
  await agent("due-shared-file", OLD, id(7), sharedExactFile);
  await agent("kept-shared-file", null, id(8), sharedExactFile);

  const summary = await purge({ retentionHours: 168, deleteTranscripts: true });
  assert.equal(summary.failures, 0);
  assert.equal(summary.skippedThreads, 0);
  assert.equal(summary.deletedThreads, 6);
  assert.equal(summary.deletedTranscriptFiles, 5);
  for (const gone of [dueFile, profileFile, envFile, exactFile, join(root, "elsewhere", `2026-01-01T00-00-00-000Z_${id(5)}`)]) assert.ok(!existsSync(gone), `deleted: ${gone}`);
  for (const kept of [keptFile, sharedDueFile, sharedKeptFile, sharedExactFile]) assert.ok(existsSync(kept), `kept: ${kept}`);
});

test("archived list shows countdown; disabled provider is skipped and protected", async () => {
  const file = await fixtureFile(join(HOME_DIR, ".omp", "agent", "sessions", "--proj--", `2026-01-01T00-00-00-000Z_${id(10)}.jsonl`));
  await agent("due-codex", OLD, id(10), file, "codex");
  const recentAt = new Date(Date.now() - 3_600_000).toISOString();
  const recentFile = await fixtureFile(join(HOME_DIR, ".omp", "agent", "sessions", "--proj--", `2026-01-01T00-00-00-000Z_${id(11)}.jsonl`));
  await agent("recent-pi", recentAt, id(11), recentFile, "pi");

  const all = await archivedList({ retentionHours: 168, deleteTranscripts: true });
  assert.equal(all.totalArchived, 2);
  assert.equal(all.totalDue, 1);
  const [codex, pi] = all.threads;
  assert.equal(codex?.provider, "codex");
  assert.equal(codex?.due, true);
  assert.ok((codex?.remainingMs ?? 1) < 0);
  assert.equal(codex?.providerEnabled, true);
  assert.equal(pi?.provider, "pi");
  assert.equal(pi?.due, false);
  assert.ok((pi?.remainingMs ?? 0) > 166 * 3_600_000 && (pi?.remainingMs ?? 0) <= 168 * 3_600_000);
  assert.equal(pi?.dueAt, new Date(Date.parse(recentAt) + 168 * 3_600_000).toISOString());

  const excluded = await archivedList({ retentionHours: 168, deleteTranscripts: true, disabledProviders: ["codex"] });
  assert.equal(excluded.totalDue, 0);
  assert.equal(excluded.threads[0]?.providerEnabled, false);

  const skippedRun = await purge({ retentionHours: 168, deleteTranscripts: true, disabledProviders: ["codex"] });
  assert.equal(skippedRun.deletedThreads, 0);
  assert.equal(skippedRun.skippedThreads, 1);
  assert.ok(existsSync(file));

  const counts = await summarize(168, ["codex"]);
  assert.equal(counts.providers.find((p) => p.provider === "codex")?.dueThreads, 0);
  assert.equal(counts.providers.find((p) => p.provider === "codex")?.archivedThreads, 1);

  const run = await purge({ retentionHours: 168, deleteTranscripts: true });
  assert.equal(run.deletedThreads, 1);
  assert.ok(!existsSync(file));
});

test("purge with transcripts off removes only the Paseo record", async () => {
  const file = await fixtureFile(join(HOME_DIR, ".omp", "agent", "sessions", "--proj--", `2026-01-01T00-00-00-000Z_${id(9)}.jsonl`));
  await agent("due-off", OLD, id(9), file);
  const summary = await purge({ retentionHours: 168, deleteTranscripts: false });
  assert.equal(summary.deletedThreads, 1);
  assert.equal(summary.deletedTranscriptFiles, 0);
  assert.ok(existsSync(file));
});

test("maxPerRun caps deletions and defers the rest", async () => {
  const f1 = await fixtureFile(join(HOME_DIR, ".omp", "agent", "sessions", "--proj--", `2026-01-01T00-00-00-000Z_${id(20)}.jsonl`));
  const f2 = await fixtureFile(join(HOME_DIR, ".omp", "agent", "sessions", "--proj--", `2026-01-01T00-00-00-000Z_${id(21)}.jsonl`));
  await agent("cap-a", OLD, id(20), f1);
  await agent("cap-b", OLD, id(21), f2);
  const summary = await purge({ retentionHours: 168, deleteTranscripts: true, maxPerRun: 1 });
  assert.equal(summary.deletedThreads, 1);
  assert.equal(summary.deferredThreads, 1);
  const remaining = [f1, f2].filter((f) => existsSync(f));
  assert.equal(remaining.length, 1);
  await deleteOne(remaining[0] === f1 ? "cap-a" : "cap-b", { retentionHours: 168, deleteTranscripts: true });
});

test("pinned due thread is kept; deleteOne overrides pin explicitly", async () => {
  const file = await fixtureFile(join(HOME_DIR, ".omp", "agent", "sessions", "--proj--", `2026-01-01T00-00-00-000Z_${id(22)}.jsonl`));
  await agent("pinned-one", OLD, id(22), file);
  const list = await archivedList({ retentionHours: 168, deleteTranscripts: true, pinnedIds: ["pinned-one"] });
  const row = list.threads.find((t) => t.id === "pinned-one");
  assert.equal(row?.pinned, true);
  assert.equal(row?.due, true);
  const summary = await purge({ retentionHours: 168, deleteTranscripts: true, pinnedIds: ["pinned-one"] });
  assert.equal(summary.pinnedThreads, 1);
  assert.equal(summary.deletedThreads, 0);
  assert.ok(existsSync(file));
  const forced = await deleteOne("pinned-one", { retentionHours: 168, deleteTranscripts: true, pinnedIds: ["pinned-one"] });
  assert.equal(forced.deletedThreads, 1);
  assert.ok(!existsSync(file));
});

test("per-provider retention makes a thread due sooner than the global default", async () => {
  const twoDaysAgo = new Date(Date.now() - 48 * 3_600_000).toISOString();
  const file = await fixtureFile(join(HOME_DIR, ".omp", "agent", "sessions", "--proj--", `2026-01-01T00-00-00-000Z_${id(23)}.jsonl`));
  await agent("pi-two-days", twoDaysAgo, id(23), file, "pi");
  const global = await archivedList({ retentionHours: 168, deleteTranscripts: true });
  assert.equal(global.threads.find((t) => t.id === "pi-two-days")?.due, false);
  const perProvider = await archivedList({ retentionHours: 168, deleteTranscripts: true, providerRetention: { pi: 24 } });
  const row = perProvider.threads.find((t) => t.id === "pi-two-days");
  assert.equal(row?.due, true);
  assert.equal(row?.dueAt, new Date(Date.parse(twoDaysAgo) + 24 * 3_600_000).toISOString());
  await deleteOne("pi-two-days", { retentionHours: 168, deleteTranscripts: true, providerRetention: { pi: 24 } });
});

test("quarantine trash can be restored and emptied; empty folders are swept", async () => {
  const dir = join(root, "elsewhere2");
  const file = await fixtureFile(join(dir, `2026-01-01T00-00-00-000Z_${id(24)}.jsonl`));
  const siblingFile = await fixtureFile(join(dir, `2026-01-01T00-00-00-000Z_${id(24)}`, "changes.jsonl"));
  await agent("trash-one", OLD, id(24), file, "omp");

  const summary = await purge({ retentionHours: 168, deleteTranscripts: true, quarantine: true });
  assert.equal(summary.deletedThreads, 1);
  assert.equal(summary.deletedTranscriptFiles, 2);
  assert.ok(summary.freedBytes > 0);
  assert.ok(!existsSync(file));
  assert.ok(!existsSync(dir), "empty session folder swept");

  const trash = await listTrash();
  assert.equal(trash.length, 1);
  assert.equal(trash[0]?.agentId, "trash-one");
  const restored = await restoreTrashEntry(trash[0]!.entryId);
  assert.equal(restored.ok, true);
  assert.ok(existsSync(file));
  assert.ok(existsSync(siblingFile));
  assert.ok(existsSync(join(PASEO_HOME_DIR, "agents", "ws", "trash-one.json")), "record restored");

  // Restore brings the thread back unarchived; re-archive it as an old thread for the re-trash.
  const recordPath = join(PASEO_HOME_DIR, "agents", "ws", "trash-one.json");
  const record = JSON.parse(await readFile(recordPath, "utf8"));
  assert.equal(record.archivedAt, null);
  await writeFile(recordPath, JSON.stringify({ ...record, archivedAt: OLD }));

  await purge({ retentionHours: 168, deleteTranscripts: true, quarantine: true });
  const emptied = await emptyTrash();
  assert.equal(emptied.removedEntries, 1);
  assert.ok(emptied.freedBytes > 0);
  assert.equal((await listTrash()).length, 0);
});

test("deleteOne refuses a thread that is not archived", async () => {
  const file = await fixtureFile(join(HOME_DIR, ".omp", "agent", "sessions", "--proj--", `2026-01-01T00-00-00-000Z_${id(25)}.jsonl`));
  await agent("not-archived", null, id(25), file);
  const summary = await deleteOne("not-archived", { retentionHours: 168, deleteTranscripts: true });
  assert.equal(summary.deletedThreads, 0);
  assert.ok(existsSync(file));
  await rm(join(PASEO_HOME_DIR, "agents", "ws", "not-archived.json"), { force: true });
});

test("shared contracts load (RPC names valid) and settings migrate from v1/v2", async () => {
  const shared = await import("../shared/purge.ts");
  assert.equal(shared.purgeSettings.version, 4);
  assert.deepEqual(shared.purgeSettings.migrate!({ enabled: false }, 1), {
    enabled: false,
    disabledProviders: [],
    pinnedIds: [],
    providerRetention: {},
    quarantine: true,
    maxPerRun: 0,
    trashTtlDays: 0,
  });
  assert.deepEqual(shared.purgeSettings.migrate!({ enabled: false, disabledProviders: ["omp"] }, 2), {
    enabled: false,
    disabledProviders: ["omp"],
    pinnedIds: [],
    providerRetention: {},
    quarantine: true,
    maxPerRun: 0,
    trashTtlDays: 0,
  });
  assert.deepEqual(shared.purgeSettings.migrate!({ enabled: false, trashTtlDays: undefined }, 3), { enabled: false, trashTtlDays: 0 });
});

test("sweep never removes a sessions root; quarantine backs up record with transcripts off", async () => {
  const rootFile = await fixtureFile(join(CUSTOM_SESSIONS, `2026-01-01T00-00-00-000Z_${id(26)}.jsonl`));
  await agent("root-file", OLD, id(26), rootFile);
  const swept = await purge({ retentionHours: 168, deleteTranscripts: true, quarantine: false });
  assert.equal(swept.deletedThreads, 1);
  assert.ok(!existsSync(rootFile));
  assert.ok(existsSync(CUSTOM_SESSIONS), "sessions root preserved");

  const file = await fixtureFile(join(HOME_DIR, ".omp", "agent", "sessions", "--proj--", `2026-01-01T00-00-00-000Z_${id(27)}.jsonl`));
  await agent("record-only", OLD, id(27), file);
  const summary = await purge({ retentionHours: 168, deleteTranscripts: false, quarantine: true });
  assert.equal(summary.deletedThreads, 1);
  const trash = await listTrash();
  const entry = trash.find((e) => e.agentId === "record-only");
  assert.ok(entry, "record backed up even with transcripts off");
  assert.equal(entry?.fileCount, 0);
  const restored = await restoreTrashEntry(entry!.entryId);
  assert.equal(restored.ok, true);
  assert.ok(existsSync(join(PASEO_HOME_DIR, "agents", "ws", "record-only.json")), "record restored");
  // Clean up so later counts stay deterministic.
  await deleteOne("record-only", { retentionHours: 168, deleteTranscripts: true });
});

test("walk-discovered file belonging to a kept thread is protected", async () => {
  const keptFile = await fixtureFile(join(CUSTOM_SESSIONS, `2026-01-01T00-00-00-000Z_${id(30)}.jsonl`));
  const deletedFile = await fixtureFile(join(root, "elsewhere3", `${id(30)}.jsonl`));
  await agent("walk-kept", null, id(31), keptFile);
  await agent("walk-deleted", OLD, id(30), deletedFile);
  const summary = await purge({ retentionHours: 168, deleteTranscripts: true, quarantine: false });
  assert.equal(summary.deletedThreads, 1);
  assert.ok(!existsSync(deletedFile));
  assert.ok(existsSync(keptFile), "kept thread file survives walk");
  await rm(join(PASEO_HOME_DIR, "agents", "ws", "walk-kept.json"), { force: true });
  await rm(keptFile, { force: true });
});

test("restore refuses to overwrite a recreated file and keeps the entry", async () => {
  const file = await fixtureFile(join(root, "elsewhere5", `2026-01-01T00-00-00-000Z_${id(32)}.jsonl`));
  await agent("conflict-one", OLD, id(32), file);
  await purge({ retentionHours: 168, deleteTranscripts: true, quarantine: true });
  assert.ok(!existsSync(file));
  await fixtureFile(file);
  await writeFile(file, "newer\n");
  const entries = await listTrash();
  const entry = entries.find((e) => e.agentId === "conflict-one");
  assert.ok(entry);
  const refused = await restoreTrashEntry(entry!.entryId);
  assert.equal(refused.ok, false);
  assert.equal(await readFile(file, "utf8"), "newer\n");
  assert.equal((await listTrash()).length, entries.length, "entry retained after refused restore");
  await rm(file, { force: true });
  const restored = await restoreTrashEntry(entry!.entryId);
  assert.equal(restored.ok, true);
  await deleteOne("conflict-one", { retentionHours: 168, deleteTranscripts: true });
});

test("threads sharing a session trash and restore as one group, unarchived", async () => {
  const file = await fixtureFile(join(root, "elsewhere4", `2026-01-01T00-00-00-000Z_${id(33)}.jsonl`));
  await agent("shared-a", OLD, id(33), file, "omp");
  await agent("shared-b", OLD, id(33), file, "omp");
  const summary = await purge({ retentionHours: 168, deleteTranscripts: true, quarantine: true });
  assert.equal(summary.deletedThreads, 2);
  const entries = await listTrash();
  assert.equal(entries.length, 1);
  const restored = await restoreTrashEntry(entries[0]!.entryId);
  assert.equal(restored.ok, true);
  assert.ok(existsSync(file));
  for (const name of ["shared-a", "shared-b"]) {
    const record = JSON.parse(await readFile(join(PASEO_HOME_DIR, "agents", "ws", `${name}.json`), "utf8"));
    assert.equal(record.archivedAt, null, `${name} restored unarchived`);
    await rm(join(PASEO_HOME_DIR, "agents", "ws", `${name}.json`), { force: true });
  }
  await rm(file, { force: true });
});

test("deleteMany deletes selected archived threads regardless of due time", async () => {
  const dueFile = await fixtureFile(join(HOME_DIR, ".omp", "agent", "sessions", "--proj--", `2026-01-01T00-00-00-000Z_${id(40)}.jsonl`));
  const recentFile = await fixtureFile(join(HOME_DIR, ".omp", "agent", "sessions", "--proj--", `2026-01-01T00-00-00-000Z_${id(41)}.jsonl`));
  await agent("bulk-due", OLD, id(40), dueFile);
  await agent("bulk-recent", new Date().toISOString(), id(41), recentFile);
  const summary = await deleteMany(["bulk-due", "bulk-recent", "no-such-id"], { retentionHours: 168, deleteTranscripts: true });
  assert.equal(summary.deletedThreads, 2);
  assert.ok(!existsSync(dueFile));
  assert.ok(!existsSync(recentFile));
});

test("trash TTL expires old entries during runs; zero disables expiry", async () => {
  const file = await fixtureFile(join(root, "elsewhere6", `2026-01-01T00-00-00-000Z_${id(42)}.jsonl`));
  await agent("expire-one", OLD, id(42), file);
  await purge({ retentionHours: 168, deleteTranscripts: true, quarantine: true });
  assert.equal((await listTrash()).length, 1);
  const manifestPath = join(PASEO_HOME_DIR, "plugin-data", "archive-purge", "trash-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest[0].trashedAt = new Date(Date.now() - 60 * 86_400_000).toISOString();
  await writeFile(manifestPath, JSON.stringify(manifest));

  const kept = await purge({ retentionHours: 168, deleteTranscripts: true, trashTtlDays: 0 });
  assert.equal(kept.expiredTrashEntries, 0);
  assert.equal((await listTrash()).length, 1);

  const expiredRun = await purge({ retentionHours: 168, deleteTranscripts: true, trashTtlDays: 30 });
  assert.equal(expiredRun.expiredTrashEntries, 1);
  assert.ok(expiredRun.freedBytes > 0);
  assert.equal((await listTrash()).length, 0);
});

test("shared-session threads deleted in separate runs share one trash entry", async () => {
  const file = await fixtureFile(join(root, "elsewhere7", `2026-01-01T00-00-00-000Z_${id(50)}.jsonl`));
  await agent("cross-a", OLD, id(50), file, "omp");
  await agent("cross-b", OLD, id(50), file, "omp");
  await deleteOne("cross-a", { retentionHours: 168, deleteTranscripts: true, quarantine: true });
  await deleteOne("cross-b", { retentionHours: 168, deleteTranscripts: true, quarantine: true });
  const entries = await listTrash();
  assert.equal(entries.length, 1);
  const restored = await restoreTrashEntry(entries[0]!.entryId);
  assert.equal(restored.ok, true);
  assert.ok(existsSync(file));
  for (const name of ["cross-a", "cross-b"]) {
    assert.ok(existsSync(join(PASEO_HOME_DIR, "agents", "ws", `${name}.json`)), `${name} record restored`);
    await rm(join(PASEO_HOME_DIR, "agents", "ws", `${name}.json`), { force: true });
  }
  await rm(file, { force: true });
});

test("corrupt trash manifest with unsafe entry id fails closed", async () => {
  const manifestPath = join(PASEO_HOME_DIR, "plugin-data", "archive-purge", "trash-manifest.json");
  await mkdir(join(PASEO_HOME_DIR, "plugin-data", "archive-purge"), { recursive: true });
  await writeFile(manifestPath, JSON.stringify([{ entryId: "../evil", agentId: "x", trashedAt: new Date().toISOString(), items: [], records: [], totalBytes: 0 }]));
  await assert.rejects(listTrash());
  const file = await fixtureFile(join(root, "elsewhere9", `2026-01-01T00-00-00-000Z_${id(51)}.jsonl`));
  await agent("corrupt-guard", OLD, id(51), file);
  const summary = await purge({ retentionHours: 168, deleteTranscripts: true, quarantine: true });
  assert.equal(summary.deletedThreads, 0);
  assert.ok(summary.failures >= 1);
  assert.ok(existsSync(join(PASEO_HOME_DIR, "agents", "ws", "corrupt-guard.json")));
  assert.ok(existsSync(file));
  await writeFile(manifestPath, "[]");
  await deleteOne("corrupt-guard", { retentionHours: 168, deleteTranscripts: true });
});

test("partial trash expiry failure is counted and entry retained", async () => {
  const file = await fixtureFile(join(root, "elsewhere8", `2026-01-01T00-00-00-000Z_${id(52)}.jsonl`));
  await agent("expire-fail", OLD, id(52), file);
  await purge({ retentionHours: 168, deleteTranscripts: true, quarantine: true });
  assert.equal((await listTrash()).length, 1);
  const manifestPath = join(PASEO_HOME_DIR, "plugin-data", "archive-purge", "trash-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest[0].trashedAt = new Date(Date.now() - 60 * 86_400_000).toISOString();
  await writeFile(manifestPath, JSON.stringify(manifest));
  const trashDir = join(PASEO_HOME_DIR, "plugin-data", "archive-purge", "trash");
  await chmod(trashDir, 0o500);
  try {
    const run = await purge({ retentionHours: 168, deleteTranscripts: true, trashTtlDays: 30 });
    assert.equal(run.expiredTrashEntries, 0);
    assert.ok(run.failures >= 1);
    assert.equal((await listTrash()).length, 1);
  } finally {
    await chmod(trashDir, 0o700);
  }
  await emptyTrash();
});

test("run history keeps newest first", async () => {
  const base = { deletedThreads: 1, deletedTranscriptFiles: 2, skippedThreads: 0, pinnedThreads: 0, deferredThreads: 0, freedBytes: 3, failures: 0, error: null };
  await appendHistory({ ...base, at: "2026-01-01T00:00:00.000Z" });
  await appendHistory({ ...base, at: "2026-01-02T00:00:00.000Z" });
  const history = await readHistory();
  assert.equal(history.length, 2);
  assert.equal(history[0]?.at, "2026-01-02T00:00:00.000Z");
});
