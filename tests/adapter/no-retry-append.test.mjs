import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// —— 防回潮静态断言（设计决定（2026-11-21））：llm-pre-send 钩子不得直接向会话日志写 llm/retry 型事件 ——
//
// 背景：v4.11 之前的旧 emitRetryEvent 直接 session.append('llm/retry', …)，写出的事件违反宿主加载期
// 关系校验（dsh-session-persistence-jsonl worker.cjs:12258-12281，链号必须递增、retryId 链内复用、
// provider 必须匹配打开的 request/header），曾致全机 25 个会话损坏——实证见 reports/LLM_RETRY_CORRUPTION.md；
// v4.11（plugin/llm-pre-send/CHANGE_LOG.md:195-276，删除记载在同文件 :231）已删该通道，提示改走
// command/run + command/done 事件对。本测试把「不回潮」固化成机检红线。
//
// 判定口径（IMPORTANT，本文档即口径说明）：
// 1) 匹配对象＝剥离注释后的代码文本。块注释 /*…*/ 与行注释 // 一律剥离（注释字符替换为等长空格、
//    换行与行数保持不变，故报告行号＝原文件行号）；字符串/模板串字面量内容保留参与匹配。
//    现盘 v4.13 头注中存档引用 llm/retry（index.mjs:64/:68/:80）与 emitRetryEvent（:72/:86）均在
//    块注释内，剥离后天然豁免——即本口径选「限定非注释行匹配」而非「允许注释命中」：注释里的历史
//    引用不算违规，代码区出现才算。
// 2) 违规模式（对剥离后逐行匹配，命中任一即违规）：
//    P1 append-first-arg：/\bappend\s*\(\s*(['"`])llm\\?\/retry/
//       —— append( 第一参为 'llm/retry' / "llm/retry" / `llm/retry` 字面量或模板串（开头匹配，故
//       'llm/retry-started' 同样命中；容 'llm\/retry' 转义写法）。
//    P2 append-arg-combo：同一行同时出现 /\bappend\s*\(/ 与 /(['"`])llm\\?\/retry/
//       —— 组合兜底：llm/retry 字符串出现在 append 调用实参任意位置（如 append(x, 'llm/retry')）。
//    P3 emitRetryEvent：/\bemitRetryEvent\b/
//       —— 该标识符 v4.11 已整体删除，代码区任何出现都视为回潮信号。
// 3) 已知边界（静态文本断言的固有限制，如实声明，非豁免）：正则字面量按普通代码处理——若某正则
//    内含奇数个引号或 '//'，该行可能局部误判（现盘 index.mjs 的正则均无此形态）；跨行模板串 ${}
//    嵌套内的注释不剥离；常量间接（append(RETRY_TYPE)）与运行时拼接不在字面量级检测范围内，
//    如需覆盖应升级为 AST 级检查。合法通道（command/run、command/done）不受影响，已入自检用例。
//
// 跑法：node tests\llm-pre-send-no-retry-append.test.mjs [目标文件路径]
//   默认目标 plugin/llm-pre-send/index.mjs；位置参数或环境变量 LLM_PRE_SEND_TARGET 可改指目标副本
//   （供诱饵自证实验用，不动原文件）。文件名匹配 tests/*.test.mjs，故同时被 package.json:14 的
//   `node --test "tests/*.test.mjs"` 入口收纳。

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const argTarget = process.argv.slice(2).find((a) => !a.startsWith('-'));
const TARGET = argTarget
  || process.env.LLM_PRE_SEND_TARGET
  || path.resolve(TESTS_DIR, '..', '..', 'lib', 'adapter', 'hook-core.mjs');

/** 剥离注释：注释字符替换为等长空格（换行保留 → 行号与原文件一致）；字符串/模板串内容保留。
 *  状态机覆盖 code / 行注释 / 块注释 / 单引号 / 双引号 / 模板串六态；正则字面量按 code 处理（口径边界见文件头）。 */
