# pi 官方插件经验 → DSH 转换复核（2026-12-18）

对照 pi 侧 `~/.pi/agent/npm/node_modules/context-mode/pi/index.js`（官方，6.5 万行）与本机 `dsh-context-mode`，逐机制核对。

## 已转换（DSH 有等价物）

| pi 机制 | DSH 对应物 | 说明 |
|---|---|---|
| PostToolUse 大结果外部化（REPLACE_TRIGGER_BYTES=4096） | output-containment | read/grep/glob/view 4KB 阈值，其余 40KB；spill 到磁盘并索引 |
| 按查询取匹配片段（matching excerpt） | matchingExcerpt | queries 命中窗口优先于 head/tail |
| deny 改写为可复制命令（HOOK_FAIL_REDIRECT） | routing guard | inline HTTP/curl/script/flood 均给出 ctx_execute 模板 |
| bounded read 放行（offset/limit） | 工具自身语义 | DSH 的 read 有 offset/limit，不在 guard 拦截范围 |
| subagent wrapper 输出直入对话拦截 | stdoutWrapperRisk | tee/bash -c/sh -c/xargs 检测 |
| 压缩前归档 transcript | precompact | 三层分类（constraint/finding/narrative）+ session 分层索引 |
| 丢弃宿主注入块（system-reminder 等） | DEFAULT_INJECTED_MARKERS | 归档时剔除，避免陈旧策略污染 |
| 工具名运行时发现 | createToolResolver | raw-name 后缀匹配 + 缓存 + tools/change 失效 |

## 有意未转换（DSH 侧有明确决定）

| pi 机制 | 不做的理由 |
|---|---|
| recall 自动注入（`<context_mode_recall>`） | DSH 明确 autoRecall:false/noAutoInject，实测自动召回与相关性脱钩、top-N 多为噪音 |
| CJK 额外分词 | pi 原生 FTS5 trigram+Porter 已支持中文；DSH 侧这层原就不可达，已删 |

## 做不到（架构限制，已文档化）

| pi 机制 | 卡点 |
|---|---|
| COMPACT_POINTER_LINE 写进检查点 | dsh-compaction-basic 的 frameSummary 是内部函数、summarize 是唯一 hook；需换引擎（dsh-context-mode-compaction）才行 |
| ctx_resume 快照（2048B state block） | 需 MCP server 暴露 ctx_resume，本机 library.json 里被 CONTEXT_MODE_HIDE_TOOLS 隐藏；且 DSH 主路径用 precompact 归档 + ctx_search |
| hook 失败兜底文案（HOOK_FAIL_REDIRECT 的 doctor 指引） | DSH 无对应 hook 失败场景；ctx-doctor skill 已注册 |

## 实现复杂度结论

5 个模块共 1115 行（cjk 74 / index 221 / containment 164 / precompact 404 / routing 252），相对 pi 6.5 万行为薄适配层。
每块职责单一：发现与治理挂载（index）、结果外部化（containment）、命令路由（routing）、压缩归档（precompact）、中文分段（cjk，仅 precompact 用）。
无并列入口、无重复实现；已清除 callContextTool 不可达分段死代码。

## 两种折叠、两个恢复通道（边界已写进 SKILL.md）

- governor CCR 折叠 → `snap_retrieve(handle)`（受 ccrExemptTools 保护，不二次折叠）
- context-mode spill/截断 → `ctx_search(source)` 或 `ctx_execute(spill 路径)`（原文已在知识库，snap_retrieve 是绕路+重膨胀）

「禁止 snap_retrieve」只针对 context-mode spill，不是全局禁令。