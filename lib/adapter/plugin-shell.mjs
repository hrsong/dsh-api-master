/**
 * src/plugin.mjs — llm-pre-send 插件壳（v4.24.0-dev，2026-11-22，feat/killswitch-wiring）
 *
 * 形态：独立 cordis 插件三件套（name / inject / apply；v4.23.0 起为单插件发布形态——原独立包
 * packages/model-switch-signal/ 已整体并入本文件并删除）。职责边界：壳只做三件事——①把宿主
 * `llm/stream` waterfall 桥接到核心 src/hook-core.mjs 的 `intercept(options, next, rt, signal, opts)`
 * （核心零改动）；②核心模块按 mtime 热加载（宿主对插件本身不热载，核心文件可独立热更新）；③订阅
 * `session/event` 的 `model/selection`，把 leader 切换实时镜像进共享状态文件 mainApis 分槽。一切
 * 排队/重试/换路由决策仍在核心。
 *
 * 可行性依据 docs/design/PLUGIN_REROUTE_FEASIBILITY.md（钉死三事实）＋本单动笔前亲验三事实：
 *   F1 waterfall 的 next 是无参闭包、第二次调用抛 "next() called multiple times"
 *      （$AI\cordis\lib\index.js:910-914）；dsh-llm 的内层闭包 `() => this.adapterStream(options,
 *      prepared)` 捕获 waterfall 入口的原 options、忽略一切传参（$AI\dsh-llm\lib\index.js:2413-2415）。
 *   F2 宿主消费方拿到 llm.stream() 返回值后不 await、直接 `for await (const chunk of stream)` 迭代
 *      （$AI\dsh-agent-loop\lib\index.js:877-881）——监听器必须同步返回 async iterable，不能返回
 *      Promise；而核心 intercept 是 async 函数，故壳用 async generator 桥接（yield* await，见
 *      bridgedStream）。
 *   F3 核心对 next 的既有用法（src/hook-core.mjs 亲读核对，本单不改核心）：
 *      · confirmSend 内部超时/失败重发会再次 `next(payload)`（:1561、:1580，队内五发默认 3 次、
 *        大循环 Infinity 次）——next 被多次调用；
 *      · handleDisallowed 对每个候选 API 先 adaptForApi 改写 provider/model 再 `next(ready)`
 *        （:1841、:1867）——多次调用且每次传参路由可能不同（第 1 次就可能是改写后的）；
 *      · 队内直透五发（:2054）与 abortExit/passNative 放行（:543-546、:1817-1821）传原 payload。
 *      这与 F1 的「next 只能调一次且传参被丢弃」直接冲突——桥接规则见 makeNextAdapter。
 *
 * 防重入：purpose 标记（官方先例 dsh-experimental-auto-review 的 purpose:'auto-review' 自调旁路，
 * 可行性报告 §4）。本壳自调 ctx.llm.stream 时统一带 purpose=RETRY_PURPOSE，handler 开头对它直通
 * next()——自调请求不再进核心，递归在第一跳即被截断。
 *
 * 紧急停用：不在此重复实现——核心 intercept 入口第一判已有（env LLM_PRE_SEND_DISABLE=1 或标志文件
 * ~/.dsh_llm_pre_send_disable，src/hook-core.mjs:1965-1974），透传：命中时核心调 next(payload)
 * （路由未改写）→ 适配器走真 next() 直通原生流，零状态读写。
 *
 * 钩子总闸（v4.24.0-dev，feat/killswitch-wiring）：另一个插件 @local/dsh-hooks-killswitch 以 cordis 服务
 * `hooksKillswitch` 提供只读判定器 isDisabled(name)（事实源＝环境变量 DSH_HOOKS_DISABLE 或 <home>/.dsh 下的
 * 标记文件；缓慢缓存、永不抛错）。本壳在两处入口第一行各问它一句「本插件是否被停用」，命中即直通：
 *   · llm/stream handler → return next()（位于 purpose 直通与核心加载之前）；
 *   · session/event 监听器 → return（位于事件类型判定与分槽写入之前）。
 * 命中的代价为零：不 stat 核心、不 import 核心、不读写状态文件与台账。
 * 写法约束（cordis 事实，出处 dsh-hooks-killswitch/README.md「接入约定」节）：本机 cordis 的 inject 只有
 * 「必需依赖」两种写法（名字数组 / name→config 映射），没有 { optional: [...] } 形态；不声明 inject 就直接
 * 读 ctx.hooksKillswitch 会抛 cannot get property "hooksKillswitch" without inject（cordis\lib\index.js:1257）。
 * 免注入读服务只能用 ctx.get(name)——官方注释原文 "Read a service from the store without the inject
 * requirement"（cordis\lib\index.js:1347）。故接入行写成 ctx.get?.('hooksKillswitch')?.isDisabled(...)：
 * 可选链使「总闸插件未安装/被卸载」时得到 undefined，判定为「未停用」＝fail-open，钩子照常工作（总闸自身的
 * 故障不得把全部钩子一起停掉）。与既有紧急停用（核心入口 LLM_PRE_SEND_DISABLE／标志文件，见上一段）层次不同、
 * 互不替代：总闸停的是「壳进不进核心」，紧急停用停的是「核心放不放行」；两道任一命中即直通原生流。
 *
 * 事件订阅（v4.23.0-dev，feat/integrate-signal）：原独立包 packages/model-switch-signal/（cordis 插件
 * `name='model-switch-signal'`、`inject=['sessions']`）整体并入本壳，单插件发布——apply 内除 llm/stream
 * 监听外，再向 `ctx.root.on('session/event')` 注册一个监听器，把 leader 会话的 `model/selection` 同步镜像
 * 进共享状态文件 `mainApis[sessionId]`（source='model-selection-event'），不再等 LLM 调用。原实现与三条
 * 不变式（监听器体内永不抛错／只由 leader 写分槽／绝不 append 会话日志）逐字保留，证据链见原
 * lib/index.js 头注（宿主同步广播 dsh-agent\lib/index.js:196-198、dsh-session\lib\index.js:1589-1608；
 * 未打 scope 标签的监听者全局接收 dsh-scope\lib\index.js:327-337 → 挂 ctx.root）。两处监听互不依赖：
 * 订阅失败只按节流重试（retryMs），不影响 llm/stream 换路由；`Symbol.for` 闩（原键）防应用重载叠挂。
 *
 * 配置（apply 第二参，项目惯例 normalizeConfig；环境变量口径与现役核心一致——状态文件仍走
 * LLM_PRE_SEND_STATE_FILE / LLM_PRE_SEND_REGISTRY_FILE / LLM_PRE_SEND_LIMITS_FILE，壳不新增）：
 *   · corePath         —— 核心文件路径（默认 ./hook-core.mjs 相对本文件；profile 以 file: 硬链接挂载时
 *                         相对路径会指向 profile 内部，需显式指回仓库真身，同 model-switch-signal 的
 *                         ledgerPath 坑，见其原 lib/index.js:35-38 注释）；
 *   · ledgerPath       —— 透传为核心 opts.ledgerFile（核心台账；空＝核心默认 state/evidence/llm-pre-send.jsonl）；
 *   · signalLedgerPath —— 事件订阅台账（空＝<repo>/state/evidence/model-switch-signal.jsonl，路径口径同
 *                         corePath：相对本文件解析，file: 挂载时须显式指回仓库）；
 *   · retryMs          —— session/event 挂载失败的重试间隔毫秒（默认 30000，≥1 才生效）；
 *   · poolsPath        —— api-master 池文件路径（钩子侧读取面 src/api-pool.mjs 第①级；与 api-master
 *                         config.statePath 必须指向同一文件。空白＝未配，继续按 env→state 目录→默认解析）；
 *   · apiMasterStateDir —— api-master 的 state 目录（第③级兜底素材：读 <dir>/api_master_pools.json；
 *                         profile 把 statePath 落在专属目录时的免重复配置口）。
 */
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';

