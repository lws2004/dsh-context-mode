import type { ToolRuntime } from '@deepseek-ai/dsh-tools';
/** Return a short reason when script body is likely to emit bulk output. */
export declare function scriptRisk(body: string, cwd?: string, language?: string): string | undefined;
/** Whether a command routes a body straight to stdout (a subagent-style wrapper). */
export declare function stdoutWrapperRisk(body: string): string | undefined;
/** Extract a heredoc body for an interpreter command, if present. */
export declare function heredocBody(command: string): string | undefined;
/** Install the DSH routing guard for context-flooding Bash requests. */
export type ObservedRouteReason = 'inline-http' | 'curl-stdout' | 'inline-script-risk' | 'flood-command';
export interface RoutingPatternOverrides {
    /** Extra command prefixes that stay on Bash because their output is small. */
    readonly safeCommands?: readonly RegExp[];
    /** Extra command prefixes whose output may flood the conversation. */
    readonly floodCommands?: readonly RegExp[];
}
export declare function installBashRoutingGuard(tools: ToolRuntime, onBlocked?: (reason: ObservedRouteReason) => void, overrides?: RoutingPatternOverrides): () => void;
/** Return whether one shell segment is read-only with repository- or host-sized output. */
export declare function isFloodingSegment(segment: string, safeCommands?: readonly RegExp[], floodCommands?: readonly RegExp[]): boolean;
/** Remove quoted arguments before evaluating shell command routing tokens. */
export declare function stripQuotedContent(command: string): string;
/** Return whether a curl or wget segment writes output away from the model. */
export declare function isSafeCurlWget(segment: string): boolean;
//# sourceMappingURL=routing.d.ts.map