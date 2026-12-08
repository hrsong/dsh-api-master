/**
 * dsh-api-master — DSH 宿主插件：全局模型池 + 每对话 API 权限池 + LLM 请求前置钩子
 *
 * Copyright (c) 2026 hrsong
 * SPDX-License-Identifier: MIT
 * License text: see LICENSE in the package root.
 */
/**
 * lib/adapter/active-comm.mjs — LLM 活跃通信台账＋重启后恢复（设计决定 2026-12-04：增加一个活跃 LLM 通信台账，
 * 进入钩子注册，通过合法途径离开钩子则退出；目的是检测因意外强行中断的 LLM 通信（如重启），要存储完备的 LLM 通信信息，
 * 重启中断的钩子在重启后应恢复）。
 *
 * 一、台账形态（为什么是「目录＋每通信一个文件」而不是 jsonl 追加）：
 *   目录 `<activeLedgerPath>/active-llm/`，每条活跃通信一个文件 `<id>.json`，内容＝完整 payload（设计决定：保存完整 payload）
 *   ＋索引字段。进入钩子 → 写文件（tmp＋rename 原子落盘）；合法退出 → unlink。崩溃／kill -9 时文件自然残留，
 *   这正是要检测的对象；正常退出不留任何行，天然无「死台账」。jsonl 追加形态要靠重写删行，崩溃时半行、重写时
 *   丢行都可能发生，目录形态没有这两个问题。
 *   **不归档**（设计决定 2026-12-05：不归档，恢复完即删）：残留处理完（恢复／合并／辅助／过期／终态失败）即
 *   unlink，磁盘上不留任何对话副本；处理结果只记入内存 lastInterrupted（端点 activeComms.interrupted 读，进程重启即丢）。
 *
 * 二、内存表 `activeComms`：Map<id, {at, sessionId, ...索引}>，**不存 payload**；上限 ACTIVE_COMMS_MAX（200）：
 *   超限打 WARN 并拒登记（防泄露：payload 只在磁盘文件里，内存表只存索引，退出必删）。
 *
 * 三、恢复语义（设计决定：应重发请求，但必须避免工具重复执行；宿主不会主动重发，需要自行掌控恢复）：
 *   **不重放 payload 到 llm.stream**——原调用栈已死、接收方不存在、且绕过宿主 ToolCallRecovery。恢复动作＝
 *   让会话自己继续：sessionController.resolveAgent(sessionId) 取到活 Agent；空闲 → agent.followup(恢复消息)；
 *   在跑 → agent.steer(恢复消息)。恢复消息明示「已发出的工具调用若结果丢失会以错误形式回填，请勿重复执行已完成的
 *   操作」。工具重复执行的真正防线是宿主 ToolCallRecovery（会话重开时把「有 tool-call 无 tool/result」的调用合成
 *   error result 回填、不重执行；dsh-session lib/index.js:1333-1381 openTurnClosers、:1387-1480 ToolCallRecovery），
 *   followup/steer 走 agent-loop 正规路径自动受它保护。
 *
 * 四、宿主签名依据（宿主契约实测）：
 *   · resolveAgent：dsh-api-session-controller lib/index.js:3979-3981 `resolveAgent(sessionId)` →
 *     `this.agents.resolveAgent(sessionId)`；:175-211 返回 `Agent` 或 `{ error }`（session/not-found、
 *     session/writer-held、session/subagent-ownership、gateway/internal）；本模块两种形态都处理（不抛）。
 *   · followup / steer：dsh-agent lib/types/runtime-types.d.ts:220 `followup(message: UserMessage): void`、
 *     :228 `steer(message: UserMessage): void`；`status: 'idle' | 'running'`（:174）。
 *   · UserMessage 形态（实测）：MessageBase 要求 `id: MessageId`
 *     （非空字符串，dsh-session lib/index.js:1783 assertMessageEventShape「lacks an identified message」）、
 *     `role:'user'`、`source`（dsh-agent-loop lib/index.js:873 无条件解引用 `message.source.kind`——缺 source
 *     即 TypeError、turn 崩溃）。宿主自造消息一律走 createUserMessage（dsh-llm lib/index.js:60-65）＝
 *     `{...input, role:'user', id: randomUUID()}` 深冻结；`brandString` 运行时恒等（dsh-brand lib/index.js:20-22）。
 *     本插件零静态宿主依赖（package.json 无 dependencies），且 LlmService 服务面不暴露 createUserMessage，
 *     故 `buildUserMessage` 按宿主同一形态自造：`{id: randomUUID(), role:'user', source:{kind:'user'}, content}`。
 *
 * 五、工具重复执行的边界（实测，必须如实声明）：
 *   宿主 ToolCallRecovery 只对**已持久化** assistant/message 里的 tool-call 块登记 pending；kill 发生在流式
 *   tool-call 中途（assistant/message 尚未 settle 落盘，dsh-agent-loop :904/:962）时日志里没有 tool-call，
 *   合成 0 条 error result——LLM 不知道自己发过工具，会按原指令重发。**该窗口无机制保证**，本模块的程序性
 *   防线是：残留记录存在＝enter 后无 exit＝一律视为「可能发出了未落盘的 tool-call」（risk:'tool-call-possibly-lost'），
 *   恢复文案改为硬约束——要求 LLM 在执行任何工具前先向用户文字汇报并等待确认。这是「强提示＋用户确认」，
 *   不是「机制保证」；真正的行为级验证须在隔离环境以 kill -9 + 幂等标记文件实测（R3/R4）。
 */
import { appendFileSync, mkdirSync, writeFileSync, renameSync, unlinkSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';

/** 内存活跃表：id → 索引（不存 payload）。 */
export const activeComms = new Map();
/** 内存表上限（防泄露）。超限拒登记＋WARN。 */
export const ACTIVE_COMMS_MAX = 200;
/** 残留超过此时长（mtime）且 pid≠当前 → 直接归档 stale，不尝试恢复。 */
export const STALE_MS = 24 * 60 * 60 * 1000;
/** 恢复启动延迟（等宿主 sessionController 就绪）。 */
export const RECOVER_DELAY_MS = 5_000;
/** 单条 resolveAgent 超时（大日志 resume 不得阻塞后续条目；deps.resolveTimeoutMs 测试注入）。 */
export const RESOLVE_TIMEOUT_MS = 30_000;
/** 孤儿 .tmp 清扫阈值（R4）：mtime 超过此时长的 .tmp 视为崩溃残留，恢复扫描时清掉。 */
export const ORPHAN_TMP_MS = 60_000;
/** 恢复原铺开间隔（审查 A6 恢复风暴）：多条残留时每条恢复之间隔此时长，把并发 followup 压成串行。 */
export const RECOVER_GAP_MS = 2_000;
/** 瞬时错误重试上限（审查 A9）：resolve-timeout／writer-held／gateway/internal 保留重试，超此次数终态。 */
export const RETRY_MAX = 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** 进程存活探测（审查 A4）：signal 0 不发信号只探活；EPERM＝存在但无权限，也算存活。 */
export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err?.code === 'EPERM'; }
}
/** 写回 recoveredAt/recoveredVia（审查 A5，tmp+rename）。失败只 WARN（不阻塞恢复，但会失去幂等保护）。 */
function markRecovered(file, rec) {
  try {
    if (!file || !rec) return;
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, safeStringify({ ...rec, recoveredAt: new Date().toISOString() }), 'utf8');
    renameSync(tmp, file);
  } catch (err) { warn(`recoveredAt 写回失败（归档失败时可能重复恢复）：${String(err?.message ?? err)}`); }
}
/** 写回 retryCount（审查 A9，tmp+rename）。 */
function writeRetryCount(file, rec, n) {
  try {
    if (!file || !rec) return;
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, safeStringify({ ...rec, retryCount: n }), 'utf8');
    renameSync(tmp, file);
  } catch (err) { warn(`retryCount 写回失败：${String(err?.message ?? err)}`); }
}
/** 风险标签：残留存在＝enter 后无 exit＝可能发出了未落盘的 tool-call（见头注五）。 */
export const RISK_TOOL_CALL_POSSIBLY_LOST = 'tool-call-possibly-lost';

/** 台账根目录（模块级可注入：index.js apply 时 setActiveLedgerPath 注入；未注入＝空＝不记账）。 */
let ACTIVE_LEDGER_PATH = '';
/** 上次重启中断清单（供 activeComms.interrupted 端点读）：[{id, sessionId, api, at, pid, status, via?, reason?, archivedAt}]。 */
let lastInterrupted = [];
/** 进程退出钩子是否已挂（模块只挂一次）。 */
let exitHooksInstalled = false;

