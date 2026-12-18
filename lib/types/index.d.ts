/**
 * dsh-context-mode: DSH-side governance for the context-mode MCP tools.
 *
 * The tools themselves come from the agent's own MCP bridge (magpie hub),
 * registered as mcp__<server>__ctx_*. This plugin adds the DSH-specific layer:
 * Bash flood routing, oversized-output containment, pre-compaction archiving,
 * bundled skills, and routing guidance. It discovers the actual tool names at
 * runtime (suffix match on the stable raw name) and caches them across calls.
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ToolRuntime } from '@deepseek-ai/dsh-tools';
export declare const name = "dsh-context-mode";
/** Configuration for the context-mode MCP bridge. */
export interface Config {
    /** Whether to install the governance layer. */
    enabled?: boolean;
    /** Load context-mode in-process (per-Session engine) instead of via agent MCP. */
    inprocess?: boolean;
    /** Path to context-mode/pi/index.js when inprocess is on. */
    enginePath?: string;
    /** Engine data root override (CONTEXT_MODE_DATA_DIR). */
    engineDataDir?: string;
    /** Archive the transcript into the knowledge base when compaction begins. */
    precompact?: boolean;
    /** Query terms used to keep a relevant excerpt from oversized tool results. */
    contextQueries?: string[];
    /** Tool names whose oversized results must never be rewritten. */
    keepTools?: string[];
    /** Bundled skills to keep out of the model's catalog. */
    disabledTools?: string[];
}
export declare const Config: Schemastery<Config>;
/** Routing guidance. Tool names are described generically; the agent resolves the prefixed form. */
export declare const ROUTING_TEXT: string;
declare const CTX_TOOLS: readonly ["ctx_execute", "ctx_batch", "ctx_index", "ctx_search"];
type CtxTool = (typeof CTX_TOOLS)[number];
/**
 * Discover the runtime names of the context-mode tools from the tools service.
 * MCP hub prefixes vary (mcp__<server>__<raw>); the raw name is the stable tail.
 * Results are cached until `tools/change` fires, so repeated lookups are O(1).
 */
export declare function createToolResolver(ctx: Context, tools: ToolRuntime): {
    resolve: (raw: CtxTool) => string | undefined;
    invalidate: () => void;
    warnMissing: (raw: CtxTool) => void;
    dispose: () => boolean;
};
export type ToolResolver = ReturnType<typeof createToolResolver>;
/** Register the plugin: governance only; the tools themselves come from agent MCP. */
export declare function apply(ctx: Context, config?: Config): Promise<void>;
export {};
//# sourceMappingURL=index.d.ts.map