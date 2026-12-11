# dsh-context-mode

本机 fork，基线为 `52sujiu/dsh-context-mode@0.5.3`。修复点：

1. `systemPrompt.section` 的 `order` 不再直接信任 `getSectionOrder('TOOL_CORDIS')`；当前 DSH 内核返回非有限值时会依次回退到 `TOOL` / `TOOLS`，最后用 `5000`，避免整段插件因 section order 失败而 inactive。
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

The engine is vendored: `vendor/context-mode/` carries the source and this
package vendors the upstream prebuilt server. There is **no `context-mode`
npm dependency** at runtime, and the eighteen upstream platform adapters
(Claude Code, Codex, Gemini CLI, …) are vendored but unused — DSH is the only
supported host.

Two DSH-specific changes sit on top of the vendored engine:

- **CJK search.** Upstream indexes with `porter unicode61` and `trigram`, so
  Chinese queries largely fail (a run of Han characters becomes one token, and
  the trigram table cannot match two-character words). The adapter segments CJK
  text on both sides of the index, which took a five-query Chinese benchmark
  from 2/5 to 5/5.
- **Output containment.** Results above 40 KB are truncated to head + tail, the
  full text is spilled to disk, and the model is told how to read it back.

See [`LICENSING.md`](./LICENSING.md): the adapter is MIT, the vendored engine is
Elastic License 2.0.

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

The npm package ships a prebuilt `vendor/context-mode/server.mjs`, so no
build step runs at install time. The bundled skills are registered with DSH's
skill registry when the profile provides the `skills` service and their tools
are enabled; with defaults, `/context-mode`, `/ctx-index`, and `/ctx-search`
should appear in `/skills` after a restart.

## Configuration

The default patch starts the bridge with:

- `enabled: true`
- the vendored `context-mode/server.mjs` (upstream 2.2.12)
- the current working directory as the project directory
- `~/.dsh/context-mode` as the isolated database root
- `agentId: dsh` via a local vendored adapter patch; project scope comes from `projectDir` / spawn cwd
- a 60-second initialize and tool-catalog timeout
- `disabledTools: [ctx_doctor, ctx_purge, ctx_resume, ctx_stats, ctx_upgrade]`

Maintenance tools are disabled by default. `ctx_upgrade` is intentionally disabled for the vendored DSH adapter: upstream assumes a host package manager, which DSH does not provide here.


Override the row's `config` in a profile patch when needed:

```yaml
- id: dsh-context-mode
  name: dsh-context-mode
  inject: [tools, systemPrompt]
  config:
    projectDir: /absolute/path/to/worktree
    storageDir: /absolute/path/to/context-mode-data
    agentId: dsh        # local vendored adapter; no external agent dependency
    handshakeTimeoutMs: 120000
    disabledTools: []          # opt every tool back in (eleven total)
```

### Why some tools are off by default

Every registered tool ships its full schema on every request, so a tool nobody
calls is a permanent token tax. The daily set follows Freehand's instruction:
`ctx_execute`, `ctx_batch`, `ctx_index`, and `ctx_search`. The remaining
tools stay in the vendored engine and can be opted back in explicitly. Their
skills are suppressed with them, since a skill that teaches a model to call an
unregistered tool helps nobody.

Measured catalog size: all eleven tools are 17,085 description characters plus
10,018 schema characters; the four-tool daily set reduces schema tax to 5,507
characters. Routing hints live once in the system prompt, not once per tool.

The tools behind `disabledTools` stay in the vendored engine; only their DSH
registration is skipped. Set `disabledTools: []` to restore all eleven.

`serverPath` is available for local development and pinned deployments. It may
be an absolute path or a path relative to the profile process directory.

## Runtime behavior

The plugin starts one long-lived child process per DSH composition. It performs
MCP `initialize` and `tools/list`, registers each returned tool through the DSH
tool registry, and forwards every call over MCP stdio. The child is terminated
when the Cordis plugin is disposed.

Context-mode analysis, indexing, search, and diagnostics tools are marked concurrency-safe so independent model tool calls may overlap. `ctx_purge` and `ctx_upgrade` remain exclusive because they mutate stored data or the installation.
`ctx_batch` additionally parallelizes its own command batch through its `concurrency` parameter.

Four of the nine `ctx_*` capabilities are exposed on DSH by default —
`ctx_execute`, `ctx_batch`, `ctx_index`, and `ctx_search`. The other
seven capabilities are held back by `disabledTools` (see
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
npx dsh-context-mode-compaction
```

`dsh-context-mode-compaction` supplies the compaction engine that writes the
transcript and the index; this package supplies the archiver that stores what
those pointers name, and the `ctx_search` tool that reads it back. The two are
independent — install both for the full path.

See [dsh-context-mode-compaction](https://www.npmjs.com/package/dsh-context-mode-compaction)
for the checkpoint format, the tuning constants, and the preset wiring.

## Deferred tools

Native DSH packages installed on this machine do not expose a deferred-tool or
`tool_search` registration API. The only local option found is the third-party
`@yilinxiao/dsh-mcp-lazy` bridge, whose public evidence is token-savings only;
it lacks task-quality data and would add a second routing layer. This fork keeps
the small fixed four-tool set instead. Details:
[`docs/DEFERRED-TOOL-INVESTIGATION.md`](./docs/DEFERRED-TOOL-INVESTIGATION.md).

## Development

```sh
pnpm install
pnpm build
```

The plugin needs Node `^22.19 || >=24`. The upstream package installs
`better-sqlite3`; a native build may be required on platforms without a
prebuilt binary.

## License

MIT for this adapter. The runtime dependency keeps its own license and terms;
see the upstream `context-mode` package.