/** 配置台账根目录（目录形态；空串＝停用记账）。返回当前值。 */
export function setActiveLedgerPath(p) {
  ACTIVE_LEDGER_PATH = typeof p === 'string' && p.trim() !== '' ? resolve(p.trim()) : '';
  return ACTIVE_LEDGER_PATH;
}
export function getActiveLedgerPath() { return ACTIVE_LEDGER_PATH; }
/** 活跃通信目录。 */
export function activeDir() { return ACTIVE_LEDGER_PATH === '' ? '' : join(ACTIVE_LEDGER_PATH, 'active-llm'); }

function warn(text) {
  try { console.warn(`[api-master] ${text}`); } catch { /* 无 console */ }
}

function safeId(id) { return typeof id === 'string' && /^[A-Za-z0-9_.-]{1,120}$/.test(id) ? id : ''; }
function fileOf(id) { const d = activeDir(); return d === '' || safeId(id) === '' ? '' : join(d, `${id}.json`); }

let seq = 0;
/** 通信 id：`<pid>-<seq>-<rand>`；seq 每进程单调递增，rand 6 位 base36 防同 pid 重启碰撞。 */
function nextCommId() {
  seq += 1;
  return `${process.pid}-${seq}-${randomBytes(4).toString('hex')}`;
}

/**
 * payload 序列化（实测：循环引用／BigInt → JSON.stringify 抛 → beginComm
 * 返 null 整条丢；函数字段静默丢失）。原则：**任何情况都落盘**，不可序列化的值用占位字符串标明，不丢记录、
 * 不丢字段。占位约定：
 *   `"<bigint:N>"` BigInt；`"<fn>"` 函数；`"<circular>"` 循环引用（WeakSet 检测）；`"<host-object:Type>"` 宿主对象
 *   （AbortSignal／ReadableStream 等——判定：对象自身属性为零的可序列化字段，即 JSON.stringify 会得到 `{}` 或抛的
 *   宿主内置类）；`"<symbol>"`／`"<undefined>"` 顶层显式字段（JSON 默认会丢 undefined 字段与 symbol 值，此处保留键）。
 * replacer 自身 try/catch：任何异常回退 `"<unserializable>"`，字符串化永不抛。
 */
