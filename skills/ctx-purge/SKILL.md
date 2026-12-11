---
name: ctx-purge
description: |
  Purge the context-mode knowledge base. Permanently deletes indexed content by scope and resets stats.
  Destructive and irreversible; disabled by default in the DSH adapter.
  No dry-run or tool-level confirm field exists in the vendored engine.
  Trigger: /context-mode:ctx-purge
user-invocable: true
---

# Context Mode Purge

Permanently deletes context-mode data in the vendored DSH adapter. Three selectors are available:

- **Project** (`project: true`): wipes EVERYTHING — knowledge base, all session DB rows for every session, events markdown, and stats.
- **Session** (`session: "<id>"`): wipes ONLY the matching session's rows. Sibling sessions and project stats are preserved.
- **Source** (`source: "session/<id>/<layer>"`): wipes ONE indexed source. Other sources and sessions are preserved.

## Instructions

1. **Decide the selector first** with the user:
   - "Wipe just one session?" → ask for the `session` id.
   - "Wipe one indexed source?" → ask for the exact `source` label.
   - "Wipe the whole project?" → confirm `project: true` (this is the destructive, irreversible default).
2. **Warn the user about `project: true`**. Everything will be deleted:
   - FTS5 knowledge base (all indexed content from `ctx_index` and `ctx_batch`)
   - Session events DB (analytics, metadata, resume snapshots) for ALL sessions in the project
   - Session events markdown file
   - In-memory session stats + persisted stats file
3. Confirm the exact scope with the user immediately before the call. The vendored DSH
   tool has no `dryRun` or `confirm` parameter, so this user confirmation is the only safety gate.
4. Call the `mcp__context-mode__ctx_purge` MCP tool with one unambiguous selector:
   - Session: `{ session: "<id>" }` — deletes that session's rows.
   - Source: `{ source: "session/<id>/finding" }` — deletes one indexed source.
   - Project: `{ project: true }` — deletes everything; use only after explicit user approval.
5. Report the result to the user — the response lists exactly what was deleted.

## Schema rules

- One of `session`, `source`, or `project: true` must be chosen deliberately.
- `project: true` is the irreversible full wipe; never infer it from an ambiguous request.
- The upstream `confirm`, `scope`, and `sessionId` parameter names do not exist in the vendored DSH adapter.

## When to Use

- **Scoped (per-session)**: scratch acceptance scenarios, drill replays, isolating a polluted session without losing the main working session's stats.
- **Project**: KB contains stale or incorrect content polluting search results, switching between unrelated projects in the same session, completely fresh start.

## Important

- `ctx_purge` is the **only** way to delete session data. No other mechanism exists.
- `ctx_stats` is read-only — shows statistics only.
- `/clear` and `/compact` do NOT affect any context-mode data.
- There is no undo. Re-index content if you need it again.
