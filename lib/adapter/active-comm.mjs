/**
 * dsh-api-master — DSH 宿主插件：全局模型池 + 每对话 API 权限池 + LLM 请求前置钩子
 *
 * Copyright (c) 2026 hrsong
 * SPDX-License-Identifier: MIT
 * License text: see LICENSE in the package root.
 */
/**
 * lib/adapter/active-comm.mjs — LLM 活跃通信台账＋重启后恢复。
 * 进入钩子时登记，合法离开钩子则注销；用于检测因意外强行中断的 LLM 通信（如宿主重启），
 * 保存完整的通信信息，并在重启后恢复被中断的钩子。
 *
 * 一、台账形态（目录＋每通信一个文件，而非 jsonl 追加）：
 * 目录 `<activeLedgerPath>/active-llm/`，每条活跃通信一个文件 `<id>.json`，内容＝完整 payload
 * ＋索引字段。进入钩子 → 写文件（tmp＋rename 原子落盘）；合法退出 → unlink。崩溃／kill -9 时文件自然残留，
 * 这正是要检测的对象；正常退出不留任何行。jsonl 追加形态要靠重写删行，崩溃时半行、重写时
 * 丢行都可能发生，目录形态没有这两个问题。
 * **不归档**：残留处理完（恢复／合并／辅助／过期／终态失败）即
 * unlink，磁盘上不留任何对话副本；处理结果只记入内存 lastInterrupted（端点 activeComms.interrupted 读，进程重启即丢）。
 *
 * 二、内存表 `activeComms`：Map<id, {at, sessionId, ...索引}>，**不存 payload**；上限 ACTIVE_COMMS_MAX（200）：
 * 超限打 WARN 并拒登记（防泄露：payload 只在磁盘文件里，内存表只存索引，退出必删）。
 *
 * 三、恢复语义（应重发请求，但必须避免工具重复执行；宿主不会主动重发，需要自行掌控恢复）：
 * **不重放 payload 到 llm.stream**——原调用栈已死、接收方不存在、且绕过宿主 ToolCallRecovery。恢复动作＝
 * 让会话自己继续：sessionController.resolveAgent(sessionId) 取到活 Agent；空闲 → agent.followup(恢复消息)；
 * 在跑 → agent.steer(恢复消息)。恢复消息明示：已发出的工具调用若结果丢失会以错误形式回填，请勿重复执行已完成的
 * 操作。工具重复执行的真正防线是宿主 ToolCallRecovery（会话重开时把有 tool-call 无 tool/result 的调用合成
 * error result 回填、不重执行），followup/steer 走 agent-loop 正规路径自动受它保护。
 *
 * 四、宿主签名与形态：
 * · resolveAgent：sessionController.resolveAgent(sessionId) → agents.resolveAgent(sessionId)，
 * 返回 Agent 或 { error }（session/not-found、session/writer-held、session/subagent-ownership、
 * gateway/internal）；本模块两种形态都处理（不抛）。
 * · followup / steer：followup(message: UserMessage): void、steer(message: UserMessage): void；
 * status: 'idle' | 'running'。
 * · UserMessage 形态：MessageBase 要求 `id: MessageId`
 * （非空字符串，assertMessageEventShape 会拒绝无 id 的消息）、`role:'user'`、`source`
 * （agent-loop 无条件解引用 message.source.kind——缺 source 即 TypeError、turn 崩溃）。
 * 宿主自造消息走 createUserMessage＝`{...input, role:'user', id: randomUUID()}` 深冻结；brandString 运行时恒等。
 * 本插件零静态宿主依赖（package.json 无 dependencies），且 LlmService 服务面不暴露 createUserMessage，
 * 故 `buildUserMessage` 按宿主同一形态自造：`{id: randomUUID(), role:'user', source:{kind:'user'}, content}`。
 *
 * 五、工具重复执行的边界：
 * 宿主 ToolCallRecovery 只对**已持久化** assistant/message 里的 tool-call 块登记 pending；kill 发生在流式
 * tool-call 中途（assistant/message 尚未 settle 落盘）时日志里没有 tool-call，
 * 合成 0 条 error result——LLM 不知道自己发过工具，会按原指令重发。**该窗口无机制保证**，本模块的程序性
 * 防线是：残留记录存在＝enter 后无 exit＝一律视为可能发出了未落盘的 tool-call（risk:'tool-call-possibly-lost'），
 * 恢复文案要求 LLM 在执行任何工具前先向用户文字汇报并等待确认。这是强提示＋用户确认，
 * 不是机制保证；行为级验证须在隔离环境以 kill -9 + 幂等标记文件实测。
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
/** 孤儿 .tmp 清扫阈值：mtime 超过此时长的 .tmp 视为崩溃残留，恢复扫描时清掉。 */
export const ORPHAN_TMP_MS = 60_000;
/** 恢复原铺开间隔（恢复风暴）：多条残留时每条恢复之间隔此时长，把并发 followup 压成串行。 */
export const RECOVER_GAP_MS = 2_000;
/** 瞬时错误重试上限：resolve-timeout／writer-held／gateway/internal 保留重试，超此次数终态。 */
export const RETRY_MAX = 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** 进程存活探测：signal 0 不发信号只探活；EPERM＝存在但无权限，也算存活。 */
export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err?.code === 'EPERM'; }
}
/** 写回 recoveredAt/recoveredVia（tmp+rename）。失败只 WARN（不阻塞恢复，但会失去幂等保护）。 */
function markRecovered(file, rec) {
  try {
    if (!file || !rec) return;
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, safeStringify({ ...rec, recoveredAt: new Date().toISOString() }), 'utf8');
    renameSync(tmp, file);
  } catch (err) { warn(`recoveredAt 写回失败（归档失败时可能重复恢复）：${String(err?.message ?? err)}`); }
}
/** 写回 retryCount（tmp+rename）。 */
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

// —— 父链解析（解决子代理残留 parentSession 为空时无法恢复）——
// 若登记时查不到父链，残留 parentSession 落空，恢复端会把它当主会话走 rootLiveAgent，
// 最终 no-live-root-after-chain，只能在 24h 后清扫而不可恢复。
// 只查活表的兜底链都是活表，进程重启即空，对冷会话必然查不到：
// · agents 注册表查的是 live agent；
// · sessions 会话表查的是 live session；
// · agentTeams 成员关系建在活 Agent 之上。
// 另：cordis 4.1.0 的 ctx.get(name) 从不抛 without inject——取不到只返回 undefined；
// cannot get property … without inject 出自代理的属性访问陷阱（即 ctx.agents 这种写法），与 get 无关。
// 故父链解析分两层：
// 【活表层·同步】parentSessionViaFallback：查上述活表。解析器每次被调时才现取服务（不在 attach 期快照——
// attach 之后才就绪的服务同样可见）。服务于登记热路径（发请求的子代理此刻必然是活的，活表必有它）＋
// 恢复端对本进程活子代理的自愈。
// 【持久层·异步】resolveParentChain：活表层查不到时，经宿主 sessionQuery 读会话头（冷会话也可读，
// 且不附着、不恢复该会话），沿 parentSession 上溯到树根。只在恢复端（kickRecoveredSessions，async）使用。
// 注入时机：plugin-shell attach(ctx) 注入活表层解析器（模块级，与 setPoolReader 同模式）；dispose 出清。
// fn(sid) 必须自身全 try/catch 永不抛——这里再包一层兜错（注册/恢复主路径不受影响）。
let parentChainResolver = null;
/** 注入/清除兜底解析器（attach 注入、dispose 出清；测试可直接注入桩）。传非函数＝清除。 */
export function setParentChainResolver(fn) {
  parentChainResolver = typeof fn === 'function' ? fn : null;
}
/** 只读当前解析器（测试与诊断用）。 */
export function getParentChainResolver() { return parentChainResolver; }
/** 正结果缓存：sessionId → parentSession（父链随会话一生不变，可缓存；键含 sessionId）。
 * 负结果一律不缓存——恢复端 500ms 短重试链/30s 巡检每轮重查，宿主服务稍后就绪时能翻盘。 */