// api-pool.mjs（池读取面）按需动态 import（不在顶层静态 import）：壳的既有契约是「plugin.mjs 可单文件
// 复制到他处加载」（tests/plugin-shell.test.mjs ②b/②c/⑥ 形态），顶层静态 import 会在缺旁文件的
// 目录直接 ERR_MODULE_NOT_FOUND。与 hook-core.mjs:377 同一模块 URL（无 query）→ 同一 ESM 实例，
// 此处注入的路径对核心热重载后的副本同样可见。import 失败（旁文件缺失）＝路径注入缺席，核心侧回落默认解析。
const POOLS_MODULE_URL = new URL('./api-pool.mjs', import.meta.url).href;

export const name = 'llm-pre-send';
export const inject = ['llm']; // 换路由依赖 ctx.llm.stream 自调（可行性报告 §4）；sessions/agents/agentTeams
                               // 经 rt.ctx.get 运行时探测，核心自带不可达回落（resolveIdentity 等），不作硬依赖。

/** 自家重发自调标记：handler 见它即直通 next()（防递归）；语义＝「本壳发起的改路由重发」。 */
export const RETRY_PURPOSE = 'llm-pre-send-retry';

// —— 热加载核心（模块级缓存 + mtime bust）——
// 宿主对插件文件本身不热载；核心文件（hook-core.mjs）独立更新时按 mtime 重新动态 import：
// URL 加 ?v=<mtimeMs> query 绕过 ESM 模块映射缓存（同 URL 只加载一次，mtime 不变时零重复加载开销）。
// 每次请求入口 statSync 一次；mtime 变化 → 触发重载。同步约束（F2）下重载语义如实声明：
//   · 触发重载的当次请求仍用旧模块（handler 必须同步返回流，异步 import 当次来不及）；
//   · 重载完成后（下一请求起）用新模块；测试/部署可 await loadCore() 消除该窗口。
// 已知代价：核心模块级状态（runningLoops 单飞门、noticeDedup 去重表、lastFailureByApi 标注表）随
// 换版本重置——热更新视同「换了一个全新钩子实现」，与宿主重启进程后的空状态同级，不迁移。
// import 失败（文件删除/语法错误）：按「钩子缺失退回原生」处理（handler return next()），console.warn
// 一次并以 mtime 节流——同一 mtime 只 warn 一次、不再重试 import；文件修好 mtime 必变，自动恢复。
const coreState = { mtimeMs: -1, mod: null, lastWarnMtime: null };
let coreUrl = new URL('./hook-core.mjs', import.meta.url).href;
let coreFile = fileURLToPath(coreUrl);