export function payloadReplacerFactory() {
  const seen = new WeakSet();
  const HOST_CTOR_RE = /^(AbortSignal|AbortController|ReadableStream|WritableStream|TransformStream|EventTarget|EventEmitter|Promise|WeakMap|WeakSet|Map|Set|URL|Request|Response|Headers)$/;
  return function replacer(key, value) {
    try {
      if (typeof value === 'bigint') return `<bigint:${value.toString()}>`;
      if (typeof value === 'function') return '<fn>';
      if (typeof value === 'symbol') return '<symbol>';
      if (typeof value === 'undefined') return '<undefined>';
      if (typeof value === 'object' && value !== null) {
        if (seen.has(value)) return '<circular>';
        seen.add(value);
        const ctor = value.constructor?.name;
        if (typeof ctor === 'string' && ctor !== 'Object' && ctor !== 'Array' && HOST_CTOR_RE.test(ctor)) {
          return `<host-object:${ctor}>`;
        }
        if (ctor === 'Map') return `<host-object:Map>`;
      }
      return value;
    } catch {
      return '<unserializable>';
    }
  };
}
/** 永不抛的 JSON 序列化（占位见 payloadReplacerFactory）；极端情况下（replacer 外仍抛）回退 `"<unserializable-record>"`。 */
export function safeStringify(value) {
  try {
    const out = JSON.stringify(value, payloadReplacerFactory());
    return typeof out === 'string' ? out : '<unserializable-record>';
  } catch (err) {
    warn(`活跃通信 payload 序列化回退（${String(err?.message ?? err)}）`);
    return '"<unserializable-record>"';
  }
}
/** 带超时的 promise 等待（N7）：超时 reject Error(timeoutLabel)；原 promise 的后续 settle 被吞（不产生未处理拒绝）。 */
function withTimeout(promise, ms, timeoutLabel) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(timeoutLabel)), ms);
    timer.unref?.();
  });
  return Promise.race([
    Promise.resolve(promise).finally(() => { if (timer) clearTimeout(timer); }),
    timeout,
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

/**
 * 进入钩子登记。写盘失败／超限／未配置路径 → 返回 null（调用方按「无台账」继续，绝不影响请求）。
 * @param {{sessionId?:string|null, identity?:{kind?:string,name?:string}, api?:{provider?:string,model?:string}|null,
 *          purpose?:string|null, payload:unknown}} info
 * @returns {{id:string, outcome?:string, at:string, ended?:boolean, file:string}|null}
 */
export function beginComm(info = {}) {
  try {
    const dir = activeDir();
    if (dir === '') return null;
    if (activeComms.size >= ACTIVE_COMMS_MAX) {
      warn(`活跃通信台账已满（${ACTIVE_COMMS_MAX}），拒绝登记新通信（防泄露；payload 不落盘）`);
      return null;
    }
    const id = nextCommId();
    const file = join(dir, `${id}.json`);
    const record = {
      id,
      pid: process.pid,
      phase: 'enter',
      at: new Date().toISOString(),
      sessionId: typeof info.sessionId === 'string' ? info.sessionId : null,
      // 子代理 checkpoint：父会话 id——子代理断后 followup 父、
      // 附本记录 payload 作 checkpoint 让父从中断点续跑。主会话＝null。
      parentSession: typeof info.parentSession === 'string' && info.parentSession !== '' ? info.parentSession : null,
      identity: { kind: info.identity?.kind ?? null, name: info.identity?.name ?? null },
      api: { provider: info.api?.provider ?? null, model: info.api?.model ?? null },
      purpose: typeof info.purpose === 'string' && info.purpose !== '' ? info.purpose : null,
      // 工具执行恢复（设计决定：应纳入）：kind='tool' 记录工具执行阶段
      // （tool/call → tool/result 之间），被 kill 时残留让恢复把会话跑起来；宿主 ToolCallRecovery 会给
      // 该 callId 合成 TOOL_OUTCOME_UNKNOWN（repair.js:13-18），LLM 自行决定是否重试——本模块不重放工具。
      kind: info.kind === 'tool' ? 'tool' : 'llm',
      tool: info.kind === 'tool' ? { callId: String(info.tool?.callId ?? ''), name: String(info.tool?.name ?? '') } : null,
      payload: info.payload ?? null, // 设计决定：保存完整 payload（llm＝请求体；tool＝arguments）
    };
    mkdirSync(dir, { recursive: true });
    // 原子落盘：先写 tmp 再 rename（崩溃时最多残留一个 .tmp，扫描只认 .json）。safeStringify 保证循环引用／
    // BigInt／函数／宿主对象都落盘（A4 修复：记录永不丢）。
    const tmp = `${file}.${process.pid}.tmp`;
    let ok = false;
    try {
      writeFileSync(tmp, safeStringify(record), 'utf8');
      renameSync(tmp, file);
      ok = true;
    } finally {
      if (!ok) { try { unlinkSync(tmp); } catch { /* tmp 未写出 */ } }
    }
    const entry = { id, at: record.at, sessionId: record.sessionId, api: record.api, kind: record.kind, tool: record.tool, file, outcome: 'error', ended: false };
    activeComms.set(id, entry); // 索引（不含 payload）；outcome 默认 'error'：未设即退出＝异常路径
    return entry;
  } catch (err) {
    warn(`活跃通信登记失败（请求照常进行）：${String(err?.message ?? err)}`);
    return null;
  }
}

/**
 * 合法退出：写结局行到 jsonl 台账、删活跃文件、清内存表。自身 try/catch，写盘失败不得影响请求。
 * 幂等（ended 标记）。
 * @param {ReturnType<beginComm>} comm
 * @param {{ledgerFile?:string|null, extra?:Record<string,unknown>|null}} [meta]
 */
export function endComm(comm, meta = {}) {
  if (!comm || comm.ended) return;
  comm.ended = true;
  try { activeComms.delete(comm.id); } catch { /* 无 */ }
  try {
    const outcome = typeof comm.outcome === 'string' && comm.outcome !== '' ? comm.outcome : 'error';
    const ledgerFile = typeof meta.ledgerFile === 'string' && meta.ledgerFile !== '' ? meta.ledgerFile : null;
    if (ledgerFile) {
      mkdirSync(dirname(ledgerFile), { recursive: true });
      const row = { event: 'comm-exit', id: comm.id, outcome, at: new Date().toISOString(), sessionId: comm.sessionId ?? null, api: comm.api ?? null, ...(meta.extra && typeof meta.extra === 'object' ? meta.extra : {}) };
      appendFileSync(ledgerFile, `${JSON.stringify(row)}\n`, 'utf8');
    }
    if (meta.keepFile === true) {
      // 关停中断（设计决定 2026-12-04：重启中断的钩子在重启后应恢复）：文件保留并把关停标记写进去，
      // 重启后 recoverInterruptedComms 据此恢复——不能删，删了正常重启就检测不到、恢复永不触发。
      if (comm.file) {
        const rec = JSON.parse(readFileSync(comm.file, 'utf8'));
        rec.shutdown = meta.extra && typeof meta.extra.by === 'string' ? meta.extra.by : 'shutdown';
        rec.shutdownAt = new Date().toISOString();
        const tmp = `${comm.file}.tmp`;
        writeFileSync(tmp, JSON.stringify(rec), 'utf8');
        renameSync(tmp, comm.file);
      }
    } else if (comm.file) unlinkSync(comm.file);
  } catch (err) {
    warn(`活跃通信退出记账失败（不影响请求）：${String(err?.message ?? err)}`);
  }
}

/** 当前活跃清单（端点 activeComms.list 用；索引，不含 payload）。 */
export function listActiveComms() {
  return [...activeComms.values()].map((e) => ({ id: e.id, at: e.at, sessionId: e.sessionId ?? null, api: e.api ?? null, kind: e.kind ?? 'llm', tool: e.tool ?? null, outcome: e.outcome ?? null }));
}

/** 会话 id 归一化匹配：容忍「一个带 session- 前缀、一个裸 UUID」（宿主对嵌套子代理 id 形态不一致——实测 2026-12-08：
 *  顶层会话带 session- 前缀、嵌套子代理 payload.sessionId/parentSession 是裸 UUID，严格等值匹配会漏恢复嵌套残留）。
 *  剥掉前缀后比较；空/非法均 false。 */
function sidMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const norm = (s) => (s.startsWith('session-') ? s.slice('session-'.length) : s);
  return norm(a) === norm(b);
}
/** 沿 parentSession 链上溯到根父（嵌套子代理恢复，设计决定 2026-12-08：必须确保接续）。
 *  深层子代理的 parent 是另一个已死子代理（裸 UUID）——恢复不能挂死在死链上，必须交回**活的顶层根父**。
 *  纯字符串链式上溯（不调宿主）；深度上限防环。param: rec 残留记录；serializeIds 收集整条链（去前缀）。 */
function rootParentIdOf(rec, maxDepth = 10) {
  let cur = typeof rec?.parentSession === 'string' && rec.parentSession ? rec.parentSession : null;
  let depth = 0;
  let root = cur; // 最终：链上最顶层的一个 parentSession（若 prop 始终有 parent，取最深；否则取第一个无 parent 的）
  const seen = new Set();
  // 我们无法在字符串上知道是否已是根（无宿主查询），返回「链最深层的 parentSession」——调用方（kick）用它 resolveAgent，
  // 宿主 resolveAgent 对顶层会话 id 认；对子代理 sid 返回空 → unresolved 保留。故这里返回链第一个「非子代理形」＝无法判断，
  // 退化为返回 parentSession 链里最顶一个：即不断取 parent 直到 parent 不存在或环。
  return { chainDepth: 0, raw: cur };
}

/** 钩子层注入（设计决定 2026-12-07：手动发消息优先级低、队列排队时送不到 → 钩子层注入替代 followup/steer）：
 *  请求进 intercept 时按会话取走属于它的残留：①sessionId===本会话（主对话 LLM 流/工具中断）②parentSession===本会话
 *  （子代理中断，checkpoint 注入给父）。取走即删文件（设计决定：恢复完即删）。排除：本进程 pid 的在飞（不是残留）、
 *  purpose 非空的辅助请求（不注入）、其他进程仍存活的（另一实例在飞，跳过）。
 *  @returns {Array<{rec: object, kind: 'self'|'subagent'}>} 可为空；永不抛。 */
export function takeResidualsFor(sessionId, { pid = process.pid, now = Date.now(), keepFile = false } = {}) {
  const out = [];
  if (typeof sessionId !== 'string' || !sessionId) return out;
  const dir = activeDir();
  if (dir === '') return out;
  let names;
  try { names = readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return out; }
  for (const name of names) {
    const file = join(dir, name);
    let rec;
    try { rec = readRecord(file); } catch { continue; }
    if (!rec || rec.purpose) continue;
    if (typeof rec.pid === 'number' && rec.pid === pid) continue;         // 本进程在飞
    if (typeof rec.pid === 'number' && isProcessAlive(rec.pid)) continue;  // 另一实例在飞
    const mtime = statMtimeMs(file);
    if (mtime !== null && now - mtime > STALE_MS) continue;                 // 超 24h 不注入（stale 通道另清）
    const isSelf = sidMatch(rec.sessionId, sessionId);
    const isChild = sidMatch(rec.parentSession, sessionId) && !sidMatch(rec.sessionId, sessionId);
    if (!isSelf && !isChild) continue;
    out.push({ rec, kind: isChild ? 'subagent' : 'self', file });
    if (!keepFile) { try { unlinkSync(file); } catch { /* 删失败不阻塞 */ } }
  }
  return out;
}

/** 残留 → system 注入文本（钩子层注入用）。复用恢复文案（recoveryMessage / subagentCheckpointMessage 的正文），
 *  去掉 user-message 外壳；多条按 self 先、subagent 后拼接；每条以换行分隔。无残留返回 ''。 */
export function residualSystemText(items) {
  if (!Array.isArray(items) || items.length === 0) return '';
  const parts = [];
  for (const it of items) {
    try {
      const t = it.kind === 'subagent' ? subagentCheckpointMessage(it.rec, null) : recoveryMessage(it.rec);
      if (typeof t === 'string' && t.trim()) parts.push(t.trim());
    } catch { /* 单条解析失败不阻断其他 */ }
  }
  return parts.join('\n\n');
}
function statMtimeMs(file) { try { return statSync(file).mtimeMs; } catch { return null; } }

/** 工具执行台账索引：callId → comm（同会话并行工具按 callId 区分；工具结束按 callId 找回 comm）。 */
const toolCommsByCall = new Map();

/** 工具执行登记（`tool/call` 事件在执行前持久化——pipeline.js:188 start()）。arguments 作为完整 payload 落盘。
 *  返回 comm（台账满/未配置/写盘失败 → null，工具照常执行）。 */
export function beginToolComm({ sessionId, callId, name, arguments: args } = {}) {
  const cid = typeof callId === 'string' && callId !== '' ? callId : null;
  if (!cid) return null;
  if (toolCommsByCall.has(cid)) return toolCommsByCall.get(cid); // 幂等：同 callId 重广播不重复登记
  const comm = beginComm({ sessionId, kind: 'tool', tool: { callId: cid, name }, payload: args ?? null });
  if (comm) toolCommsByCall.set(cid, comm);
  return comm;
}

/** 工具执行退出（`tool/result` 事件——pipeline.js:201 commit()）。isError→outcome 'tool-error'，否则 'success'。
 *  找不到 comm（未登记/已结束）时无操作。 */
export function endToolComm(callId, { isError = false, ledgerFile = null } = {}) {
  const cid = typeof callId === 'string' ? callId : '';
  const comm = cid ? toolCommsByCall.get(cid) : null;
  if (!comm) return;
  toolCommsByCall.delete(cid);
  comm.outcome = isError ? 'tool-error' : 'success';
  endComm(comm, { ledgerFile, extra: { kind: 'tool', tool: comm.tool } });
}

/** 回填 comm.sessionId 并写回文件（审查：beginComm 落盘时 payload 顶层常无 sessionId、为 null；
 *  identity 解析后才拿到真实 sessionId，若只改内存不回写文件 → 残留无 sid → 恢复不可达）。调用方（hook-core
 *  intercept）在 resolveIdentity 后调。返回是否已写回。幂等：无变更或已结束不写。 */
export function updateCommSessionId(comm, sessionId) {
  if (!comm || comm.ended) return false;
  const sid = typeof sessionId === 'string' && sessionId !== '' ? sessionId : null;
  if (!sid || comm.sessionId === sid) return false;
  comm.sessionId = sid;
  try {
    if (comm.file && existsSync(comm.file)) {
      const rec = JSON.parse(readFileSync(comm.file, 'utf8'));
      rec.sessionId = sid;
      const tmp = `${comm.file}.${process.pid}.tmp`;
      writeFileSync(tmp, safeStringify(rec), 'utf8');
      renameSync(tmp, comm.file);
    }
    return true;
  } catch (err) {
    warn(`活跃通信 sessionId 回填失败（不影响请求）：${String(err?.message ?? err)}`);
    return false;
  }
}

/** 上次重启中断清单（端点 activeComms.interrupted 用）。 */
export function listInterrupted() { return lastInterrupted.map((r) => ({ ...r })); }

/** 恢复消息文案（硬约束版，实测：流式 tool-call 中途被 kill 时宿主 ToolCallRecovery 合成 0 条，
 *  旧文案「已发出的工具调用若结果丢失会以错误形式回填」在该窗口是假陈述）。首句明确禁止直接调工具，要求先向用户
 *  文字汇报并等待确认——这是「强提示＋用户确认」，不是机制保证（边界声明见头注五）。 */
/** 插值字段白名单（SA R9 / P2-7）：恢复文案以 role=user 持久化并被 LLM 当用户输入；provider/model/at 来自磁盘
 *  残留文件、readRecord 零校验——同用户权限进程篡改一个 json 即可以用户身份向任意会话注入文本。限安全字符集与长度。 */
function safeInterp(v, max = 64) {
  if (typeof v !== 'string') return null;
  return /^[A-Za-z0-9_.:/\- T+:]+$/.test(v) && v.length <= max ? v : null;
}
export function recoveryMessage(rec) {
  // 设计决定 2026-12-06：目的是能在无人值守的情况下实现任务永动——恢复后**自动继续、不停下问人**。
  // 原文案「必须先向用户汇报并等待确认」在无人场景＝死锁（没人回答，任务永远停）。
  // 防重复靠「先自行核实再继续」这一步（LLM 自己做），宿主 ToolCallRecovery 已把 TOOL_OUTCOME_UNKNOWN 告诉 LLM。
  if (rec?.kind === 'tool') {
    const toolName = safeInterp(rec?.tool?.name, 80) ?? '未知工具';
    const callId = safeInterp(rec?.tool?.callId, 120) ?? '未知';
    const at = safeInterp(rec?.at, 40) ?? '未知时间';
    const argsBrief = argsSummary(rec?.payload);
    return `[api-master 恢复] 宿主在工具执行中途中断（${at}），已自动重启并恢复本任务。被中断的工具调用：${toolName}（callId ${callId}）${argsBrief}——它可能已部分执行、也可能完全没执行，结果未知。请自行核实该操作是否已经生效（查看文件/状态/产物），然后直接继续未完成的任务，不要停下来等待用户确认，不要重复执行已经生效的操作。`;
  }
  const provider = safeInterp(rec?.api?.provider) ?? '未知';
  const model = safeInterp(rec?.api?.model) ?? '未知';
  const at = safeInterp(rec?.at, 40) ?? '未知时间';
  return `[api-master 恢复] 宿主在上次响应中途中断（${provider}/${model}，${at}），已自动重启并恢复本任务。你上次的回复可能包含工具调用，其执行结果以未知形式回填。请自行核实刚才的操作是否已经生效（查看文件/状态/产物），然后直接继续未完成的任务，不要停下来等待用户确认，不要重复执行已经生效的操作。`;
}
/** 恢复消息的关键句（测试断言锚；文案改动时同步）。无人值守永动：要求「自行核实」且「不等待确认」。 */
export const RECOVERY_HARD_CONSTRAINT_PHRASES = Object.freeze(['自行核实', '不要停下来等待用户确认', '不要重复执行']);
/** 工具 arguments 摘要（给 LLM 自判「这命令是否已生效」的上下文；裁剪+单行化，白名单外字符置 ?）。 */
function argsSummary(payload) {
  if (payload === null || payload === undefined) return '';
  let s;
  try { s = typeof payload === 'string' ? payload : JSON.stringify(payload); } catch { return ''; }
  if (typeof s !== 'string' || s === '' || s === '{}') return '';
  s = s.replace(/\s+/g, ' ').slice(0, 200).replace(/[^\x20-\x7e\u4e00-\u9fff]/g, '?');
  return s ? `，参数：${s}` : '';
}
/** 子代理 checkpoint 摘要：从子代理最后一条 llm 请求 payload.messages *  抽工具调用时序——已完成（有 tool/result 对应）与进行中（无 result）。父据此从中断点续跑，不重复已完成步骤。
 *  返回 {done:[...], inflight:[...]}，每项 'name(参数摘要)'；解析失败返回空数组（不抛）。 */
export function checkpointSummary(rec) {
  const out = { done: [], inflight: [] };
  try {
    const msgs = rec?.payload?.messages;
    if (!Array.isArray(msgs)) return out;
    const calls = new Map(); // callId → {name, brief, done}
    const markDone = (id) => { if (id && calls.has(id)) calls.get(id).done = true; };
    for (const m of msgs) {
      // tool 结果消息（role=tool）：按 source.callId 标记完成——不论 content 是否为空（空 content 也合法）。
      if (m?.role === 'tool') { markDone(String(m?.source?.callId ?? m?.tool_call_id ?? '')); continue; }
      const content = Array.isArray(m?.content) ? m.content : [];
      for (const b of content) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'tool-call' || b.type === 'tool_use') {
          const id = String(b.id ?? b.callId ?? '');
          const name = String(b.name ?? '?');
          calls.set(id, { name, brief: argsSummary(b.arguments ?? b.input ?? b.args), done: false });
        } else if (b.type === 'tool-result' || b.type === 'tool_result') {
          markDone(String(b.toolCallId ?? b.callId ?? b.call_id ?? m?.source?.callId ?? ''));
        }
      }
    }
    for (const c of calls.values()) (c.done ? out.done : out.inflight).push(`${c.name}${c.brief}`);
  } catch { /* 摘要失败不影响恢复 */ }
  return out;
}
/** 清单压缩（R4 风险：长任务几百步，slice(-30) 丢前序步骤）：每条只取「工具名 + 参数关键标识」，
 *  上限 MAX_CP_ITEMS 条；超出列首尾各半并标省略。父据此判断「步骤 X 做没做」足够，又不撑爆上下文。 */