const parentChainCache = new Map();
const PARENT_CHAIN_CACHE_MAX = 500; // 上限防无界增长（超出整表清空，父链查询是内存查表重查成本可忽略）
/** 清缓存（测试用；宿主重启/配置变更后无需缓存一致性——正结果本身不可变）。 */
export function resetParentChainCache() { parentChainCache.clear(); }
/** 父链活表层查询：解析器缺席/抛错/返回空/返回自身 sid → null；正结果进会话级缓存。永不抛。
 * 只查内存活表（sessions/agents/agentTeams），无 IO 无 await，不拖慢登记；恢复端每轮重试对负结果重新查询（见上）。
 * 冷会话（重启前的旧子代理）在这里必然查不到——那是持久层 resolveParentChain 的活。 */
export function parentSessionViaFallback(sid) {
  if (typeof sid !== 'string' || sid === '') return null;
  if (parentChainCache.has(sid)) return parentChainCache.get(sid);
  let p = null;
  try { p = parentChainResolver ? parentChainResolver(sid) : null; } catch { p = null; } // 解析器抛错回落 null
  if (typeof p !== 'string' || p === '' || p === sid) return null; // 空/自引用拒收（防自环），且不缓存负结果
  if (parentChainCache.size >= PARENT_CHAIN_CACHE_MAX) parentChainCache.clear();
  parentChainCache.set(sid, p);
  return p;
}
/** 持久层查得的父回填活表层缓存（之后同步查询与登记端直接命中）。只收合法父；永不抛。 */
export function rememberParentSession(sid, parent) {
  try {
    if (!validParent(parent, sid)) return;
    if (parentChainCache.size >= PARENT_CHAIN_CACHE_MAX) parentChainCache.clear();
    parentChainCache.set(sid, parent);
  } catch { /* 缓存失败不影响返回值 */ }
}
/** 合法父会话 id：非空字符串且不等于子自身（防自环）；否则 null。 */
function validParent(p, sid) { return typeof p === 'string' && p !== '' && p !== sid ? p : null; }
const safeCall = (fn) => { try { return fn(); } catch { return null; } };

/** 错误因果链描述（排障用）：外层 message ← cause（带 code 则冠以 [code]）…最多 5 层。永不抛。
 * 宿主把真因放在 cause 里——subagents.prompt 被拒时外层只说
 * subagent follow-up is temporarily unavailable，真因是 cause 的错误码
 * （如 CONTINUATION_UNAVAILABLE＝subagent tree root is not live）。只记外层会丢失根因。 */
export function describeError(err, maxLen = 240) {
  const parts = [];
  let cur = err;
  for (let i = 0; i < 5 && cur != null; i++) {
    let text;
    try {
      if (typeof cur === 'string') text = cur;
      else {
        const code = typeof cur.code === 'string' && cur.code !== '' ? cur.code : '';
        const name = typeof cur.name === 'string' && cur.name !== '' && cur.name !== 'Error' && !(cur instanceof Error) ? `${cur.name}: ` : '';
        const msg = typeof cur.message === 'string' && cur.message !== ''
          ? cur.message
          : (cur !== null && typeof cur === 'object' ? `{${Object.keys(cur).slice(0, 6).join(',')}}` : String(cur));
        text = `${name}${code ? `[${code}] ` : ''}${msg}`;
      }
    } catch { text = '<unprintable>'; }
    parts.push(text);
    cur = safeCall(() => cur?.cause);
  }
  return parts.join(' ← ').slice(0, maxLen);
}
/** 父链上溯深度上限（防环防失控；宿主 subagent maxDepth 缺省 3，12 远超实际嵌套）。 */
export const PARENT_CHAIN_MAX_DEPTH = 12;
/** 恢复端每跳读会话头的超时：持久化后端卡住不得拖死整批点火。 */
export const PARENT_CHAIN_HEADER_TIMEOUT_MS = 10_000;
/** 持久层父链解析（恢复态，async）：从 sid 出发沿 parentSession 上溯到树根。永不抛。返回
 * { parent, root, rootIsSubagent, chain:[{id, parentSession, origin}], source }。
 * 第一跳（sid 自己的父）优先级：①活表层（liveParentOf，登记端同款）→②调用方给的在案父 parentHint（残留记录里
 * 登记时落盘的）→③持久化会话头→④本轮其它残留记录里在案的父（knownParents，嵌套链：子的父自己也有残留时，
 * 它的父记在它自己的记录里）。此后每一跳取该会话的父：持久化会话头（readSessionHeader＝宿主 sessionQuery，
 * 活会话优先）→ knownParents → 活表层。
 * source＝第一跳父的来源：'live' / 'record' / 'persisted' / 'residual'；都查不到 → parent=null、source=null（不猜）。
 * rootIsSubagent＝树根会话头 origin 是否 'subagent'（三态：头读不到为 null＝未知）。
 * 查到的父回填活表层缓存（父链随会话一生不变）。 */
export async function resolveParentChain(sid, { parentHint = null, knownParents = null, liveParentOf = parentSessionViaFallback, readSessionHeader = null, headerTimeoutMs = PARENT_CHAIN_HEADER_TIMEOUT_MS } = {}) {
  const out = { parent: null, root: null, rootIsSubagent: null, chain: [], source: null };
  if (typeof sid !== 'string' || sid === '') return out;
  const liveOf = (id) => validParent(safeCall(() => (typeof liveParentOf === 'function' ? liveParentOf(id) : null)), id);
  const knownOf = (id) => validParent(safeCall(() => (knownParents && typeof knownParents.get === 'function' ? knownParents.get(id) : null)), id);
  const readHeader = async (id) => {
    if (typeof readSessionHeader !== 'function') return null;
    try { return await withTimeout(Promise.resolve(readSessionHeader(id)), headerTimeoutMs, 'header-read-timeout'); }
    catch { return null; } // 查不到/超时/后端异常：按「读不到」处理，退其它来源
  };
  const live = liveOf(sid);
  if (live) { out.parent = live; out.source = 'live'; }
  else if (validParent(parentHint, sid)) { out.parent = parentHint; out.source = 'record'; }
  else {
    const persisted = validParent((await readHeader(sid))?.parentSession, sid);
    if (persisted) { out.parent = persisted; out.source = 'persisted'; rememberParentSession(sid, persisted); }
    else if (knownOf(sid)) { out.parent = knownOf(sid); out.source = 'residual'; }
  }
  if (!out.parent) return out;
  const seen = new Set([sid]);
  let cur = out.parent;
  for (let d = 0; d < PARENT_CHAIN_MAX_DEPTH && cur && !seen.has(cur); d++) {
    seen.add(cur);
    const h = await readHeader(cur);
    const parent = validParent(h?.parentSession, cur) ?? knownOf(cur) ?? liveOf(cur);
    // origin 三态：头读不到（h==null）＝未知 → null；头读到了且没有 origin 字段＝已知非子代理 → false；
    // origin==='subagent' → true。（宿主 SessionHeader：origin 缺席即普通会话，dsh-session lib/index.js:2449。）
    out.chain.push({ id: cur, parentSession: parent, origin: h === null ? null : (h?.origin ?? false) });
    if (!parent) break;
    cur = parent;
  }
  const top = out.chain.at(-1);
  out.root = top?.id ?? null;
  out.rootIsSubagent = !top || top.origin == null ? null : top.origin === 'subagent';
  return out;
}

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
  * payload 序列化（循环引用／BigInt 会使 JSON.stringify 抛错，函数字段会静默丢失）。
 * 原则：**任何情况都落盘**，不可序列化的值用占位字符串标明，不丢记录、
 * 不丢字段。占位约定：
 * `"<bigint:N>"` BigInt；`"<fn>"` 函数；`"<circular>"` 循环引用（WeakSet 检测）；`"<host-object:Type>"` 宿主对象
 * （AbortSignal／ReadableStream 等——判定：对象自身属性为零的可序列化字段，即 JSON.stringify 会得到 `{}` 或抛的
 * 宿主内置类）；`"<symbol>"`／`"<undefined>"` 顶层显式字段（JSON 默认会丢 undefined 字段与 symbol 值，此处保留键）。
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
/** 带超时的 promise 等待：超时 reject Error(timeoutLabel)；原 promise 的后续 settle 被吞（不产生未处理拒绝）。 */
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
 * purpose?:string|null, payload:unknown}} info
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
      // 子代理 checkpoint：父会话 id——子代理中断后 followup 父、
      // 附本记录 payload 作 checkpoint 让父从中断点续跑。主会话＝null。
      parentSession: typeof info.parentSession === 'string' && info.parentSession !== '' ? info.parentSession : null,
      identity: { kind: info.identity?.kind ?? null, name: info.identity?.name ?? null },
      api: { provider: info.api?.provider ?? null, model: info.api?.model ?? null },
      purpose: typeof info.purpose === 'string' && info.purpose !== '' ? info.purpose : null,
      // 工具执行恢复：kind='tool' 记录工具执行阶段
      // （tool/call → tool/result 之间），被 kill 时残留让恢复把会话跑起来；宿主 ToolCallRecovery 会给
      // 该 callId 合成 TOOL_OUTCOME_UNKNOWN，LLM 自行决定是否重试——本模块不重放工具。
      kind: info.kind === 'tool' ? 'tool' : 'llm',
      tool: info.kind === 'tool' ? { callId: String(info.tool?.callId ?? ''), name: String(info.tool?.name ?? '') } : null,
      payload: info.payload ?? null, // 保存完整 payload（llm＝请求体；tool＝arguments）
    };
    mkdirSync(dir, { recursive: true });
    // 原子落盘：先写 tmp 再 rename（崩溃时最多残留一个 .tmp，扫描只认 .json）。safeStringify 保证循环引用／
    // BigInt／函数／宿主对象都落盘（记录永不丢）。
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
      // 关停中断（重启中断的钩子在重启后应恢复）：文件保留并把关停标记写进去，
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