/** 动态加载/重载核心。返回当前核心模块命名空间（失败返回 null＝钩子缺失）。可反复调用，幂等按 mtime。 */
export async function loadCore() {
  let mtimeMs = 0;
  try { mtimeMs = statSync(coreFile).mtimeMs; } catch { return coreState.mod; } // stat 失败（文件被删等）：维持现状
  if (coreState.mtimeMs === mtimeMs) return coreState.mod; // 版本未变（含失败态：同 mtime 不重试不再 warn）
  try {
    const mod = await import(`${coreUrl}?v=${mtimeMs}`);
    coreState.mtimeMs = mtimeMs;
    coreState.mod = mod;
  } catch (err) {
    coreState.mtimeMs = mtimeMs; // 记版本：同 mtime 不再重试；文件修好 mtime 变即自动恢复
    coreState.mod = null;
    if (coreState.lastWarnMtime !== mtimeMs) {
      coreState.lastWarnMtime = mtimeMs;
      console.warn(`[llm-pre-send:plugin] 核心模块加载失败（${coreFile}?v=${mtimeMs}）：${err?.message ?? err}——按钩子缺失退回原生流`);
    }
  }
  return coreState.mod;
}

/** handler 同步路径的快照：mtime 未变→缓存模块；变了→后台重载（void，不 await），本次仍用旧模块。 */
function currentCore() {
  let mtimeMs = 0;
  try { mtimeMs = statSync(coreFile).mtimeMs; } catch { return coreState.mod; }
  if (mtimeMs !== coreState.mtimeMs) void loadCore();
  return coreState.mod;
}

