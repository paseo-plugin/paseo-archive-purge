/// <reference types="node" />
import { execCommand } from "@getpaseo/plugin/server";
import { cp, lstat, mkdir, readFile, readdir, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import type { RunSummary } from "../shared/purge";

const HOME = homedir();
const PASEO_HOME = process.env.PASEO_HOME || join(HOME, ".paseo");
const AGENTS_DIR = join(PASEO_HOME, "agents");
const STATE_DIR = join(PASEO_HOME, "plugin-data", "archive-purge");
const STATE_FILE = join(STATE_DIR, "state.json");
const HISTORY_FILE = join(STATE_DIR, "history.json");
const TRASH_DIR = join(STATE_DIR, "trash");
const TRASH_MANIFEST_FILE = join(STATE_DIR, "trash-manifest.json");
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const HOUR_MS = 3_600_000;

interface AgentRecord {
  id: string;
  file: string;
  archivedAt: string | null;
  provider: string | null;
  title: string | null;
  sessionId: string | null;
  /** Exact provider session file from the persistence handle (Pi/OMP: sessionFile), if path-like. */
  sessionFile: string | null;
}

/** The handle's nativeHandle as a filesystem path, or null when it is an opaque id (e.g. a plugin: handle). */
export function handlePathOf(persistence: unknown): string | null {
  const raw = (persistence ?? {}) as { nativeHandle?: unknown };
  if (typeof raw.nativeHandle !== "string") return null;
  const handle = raw.nativeHandle;
  if (handle.startsWith("~/")) return join(HOME, handle.slice(2));
  return isAbsolute(handle) ? handle : null;
}

/** Provider session id from the record's persistence block, unwrapping plugin providers' JSON handles. */
function sessionIdOf(persistence: unknown): string | null {
  const p = (persistence ?? {}) as { sessionId?: unknown; nativeHandle?: unknown };
  const raw = typeof p.sessionId === "string" ? p.sessionId : typeof p.nativeHandle === "string" ? p.nativeHandle : null;
  if (!raw) return null;
  if (raw.startsWith("plugin:")) {
    try {
      const data = JSON.parse(raw.slice(7))?.data ?? {};
      const id = data.sessionId ?? data.conversationId;
      return typeof id === "string" ? id : null;
    } catch {
      return null;
    }
  }
  // Pi/OMP handles carry the session file path as nativeHandle; sessions are named by id in the basename.
  if (raw.startsWith("/") || raw.startsWith("~/") || /^[a-z]:[\\/]/i.test(raw)) {
    const base = raw.split(/[\\/]/).pop() ?? "";
    return base.match(UUID)?.[0] ?? raw.match(UUID)?.[0] ?? null;
  }
  return raw;
}

function parseAgentRecord(file: string, text: string): AgentRecord | null {
  try {
    const d = JSON.parse(text);
    if (typeof d.id !== "string") return null;
    return {
      id: d.id,
      file,
      archivedAt: typeof d.archivedAt === "string" ? d.archivedAt : null,
      provider: typeof d.provider === "string" ? d.provider : null,
      title: typeof d.title === "string" ? d.title : typeof d.name === "string" ? d.name : null,
      sessionId: sessionIdOf(d.persistence),
      sessionFile: handlePathOf(d.persistence),
    };
  } catch {
    return null;
  }
}

async function readAgentFile(file: string): Promise<AgentRecord | null> {
  const text = await readFile(file, "utf8").catch(() => null);
  return text === null ? null : parseAgentRecord(file, text);
}

async function readAgents(): Promise<AgentRecord[]> {
  const out: AgentRecord[] = [];
  const dirs = await readdir(AGENTS_DIR).catch(() => [] as string[]);
  for (const dir of dirs) {
    const files = await readdir(join(AGENTS_DIR, dir)).catch(() => [] as string[]);
    for (const name of files) {
      if (!name.endsWith(".json")) continue;
      const file = join(AGENTS_DIR, dir, name);
      const record = await readAgentFile(file);
      if (record) out.push(record);
    }
  }
  return out;
}

export function isDue(agent: AgentRecord, retentionHours: number, now = Date.now()): boolean {
  if (!agent.archivedAt) return false;
  const at = Date.parse(agent.archivedAt);
  return Number.isFinite(at) && now - at >= retentionHours * HOUR_MS;
}

/** Provider bucket for toggles: unknown providers group under "other". */
export function providerKey(agent: Pick<AgentRecord, "provider">): string {
  return agent.provider ?? "other";
}

export interface PurgeOptions {
  retentionHours: number;
  deleteTranscripts: boolean;
  disabledProviders?: string[];
  pinnedIds?: string[];
  providerRetention?: Record<string, number>;
  quarantine?: boolean;
  maxPerRun?: number;
  trashTtlDays?: number;
}

/** Retention for one thread: per-provider override, else the global default. */
export function retentionFor(agent: Pick<AgentRecord, "provider">, opts: PurgeOptions): number {
  return opts.providerRetention?.[providerKey(agent)] ?? opts.retentionHours;
}

export async function summarize(retentionHours: number, disabledProviders: string[] = [], pinnedIds: string[] = [], providerRetention: Record<string, number> = {}) {
  const disabled = new Set(disabledProviders);
  const pinned = new Set(pinnedIds);
  const agents = await readAgents();
  const byProvider = new Map<string, { provider: string; archivedThreads: number; dueThreads: number }>();
  let dueThreads = 0;
  for (const agent of agents) {
    if (!agent.archivedAt) continue;
    const key = providerKey(agent);
    const row = byProvider.get(key) ?? { provider: key, archivedThreads: 0, dueThreads: 0 };
    row.archivedThreads++;
    const retention = providerRetention[key] ?? retentionHours;
    if (isDue(agent, retention) && !disabled.has(key) && !pinned.has(agent.id)) {
      row.dueThreads++;
      dueThreads++;
    }
    byProvider.set(key, row);
  }
  return {
    archivedThreads: agents.filter((a) => a.archivedAt).length,
    dueThreads,
    providers: [...byProvider.values()].sort((a, b) => a.provider.localeCompare(b.provider)),
  };
}

/** Every archived thread with countdown to deletion, oldest archival first. Deletes nothing. */
export async function archivedList(opts: PurgeOptions) {
  const disabled = new Set(opts.disabledProviders ?? []);
  const pinned = new Set(opts.pinnedIds ?? []);
  const now = Date.now();
  const agents = (await readAgents()).filter((a) => a.archivedAt && Number.isFinite(Date.parse(a.archivedAt)));
  agents.sort((a, b) => Date.parse(a.archivedAt as string) - Date.parse(b.archivedAt as string));
  const threads = agents.map((a) => {
    const dueAtMs = Date.parse(a.archivedAt as string) + retentionFor(a, opts) * HOUR_MS;
    const providerEnabled = !disabled.has(providerKey(a));
    const isPinned = pinned.has(a.id);
    return {
      id: a.id,
      provider: a.provider,
      title: a.title,
      archivedAt: a.archivedAt as string,
      dueAt: new Date(dueAtMs).toISOString(),
      remainingMs: dueAtMs - now,
      due: dueAtMs <= now,
      providerEnabled,
      pinned: isPinned,
      sessionId: a.sessionId,
    };
  });
  return { threads, totalArchived: threads.length, totalDue: threads.filter((t) => t.due && t.providerEnabled && !t.pinned).length };
}

function expandHome(value: string): string {
  const v = value.trim();
  if (v === "~") return HOME;
  if (v.startsWith("~/")) return join(HOME, v.slice(2));
  // Relative overrides resolve against the daemon's cwd in Paseo; HOME is the safe guess here.
  return isAbsolute(v) ? v : join(HOME, v);
}

async function subdirs(dir: string): Promise<string[]> {
  return readdir(dir, { withFileTypes: true })
    .then((entries) => entries.filter((e) => e.isDirectory()).map((e) => e.name))
    .catch(() => [] as string[]);
}

/**
 * OMP session folders, mirroring Paseo's OMP session resolution
 * (providers/omp/session-descriptor.ts) minus per-cwd settings.json `sessionDir`,
 * which the exact session-file deletion covers. Enumerating profiles on disk also
 * finds providers configured only in Paseo (their env never reaches this plugin).
 */
export async function ompSessionRoots(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const roots: string[] = [];
  if (env.PI_CODING_AGENT_SESSION_DIR?.trim()) roots.push(expandHome(env.PI_CODING_AGENT_SESSION_DIR));

  const profile = (env.OMP_PROFILE ?? env.PI_PROFILE)?.trim();
  const validProfile =
    profile && profile !== "default" && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(profile) && profile !== "." && profile !== ".." ? profile : undefined;
  const configDir = env.PI_CONFIG_DIR?.trim();
  const configRoot = configDir ? (isAbsolute(configDir) ? configDir : join(HOME, configDir)) : join(HOME, ".omp");
  const agentDir = validProfile
    ? join(configRoot, "profiles", validProfile, "agent")
    : env.PI_CODING_AGENT_DIR?.trim()
      ? expandHome(env.PI_CODING_AGENT_DIR)
      : join(configRoot, "agent");
  roots.push(join(agentDir, "sessions"));
  roots.push(join(configRoot, "agent", "sessions"));
  for (const name of await subdirs(join(configRoot, "profiles"))) roots.push(join(configRoot, "profiles", name, "agent", "sessions"));

  const xdgRoot = join(env.XDG_DATA_HOME?.trim() ? expandHome(env.XDG_DATA_HOME) : join(HOME, ".local", "share"), "omp");
  roots.push(join(xdgRoot, "sessions"));
  for (const name of await subdirs(join(xdgRoot, "profiles"))) roots.push(join(xdgRoot, "profiles", name, "sessions"));
  return [...new Set(roots)];
}

/** Folders where providers keep transcripts, keyed by session id in file or folder names. */
async function transcriptRoots(): Promise<string[]> {
  const claudeHomes = [join(HOME, ".claude")];
  const accounts = join(PASEO_HOME, "account-switcher", "accounts");
  for (const id of await readdir(accounts).catch(() => [] as string[])) claudeHomes.push(join(accounts, id, "claude"));
  if (process.env.CLAUDE_CONFIG_DIR) claudeHomes.push(process.env.CLAUDE_CONFIG_DIR);
  return [
    ...claudeHomes.flatMap((h) => [join(h, "projects"), join(h, "file-history"), join(h, "todos"), join(h, "session-env")]),
    join(HOME, ".codex", "sessions"),
    join(HOME, ".codex", "archived_sessions"),
    join(HOME, ".pi", "agent", "sessions"),
    join(HOME, ".local", "share", "muse", "sessions"),
    ...["conversations", "brain", "annotations", "presence"].map((d) => join(HOME, ".gemini", "antigravity-cli", d)),
    // OMP: ~/.omp/agent/sessions (+ profiles, XDG and env-configured dirs)
    ...(await ompSessionRoots()),
  ];
}

/** Every file or folder under the roots whose name contains one of the session ids, attributed to that id. */
async function findTranscriptItems(sessionIds: Set<string>): Promise<{ path: string; sessionId: string }[]> {
  if (sessionIds.size === 0) return [];
  const items: { path: string; sessionId: string }[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const path = join(dir, entry.name);
      const hitId = (entry.name.match(UUID) ?? []).find((id: string) => sessionIds.has(id));
      if (hitId) {
        items.push({ path, sessionId: hitId });
      } else if (entry.isDirectory() && !entry.isSymbolicLink()) {
        await walk(path);
      }
    }
  };
  for (const root of await transcriptRoots()) await walk(root);
  return items;
}

