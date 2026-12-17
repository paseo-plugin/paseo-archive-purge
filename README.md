# Archive purge

A [Paseo](https://paseo.sh) plugin that permanently deletes threads, and optionally their provider transcripts, a set time after you archive them.

Archiving in Paseo only hides a thread: its record and the agent's transcript stay on disk. Archive purge turns that into a real delete after a delay you choose, checked every 15 minutes.

- **Delete on a schedule.** Pick from 1 hour to 90 days (7 days by default), or give a provider its own retention time.
- **Keep what matters.** Pin threads, turn a provider off, or cap deletions per run.
- **Restorable trash.** Move to trash first is on by default: transcripts and a copy of the thread record go to Trash, where you can restore them or auto-empty them later.
- **Inspect before deleting.** See every archived thread with its countdown, search/filter/sort, copy the visible list as a report, or delete selected threads after confirmation.
- **Transcript cleanup.** Removes Claude Code, Codex, Pi, OMP (including the session's sibling artifact folder), Muse and Antigravity session files, while protecting transcripts still used by a kept thread.

See [OVERVIEW.md](OVERVIEW.md) for full settings, deletion scope and limits.

## Requirements

- Paseo 0.18.2 or later.
- The Paseo CLI on the daemon host. It looks in `~/.local/bin`, the Paseo app bundle and Homebrew, then on `PATH`; set `PASEO_CLI` to override.

## Install

```bash
paseo plugin install github:agarwalbikram/paseo-archive-purge
```

## Use

Open **Settings → Plugins → Archive purge**, or search **Archive purge settings** in the Command Center. The page shows the next deletion, automatic and per-provider settings, archived threads, trash and recent runs. **Run now** asks for confirmation and deletes due threads immediately; providers turned off and pinned threads are always kept.

## Data and limits

The plugin works only on the daemon host's files and sends nothing over the network. Deletion is permanent unless **Move to trash first** is on. Copies in provider cloud history, backups, synced folders, shared stores (such as OMP's blob store) and provider sub-agent timeline items are not removed. See [OVERVIEW.md](OVERVIEW.md#data-and-limits) for details.

## Develop

```bash
npm install
npm run typecheck
npm test
paseo plugin install "$PWD"
paseo plugin logs archive-purge
```
