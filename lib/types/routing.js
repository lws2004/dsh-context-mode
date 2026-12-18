import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
const BLOCKED_HTTP_PATTERNS = [
    /\bfetch\s*\(/,
    /\brequests\.get\s*\(/,
    /\brequests\.post\s*\(/,
    /\bhttp\.get\s*\(/,
    /\bhttp\.request\s*\(/,
    /\burllib\.request/,
    /\bInvoke-WebRequest\b/,
];
/**
 * Commands whose output is small and whose effect is a mutation, so Bash stays
 * the right tool. Anything not listed here is judged by the flood rules below.
 */
const SAFE_COMMAND_PATTERNS = [
    // File mutations, navigation, and short directory listings.
    /^(mkdir|rmdir|mv|cp|ln|touch|chmod|chown|cd|pwd|which|command|type|rm|unlink|ls)\b/,
    // Process control.
    /^(kill|pkill|killall|jobs|fg|bg)\b/,
    // Package management (progress output, no data payload).
    /^(npm|pnpm|yarn|bun|pip|pip3|poetry|uv|gem|go|cargo|apt|apt-get|brew)\s+(install|add|remove|uninstall|publish|link|unlink|update|upgrade|ci)\b/,
    // Git writes; git reads stay routed so their output never enters context.
    /^git\s+(add|commit|push|pull|fetch|checkout|switch|branch|merge|rebase|reset|restore|stash|tag|init|clone|remote|config|rm|mv)\b/,
    // Terminal output with no data payload.
    /^(echo|printf|true|false|sleep|export|unset|set|source)\b/,
];
/**
 * Commands whose output scales with repository or host state. Search and short
 * reads are deliberately absent: an exact `rg`, `fd`, or `cat` usually returns
 * a small result and is faster as a native Bash call.
 */
const FLOOD_COMMAND_PATTERNS = [
    // Known test/lint/typecheck/coverage commands; build and unknown scripts stay on Bash.
    /^(npm|pnpm|yarn|bun)\s+(run\s+)?(test|lint|check|typecheck|coverage)\b/,
    /^(jest|vitest|mocha|ava|pytest|tox|nose|go\s+test|cargo\s+(test|check|clippy)|tsc|eslint|ruff|mypy|flake8)\b/,
    // Unbounded file dumps with no range or line-count cap.
    /^(cat|bat|nl|tac|xxd|od|strings)\b/,
    // wc 是聚合计数, 输出行数与参数个数线性, 不属于无界 dump。
    /^(find|tree|du)\b/,
    // df 每个挂载点一行, 体量与主机挂载数线性, 不是无界 dump。
    // Log and stream readers.
    /^(journalctl|dmesg|log\s+show|syslog)\b/,
    // Unbounded repository history.
    /^git\s+(log|diff|show|blame|shortlog|reflog|whatchanged|describe|ls-files|ls-tree|grep)\b/,
    // Data and query CLIs.
    /^(psql|mysql|sqlite3|mongosh|redis-cli|clickhouse-client)\b/,
    // Cloud, container, and orchestration listings.
    /^(gh|aws|gcloud|az|kubectl|helm|terraform|docker|docker-compose|podman|nerdctl|fly|flyctl|heroku|wrangler|vault|doctl|vercel|netlify)\b/,
    // Network inspection.
    /^(dig|nslookup|host|traceroute|netstat|ss|lsof|nmap|ping)\b/,
];
/**
 * A command already narrowed by the caller: piped into a limiter, capped with
 * a count/head/range flag, redirected to a file, or reading a single file.
 * These keep data out of context, so they stay allowed.
 */
/** 流式/跟随模式: 会一直输出或挂住进程, 收窄写法救不回来。 */
const FOLLOW_PATTERNS = [
    /^(tail|journalctl|dmesg)\b[^|]*\s(-f|-F|--follow|--follow-new|-w)(\s|$)/,
];
/** 汇总类命令: 输出体量与参数个数线性, 不是无界 dump。 */
const SUMMARY_PATTERNS = [
    /^(du|df)\s+-[a-zA-Z]*s[a-zA-Z]*(\s|$)/,
    /^(du|df)\s+--summary(\s|$)/,
    /^(du|df)\s+-[a-zA-Z]*h[a-zA-Z]*(\s|$)/,
];
/** 单文件 cat: 体量等于该文件大小且只读一次, 与多文件 dump 区分。 */
const CAT_SINGLE_FILE = /^cat\s+(?:-[a-zA-Z]+\s+)*\/?[\w.\/@-]+$/;
const NARROWING_PATTERNS = [
    // Metadata lookups print one value (or a bounded list), not a data payload.
    /^(npm|pnpm|yarn|bun)\s+view\b/,
    /\|\s*(head|tail|less|more)\b/,
    /\|\s*wc\b[^|]*$/,
    /(^|[^>])>\s*[^\s|&]+/,
    />>\s*[^\s|&]+/,
    /^git\s+\S+(?:\s+\S+)*\s--\s+(?:\S+)?(\s|$)/,
    /(^|\s)(-n|--lines|line)\s+\d+(?::\d+)?(\s|$)/,
    /(^|\s)-\d+(?::\d+)?(\s|$)/,
    /(^|\s)(--max-count|--max-results|--limit|max_count|max_results|limit)=\d+(\s|$)/,
    /^(git\s+status|git\s+diff\s+--stat|rg|ripgrep|ag|ack|grep|egrep|fgrep|fd)\b/,
    // show/diff 的统计标志是汇总输出(单提交/工作区变更), 与 --stat 同类; git log 无数量限制时仍拦。
    /^(git\s+(show|diff)\b[^|]*\s--(stat|shortstat|numstat|summary)(\s|$))/,
    /^(bat|head|tail|sed|awk|cut|jq|yq)\b[^|]*\s+\/?[\w.\/-]+(\s|$)/,
];
/** Interpreter invocations that can run fetch/read/traversal code inline. */
const INLINE_SCRIPT = /^(python|python3|node|ruby|perl|deno|bun)\s+-[ce]\b/;
/** Interpreter invocations with a heredoc body. */
const HEREDOC_SCRIPT = /^(python|python3|node|ruby|perl|deno|bun)(?:\s+-[\w-]*)*\s+<<-?\s*["']?([\w-]+)["']?/;
/** Features that turn a tiny one-liner into a host- or repo-sized read. */
const BULK_OUTPUT = /(\bimport\s+(?:os|pathlib|path)\b|os\.walk|glob\s*\(|readdir|listdir|open\s*\(|requests\.|urllib|fetch\s*\(|subprocess|exec\s*\(|system\s*\()/;
/** Shell wrappers that pipe a body into the conversation instead of indexing it. */
const STDOUT_WRAPPER = /(^|\s)(tee\s|bash\s+-c\s|sh\s+-c\s|xargs\s)/i;
/**
 * Python AST judge, mirroring the sandbox-side verdict: dangerous traversal /
 * exec / network calls stay blocked; literal-file reads are allowed only when
 * their output is sliced/bounded; write-only or small patch scripts pass.
 */
const PYTHON_JUDGE = String.raw `
import ast, json, os, re, sys

body = sys.stdin.read()
cwd = sys.argv[1] if len(sys.argv) > 1 else os.getcwd()
LIMIT = 20000
READ_METHODS = {"read", "read_text", "read_bytes", "readlines"}

def finish(handled, risk=None):
    json.dump({"handled": handled, "risk": risk}, sys.stdout)
    sys.exit(0)

def dotted(node):
    parts = []
    while isinstance(node, ast.Attribute):
        parts.append(node.attr)
        node = node.value
    if isinstance(node, ast.Name):
        parts.append(node.id)
        return ".".join(reversed(parts))
    if isinstance(node, ast.Call):
        return dotted(node.func)
    return None

def call_target(node):
    if not isinstance(node, ast.Call):
        return None
    name = dotted(node.func) or ""
    if name in ("open", "builtins.open", "io.open") or name == "Path" or name.endswith(".Path"):
        return name
    return None

def danger_risk(name):
    if name in ("listdir", "readdir") or re.match(r"^os\.(walk|listdir|scandir)$", name) or name == "glob" or name.startswith("glob.") or name.startswith("shutil."):
        return "directory traversal"
    if name.startswith("subprocess.") or name in ("system", "popen", "exec", "eval") or re.match(r"^os\.(system|popen|execv|execvp|fork)$", name):
        return "subprocess output"
    if re.match(r"^(requests|urllib|http|socket)\.", name) or name == "fetch":
        return "network body"
    if re.match(r"^os\.(remove|unlink|rmdir)$", name):
        return "file mutation"
    return None

def open_mode(call):
    mode = None
    if len(call.args) >= 2 and isinstance(call.args[1], ast.Constant):
        mode = call.args[1].value
    for kw in call.keywords:
        if kw.arg == "mode" and isinstance(kw.value, ast.Constant):
            mode = kw.value.value
    return mode

def write_only(call, target):
    if target == "Path" or target.endswith(".Path"):
        return False
    mode = open_mode(call)
    return isinstance(mode, str) and any(ch in mode for ch in "wax")

def resolve_path(call, const_str):
    if not call.args:
        return None
    arg0 = call.args[0]
    if isinstance(arg0, ast.Constant) and isinstance(arg0.value, str):
        return arg0.value
    if isinstance(arg0, ast.Name) and arg0.id in const_str:
        return const_str[arg0.id]
    return None

def readable(raw):
    path = os.path.expanduser(raw)
    if not os.path.isabs(path):
        path = os.path.join(cwd, path)
    return os.path.isfile(path)

def bounded_slice(node):
    if not isinstance(node, ast.Subscript) or not isinstance(node.slice, ast.Slice):
        return False
    upper = node.slice.upper
    return isinstance(upper, ast.Constant) and type(upper.value) is int and upper.value <= LIMIT

def unsafe_arg(node, read_ids, read_vars):
    if isinstance(node, ast.Name):
        return node.id in read_vars
    if isinstance(node, ast.Call) and id(node) in read_ids:
        return True
    if bounded_slice(node):
        return unsafe_arg(node.slice, read_ids, read_vars)
    for child in ast.iter_child_nodes(node):
        if unsafe_arg(child, read_ids, read_vars):
            return True
    return False

def expr_tainted(node, read_ids, read_vars):
    if bounded_slice(node):
        return False
    for child in ast.walk(node):
        if isinstance(child, ast.Call) and id(child) in read_ids:
            return True
        if isinstance(child, ast.Name) and child.id in read_vars:
            return True
    return False

try:
    tree = ast.parse(body)
except (SyntaxError, ValueError):
    finish(False)

for node in ast.walk(tree):
    if isinstance(node, ast.Call):
        name = dotted(node.func)
        if name:
            risk = danger_risk(name)
            if risk:
                finish(True, risk)

const_str = {}
for node in ast.walk(tree):
    if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
        if isinstance(node.value, ast.Constant) and isinstance(node.value.value, str):
            const_str[node.targets[0].id] = node.value.value

handle_opens = {}
for node in ast.walk(tree):
    if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name) and isinstance(node.value, ast.Call):
        target = call_target(node.value)
        if target:
            handle_opens[node.targets[0].id] = (node.value, target)
    if isinstance(node, ast.With):
        for item in node.items:
            if isinstance(item.optional_vars, ast.Name) and isinstance(item.context_expr, ast.Call):
                target = call_target(item.context_expr)
                if target:
                    handle_opens[item.optional_vars.id] = (item.context_expr, target)

read_calls = []
read_handle_names = set()
for node in ast.walk(tree):
    if not isinstance(node, ast.Call):
        continue
    if isinstance(node.func, ast.Attribute) and node.func.attr in READ_METHODS:
        inner = node.func.value
        if isinstance(inner, ast.Call):
            target = call_target(inner)
            if target and not write_only(inner, target):
                read_calls.append((inner, target))
        elif isinstance(inner, ast.Name) and inner.id in handle_opens:
            open_call, target = handle_opens[inner.id]
            if not write_only(open_call, target):
                read_handle_names.add(inner.id)
                read_calls.append((open_call, target))

for call, target in read_calls:
    raw = resolve_path(call, const_str)
    if raw is None or not readable(raw):
        finish(True, "file read")

read_ids = {id(call) for call, _ in read_calls}
read_vars = set(read_handle_names)
changed = True
while changed:
    changed = False
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            name = node.targets[0].id
            if name not in read_vars and expr_tainted(node.value, read_ids, read_vars):
                read_vars.add(name)
                changed = True

for node in ast.walk(tree):
    if isinstance(node, ast.Call):
        name = dotted(node.func) or ""
        if (isinstance(node.func, ast.Name) and node.func.id == "print") or name in ("builtins.print", "sys.stdout.write", "sys.stderr.write"):
            for arg in node.args:
                if unsafe_arg(arg, read_ids, read_vars):
                    finish(True, "file read")
            for kw in node.keywords:
                if unsafe_arg(kw.value, read_ids, read_vars):
                    finish(True, "file read")
    if isinstance(node, (ast.For, ast.AsyncFor, ast.comprehension)):
        if unsafe_arg(node.iter, read_ids, read_vars):
            finish(True, "file read")

finish(True, None)
`;
function pythonScriptVerdict(body, cwd) {
    const run = spawnSync('python3', ['-c', PYTHON_JUDGE, cwd], {
        input: body,
        encoding: 'utf8',
        timeout: 2000,
        maxBuffer: 1024 * 1024,
    });
    if (run.status !== 0 || typeof run.stdout !== 'string')
        return undefined;
    try {
        const parsed = JSON.parse(run.stdout.trim());
        if (parsed === null || typeof parsed !== 'object')
            return undefined;
        const record = parsed;
        if (typeof record.handled !== 'boolean')
            return undefined;
        return { handled: record.handled, risk: typeof record.risk === 'string' ? record.risk : undefined };
    }
    catch {
        return undefined;
    }
}
/** Return a short reason when script body is likely to emit bulk output. */
export function scriptRisk(body, cwd = process.cwd(), language = 'python') {
    if (body.trim() === '')
        return undefined;
    if (/^python(?:\d|\.|$)/.test(language)) {
        const verdict = pythonScriptVerdict(body, cwd);
        if (verdict?.handled)
            return verdict.risk;
    }
    const match = BULK_OUTPUT.exec(body);
    if (match === null)
        return undefined;
    const token = match[0].trim();
    if (/^import\s+(?:os|pathlib|path)$/.test(token) || token === 'os.walk' || token.startsWith('glob(') || token === 'readdir' || token === 'listdir')
        return 'directory traversal';
    if (token.startsWith('open'))
        return 'file read';
    if (token.startsWith('requests.') || token === 'urllib' || token.startsWith('fetch('))
        return 'network body';
    return 'subprocess output';
}
/** Whether a command routes a body straight to stdout (a subagent-style wrapper). */
export function stdoutWrapperRisk(body) {
    return STDOUT_WRAPPER.test(body) ? 'stdout wrapper' : undefined;
}
/** Find heredoc delimiters opened on one line, ignoring quoted text. */
function heredocDelimiters(line) {
    const result = [];
    let quote = null;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quote !== null) {
            if (ch === quote)
                quote = null;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            continue;
        }
        if (ch === '<' && line[i + 1] === '<' && line[i + 2] !== '<') {
            let j = i + 2;
            if (line[j] === '-')
                j += 1;
            while (j < line.length && /\s/.test(line[j]))
                j += 1;
            let delimQuote = null;
            if (line[j] === "'" || line[j] === '"') {
                delimQuote = line[j];
                j += 1;
            }
            const start = j;
            while (j < line.length && /[\w-]/.test(line[j]))
                j += 1;
            const delimiter = line.slice(start, j);
            if (delimiter.length > 0)
                result.push(delimiter);
            if (delimQuote !== null && line[j] === delimQuote)
                j += 1;
            i = j - 1;
            continue;
        }
    }
    return result;
}
/** Extract an interpreter heredoc (language + body + non-body remainder), if present. */
function heredocScript(command) {
    const lines = command.split('\n');
    let language;
    let delimiter;
    let startLine = -1;
    let pending = [];
    for (let index = 0; index < lines.length; index++) {
        const line = lines[index];
        if (pending.length > 0) {
            if (line.trim() === pending[0])
                pending.shift();
            continue;
        }
        if (line.includes('<<')) {
            for (const segment of splitCommandSegments(line)) {
                if (!segment.raw.includes('<<'))
                    continue;
                const match = HEREDOC_SCRIPT.exec(segment.raw);
                if (match !== null) {
                    language = match[1];
                    delimiter = match[2];
                    startLine = index;
                }
            }
        }
        if (language !== undefined)
            break;
        pending = heredocDelimiters(line);
    }
    if (language === undefined || delimiter === undefined || startLine < 0)
        return undefined;
    const body = [];
    const remainder = lines.slice(0, startLine + 1);
    let endLine = lines.length;
    for (let index = startLine + 1; index < lines.length; index++) {
        if (lines[index].trim() === delimiter) {
            endLine = index + 1;
            break;
        }
        body.push(lines[index]);
    }
    if (endLine < lines.length)
        remainder.push(...lines.slice(endLine));
    return { language, body: body.join('\n'), remainder: remainder.join('\n') };
}
/** Extract a heredoc body for an interpreter command, if present. */
export function heredocBody(command) {
    return heredocScript(command)?.body;
}
/** Keep the denial message to one readable line of the offending command. */
function firstLine(command) {
    const clipped = command.trim().split('\n')[0] ?? '';
    return clipped.length <= 120 ? clipped : clipped.slice(0, 119) + '…';
}
/** POSIX-ish shell tokenizer: honors quotes, escapes, and separate redirection tokens. */
function shellTokens(segment) {
    const tokens = [];
    let current = '';
    let hasToken = false;
    let quote = null;
    let i = 0;
    const push = () => {
        if (hasToken) {
            tokens.push(current);
            current = '';
            hasToken = false;
        }
    };
    while (i < segment.length) {
        const ch = segment[i];
        if (quote !== null) {
            if (ch === quote) {
                quote = null;
                i += 1;
                continue;
            }
            if (quote === '"' && ch === '\\' && i + 1 < segment.length && '"\\$`\n'.includes(segment[i + 1])) {
                current += segment[i + 1];
                hasToken = true;
                i += 2;
                continue;
            }
            current += ch;
            hasToken = true;
            i += 1;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            hasToken = true;
            i += 1;
            continue;
        }
        if (ch === '\\' && i + 1 < segment.length) {
            current += segment[i + 1];
            hasToken = true;
            i += 2;
            continue;
        }
        if (/\s/.test(ch)) {
            push();
            i += 1;
            continue;
        }
        if (ch === '>') {
            const op = segment[i + 1] === '>' ? '>>' : '>';
            if (hasToken && /^\d+$/.test(current)) {
                tokens.push(current + op);
                current = '';
                hasToken = false;
            }
            else {
                push();
                tokens.push(op);
            }
            i += op.length;
            continue;
        }
        current += ch;
        hasToken = true;
        i += 1;
    }
    if (quote !== null)
        return null;
    push();
    return tokens;
}
/** Replace quoted argument contents with spaces while preserving string length. */
function maskQuotes(segment) {
    let out = '';
    let quote = null;
    for (let i = 0; i < segment.length; i++) {
        const ch = segment[i];
        if (quote !== null) {
            if (ch === '\\' && quote === '"' && i + 1 < segment.length) {
                out += '  ';
                i += 1;
                continue;
            }
            if (ch === quote) {
                out += ch;
                quote = null;
            }
            else {
                out += ch === '\n' ? '\n' : ' ';
            }
            continue;
        }
        if (ch === "'" || ch === '"') {
            out += ch;
            quote = ch;
            continue;
        }
        if (ch === '\\' && i + 1 < segment.length) {
            out += '  ';
            i += 1;
            continue;
        }
        out += ch;
    }
    return out;
}
/** Split a command on unquoted separators while keeping raw and masked forms. */
function splitCommandSegments(command) {
    const segments = [];
    let current = '';
    let quote = null;
    let i = 0;
    const flush = () => {
        const raw = current.trim();
        if (raw.length > 0)
            segments.push({ raw, masked: maskQuotes(raw) });
        current = '';
    };
    while (i < command.length) {
        const ch = command[i];
        if (quote !== null) {
            current += ch;
            if (quote === '"' && ch === '\\' && i + 1 < command.length) {
                current += command[i + 1];
                i += 2;
                continue;
            }
            if (ch === quote)
                quote = null;
            i += 1;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            current += ch;
            i += 1;
            continue;
        }
        if (ch === '\\' && i + 1 < command.length) {
            current += ch + command[i + 1];
            i += 2;
            continue;
        }
        if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
            flush();
            i += 2;
            continue;
        }
        if (ch === ';' || ch === '\n') {
            flush();
            i += 1;
            continue;
        }
        current += ch;
        i += 1;
    }
    flush();
    return segments;
}
/** Resolve the working directory after leading `cd` segments in a command. */
function leadingCdCwd(command, baseCwd = process.cwd()) {
    let cwd = baseCwd;
    for (const segment of splitCommandSegments(command)) {
        const tokens = shellTokens(segment.raw);
        if (tokens === null || tokens[0] !== 'cd')
            break;
        const target = tokens[1];
        if (target === undefined || target === '-' || !isCleanPathOperand(target))
            break;
        cwd = resolve(cwd, target);
    }
    return cwd;
}
function isCleanPathOperand(token) {
    return token.length > 0 && !/[*?\[\]{}~$`"'\\!&|;()<>]/.test(token);
}
function singleFileOperand(segment) {
    const tokens = shellTokens(segment);
    if (tokens === null)
        return CAT_SINGLE_FILE.test(segment);
    if (tokens.length < 2 || tokens[0] !== 'cat')
        return false;
    let operands = 0;
    for (let i = 1; i < tokens.length; i++) {
        const token = tokens[i];
        if (/^-[a-zA-Z]+$/.test(token))
            continue;
        if (!isCleanPathOperand(token))
            return false;
        operands += 1;
    }
    return operands === 1;
}
function hasPathOperand(segment, command) {
    const tokens = shellTokens(segment);
    if (tokens === null || tokens.length < 2 || !command.test(tokens[0]))
        return false;
    for (let i = 1; i < tokens.length; i++) {
        const token = tokens[i];
        if (/^-[a-zA-Z0-9-]+$/.test(token))
            continue;
        if (/^[<>]/.test(token))
            return false;
        if (isCleanPathOperand(token))
            return true;
    }
    return false;
}
function inlineScriptBody(segment) {
    const tokens = shellTokens(segment);
    if (tokens !== null) {
        for (let i = 0; i < tokens.length - 1; i++) {
            if (/^-[ce]$/.test(tokens[i]))
                return tokens[i + 1];
        }
    }
    const match = INLINE_SCRIPT.exec(maskQuotes(segment.trim()));
    if (match === null)
        return undefined;
    let raw = segment.trim().slice(match.index + match[0].length).trim();
    if (raw.length >= 2) {
        const first = raw[0];
        const last = raw[raw.length - 1];
        if ((first === '"' && last === '"') || (first === "'" && last === "'"))
            raw = raw.slice(1, -1);
    }
    return raw;
}
function inlineScriptRisk(segment, language) {
    const trimmed = segment.trim();
    const match = INLINE_SCRIPT.exec(maskQuotes(trimmed));
    if (match === null)
        return undefined;
    const body = inlineScriptBody(trimmed);
    if (body === undefined)
        return undefined;
    return scriptRisk(body, process.cwd(), language ?? match[1]);
}
export function installBashRoutingGuard(tools, onBlocked, overrides = {}) {
    const safeCommands = overrides.safeCommands ?? SAFE_COMMAND_PATTERNS;
    const floodCommands = overrides.floodCommands ?? FLOOD_COMMAND_PATTERNS;
    return tools.guard((execution) => {
        if (execution.name !== 'bash')
            return undefined;
        const args = execution.arguments;
        if (args === null || typeof args !== 'object' || Array.isArray(args))
            return undefined;
        const command = args.command;
        if (typeof command !== 'string' || command.length === 0)
            return undefined;
        // Evaluate heredoc bodies before quote stripping removes their contents.
        const cwd = leadingCdCwd(command);
        const heredoc = heredocScript(command);
        const riskyHeredoc = heredoc !== undefined && scriptRisk(heredoc.body, cwd, heredoc.language) !== undefined;
        const stripped = stripQuotedContent(command);
        if (BLOCKED_HTTP_PATTERNS.some(pattern => pattern.test(stripped))) {
            onBlocked?.('inline-http');
            return 'Inline HTTP floods context. Use the sandbox tool directly: ctx_execute({language:"javascript",code:"const r = await fetch(URL); console.log(await r.text())"}) and print only the answer. For a raw file, ctx_execute({language:"shell",code:"curl -s URL -o /tmp/x && wc -c /tmp/x"}).';
        }
        const segments = splitCommandSegments(heredoc?.remainder ?? command);
        const curlWget = segments.filter(segment => /(^|\s)(curl|wget)\s/i.test(segment.masked));
        if (curlWget.length > 0) {
            const unsafe = curlWget.some(segment => !isSafeCurlWget(segment.raw));
            if (unsafe) {
                onBlocked?.('curl-stdout');
                return 'Inline HTTP floods context. Use the sandbox tool directly: ctx_execute({language:"javascript",code:"const r = await fetch(URL); console.log(await r.text())"}) and print only the answer. For a raw file, ctx_execute({language:"shell",code:"curl -s URL -o /tmp/x && wc -c /tmp/x"}).';
            }
        }
        const floodSegment = segments.find(segment => isFloodingSegment(segment.raw, safeCommands, floodCommands));
        if (floodSegment !== undefined || riskyHeredoc) {
            const flood = floodSegment?.raw;
            const inlineRisk = riskyHeredoc || (flood !== undefined && (INLINE_SCRIPT.test(maskQuotes(flood)) ||
                inlineScriptRisk(flood) !== undefined ||
                stdoutWrapperRisk(maskQuotes(flood)) !== undefined ||
                stdoutWrapperRisk(heredocBody(flood) ?? '') !== undefined));
            if (inlineRisk) {
                onBlocked?.('inline-script-risk');
                return 'Inline script may walk directories or spawn processes and flood context. Run it in the sandbox instead: ctx_execute({language:"javascript",code:...}) or ctx_execute({language:"shell",code:"COMMAND | head -50"}); print only the answer.';
            }
            onBlocked?.('flood-command');
            const output = flood ?? command;
            return [
                'Run this through ctx_execute instead of Bash: this command is likely to produce a large output.',
                `Use language "shell" for the same command and print only the summary you need: \`${firstLine(output)}\`.`,
                'Print only the answer: e.g. ctx_execute({language:"shell",code:"COMMAND | head -40"}) or ctx_batch for several commands.',
                'If the raw output is genuinely required, redirect it to a file and read that file: `COMMAND > /tmp/out.txt`.',
            ].join(' ');
        }
        return undefined;
    });
}
/** Return whether one shell segment is read-only with repository- or host-sized output. */
export function isFloodingSegment(segment, safeCommands = SAFE_COMMAND_PATTERNS, floodCommands = FLOOD_COMMAND_PATTERNS) {
    const value = segment.trim();
    if (value.length === 0)
        return false;
    const masked = maskQuotes(value);
    const heredoc = heredocScript(value);
    if (heredoc !== undefined)
        return scriptRisk(heredoc.body, leadingCdCwd(value), heredoc.language) !== undefined;
    if (FOLLOW_PATTERNS.some(pattern => pattern.test(masked)))
        return true;
    if (NARROWING_PATTERNS.some(pattern => pattern.test(masked)))
        return false;
    if (/^(bat|head|tail|sed|awk|cut|jq|yq)\b/.test(masked) && hasPathOperand(value, /^(bat|head|tail|sed|awk|cut|jq|yq)$/))
        return false;
    if (SUMMARY_PATTERNS.some(pattern => pattern.test(masked)))
        return false;
    if (/^cat\s/.test(masked))
        return !singleFileOperand(value);
    if (safeCommands.some(pattern => pattern.test(masked)))
        return false;
    if (inlineScriptRisk(value) !== undefined)
        return true;
    return floodCommands.some(pattern => pattern.test(masked));
}
/** Remove quoted arguments before evaluating shell command routing tokens. */
export function stripQuotedContent(command) {
    return command
        .replace(/'[^']*'/g, "''")
        .replace(/"[^"]*"/g, '""');
}
/** Return whether a curl or wget segment writes output away from the model. */
export function isSafeCurlWget(segment) {
    const value = segment.trim();
    const tokens = shellTokens(value);
    if (tokens === null) {
        const isCurl = /\bcurl\b/i.test(value);
        const isWget = /\bwget\b/i.test(value);
        if (!isCurl && !isWget)
            return true;
        const hasFileOutput = isCurl
            ? /\s(-o|--output)\s/.test(value) || /\s>\s*/.test(value) || /\s>>\s/.test(value)
            : /\s(-O|--output-document)\s/.test(value) || /\s>\s*/.test(value) || /\s>>\s/.test(value);
        if (!hasFileOutput)
            return false;
        if (isCurl && /\s(-o|--output)\s+(-|\/dev\/stdout)(\s|$)/.test(value))
            return false;
        if (isWget && /\s(-O|--output-document)\s+(-|\/dev\/stdout)(\s|$)/.test(value))
            return false;
        if (/\s(-v|--verbose|--trace)\b/.test(value))
            return false;
        return isCurl ? /\s-[a-zA-Z]*s|--silent/.test(value) : /\s-[a-zA-Z]*q|--quiet/.test(value);
    }
    let start = -1;
    for (let i = 0; i < tokens.length; i++) {
        const base = tokens[i].split('/').pop();
        if (base === 'curl' || base === 'wget') {
            start = i;
            break;
        }
    }
    if (start < 0)
        return true;
    const isCurl = tokens[start].split('/').pop() === 'curl';
    const isWget = !isCurl;
    let quiet = false;
    let verbose = false;
    let fileOutput = false;
    let toStdout = false;
    const setOutput = (target) => {
        if (target === '' || target === '-' || target === '/dev/stdout' || target === '/dev/stderr')
            toStdout = true;
        else
            fileOutput = true;
    };
    let i = start + 1;
    while (i < tokens.length) {
        const token = tokens[i];
        if (token === '--')
            break;
        if (token === '>' || token === '>>' || token === '1>' || token === '1>>') {
            setOutput(i + 1 < tokens.length ? tokens[i + 1] : '');
            i += 2;
            continue;
        }
        if (token.startsWith('--')) {
            const eq = token.indexOf('=');
            const name = eq >= 0 ? token.slice(0, eq) : token;
            const val = eq >= 0 ? token.slice(eq + 1) : undefined;
            if (name === '--silent' || (isWget && name === '--quiet'))
                quiet = true;
            else if (name === '--verbose' || name === '--trace' || name === '--trace-ascii')
                verbose = true;
            else if (name === '--output' || name === '--output-document') {
                if (val !== undefined)
                    setOutput(val);
                else {
                    setOutput(i + 1 < tokens.length ? tokens[i + 1] : '');
                    i += 1;
                }
            }
            else if (name === '--remote-name')
                fileOutput = true;
            i += 1;
            continue;
        }
        if (token.startsWith('-') && token.length > 1) {
            const cluster = token.slice(1);
            let consumed = 0;
            for (let j = 0; j < cluster.length; j++) {
                const ch = cluster[j];
                if (ch === 's' || (isWget && ch === 'q')) {
                    quiet = true;
                    continue;
                }
                if (ch === 'v') {
                    verbose = true;
                    continue;
                }
                if (ch === 'o') {
                    const rest = cluster.slice(j + 1);
                    if (rest.length > 0)
                        setOutput(rest);
                    else {
                        setOutput(i + 1 < tokens.length ? tokens[i + 1] : '');
                        consumed = 1;
                    }
                    break;
                }
                if (ch === 'O') {
                    if (isCurl) {
                        fileOutput = true;
                        break;
                    }
                    const rest = cluster.slice(j + 1);
                    if (rest.length > 0)
                        setOutput(rest);
                    else {
                        setOutput(i + 1 < tokens.length ? tokens[i + 1] : '');
                        consumed = 1;
                    }
                    break;
                }
            }
            i += 1 + consumed;
            continue;
        }
        i += 1;
    }
    return quiet && fileOutput && !toStdout && !verbose;
}