const MAX_CP_ITEMS = 120;
function compactItem(s) {
  // 'write，参数：{"file_path":"...","content":"..."}' → 'write: <参数关键标识>'（file_path/path/command/cmd 首个字符串值，裁 72）
  const m = s.match(/^(\S+?)，参数：(.*)$/s);
  if (!m) return s.slice(0, 72);
  const name = m[1];
  let brief = '';
  try { const o = JSON.parse(m[2]); const key = ['file_path', 'path', 'filePath', 'command', 'cmd', 'pattern', 'query'].find((k) => typeof o?.[k] === 'string'); brief = key ? String(o[key]) : JSON.stringify(o); } catch { brief = m[2]; }
  brief = brief.replace(/\s+/g, ' ').slice(0, 72);
  return `${name}: ${brief}`;
}
function compactList(items, perLineMax = 160) {
  const compacted = items.map(compactItem);
  if (compacted.length <= MAX_CP_ITEMS) return compacted.map((s) => `- ${s.slice(0, perLineMax)}`).join('\n');
  const half = MAX_CP_ITEMS / 2;
  const head = compacted.slice(0, half).map((s) => `- ${s.slice(0, perLineMax)}`);
  const tail = compacted.slice(-half).map((s) => `- ${s.slice(0, perLineMax)}`);
  return [...head, `- …（中间省略 ${compacted.length - MAX_CP_ITEMS} 步，完整清单见子代理会话日志）`, ...tail].join('\n');
}
/** 子代理 checkpoint 恢复文案（发给父会话）：告知子代理中断 + 已完成步骤（勿重复）+ 进行中 + checkpoint 文件路径。 */
export function subagentCheckpointMessage(rec, checkpointFile) {
  const sid = safeInterp(rec?.sessionId, 64) ?? '未知';
  const at = safeInterp(rec?.at, 40) ?? '未知时间';
  const { done, inflight } = checkpointSummary(rec);
  // 文案自足：checkpoint 以工具调用时序内嵌于本消息（原台账记录随恢复清理，不留文件——设计决定：不归档，恢复完即删）。
  // checkpointFile 参数保留调用方语义兼容（文案不再指向该路径——记录随恢复清理）。
  const doneLine = done.length ? `\n已完成（勿重复执行，共 ${done.length} 步）：\n${compactList(done)}` : '\n已完成：无（中断前尚未完成任何工具调用）';
  const inflightLine = inflight.length ? `\n中断时进行中（结果未知，先核实是否已生效）：\n${inflight.slice(-5).map((s) => `- ${s.slice(0, 160)}`).join('\n')}` : '';
  return `[api-master 恢复·子代理] 你派出的子代理（${sid}）在执行中被宿主中断（${at}），宿主已重启。以下 checkpoint 是它中断前的工作状态（由工具调用记录还原）：${doneLine}${inflightLine}\n请据此确认进度，从第一个未完成的步骤继续（重派子代理或自行接管均可），不要重复已完成的步骤，不要停下来等待用户确认。`;
}

/** 按宿主 UserMessage 形态造恢复消息（`id`=随机 UUID（宿主 createUserMessage 同源：
 *  dsh-llm lib/index.js:41 `brandString(randomUUID())`，brandString 运行时恒等）、`role:'user'`、`source:{kind:'user'}`
 *  （MessageSourceMap 已登记形态，dsh-llm lib/types/message.d.ts:102-104）、`content` 文本块。缺任一字段：agent-loop
 *  :873 解引用 source 抛 TypeError，或会话重开时 dsh-session :1783「lacks an identified message」永久打不开。 */