/** 最近一次 apply 的池横幅 Promise（resolve 为 {path,exists,lines} 或 null＝注入缺席）；测试/部署可 await。 */
export let poolsBannerReady = Promise.resolve(null);

// —— next 适配器：本壳的核心职责（任务书指定的桥接层，核心零改动）——
//
// 要桥接的语义冲突（F1 × F3）：核心把 next 当「活文件注入点的发送函数」用——可多次调用、传参即
// 实际发送的 payload（provider/model 已被 adaptForApi 改写）；waterfall 的 next 是无参一次性闭包——
// 只能调一次、传参被内层闭包丢弃（发出去的永远是 waterfall 入口的原 options 路由）。
//
// 适配规则（makeNextAdapter）：
//   · 「路由未改写」的发送（payload 与原 options 同对象，或 provider/model 一致）且真 next 尚未用过
//     → 调真 next()：内层闭包发的就是同一请求，语义与核心预期一致（队内直透五发首 发、辅助请求/
//     身份 unknown/紧急停用的直通、abortExit 放行，都落在这里）；真 next 只此一次（F1 二次抛错）。
//   · 其余一切发送——包括第 1 次调用但路由已被改写的（handleDisallowed 首候选≠原路由，如 R1 用
//     model.current() 覆盖后的 mainAPI），以及真 next 用掉后的第 N 次（confirmSend 内部重发、五发
//     2-5 发、大循环逐 API）→ ctx.llm.stream({ ...payload, purpose: RETRY_PURPOSE })：
//     展开成新对象绕开原 options 的深度冻结（可行性报告 §1 冻结边界），带自家 purpose 使再入
//     waterfall 时 handler 直通（防递归）；返回值即替换流（可行性报告路线 B）。
//   · 为什么不能纯按「次数」分流（第 1 次真 next、第 N 次 llm.stream）：若第 1 次调用的 payload 已
//     被核心改写路由，真 next 的内层闭包会把它丢弃、发给原路由——核心以为在试新 API、实际烧旧路由，
//     队列语义整体崩坏。故必须按「路由是否改写」分流；任务书的「第 1 次真 next」在全部直通路径上
//     依然成立（直通路径传的必是原 payload）。
/**
 * 构造发给核心的 next 适配函数。参数：ctx（插件上下文，取 ctx.llm.stream）、options（waterfall
 * 入口的原请求对象，冻结）、next（waterfall 的真 next，无参一次性闭包）。返回函数 (payload) => 流。
 */
export function makeNextAdapter(ctx, options, next) {
  let nativeUsed = false;
  const sameRoute = (p) => p === options
    || (p?.provider === options?.provider && p?.model === options?.model);
  return function adaptedNext(payload) {
    const p = payload ?? options; // 核心个别调用不传参（理论不存在，防御）
    if (!nativeUsed && sameRoute(p)) {
      nativeUsed = true;
      return next(); // 不带参：cordis next 忽略传参（F1），显式空调用表明「透传原请求」
    }
    return ctx.llm.stream({ ...p, purpose: RETRY_PURPOSE }); // 展开新对象＋防重入标记（F3 改写路由/第 N 次）
  };
}

