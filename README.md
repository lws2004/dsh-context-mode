# dsh-context-mode

本机 fork，基线为 `52sujiu/dsh-context-mode@0.5.3`。修复点：

1. `systemPrompt.section` 的 `order` 优先读取 `TOOLS_SDK`，仍保留旧内核的 `TOOL_CORDIS` 兼容，避免 section order 失败导致整段插件 inactive。
2. 保留上游包名和 Cordis bundle id `dsh-context-mode`，本机 profile 用 link 方式覆盖安装。
3. 默认只启用上游 2.2.12 日常四件套 `ctx_execute` / `ctx_batch` / `ctx_index` / `ctx_search`，与上游名称保持一致，降低 schema 固定税。

上游说明见下文。

# context-mode for DSH

[![npm](https://img.shields.io/npm/v/dsh-context-mode)](https://www.npmjs.com/package/dsh-context-mode)
[![license](https://img.shields.io/npm/l/dsh-context-mode)](./LICENSE)

`dsh-context-mode` exposes a self-contained context-mode server as native
DeepSeek Harness tools. It registers a small daily `ctx_*` set at runtime and
adds model-facing routing guidance, so dsh-TUI can use sandboxed execution,
indexing, and FTS5 retrieval without a second MCP client. By default it
registers three user-invocable skills — `/context-mode`, `/ctx-index`, and
`/ctx-search`; diagnostics, purge, analytics, stats, upgrade, and web-fetch
skills stay off with their tools.

> **Part of a pair.** This is the *tool* half: the `ctx_*` tools, plus the
> archiver that files each compaction's transcript into the knowledge base.
> Its companion
> [`dsh-context-mode-compaction`](https://github.com/52sujiu/dsh-context-mode-compaction)
> is the *strategy* half: it replaces DSH's compaction engine so a checkpoint
> rebuilds the conversation instead of only summarizing it.
>
> **Install both.** Without the strategy package, the archive is still written
> but no checkpoint points at it; without this one, checkpoints point at an
> archive nothing fills.

The context-mode tools (`ctx_execute`, `ctx_batch`, `ctx_index`, `ctx_search`)
are provided by the agent's own MCP hub (magpie). This package installs the
DSH-side governance only: Bash flood routing, oversized-output containment,
pre-compaction archiving, bundled skills, and routing guidance. It discovers
the runtime tool names by raw-name suffix and caches the mapping until the
tools registry changes — no vendored engine and no private MCP bridge.

DSH-specific behavior layered on top:

- **CJK search.** Index/search wrappers segment CJK runs on both sides so
  Chinese queries match under FTS5.
- **Output containment.** Results above 40 KB are truncated to head + tail,
  the full text is spilled to disk, and the model is told how to read it back.

The adapter is MIT licensed.

## Install

```sh
dsh plugin --profile dsh-tui add dsh-context-mode
```

To get the full pair — this package plus the compaction strategy that turns a
checkpoint into a searchable transcript — add both and run the wiring step:

```sh
dsh plugin --profile dsh-tui add dsh-context-mode
dsh plugin --profile dsh-tui add dsh-context-mode-compaction
npx dsh-context-mode-compaction      # point the preset's compaction row here
```

Restart the profile afterwards either way. Removing a package removes its
profile row as well:

```sh
dsh plugin --profile dsh-tui remove dsh-context-mode
```

The bundled skills are registered with DSH's skill registry when the profile
provides the `skills` service; `/context-mode`, `/ctx-index`, `/ctx-search`
should appear in `/skills` after a restart. No build step runs at install time.

## Configuration

The tools come from the agent MCP hub (magpie); this package installs only
DSH-side governance. The row-level defaults are `enabled: true`, `precompact:
true`, empty `contextQueries`/`keepTools`, and `disabledTools` hiding the
maintenance skills (`ctx_doctor`, `ctx_insight`, `ctx_purge`, `ctx_resume`,
`ctx_stats`, `ctx_upgrade`).

Tool names are discovered at runtime by raw-name suffix (`ctx_execute`,
`ctx_batch`, `ctx_index`, `ctx_search`) and cached until the tools registry
changes — no server path, storage root, agent id, or handshake timeout here.
The mapping tolerates any MCP prefix (`mcp__<server>__<raw>`) or bare names.

Override the row's `config` in a profile patch when needed:

```yaml
- id: dsh-context-mode
  name: dsh-context-mode
  inject: [tools, systemPrompt]
  config:
    disabledTools: []   # opt every maintenance skill back in
```

Maintenance skills are suppressed by default: each bundled skill ships its
full description, so one nobody calls is a permanent token tax.

## Runtime behavior

The plugin starts one long-lived child process per DSH composition. It performs
MCP `initialize` and `tools/list`, registers each returned tool through the DSH
tool registry, and forwards every call over MCP stdio. The child is terminated
when the Cordis plugin is disposed.

The four daily tools are marked concurrency-safe, so independent calls may overlap.
`ctx_batch` is for grouping several independent analysis commands; it does not
expose the upstream `concurrency` parameter in this deployment.

Four of the nine `ctx_*` capabilities are exposed on DSH by default —
`ctx_execute`, `ctx_batch`, `ctx_index`, and `ctx_search`. The other
five capabilities are held back by `disabledTools` (see
[Configuration](#configuration)). Each registered tool carries DSH-specific
routing guidance in its
description, and the plugin injects a routing section plus a bundled
`context-mode` skill so the model reaches for these tools by default.

The adapter targets DSH only. Cross-platform code you may see inside the
`context-mode` dependency belongs to that package's prebuilt MCP server, which
this adapter does not modify; it ships no Claude Code, Codex, or other host
integration of its own. `CONTEXT_MODE_PLATFORM=pi` is set solely because upstream
only accepts its own platform ids, and `pi` is its neutral MCP-only id — every
store stays DSH-owned: `CONTEXT_MODE_DATA_DIR` isolates DSH data and the
`dsh` adapter pins project hashing to the configured workspace.

## Compaction archiving

Compaction replaces the live conversation with a generated summary and prunes
the events behind it, so anything the summary omits leaves the model's reach.
The plugin listens for `compaction/start` and files the transcript into the
knowledge base first, where `ctx_search` can still reach it afterwards.

Storage is layered rather than filtered — every transcript event is archived,
and the layers differ only in the `source` label they carry, so precision is
chosen at query time instead of at write time:

| Source | Contents |
| --- | --- |
| `session/<id>/constraint` | user messages — requirements, decisions, limits |
| `session/<id>/finding` | tool results and assistant prose stating a concrete value |
| `session/<id>/narrative` | remaining assistant prose — reasoning, plans |

Nothing is dropped at write, so a misclassification costs a query's precision
rather than the content itself. Harness-injected blocks (`<active_memory>`,
`<current_runtime_context>`, `<system-reminder>`, `<resume_snapshot>`) are the
one exception: they ride on `user/message`, are per-turn runtime noise rather
than transcript, and are discarded before layering. Set `precompact: false` to
turn archiving off entirely.

Archives written before 0.3.2 may contain those injected blocks. A one-shot
cleanup script removes them and leaves everything else alone:

```sh
node node_modules/dsh-context-mode/scripts/cleanup-injected.mjs --db <path>            # report only
node node_modules/dsh-context-mode/scripts/cleanup-injected.mjs --db <path> --apply    # delete
```

## Checkpoint transcript and archive index

A checkpoint keeps only a summary of the span it replaces, and the shipped
checkpoint format has no section for tool output — a long tool result survives
only as whatever the summarizing model chose to keep. `precompact` files that
same span into the knowledge base beforehand, but nothing told the model so,
and a summary that omits a detail reads as if the detail never existed.

Closing that gap is a **separate product**, not part of this package:

```sh
npm install dsh-context-mode-compaction