/** 会话 id 归一化匹配：容忍一个带 session- 前缀、一个裸 UUID
 * （宿主顶层会话带 session- 前缀、嵌套子代理 payload.sessionId/parentSession 是裸 UUID，
 * 严格等值匹配会漏恢复嵌套残留）。
 * 剥掉前缀后比较；空/非法均 false。 */
function sidMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const norm = (s) => (s.startsWith('session-') ? s.slice('session-'.length) : s);
  return norm(a) === norm(b);
}
/** 沿 parentSession 链上溯到根父（嵌套子代理恢复，必须确保接续）。
 * 深层子代理的 parent 是另一个已死子代理（裸 UUID）——恢复不能挂死在死链上，必须交回**活的顶层根父**。
 * 纯字符串链式上溯（不调宿主）；深度上限防环。param: rec 残留记录；serializeIds 收集整条链（去前缀）。 */
function rootParentIdOf(rec, maxDepth = 10) {
  let cur = typeof rec?.parentSession === 'string' && rec.parentSession ? rec.parentSession : null;
  let depth = 0;
  let root = cur; // 最终：链上最顶层的一个 parentSession（若 prop 始终有 parent，取最深；否则取第一个无 parent 的）
  const seen = new Set();
  // 无法在字符串上判断是否已是根（无宿主查询），返回链最深层的 parentSession——调用方（kick）用它 resolveAgent，
  // 宿主 resolveAgent 对顶层会话 id 认；对子代理 sid 返回空 → unresolved 保留。故这里返回链第一个「非子代理形」＝无法判断，
  // 退化为返回 parentSession 链里最顶一个：即不断取 parent 直到 parent 不存在或环。
  return { chainDepth: 0, raw: cur };
}

/** 钩子层注入（不依赖手动发消息的队列优先级，替代 followup/steer）：
 * 请求进 intercept 时按会话取走属于它的残留：①sessionId===本会话（主对话 LLM 流/工具中断）②parentSession===本会话
 * （子代理中断，checkpoint 注入给父）。取走即删文件（恢复完即删）。排除：本进程 pid 的在飞（不是残留）、
 * purpose 非空的辅助请求（不注入）、其他进程仍存活的（另一实例在飞，跳过）。
 * @returns {Array<{rec: object, kind: 'self'|'subagent'}>} 可为空；永不抛。 */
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
 * 去掉 user-message 外壳；多条按 self 先、subagent 后拼接；每条以换行分隔。无残留返回 ''。 */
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

/** 工具执行登记（`tool/call` 事件在执行前持久化）。arguments 作为完整 payload 落盘。
 * parentSession＝父会话 id（事件源 session.header.parentSession 直记；缺席由调用方走
 * 兜底解析器补——否则工具类残留无父链，恢复端会误判为主会话）。
 * 返回 comm（台账满/未配置/写盘失败 → null，工具照常执行）。 */
export function beginToolComm({ sessionId, callId, name, arguments: args, parentSession } = {}) {
  const cid = typeof callId === 'string' && callId !== '' ? callId : null;
  if (!cid) return null;
  if (toolCommsByCall.has(cid)) return toolCommsByCall.get(cid); // 幂等：同 callId 重广播不重复登记
  const comm = beginComm({ sessionId, kind: 'tool', tool: { callId: cid, name }, payload: args ?? null, parentSession });
  if (comm) toolCommsByCall.set(cid, comm);
  return comm;
}

/** 工具执行退出（`tool/result` 事件）。isError→outcome 'tool-error'，否则 'success'。
 * 找不到 comm（未登记/已结束）时无操作。 */
export function endToolComm(callId, { isError = false, ledgerFile = null } = {}) {
  const cid = typeof callId === 'string' ? callId : '';
  const comm = cid ? toolCommsByCall.get(cid) : null;
  if (!comm) return;
  toolCommsByCall.delete(cid);
  comm.outcome = isError ? 'tool-error' : 'success';
  endComm(comm, { ledgerFile, extra: { kind: 'tool', tool: comm.tool } });
}

/** 回填 comm.sessionId 并写回文件（beginComm 落盘时 payload 顶层常无 sessionId、为 null；
 * identity 解析后才拿到真实 sessionId，若只改内存不回写文件 → 残留无 sid → 恢复不可达）。调用方（hook-core
 * intercept）在 resolveIdentity 后调。返回是否已写回。幂等：无变更或已结束不写。 */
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

/** 恢复消息文案（硬约束版：流式 tool-call 中途被 kill 时宿主 ToolCallRecovery 合成 0 条，
 * 已发出的工具调用若结果丢失会以错误形式回填在该窗口不成立）。首句明确禁止直接调工具，要求先向用户
 * 文字汇报并等待确认——这是强提示＋用户确认，不是机制保证（边界声明见头注五）。 */
/** 插值字段白名单：恢复文案以 role=user 持久化并被 LLM 当用户输入；provider/model/at 来自磁盘
 * 残留文件、readRecord 零校验——同用户权限进程篡改一个 json 即可以用户身份向任意会话注入文本。限安全字符集与长度。 */