/** Promise<stream> → async iterable（F2：宿主不 await、直接 for await 迭代 waterfall 返回值）。
 *  核心 intercept 是 async 函数，handler 不能把它的 Promise 直接交回 waterfall——包成 async
 *  generator，宿主首次迭代时才驱动核心逻辑（时序与活文件注入点等价：宿主拿到流即开始消费）。
 *  核心返回 undefined（passNative 的 next 异常回落，核心注释判宿主形态不可达）→ 空流收尾；
 *  非流非空值（非流式整包形态）→ 原样单块透传（与活文件「原样返回」最接近，不新增差异）。 */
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
  const corePath = typeof r.corePath === 'string' && r.corePath.trim() !== ''
    ? resolve(r.corePath.trim())
    : null;
  const ledgerPath = typeof r.ledgerPath === 'string' && r.ledgerPath.trim() !== ''
    ? r.ledgerPath.trim()
    : null;
  const signalLedgerPath = typeof r.signalLedgerPath === 'string' && r.signalLedgerPath.trim() !== ''
    ? resolve(r.signalLedgerPath.trim())
    : DEFAULT_SIGNAL_LEDGER;
  const retryMs = Number.isFinite(r.retryMs) && r.retryMs >= 1 ? r.retryMs : SIGNAL_RETRY_MS_DEFAULT;
  const strOrNull = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);
  const poolsPath = strOrNull(r.poolsPath);
  const apiMasterStateDir = strOrNull(r.apiMasterStateDir);
  return { corePath, ledgerPath, signalLedgerPath, retryMs, poolsPath, apiMasterStateDir };
}

// —— 事件订阅：model/selection → mainApis 分槽（原 packages/model-switch-signal/lib/index.js 整体并入）——
// 用户裁决（2026-11-22）：「B 独立插件（稳）」；原话「不管是 leader 还是子代理，都需要能够收到信号，
// 也就是说，需要一个插件，只要切换了api，就必须触发mainAPI更新，而不是等到LLM调用」。并入后订阅语义
// 不变，变化只在宿主形态：由独立插件改为本壳同一 fiber（单插件发布）。事实链（原头注保留）：
//   - 宿主在点选模型同一调用栈同步 append('model/selection')（dsh-agent\lib\index.js:196-198）并同步
//     广播 session/event（dsh-session\lib\index.js:1589-1608），无需等 LLM 调用；
//   - 未打 scope 标签的监听者全局接收（dsh-scope\lib\index.js:327-337）→ 挂 ctx.root（应用根）。
// 写侧规则（不变式 2）：只对 session.header.delegationDepth===0 && origin!=='subagent' 的会话写
// mainApis[session.id]；子代理的 model/selection（含核心 writeBackSelection 写回产生的同型事件）不得
// 覆写 leader 分槽。
// 三条不变式（源出 docs/design/MODEL_SWITCH_SIGNAL.md 7.2，随实现固化，后续改动不得破坏）：
//   1) 监听器体内永不抛错——宿主对监听者异常只记 warn 后吞掉（dsh-session\lib\index.js:1231-1240），
//      抛错＝本次写入之后的分支全部跳过＝漏更新；
//   2) 分槽只由 leader 会话的切换写（见上）；
//   3) 事件通道只写状态文件与自家台账，绝不向会话日志 append 任何事件（本插件对会话对象只读）。
const SIGNAL_SOURCE = 'model-selection-event';
const SIGNAL_RETRY_MS_DEFAULT = 30_000; // root 挂载失败的节流重试间隔（失败后 N 秒再试，而非每请求重试）
const SIGNAL_LOCK_WAIT_MS = 1_500;      // 抢锁预算：超时退化为「仅原子替换」（保结构、可能丢更新，与核心通道现状同级）
const SIGNAL_LOCK_STALE_MS = 10_000;    // 陈锁判定：写者崩溃遗留的锁超过此时长即可清除重抢
const SIGNAL_PARSE_RETRY = 3;           // 状态读失败重试次数（防与核心 writeFileSync 通道交错时读到半截内容）
/** 跨模块实例闩（Symbol.for 全局可见，沿用原键）：插件重载后新实例借它识别「旧实例的监听器仍在 root 上」，
 *  不叠挂（root 上的监听器随进程存活，不随本插件 fiber 回收）。 */
const SIGNAL_LATCH = Symbol.for('model-switch-signal.listener');
/** 台账默认路径＝<repo>/state/evidence/model-switch-signal.jsonl（相对本文件解析，口径同 corePath：
 *  经 profile 以 file: 依赖挂载后相对路径会指向 profile 内部，故 profile 挂载须显式传 signalLedgerPath）。 */
