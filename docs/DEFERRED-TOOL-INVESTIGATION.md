# Deferred tools investigation (2026-12-11)

Question: can `ctx_*` tools become deferred/on-demand so DSH does not carry four
tool schemas on every request?

## Evidence

- Searched installed `@deepseek-ai/*` packages under
  `~/.bun/install/global/node_modules/@deepseek-ai` and the web profile.
- Restricted the search to source and declaration files (`*.ts`, `*.js`,
  `*.d.ts`), excluding generated assets and sourcemaps.
- No native `deferred`, `tool_search`, `toolSearch`, dynamic/lazy tool, or
  schema-budget registration API was found.
- A local comparison note in `dsh-client-patch/assets` says DSH-side laziness is
  handled by the third-party `@yilinxiao/dsh-mcp-lazy` bridge. It reports large
  schema-token savings but no task-quality A/B data; the comparable Hermes
  kernel `tool_search` experiment did measure a clarify detection regression.

## Decision

Do not add a third-party routing layer for 4 tools. It would trade a measured
~5.5K-character schema tax for an extra tool-call hop and a known class of
missed-tool risk. Keep the fixed four-tool daily set, centralize routing text in
the system prompt, and revisit only if DSH ships a first-class deferred tool API.