function safeInterp(v, max = 64) {
  if (typeof v !== 'string') return null;
  return /^[A-Za-z0-9_.:/\- T+:]+$/.test(v) && v.length <= max ? v : null;
}
export function recoveryMessage(rec) {
  // 无人值守场景下恢复后**自动继续、不停下问人**：若要求必须先向用户汇报并等待确认，无人应答时会死锁。
  // 防重复靠先自行核实再继续这一步（LLM 自己做），宿主 ToolCallRecovery 已把 TOOL_OUTCOME_UNKNOWN 告诉 LLM。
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
/** 恢复消息的关键句（测试断言锚；文案改动时同步）：要求自行核实且不等待确认。 */
export const RECOVERY_HARD_CONSTRAINT_PHRASES = Object.freeze(['自行核实', '不要停下来等待用户确认', '不要重复执行']);
/** 工具 arguments 摘要（给 LLM 自判这命令是否已生效的上下文；裁剪+单行化，白名单外字符置 ?）。 */
function argsSummary(payload) {
  if (payload === null || payload === undefined) return '';
  let s;
  try { s = typeof payload === 'string' ? payload : JSON.stringify(payload); } catch { return ''; }
  if (typeof s !== 'string' || s === '' || s === '{}') return '';
  s = s.replace(/\s+/g, ' ').slice(0, 200).replace(/[^\x20-\x7e\u4e00-\u9fff]/g, '?');
  return s ? `，参数：${s}` : '';
}
/** 子代理 checkpoint 摘要：从子代理最后一条 llm 请求 payload.messages * 抽工具调用时序——已完成（有 tool/result 对应）与进行中（无 result）。父据此从中断点续跑，不重复已完成步骤。
 * 返回 {done:[...], inflight:[...]}，每项 'name(参数摘要)'；解析失败返回空数组（不抛）。 */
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
/** 清单压缩（长任务几百步时保留首尾信息）：每条只取工具名 + 参数关键标识，
 * 上限 MAX_CP_ITEMS 条；超出列首尾各半并标省略。父据此判断某步骤做没做，又不撑爆上下文。 */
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
  // 文案自足：checkpoint 以工具调用时序内嵌于本消息（原台账记录随恢复清理，不留文件——不归档，恢复完即删）。
  // checkpointFile 参数保留调用方语义兼容（文案不再指向该路径——记录随恢复清理）。
  const doneLine = done.length ? `\n已完成（勿重复执行，共 ${done.length} 步）：\n${compactList(done)}` : '\n已完成：无（中断前尚未完成任何工具调用）';
  const inflightLine = inflight.length ? `\n中断时进行中（结果未知，先核实是否已生效）：\n${inflight.slice(-5).map((s) => `- ${s.slice(0, 160)}`).join('\n')}` : '';
  return `[api-master 恢复·子代理] 你派出的子代理（${sid}）在执行中被宿主中断（${at}），宿主已重启。以下 checkpoint 是它中断前的工作状态（由工具调用记录还原）：${doneLine}${inflightLine}\n请据此确认进度，从第一个未完成的步骤继续（重派子代理或自行接管均可），不要重复已完成的步骤，不要停下来等待用户确认。`;
}

/** 按宿主 UserMessage 形态造恢复消息（`id`=随机 UUID（与宿主 createUserMessage 同源，brandString 运行时恒等）、
 * `role:'user'`、`source:{kind:'user'}`、`content` 文本块。缺任一字段：agent-loop
 * 解引用 source 抛 TypeError，或会话重开时被 lacks an identified message 拒绝打开。 */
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