const DEFAULT_SIGNAL_LEDGER = resolve(
  dirname(fileURLToPath(import.meta.url)), '..', 'state', 'evidence', 'model-switch-signal.jsonl',
);

/** 状态文件路径：与核心 statePathOf 同口径（LLM_PRE_SEND_STATE_FILE 环境变量优先、非空白即用 trim），
 *  否则 ~/.dsh_rule_hook_state.json；按写入时刻求值（测试可在任意时点注入临时路径）。 */
function stateFilePath() {
  const byEnv = process.env.LLM_PRE_SEND_STATE_FILE;
  if (typeof byEnv === 'string' && byEnv.trim() !== '') return byEnv.trim();
  return resolve(homedir(), '.dsh_rule_hook_state.json');
}

/** 同步小睡（监听器是同步调用，锁等待不能用 async）：Node 主线程允许 Atomics.wait。 */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function signalLedgerAppend(file, record) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
  } catch { /* 台账失败不影响主功能（同原插件 ledgerAppend 口径） */ }
}

/** 简单文件锁（<state>.lock，独占创建）。只约束本插件自身并发写（同进程多实例/多事件重入）；
 *  核心通道不抢此锁——跨写者极端交错下最坏丢一次更新（last-writer-wins），结构完整性由原子替换保证。
 *  返回 release 函数；抢不到（超时/不可写）返回 null，调用方退化为无锁原子写。 */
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

/** 读状态：ENOENT → {}（新档可写）；既有档解析失败 → 小睡重读 SIGNAL_PARSE_RETRY 次（核心 writeFileSync
 *  非原子，可能读到半截），仍失败返回 null（调用方放弃本次写入——宁可不写也不把坏档当 {} 清空他槽，
 *  此点比核心 readJson 的「坏档回 {}」更保守）；根非对象（数组/原始值）同样返回 null 不动笔。 */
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

/** 原子写：tmp+rename 同卷原子替换（Windows 上 libuv rename 走 MoveFileExW(REPLACE_EXISTING)）。
 *  目标正被并发读者打开时 rename 可能被拒（EPERM/EACCES）——短暂退避重试；重试穷尽则放弃本次写入
 *  （漏一次更新由下一事件/核心 payload 自愈），不做非原子直写。格式与核心 writeJson 逐字一致：
 *  JSON.stringify(obj, null, 2)，无尾换行。 */
function atomicWriteState(file, obj) {
  mkdirSync(dirname(file), { recursive: true });
  const body = JSON.stringify(obj, null, 2);
  const tmp = `${file}.lpsswap-${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`;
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

/** 读-改-写主入口：只写 mainApis[sessionId] 一槽，保留其余全部键（核心维护的其它分槽、旧单键 mainApi、
 *  未知键）。幂等口径对齐核心 writeLeaderMainApi：provider/model/source 三同不落盘不记账。
 *  每次实际落盘后向台账追加一行 {at,sessionId,provider,model,source}（只追加）。 */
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
    if (prev && prev.provider === api.provider && prev.model === api.model && prev.source === SIGNAL_SOURCE) return false;
    slots[sessionId] = {
      provider: api.provider,
      model: api.model,
      source: SIGNAL_SOURCE,
      updatedAt: new Date().toISOString(),
      writerSessionId: sessionId, // 写者即切换发生的 leader 会话自身（与核心 writeLeaderMainApi 的 identity.sessionId 语义一致）
    };
    atomicWriteState(file, st);
    signalLedgerAppend(ledgerPath, {
      at: new Date().toISOString(), sessionId, provider: api.provider, model: api.model, source: SIGNAL_SOURCE,
    });
    return true;
  } catch {
    return false; // 不变式 1 的兜底：任何写异常不外抛
  } finally {
    if (release) release();
  }
}

/** 不变式 2 的判定：只有 delegationDepth===0 且 origin!=='subagent' 的会话才算 leader。
 *  delegationDepth 缺失按 0（宿主 store 构造 header 时该键可选）；非数值（含 NaN）一律按非 leader 处理
 *  （宁漏写不误写，漏写由核心 payload 路径自愈）。 */