function stripComments(src) {
  const out = src.split('');
  let st = 'code'; // code | line | block | single | double | template
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    const n = src[i + 1];
    if (st === 'code') {
      if (c === '/' && n === '/') { out[i] = ' '; out[i + 1] = ' '; i += 1; st = 'line'; }
      else if (c === '/' && n === '*') { out[i] = ' '; out[i + 1] = ' '; i += 1; st = 'block'; }
      else if (c === "'") st = 'single';
      else if (c === '"') st = 'double';
      else if (c === '`') st = 'template';
    } else if (st === 'line') {
      if (c === '\n') st = 'code'; else out[i] = ' ';
    } else if (st === 'block') {
      if (c === '*' && n === '/') { out[i] = ' '; out[i + 1] = ' '; i += 1; st = 'code'; }
      else if (c !== '\n') out[i] = ' ';
    } else if (st === 'single' || st === 'double') {
      if (c === '\\') i += 1; // 转义：跳过下一字符（原文保留）
      else if (c === '\n') st = 'code'; // 单双引号串不允许裸换行，保守回 code
      else if ((st === 'single' && c === "'") || (st === 'double' && c === '"')) st = 'code';
    } else if (st === 'template') {
      if (c === '\\') i += 1;
      else if (c === '`') st = 'code'; // ${} 嵌套不展开（口径边界，见文件头）
    }
  }
  return out.join('');
}

const RE_APPEND_CALL = /\bappend\s*\(/;
const RE_RETRY_LITERAL = /(['"`])llm\\?\/retry/; // 前缀匹配：'llm/retry' 与 'llm/retry-started'、`llm/retry`、'llm\/retry' 均命中
const RE_APPEND_FIRST_ARG = /\bappend\s*\(\s*(['"`])llm\\?\/retry/;
const RE_EMIT_RETRY_EVENT = /\bemitRetryEvent\b/;

/** 逐行检测，返回违规数组 [{ line, pattern, snippet }]（line＝原文件行号，snippet＝原行 trim 后片段）。 */
function detectViolations(src) {
  const stripped = stripComments(src);
  const rawLines = src.split(/\r?\n/);
  const codeLines = stripped.split(/\r?\n/);
  const found = [];
  codeLines.forEach((line, idx) => {
    const lineNo = idx + 1;
    const hit = (pattern) => found.push({ line: lineNo, pattern, snippet: rawLines[idx].trim() });
    if (RE_APPEND_FIRST_ARG.test(line)) hit('P1 append 第一参为 llm/retry 字面量/模板串');
    else if (RE_APPEND_CALL.test(line) && RE_RETRY_LITERAL.test(line)) hit('P2 llm/retry 字符串出现在 append 调用实参中');
    if (RE_EMIT_RETRY_EVENT.test(line)) hit('P3 代码区出现 emitRetryEvent 标识符');
  });
  return found;
}

test('防回潮红线: 目标文件不得直接写 llm/retry 会话事件（目标 ' + TARGET + '）', () => {
  assert.ok(fs.existsSync(TARGET), `目标文件不存在：${TARGET}`);
  const src = fs.readFileSync(TARGET, 'utf8');
  const violations = detectViolations(src);
  if (violations.length > 0) {
    assert.fail([
      `检出 ${violations.length} 处违规——钩子不得直接 append llm/retry 型会话事件（v4.11 已弃用该通道，曾致 25 个会话损坏，见 reports/LLM_RETRY_CORRUPTION.md）：`,
      ...violations.map((v) => `  行 ${v.line} [${v.pattern}] ${v.snippet.slice(0, 160)}`),
    ].join('\n'));
  }
});

test('检测器自检: 三类诱饵形态必被抓（NEGATIVE），注释存档引用与 command 通道必豁免', () => {
  // 注释存档行（第 1-2 行）与合法 command 通道（第 8-9 行）不得命中；第 4-7 行四类诱饵必须全部命中。
  const decoy = [
    '// 注释存档：旧 emitRetryEvent 与 llm/retry 通道的历史引用应被豁免',
    "/* 块注释存档：session.append('llm/retry', …) 旧实现示意 */",
    'const session = { append(type, data) {} };',
    "session.append('llm/retry', { code: 'DECOY' });",
    'session.append(`llm/retry`, { code: "DECOY-TPL" });',
    "session.append(x, 'llm/retry-started', {});",
    'emitRetryEvent(session, meta);',
    "session.append('command/run', { commandId });",
    "session.append('command/done', { commandId, kind: 'success' });",
  ].join('\n');
  const v = detectViolations(decoy);
  assert.deepEqual(
    v.map((x) => [x.line, x.pattern.slice(0, 2)]),
    [[4, 'P1'], [5, 'P1'], [6, 'P2'], [7, 'P3']],
    'P1 单引号/模板串、P2 组合、P3 标识符四诱饵全中；注释存档与 command 通道零误报',
  );
});