/** 处置：残留文件处理完即删（不归档，不在磁盘留下任何对话副本）。
 * status/extra 仅记入调用方的内存行（lastInterrupted，进程重启即丢），不写磁盘。失败则原地保留（下次再试）。 */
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
  // 目标续轮（自动 resume active 目标）：宿主在 agent/created（重启重建 Agent）
  // 时强制 setActivation(disarmed)——续轮授权不跨进程。恢复会话的同时需要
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
    // 孤儿 .tmp 清扫：beginComm/updateCommSessionId/keepFile 的 tmp+rename 若崩在 rename 前，
    // 会留 <file>.<pid>.tmp / <file>.tmp 在目录里；它们不以 .json 结尾、扫描不认，不清理会慢性积累。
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
  const recoveredSids = new Map(); // -3：sessionId → 首条已恢复的 comm id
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
    // 多实例共用同一台账目录（同 DSH_HOME 起两份宿主）时，另一方在飞的残留 pid 仍存活——
    // 若不跳过，会被本实例 resolveAgent 撞 writer-held 后归档 unlink，对方重启时目录已空＝恢复机会被销毁。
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
    // 上次已 followup 但归档失败（磁盘满等）的残留带 recoveredAt → 本次直接归档 recovered，不重复注入。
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
    // 辅助请求（compaction / session-title 等 purpose 非空）的残留不是主对话中断——
    // 宿主在压缩/起标题途中重启是常态，向主会话注入你上次的回复中途中断会误导，且以 role=user 持久化。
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
    // 同会话多条残留（单飞门等待期两 comm 同时活跃／主对话与 session-title 并发）→ 每条都 followup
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
      // ═══ 子代理 checkpoint 分支（不动宿主）═══
      // 子代理 Agent 由宿主进程内 ctx.agents.create 建，重启后 sessionController.resolveAgent 返回空、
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
      // 归档失败 → 文件无已恢复标记 → 下次启动重复 followup。
      // 先写 recoveredAt（tmp+rename）再 followup；扫描时见 recoveredAt 直接归档 recovered（幂等，见上方 preRecovered 分支）。
      markRecovered(file, rec);
      // 单条 resolveAgent 超时——大日志会话 resume 不得阻塞后续条目；超时归 unrecoverable(reason=resolve-timeout)
      const found = await withTimeout(resolveAgent(sessionId), resolveTimeoutMs, 'resolve-timeout'); // 宿主：返回 Agent 或 { agent }
      if (found && typeof found === 'object' && found.error !== undefined && typeof found.followup !== 'function') {
        throw Object.assign(new Error(String(found.error?.message ?? found.error)), { transient: /writer-held|gateway\/internal|timeout/i.test(String(found.error?.code ?? found.error?.message ?? found.error)) });
      }
      // resolve 成功返回形态是 { agent }（resolve()：`liveAgent ?? { agent }`）——
      // 解包 .agent 才是真实 Agent；无 .agent 时用原对象（兼容某些实现直接返回 Agent）。
      const agent = (found && typeof found === 'object' && found.agent && typeof found.agent === 'object') ? found.agent : found;
      if (!agent || typeof agent !== 'object' || (typeof agent.followup !== 'function' && typeof agent.steer !== 'function')) throw new Error('resolveAgent 返回空');

      const userMessage = buildUserMessage(recoveryMessage(rec)); // id/role/source 齐全
      const via = pickVia ? pickVia(rec, agent, userMessage.content[0].text) : (agent.status === 'running' ? 'steer' : 'followup');
      if (via === 'steer' && typeof agent.steer === 'function') agent.steer(userMessage);
      else if (typeof agent.followup === 'function') agent.followup(userMessage);
      else throw new Error('Agent 无 followup/steer 方法');
      row.status = 'recovered';
      row.reason = null;
      row.via = (via === 'steer' && typeof agent.steer === 'function') ? 'steer' : 'followup';
      result.recovered.push(row);
      if (sessionId) recoveredSids.set(sessionId, id); // -3：同会话后续残留并入此条
      await tryResumeGoal(agent, sessionId, row);
      // 恢复风暴防护：followup 一调即起 driver，N 条残留 → N 个 turn 同时打 API。
      // 串行循环里每条恢复后铺开 RECOVER_GAP_MS，把并发压成间隔（简单可靠，不依赖 turn/end 钩子）。
      if (recoveredSids.size > 0 && names.length > 1) await sleep(RECOVER_GAP_MS);
    } catch (err) {
      const msg = String(err?.message ?? err);
      const transient = err?.transient === true || /resolve-timeout/.test(msg);
      const retryCount = (typeof rec.retryCount === 'number' ? rec.retryCount : 0) + 1;
      // 瞬时错误（resolve 超时／writer-held／gateway/internal）若永久归档＝恢复机会丢失。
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
  // 处置日志落盘：每次扫描追加一行到 <activeLedger>/../recover-log.jsonl，含每条残留的
  // status/reason/via/goalResume——避免生产恢复失败无法归因。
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

/** 启动点火（重启后无外部触发也自动续跑）：
 * 重启后扫 active-llm/ 残留，按残留类型恢复（两类残留恢复条件不同）：
 * - 子代理残留（父链在案，或记录为空但经自愈查得）：宿主 subagents.prompt(childSessionId) → deliverToMember→
 * restoreTarget 按 id 原样重建（同 id 同历史）。
 * 宿主前置：子代理不在本进程驻留时，
 * 宿主沿创建链上溯到树根，要求树根（顶层普通会话）此刻是 ctx.agents 里的活 Agent，否则抛 CONTINUATION_UNAVAILABLE
 * （外层只报 subagent follow-up is temporarily unavailable）。重启后注册表为空 → 必须先经 resolveAgent(rootSid)
 * 把树根装配成活 Agent（**只装配、不发消息、不点火——不是重派**），再 prompt。
 * 前置的做法：
 * · 树根＝父链顶端（活表→持久化会话头→本轮残留记录，见 resolveParentChain），不对子代理自身再调一次 resolveAgent；
 * · 树根装配暂败（服务未就绪/超时/writer 被持）**不拦 prompt**——仍照试（宿主是终判），失败时把前置未成与宿主真因
 * 一起记进重试台账，交调用方重试链/巡检续攻，不静默放弃。
 * promptSubagent 未注入的旧调用方才回退沿父链找活根父点火父。
 * - 主会话残留：sessionController.resolveAgent(sid) 本身就是宿主按 id 冷恢复通道（resolveAgent →
 * observeSession → ctx.agents.resume，冷会话装配成活 Agent）。解析返回 {error}/null（writer 被持、
 * 服务未就绪、resume 暂败）**不等于放弃**：判 unresolved 保留残留并记入重试台账（unresolvedResiduals，带计数），
 * 由调用方 500ms 短重试链 + 30s 巡检持续重试，直到活 Agent 点火成功或残留超 24h 清扫（不等待用户打开会话）。
 * 等价投递通道（subagents.prompt 直投主会话）不可行：
 * deliverToMember 对非 root 且非驻留成员的 target 走 restoreTarget，主会话无子代理描述符 → NOT_RESUMABLE。
 * 恢复详情**不在此消息**（由钩子层注入 system 补，见 hook-core takeResidualsFor）——消息只为起跑。
 * 不修改宿主、不修改持久化日志。对 resolver：resolveAgent(anySid) 即会话就绪信号。
 * 返回 Promise<{kicked: Array<{sessionId, isSubagent}>}>。永不抛。 */
export const KICK_MESSAGE = '[api-master] 继续'; // 点火消息（极短；恢复详情由钩子注入 system 补全）
/** 启动点火幂等：本轮已 followup 过的 sessionId（防止轮询风暴重复点火）。随残留取走仍会重扫，但已点的不再 followup。 */
const kickedSids = new Set();
/** 清幂等表（测试用）：宿主重启或配置变更后允许重新点火。 */
export function resetKicked() { kickedSids.clear(); }
/** 启动点火重试台账：unresolved 不是终点——残留保留并在此记账（带计数），
 * 由调用方 500ms 短重试链 + 30s 巡检持续重试；activeComms.interrupted 端点透出。
 * sid → { sessionId, isSubagent, reason, attempts, lastAt }。恢复成功（点火/冷恢复）即出清。 */
const unresolvedResidualMap = new Map();
/** 重试台账只读清单（端点与排障用）。 */
export function unresolvedResiduals() { return [...unresolvedResidualMap.values()].map((r) => ({ ...r })); }
/** 清重试台账（测试用）。 */
export function resetUnresolvedResiduals() { unresolvedResidualMap.clear(); }
export async function kickRecoveredSessions({ resolveAgent, promptSubagent, resumeGoal = null, resolveTimeoutMs = RESOLVE_TIMEOUT_MS, readSessionHeader = null, sessionPersistence = null, agentPresets = null } = {}) {
  // readSessionHeader(sid)（可选；lib/index.js 注入＝宿主 sessionQuery 读会话头）供父链自愈读持久化会话头（冷子代理
  // 唯一可靠的父链来源）；缺省只查活表与本轮残留记录。永不抛由调用方保证不了也没关系——解析器自带超时与兜错。
  // sessionPersistence＋agentPresets（可选；lib/index.js 注入＝宿主服务取用器，运行时现取）：子会话冷恢复前把
  // 预设缺失或损坏的会话换成缺省预设（retargetPresetToDefault，设计稿 7.2）。两者都未注入＝现状（不检查预设）。
  const out = { kicked: [], unresolved: [], resumed: [], goalResume: [] }; // resumed＝子代理经宿主 subagents.prompt 冷恢复（原上下文重建）；goalResume＝主会话点火后 resumeGoal 的结果
  // 目标续轮（可选注入；形状同 recoverInterruptedComms 的 deps.resumeGoal：resumeGoal(agent, sid) → {resumed, ...}）：
  // 主会话残留被点火（followup/steer）后调用，重新武装该会话 phase=active 的目标。永不抛；结果记 out.goalResume。
  const resumeGoalFn = typeof resumeGoal === 'function' ? resumeGoal : null;
  const tryResumeGoal = async (agent, sid) => {
    if (!resumeGoalFn || !agent) return;
    let r;
    try {
      r = await withTimeout(resumeGoalFn(agent, sid), resolveTimeoutMs, 'resolve-timeout');
    } catch (err) {
      r = { resumed: false, error: String(err?.message ?? err).slice(0, 120) };
    }
    if (!r || typeof r !== 'object') return;
    out.goalResume.push({ sessionId: sid, ...r });
    if (r.resumed) console.info(`[api-master] 会话 ${sid} 的 active 目标已重新武装（goal ${r.id}）`);
    else if (r.reason !== 'no-goal' && r.reason !== 'not-active' && r.reason !== 'already-armed') console.warn(`[api-master] 会话 ${sid} 目标续轮未恢复：${JSON.stringify(r)}`);
  };
  const dir = activeDir();
  if (dir === '') { console.info('[api-master] 启动点火：台账未配置，跳过'); return out; }
  if (typeof resolveAgent !== 'function') { console.warn('[api-master] 启动点火：resolveAgent 未注入，跳过'); return out; }
  let names;
  try { names = readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return out; }
  const toKick = new Map(); // sessionId -> { isSubagent, parent, chain? }
  const sidToParent = new Map(); // 残留记录中 sessionId→parentSession（嵌套链上溯用）
  const seenSids = new Set(); // 本轮残留覆盖的 sid（用于幂等表出清）
  const orphans = []; // 记录里父链为空的残留 sid（去重）：待自愈
  let inFlight = 0; // 活进程的在飞记录：不是残留（跳过、不计数、不刷日志）
  let residualCount = 0; // 死进程留下的真残留条数（待点火/待重试）
  for (const name of names) {
    let rec;
    try { rec = readRecord(join(dir, name)); } catch { continue; }
    if (!rec || rec.purpose) continue;
    if (typeof rec.pid === 'number' && isProcessAlive(rec.pid)) { inFlight += 1; continue; } // 另一实例在飞
    const sid = typeof rec.sessionId === 'string' && rec.sessionId ? rec.sessionId : null;
    if (!sid) continue;
    // stale 清扫：启动点火链需要清理长期残留——
    // 对超 24h 且 pid 已死的残留直接删（与 takeResidualsFor 的超 24h 不注入配套）。
    const mt = statMtimeMs(join(dir, name));
    if (mt !== null && Date.now() - mt > STALE_MS) {
      try { unlinkSync(join(dir, name)); console.info(`[api-master] 启动点火：清扫超 24h 陈旧残留 ${name}`); } catch { /* 删失败不阻塞 */ }
      continue;
    }
    residualCount += 1;
    seenSids.add(sid);
    const recorded = validParent(rec.parentSession, sid);
    if (recorded) {
      toKick.set(sid, { isSubagent: true, parent: recorded }); // 记录此子代理（含其自身 sid 作为待解析对象）
      sidToParent.set(sid, recorded);
    } else if (!orphans.includes(sid)) {
      orphans.push(sid); // 记录父链为空：待自愈（下面并发查）
    }
  }
  // 只在真有残留（死进程留下的在飞记录）时打一行；活进程的在飞记录不计入「残留」，
  // 空跑巡检（每 30s 一拍）不刷屏——避免把在飞记录读成「残留越来越多 / 一直点火」。
  if (residualCount > 0) {
    console.info(`[api-master] 启动点火：扫描到 ${residualCount} 条残留（在飞 ${inFlight} 条跳过；dir=${dir}）`);
  }
  // 恢复端自愈：残留 parentSession 空＝登记时活表里查不到——
  // 恢复端再查一遍：活表层（本进程活子代理：sessions/agents/agentTeams）→ 持久化会话头（冷子代理：sessionQuery）
  // → 本轮残留记录在案的父链。查得 → 按子代理冷恢复；仍查不到 → 照旧主会话路径（现有 unresolved 重试机制不变，
  // 不是静默放弃；负结果不缓存，下一轮重试/巡检重新查询）。并发查，不串行。
  await Promise.all(orphans.map(async (sid) => {
    const chain = await resolveParentChain(sid, { knownParents: sidToParent, readSessionHeader });
    if (!chain.parent) return;
    sidToParent.set(sid, chain.parent);
    console.info(`[api-master] 启动点火：残留父链为空，兜底查得父 ${chain.parent}（来源 ${chain.source}）→ ${sid} 按子代理冷恢复`);
    if (!toKick.has(sid)) toKick.set(sid, { isSubagent: true, parent: chain.parent, chain });
  }));
  for (const sid of orphans) if (!toKick.has(sid)) toKick.set(sid, { isSubagent: false }); // 自愈未成：照旧主会话路径
  // 幂等表出清：残留已被钩子取走（文件不存在）的 sid 从 kickedSids 移除——同会话再次中断产生新残留时可再点火。
  for (const s of [...kickedSids]) if (!seenSids.has(s)) kickedSids.delete(s);
  // 重试台账出清：残留已消失（恢复链路完成：钩子取走/24h 清扫）的 sid 不再挂账。
  for (const s of [...unresolvedResidualMap.keys()]) if (!seenSids.has(s)) unresolvedResidualMap.delete(s);
  // unresolved 统一记账（不等待用户打开会话）：失败进重试集带计数，交回调用方持续重试，不静默放弃。
  // reason 记错误因果链（describeError）：宿主把真因放在 cause 里，只记外层会丢失根因（见 describeError 头注）。
  const markUnresolved = (sessionId, isSubagent, reason, detail = null) => {
    const prev = unresolvedResidualMap.get(sessionId);
    // 失败可见：首次失败打一行（带宿主原话），后续同一会话每 20 次尝试再提醒一次；原因只进内存的话排障时只看得到「空转」看不到为什么。
    const attempts = (prev?.attempts ?? 0) + 1;
    if (!prev || attempts % 20 === 0) {
      console.warn(`${KICK_LOG_PREFIX}续跑失败：会话 ${sessionId}（${isSubagent ? '子代理' : '主会话'}）第 ${attempts} 次——${describeError(reason)}${typeof detail === 'string' && detail !== '' ? `｜${detail}` : ''}；残留保留待重试`);
    }
    const row = {
      sessionId,
      isSubagent,
      reason: describeError(reason),
      attempts,
      lastAt: new Date().toISOString(),
      ...(typeof detail === 'string' && detail !== '' ? { detail } : {}), // 主会话路径：宿主对 resolveAgent 的真实裁定（reason 字面保持不变）
    };
    unresolvedResidualMap.set(sessionId, row);
    out.unresolved.push(row);
  };
  // 并发点火全部残留会话（不串行）
  // 沿 parent 链找到活根父（嵌套链：子代理的父也可能是已死子代理，须上溯到活顶层）。
  // 只服务主会话残留与 promptSubagent 未注入的回退分支；子代理冷恢复不走这里——它只把树根装配成活 Agent
  // 且不点火（见下方 ensureRootLive）。why＝链上最后一跳没拿到活 Agent 的宿主裁定（排障用，进台账 detail）。
  async function rootLiveAgent(sid) {
    let cur = sid;
    const seen = new Set();
    for (let d = 0; d < 12 && cur && !seen.has(cur); d++) { // 深度上限防环
      seen.add(cur);
      let found;
      try { found = await withTimeout(resolveAgent(cur), resolveTimeoutMs, 'resolve-timeout'); }
      catch (err) { return { live: null, seed: cur, why: describeError(err) }; } // 服务未就绪/超时：停止（交回调用方重试）
      const a = (found && typeof found === 'object' && found.agent && typeof found.agent === 'object') ? found.agent : found;
      if (a && typeof a.followup === 'function') return { live: a, seed: cur }; // 找到了活 Agent（顶层根父）
      // 未命中（子代理 sid / 查无）→ 沿链再上层
      const parent = sidToParent.get(cur);
      if (!parent || parent === cur) return { live: null, seed: cur, why: describeError(found?.error ?? found) }; // 链尽
      cur = parent;
    }
    return { live: null, seed: cur };
  }
  // 子代理冷恢复前置：把树根装配成活 Agent（宿主条件，见头注）。只装配——绝不 followup/steer 树根（不发消息、不点火、
  // 不重派）；树根若有自己的残留，由它自己那条记录走主会话路径点火。同一批内同根只装配一次（memo）；宿主
  // sessionController 对并发 resume 同一会话本身也去重。
  const rootLiveMemo = new Map(); // rootSid → Promise<{live, reason}>
  const ensureRootLive = (rootSid) => {
    let pending = rootLiveMemo.get(rootSid);
    if (!pending) {
      pending = (async () => {
        let found;
        try { found = await withTimeout(resolveAgent(rootSid), resolveTimeoutMs, 'resolve-timeout'); }
        catch (err) { return { live: null, reason: describeError(err) }; } // 服务未就绪/超时：待重试
        const a = (found && typeof found === 'object' && found.agent && typeof found.agent === 'object') ? found.agent : found;
        if (a && typeof a.followup === 'function') return { live: a, reason: null };
        // {error}（session/not-found、session/writer-held、session/agent-busy…）/ null / undefined
        return { live: null, reason: describeError(found?.error ?? found) || 'resolveAgent 返回空' };
      })();
      rootLiveMemo.set(rootSid, pending);
    }
    return pending;
  };
  await Promise.all([...toKick.entries()].map(async ([sessionId, meta]) => {
    if (kickedSids.has(sessionId)) return; // 幂等：已点过不再重复（防重试风暴）
    if (meta.isSubagent && typeof promptSubagent === 'function') {
      // 子代理冷恢复（从断点接上，不重派）：宿主原生 subagents.prompt
      // → deliverToMember→restoreTarget 原样重建同 id 同历史（事件流续写）。
      // 前置（宿主条件，见头注）：冷子代理要求树根是活 Agent → 先装配树根（只装配不发消息），再 prompt。
      // 前置未成不拦 prompt（宿主是终判：子代理若在本进程驻留，宿主不查树根）；失败时把前置未成与宿主真因一并记账。
      let pre = null; // 前置未成的说明（诊断；null＝前置已满足或不适用）
      let rootSid = null;
      try {
        const chain = meta.chain ?? await resolveParentChain(sessionId, { parentHint: meta.parent, knownParents: sidToParent, readSessionHeader });
        rootSid = chain.root;
        if (rootSid && chain.rootIsSubagent !== true) {
          // 树根预设失效 → 宿主装不起树根、子代理必然续不上：先换缺省预设（与子代理同一套检查），再装配。
          if (sessionPersistence !== null || agentPresets !== null) await retargetPresetToDefault(rootSid, { sessionPersistence, agentPresets });
          const got = await ensureRootLive(rootSid);
          if (got.live) console.info(`[api-master] 启动点火：子代理 ${sessionId} 冷恢复前置——树根 ${rootSid} 已是活 Agent（只装配，不发消息、不重派）`);
          else pre = `树根 ${rootSid} 未装配为活 Agent（${got.reason}）`;
        }
      } catch (err) { pre = `父链/树根解析异常（${describeError(err)}）`; }
      // 冷恢复前置：预设缺失或损坏 → 把会话换成缺省预设（写一条 agent-preset/selected 事件；设计稿第七节 7.2）。
      // 子代理与队友走同一段（宿主把队友当子代理，走同一个 subagents.prompt）。永不抛，失败按现状继续。
      const swapped = (sessionPersistence !== null || agentPresets !== null)
        ? await retargetPresetToDefault(sessionId, { sessionPersistence, agentPresets })
        : null;
      try {
        // 换过预设的子代理：原预设带来的工具（如专家团角色工具）在新预设下不存在，恢复提示里明说，避免它照旧去调。
        const r = await promptSubagent(sessionId, buildUserMessage(swapped?.from ? SUBAGENT_RESUME_MESSAGE_PRESET_SWAPPED : SUBAGENT_RESUME_MESSAGE));
        kickedSids.add(sessionId);
        unresolvedResidualMap.delete(sessionId); // 恢复成功：出重试台账
        out.resumed.push({ childId: sessionId, rootSid: rootSid ?? null, messageId: r?.messageId ?? null });
        console.info(`[api-master] 重启延续：子代理 ${sessionId} 冷恢复（父 ${meta.parent ?? '无'}，根 ${rootSid ?? '未知'}），原上下文从断点续跑`);
      } catch (err) {
        markUnresolved(sessionId, true, pre ? `${describeError(err)}｜前置未成：${pre}` : err);
      }
      return;
    }
    // 主会话残留（或子代理但 promptSubagent 未注入的旧调用方回退）：需活 Agent 才能 followup/steer；
    // 沿父链找活根父（嵌套链：子代理的父也可能是已死子代理，须上溯到活顶层）。
    // resolveAgent 失败不是终点：宿主 resolveAgent 即冷恢复通道，暂败（writer 被持/服务未就绪）→ 记账由重试链续攻。
    // 主会话自身的预设失效同样先换缺省预设（此前这条分支没有预设检查，失效的顶层会话会一直续不上）。
    if (sessionPersistence !== null || agentPresets !== null) await retargetPresetToDefault(sessionId, { sessionPersistence, agentPresets });
    const { live, seed, why } = await rootLiveAgent(sessionId);
    if (!live) { markUnresolved(sessionId, meta.isSubagent, 'no-live-root-after-chain', why); return; } // 残留保留待重试
    try {
      const userMessage = buildUserMessage(KICK_MESSAGE);
      if (live.status === 'running' && typeof live.steer === 'function') live.steer(userMessage);
      else live.followup(userMessage);
      kickedSids.add(seed);
      unresolvedResidualMap.delete(seed); // 恢复成功：出重试台账
      out.kicked.push({ sessionId: seed, isSubagent: false });
      console.info(`[api-master] 重启延续：会话 ${seed} 已点火续跑`);
      await tryResumeGoal(live, seed); // 目标续轮接线：点火后重新武装该会话的 active 目标（未注入 resumeGoal 时 no-op）
    } catch (err) {
      markUnresolved(sessionId, meta.isSubagent, err);
    }
  }));
  return out;
}
/** 子代理冷恢复时投递的恢复提示（宿主 restoreTarget 原样重建后，子代理读到此消息从断点续跑）。 */
export const SUBAGENT_RESUME_MESSAGE = '[api-master 恢复] 宿主在上次响应中途中断，你之前最后一步的工具调用结果未知，请先核实该步是否已完成，然后从被打断的那一步继续，不要重做已完成的步骤。';
/** 同上，用于「恢复前预设已失效、被换成缺省预设」的子代理：原预设下的工具不再可用。 */
export const SUBAGENT_RESUME_MESSAGE_PRESET_SWAPPED = `${SUBAGENT_RESUME_MESSAGE} 另外：你原来使用的预设已失效，本次已改用缺省预设恢复，原预设下才有的工具（如团队调度类工具）现在不可用，请不要再调用它们，按现有工具继续。`;

/** 启动点火日志前缀（冷恢复预设检查的日志沿用同一前缀，便于按前缀检索）。 */
const KICK_LOG_PREFIX = '[api-master] 启动点火：';
/**
 * 恢复会用的预设名（宿主同规则，dsh-subagent lib/index.js:2300-2302 ＋ 登记表 lib/index.js:48-52：
 * 投影 init 取创建头 header.agentPreset、遇 agent-preset/selected 覆盖为 data.agentPreset，恢复时再取「投影 ?? 创建头」）。
 * 即：最后一条 agent-preset/selected 的 data.agentPreset 胜出；没有这类事件（或该事件没给字符串名字）取会话头；
 * 都没有 → ''。
 * @param {Array<object>} events 会话日志全部事件。
 * @param {{agentPreset?: string}} header 会话头。
 * @returns {string}
 */
export function restorePresetOf(events, header) {
  const fromHeader = typeof header?.agentPreset === 'string' ? header.agentPreset : '';
  let name = fromHeader;
  for (const ev of Array.isArray(events) ? events : []) {
    if (ev && ev.type === 'agent-preset/selected') {
      const next = ev.data?.agentPreset;
      name = (typeof next === 'string' ? next : null) ?? fromHeader;
    }
  }
  return name;
}
/**
 * 冷恢复预设兜底：子会话恢复要用的预设名在宿主登记表里查无或坏了 → 把会话换成缺省预设
 * 规则：只在恢复要用的预设名于宿主登记表查无或损坏时追加，正常预设不追加。
 * 恢复按会话日志里最后一条 agent-preset/selected 的投影取预设名（无则取创建头），所以往日志追加一条带缺省预设名的事件，
 * 宿主恢复就按缺省预设装配。写盘经宿主 sessionPersistence.open(sid, 'write') 的写句柄（只占写所有权，不启动会话、
 * 不触发恢复）；追加 → flush → close 之后调用方才调 subagents.prompt（写所有权没释放前宿主恢复会撞 SessionAlreadyOwnedError）。
 * 本函数自己记得在 finally 里 close（释放写所有权）。
 * 在册且正常 / 没记预设名 → 不动（返回 null）；查无或 broken → 换成缺省预设；任一环节失败（服务缺席、写所有权被占、
 * 缺省预设读不到或本身坏了、append/flush 抛错）→ 记一行日志，按现状继续（宿主会拒，残留留待下轮重试）。
 * 本函数自身永不抛。
 * @param {string} sessionId 待冷恢复的子会话（子代理与队友同一段）。
 * @param {{sessionPersistence?: object|Function, agentPresets?: object|Function}} deps 宿主服务或其取用器（运行时现取）。
 * @returns {Promise<{from: string, to: string}|{skip: string}|null>} 换成→{from,to}；跳过/失败→{skip: 原因}；没动→null。
 */
export async function retargetPresetToDefault(sessionId, { sessionPersistence, agentPresets } = {}) {
  const log = (text) => console.info(`${KICK_LOG_PREFIX}${text}`);
  const keep = (reason) => {
    log(`冷恢复预设检查：会话 ${sessionId} 跳过（${reason}）；按现状继续（宿主会拒，残留留待下轮重试）`);
    return { skip: reason };
  };
  const sp = typeof sessionPersistence === 'function' ? safeCall(() => sessionPersistence()) : sessionPersistence;
  if (!sp || typeof sp.open !== 'function') return keep('sessionPersistence 服务缺席（或无 open）');
  const presets = typeof agentPresets === 'function' ? safeCall(() => agentPresets()) : agentPresets;
  if (!presets || typeof presets.list !== 'function' || typeof presets.remoteExportList !== 'function') return keep('agentPresets 服务缺席（或无 list/remoteExportList）');
  let handle;
  try {
    try { handle = await sp.open(sessionId, 'write'); }
    catch (err) { return keep(`写句柄打开失败：${describeError(err)}`); }
    let events;
    try {
      const read = await handle.read();
      events = Array.isArray(read?.events) ? [...read.events] : [];
    } catch (err) { return keep(`读会话事件失败：${describeError(err)}`); }
    const name = restorePresetOf(events, handle.header);
    if (name === '') { log(`冷恢复预设检查：会话 ${sessionId} 未记录预设名（恢复时宿主走缺省预设），不动`); return null; }
    let rows;
    try { rows = await presets.list(); } catch (err) { return keep(`读预设登记表失败：${describeError(err)}`); }
    if (!Array.isArray(rows)) return keep('预设登记表 list() 未返回数组');
    const rowOf = (id) => rows.find((r) => (typeof r === 'string' ? r : r?.id) === id);
    const row = rowOf(name);
    if (row !== undefined && (typeof row === 'string' || row.broken === undefined)) {
      log(`冷恢复预设检查：会话 ${sessionId} 的预设 ${name} 在表里且正常，不动`);
      return null;
    }
    // 预设查无或 broken → 换成缺省预设（取缺省名 → 确认缺省预设本身在表里且无 broken → 追加事件 → flush）。
    let defaultId = '';
    try {
      const exp = await presets.remoteExportList();
      const d = Array.isArray(exp?.presets) ? exp.presets.find((r) => r?.isDefault === true) : undefined;
      defaultId = typeof d?.id === 'string' ? d.id : '';
    } catch (err) { return keep(`读缺省预设失败：${describeError(err)}`); }
    if (defaultId === '') return keep('登记表里没有 isDefault 行（缺省预设读不到）');
    const dRow = rowOf(defaultId);
    if (dRow === undefined) return keep(`缺省预设 ${defaultId} 不在表里`);
    if (typeof dRow === 'object' && dRow !== null && dRow.broken !== undefined) return keep(`缺省预设 ${defaultId} 本身坏了：${String(dRow.broken).slice(0, 160)}`);
    const last = events.length > 0 ? events[events.length - 1] : null;
    const lastSeq = Number(last?.seq);
    const seq = Number.isFinite(lastSeq) && lastSeq >= 0 ? lastSeq + 1 : events.length;
    try {
      await handle.append([{ type: 'agent-preset/selected', seq, time: Date.now(), data: { agentPreset: defaultId } }]);
      await handle.flush();
    } catch (err) { return keep(`向会话日志追加预设事件失败：${describeError(err)}`); }
    console.info(`${KICK_LOG_PREFIX}冷恢复把预设 ${name} 换成缺省预设 ${defaultId}，会话 ${sessionId}`);
    return { from: name, to: defaultId };
  } finally {
    if (handle && typeof handle.close === 'function') {
      try { await handle.close(); } catch (err) { console.warn(`${KICK_LOG_PREFIX}冷恢复预设检查：会话 ${sessionId} 写句柄 close 失败：${describeError(err)}`); }
    }
  }
}

/** 标记已包装的方法（Symbol，避免与宿主字段撞名；值＝撤销函数）。 */
const PRESET_FALLBACK_WRAPPED = Symbol('api-master.presetFallbackWrapped');
/** 用户发消息入口的预设兜底（宿主无回调，只能包方法）。
 * 宿主把「按会话号取活 Agent（必要时冷恢复）」收口在 `sessionController.agents.resolveAgent(sessionId)`；会话记录的预设
 * 已不在登记表（或已损坏）时，它不抛而是返回 `{ error }`（外层 `gateway/internal`）。实测该错误的文本形如
 * `resume failed for session "<id>": RemoteError: Unknown agent preset: <名字>`——**不带错误码**，预设「坏了」时文本更是任意，
 * 所以不按错误文本判，而是恢复失败后直接核对这个会话的预设还活着没有（retargetPresetToDefault：在册正常＝不动；失效＝换成缺省预设）。
 * 换成了 → 重试一次；预设正常 → 原错误原样交回，并在本进程内记住「这个会话预设正常」，之后它再失败不重复核对。
 * 预设正常的会话第一次恢复成功时零额外开销（不读会话日志）。
 * 只在实例上加一个同名自有属性遮住原型方法（宿主查找器与接口类都以 `this.agents.resolveAgent(...)` / `this.resolveAgent(...)` 调用）。
 * 形状不符（服务缺席 / agents 未初始化 / resolveAgent 不是函数）→ 不包，返回带 installed=false 与 reason 的空函数
 * （形状不符另打一行 warn）。自动续航两条分支的兜底不受影响。永不抛。返回撤销函数（恢复原方法；`installed` 标记是否真装上）。
 * @param {object} controller `ctx.get('sessionController')` 的现值。
 * @param {{sessionPersistence?: object|Function, agentPresets?: object|Function}} deps 宿主服务或其取用器（运行时现取）。
 * @returns {() => void} 撤销函数（`.installed`、`.reason`）。 */
export function installPresetFallbackOnResolveAgent(controller, deps = {}) {
  // 撤销函数上带 installed/reason：调用方据此决定「装上了」「形状不符不再重试」还是「服务还没初始化完、下一拍再来」。
  const notInstalled = (reason) => { const f = () => {}; f.installed = false; f.reason = reason; return f; };
  const agents = controller?.agents;
  if (controller === undefined || controller === null) return notInstalled('sessionController 服务缺席');
  if (agents === undefined || agents === null) return notInstalled('sessionController.agents 尚未初始化');
  if (typeof agents !== 'object' || typeof agents.resolveAgent !== 'function') {
    console.warn(`${KICK_LOG_PREFIX}发消息入口的预设兜底未装：sessionController.agents.resolveAgent 不可用（自动续航两条分支的兜底不受影响）`);
    return notInstalled('形状不符');
  }
  if (typeof agents[PRESET_FALLBACK_WRAPPED] === 'function') return agents[PRESET_FALLBACK_WRAPPED]; // 幂等：不叠包，返回同一个撤销函数
  const original = agents.resolveAgent;
  const inFlight = new Map(); // sessionId → Promise（并发同一会话只核一次，防追加两条切换事件）
  const presetHealthy = new Set(); // 本进程内已确认「预设正常」的会话：之后恢复失败不再核对（健康会话只在失败路径上付一次读日志的代价）
  const wrapped = async function resolveAgent(sessionId, ...rest) {
    const found = await original.call(this, sessionId, ...rest);
    if (!(found && typeof found === 'object' && 'error' in found)) return found;
    if (typeof sessionId !== 'string' || presetHealthy.has(sessionId)) return found; // 不是预设的事：原样交回
    let pending = inFlight.get(sessionId);
    if (!pending) {
      pending = retargetPresetToDefault(sessionId, deps).finally(() => inFlight.delete(sessionId));
      inFlight.set(sessionId, pending);
    }
    const checked = await pending;
    if (!checked?.from) { if (checked === null) presetHealthy.add(sessionId); return found; } // 预设正常（或核对不了）：原因已由 retarget 打印，原错误交回
    presetHealthy.add(sessionId);
    console.info(`${KICK_LOG_PREFIX}发消息时发现会话 ${sessionId} 的预设已失效，已换成缺省预设 ${checked.to}，重试恢复`);
    return original.call(this, sessionId, ...rest);
  };
  const restoreFn = () => {
    if (agents.resolveAgent === wrapped) agents.resolveAgent = original;
    delete agents[PRESET_FALLBACK_WRAPPED];
  };
  agents[PRESET_FALLBACK_WRAPPED] = restoreFn;
  agents.resolveAgent = wrapped;
  restoreFn.installed = true;
  return restoreFn;
}
/** 进程退出钩子：把活跃表全部标 interrupted-by-shutdown 并**保留文件**（正常关停也是重启，在飞通信同样要恢复；
 * 删文件会让重启后检测不到）。模块只挂一次。 */
export function installExitHooks(ledgerFile = null) {
  if (exitHooksInstalled) return () => {};
  exitHooksInstalled = true;
  /** 退出标记：同步遍历活跃表，逐条 endComm（keepFile，outcome=interrupted-by-shutdown；endComm 内部自吞异常）。
 * 导出供单测直调（不必真的让进程退出）。 */
  const mark = (why) => {
    for (const comm of [...activeComms.values()]) {
      if (comm.ended) continue;
      comm.outcome = 'interrupted-by-shutdown';
      endComm(comm, { ledgerFile, extra: { by: why }, keepFile: true });
    }
  };
  markShutdown = mark;
  const onExit = () => mark('exit');
  // 处理器只 mark，**绝不 process.exit**。宿主的 SIGINT/SIGTERM 处理器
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
/** 单测通道：执行一次正常关停标记。未挂退出钩子时无操作。 */
export function markShutdownForTest(why = 'test') { if (typeof markShutdown === 'function') markShutdown(why); }