function isLeaderSession(header) {
  if (!header || typeof header !== 'object') return false;
  if (header.origin === 'subagent') return false;
  return Number(header.delegationDepth ?? 0) === 0;
}

/** 监听器工厂。ctx 只用于首行的钩子总闸查询（ctx.get('hooksKillswitch')）——查询必须拿到插件上下文，
 *  故与 cfg 一并传入（v4.24.0 起；此前只需 cfg）。 */
function makeSignalListener(ctx, cfg) {
  return (session, event) => {
    try { // 不变式 1：监听器体内永不抛错
      if (ctx.get?.('hooksKillswitch')?.isDisabled('llm-pre-send')) return; // 钩子总闸：命中即直通（不读写状态文件与台账）
      if (!event || event.type !== 'model/selection') return; // 其它事件一律忽略（含 request/header 等）
      const data = event.data ?? {};
      if (typeof data.provider !== 'string' || data.provider === '') return; // 数据不完整：不当真、不抛错
      if (!isLeaderSession(session?.header)) return; // 子代理的切换/写回不写 leader 分槽
      const sessionId = session?.id;
      if (typeof sessionId !== 'string' || sessionId === '') return; // 事件无会话字段，会话身份只从第一参取
      writeLeaderSlot(
        sessionId,
        { provider: data.provider, model: typeof data.model === 'string' ? data.model : '' },
        cfg.signalLedgerPath,
      );
      // reasoningEffort 刻意丢弃：mainAPI 只关心路由（宿主仅改 effort 也发同型事件，此处置为幂等）。
    } catch { /* 吞掉一切：不影响本次广播的后续监听者与宿主调用栈 */ }
  };
}

/** 把事件订阅挂到应用根（ctx.root），失败按 retryMs 节流重试；ctx 卸载时只拆自己注册的监听器与闩。
 *  与 llm/stream 监听并列、互不依赖：本函数内部全程吞错，绝不让 apply 抛错。 */
