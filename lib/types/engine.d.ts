/**
 * context-mode engine host (DSH-native, per-session).
 *
 * The context-mode engine is loaded in-process from its installed bundle and
 * wrapped as a DSH cordis capability. Each Session gets its own engine
 * instance bound to that Session's working directory, so projectKey resolves
 * against the workspace git root (not a shared server launch directory).
 * @module engine
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
/** Engine host configuration. */
export interface EngineConfig {
    /** Absolute path to context-mode/pi/index.js; empty resolves this package's own dependency. */
    enginePath?: string;
    /** Data root override (maps to CONTEXT_MODE_DATA_DIR on the engine process). */
    dataDir?: string;
}
/**
 * Load the engine bundle once and expose the 9 ctx_* tools as DSH
 * ToolDefinitions. Each call builds a fresh Session-bound engine instance.
 */
export declare function createEngine(ctx: Context, config: EngineConfig): Promise<{
    definitions: ToolDefinition[];
    /** Index a file into an existing Session's engine instance (governance path). */
    indexFor(sessionId: string, args: Record<string, unknown>): Promise<void>;
    dispose(): void;
}>;
//# sourceMappingURL=engine.d.ts.map