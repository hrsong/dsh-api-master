/**
 * dsh-api-master — DSH 宿主插件：全局模型池 + 每对话 API 权限池 + LLM 请求前置钩子
 *
 * Copyright (c) 2026 hrsong
 * SPDX-License-Identifier: MIT
 * License text: see LICENSE in the package root.
 */
/**
 * lib/adapter/plugin-shell.mjs — api-master 的钩子适配层
 *
 * 本文件导出工厂 createHookAdapter(...)：由 lib/index.js 的 apply 调用并 attach(ctx)，
 * 把 `llm/stream` 与 `session/event` 两处监听挂到 api-master 自己的插件上下文上，
 * dispose 时经 ctx.effect 清理——插件禁用即钩子零生效。
 *
 * 职责边界：壳只做三件事——①把宿主 `llm/stream` waterfall 桥接到核心 lib/adapter/hook-core.mjs 的
 * `intercept(options, next, rt, signal, opts)`（核心静态 import）；②订阅 `session/event` 的
 * `model/selection`，把 leader 切换实时镜像进共享状态文件 mainApis 分槽；③把 api-master 的三个 store
 * （poolStore / modelPoolStore / presetTaskMapStore）经 setPoolReader 注入核心的池消费面。
 *
 * inject 约束：api-master 保持 inject=[]，本适配器对 llm 服务的取用一律
 * `ctx.get('llm')` 运行时解析（cordis get 口径：未提供返回 undefined、不抛 without inject）；llm 未就位时
 * 核心侧的改路由发送回落 next() 直通（不写前置 inject，避免插件激活失败）。
 *
 * 防重入：purpose 标记 RETRY_PURPOSE（'api-master-retry'）。自调 ctx.get('llm').stream 时统一带该 purpose，
 * handler 开头对它直通 next()——自调请求不再进核心，递归在第一跳即被截断。
 *
 * 紧急停用：核心 intercept 入口首先判定（env API_MASTER_DISABLE=1；env LLM_PRE_SEND_DISABLE=1 兼容；
 * 标志文件按 setDisableMarkerPath 注入的路径判——缺省 <DSH_HOME>/data/plugins/api-master/api-master.disabled，
 * 由 lib/index.js 现算注入），
 * 命中时核心调 next(payload)（路由未改写）→ 适配器走真 next() 直通原生流，零状态读写。
 *
 * 钩子总闸：另一个插件 @local/dsh-hooks-killswitch 以 cordis 服务 `hooksKillswitch` 提供只读判定器
 * isDisabled(name)。本壳在两处入口第一行查询它，命中即直通。主键 'api-master'；
 * 兼容期同时认旧键 'llm-pre-send'（任一命中即停用；旧键命中打一行 WARN）。
 *
 * 事件订阅：只由 leader 写分槽；监听器体内永不抛错；绝不 append 会话日志。
 * `Symbol.for` 闩防应用重载叠挂。
 *
 * 配置（normalizeConfig）：
 * · ledgerPath —— 核心台账（空＝核心默认 state/evidence/api-master.jsonl）；
 * · signalLedgerPath —— 事件订阅台账（空＝<repo>/state/evidence/model-switch-signal.jsonl）；
 * · retryMs —— session/event 挂载失败的重试间隔毫秒（默认 30000，≥1 才生效）。
 * 已废：corePath（热加载）、poolsPath / apiMasterStateDir（跨仓文件契约）。
 */
import { appendFileSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import * as core from './hook-core.mjs'; // 静态 import
import { beginToolComm, endToolComm, parentSessionViaFallback, setParentChainResolver } from './active-comm.mjs'; // 工具执行台账（工具恢复）＋父链兜底注册表
import { setPoolReader, sessionAllowSetOf, logPoolsBanner } from './api-pool.mjs';
import { targetPath } from '../state-path.mjs'; // 状态路径统一解析：缺省随 DSH_HOME

/** 自家重发自调标记：handler 见它即直通 next()（防递归）；语义＝本插件发起的改路由重发。 */
export const RETRY_PURPOSE = 'api-master-retry';
/** 钩子总闸主键（= api-master 插件 id）。 */
export const KILLSWITCH_KEY = 'api-master';
/** 兼容期同时认的旧键（任一命中即停用）。 */
export const KILLSWITCH_LEGACY_KEY = 'llm-pre-send';

// —— next 适配器：本壳的核心职责（桥接层，核心零改动）——
//
// 要桥接的语义冲突：核心把 next 当可多次调用、传参即实际发送 payload（provider/model 已被 adaptForApi 改写）
// 的发送函数；waterfall 的 next 是无参一次性闭包——只能调一次、传参被内层闭包丢弃
// （发出去的永远是 waterfall 入口的原 options 路由）。
//
// 适配规则（makeNextAdapter）：
// · 路由未改写的发送（payload 与原 options 同对象，或 provider/model 一致）且真 next 尚未用过
// → 调真 next()：内层闭包发的就是同一请求，语义与核心预期一致（队内直透、辅助请求/
// 身份 unknown/紧急停用的直通、abortExit 放行，都落在这里）；真 next 只此一次。
// · 其余一切发送 → ctx.get('llm').stream({ ...payload, purpose: RETRY_PURPOSE })：展开成新对象绕开原
// options 的深度冻结，带自家 purpose 使再入 waterfall 时 handler 直通
// （防递归）；返回值即替换流。
// · llm 服务未就位（ctx.get('llm') 为空）：改路由发送回落真 next()（若未用）或抛错（核心 confirmSend
// 捕获为失败、走既有重试口径）——绝不挂起。
/**
 * 构造发给核心的 next 适配函数。参数：ctx（插件上下文，取 ctx.get('llm').stream）、options（waterfall
 * 入口的原请求对象，冻结）、next（waterfall 的真 next，无参一次性闭包）。返回函数 (payload) => 流。
 */
export function makeNextAdapter(ctx, options, next) {
  let nativeUsed = false;
  // 「同一请求」＝路由相同 **且 messages 是同一引用**。钩子层注入只改 messages（浅拷贝数组）不改路由——
  // 若仅比路由，注入后的 payload 会被当「原请求」透传 options，注入丢失。messages 引用不同＝核心改写过＝必须按 p 发。
  const sameRoute = (p) => p === options
    || (p?.provider === options?.provider && p?.model === options?.model && p?.messages === options?.messages && p?.signal === options?.signal);
  return function adaptedNext(payload) {
    const p = payload ?? options; // 核心个别调用不传参（理论不存在，防御）
    if (!nativeUsed && sameRoute(p)) {
      nativeUsed = true;
      return next(); // 不带参：cordis next 忽略传参，显式空调用表明透传原请求
    }
    const llm = resolveLlm(ctx);
    if (!llm || typeof llm.stream !== 'function') {
      // llm 未就位：路由已改写却无处可发——回落真 next（若尚未用），否则按失败上抛（核心按失败处理）
      if (!nativeUsed) { nativeUsed = true; return next(); }
      throw new Error('llm service unavailable for rerouted send');
    }
    return llm.stream({ ...p, purpose: RETRY_PURPOSE }); // 展开新对象＋防重入标记（改写路由或第 N 次发送）
  };
}

/** 运行时解析 llm 服务（cordis get 口径：未提供返回 undefined、不抛 without inject；异常归一为 undefined）。 */
export function resolveLlm(ctx) {
  try { return ctx?.get?.('llm') ?? undefined; } catch { return undefined; }
}

/** Promise<stream> → async iterable（宿主不 await、直接 for await 迭代 waterfall 返回值）。 */
function bridgedStream(promise) {
  return (async function* bridged() {
    const stream = await promise;
    if (stream && typeof stream[Symbol.asyncIterator] === 'function') { yield* stream; return; }
    if (stream === undefined || stream === null) return;
    yield stream;
  })();
}

function normalizeConfig(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const ledgerPath = typeof r.ledgerPath === 'string' && r.ledgerPath.trim() !== ''
    ? r.ledgerPath.trim()
    : null;
  const signalLedgerPath = typeof r.signalLedgerPath === 'string' && r.signalLedgerPath.trim() !== ''
    ? resolve(r.signalLedgerPath.trim())
    : DEFAULT_SIGNAL_LEDGER;
  const retryMs = Number.isFinite(r.retryMs) && r.retryMs >= 1 ? r.retryMs : SIGNAL_RETRY_MS_DEFAULT;
  const legacyWarn = [];
  for (const k of ['corePath', 'poolsPath', 'apiMasterStateDir']) {
    if (r[k] !== undefined && r[k] !== null && r[k] !== '') legacyWarn.push(k);
  }
  return { ledgerPath, signalLedgerPath, retryMs, legacyWarn };
}

// —— 事件订阅：model/selection → mainApis 分槽 ——
// 订阅语义：leader 或子代理只要切换 API，就立即触发 mainApis 更新，不等 LLM 调用。
// 宿主在点选模型同一调用栈同步 append('model/selection') 并广播 session/event，无需等 LLM 调用；
// 未打 scope 标签的监听者全局接收，因此挂在 ctx.root（应用根）。
// 写侧规则（不变式 2）：只对 session.header.delegationDepth===0 && origin!=='subagent' 的会话写
// mainApis[session.id]；子代理的 model/selection（含核心 writeBackSelection 写回产生的同型事件）不得
// 覆写 leader 分槽。
// 三条不变式（后续改动不得破坏）：
// 1) 监听器体内永不抛错——宿主对监听者异常只记 warn 后吞掉，抛错会导致本次写入之后的分支全部跳过；
// 2) 分槽只由 leader 会话的切换写（见上）；
// 3) 事件通道只写状态文件与自家台账，绝不向会话日志 append 任何事件（本插件对会话对象只读）。
const SIGNAL_SOURCE = 'model-selection-event';
const SIGNAL_RETRY_MS_DEFAULT = 30_000; // root 挂载失败的节流重试间隔（失败后 N 秒再试，而非每请求重试）
const SIGNAL_LOCK_WAIT_MS = 1_500;      // 抢锁预算：超时退化为「仅原子替换」（保结构、可能丢更新，与核心通道现状同级）
const SIGNAL_LOCK_STALE_MS = 10_000;    // 陈锁判定：写者崩溃遗留的锁超过此时长即可清除重抢
const SIGNAL_PARSE_RETRY = 3;           // 状态读失败重试次数（防与核心 writeFileSync 通道交错时读到半截内容）
/** 跨模块实例闩（Symbol.for 全局可见，沿用原键）：插件重载后新实例借它识别旧实例的监听器仍在 root 上，
 * 不叠挂（root 上的监听器随进程存活，不随本插件 fiber 回收）。 */
const SIGNAL_LATCH = Symbol.for('model-switch-signal.listener');
/** 工具台账监听闩（与信号闩独立，防 HMR/重复 attach 双挂）。 */
const TOOL_LEDGER_LATCH = Symbol.for('api-master.tool-ledger.listener');
/** 预设变更监听闩（独立于前两者）。 */
const PRESET_LATCH = Symbol.for('api-master.preset-selection.listener');
/** 台账默认路径＝随 DSH_HOME。 */
const DEFAULT_SIGNAL_LEDGER = targetPath('model-switch-signal.jsonl');

/** 状态文件路径：与核心 STATE_FILE 同口径——env 优先（API_MASTER_STATE_FILE；旧名 LLM_PRE_SEND_STATE_FILE
 * 兼容、命中打 WARN），否则按 DSH_HOME 缺省位置解析；按写入时刻求值（测试可在任意时点注入临时路径）。 */
export function stateFilePath() {
  const byEnv = process.env.API_MASTER_STATE_FILE;
  if (typeof byEnv === 'string' && byEnv.trim() !== '') return byEnv.trim();
  const legacy = process.env.LLM_PRE_SEND_STATE_FILE;
  if (typeof legacy === 'string' && legacy.trim() !== '') {
    console.warn('[api-master] WARN 旧环境变量 LLM_PRE_SEND_STATE_FILE 已弃用（pre-send 并入 api-master），本次按 API_MASTER_STATE_FILE 处理；请改用新名');
    return legacy.trim();
  }
  return targetPath('.dsh_rule_hook_state.json'); // 缺省随 DSH_HOME，不写真实用户主目录
}

/** 同步小睡（监听器是同步调用，锁等待不能用 async）：Node 主线程允许 Atomics.wait。 */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function signalLedgerAppend(file, record) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
  } catch { /* 台账失败不影响主功能 */ }
}