function attachSignalSubscription(ctx, cfg) {
  const listener = makeSignalListener(ctx, cfg);
  let stopped = false;
  let timer = null;
  let ownDispose = null;
  let latchValue = null; // 本实例写进锚点的闩值（没写成为 null），清理只删自己的

  const anchorOf = () => {
    const root = ctx?.root;
    if (root && typeof root.on === 'function') return root; // 首选应用根：未打 scope 标签的全局接收点
    return ctx; // 回落插件自身 ctx：base 层插件 ctx 同样未打标签（先例 dsh-session-persistence-jsonl:421）
  };

  function install() {
    const anchor = anchorOf();
    if (!anchor || typeof anchor.on !== 'function') return false;
    if (anchor[SIGNAL_LATCH]) return true; // 旧模块实例的监听器仍在锚点上：闩住不叠挂
    let dispose;
    try {
      dispose = anchor.on('session/event', listener); // cordis ctx.on 返回反注册函数（cordis\lib\index.js:940-958）
    } catch {
      return false; // INACTIVE_EFFECT / root experimental 冻结：交给节流重试
    }
    ownDispose = typeof dispose === 'function' ? dispose : null;
    const mine = dispose ?? true;
    try {
      anchor[SIGNAL_LATCH] = mine; // root 被冻结时仅失防叠挂，不影响已注册成功的监听器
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
    timer.unref?.(); // 不阻止进程退出
  }

  function cleanup() {
    stopped = true;
    if (timer) { clearTimeout(timer); timer = null; }
    if (ownDispose) { try { ownDispose(); } catch { /* 锚点已卸载 */ } } // 只拆自己注册的监听器
    const anchor = anchorOf();
    try {
      if (anchor && latchValue !== null && anchor[SIGNAL_LATCH] === latchValue) delete anchor[SIGNAL_LATCH];
    } catch { /* 冻结锚点 */ }
  }

  if (!install()) scheduleRetry(); // 挂载失败→节流重试，而非每请求重试
  try {
    if (typeof ctx?.effect === 'function') ctx.effect(() => cleanup); // ctx 卸载时移除锚点上的监听器与闩
    else if (typeof ctx?.on === 'function') ctx.on('dispose', cleanup); // 无 effect 面时的兜底
  } catch { /* 清理注册失败不影响主功能 */ }
}

/**
 * 插件入口：注册两处监听（v4.23.0 起并列、互不依赖）。
 *   一、llm/stream（换路由，水落石出在核心）。handler 分支（顺序即优先级）：
 *     1. 钩子总闸命中（ctx.get('hooksKillswitch').isDisabled('llm-pre-send')===true）→ 直通 next()，
 *        不 stat／不 import 核心、不写任何状态（v4.24.0；服务缺失时为 undefined，本条不成立，照常往下走）；
 *     2. purpose===RETRY_PURPOSE → 直通 next()（防递归，官方 auto-review 同型先例）；
 *     3. 核心缺失（热加载失败/尚未就绪）→ 直通 next()（钩子缺失退回原生）；
 *     4. 其余 → 构造 rt 适配对象（核心只用 rt.ctx 与 rt.ctx.get('agents'/'sessions'/'agentTeams')，
 *        见 resolveIdentity/resolveSession/sessionModelCurrentOf/writeBackSelection；ctx 即插件上下文，
 *        ctx.get 按名取服务，mock/生产同形），调核心 intercept；intercept 内部重定向时经 adaptedNext
 *        自调 ctx.llm.stream（带标记）——核心完全不知晓 waterfall 存在。
 *   二、session/event（切换信号 → mainApis 分槽，见上方事件订阅块）：挂 ctx.root；挂载失败按 retryMs
 *      节流重试，监听器体内永不抛错，ctx 卸载时经 effect 清理。两处监听分属两条链路，任一故障不拖累另一条。
 *      监听器首语句同样是总闸查询（v4.24.0）：命中即 return，不写状态文件、不写台账。
 */
export function apply(ctx, rawConfig = {}) {
  const cfg = normalizeConfig(rawConfig);
  if (cfg.corePath) {
    coreUrl = pathToFileURL(cfg.corePath).href;
    coreFile = cfg.corePath;
  }
  // api-master 池文件路径注入（第①③级）＋启动横幅：`[api-pool] pools=<path> exists=<bool>`，
  // 文件不存在时 WARN 明示 fail-open（契约修正 2026-11-30：钩子与面板必须读同一文件）。
  // 异步落地（旁文件缺失＝非部署形态，静默 resolve null、不额外 warn——真实 file: 整包挂载旁文件恒在，
  // 且核心侧 hook-core.mjs 静态 import 同文件失败会由核心既有加载节流 warn 覆盖诊断）。
  poolsBannerReady = import(POOLS_MODULE_URL).then((mod) => {
    mod.configurePoolsPath({ poolsPath: cfg.poolsPath, stateDir: cfg.apiMasterStateDir });
    return mod.logPoolsPathBanner();
  }).catch(() => null);
  void loadCore(); // 预加载：apply 即拉起核心，让首个请求就有同步可用的模块（消除首请求的空窗）
  ctx.on('llm/stream', (options, next) => {
    if (ctx.get?.('hooksKillswitch')?.isDisabled('llm-pre-send')) return next(); // 钩子总闸：命中即直通原生流（不加载核心、不写状态）
    if (options?.purpose === RETRY_PURPOSE) return next(); // 自调重发：直通，不进核心
    const core = currentCore(); // 每请求 stat；mtime 变了后台重载（本次用旧模块）
    if (!core || typeof core.intercept !== 'function') return next(); // 钩子缺失：退回原生
    const rt = { ctx };
    const adaptedNext = makeNextAdapter(ctx, options, next);
    return bridgedStream(core.intercept(options, adaptedNext, rt, options?.signal, cfg.ledgerPath ? { ledgerFile: cfg.ledgerPath } : {}));
  });
  attachSignalSubscription(ctx, cfg); // 事件订阅（原 model-switch-signal；内部全程吞错，不影响上面的监听）
}
