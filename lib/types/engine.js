/**
 * context-mode engine host (DSH-native, per-session).
 *
 * The context-mode engine is loaded in-process from its installed bundle and
 * wrapped as a DSH cordis capability. Each Session gets its own engine
 * instance bound to that Session's working directory, so projectKey resolves
 * against the workspace git root (not a shared server launch directory).
 * @module engine
 */
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
// Resolve the engine from this plugin's own declared dependency, not Pi's install path.
// The package's `exports` hides `./pi/index.js`, so locate the package root via its
// exported entry (opencode/plugin.js) and append the published file path.
function defaultEnginePath() {
    const require = createRequire(import.meta.url);
    const entry = require.resolve('context-mode');
    const pkgRoot = dirname(dirname(entry));
    return join(pkgRoot, 'pi', 'index.js');
}
function engineText(value) {
    if (value === null || value === undefined)
        return '';
    if (typeof value === 'string')
        return value;
    if (typeof value === 'object' && 'content' in value) {
        const content = value.content;
        if (Array.isArray(content)) {
            return content.map(c => (c && typeof c === 'object' && 'text' in c ? String(c.text ?? '') : '')).join('\n');
        }
    }
    return JSON.stringify(value);
}
/**
 * Load the engine bundle once and expose the 9 ctx_* tools as DSH
 * ToolDefinitions. Each call builds a fresh Session-bound engine instance.
 */
export async function createEngine(ctx, config) {
    const enginePath = config.enginePath || defaultEnginePath();
    if (config.dataDir)
        process.env.CONTEXT_MODE_DATA_DIR = config.dataDir;
    // DSH provides this cordis service; declared locally to avoid a hard type dep.
    const wd = ctx.workingDirectory;
    const engine = await import(/* @vite-ignore */ enginePath);
    // per-Session engine instances; disposed with the plugin fiber.
    const instances = new Map();
    const build = (cwd, sessionId) => {
        const tools = [];
        const handlers = new Map();
        const host = {
            registerTool(tool) { tools.push(tool); },
            on(event, handler) { const list = handlers.get(event) ?? []; list.push(handler); handlers.set(event, list); },
        };
        engine.hostExtension(host, 'pi');
        const eventCtx = {
            cwd, sessionManager: { getSessionId: () => sessionId }, hasUI: false,
        };
        for (const handler of handlers.get('before_agent_start') ?? []) {
            void handler({ prompt: '' }, eventCtx);
        }
        return { tools: new Map(tools.map(t => [t.name, t])), cwd, sessionId };
    };
    // Collect tool metadata from a throwaway instance (schema is static).
    const template = build(process.cwd(), 'dsh-template');
    // Reuse a Session's engine instance; create it on first tool call.
    const instanceFor = (sessionId, cwdOf) => {
        let instance = instances.get(sessionId);
        if (instance === undefined) {
            instance = build(cwdOf(), sessionId);
            instances.set(sessionId, instance);
        }
        return instance;
    };
    const definitions = [...template.tools.values()].map(tool => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: String(value) }],
        },
        async execute(args, exec) {
            const session = exec.agent?.session;
            const instance = session === undefined
                ? template
                : instanceFor(String(session.id ?? ''), () => wd.get(session));
            const bound = instance.tools.get(tool.name) ?? tool;
            return engineText(await bound.execute(tool.name, args, exec.signal));
        },
    }));
    ctx.logger.info(`dsh-context-mode: engine loaded in-process (${definitions.length} tools)`);
    const indexFor = async (sessionId, args) => {
        const instance = instances.get(sessionId) ?? template;
        const indexTool = instance.tools.get('ctx_index');
        if (indexTool !== undefined)
            await indexTool.execute('ctx_index', args, new AbortController().signal);
    };
    return { definitions, indexFor, dispose: () => instances.clear() };
}