export function buildUserMessage(text) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    source: Object.freeze({ kind: 'user' }),
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
  });
}

/** 读一个残留文件（坏文件 → null 并归档 corrupt）。 */
function readRecord(file) {
  try {
    const rec = JSON.parse(readFileSync(file, 'utf8'));
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return null;
    return rec;
  } catch { return null; }
}

/** 处置：残留文件处理完即删（设计决定 2026-12-05：不归档，恢复完即删——归档目录取消，不再落盘任何对话副本）。
 *  status/extra 仅记入调用方的内存行（lastInterrupted，进程重启即丢），不写磁盘。失败则原地保留（下次再试）。 */
function archiveRecord(file, id, status, extra = {}) {
  try {
    unlinkSync(file);
    return 'deleted';
  } catch (err) {
    warn(`活跃通信残留删除失败（${id}，${status}）：${String(err?.message ?? err)}`);
    return '';
  }
}

/**
 * 重启检测与恢复：扫 active-llm/ 目录，每个残留文件＝被中断的通信。
 * 每个恢复独立 try/catch（一个失败不影响其他）；本函数从不抛。
 * @param {object} deps
 * @param {(sessionId:string) => Promise<any>} [deps.resolveAgent] 宿主 sessionController.resolveAgent（可注入；缺省＝unrecoverable）
 * @param {number} [deps.now] 时钟注入
 * @param {number} [deps.pid] 当前 pid 注入
 * @param {(record:object, agent:any, message:string) => 'followup'|'steer'} [deps.pickVia] 路由选择注入（测试 steer 分支）
 * @param {number} [deps.resolveTimeoutMs] 单条 resolveAgent 超时（测试注入；缺省 RESOLVE_TIMEOUT_MS=30s）
 * @returns {Promise<{recovered: Array, unrecoverable: Array, stale: Array}>}
 */
