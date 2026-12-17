Archive purge permanently deletes threads some time after you archive them. In Paseo, archiving only hides a thread: its record and the agent's full transcript stay on disk and readable. With this plugin, archiving becomes a real delete after a delay you choose.

Every 15 minutes the plugin looks for threads that have been archived longer than your chosen time. It deletes each one with `paseo delete`, which removes the Paseo record. It can then also delete the transcript files that the agent provider wrote for that thread.

## Settings

Open Settings, then Plugins, then the cog on Archive purge. You can also search "Archive purge settings" in the Command Center.

- **Delete archived threads**: turns automatic deletion on or off. It is on by default.
- **Delete after**: how long a thread stays archived before deletion. Choose from 1 hour to 90 days. The default is 7 days.
- **Delete transcripts too**: also removes the provider's session files. It is on by default.
- **Move to trash first**: on by default. Transcripts (and a copy of the thread record) go to a restorable trash instead of being permanently deleted. Turn it off for immediate permanent deletion as before.
- **Max deletions per run**: safety cap (unlimited by default). Extra due threads wait for the next run.
- **Providers**: per-provider switches with archived/due counts, plus an optional per-provider retention time overriding the global one. A provider turned off is never deleted from — not by the schedule and not by Run now — and its transcripts are protected like a kept thread's.
- **Archived threads**: every archived thread with its provider, archived date and time remaining until deletion — or "due now", or "kept". Search by title/provider/id, filter by All/Due/Upcoming/Kept, and sort by oldest, next deletion or newest. Each row can be pinned (never delete) or deleted immediately (with confirmation); **Copy report** copies the visible list. Rows can also be selected (checkbox, or Select shown) to pin or delete many at once (with confirmation) — bulk delete ignores retention times, pins and provider exclusions for the selected threads. Nothing is deleted by viewing this list.
- **Trash**: entries deleted in quarantine mode, with file counts and sizes. Auto-empty permanently deletes entries older than the chosen age during runs (Never by default). Restore moves transcripts back and rewrites the thread record with the thread unarchived (so it is not immediately due again); it refuses to overwrite files recreated since, or to restore from an incomplete backup. Empty trash permanently deletes everything (with confirmation).
- **Status**: the next check time and the last runs (including threads skipped because their provider is off or pinned, deferred by the cap, and megabytes cleared).
- **Run now**: asks for confirmation, then deletes the due threads immediately, even when automatic deletion is off — except providers you toggled off and pinned threads, which are always kept. It is disabled when nothing is due. Every record is re-checked right before deletion, so a thread unarchived mid-run is spared.

## What it deletes

Deletion is permanent and cannot be undone — unless Move to trash is on, in which case transcripts sit in Trash until you restore or empty them. Unarchive a thread before its time is up to keep it; a thread unarchived during a run is also spared. Empty per-project session folders left behind are cleaned up.

With transcripts on, the plugin removes files and folders named with the thread's session ID in these locations:

- Claude Code: `~/.claude/projects`, `file-history`, `todos` and `session-env`, plus `CLAUDE_CONFIG_DIR` and the Claude homes made by the Account switcher plugin
- Codex: `~/.codex/sessions` and `~/.codex/archived_sessions`
- Pi: `~/.pi/agent/sessions`
- OMP: `~/.omp/agent/sessions`, including OMP profiles (`~/.omp/profiles/*/agent/sessions`), the XDG location (`$XDG_DATA_HOME/omp/sessions`) and `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR` overrides. The exact session file in the thread's persistence handle is also removed, which covers custom `sessionDir` settings, together with the sibling per-session folder OMP writes next to it (`<timestamp>_<id>/` containing `changes.jsonl`, blobs and local logs).
- Muse: `~/.local/share/muse/sessions`
- Antigravity: `~/.gemini/antigravity-cli`

A transcript that a kept thread still uses is never deleted. For other providers, only the Paseo record is removed.

## Data and limits

The plugin works only on the daemon host's files and sends nothing over the network. It stores its last run result, run history and trash entries in the Paseo plugin data folder.

It does not remove copies held in backups, synced folders, daemon logs or a provider's own cloud history. Shared stores that are not per-thread files are left alone: OMP's prompt-history and memory databases, its content-addressed blob store (`~/.omp/agent/blobs`, deduplicated across sessions — `omp gc` owns that cleanup), Codex's shared history file, and the daemon's own database (deleting a thread through `paseo delete` removes its timeline rows there).

Provider sub-agents cannot be purged on their own. Paseo distinguishes managed sub-agents (real Paseo agents spawned through host tools — archiving them writes the same archived record as any thread, so they appear here and are purged normally) from provider sub-agents (the children a provider like OMP spawns itself, e.g. with its task tool — they exist only as timeline items inside the parent thread). "Archive finished subagents" merely dismisses those items in the app's in-memory UI state; nothing is written to disk, so there is no archived record for this plugin to find. Dismissing them again after refreshing the app is expected upstream behavior. When the parent thread itself is purged with transcripts on, the children's session files are removed with it: OMP stores them inside the parent session's artifacts folder (the sibling `<timestamp>_<id>/` directory), which is deleted or trashed recursively along with the parent session file.

It needs the Paseo CLI on the daemon host. It looks in `~/.local/bin`, the Paseo app bundle and Homebrew, then on `PATH`. Set `PASEO_CLI` to override. It requires Paseo 0.18.2 or later and has been tested on macOS.
