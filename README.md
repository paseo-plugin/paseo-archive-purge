# Archive purge

A Paseo plugin that permanently deletes threads, and optionally their provider transcripts, a set time after you archive them. See [OVERVIEW.md](OVERVIEW.md) for behavior and settings.

## Install

```bash
paseo plugin add git:HMDRAMS-DEV/paseo-archive-purge
```

## Develop

```bash
npm install
npm run typecheck
npm test
paseo plugin install "$PWD"
paseo plugin logs archive-purge
```