/** 简单文件锁（<state>.lock，独占创建）。只约束本插件自身并发写（同进程多实例/多事件重入）；
 * 核心通道不抢此锁——跨写者极端交错下最坏丢一次更新（last-writer-wins），结构完整性由原子替换保证。
 * 返回 release 函数；抢不到（超时/不可写）返回 null，调用方退化为无锁原子写。 */
function acquireSignalLock(file) {
  const lock = `${file}.lock`;
  const deadline = Date.now() + SIGNAL_LOCK_WAIT_MS;
  for (;;) {
    try {
      writeFileSync(lock, `${Date.now()}:${process.pid}\n`, { flag: 'wx' });
      return () => { try { unlinkSync(lock); } catch { /* 已被清 */ } };
    } catch (err) {
      if (err?.code !== 'EEXIST') return null; // 目录只读等：拿不到锁不硬等
      try {
        const born = Number(readFileSync(lock, 'utf8').split(':')[0]);
        if (Number.isFinite(born) && Date.now() - born > SIGNAL_LOCK_STALE_MS) { unlinkSync(lock); continue; }
      } catch { /* 锁内容读不到按正常争用等待 */ }
      if (Date.now() >= deadline) return null;
      sleepSync(15);
    }
  }
}

/** 读状态：ENOENT → {}（新档可写）；既有档解析失败 → 小睡重读 SIGNAL_PARSE_RETRY 次，仍失败返回 null。 */
function readStateTolerant(file) {
  for (let i = 0; i < SIGNAL_PARSE_RETRY; i += 1) {
    let raw;
    try {
      raw = readFileSync(file, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') return {};
      return null;
    }
    try {
      const st = JSON.parse(raw);
      if (!st || typeof st !== 'object' || Array.isArray(st)) return null;
      return st;
    } catch {
      sleepSync(10);
    }
  }
  return null;
}

/** 原子写：tmp+rename 同卷原子替换。目标正被并发读者打开时 rename 可能被拒（EPERM/EACCES）——短暂退避重试。 */
function atomicWriteState(file, obj) {
  mkdirSync(dirname(file), { recursive: true });
  const body = JSON.stringify(obj, null, 2);
  const tmp = `${file}.apmswap-${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    for (let attempt = 0; ; attempt += 1) {
      writeFileSync(tmp, body, 'utf8');
      try {
        renameSync(tmp, file);
        return;
      } catch (err) {
        if ((err?.code === 'EPERM' || err?.code === 'EACCES') && attempt < 3) {
          sleepSync(15 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
  } finally {
    try { unlinkSync(tmp); } catch { /* 成功 rename 后 tmp 已不存在 */ }
  }
}

/** 读-改-写主入口：只写 mainApis[sessionId] 一槽，保留其余全部键。幂等：provider/model/reasoningEffort/source
 * 四同不落盘不记账——仅强度变化（同 provider/model）也重写（手动改强度与换模型同样要触发 mainAPI 更新）。
 * 槽值 reasoningEffort 仅在事件 data 带非空字符串时写入（可缺省，旧读方不受影响）。 */
function writeLeaderSlot(sessionId, api, ledgerPath) {
  const file = stateFilePath();
  const release = acquireSignalLock(file);
  try {
    const st = readStateTolerant(file);
    if (!st) return false; // 读不可信：放弃本次写入，不清空他槽
    const slots = (st.mainApis && typeof st.mainApis === 'object' && !Array.isArray(st.mainApis))
      ? st.mainApis
      : (st.mainApis = {});
    const prev = slots[sessionId];
    const effort = typeof api.reasoningEffort === 'string' && api.reasoningEffort ? api.reasoningEffort : undefined;
    if (prev && prev.provider === api.provider && prev.model === api.model && prev.reasoningEffort === effort && prev.source === SIGNAL_SOURCE) return false;
    slots[sessionId] = {
      provider: api.provider,
      model: api.model,
      source: SIGNAL_SOURCE,
      reasoningEffort: effort, // undefined＝无强度：显式覆盖旧值（JSON 落盘时省略该键，不残留脏值）
      updatedAt: new Date().toISOString(),
      writerSessionId: sessionId,
    };
    atomicWriteState(file, st);
    signalLedgerAppend(ledgerPath, {
      at: new Date().toISOString(), sessionId, provider: api.provider, model: api.model, source: SIGNAL_SOURCE,
      ...(effort ? { reasoningEffort: effort } : {}),
    });
    return true;
  } catch {
    return false; // 不变式 1 的兜底：任何写异常不外抛
  } finally {
    if (release) release();
  }
}

/** 不变式 2 的判定：只有 delegationDepth===0 且 origin!=='subagent' 的会话才算 leader。 */
function isLeaderSession(header) {
  if (!header || typeof header !== 'object') return false;
  if (header.origin === 'subagent') return false;
  return Number(header.delegationDepth ?? 0) === 0;
}

/** 钩子总闸查询：ctx.get('hooksKillswitch') 服务缺席 → false（fail-open）；主键命中 → true；旧键命中 → WARN＋true。 */
export function isHookDisabled(ctx) {
  let ks;
  try { ks = ctx?.get?.('hooksKillswitch'); } catch { ks = undefined; }
  if (!ks || typeof ks.isDisabled !== 'function') return false;
  try {
    if (ks.isDisabled(KILLSWITCH_KEY) === true) return true;
    if (ks.isDisabled(KILLSWITCH_LEGACY_KEY) === true) {
      console.warn(`[api-master] WARN 钩子总闸旧键 '${KILLSWITCH_LEGACY_KEY}' 已弃用，请改用 '${KILLSWITCH_KEY}'（本次同样停用）`);
      return true;
    }
  } catch { /* 判定器异常：fail-open */ }
  return false;
}

/** 监听器工厂。ctx 只用于首行的钩子总闸查询。 */
function makeSignalListener(ctx, cfg) {
  return (session, event) => {
    try { // 不变式 1：监听器体内永不抛错
      if (isHookDisabled(ctx)) return; // 钩子总闸：命中即直通（不读写状态文件与台账）
      if (!event || event.type !== 'model/selection') return;
      const data = event.data ?? {};
      if (typeof data.provider !== 'string' || data.provider === '') return;
      if (!isLeaderSession(session?.header)) return;
      const sessionId = session?.id;
      if (typeof sessionId !== 'string' || sessionId === '') return;
      writeLeaderSlot(
        sessionId,
        { provider: data.provider, model: typeof data.model === 'string' ? data.model : '', ...(typeof data.reasoningEffort === 'string' ? { reasoningEffort: data.reasoningEffort } : {}) },
        cfg.signalLedgerPath,
      );
    } catch { /* 吞掉一切：不影响本次广播的后续监听者与宿主调用栈 */ }
  };
}

/** 工具执行台账监听器：tool/call → 登记（kind='tool'，arguments 落盘）；tool/result → 退出（isError→tool-error）。
 * 签名同信号 listener (session, event)。体内永不抛。 */
function makeToolLedgerListener(ctx, cfg) {
  return (session, event) => {
    try {
      if (isHookDisabled(ctx)) return;
      if (!event || typeof event.type !== 'string') return;
      const sessionId = typeof session?.id === 'string' && session.id !== '' ? session.id : null;
      if (event.type === 'tool/call') {
        const d = event.data ?? {};
        if (typeof d.callId !== 'string' || d.callId === '') return;
        // 父链直记：广播自带完整 session 对象——header.parentSession 事件源直取最快；
        // 缺席（旧会话头/宿主未填）时回落活表层解析器（②会话表③团队注册表，查询时现取服务）。全程 try/catch，
        // 查不到 → null，工具登记主路径不受影响。
        let toolParent = null;
        try {
          const hp = session?.header?.parentSession;
          toolParent = typeof hp === 'string' && hp !== '' ? hp : parentSessionViaFallback(sessionId);
        } catch { toolParent = null; }
        beginToolComm({ sessionId, callId: d.callId, name: d.name, arguments: d.arguments, parentSession: toolParent });
      } else if (event.type === 'tool/result') {
        const callId = event.data?.message?.source?.callId ?? event.data?.callId;
        if (typeof callId !== 'string' || callId === '') return;
        const isError = event.data?.message?.isError === true;
        endToolComm(callId, { isError, ledgerFile: cfg.ledgerPath || null });
      }
    } catch { /* 吞掉一切：不影响广播后续监听者与宿主调用栈 */ }
  };
}

/** 预设变更监听：宿主在会话中途切换 agent 预设时同步 append('agent-preset/selected') 并广播 session/event
 * （dsh-subagent manager.js、agent-preset-registry 都靠这个事件折叠会话的当前预设）。收到即让核心按新预设名
 * 重算该会话的类型观测，类型标签不必等下一次 LLM 请求。映射表经 reader 现取（每次查最新）。 */
function makePresetSelectionListener(ctx, reader) {
  return (session, event) => {
    try {
      if (!event || event.type !== 'agent-preset/selected') return;
      const sessionId = typeof session?.id === 'string' && session.id !== '' ? session.id : null;
      let map = null;
      try { map = reader && typeof reader.presetTaskMap === 'function' ? (reader.presetTaskMap() ?? null) : null; } catch { map = null; }
      core.notePresetSelected(sessionId, event.data?.agentPreset ?? null, map);
    } catch { /* 吞掉一切：不影响广播后续监听者与宿主调用栈 */ }
  };
}

/** 把预设变更监听挂到应用根（resolveAnchor），失败按 retryMs 重试；返回 cleanup。独立闩。 */
function attachPresetSelectionSubscription(ctx, cfg, reader) {
  const listener = makePresetSelectionListener(ctx, reader);
  let stopped = false;
  let timer = null;
  let ownDispose = null;
  let mine = null;
  const anchorOf = () => { const root = resolveAnchor(ctx); return root && typeof root.on === 'function' ? root : ctx; };
  function install() {
    const anchor = anchorOf();
    if (!anchor || typeof anchor.on !== 'function') return false;
    if (anchor[PRESET_LATCH]) return true;
    let dispose;
    try { dispose = anchor.on('session/event', listener); } catch { return false; }
    ownDispose = typeof dispose === 'function' ? dispose : null;
    mine = dispose ?? true;
    try { anchor[PRESET_LATCH] = mine; } catch { /* 冻结锚点 */ }
    return true;
  }
  function scheduleRetry() {
    if (stopped) return;
    timer = setTimeout(() => { timer = null; if (!stopped && !install()) scheduleRetry(); }, cfg.retryMs);
    timer.unref?.();
  }
  if (!install()) scheduleRetry();
  return () => {
    stopped = true;
    if (timer) { clearTimeout(timer); timer = null; }
    if (ownDispose) { try { ownDispose(); } catch { /* 锚点已卸载 */ } }
    try { const a = anchorOf(); if (a && mine !== null && a[PRESET_LATCH] === mine) delete a[PRESET_LATCH]; } catch { /* 冻结 */ }
  };
}

/** 解析应用根锚点（三级探测）：
 * cordis 4.1.0（DSH 0.2.2）在 Context 构造器上设普通属性 `this.root = self`；
 * cordis 4.2.0（DSH 0.3.0）移除了普通属性 `.root`，改为 `this[Symbol.for('cordis.root')]`（symbols.root），
 * 未声明 inject 时直接读 `ctx.root` 会落入 Proxy get 服务解析并抛 `cannot get property "root" without inject`。
  * 因此按符号键 → 属性 .root → ctx 本体三级顺序探测，每级独立 try/catch，均不抛。 */
export function resolveAnchor(ctx) {
  try { const r = ctx?.[Symbol.for('cordis.root')]; if (r) return r; } catch { /* 符号不可达 */ }
  try { if (ctx?.root) return ctx.root; } catch { /* 读 .root 抛 without inject */ }
  return ctx;
}

/** 把工具台账监听挂到应用根（resolveAnchor），失败按 retryMs 重试；返回 cleanup。独立闩，与信号订阅互不影响。 */
function attachToolLedgerSubscription(ctx, cfg) {
  const listener = makeToolLedgerListener(ctx, cfg);
  let stopped = false;
  let timer = null;
  let ownDispose = null;
  let mine = null;
  const anchorOf = () => { const root = resolveAnchor(ctx); return root && typeof root.on === 'function' ? root : ctx; };
  function install() {
    const anchor = anchorOf();
    if (!anchor || typeof anchor.on !== 'function') return false;
    if (anchor[TOOL_LEDGER_LATCH]) return true;
    let dispose;
    try { dispose = anchor.on('session/event', listener); } catch { return false; }
    ownDispose = typeof dispose === 'function' ? dispose : null;
    mine = dispose ?? true;
    try { anchor[TOOL_LEDGER_LATCH] = mine; } catch { /* 冻结锚点 */ }
    return true;
  }
  function scheduleRetry() {
    if (stopped) return;
    timer = setTimeout(() => { timer = null; if (!stopped && !install()) scheduleRetry(); }, cfg.retryMs);
    timer.unref?.();
  }
  if (!install()) scheduleRetry();
  return () => {
    stopped = true;
    if (timer) { clearTimeout(timer); timer = null; }
    if (ownDispose) { try { ownDispose(); } catch { /* 锚点已卸载 */ } }
    try { const a = anchorOf(); if (a && mine !== null && a[TOOL_LEDGER_LATCH] === mine) delete a[TOOL_LEDGER_LATCH]; } catch { /* 冻结 */ }
  };
}

/** 造 parentOf(sid)（子代理 checkpoint）：经宿主 agents 注册表
 * （ctx.get('agents')，AgentRegistry）查该 session 的 header.parentSession。子代理 Agent 由宿主 ctx.agents.create 建，
 * header.parentSession 指向派它的父；主会话→null。agents 服务缺席/查询抛错→null，永不抛。 */
export function makeParentOf(ctx) {
  return (sid) => {
    try {
      if (typeof sid !== 'string' || sid === '') return null;
      const agents = ctx?.get?.('agents');
      const agent = typeof agents?.get === 'function' ? agents.get(sid) : null;
      const p = agent?.session?.header?.parentSession;
      return typeof p === 'string' && p !== '' ? p : null;
    } catch { return null; }
  };
}

/** 运行时服务取用器（请求态/查询态同款）：返回 (name) => 服务|undefined——**每次调用现查** ctx.get(name)，不预取、
 * 不快照（attach 期服务未就绪，之后照样可见）。cordis 4.1.0 的 ctx.get 取不到只返回 undefined、从不抛；
 * 仍包 try/catch 防个别服务名的 get 抛错。
 * 不走 `ctx[name]` 属性访问——那需要 inject 声明，api-master 保持 inject=[]（见文件头 inject 约束），
 * 属性访问会抛 cannot get property … without inject。 */
export function lazyServiceGetter(ctx) {
  return (name) => {
    try { return typeof ctx?.get === 'function' ? ctx.get(name) : undefined; } catch { return undefined; }
  };
}

/** 造父链活表层解析器。**只查内存活表**——重启前的旧子代理在这里
 * 必然查不到（agents/sessions 两张表重启即空），
 * 那是恢复端持久层 resolveParentChain（active-comm.mjs）的职责；本解析器服务登记热路径与本进程活子代理：
 * ②会话表（sessions.get → sessions.list，查 header.parentSession，查找口径与 hook-core sessionHeaderById 同源）
 * →③团队成员关系（agents.get + agentTeams.tryMembership，root.session.id 优先、root.id 兼容，口径与
 * resolveLeaderSessionIdFresh 同源；该方法自适应探测，不存在即跳过）。各级独立
 * try/catch，任何失败回落下一级，全失败 → null；父＝自身 sid 或空拒收
 * （防自环）。永不抛、纯内存查表。服务经 getService **每次现取**（查询时才取，不持有 attach 期的 ctx 闭包）。
 * @param {object|Function} ctxOrGetService 插件 ctx，或 lazyServiceGetter(ctx) 产物。 */
export function makeParentChainFallback(ctxOrGetService) {
  const getService = typeof ctxOrGetService === 'function' ? ctxOrGetService : lazyServiceGetter(ctxOrGetService);
  return (sid) => {
    if (typeof sid !== 'string' || sid === '') return null;
    // ② 会话表（活表）：sessions.get 直取 → 缺席回落 sessions.list 查找（x.id / x.header.id 双形态）→ header.parentSession
    try {
      const sessions = getService('sessions');
      let header = null;
      try { const s = typeof sessions?.get === 'function' ? sessions.get(sid) : undefined; if (s?.header) header = s.header; } catch { /* 回落 list */ }
      if (!header) {
        try {
          const list = typeof sessions?.list === 'function' ? sessions.list() : undefined;
          if (Array.isArray(list)) {
            const s = list.find((x) => x?.id === sid || x?.header?.id === sid);
            if (s?.header) header = s.header;
          }
        } catch { /* 查不到按缺省 */ }
      }
      const p = header?.parentSession;
      if (typeof p === 'string' && p !== '' && p !== sid) return p;
    } catch { /* 回落 ③ */ }
    // ③ 团队成员关系（活表）：agents.get(sid) → agentTeams.tryMembership(agent) → root.session.id（root.id 兼容）
    // 自适应探测：该方法不存在时 typeof 守卫不命中即跳过，不影响 ② 的结果
    try {
      const agents = getService('agents');
      const teams = getService('agentTeams');
      const agent = typeof agents?.get === 'function' ? agents.get(sid) : null;
      if (agent && teams && typeof teams.tryMembership === 'function') {
        const m = teams.tryMembership(agent);
        const rootId = m?.root?.session?.id ?? m?.root?.id;
        if (typeof rootId === 'string' && rootId !== '' && rootId !== sid) return rootId;
      }
    } catch { /* 回落 null */ }
    return null;
  };
}

/** 把事件订阅挂到应用根（resolveAnchor），失败按 retryMs 节流重试；返回 cleanup（拆自己注册的监听器与闩）。 */
function attachSignalSubscription(ctx, cfg) {
  const listener = makeSignalListener(ctx, cfg);
  let stopped = false;
  let timer = null;
  let ownDispose = null;
  let latchValue = null;

  const anchorOf = () => {
    const root = resolveAnchor(ctx);
    if (root && typeof root.on === 'function') return root;
    return ctx;
  };

  function install() {
    const anchor = anchorOf();
    if (!anchor || typeof anchor.on !== 'function') return false;
    if (anchor[SIGNAL_LATCH]) return true;
    let dispose;
    try {
      dispose = anchor.on('session/event', listener);
    } catch {
      return false;
    }
    ownDispose = typeof dispose === 'function' ? dispose : null;
    const mine = dispose ?? true;
    try {
      anchor[SIGNAL_LATCH] = mine;
      latchValue = mine;
    } catch { /* 同上 */ }
    return true;
  }

  function scheduleRetry() {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = null;
      if (!stopped && !install()) scheduleRetry();
    }, cfg.retryMs);
    timer.unref?.();
  }

  function cleanup() {
    stopped = true;
    if (timer) { clearTimeout(timer); timer = null; }
    if (ownDispose) { try { ownDispose(); } catch { /* 锚点已卸载 */ } }
    const anchor = anchorOf();
    try {
      if (anchor && latchValue !== null && anchor[SIGNAL_LATCH] === latchValue) delete anchor[SIGNAL_LATCH];
    } catch { /* 冻结锚点 */ }
  }

  if (!install()) scheduleRetry();
  return cleanup;
}

/**
 * 创建钩子适配器（不注册任何监听；attach 才挂）。
 * @param {object} deps
 * @param {object} deps.poolStore lib/pool.mjs createPoolStore 产物（get(sessionId)）
 * @param {object} deps.modelPoolStore lib/model-pool.mjs createModelPoolStore 产物（get()）
 * @param {object} [deps.presetTaskMapStore] presetTaskMap 存储产物（get()）；缺省＝空映射
 * @param { => number|null} [deps.nowMinute] 时钟注入（测试用；缺省当前本地分钟）
 * @returns {{ attach(ctx, rawConfig): {dispose, poolsBanner}, detach(), getPoolReader() }}
 */
export function createHookAdapter({ poolStore, modelPoolStore, presetTaskMapStore = null, nowMinute = null } = {}) {
  const reader = {
    sessionAllowSet(sessionId, kind) {
      if (!poolStore || typeof poolStore.get !== 'function') return null;
      return sessionAllowSetOf(poolStore.get(sessionId), kind);
    },
    seatRole(sessionId) {
      // 席位定位覆盖：按会话 id 读 seatRoles { main?, team?, task? }；无覆盖 → null（自动判定）。
      if (!poolStore || typeof poolStore.getSeatRoles !== 'function') return null;
      try { return poolStore.getSeatRoles(sessionId); } catch { return null; }
    },
    modelPool() {
      return modelPoolStore && typeof modelPoolStore.get === 'function' ? modelPoolStore.get() : null;
    },
    presetTaskMap() {
      const v = presetTaskMapStore && typeof presetTaskMapStore.get === 'function' ? presetTaskMapStore.get() : null;
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    },
    nowMinute() {
      return typeof nowMinute === 'function' ? nowMinute() : null;
    },
  };
  setPoolReader(reader); // 核心的 api-pool 消费面由此进程内直读 store（未注入＝fail-open）
  let currentDispose = null;

  /**
 * 把两处监听挂到 ctx；重复 attach 抛错（一个适配器同一时刻只挂一个 ctx）。
 * 返回 { dispose, poolsBanner, legacyWarn }。dispose 幂等。
 */
  function attach(ctx, rawConfig = {}) {
    if (currentDispose) throw new Error('hook adapter already attached');
    const cfg = normalizeConfig(rawConfig);
    for (const k of cfg.legacyWarn) {
      console.warn(`[api-master] WARN 配置键 ${k} 已随 pre-send 合并废除（热加载/跨仓文件契约不再支持），本次忽略`);
    }
    // 池横幅（读 store）：会话池槽位数 / 模型池是否已配置
    let sessionCount = 0;
    try { sessionCount = poolStore?.snapshot ? Object.keys(poolStore.snapshot() ?? {}).length : 0; } catch { sessionCount = 0; }
    const modelPoolConfigured = !!(modelPoolStore && typeof modelPoolStore.get === 'function' && modelPoolStore.get());
    const poolsBanner = logPoolsBanner({ sessionCount, modelPoolConfigured });

    const cleanups = [];
    // 一、llm/stream（换路由，水落石出在核心）。handler 分支（顺序即优先级）：
    // 1. 钩子总闸命中 → 直通 next()，不写任何状态；
    // 2. purpose===RETRY_PURPOSE → 直通 next()（防递归）；
    // 3. 其余 → 构造 rt 适配对象调核心 intercept；核心重定向时经 adaptedNext 自调 ctx.get('llm').stream（带标记）。
    const onStream = (options, next) => {
      if (isHookDisabled(ctx)) return next();
      if (options?.purpose === RETRY_PURPOSE) return next();
      // 子代理 checkpoint：登记时记父会话（makeParentOf 经宿主
      // agents 注册表查 header.parentSession）。重启后子代理 Agent 不可重建（agents.resume 返回空），断点续传改为
      // followup 父 + 附子代理最后 llm payload 作 checkpoint，父从中断点续跑。
      const rt = { ctx, parentOf: makeParentOf(ctx) };
      const adaptedNext = makeNextAdapter(ctx, options, next);
      return bridgedStream(core.intercept(options, adaptedNext, rt, options?.signal, cfg.ledgerPath ? { ledgerFile: cfg.ledgerPath } : {}));
    };
    const offStream = ctx.on('llm/stream', onStream);
    cleanups.push(() => { try { typeof offStream === 'function' ? offStream() : undefined; } catch { /* 已卸载 */ } });
    // 二、session/event（切换信号 → mainApis 分槽）：挂 ctx.root；挂载失败按 retryMs 节流重试。
    cleanups.push(attachSignalSubscription(ctx, cfg));
    // 二之一、父链活表层解析器注入：登记端（hook-core intercept）与恢复端
    // （lib/index.js kickRecoveredSessions）同进程共享模块级注册表——attach 即注入，dispose 即出清（不留死 ctx 引用）。
    // 解析器不持有任何服务：每次被调才经 lazyServiceGetter(ctx) 现取（attach 期未就绪的服务，之后查询照样可见）。
    setParentChainResolver(makeParentChainFallback(lazyServiceGetter(ctx)));
    cleanups.push(() => { setParentChainResolver(null); });
    // 二之二、工具执行台账（工具恢复）：
    // tool/call（执行前持久化）→ beginToolComm；tool/result（执行后）→ endToolComm。
    // 独立 listener，不碰信号 listener 的闩与逻辑。挂载失败按 retryMs 重试（与信号订阅同形态）。
    cleanups.push(attachToolLedgerSubscription(ctx, cfg));
    // 二之三、预设变更（agent-preset/selected → 类型观测即时重算）：其他插件/用户中途切换会话预设时，
    // 类型标签跟上，不等下一次 LLM 请求。独立 listener、独立闩，同形态重试。
    cleanups.push(attachPresetSelectionSubscription(ctx, cfg, reader));
    // 三、dispose：经 ctx.effect 交给宿主在插件禁用/卸载时调用（硬约束：插件禁用即钩子零生效）。
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      for (const c of cleanups.reverse()) { try { c(); } catch { /* 清理失败不放大 */ } }
      currentDispose = null;
    };
    try {
      if (typeof ctx?.effect === 'function') ctx.effect(() => dispose);
      else if (typeof ctx?.on === 'function') ctx.on('dispose', dispose);
    } catch { /* 清理注册失败不影响主体 */ }
    currentDispose = dispose;
    return { dispose, poolsBanner, legacyWarn: cfg.legacyWarn };
  }

  /** 主动卸载（等价于 dispose；未 attach 时无操作）。 */
  function detach() { if (currentDispose) currentDispose(); }

  return { attach, detach, getPoolReader: () => reader };
}

/** 核心模块命名空间（测试/诊断直用；静态 import 后与适配器同一 ESM 实例）。 */
export { core };
