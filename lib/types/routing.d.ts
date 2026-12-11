import type { ToolRuntime } from '@deepseek-ai/dsh-tools';
/** Return a short reason when script body is likely to emit bulk output. */
export declare function scriptRisk(body: string): string | undefined;
/** Extract a heredoc body for an interpreter command, if present. */
export declare function heredocBody(command: string): string | undefined;
/** Install the DSH routing guard for context-flooding Bash requests. */
export type ObservedRouteReason = 'inline-http' | 'curl-stdout' | 'inline-script-risk' | 'flood-command';
export declare function installBashRoutingGuard(tools: ToolRuntime, onBlocked?: (reason: ObservedRouteReason) => void): () => void;
/** Return whether one shell segment is read-only with repository- or host-sized output. */
export declare function isFloodingSegment(segment: string): boolean;
/** Remove quoted arguments before evaluating shell command routing tokens. */
export declare function stripQuotedContent(command: string): string;
/** Return whether a curl or wget segment writes output away from the model. */
export declare function isSafeCurlWget(segment: string): boolean;
//# sourceMappingURL=routing.d.ts.map