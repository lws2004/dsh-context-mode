# dsh-context-mode

本机 fork，基线 `52sujiu/dsh-context-mode@0.5.3`，已改造为本机架构：

1. **工具由 agent 自带 MCP 提供**（magpie hub 的 context-mode server），本包不再 spawn 私有 server、不再内置 vendored 引擎；按 raw-name 后缀运行时发现工具名并缓存。
2. **只保留 DSH 治理层**：Bash 洪泛路由、大输出 spill、压缩前 transcript 归档、CJK 参数分段、bundled skill、system prompt 路由段。agent 未提供工具时告警并注入降级说明。
3. `systemPrompt.section` 的 `order` 优先读 `TOOLS_SDK`，保留旧内核 `TOOL_CORDIS` 兼容；保留上游包名/bundle id，profile 用 link 覆盖安装。
4. 默认隐藏维护类 skill（diagnostics/purge/analytics/stats/upgrade），日常只暴露 context-mode/ctx-index/ctx-search。

来源链：核心引擎是 `mksglu/context-mode`（npm `context-mode`）；pi 侧直接把它挂成 MCP server，DSH 侧 fork `52sujiu/dsh-context-mode` 做宿主适配——两者是同一上游的兄弟适配，非互相参考。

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
integration of its own. The ctx_* tools come from the agent's own MCP hub
(magpie), which starts that server with `--agent codex` and injects its
environment. Two runtime-verified gotchas: the hub sets `CONTEXT_MODE_DIR`
but upstream only reads `CONTEXT_MODE_DATA_DIR`, so stores fall back to the
upstream default `~/.context-mode`; and the sandbox cwd is the server's start
directory (HOME), so project hashing follows HOME, not the configured workspace.
Isolation relies on per-agent `CONTEXT_MODE_DIR` injection plus SQLite WAL and
per-project `owners/*.pid` single-writer locks — not on the directory names.

## Compaction archiving