async function dirSize(path: string): Promise<number> {
  const stat = await lstat(path).catch(() => null);
  if (!stat) return 0;
  if (!stat.isDirectory()) return stat.isSymbolicLink() ? 0 : stat.size;
  let total = 0;
  for (const entry of await readdir(path, { withFileTypes: true }).catch(() => [])) {
    total += entry.isDirectory() && !entry.isSymbolicLink() ? await dirSize(join(path, entry.name)) : entry.isFile() ? ((await lstat(join(path, entry.name)).catch(() => null))?.size ?? 0) : 0;
  }
  return total;
}

/** Remove now-empty per-project session folders left behind, never climbing above a sessions root. */
async function sweepEmptyDirs(parents: string[], roots: string[]): Promise<void> {
  const rootSet = new Set(roots);
  for (const start of new Set(parents)) {
    let dir = start;
    let first = true;
    while (dir && dir !== HOME && dir.length > 1) {
      if (rootSet.has(dir)) break;
      if (!first && roots.some((r) => r.startsWith(`${dir}/`))) break;
      if (!first && !roots.some((r) => dir.startsWith(`${r}/`))) break;
      try {
        await rmdir(dir);
      } catch {
        break;
      }
      first = false;
      dir = dirname(dir);
    }
  }
}

async function movePath(from: string, to: string): Promise<void> {
  await mkdir(dirname(to), { recursive: true });
  try {
    await rename(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    await cp(from, to, { recursive: true });
    await rm(from, { recursive: true, force: true });
  }
}

async function exists(path: string) {
  return lstat(path).then(() => true, () => false);
}

/** The Paseo CLI: an override, then common install locations, then PATH. */
async function paseoCli(): Promise<string> {
  if (process.env.PASEO_CLI) return process.env.PASEO_CLI;
  const candidates = [
    join(HOME, ".local", "bin", "paseo"),
    "/Applications/Paseo.app/Contents/Resources/bin/paseo",
    join(HOME, "Applications", "Paseo.app", "Contents", "Resources", "bin", "paseo"),
    "/opt/homebrew/bin/paseo",
    "/usr/local/bin/paseo",
  ];
  for (const path of candidates) if (await exists(path)) return path;
  return "paseo";
}

interface TrashEntry {
  entryId: string;
  /** First agent in the (possibly session-sharing) group. */
  agentId: string;
  sessionId: string | null;
  provider: string | null;
  title: string | null;
  trashedAt: string;
  /** Record backups: one per agent sharing this entry's session. */
  records: { agentId: string; relPath: string; file: string }[];
  items: { originalPath: string; trashRelPath: string }[];
  totalBytes: number;
}

async function readTrashManifest(): Promise<TrashEntry[]> {
  let text: string;
  try {
    text = await readFile(TRASH_MANIFEST_FILE, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Trash manifest is corrupt; refusing to modify trash.");
  }
  if (!Array.isArray(parsed)) throw new Error("Trash manifest is corrupt; refusing to modify trash.");
  return parsed.map((raw) => {
    const e = raw as Partial<TrashEntry> & { recordRelPath?: string };
    if (typeof e.entryId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(e.entryId) || typeof e.agentId !== "string" || !Array.isArray(e.items)) {
      throw new Error("Trash manifest is corrupt; refusing to modify trash.");
    }
    const records = Array.isArray(e.records) ? e.records : e.recordRelPath ? [{ agentId: e.agentId, relPath: e.recordRelPath, file: "record.json" }] : [];
    return { ...(e as TrashEntry), sessionId: typeof e.sessionId === "string" ? e.sessionId : null, records, totalBytes: typeof e.totalBytes === "number" ? e.totalBytes : 0 };
  });
}

async function writeTrashManifest(entries: TrashEntry[]) {
  await mkdir(STATE_DIR, { recursive: true });
  const tmp = `${TRASH_MANIFEST_FILE}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, JSON.stringify(entries, null, 2), { mode: 0o600 });
  await rename(tmp, TRASH_MANIFEST_FILE);
}

export async function listTrash() {
  const entries = await readTrashManifest();
  return entries
    .map((e) => ({ entryId: e.entryId, agentId: e.agentId, provider: e.provider, title: e.title, trashedAt: e.trashedAt, fileCount: e.items.length, totalBytes: e.totalBytes }))
    .sort((a, b) => b.trashedAt.localeCompare(a.trashedAt));
}

export async function restoreTrashEntry(entryId: string): Promise<{ ok: boolean; message: string | null }> {
  const entries = await readTrashManifest();
  const entry = entries.find((e) => e.entryId === entryId);
  if (!entry) return { ok: false, message: "Trash entry not found." };
  const entryDir = join(TRASH_DIR, entry.entryId);
  // Preflight: refuse to overwrite newer files, and refuse partial restores with missing backups.
  const conflicts = entry.items.filter((item) => item.originalPath);
  let conflictCount = 0;
  let missingCount = 0;
  for (const item of conflicts) {
    if (await exists(item.originalPath)) conflictCount++;
    if (!(await exists(join(entryDir, item.trashRelPath)))) missingCount++;
  }
  for (const record of entry.records) {
    if (!(await exists(join(PASEO_HOME, record.relPath))) && !(await exists(join(entryDir, record.file)))) missingCount++;
  }
  if (conflictCount) return { ok: false, message: `Restore refused: ${conflictCount} file(s) already exist at their original locations.` };
  if (missingCount) return { ok: false, message: `Restore refused: ${missingCount} backup file(s) missing from trash.` };
  try {
    for (const item of entry.items) {
      await movePath(join(entryDir, item.trashRelPath), item.originalPath);
    }
    for (const record of entry.records) {
      const recordPath = join(PASEO_HOME, record.relPath);
      if (!(await exists(recordPath))) {
        const recordText = await readFile(join(entryDir, record.file), "utf8");
        // Restore unarchived so a restored thread is not immediately due again.
        let restoredText = recordText;
        try {
          const parsed = JSON.parse(recordText) as Record<string, unknown>;
          if ("archivedAt" in parsed) restoredText = JSON.stringify({ ...parsed, archivedAt: null });
        } catch {
          // Keep the original text.
        }
        await mkdir(dirname(recordPath), { recursive: true });
        await writeFile(recordPath, restoredText);
      }
    }
    await rm(entryDir, { recursive: true, force: true });
    await writeTrashManifest(entries.filter((e) => e.entryId !== entryId));
    return { ok: true, message: null };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

/** Permanently removes trash entries older than the TTL. Called at the start of every deletion run. */
export async function expireTrashEntries(ttlDays: number) {
  if (!ttlDays || ttlDays <= 0) return { removedEntries: 0, freedBytes: 0, failures: 0 };
  const entries = await readTrashManifest();
  const cutoff = Date.now() - ttlDays * 86_400_000;
  const expired = entries.filter((e) => Date.parse(e.trashedAt) < cutoff);
  if (!expired.length) return { removedEntries: 0, freedBytes: 0, failures: 0 };
  const removed: TrashEntry[] = [];
  let failures = 0;
  for (const entry of expired) {
    try {
      await rm(join(TRASH_DIR, entry.entryId), { recursive: true, force: true });
      removed.push(entry);
    } catch (error) {
      failures++;
      console.error(`archive-purge: couldn't expire trash entry ${entry.entryId}:`, error instanceof Error ? error.message : error);
    }
  }
  if (removed.length) await writeTrashManifest(entries.filter((e) => !removed.includes(e)));
  return { removedEntries: removed.length, freedBytes: removed.reduce((sum, e) => sum + e.totalBytes, 0), failures };
}

