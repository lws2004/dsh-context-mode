# dsh-context-mode

本机 fork，基线 `52sujiu/dsh-context-mode@0.5.3`，已改造为本机架构：

1. **引擎 in-process 加载**（默认 `inprocess: true`）：运行时从本包正式依赖 `context-mode@2.2.21` 的 `pi/index.js` 导入引擎，按 Session 建独立实例，cwd 取自 `ctx.workingDirectory.get(session)`。projectKey 因此锚定到各 workspace 的 git 根，不再落到 server 启动目录（HOME）。不 vendor、不 spawn 私有 server；引擎版本随本包依赖锁定，路径可用 `enginePath` 覆盖，`inprocess: false` 可回退到 agent-MCP 工具。
2. **DSH 治理层**：Bash 洪泛路由、大输出 spill、压缩前 transcript 归档、CJK 参数分段、bundled skill、system prompt 路由段。9 个 `ctx_*` 工具由本包用 `ctx.tools.register` 注册；需同时从 magpie 的 context-mode server 的 `agents` 中移除 `dsh`，避免同名工具冲突（freehand 可保留）。
3. `systemPrompt.section` 的 `order` 优先读 `TOOLS_SDK`，保留旧内核 `TOOL_CORDIS` 兼容；保留上游包名/bundle id，profile 用 link 覆盖安装。
4. 默认隐藏维护类 skill（diagnostics/purge/analytics/stats/upgrade），日常只暴露 context-mode/ctx-index/ctx-search。

来源链：核心引擎是 `mksglu/context-mode`（npm `context-mode`）。pi 侧用 `piExtension` 在进程内加载；DSH 侧 fork `52sujiu/dsh-context-mode` 做宿主适配，同样 in-process 加载引擎，但用 DSH 的 `tools`/`workingDirectory` 服务替代 pi 的事件与工具注册 API——两者同一上游的兄弟适配，非互相参考。

The context-mode engine is loaded in-process from this package's own declared
dependency `context-mode@2.2.21` (`pi/index.js`, `inprocess: true` by default). Each Session
gets its own engine instance whose cwd comes from `ctx.workingDirectory.get(session)`,
so projectKey resolves against that workspace's git root instead of a shared
server launch directory. All 9 `ctx_*` tools are registered through
`ctx.tools.register`; remove `dsh` from the magpie context-mode server's
`agents` list to avoid duplicate names (freehand may stay). Set
`inprocess: false` to fall back to agent-MCP tools. The engine is a pinned
dependency, not vendored,
no private server. The DSH governance layer adds Bash flood routing,
oversized-output containment, pre-compaction archiving, bundled skills,
and routing guidance.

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
`context-mode` dependency belongs to that package's bundle, which this adapter
imports but does not modify; it ships no Claude Code, Codex, or other host
integration of its own. In in-process mode the engine host is driven by DSH's
`tools` and `workingDirectory` services instead of pi's event API: each Session
gets a fresh engine instance bound to its real cwd, so projectKey is
sha256(<workspace git commonDir>)[:16]. Set `engineDataDir` to override
`CONTEXT_MODE_DATA_DIR` (default `~/.context-mode`). Vendoring was avoided:
the engine stays a runtime import of this package's pinned npm dependency.

## Compaction archiving