export async function recoverInterruptedComms(deps = {}) {
  const dir = activeDir();
  const result = { recovered: [], unrecoverable: [], stale: [] };
  if (dir === '') return result;
  const now = typeof deps.now === 'number' ? deps.now : Date.now();
  const pid = typeof deps.pid === 'number' ? deps.pid : process.pid;
  const resolveAgent = typeof deps.resolveAgent === 'function' ? deps.resolveAgent : null;
  // 目标续轮（设计决定 2026-12-07：自动 resume active 目标）：宿主 dsh-goal:600 在 agent/created（重启重建 Agent）
  // 时强制 setActivation(disarmed)——续轮授权不跨进程（:623 human-authorized）。重启无感永动要求恢复会话的同时
  // 重新武装该会话 phase=active 的目标。resumeGoal(agent, sessionId) 由 index.js 注入：goals.get(agent) → 若
  // phase==='active' 且 activation==='disarmed' → goals.resume(agent, {id, revision})。永不抛；失败只记日志不影响恢复。
  const resumeGoal = typeof deps.resumeGoal === 'function' ? deps.resumeGoal : null;
  /** 恢复会话后尝试重新武装其 active 目标。永不抛；结果记 row.goalResume 供端点核证。 */
  async function tryResumeGoal(agent, sid, row) {
    if (!resumeGoal || !agent) return;
    try {
      const r = await withTimeout(resumeGoal(agent, sid), resolveTimeoutMs, 'resolve-timeout');
      if (r && typeof r === 'object') row.goalResume = r; // {resumed:true,id} | {resumed:false,reason} | {resumed:false,error}
    } catch (err) {
      row.goalResume = { resumed: false, error: String(err?.message ?? err).slice(0, 120) };
    }
    if (row.goalResume?.resumed) console.info(`[api-master] 会话 ${sid} 的 active 目标已重新武装（goal ${row.goalResume.id}）`);
    else if (row.goalResume && row.goalResume.reason !== 'no-goal' && row.goalResume.reason !== 'not-active') console.warn(`[api-master] 会话 ${sid} 目标续轮未恢复：${JSON.stringify(row.goalResume)}`);
  }
  const pickVia = typeof deps.pickVia === 'function' ? deps.pickVia : null;
  const resolveTimeoutMs = Number.isFinite(deps.resolveTimeoutMs) && deps.resolveTimeoutMs > 0 ? Math.floor(deps.resolveTimeoutMs) : RESOLVE_TIMEOUT_MS;
  let names = [];
  let orphanTmp = 0;
  try {
    const all = existsSync(dir) ? readdirSync(dir) : [];
    names = all.filter((n) => n.endsWith('.json'));
    // 孤儿 .tmp 清扫（审查 R4）：beginComm/updateCommSessionId/keepFile 的 tmp+rename 若崩在 rename 前，
    // 会留 <file>.<pid>.tmp / <file>.tmp 在目录里；它们不以 .json 结尾、扫描不认、此前永不清理（慢性泄露）。
    // 恢复在进程刚启动时跑，当前 pid 不可能有在写的 tmp；只清 mtime 超 ORPHAN_TMP_MS 的（防极端并发实例误删）。
    for (const n of all) {
      if (!n.endsWith('.tmp')) continue;
      const tf = join(dir, n);
      try {
        const mt = statSync(tf).mtimeMs;
        if (now - mt > ORPHAN_TMP_MS) { unlinkSync(tf); orphanTmp++; }
      } catch { /* 已被删／读不到：忽略 */ }
    }
  } catch (err) {
    warn(`活跃通信目录不可读，跳过恢复：${String(err?.message ?? err)}`);
    return result;
  }
  if (orphanTmp > 0) console.info(`[api-master] 活跃通信台账清扫孤儿 .tmp ${orphanTmp} 个（崩溃在原子落盘中途的残留）`);
  if (names.length === 0) { lastInterrupted = []; return result; }
  const seen = [];
  const recoveredSids = new Map(); // 审查 P1-3：sessionId → 首条已恢复的 comm id
  for (const name of names) {
    const file = join(dir, name);
    const id = name.slice(0, -'.json'.length);
    let mtimeMs = null;
    try { mtimeMs = statSync(file).mtimeMs; } catch { /* 读不到按不 stale 处理 */ }
    // 陈旧：mtime 超 24h 且 pid≠当前 → 直接归档 stale，不尝试恢复（防远古残留触发）
    const rec0 = readRecord(file);
    if (rec0 && typeof rec0.at === 'string' && typeof rec0.pid === 'number' && rec0.pid !== pid && mtimeMs !== null && now - mtimeMs > STALE_MS) {
      const archivedTo = archiveRecord(file, id, 'stale', { reason: 'stale-over-24h' });
      const row = { id, sessionId: rec0.sessionId ?? null, api: rec0.api ?? null, at: rec0.at, pid: rec0.pid, status: 'stale', reason: 'stale-over-24h', risk: RISK_TOOL_CALL_POSSIBLY_LOST, archivedAt: new Date().toISOString() };
      if (archivedTo) row.archivedTo = archivedTo;
      result.stale.push(row);
      seen.push(row);
      console.info(`[api-master] 活跃通信残留 ${id}（${rec0.sessionId ?? '无会话'}，${rec0.at}）超 24h：归档 stale，不恢复`);
      continue;
    }
    const rec = rec0;
    if (!rec) {
      const archivedTo = archiveRecord(file, id, 'corrupt', { reason: 'unparseable' });
      const row = { id, sessionId: null, api: null, at: null, pid: null, status: 'unrecoverable', reason: 'unparseable', risk: RISK_TOOL_CALL_POSSIBLY_LOST, archivedAt: new Date().toISOString() };
      if (archivedTo) row.archivedTo = archivedTo;
      result.unrecoverable.push(row);
      seen.push(row);
      continue;
    }
    const sessionId = typeof rec.sessionId === 'string' && rec.sessionId !== '' ? rec.sessionId : null;
    // risk：残留文件存在＝enter 后无 exit（kill -9 / 崩溃 / 关停保留）＝可能发出了未落盘的 tool-call（头注五）
    const row = { id, sessionId, api: rec.api ?? null, at: rec.at ?? null, pid: rec.pid ?? null, status: 'unrecoverable', reason: null, risk: RISK_TOOL_CALL_POSSIBLY_LOST, archivedAt: new Date().toISOString() };
    // 审查 A4（P2-1 SA-3）：多实例共用同一台账目录（同 DSH_HOME 起两份宿主）时，另一方在飞的残留 pid 仍存活——
    // 此前会被本实例 resolveAgent 撞 writer-held 后归档 unlink，对方重启时目录已空＝恢复机会被销毁。
    // pid 存活且 ≠ 当前 → 跳过（不恢复、不归档、原地保留），记 skipped。
    if (typeof rec.pid === 'number' && rec.pid !== pid && isProcessAlive(rec.pid)) {
      row.status = 'skipped';
      row.reason = `live-process:${rec.pid}`;
      result.skipped = result.skipped || [];
      result.skipped.push(row);
      seen.push(row);
      console.info(`[api-master] 活跃通信残留 ${id} 属于存活进程 ${rec.pid}（另一实例在飞）：跳过不归档`);
      continue;
    }
    // 审查 A5：上次已 followup 但归档失败（磁盘满等）的残留带 recoveredAt → 本次直接归档 recovered，不重复注入。
    if (typeof rec.recoveredAt === 'string' && rec.recoveredAt !== '') {
      row.status = 'recovered';
      row.reason = 'recovered-previous-run';
      row.via = typeof rec.recoveredVia === 'string' ? rec.recoveredVia : null;
      result.recovered.push(row);
      const archivedTo = archiveRecord(file, id, 'recovered', { reason: row.reason, via: row.via, risk: row.risk });
      if (archivedTo) row.archivedTo = archivedTo;
      seen.push(row);
      console.info(`[api-master] 活跃通信残留 ${id} 上次已恢复（${rec.recoveredAt}）但归档失败：本次补归档，不重复注入`);
      continue;
    }
    // 审查 SA-2（P1-2）：辅助请求（compaction / session-title 等 purpose 非空）的残留不是主对话中断——
    // 宿主在压缩/起标题途中重启是常态，向主会话注入「你上次的回复中途中断」是假陈述，且以 role=user 持久化。
    // 归档 status='auxiliary'，不 followup。辅助请求不产生 tool-call，risk 置 null。
    if (typeof rec.purpose === 'string' && rec.purpose !== '') {
      row.status = 'auxiliary';
      row.reason = `auxiliary:${rec.purpose}`;
      row.risk = null;
      const archivedTo = archiveRecord(file, id, 'auxiliary', { reason: row.reason });
      if (archivedTo) row.archivedTo = archivedTo;
      result.auxiliary = result.auxiliary || [];
      result.auxiliary.push(row);
      seen.push(row);
      console.info(`[api-master] 活跃通信残留 ${id} 是辅助请求（purpose=${rec.purpose}）：归档不恢复`);
      continue;
    }
    let archivedTo = '';
    // 审查 P1-3：同会话多条残留（单飞门等待期两 comm 同时活跃／主对话与 session-title 并发）→ 每条都 followup
    // 会向同一会话注入 N 条相同恢复文案、N 轮 LLM、N 个 turn/start。按 sessionId 去重：同 sid 只恢复第一条，
    // 其余归档 status='merged'（并入首条），不 followup。
    if (sessionId && recoveredSids.has(sessionId)) {
      row.status = 'merged';
      row.reason = `merged-into:${recoveredSids.get(sessionId)}`;
      const mergedTo = archiveRecord(file, id, 'merged', { reason: row.reason });
      if (mergedTo) row.archivedTo = mergedTo;
      result.merged = result.merged || [];
      result.merged.push(row);
      seen.push(row);
      console.info(`[api-master] 活跃通信残留 ${id} 与 ${recoveredSids.get(sessionId)} 同会话：并入，不重复恢复`);
      continue;
    }
    try {
      if (!sessionId) throw new Error('残留记录无 sessionId');
      // ═══ 子代理 checkpoint 分支（设计决定：不动宿主）═══
      // 实测：子代理 Agent 由宿主进程内 ctx.agents.create 建，重启后 sessionController.resolveAgent 返回空、
      // getService('agents').resume 返回空——子代理 Agent 进程不可重建。断点续传改为：followup 父会话 +
      // 附子代理最后 llm 记录 payload 的工具调用时序（已完成/进行中）作 checkpoint，父从中断点续跑不重头。
      // 有 parentSession 才走此分支（登记时 rt.parentOf 记下）；无则落回主流程（活子代理可被 resolveAgent 命中）。
      const parentSid = typeof rec.parentSession === 'string' && rec.parentSession !== '' ? rec.parentSession : null;
      if (parentSid) {
        const parentFound = await withTimeout(resolveAgent(parentSid), resolveTimeoutMs, 'resolve-timeout');
        const parent = (parentFound && typeof parentFound === 'object' && parentFound.agent && typeof parentFound.agent === 'object') ? parentFound.agent : parentFound;
        if (parent && typeof parent === 'object' && (typeof parent.followup === 'function' || typeof parent.steer === 'function')) {
          markRecovered(file, rec);
          const cpMsg = buildUserMessage(subagentCheckpointMessage(rec, file));
          const viaP = parent.status === 'running' ? 'steer' : 'followup';
          if (viaP === 'steer' && typeof parent.steer === 'function') parent.steer(cpMsg);
          else parent.followup(cpMsg);
          row.status = 'recovered';
          row.reason = null;
          row.via = viaP;
          row.isSubagent = true;
          row.recoveredViaParent = parentSid;
          result.recovered.push(row);
          if (recoveredSids.has(parentSid)) { /* 父已被恢复过：本条 checkpoint 已随本次注入 */ }
          await tryResumeGoal(parent, parentSid, row);
          console.info(`[api-master] 活跃通信残留 ${id} 是子代理（${sessionId}）：checkpoint 已注入父 ${parentSid}（via ${viaP}，已完成 ${checkpointSummary(rec).done.length} 步/进行中 ${checkpointSummary(rec).inflight.length} 步，源 ${file}）`);
          archivedTo = archiveRecord(file, id, 'recovered', { via: viaP, reason: null, risk: row.risk, isSubagent: true, parent: parentSid });
          if (archivedTo) row.archivedTo = archivedTo;
          seen.push(row);
          continue;
        }
        throw Object.assign(new Error(`子代理残留的父会话 ${parentSid} 不可达（resolveAgent 返回空）`), { transient: false });
      }
      // ═══ 主会话流程（原逻辑）═══
      if (!resolveAgent) throw new Error('sessionController 不可得');
      // 审查 A5（P2-2 SA-4）：归档失败 → 文件无「已恢复」标记 → 下次启动重复 followup。
      // 先写 recoveredAt（tmp+rename）再 followup；扫描时见 recoveredAt 直接归档 recovered（幂等，见上方 preRecovered 分支）。
      markRecovered(file, rec);
      // N7：单条 resolveAgent 超时——大日志会话 resume 不得阻塞后续条目；超时归 unrecoverable(reason=resolve-timeout)
      const found = await withTimeout(resolveAgent(sessionId), resolveTimeoutMs, 'resolve-timeout'); // 宿主：返回 Agent 或 { agent }（dsh-api-session-controller lib/index.js:175-211）
      if (found && typeof found === 'object' && found.error !== undefined && typeof found.followup !== 'function') {
        throw Object.assign(new Error(String(found.error?.message ?? found.error)), { transient: /writer-held|gateway\/internal|timeout/i.test(String(found.error?.code ?? found.error?.message ?? found.error)) });
      }
      // resolve 成功返回形态是 { agent }（dsh-api-session-controller resolve()：`liveAgent ?? { agent }`）——
      // 解包 .agent 才是真实 Agent；无 .agent 时用原对象（兼容某些实现直接返回 Agent）。
      const agent = (found && typeof found === 'object' && found.agent && typeof found.agent === 'object') ? found.agent : found;
      if (!agent || typeof agent !== 'object' || (typeof agent.followup !== 'function' && typeof agent.steer !== 'function')) throw new Error('resolveAgent 返回空');

      const userMessage = buildUserMessage(recoveryMessage(rec)); // P1-1：id/role/source 齐全
      const via = pickVia ? pickVia(rec, agent, userMessage.content[0].text) : (agent.status === 'running' ? 'steer' : 'followup');
      if (via === 'steer' && typeof agent.steer === 'function') agent.steer(userMessage);
      else if (typeof agent.followup === 'function') agent.followup(userMessage);
      else throw new Error('Agent 无 followup/steer 方法');
      row.status = 'recovered';
      row.reason = null;
      row.via = (via === 'steer' && typeof agent.steer === 'function') ? 'steer' : 'followup';
      result.recovered.push(row);
      if (sessionId) recoveredSids.set(sessionId, id); // 审查 P1-3：同会话后续残留并入此条
      await tryResumeGoal(agent, sessionId, row);
      // 审查 A6（P2-3 恢复风暴）：followup 一调即起 driver，N 条残留 → N 个 turn 同时打 API。
      // 串行循环里每条恢复后铺开 RECOVER_GAP_MS，把并发压成间隔（简单可靠，不依赖 turn/end 钩子）。
      if (recoveredSids.size > 0 && names.length > 1) await sleep(RECOVER_GAP_MS);
    } catch (err) {
      const msg = String(err?.message ?? err);
      const transient = err?.transient === true || /resolve-timeout/.test(msg);
      const retryCount = (typeof rec.retryCount === 'number' ? rec.retryCount : 0) + 1;
      // 审查 A9（P2-6）：瞬时错误（resolve 超时／writer-held／gateway/internal）此前永久归档＝恢复机会丢失。
      // 归 status='retry'：写回 retryCount，文件原地保留（不归档），下次启动再试；超 RETRY_MAX 次终态 unrecoverable。
      if (transient && retryCount <= RETRY_MAX) {
        row.status = 'retry';
        row.reason = `${msg}（第 ${retryCount} 次，下次启动再试）`;
        row.retryCount = retryCount;
        writeRetryCount(file, rec, retryCount);
        result.retry = result.retry || [];
        result.retry.push(row);
        seen.push(row);
        console.warn(`[api-master] 活跃通信残留 ${id}（${sessionId ?? '无会话'}）瞬时失败，保留待下次：${row.reason}`);
        continue;
      }
      row.status = 'unrecoverable';
      row.reason = retryCount > RETRY_MAX ? `${msg}（重试 ${RETRY_MAX} 次仍失败）` : msg;
      result.unrecoverable.push(row);
      console.warn(`[api-master] 活跃通信残留 ${id}（${sessionId ?? '无会话'}）无法恢复：${row.reason}`);
    }
    archivedTo = archiveRecord(file, id, row.status, { via: row.via ?? null, reason: row.reason, risk: row.risk });
    if (archivedTo) row.archivedTo = archivedTo;
    seen.push(row);
  }
  lastInterrupted = seen;
  // 处置日志落盘（2026-12-07 生产盲区修复）：每次扫描追加一行到 <activeLedger>/../recover-log.jsonl，含每条残留的
  // status/reason/via/goalResume——此前 lastInterrupted 只留最后一次且 console.info 不一定落档，生产恢复失败无法归因。
  try {
    const dir = activeDir();
    if (dir !== '' && seen.length > 0) {
      const parent = dirname(dir);
      try { mkdirSync(parent, { recursive: true }); } catch { /* 已存在 */ }
      appendFileSync(join(parent, 'recover-log.jsonl'), JSON.stringify({ at: new Date().toISOString(), pid: process.pid, scanned: names.length, recovered: result.recovered.length, unrecoverable: result.unrecoverable.length, stale: result.stale.length, merged: (result.merged || []).length, retry: (result.retry || []).length, skipped: result.skipped?.length ?? 0, auxiliary: (result.auxiliary || []).length, rows: seen.map((r) => ({ id: r.id, sessionId: r.sessionId, status: r.status, reason: r.reason ?? null, via: r.via ?? null, isSubagent: r.isSubagent ?? false, goalResume: r.goalResume ?? null })) }) + '\n');
    }
  } catch { /* 日志落盘失败不影响恢复 */ }
  console.info(`[api-master] 重启恢复扫描：残留 ${names.length} → recovered ${result.recovered.length} / unrecoverable ${result.unrecoverable.length} / stale ${result.stale.length} / merged ${(result.merged || []).length} / retry ${(result.retry || []).length} / skipped ${result.skipped?.length ?? 0} / auxiliary ${(result.auxiliary || []).length}`);
  if (result.recovered.length > 0) {
    console.info(`[api-master] 重启恢复：${result.recovered.length} 条中断通信已让会话继续（followup/steer）`);
  }
  return result;
}