export async function emptyTrash() {
  const entries = await readTrashManifest();
  const freedBytes = entries.reduce((sum, e) => sum + e.totalBytes, 0);
  await rm(TRASH_DIR, { recursive: true, force: true });
  await writeTrashManifest([]);
  return { removedEntries: entries.length, freedBytes };
}

interface DeletionOutcome {
  deletedThreads: number;
  deletedTranscriptFiles: number;
  freedBytes: number;
  expiredTrashEntries: number;
  failures: number;
  /** Targets skipped because the record changed (unarchived/vanished) after listing. */
  raced: number;
}

/**
 * Deletes the given threads' records (re-verified fresh from disk first) and,
 * when asked, their transcripts — permanently or into trash by agent.
 * Sessions still used by any non-target thread are protected.
 */
async function executeDeletion(targets: AgentRecord[], allAgents: AgentRecord[], opts: PurgeOptions & { requireDue: boolean }): Promise<DeletionOutcome> {
  const quarantine = opts.quarantine === true;
  let expired = { removedEntries: 0, freedBytes: 0, failures: 0 };
  if (opts.trashTtlDays && opts.trashTtlDays > 0) {
    try {
      expired = await expireTrashEntries(opts.trashTtlDays);
    } catch (error) {
      console.error("archive-purge: trash expiry failed:", error instanceof Error ? error.message : error);
    }
  }
  const cli = targets.length ? await paseoCli() : "paseo";
  // Trash entries group threads sharing one provider session — seeded from the existing manifest,
  // so grouping holds across separate runs too. The cache is the single in-memory manifest copy.
  const trashedAt = new Date().toISOString();
  let manifestCache: TrashEntry[] | null = null;
  let manifestBlocked = false;
  if (quarantine) {
    try {
      manifestCache = await readTrashManifest();
    } catch {
      manifestCache = [];
      manifestBlocked = true;
    }
  }
  const entryByKey = new Map<string, TrashEntry>();
  for (const e of manifestCache ?? []) if (e.sessionId) entryByKey.set(e.sessionId, e);
  const entryFor = (agent: AgentRecord): TrashEntry => {
    const key = agent.sessionId ?? `agent:${agent.id}`;
    let entry = entryByKey.get(key);
    if (!entry) {
      const entryId = `${Date.now()}-${agent.id.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 36)}`;
      entry = { entryId, agentId: agent.id, sessionId: agent.sessionId, provider: agent.provider, title: agent.title, trashedAt, records: [], items: [], totalBytes: 0 };
      entryByKey.set(key, entry);
      manifestCache?.push(entry);
    }
    if (!entry.records.some((r) => r.agentId === agent.id)) {
      const file = entry.records.length === 0 ? "record.json" : `record-${agent.id.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 36)}.json`;
      entry.records.push({ agentId: agent.id, relPath: relative(PASEO_HOME, agent.file), file });
    }
    return entry;
  };

  const succeeded: { agent: AgentRecord; recordText: string }[] = [];
  let failures = expired.failures;
  let raced = 0;

  for (const agent of targets) {
    // Re-read right before deleting: the user may have unarchived it since listing.
    const fresh = await readAgentFile(agent.file);
    if (!fresh || !fresh.archivedAt || (opts.requireDue && !isDue(fresh, retentionFor(fresh, opts)))) {
      raced++;
      continue;
    }
    const recordText = await readFile(agent.file, "utf8").catch(() => "");
    if (quarantine && !recordText) {
      failures++;
      console.error(`archive-purge: couldn't back up ${agent.id} for quarantine; refusing to delete`);
      continue;
    }
    if (quarantine && manifestBlocked) {
      failures++;
      console.error(`archive-purge: trash manifest unreadable; refusing to delete ${agent.id}`);
      continue;
    }
    if (quarantine) {
      // Persist the backup + manifest entry BEFORE deleting the record, so an interruption stays recoverable.
      const entry = entryFor(fresh);
      const ref = entry.records.find((r) => r.agentId === fresh.id)!;
      try {
        const dir = join(TRASH_DIR, entry.entryId);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, ref.file), recordText, { mode: 0o600 });
        await writeTrashManifest(manifestCache!);
      } catch (error) {
        failures++;
        console.error(`archive-purge: couldn't back up ${agent.id} for quarantine; refusing to delete:`, error instanceof Error ? error.message : error);
        continue;
      }
    }
    try {
      await execCommand(cli, ["delete", agent.id], { timeout: 60_000 });
      if (await exists(agent.file)) throw new Error("record still present");
      succeeded.push({ agent: fresh, recordText });
    } catch (error) {
      failures++;
      console.error(`archive-purge: couldn't delete ${agent.id}:`, error instanceof Error ? error.message : error);
    }
  }

  // Protection is computed from SURVIVORS (failed/raced targets included), not from the original target list.
  const succeededIds = new Set(succeeded.map(({ agent }) => agent.id));
  const keptAgents = allAgents.filter((a) => !succeededIds.has(a.id));
  const kept = new Set(keptAgents.map((a) => a.sessionId).filter(Boolean));
  const keptFiles = new Set(keptAgents.map((a) => a.sessionFile).filter(Boolean));
  const protectedPaths = new Set<string>();
  for (const keptAgent of keptAgents) {
    if (!keptAgent.sessionFile) continue;
    protectedPaths.add(keptAgent.sessionFile);
    if (keptAgent.sessionFile.endsWith(".jsonl")) protectedPaths.add(keptAgent.sessionFile.slice(0, -".jsonl".length));
  }

  let files = 0;
  let freedBytes = expired.freedBytes;
  const touchedParents: string[] = [];
  if (opts.deleteTranscripts && succeeded.length) {
    const byPath = new Map<string, { agent: AgentRecord; kind: "exact" | "sibling" | "walk" }>();
    const addItem = (path: string, agent: AgentRecord, kind: "exact" | "sibling" | "walk") => {
      if (!byPath.has(path)) byPath.set(path, { agent, kind });
    };
    const sessions = new Set<string>();
    for (const { agent } of succeeded) {
      const sessionKept = agent.sessionId ? kept.has(agent.sessionId) : false;
      if (agent.sessionId && !sessionKept) sessions.add(agent.sessionId);
      if (agent.sessionFile && !keptFiles.has(agent.sessionFile) && !sessionKept) {
        addItem(agent.sessionFile, agent, "exact");
        // OMP also writes a sibling per-session dir (<timestamp>_<id>/changes.jsonl, blobs, local logs).
        const sibling = agent.sessionFile.endsWith(".jsonl") ? agent.sessionFile.slice(0, -".jsonl".length) : null;
        if (sibling && agent.sessionId && basename(sibling).includes(agent.sessionId)) addItem(sibling, agent, "sibling");
      }
    }
    const bySession = new Map(succeeded.map(({ agent }) => [agent.sessionId, agent] as const));
    for (const item of await findTranscriptItems(sessions)) {
      const owner = bySession.get(item.sessionId);
      if (owner) addItem(item.path, owner, "walk");
    }

    let counter = 0;
    for (const [path, { agent, kind }] of byPath) {
      if (protectedPaths.has(path) || [...protectedPaths].some((p) => p.startsWith(`${path}/`))) continue;
      const stat = await lstat(path).catch(() => null);
      if (!stat || (!stat.isFile() && !stat.isDirectory() && !stat.isSymbolicLink())) continue;
      // An exact handle must be a session file, never a directory to rm recursively.
      if (kind === "exact" && stat.isDirectory()) continue;
      const size = await dirSize(path);
      if (quarantine) {
        const entry = entryFor(agent);
        const rel = join(`f${counter++}`, basename(path));
        try {
          await movePath(path, join(TRASH_DIR, entry.entryId, rel));
        } catch (error) {
          failures++;
          console.error(`archive-purge: couldn't trash ${path}:`, error instanceof Error ? error.message : error);
          continue;
        }
        entry.items.push({ originalPath: path, trashRelPath: rel });
        entry.totalBytes += size;
      } else {
        try {
          await rm(path, { recursive: true, force: true });
        } catch (error) {
          failures++;
          console.error(`archive-purge: couldn't delete ${path}:`, error instanceof Error ? error.message : error);
          continue;
        }
      }
      if (!(await exists(path))) {
        files++;
        freedBytes += size;
        touchedParents.push(dirname(path));
      }
    }

    await sweepEmptyDirs(touchedParents, await transcriptRoots());
  }

  // Records were already backed up pre-delete; rewrite the manifest once with final item lists.
  if (quarantine && manifestCache && !manifestBlocked) {
    try {
      await writeTrashManifest(manifestCache);
    } catch (error) {
      failures++;
      console.error("archive-purge: couldn't finalize trash manifest:", error instanceof Error ? error.message : error);
    }
  }

  return { deletedThreads: succeeded.length, deletedTranscriptFiles: files, freedBytes, expiredTrashEntries: expired.removedEntries, failures, raced };
}

