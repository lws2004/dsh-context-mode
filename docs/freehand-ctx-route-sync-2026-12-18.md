# freehand ctx-route 重构经验同步（2026-12-18）

来源：freehand `~/.freehand/context-mode/route.py`（提交 `67ea1b7`、`7ba91ad`、`690d866`）+ 本会话实测误拦。

## 背景：我们的分层
1) 预测层（pre_bash hook）：只拦高确定的无界输出，省掉无谓 sidecar/台账；
2) 输出边界层（freehand 的 12KB 截断 + full output 指针；DSH 对应 `output-containment.ts` 的 40KB head/tail+spill）才是安全兜底。
DSH 的 `routing.ts` 就是 1)，`output-containment.ts` 是 2)（已符合最佳实践，无需大改）。

## 本会话在 freehand 修掉的具体误拦（DSH routing.ts 有同款隐患）
- curl/wget 用 flag 正则：
  - `\s-[a-zA-Z]*s` 只匹配以 s 结尾的短旗标，`-sLo` / `-so/tmp/x` 漏判；
  - 不支持 `--output=file`、`-ofile`、`wget -qO` 等组合；
  - `--silent` 写法在 freehand 旧正则里还被前置 `\s-` 吃掉（DSH 正则 `…|--silent` 写法侥幸没中，但同类）。
- 引号处理：先 `stripQuotedContent` 整段再分段/判 flag，会把引号里的真实输出路径、flag 一起清掉（如 `curl -s -o "/tmp/a b"` 变 `-o ""`，`cat "a b.log"` 的路径没了）。正确做法：**判定命令家族用 masked 文本（防引号内 commit message 被当命令），解析 flag/path 用原始 segment**。
- 脚本风险只有 `BULK_OUTPUT` 正则：任何 `open(` 都判 `file read` → 补丁脚本（读源文件 → 改 → 写回 → 只 print 字面量）也被拦（本会话真实误拦）。
- 引号内文本：freehand 曾因 commit message 里有 "curl -o URL" 被当 curl 命令拦截；DSH 的 BSD `stripped` 已规避大部分，但分段后再取引号路径会反向误伤。

## 建议 dsh-context-mode 的改造（对齐最佳实践）
1. `isSafeCurlWget`：用 shell tokenizer（`shell-quote` 或自写 POSIX 简单分词）解析 argv → flags 集合判定：
   - quiet: `-s`/`--silent`（短簇含 s）或 wget `-q`/`--quiet`；
   - output: `-o file`/`--output file`/`--output=file`/`-ofile`/`-O` 或 `>`/`>>` 重定向；
   - stdout: `-o -`/`/dev/stdout`/`/dev/stderr` → unsafe；
   - verbose: `-v`/`--verbose`/`--trace`/`--trace-ascii` → unsafe；
   - `-sLo /tmp/x URL`、`curl --silent --output=/tmp/x URL` 等应放行。
2. 命令家族判定：用 masked（剥引号内容）做 curl/wget、flood 家族匹配；flag/path 解析用原 segment。
3. Python 内联/heredoc 脚本：用 `ast` 精确判定（若同步 guard 无法调 python，则实现等价的轻量结构分析）：
   - 读：`open(p).read()` / `Path(p).read_text()`；p 要么字面量，要么 `p = '字面量'` 变量映射；文件不存在/非字面量 → 保守拦；
   - 写回：mode 含 w/a/x、`.write(...)`、`.write_text(...)`；
   - 输出安全：`print`/`sys.stdout.write` 里出现未切片（或切片无整数上界）的读变量 → 拦；遍历读出变量则保守；
   - 安全条件：无 `os.walk/listdir/glob/subprocess/socket/requests/urllib/...`，且所有读来自字面量文件且输出安全 → 放行。
   - 例：`p='x.py'; s=open(p).read(); open(p,'w').write(s); print('ok')` → 放行；`print(s)`、按行循环打印 → 拦。
4. 补回归测试到 `scripts/verify-routing.mjs`：
   - `curl -sLo /tmp/x URL` ALLOW；`curl --silent --output=/tmp/x URL` ALLOW；`curl -s -o - URL` BLOCK；`curl -s -v -o /tmp/x URL` BLOCK；
   - `cat "file with space.log"` 等带引号路径不被误判；
   - 补丁脚本 ALLOW；`print(s)` 裸读 BLOCK；
   - 带引号文本中的 `curl -o URL` 不触发 curl 拦截。
5. 跑 `pnpm verify`（含 build、verify:routing、smoke）全绿，本地 commit（不要 push）。

## 参考实现
`~/.freehand/context-mode/route.py`（本次重构后的 `shell_tokens`、`_curl_wget_flags`、`_py_script_verdict`）与 `~/.freehand/hooks/tests/ctx-route.test.py`。