/**
 * 启动恢复调度：延迟 RECOVER_DELAY_MS（等宿主 sessionController 就绪）后扫目录恢复。返回取消函数。
 * 只挂一次 exit 钩子；恢复完成后有 recovered 即 bumpConfig('comm-recovered')。
 */
export function scheduleRecovery({ resolveAgent, resumeGoal, delayMs = RECOVER_DELAY_MS, onDone = null } = {}) {
  const timer = setTimeout(async () => {
    let r;
    try {
      r = await recoverInterruptedComms({ resolveAgent, resumeGoal });
    } catch (err) {
      warn(`重启恢复异常（已吞）：${String(err?.message ?? err)}`);
      return;
  }
    if (onDone) { try { onDone(r); } catch { /* 回调异常不影响 */ } }
  }, delayMs);
  timer.unref?.();
  return () => clearTimeout(timer);
}

/** 启动点火（无限续航底线，设计决定 2026-12-08：重启后无外部触发必须自动续跑）：
 *  重启后延迟延迟扫 active-llm/ 残留，按残留类型恢复（2026-12-08 事故修复：两类残留恢复条件不同）：
 *  - 子代理残留（parentSession 在案）：宿主 subagents.prompt(childSessionId) 按 id 原样重建（同 id 同历史），
 *    只需子代理自身 sid，**不依赖父活**——直接尝试冷恢复，不查根父链（宿主恢复不了会自己抛错 → unresolved）；
 *    promptSubagent 未注入的旧调用方才回退「沿父链找活根父点火父」。
 *  - 主会话残留：sessionController.resolveAgent(sid) 本身就是宿主「按 id 冷恢复」通道（dsh-api-session-controller
 *    resolveAgent → observeSession → ctx.agents.resume，冷会话装配成活 Agent）。解析返回 {error}/null（writer 被持、
 *    服务未就绪、resume 暂败）**不等于放弃**：判 unresolved 保留残留并记入重试台账（unresolvedResiduals，带计数），
 *    由调用方 500ms 短重试链 + 30s 巡检持续重试，直到活 Agent 点火成功或残留超 24h 清扫（2026-12-08 无人类介入
 *    恢复标准：不得等用户打开会话）。等价投递通道（subagents.prompt 直投主会话）经宿主源码核不可行：
 *    deliverToMember 对「非 root 且非驻留成员」的 target 走 restoreTarget，主会话无子代理描述符 → NOT_RESUMABLE。
 *  恢复详情**不在此消息**（由钩子层注入 system 补，见 hook-core takeResidualsFor）——消息只为「起跑」。
 *  不动宿主、不动持久化日志。对 resolver：resolveAgent(anySid) 即会话就绪信号（服务在就抛；未就说）。
 *  返回 Promise<{kicked: Array<{sessionId, isSubagent}>}>。永不抛。 */
export const KICK_MESSAGE = '[api-master] 继续'; // 点火消息（极短；恢复详情由钩子注入 system 补全）
/** 启动点火幂等：本轮已 followup 过的 sessionId（防止轮询风暴重复点火）。随残留取走仍会重扫，但已点的不再 followup。 */
const kickedSids = new Set();
/** 清幂等表（测试用）：宿主重启或配置变更后允许重新点火。 */
export function resetKicked() { kickedSids.clear(); }
/** 启动点火重试台账（2026-12-08 无人类介入恢复标准）：unresolved 不是终点——残留保留并在此记账（带计数），
 *  由调用方 500ms 短重试链 + 30s 巡检持续重试；activeComms.interrupted 端点透出。
 *  sid → { sessionId, isSubagent, reason, attempts, lastAt }。恢复成功（点火/冷恢复）即出清。 */