export async function purge(opts: PurgeOptions): Promise<RunSummary> {
  const disabled = new Set(opts.disabledProviders ?? []);
  const pinned = new Set(opts.pinnedIds ?? []);
  const agents = await readAgents();
  const dueAll = agents.filter((a) => isDue(a, retentionFor(a, opts)));
  const skipped = dueAll.filter((a) => disabled.has(providerKey(a)));
  const pinnedDue = dueAll.filter((a) => !disabled.has(providerKey(a)) && pinned.has(a.id));
  const eligible = dueAll
    .filter((a) => !disabled.has(providerKey(a)) && !pinned.has(a.id))
    .sort((a, b) => Date.parse(a.archivedAt as string) - Date.parse(b.archivedAt as string));
  const cap = opts.maxPerRun && opts.maxPerRun > 0 ? opts.maxPerRun : Number.POSITIVE_INFINITY;
  const targets = eligible.slice(0, cap);
  const outcome = await executeDeletion(targets, agents, { ...opts, requireDue: true });
  return {
    at: new Date().toISOString(),
    deletedThreads: outcome.deletedThreads,
    deletedTranscriptFiles: outcome.deletedTranscriptFiles,
    skippedThreads: skipped.length,
    pinnedThreads: pinnedDue.length,
    deferredThreads: eligible.length - targets.length + outcome.raced,
    freedBytes: outcome.freedBytes,
    expiredTrashEntries: outcome.expiredTrashEntries,
    failures: outcome.failures,
    error: null,
  };
}