const unresolvedResidualMap = new Map();
/** 重试台账只读清单（端点与排障用）。 */
export function unresolvedResiduals() { return [...unresolvedResidualMap.values()].map((r) => ({ ...r })); }
/** 清重试台账（测试用）。 */
export function resetUnresolvedResiduals() { unresolvedResidualMap.clear(); }
export async function kickRecoveredSessions({ resolveAgent, promptSubagent, resolveTimeoutMs = RESOLVE_TIMEOUT_MS } = {}) {
  const out = { kicked: [], unresolved: [], resumed: [] }; // resumed＝子代理经宿主 subagents.prompt 冷恢复（原上下文重建）
  const dir = activeDir();
  if (dir === '') { console.info('[api-master] 启动点火：台账未配置，跳过'); return out; }
  if (typeof resolveAgent !== 'function') { console.warn('[api-master] 启动点火：resolveAgent 未注入，跳过'); return out; }
  let names;
  try { names = readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return out; }
  console.info(`[api-master] 启动点火：扫描到 ${names.length} 条残留（dir=${dir}）`);
  const toKick = new Map(); // sessionId -> { isSubagent }
  const sidToParent = new Map(); // 残留记录中 sessionId→parentSession（嵌套链上溯用，2026-12-08）
  const seenSids = new Set(); // 本轮残留覆盖的 sid（用于幂等表出清，审计 C4 2026-12-08）
  for (const name of names) {
    let rec;
    try { rec = readRecord(join(dir, name)); } catch { continue; }
    if (!rec || rec.purpose) continue;
    if (typeof rec.pid === 'number' && isProcessAlive(rec.pid)) continue; // 另一实例在飞
    const sid = typeof rec.sessionId === 'string' && rec.sessionId ? rec.sessionId : null;
    if (!sid) continue;
    // stale 清扫（审计 C2/C3 2026-12-08）：旧 recoverInterruptedComms 死链独家承载 24h 归档，现役链无等价物 →
    // 长跑宿主残留永不清扫。这里对超 24h 且 pid 已死的残留直接删（与 takeResidualsFor 的「超 24h 不注入」配套）。
    const mt = statMtimeMs(join(dir, name));
    if (mt !== null && Date.now() - mt > STALE_MS) {
      try { unlinkSync(join(dir, name)); console.info(`[api-master] 启动点火：清扫超 24h 陈旧残留 ${name}`); } catch { /* 删失败不阻塞 */ }
      continue;
    }
    seenSids.add(sid);
    if (typeof rec.parentSession === 'string' && rec.parentSession && rec.parentSession !== sid) {
      toKick.set(sid, { isSubagent: true, parent: rec.parentSession }); // 记录此子代理（含其自身 sid 作为待解析对象）
      sidToParent.set(sid, rec.parentSession);
    } else if (!toKick.has(sid)) {
      toKick.set(sid, { isSubagent: false });
    }
  }
  // 幂等表出清（审计 C4）：残留已被钩子取走（文件不存在）的 sid 从 kickedSids 移除——同会话再次中断产生新残留时可再点火。
  for (const s of [...kickedSids]) if (!seenSids.has(s)) kickedSids.delete(s);
  // 重试台账出清：残留已消失（恢复链路完成：钩子取走/24h 清扫）的 sid 不再挂账。
  for (const s of [...unresolvedResidualMap.keys()]) if (!seenSids.has(s)) unresolvedResidualMap.delete(s);
  // unresolved 统一记账（2026-12-08 无人类介入恢复标准）：失败进重试集带计数，交回调用方持续重试，不静默放弃。
  const markUnresolved = (sessionId, isSubagent, reason) => {
    const prev = unresolvedResidualMap.get(sessionId);
    const row = {
      sessionId,
      isSubagent,
      reason: String(reason).slice(0, 100),
      attempts: (prev?.attempts ?? 0) + 1,
      lastAt: new Date().toISOString(),
    };
    unresolvedResidualMap.set(sessionId, row);
    out.unresolved.push(row);
  };
  // 并发点火全部残留会话（不串行——业务多时逐条等待不可接受，设计决定 2026-12-08）
  // 沿 parent 链找到活根父（嵌套链：子代理的父也可能是已死子代理，须上溯到活顶层）。
  // 只服务主会话残留与「promptSubagent 未注入」的回退分支；子代理冷恢复不走这里（不依赖根父活，2026-12-08 事故修复）。
  async function rootLiveAgent(sid) {
    let cur = sid;
    const seen = new Set();
    for (let d = 0; d < 12 && cur && !seen.has(cur); d++) { // 深度上限防环
      seen.add(cur);
      let found;
      try { found = await withTimeout(resolveAgent(cur), resolveTimeoutMs, 'resolve-timeout'); }
      catch { return { live: null, seed: cur }; } // 服务未就绪：停止（交回调用方重试）
      const a = (found && typeof found === 'object' && found.agent && typeof found.agent === 'object') ? found.agent : found;
      if (a && typeof a.followup === 'function') return { live: a, seed: cur }; // 找到了活 Agent（顶层根父）
      // 未命中（子代理 sid / 查无）→ 沿链再上层
      const parent = sidToParent.get(cur);
      if (!parent || parent === cur) return { live: null, seed: cur }; // 链尽
      cur = parent;
    }
    return { live: null, seed: cur };
  }
  await Promise.all([...toKick.entries()].map(async ([sessionId, meta]) => {
    if (kickedSids.has(sessionId)) return; // 幂等：已点过不再重复（防重试风暴）
    if (meta.isSubagent && typeof promptSubagent === 'function') {
      // 子代理冷恢复（硬指标 2026-12-08「那个子代理从断的地方接上，不重派」）：宿主原生 subagents.prompt
      // → deliverToMember→restoreTarget 原样重建同 id 同历史（实测：死子代理事件流 101542→130700 续写）。
      // 事故修复 2026-12-08：不依赖根父活——prompt 只需子代理自身 sid，父活不活无所谓，不再调 rootLiveAgent
      // （省一次 resolve 超时等待）；宿主恢复不了会自己抛错 → 下方 catch → unresolved（保留现有失败处理）。
      // 不用根父 followup，不是重派。
      try {
        const r = await promptSubagent(sessionId, buildUserMessage(SUBAGENT_RESUME_MESSAGE));
        kickedSids.add(sessionId);
        unresolvedResidualMap.delete(sessionId); // 恢复成功：出重试台账
        out.resumed.push({ childId: sessionId, rootSid: meta.parent ?? null, messageId: r?.messageId ?? null });
        console.info(`[api-master] 重启延续：子代理 ${sessionId} 冷恢复（父 ${meta.parent ?? '无'}），原上下文从断点续跑`);
      } catch (err) {
        markUnresolved(sessionId, meta.isSubagent, err?.message ?? err);
      }
      return;
    }
    // 主会话残留（或子代理但 promptSubagent 未注入的旧调用方回退）：需活 Agent 才能 followup/steer；
    // 沿父链找活根父（嵌套链：子代理的父也可能是已死子代理，须上溯到活顶层）。
    // resolveAgent 失败不是终点：宿主 resolveAgent 即冷恢复通道，暂败（writer 被持/服务未就绪）→ 记账由重试链续攻。
    const { live, seed } = await rootLiveAgent(sessionId);
    if (!live) { markUnresolved(sessionId, meta.isSubagent, 'no-live-root-after-chain'); return; } // 残留保留待重试
    try {
      const userMessage = buildUserMessage(KICK_MESSAGE);
      if (live.status === 'running' && typeof live.steer === 'function') live.steer(userMessage);
      else live.followup(userMessage);
      kickedSids.add(seed);
      unresolvedResidualMap.delete(seed); // 恢复成功：出重试台账
      out.kicked.push({ sessionId: seed, isSubagent: false });
      console.info(`[api-master] 重启延续：会话 ${seed} 已点火续跑`);
    } catch (err) {
      markUnresolved(sessionId, meta.isSubagent, err?.message ?? err);
    }
  }));
  return out;
}
/** 子代理冷恢复时投递的恢复提示（宿主 restoreTarget 原样重建后，子代理读到此消息从断点续跑）。 */
export const SUBAGENT_RESUME_MESSAGE = '[api-master 恢复] 宿主在上次响应中途中断，你之前最后一步的工具调用结果未知，请先核实该步是否已完成，然后从被打断的那一步继续，不要重做已完成的步骤。';

/** 进程退出钩子：把活跃表全部标 interrupted-by-shutdown 并**保留文件**（设计决定 2026-12-04：重启中断的钩子在重启后
 *  应恢复」——正常关停也是重启，在飞通信同样要恢复；删文件会让重启后检测不到）。模块只挂一次。 */
export function installExitHooks(ledgerFile = null) {
  if (exitHooksInstalled) return () => {};
  exitHooksInstalled = true;
  /** 退出标记：同步遍历活跃表，逐条 endComm（keepFile，outcome=interrupted-by-shutdown；endComm 内部自吞异常）。
   *  导出供单测直调（不必真的让进程退出）。 */
  const mark = (why) => {
    for (const comm of [...activeComms.values()]) {
      if (comm.ended) continue;
      comm.outcome = 'interrupted-by-shutdown';
      endComm(comm, { ledgerFile, extra: { by: why }, keepFile: true });
    }
  };
  markShutdown = mark;
  const onExit = () => mark('exit');
  // 审查 SA-1（P1-1）：处理器只 mark，**绝不 process.exit**。宿主的 SIGINT/SIGTERM 处理器（profile-boot :291-296）
  // 把 dispose 排进微任务后同步返回；EventEmitter 按注册顺序调用，本插件监听器后跑——若在此同步 process.exit(0)，
  // 宿主 dispose 微任务永不执行：会话尾部事件（assistant/tool-call/tool/result）丢失、全部插件 ctx.effect 清理被跳过、
  // 退出码 130 被改成 0。Ctrl+C 等优雅关停退化为硬杀。宿主自己负责退出；本插件只在 exit 事件兜底 mark。
  const onSignal = (sig) => { mark(sig); };
  try {
    process.on('exit', onExit);
    for (const sig of ['SIGINT', 'SIGTERM']) {
      try { process.once(sig, () => onSignal(sig)); } catch { /* 平台不支持 */ }
    }
  } catch (err) {
    warn(`进程退出钩子挂载失败：${String(err?.message ?? err)}`);
  }
  return () => {
    try { process.removeListener('exit', onExit); } catch { /* 无 */ }
  };
}
let markShutdown = null;
/** 单测通道：执行一次「正常关停标记」。未挂退出钩子时无操作。 */
export function markShutdownForTest(why = 'test') { if (typeof markShutdown === 'function') markShutdown(why); }