/** Explicit single-thread deletion from the UI. Overrides pin/provider toggles; still requires the thread to be archived. */
export async function deleteOne(id: string, opts: PurgeOptions): Promise<RunSummary> {
  const agents = await readAgents();
  const target = agents.find((a) => a.id === id && a.archivedAt);
  const outcome = target ? await executeDeletion([target], agents, { ...opts, requireDue: false }) : { deletedThreads: 0, deletedTranscriptFiles: 0, freedBytes: 0, expiredTrashEntries: 0, failures: 0, raced: 0 };
  return {
    at: new Date().toISOString(),
    deletedThreads: outcome.deletedThreads,
    deletedTranscriptFiles: outcome.deletedTranscriptFiles,
    skippedThreads: 0,
    pinnedThreads: 0,
    deferredThreads: outcome.raced,
    freedBytes: outcome.freedBytes,
    expiredTrashEntries: outcome.expiredTrashEntries,
    failures: outcome.failures,
    error: null,
  };
}

/** Explicit bulk deletion of the selected archived threads. Overrides pin/provider toggles per thread. */
export async function deleteMany(ids: string[], opts: PurgeOptions): Promise<RunSummary> {
  const agents = await readAgents();
  const wanted = new Set(ids);
  const targets = agents.filter((a) => wanted.has(a.id) && a.archivedAt);
  const outcome = targets.length ? await executeDeletion(targets, agents, { ...opts, requireDue: false }) : { deletedThreads: 0, deletedTranscriptFiles: 0, freedBytes: 0, expiredTrashEntries: 0, failures: 0, raced: 0 };
  return {
    at: new Date().toISOString(),
    deletedThreads: outcome.deletedThreads,
    deletedTranscriptFiles: outcome.deletedTranscriptFiles,
    skippedThreads: 0,
    pinnedThreads: 0,
    deferredThreads: outcome.raced,
    freedBytes: outcome.freedBytes,
    expiredTrashEntries: outcome.expiredTrashEntries,
    failures: outcome.failures,
    error: null,
  };
}

export async function readLastRun(): Promise<RunSummary | null> {
  try {
    return JSON.parse(await readFile(STATE_FILE, "utf8"));
  } catch {
    return null;
  }
}

export async function writeLastRun(summary: RunSummary) {
  await mkdir(STATE_DIR, { recursive: true });
  await writeFile(STATE_FILE, JSON.stringify(summary, null, 2), { mode: 0o600 });
}

export async function readHistory(): Promise<RunSummary[]> {
  try {
    const parsed = JSON.parse(await readFile(HISTORY_FILE, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function appendHistory(summary: RunSummary) {
  const history = [summary, ...(await readHistory())].slice(0, 20);
  await mkdir(STATE_DIR, { recursive: true });
  await writeFile(HISTORY_FILE, JSON.stringify(history, null, 2), { mode: 0o600 });
}
