/**
 * dsh-api-master — DSH 宿主插件：全局模型池 + 每对话 API 权限池 + LLM 请求前置钩子
 *
 * Copyright (c) 2026 hrsong
 * SPDX-License-Identifier: MIT
 * License text: see LICENSE in the package root.
 */
/**
 * lib/adapter/hook-core.mjs — LLM 请求前置钩子核心（api-master 适配层）。
 *
 * 职责：拦截宿主 llm/stream 请求，按身份（lead/teammate/subagent/unknown）编排 API 队列；
 * 主对话（leader）队列只含当前 mainAPI，子代理/队友队列＝leader 分槽 mainAPI＋允许清单＋全局池候选；
 * 不可用时进入无轮次上限的重试循环（出口只有成功返回与 abort 放行原生流两个）。
 *
 * 核心不变量：
  * - 无轮次上限：大循环不设轮数/总时长上限；唯一的提前退出是 signal 中止——abort 走 abortExit：
 *   台账落一行 event=aborted 后原样 return next(payload)，由宿主在已中止信号上产出 finish{kind:'aborted'}
 *   自然闭环（不向 agent-loop 抛自定义错误——宿主注入点吞错会产生重复请求）。
 * - 已提交后的流失败也不 throw：向流内产出原生形状 finish 分片（failure 字段白名单对照宿主
 *   failureSnapshot，非 failure 形态归一 code=UNKNOWN）后正常收尾。
 * - 同会话单飞门：同一 sessionId 任意时刻至多一个重试循环（enterLoopGated 登记，try/catch/finally
 *   三出口清表）。后来请求按在跑循环结局分流：自身 signal 中止或在跑循环 abort → 放行原生流；
 *   在跑循环成功 → 用胜出 API 适配本请求 payload 后 confirmSend 重发一次；error → 原生形状 error
 *   finish 收尾（不 throw、不另起循环）。
 * - 辅助/背景请求（payload.purpose 非空——session-title／auto-review；主对话请求不带 purpose）不进循环、
 *   不重试，直接 next(payload) 放行宿主原生流程。**compaction 例外**（2026-12-24 起）：压缩摘要＝普通
 *   LLM 调用，走与主请求同一条路（身份解析 → 队列维护 → 池路由/重试）。
  * - 分段等待：轮间等待 LOOP_WAIT_MS=300000ms（5 分钟，固定值）切成
 *   LOOP_WAIT_SEGMENT_MS=3000ms 的段；每段检查 signal 中止、leader 分槽/在跑路由变化、队列可用键签名
 *   变化，任一变化立即进入下一轮；配置信号（config-signal）同样可打断等待。分段只决定检查频率，
 *   不是时长上限、不是放弃出口。
 * - 每 API 每轮最多 API_ATTEMPT_MAX=3 次重试，且仅对网络类错误（单次读超时/空流/连接类错误码/5xx/
 *   文本形态网络错误）；确定性错误（限流 429/RATE_LIMIT/1308、鉴权 401/403、未配置、参数 400、
 *   其余未知码）首次失败即换下一个 API。轮与轮之间仍无限。
 * - 流内重发（confirmSend）：成功定义在「提交点」——读到 text-delta/tool-call-delta 或
 *   finish(stop|tool-calls) 才算；提交前失败整条流丢弃并内部重发（meta.streamRetries，默认 3；仅网络类，
 *   确定性/限流类不流内热重发），用尽交外层并落台账。buffer 上限 meta.bufferBlocks（默认 200）/
 *   meta.bufferBytes（默认 2MB），超限强制提交。单次读超时按块单独计时，任意块到达即重置。
 * - 失败判据与宿主同源：只认 {type:'finish', reason:{kind:'error'|'aborted', failure}}（宿主 StreamChunk
 *   联合类型没有 error 块），不做关键字猜测。
 *
 * 身份与 mainAPI：
 * - intercept 一次性解析身份进 reqCtx（payload.purpose/sessionId、session.header.origin/delegationDepth、
 *   agentTeams.tryMembership 自适应探测——宿主无该方法时按会话头判）；身份不可确证（unknown）的请求
 *   不写 mainAPI 分槽、不开大循环，直接放行原生流。
 * - mainAPI 按 leader 会话分槽存储（STATE_FILE 的 mainApis 键）：写入仅限身份确证 lead 的请求，写入键＝
 *   leader 会话 id；读取顺序＝本请求 payload → mainApis[leaderId] → model.current() → 旧单键 mainApi
 *   （只读兼容）→ state 旧形态；全链为空时以本请求 payload 末位兜底入列并标
 *   mainApiSource='payload-fallback'。payload 正源的依据：主对话请求的 payload.provider/model 就是宿主为
 *   本请求解析的最终值（agent-loop preStep 取 model.current()、request 钩子禁改 provider/model、dsh-llm
 *   按 options.provider 选适配器）；请求不在场时以宿主同款 agents.get(sessionId).model.current() 为次级。
 * - 子代理换档成功后把新路由写回该会话默认选择（model.select，仅子代理侧；leader 不写回、不传
 *   reasoningEffort；幂等按 provider+model 自做——宿主 select 去重要求 provider+model+reasoningEffort
 *   三同，本插件不传 effort 时必须自做幂等避免重复事件）。
 * - 子代理上次胜出 API 记忆（STATE_FILE lastWinners，见 docs/ROUTE_RESOLUTION.md）：仅子代理/队友
 *   读写自身 sid；leader 每次判定独立、不读历史记忆。子代理默认 API（进循环前那次直通）＝上次胜出，
 *   无上次才兜底 leader 手选槽，再无＝本请求 payload；该记忆只定入口 cur，不进建队。
 *
 * 池消费面与判定：
 * - 候选计算整体委托 api-pool.mjs planCandidates（纯函数）：全局池决定可用与顺序，对话池在全局池内
 *   进一步剔除，apiSwitches 总开关与禁用时段最后过滤；映射表/全局池/开关表每次队列维护现读（等待段
 *   每 LOOP_WAIT_SEGMENT_MS 一次），池变化在一个等待段内生效。
 * - 手选（leader-slot/request-payload 来源）豁免池过滤与开关登记态（disabled/unmanaged），但不豁免
 *   禁用时段与左档 hard-disabled（manualPickAvailability 判定）；手选行在禁用段内仍占全量队列首位但
 *   available=false，可用项自动顺位到池内下一个有效项。
 * - 队列维护四步（全置 false → 主对话 API 置 true → 允许项置 true → 按身份计划排序）；available=false
 *   的行仍留在全量队列并带 reason；excludedBySwitch/excludedByPool 为可观测剔除表（UI/台账可读）。
 *
 * 提示与台账：
 * - 过程提示走宿主 command 生命周期事件对（command/run → command/done，严格先 run 后 done、commandId
 *   每次唯一——恢复期校验要求 done 有先前 run 且 commandId 不得重复），摘要放 done.text；name 避开
 *   "permission"（宿主聊天可见性过滤会整行丢弃）。stdout 全量打印；同会话同文案在
 *   NOTICE_DEDUP_WINDOW_MS=5000ms 窗口内只发一次（时间戳前缀不参与去重键；带轮次号的文案天然互异）。
 * - 静默重试提示（模型池 silentNotices 键，默认开启）：静默生效＝过程播报整体不发（不建 commandId、
 *   不打 stdout、不占去重窗口），数据面（台账、端点、路由决策）不受影响；每次 emit 现读，无需重启。
 * - 活跃通信台账：进入钩子登记（active-comm.mjs，目录形态，payload 完整落盘）、合法退出删行；返回值是
 *   尚未消费的流时收尾推迟到流的 finally（COMM_MAX_STREAM_MS 强制按 error 收尾兜底，防死台账）。
 * - 轮次台账：每轮一行 event=round；abort 落 event=aborted（非循环放行 rounds=0、循环中止 rounds≥1）；
 *   读链换档落 event=switch-followed。
 *
 * 状态展示与安全：
  * - 红/绿状态表与失败标注表是两张独立内存 Map：状态表不过期（最近一次调用与成功留痕要保留），
 *   标注表 10 分钟 TTL 过期即删；分表使两条读路径语义各自完整。不持久化，重启即清＝全灰（未知）。
 * - 状态表 error 脱敏：sk- 系 key、api_key/authorization/token 键值对、Bearer 头、长 hex/base64 token
 *   命中即替换为 [已脱敏]（占位可读，正文本体保留）。
 * - reasoningEffort 按目标模型能力自适应下调：候选首次发送前经宿主 llm.resolveModelInfo 取该模型
 *   reasoning.efforts（每 API 每请求查一次，结果记 reqCtx.effortCaps）；按通用强度序下调到 ≤ 请求档位的
 *   最高可用档，不支持任何档位则发送拷贝删除字段；能力未知（查不到/服务缺席/抛错）不动字段；宿主仍回
 *   UNSUPPORTED_REASONING_EFFORT 时标定该 API 不支持档位并无字段重发一次。缓存不改，只在发送拷贝上动。
 * - 身份标识写入发送拷贝：messages[0].content 末尾追加 `[api-master:identity <key>]` 标记行（浅拷贝，
 *   宿主 deepFreeze 原 payload 一字不动）；queuePlanOf 读回该标记决定任务类型池。
 *
  * 环境变量：
 * - API_MASTER_DISABLE=1：紧急停用（入口第一判，命中直通原生流零副作用、不读写任何状态文件；标志
 *   文件路径由 lib/index.js 注入，与面板 killswitch 同一文件）；旧名 LLM_PRE_SEND_DISABLE=1 兼容（命中打 WARN）。
 * - API_MASTER_STATE_FILE / API_MASTER_REGISTRY_FILE / API_MASTER_LIMITS_FILE：三件状态文件路径注入
 *   （空白值视同未设；未设时随 DSH_HOME）；旧名 LLM_PRE_SEND_* 同规则兼容。
 * - API_MASTER_DEV=1：dev 探针档（sleep 走 10 秒档、开六类 devlog 埋点；生产模式零 devlog 输出）。
 * - 测试注入通道：opts.loopWaitMs / opts.loopWaitSegmentMs / opts.sleepMs（旧名，保留兼容）/
 *   opts.preLoopAttempts / opts.preLoopDelayMs / opts.commMaxStreamMs；注入不改变任何生产默认值。
 *
 * 预热：停用开关未命中时主动加载模型目录，使宿主启动后最早请求即有可用目录。
 */
// ———— 模块级口径 ————
// 插件 id＝'api-master'；purpose 标记 'api-master-retry'；env 用 API_MASTER_*（旧名 LLM_PRE_SEND_*
// 兼容：读到旧 env 打一行 WARN 并按新名处理）；台账 api-master.jsonl；日志/devlog 前缀 [api-master]。
// 核心为静态 import（不经 mtime 动态加载）；改代码须重启宿主。
// 池数据经 api-pool.mjs 的 poolReader（setPoolReader 注入）进程内直读 poolStore/modelPoolStore，不走文件
// 路径；env API_MASTER_POOLS_FILE 不再被读取（仍被设置时由 api-pool.mjs 打一行 WARN）。
// ————————————————————————————————————————————————————————————————————————————————
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync } from 'node:fs'; // 标志文件存在性判定所需 existsSync
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { readAllowedModelsFromProfileYml, resolveProfileYml } from '../model-pool.mjs'; // 合一：与面板同一份 yml 解析
import { targetPath } from '../state-path.mjs'; // 状态路径统一解析：缺省随 DSH_HOME，不写真实用户主目录
import { configVersionNow, sleepConfigSignal, bumpConfig } from '../config-signal.mjs'; // 配置变更信号（任一依赖变化立即 continue）
import {
  resolvePoolAllowSet, switchTableOf,
  taskKindOf, resolveTaskKindOf, presetRegistryFacts, getPoolReader, planCandidates, manualPickAvailability,
  identityKeyOf, identityKeyFromPayload, appendIdentityMark, payloadHasImage,
  seatRoleOverrideOf,
} from './api-pool.mjs'; // api-master 池消费面（进程内 store 直读，经 poolReader 注入；候选计算经 planCandidates 纯函数；身份标识读写两端；手选可用性 manualPickAvailability；席位定位覆盖 seatRoleOverrideOf）
import { beginComm, endComm, updateCommSessionId, takeResidualsFor, residualSystemText, parentSessionViaFallback } from './active-comm.mjs'; // 活跃通信台账（进入钩子登记、合法退出删行；重启后恢复见 active-comm.mjs 头注）＋父链兜底查询
/** 目标续轮注入（index.js apply 时 setResumeGoalForInjection(resumeGoalForRecovery)）：钩子层注入残留时顺带重新武装
 * 本会话 active 目标。模块级（与 setActiveLedgerPath 同形态），不经 intercept opts 透传——plugin-shell 不动。 */
let resumeGoalForInjection = null;
export function setResumeGoalForInjection(fn) { resumeGoalForInjection = typeof fn === 'function' ? fn : null; }
/** 钩子层注入：往 payload 首条消息 content 追加一段文本块（与 appendIdentityMark 同形态：浅拷贝 payload/messages[0]/content，
 * 不动宿主 deepFreeze 原对象；不新增 message、不写对话历史）。无首条消息或形态异常 → 原样返回。 */
function appendSystemText(payload, text) {
  if (!text || typeof text !== 'string' || !payload || typeof payload !== 'object') return payload;
  const messages = Array.isArray(payload.messages) ? payload.messages : null;
  const first = messages?.[0];
  if (!first || typeof first !== 'object') return payload;
  let content;
  if (typeof first.content === 'string') content = [{ type: 'text', text: first.content }, { type: 'text', text }];
  else if (Array.isArray(first.content)) content = [...first.content, { type: 'text', text }];
  else content = [{ type: 'text', text }];
  return { ...payload, messages: [{ ...first, content }, ...messages.slice(1)] };
}

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url)); // 本文件所在 lib/adapter/

const marked = new WeakSet();
export function mark(o) { marked.add(o); }
export function isMarked(o) { return marked.has(o); }

// —— 基础 JSON 读写 ——
function readJson(f) { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return {}; } } // 坏档回空对象
function writeJson(f, o) { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, JSON.stringify(o, null, 2)); }

// —— 第一步：子智能体设置允许清单（真实形态：顶层数组 patch 项） ——
// 解析逻辑统一走 lib/model-pool.mjs 的 readAllowedModelsFromProfileYml（与面板
// allowedModels.get 的 profile 兜底同一份代码），钩子侧不维护第二份正则解析。
export function getAllowedApis() {
  return readAllowedModelsFromProfileYml(resolveProfileYml());
}

// —— 状态与持久件 ——
// 三件状态路径可注入：
// 环境变量优先（API_MASTER_STATE_FILE／API_MASTER_REGISTRY_FILE／API_MASTER_LIMITS_FILE，空白值视同未设），
// 未设时随 DSH_HOME 解析。旧 env 名 LLM_PRE_SEND_* 兼容：
// 新名未设而旧名有值时打一行 WARN 并按新名处理，避免状态丢失。
// 目的是让测试指向临时目录，不与生产共用状态文件。路径在模块加载时求值，故须在 import 前设环境变量。
function statePathOf(envName, legacyEnvName, fallbackName) {
  const byEnv = process.env[envName];
  if (typeof byEnv === 'string' && byEnv.trim() !== '') return byEnv.trim();
  const legacy = legacyEnvName ? process.env[legacyEnvName] : undefined;
  if (typeof legacy === 'string' && legacy.trim() !== '') {
    console.warn(`[api-master] WARN 旧环境变量 ${legacyEnvName} 已弃用（pre-send 并入 api-master），本次按 ${envName} 处理；请改用新名`);
    return legacy.trim();
  }
  return targetPath(fallbackName); // 缺省随 DSH_HOME（与三件池状态同目录），不再写真实用户主目录
}
const STATE_FILE = statePathOf('API_MASTER_STATE_FILE', 'LLM_PRE_SEND_STATE_FILE', '.dsh_rule_hook_state.json');       // 主对话 API 观察记忆（文件名中性，沿用）
const REGISTRY_FILE = statePathOf('API_MASTER_REGISTRY_FILE', 'LLM_PRE_SEND_REGISTRY_FILE', '.dsh_api_master_registry.json'); // 所有注册过 API 的持久注册表
const LIMITS_FILE = statePathOf('API_MASTER_LIMITS_FILE', 'LLM_PRE_SEND_LIMITS_FILE', '.dsh_api_master_limits.json');  // 自学习上限表
// 旧默认文件名（含 pre_send）迁移提示：仅给出提示，不自动搬文件、不写任何位置。
// 新默认路径随 DSH_HOME，旧名只在同一次解析里由 statePathOf 的 legacyEnv 承接；
// 因此这里只在未设 DSH_HOME（即默认安装）时提示，避免独立实例被家目录旧档干扰。
if (!(typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== '')) {
  for (const [legacyName, newName] of [['.dsh_llm_pre_send_registry.json', '.dsh_api_master_registry.json'], ['.dsh_llm_pre_send_limits.json', '.dsh_api_master_limits.json']]) {
  try {
    const legacyPath = join(homedir(), legacyName);
    const newPath = join(homedir(), newName);
    if (existsSync(legacyPath) && !existsSync(newPath) && !(process.env.API_MASTER_REGISTRY_FILE || process.env.API_MASTER_LIMITS_FILE || process.env.LLM_PRE_SEND_REGISTRY_FILE || process.env.LLM_PRE_SEND_LIMITS_FILE)) {
      console.warn(`[api-master] WARN 检测到旧状态文件 ~/${legacyName}（pre-send 命名已作废）；新名 ~/${newName} 不存在，钩子将按新名从空开始。请手动重命名迁移`);
    }
  } catch { /* 探测失败不打断加载 */ }
  }
}

export const LEDGER_FILE = targetPath('api-master.jsonl'); // 台账：随 DSH_HOME
export function readState() { return readJson(STATE_FILE); }
export function writeState(s) { writeJson(STATE_FILE, s); }

// —— 台账（只在 abort 受控退出时落行） ——
export function appendLedger(file, record) { // 一行一条 JSON，供事后取证
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(record)}\n`);
}
export function errTextOf(err) {
  if (err === undefined || err === null) return '未知错误';
  const raw = String(err?.message ?? err?.err?.message ?? err);
  return raw.length > 500 ? `${raw.slice(0, 500)}…` : raw;
}
const noticeDedup = new Map(); // 去重表：sessionId → Map<text, until>，同会话同文案各自窗口内只 append 一次（stdout 照常）

// —— dev 开关（dev 模式下打印逐条执行情况、sleep 改 10 秒） ——
export const DEV_SLEEP_MS = 10_000; // dev 探针档（仅 API_MASTER_DEV=1 生效；旧名 LLM_PRE_SEND_DEV=1 兼容）
// 轮间等待 5 分钟。
export const LOOP_WAIT_MS = 5 * 60 * 1000; // 300000ms＝5 分钟：handleDisallowed 全失败后的轮间等待（唯一定义点）
export const PROD_SLEEP_MS = LOOP_WAIT_MS; // 兼容别名（旧名；固定等于 LOOP_WAIT_MS）
export const PRE_LOOP_ATTEMPTS = 5; // 进循环前同一 API 的连续尝试次数
// 大循环内同一 API 每轮最多尝试 3 次，仅对网络类错误。
// 语义：只有 failureClassOf(失败)==='network' 才在同一轮内立刻再试；确定性错误首次失败即换下一个 API。
// 只管同一 API 在一轮里的尝试次数，不约束轮数（轮数仍无上限）、不构成放弃出口。
export const API_ATTEMPT_MAX = 3;
// 轮间等待的分段步长——只决定多久检查一次，
// 不改变轮间等待总时长（LOOP_WAIT_MS=300000ms）。取值 3000ms 的理由：
// ①切换 API 或网络恢复的可感知延迟上限为一段，3 秒量级可接受；
// ②3 秒一次重建队列（读允许清单 YAML＋分槽 state）在 5 分钟等待期内约 100 次，成本可忽略（复用既有磁盘读取）；
// ③不取 1–2 秒：等待期磁盘读取次数成倍增加而收益递减；不取 5 秒以上：偏离立即生效语义。
// opts.loopWaitSegmentMs 为测试注入通道（与 loopWaitMs 同族），不改变生产默认值。
export const LOOP_WAIT_SEGMENT_MS = 3_000;
export function isDev() { return process.env.API_MASTER_DEV === '1' || process.env.LLM_PRE_SEND_DEV === '1'; }
export function sleepMsOf(opts = {}) { // 注入优先（loopWaitMs → 旧名 sleepMs），其次 dev 10 秒档，再次 5 分钟
  if (Number.isFinite(opts.loopWaitMs)) return Math.floor(opts.loopWaitMs); // 首选注入通道（测试/驱动走这里，不改常量）
  if (Number.isFinite(opts.sleepMs)) return Math.floor(opts.sleepMs); // 旧注入名，保留兼容既有测试用例
  return isDev() ? DEV_SLEEP_MS : LOOP_WAIT_MS; // 生产默认＝5 分钟
}
export function devlog(...args) { // 生产模式零输出
  if (isDev()) console.log('[api-master:dev]', ...args);
}

// —— 预热：模型目录主动加载 ——
// 机制与行为契约见本文件预热小节；导出供测试直测。
const warmedProviders = new Set();
export function maybeWarmModelListings(rt, opts = {}) {
  if (opts.warmModelListings === false) return;
  let llm = null;
  try { llm = rt?.ctx?.get?.('llm') ?? null; } catch { llm = null; }
  if (llm === null) { devlog('预热 llm 服务不可得：跳过（下次请求再试）'); return; }
  let providers = [];
  try { providers = llm.listProviders?.() ?? []; } catch (e) { devlog(`预热 listProviders 失败：${errTextOf(e)}`); return; }
  for (const info of providers) {
    const id = typeof info === 'string' ? info : info?.id;
    if (!id || warmedProviders.has(id)) continue;
    warmedProviders.add(id);
    devlog(`预热 模型目录拉取：${id}（fire-and-forget，不阻塞请求）`);
    try {
      Promise.resolve(llm.listModels(id)).then(
        (models) => { devlog(`预热完成 ${id}：${Array.isArray(models) ? models.length : '?'} 个模型`); },
        (e) => { devlog(`预热失败 ${id}：${errTextOf(e)}（不影响请求路径；TTL 定时器或下次进程自然再试）`); }
      );
    } catch (e) { devlog(`预热触发异常 ${id}：${errTextOf(e)}`); }
  }
}
/** 可中止等待。signal 为空时与 sleep(ms) 行为完全一致；signal 已中止或等待期间中止
 * 返回 true（调用方走受控 abort 出口），AbortError 之外的异常原样抛出（与原 sleep 一致）。
 * 实现：node:timers/promises 的 setTimeout 支持第三参 { signal }，中止即以 AbortError 拒绝。 */
export async function abortableSleep(ms, signal) {
  if (!signal) { await sleep(ms); return false; }
  if (signal.aborted) return true;
  try {
    await sleep(ms, undefined, { signal });
    return false;
  } catch (err) {
    if (signal.aborted) return true; // AbortError：受控放行（也可能是别的错但 signal 已中止，统一按中止处理）
    throw err; // 与中止无关的异常：原样抛，保持 sleep 语义
  }
}

// —— 同会话单飞门与辅助请求分流 ——
// 同会话单飞门保证同一 sessionId 至多一个循环：
// 中止失效的一种形态是 signal 永不触发的无主循环——未闭合 turn 的主请求与无 signal 所有者的 GUI 辅助请求各起
// 一条循环，会持续空转到宿主关闭。本门把同一 sessionId 至多一个循环变成结构
// 约束：后来请求不再自起循环，而是等唯一在跑循环的结局。
//
// 状态机（enterLoopGated＝唯一登记点；try/catch/finally 三出口清表，禁止泄漏）：
// runningLoops: Map<sessionId, entry{ promise, settled, winner, aborted, lastFailure }>
// 登记：进循环前复查——同会话已有在跑循环则本请求转「跟随」（不再开第二条）；否则开门并跑 handleDisallowed。
// 结局：成功 → winner=胜出 API（kind='success'）；abortExit → aborted=true（kind='aborted'）；
// 异常/无胜出 API → lastFailure（kind='error'）。settle 即清表并唤醒跟随者。
// 跟随者分流（awaitLoopThenResend）：自身 signal 中止或在跑循环 abort → 放行原生流（abortExit 口径）；
// 成功 → 用胜出 API adaptForApi 本请求 payload 后 confirmSend 重发一次（成功返流，失败
// errorFinishStream 收尾）；error → 原生形状 error finish 收尾（不 throw、不另起循环）。
export const runningLoops = new Map();
/** 辅助/背景请求判定：payload.purpose 非空即辅助，**唯一例外 compaction**（压缩＝普通 LLM 调用，
 * 2026-12-24 起走与主请求同一条路：身份解析 → 队列维护 → 池路由/重试）。其余 purpose 值
 * 'session-title'、'auto-review' 仍为辅助：不进循环、不附到在跑循环结局、不做任何重试，
 * 直接 next(payload) 放行原生流。主对话请求不带 purpose。 */
export function isAuxiliaryRequest(payload) {
  const p = payload?.purpose;
  if (typeof p !== 'string' || p === '') return false;
  if (p === 'compaction') return false; // 压缩＝普通 LLM 调用，走同一条路（不进辅助直通）
  return true;
}
function openLoopGate(sessionId) {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  const entry = { sessionId, promise, settled: false, winner: null, aborted: false, lastFailure: null, resolve };
  runningLoops.set(sessionId, entry);
  return entry;
}
function settleLoopGate(entry, outcome) {
  if (!entry || entry.settled) return;
  entry.settled = true;
  entry.outcome = outcome;
  if (runningLoops.get(entry.sessionId) === entry) runningLoops.delete(entry.sessionId); // 清表：不留悬挂登记
  try { entry.resolve(outcome); } catch { /* 结局投递失败不阻断任何路径 */ }
}
function gateOutcomeOf(entry) {
  if (entry?.aborted) return { kind: 'aborted' };
  if (entry?.winner) return { kind: 'success', api: entry.winner };
  return { kind: 'error', failure: entry?.lastFailure ?? { code: 'NO_AVAILABLE_API', message: '所有 API 路径均不可用' } };
}
/** 等门结局；本请求自己的 signal 中止则立即按 abort 结局返回（不无出口等待）。 */
export function waitLoopOutcome(gate, signal) {
  if (!gate) return Promise.resolve({ kind: 'error', failure: { code: 'NO_AVAILABLE_API', message: '所有 API 路径均不可用' } });
  if (!signal) return gate.promise;
  if (signal.aborted) return Promise.resolve({ kind: 'aborted' });
  return new Promise((resolve) => {
    const onAbort = () => { try { signal.removeEventListener('abort', onAbort); } catch { /* 忽略 */ } resolve({ kind: 'aborted' }); };
    try { signal.addEventListener('abort', onAbort, { once: true }); } catch { resolve(gate.promise); return; }
    gate.promise.then((outcome) => {
      try { signal.removeEventListener('abort', onAbort); } catch { /* 忽略 */ }
      resolve(outcome);
    });
  });
}
/** 放行原生流（唯一出口动作）：next(payload) 异常（宿主形态不可达）回落 undefined＝钩子
 * 放弃，宿主注入点自然回落原生派发；任何形态零自造错误。 */
async function passNative(payload, next, label) {
  try { return await next(payload); }
  catch { devlog(`${label}：next(payload) 异常（宿主形态不可达），回落钩子放弃`); return undefined; }
}
/** aborted 台账行：rounds=0 ＝非循环放行
 * （单飞门后来者；辅助请求不等门、不落此行），循环中止行 rounds 恒 ≥1——不新增字段即保住
 * aborted 行数等于循环数的口径。 */
function appendAbortedRow(ledgerFile, payload, info = {}) {
  const queue = Array.isArray(info.queue) ? info.queue : [];
  try {
    appendLedger(ledgerFile ?? LEDGER_FILE, {
      event: 'aborted',
      at: new Date().toISOString(),
      provider: payload?.provider ?? null,
      model: payload?.model ?? null,
      code: 'ABORTED',
      status: null,
      message: 'aborted by caller',
      rounds: info.rounds ?? 0,
      available: queue.filter((e) => e.available).length,
      total: queue.length,
    });
  } catch { /* 台账失败不阻断放行（与 appendRound 同口径） */ }
}
/** 单飞门后来者转等待前的一次性登记（后来者路由不丢弃）：
 * · leader 身份的后来者先按本次 payload 写槽（writeLeaderMainApi 幂等通道，source='payload'）——
 * 否则等待分支会丢弃新请求的路由信息（槽停在循环首请求的旧值，后续子代理读到旧 mainAPI）；
 * · 同时把该路由记进 gate.requestUpdates（最新后来者胜出），在跑循环的等待段（syncMainApiOnWait）与
 * 在跑路由比对、不一致即采纳并唤醒——在跑循环锁死首请求 payload 时后来者的新路由也能进循环。
 * 非 leader 不写槽不登记（子代理自身 payload 本就在其建队计划内）。观察失败只 devlog
 * 不抛（不阻断等待路径）。 */
function noteFollowedLeaderRequest(rt, identity, payload, gate) {
  try {
    if (identity?.kind !== 'lead') return;
    const api = pickApi(payload);
    if (!api?.provider) return;
    writeLeaderMainApi({ identity, payload, rt }, api, 'payload');
    if (gate && typeof gate === 'object') {
      gate.requestUpdates = {
        api: apiWithEffort(payloadRouteOf(payload)),
        at: Date.now(),
        sessionId: typeof identity.sessionId === 'string' ? identity.sessionId : '',
      };
    }
  } catch (err) {
    devlog(`单飞门前写槽/登记异常（不阻断等待）：${errBrief(err)}`);
  }
}
/** 单飞门后来者的收尾（辅助请求不进此路径）：等结局 → 按结局分流（见上方状态机注释）。
 * 重发只一次 confirmSend（流内重发仍走 confirmSend 自身口径）；台账行 rounds=0。 */
async function awaitLoopThenResend(payload, next, signal, opts, gate, label, reqCtx = null, comm = null) {
  const ledgerFile = opts.ledgerFile ?? LEDGER_FILE;
  const timeoutMs = opts.firstChunkTimeoutMs ?? 30_000;
  const outcome = await waitLoopOutcome(gate, signal);
  if (signal?.aborted || outcome.kind === 'aborted') {
    devlog(`${label}：在跑循环中止（或本请求 signal 中止），放行原生流`);
    if (comm) comm.outcome = 'aborted'; // 活跃台账：跟随者随在跑循环中止＝合法退出
    appendAbortedRow(ledgerFile, payload, { rounds: 0, queue: loadRegistry() }); // 只读快照，不触发维护
    return passNative(payload, next, label);
  }
  if (outcome.kind !== 'success' || !outcome.api) {
    devlog(`${label}：在跑循环以 error 收尾（无胜出 API），原生形状 error finish 收尾`);
    if (comm) comm.outcome = 'error';
    return errorFinishStream(outcome.failure ?? { code: 'NO_AVAILABLE_API', message: '所有 API 路径均不可用' }, signal);
  }
  const api = outcome.api;
  await ensureEffortCaps(api, reqCtx, signal); // 跟随者重发前先查目标模型能力（查不到＝未知，字段不动）
  const adapted = adaptForApi(payload, api, reqCtx);
  console.log(`[api-master] ${label}：在跑循环已切到 ${api.provider} / ${api.model}，按该 API 重发本请求一次`);
  const r = await confirmSend(adapted, next, timeoutMs, { api, rounds: 0, ledgerFile, signal });
  if (r.ok) { recordApiSuccess(api); rememberLastWinner(reqCtx, api); if (comm) { comm.outcome = 'success'; comm.api = { provider: api.provider, model: api.model }; } return r.result; } // 单飞门跟随成功补记 last-winner（守卫内仅 leader 记录）
  recordApiFailure(api, r.err);
  if (signal?.aborted || r.aborted) { // 重发期间中止：仍按 abort 口径放行原生流，不自造分片
    if (comm) comm.outcome = 'aborted';
    appendAbortedRow(ledgerFile, payload, { rounds: 0, queue: loadRegistry() });
    return passNative(payload, next, label);
  }
  console.log(`[api-master] ${label}：按胜出 API 重发失败（${failureSummary(r.err)}），原生形状 error finish 收尾`);
  if (comm) comm.outcome = 'error';
  return errorFinishStream(r.err, signal);
}

/** 会话句柄解析（提示改走 command 通道，句柄含义不变）：从 ctx 的 sessions/agents 注册表按
 * sessionId 取带 append 的会话；取不到返回 null，调用方退 stdout/台账，不阻断请求。 */
export function resolveSession(rt, payload) {
  const sid = payload?.sessionId;
  try {
    const sessions = rt?.ctx?.get?.('sessions') ?? rt?.ctx?.sessions;
    const s = sessions?.get?.(sid);
    if (s && typeof s.append === 'function') return s;
    const agents = rt?.ctx?.get?.('agents') ?? rt?.ctx?.agents;
    const a = agents?.get?.(sid);
    if (a?.session && typeof a.session.append === 'function') return a.session;
  } catch { /* 句柄不可用则退台账 */ }
  return null;
}
/** GUI 提示通道：宿主 command 生命周期事件对（command/run → command/done）。
 * - command/run：{ commandId: string, name: string, args?: string, source: { kind: 'user' } }
 * - command/done：{ commandId: string, kind: 'success' | 'error', text?: string, sourceEventSeq?: number }
 * 两型都在 known-event-types 注册表内，且都不是 surface 事件，故 append 只传 (type, data)、
 * 不带 surfaceOp/sourceEventSeqs；运行时仅校验 JSON 可序列化。
 * GUI 形态：GenericCommandCard 用 name 当标题、用 done.text 当摘要，行态由 kind 决定
 * （error→error，其余→ok），免折叠；name 必须避开 "permission"（聊天可见性过滤会丢弃该行）。
 * 恢复期校验：command/done 必须有同 commandId 的先前 command/run，且同一日志内 command/run 不得重复
 * commandId，故本通道严格先 run 后 done、commandId 每次唯一。 */
export const COMMAND_TITLES = Object.freeze({
  switching: '寻找可用 API',  // 进循环前：当前 API 不可用
  trying: '尝试 API',         // 循环内每项尝试前
  switch: '切换 API',         // 循环内成功
  fail: 'API 失败',           // 循环内某项失败
  wait: '等待后重试',         // 整轮全失败
  enter: '进入重试',          // 进循环前的失败提示（logRetryEnter）
});
function noticeHeadOf(kind) {
  const k = typeof kind === 'string' ? kind : '';
  return k.includes(':') ? k.slice(0, k.indexOf(':')) : k; // 'trying:provider::model' → 'trying'
}
export function commandTitleOf(kind) { return COMMAND_TITLES[noticeHeadOf(kind)] ?? 'api-master'; }
export function commandOutcomeOf(kind) { // 宿主 kind 枚举只有 success/error：负面状态取 error，其余（尝试中/已切换/入口）取 success
  const head = noticeHeadOf(kind);
  return head === 'fail' || head === 'wait' ? 'error' : 'success';
}
// 重试过程六类文案的 GUI 去重窗口：这些文案若在同一轮间等待周期内重放，
// 必是同一失败状态的重发（宿主 retry 重跑步骤），不是新信息；带轮次号的新文案（trying/wait 均含第 K 轮）
// 天然互异，不会被窗口压掉。
// stdout 与台账不受去重影响。
// 窗口值固定 5000ms，避免过长窗口造成打断后长时间静默或新 turn 首轮被压；
// 128 槽位保留，去重键仍剥离时间戳前缀（stripTimePrefix）且轮次号照常参与文案、天然互异。
export const NOTICE_DEDUP_WINDOW_MS = 5000;
export const RETRY_NOTICE_HEADS = Object.freeze(['enter', 'switching', 'trying', 'fail', 'wait', 'switch']);
export function noticeWindowMs(meta = {}) {
  if (RETRY_NOTICE_HEADS.includes(noticeHeadOf(meta.kind))) return NOTICE_DEDUP_WINDOW_MS; // 重试六类固定 5 秒
  return (meta.delayMs ?? 1000) + 500; // 非重试类提示沿用原窗口公式
}
export function emitCommandPair(session, info = {}) {
  const commandId = `api-master:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
  session.append('command/run', {
    commandId,
    name: info.name ?? 'api-master',
    source: { kind: 'user' }, // CommandSourceMap 唯一变体（dsh-commands/lib/types/types.d.ts:71-77）；GUI 不读它
  });
  session.append('command/done', {
    commandId,
    kind: info.kind === 'error' ? 'error' : 'success',
    ...(typeof info.text === 'string' ? { text: info.text } : {}),
  });
  return commandId;
}
/** API 身份的 string 形态，与既有 stdout 文案 P / M 同口径。 */
export function apiLabelOf(api) {
  return `${api?.provider ?? '未知'} / ${api?.model ?? '未知'}`;
}
/** 把 API 身份拼进 failure.message 的兼容函数（GUI 文本现由 emitCommandPair 的 done.text 直接给出，含 API 名；
 * 保留导出供既有引用）。原规则：①常出可见字段（code/status/providerRetryAfterMs/retryAfterMs）逐项拷进
 * 新对象，不改原 failure（原对象仍供 parseResetAt / learnFromError / 台账使用）；②message 统一经 errTextOf
 * 取文本（Error 实例的 message 是不可枚举属性，展开复制会丢）；③message 已含同一 API 的 provider 与 model 串
 * （如 P / M 失败：…）则不重复拼接；④其余一律前置 [provider / model] ，code 缺失补 UNKNOWN。 */
export function withApiIdentity(failure, api) {
  const label = apiLabelOf(api);
  const src = (failure && typeof failure === 'object') ? failure : null;
  const f = {};
  if (src) {
    for (const k of ['code', 'status', 'providerRetryAfterMs', 'retryAfterMs']) {
      if (src[k] !== undefined) f[k] = src[k];
    }
  }
  if (typeof f.code !== 'string') f.code = 'UNKNOWN';
  const raw = errTextOf(src ?? failure);
  const provider = api?.provider ?? '未知';
  const model = api?.model ?? '未知';
  f.message = (raw.includes(provider) && raw.includes(model)) ? raw : `[${label}] ${raw}`;
  return f;
}
/** 等待提示句首的本地时间戳前缀。
 * 格式二选一取 [HH:mm:ss]（前缀式）：new Date().toLocaleString() 带日期与本地化变体（不同 locale 分隔符/
 * 12 小时制不同），机检与肉眼对照都不稳定；本格式与宿主/本插件既有 stdout 行前缀风格一致、可正则机检。
 * 只用于所有 API 路径均不可用、等待 N 秒后重试这一条（stdout 与 commandText 同文案）。 */
export function localTimeStamp(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `[${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}]`;
}
/** 去重键剥离时间戳前缀：等待文案加时间戳后每条天然互异，若不剥离，同会话同文案窗口内只发一次的
 * 去重会整体失效——时间戳是展示层，不参与去重语义。 */
const TIME_PREFIX_RE = /^\[\d{2}:\d{2}:\d{2}\]\s*/;
export function stripTimePrefix(text) {
  return typeof text === 'string' ? text.replace(TIME_PREFIX_RE, '') : text;
}
// —— 静默重试提示（缺省开启：缺省＝静默）——
// 开关存储：全局模型池对象的新增可选键 silentNotices（lib/model-pool.mjs；缺省/缺键/null＝true＝静默，
// 显式 false＝播报，且落盘只落 false 使显式关闭跨升级持久）。
// 传递路径＝经 poolReader.modelPool() 进程内直读：plugin-shell createHookAdapter 把 modelPoolStore 的 get()
// 包成 reader.modelPool() 经 setPoolReader 注入（与池消费面 switchTableOf 等同一条注入链路），index.js 零新增
// 接线。每次 emit 现读不快照：面板切换（store.set 更新内存缓存）后下一次 emit 即读到新值——无陈旧快照、
// 无竞态，无需重启。reader 未注入（headless/测试直调）或模型池从未配置（get() 返回 null）→ 缺省 true＝静默；
// 读取异常同理按缺省静默（本开关只管 UI 播报显示，静默无数据面损害）。
export function silentNoticesEnabled() {
  try {
    const reader = getPoolReader();
    const mp = reader && typeof reader.modelPool === 'function' ? reader.modelPool() : null;
    return mp?.silentNotices !== false; // 缺省开启：只有显式 false 才播报
  } catch { return true; } // 读取失败按缺省静默：不把开关自身的错抛给请求链
}
// 重导出 reader 注入两端（测试须与实现同一模块实例配对注入/还原；plugin-shell 仍是生产装配的规范入口）
export { getPoolReader, setPoolReader } from './api-pool.mjs';
export function emitNotice(text, meta = {}) {
  // 静默重试提示（默认开启）：静默生效＝过程播报整体不发——不建 commandId、不发
  // command/run+done 对、不打 stdout、不占去重窗口（meta.seen 与 noticeDedup 都不写，切回播报态后同文案
  // 立即可发）；判据在一切副作用之前。数据面（appendLedger 台账、/api/api-master/api 端点、路由决策）不经本
  // 函数，不受影响。
  if (silentNoticesEnabled()) return;
  const key = `${meta.kind ?? 'notice'}:${meta.rounds ?? 0}`;
  const seen = meta.seen;
  if (seen && seen.has(key)) return;   // 同轮同类提示只处理一次
  if (seen) seen.add(key);
  // UI 可见性改走宿主 command 通道——每次提示发一对 command/run + command/done，
  // 摘要统一放 done.text（API 名与成败信息都在正文里）。
  // 去重检查在 stdout 之前——同会话同文案在窗口内的重放，stdout 与 append
  // 一并压（含 stdout 双打，同一事件单次打印）；无 session 句柄时 stdout 照常全量（无处查表）。
  if (meta.session) {
    // 去重表（多槽）：同 sessionId 且文案完全相同且未过各自 until → 整条跳过。
    // 窗口＝noticeWindowMs（重试六类文案固定 5000ms，见其上方注释）。台账本函数不写、不受影响。
    const sid = typeof meta.sessionId === 'string' ? meta.sessionId : '';
    let win = noticeDedup.get(sid);
    if (!win) { win = new Map(); noticeDedup.set(sid, win); }
    const now = Date.now();
    const dedupText = stripTimePrefix(text); // 时间戳不参与去重（见 stripTimePrefix 注释）
    const until = win.get(dedupText);
    if (until !== undefined && now < until) return;
    if (win.size >= 128) { // 防膨胀：先清过期项，仍满则整体重置（轮次号文案随窗口滚动淘汰，正常远达不到上限）
      for (const [t, u] of win) if (now >= u) win.delete(t);
      if (win.size >= 128) win.clear();
    }
    win.set(dedupText, now + noticeWindowMs(meta));
    console.log(`[api-master] ${text}`);
    try {
      emitCommandPair(meta.session, {
        name: commandTitleOf(meta.kind),          // 标题＝动作标签（已避开 'permission'）
        kind: commandOutcomeOf(meta.kind),        // 宿主 kind 枚举：success | error
        text: typeof meta.commandText === 'string' ? meta.commandText : text, // 摘要＝本条提示正文（含 API 名）
      });
    } catch { /* session 不可得：静默退台账/stdout，不阻断请求 */ }
    return;
  }
  console.log(`[api-master] ${text}`);
}
function errBrief(err) { const t = errTextOf(err); return t.length > 80 ? `${t.slice(0, 80)}…` : t; }

// —— 尝试前历史标注：逐 API 最近失败记录（纯展示内存表） ——
// 数据源＝本插件已有逐 API 尝试结果：大循环 tried 与队内五发的真实 failure。本次尝试失败后回写、成功即
// 清除（从未试过或上次成功＝无标注）；只用于尝试前提示标注（lastFailureNoteOf），不落台账、不改队列逻辑、
// 不改 available 判定、不剔除任何 API。code 缺省回填 UNKNOWN（与 failureSummary/withApiIdentity 展示口径同源）。
export const lastFailureByApi = new Map(); // 键＝keyOf(api)，值＝{ code, brief, at }（at＝失败时刻）
export const FAILURE_BRIEF_MAX = 60;      // 简述一句的定长上限（超长截断）
export const FAILURE_NOTE_TTL_MS = 10 * 60 * 1000; // 失败标注 10 分钟过期（纯展示，防瞬时网络错误永久误导标注）
export const FAILURE_CODE_LABELS = Object.freeze({ UNAVAILABLE: '未配置' }); // 显示名表（例如 上次失败：未配置）
/** 简述＝code＋一句定长摘要（超长截断）；UNAVAILABLE 走显示名表。纯字符串加工，不改传入 failure 对象。 */
export function failureBriefOf(failure) {
  const f = failure?.failure ?? failure;
  const code = typeof f?.code === 'string' && f.code ? f.code : 'UNKNOWN';
  if (FAILURE_CODE_LABELS[code]) return { code, brief: FAILURE_CODE_LABELS[code] };
  const message = errTextOf(f ?? failure);
  const clipped = message.length > FAILURE_BRIEF_MAX ? `${message.slice(0, FAILURE_BRIEF_MAX)}…` : message;
  return { code, brief: `${code} ${clipped}`.trim() };
}
export function recordApiFailure(api, failure) {
  if (!api?.provider) return;
  lastFailureByApi.set(keyOf(api), { ...failureBriefOf(failure), at: Date.now() });
  recordApiStatus(api, 'error', failure); // 状态表同源写入（红），零 TTL
}
export function recordApiSuccess(api) {
  if (!api?.provider) return;
  lastFailureByApi.delete(keyOf(api)); // 上次成功＝无标注
  recordApiStatus(api, 'success', null); // 状态表同源写入（绿）——记录留存不删（与上行旧语义的差异点）
}
/** 尝试前标注：''（从未试过、上次成功、或标注已过期）或 '（上次失败：简述）'。 */
export function lastFailureNoteOf(api) {
  const rec = api?.provider ? lastFailureByApi.get(keyOf(api)) : null;
  if (!rec) return '';
  if (Number.isFinite(rec.at) && Date.now() - rec.at > FAILURE_NOTE_TTL_MS) {
    lastFailureByApi.delete(keyOf(api)); // 过期即清（瞬时网络错不再永久误导标注）
    return '';
  }
  return rec.brief ? `（上次失败：${rec.brief}）` : '';
}

// —— 设计取舍（纯内存表、不持久化：重启后未调用的 API 显示灰色即未知，比沿用旧状态更准确）：
// 模型行首红绿灯的逐 API 最近调用状态表（纯展示内存表，第二张） ——
// 与 lastFailureByApi（尝试前标注）刻意分开为两张 Map：
// · 值形状不同：状态表 {lastOutcome:'success'|'error', at, error?:{code,message,httpStatus}}；标注表 {code,brief,at}；
// · 保留语义不同：状态表不过期（最近一次调用与成功留痕要保留）；标注表 10 分钟 TTL 过期即删
// （lastFailureNoteOf 的删除路径不得动到状态表）；共表则两条读路径要在同一份条目上
// 各持一套过期观，写方每次都得同时维护两种形状——分表让两边语义各自完整；
// · 写入同源：recordApiFailure/recordApiSuccess 两个入口各写两表；暴露 apiStatusRows() 给端点，键解析留在 keyOf 归属地；
// · 不持久化：纯内存，重启即清=全灰；上限 API_STATUS_MAX=1000 条，超出淘汰最旧。
export const apiStatusByApi = new Map(); // 键＝keyOf(api)，值＝{lastOutcome, at, error?}
export const API_STATUS_MAX = 1000;
export const API_STATUS_MESSAGE_MAX = 200; // tooltip 一句的定长上限（超长截断；errTextOf 已先钳 500）
/** 脱敏正则表（边界：错误信息不得含 API key、Authorization 头）：命中即替换为 [已脱敏]。
 * 覆盖四类形态：sk- 系 key；api_key/authorization/token 键值对；Bearer 头 token；长 hex/base64 token。
 * 占位文本可读（用户能看出该处已删去内容），正文本体保留。 */
const API_STATUS_SECRET_RES = [
  /sk-[A-Za-z0-9_-]{6,}/g,
  /(?:api[_-]?key|authorization|token)\s*[:=]\s*\S+/gi,
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /[A-Fa-f0-9]{32,}/g,
  /[A-Za-z0-9+/]{40,}={0,2}/g,
];
/** 环安全文本化：字符串直用；对象 JSON 串化（WeakSet 防环——宿主 aborted finish 的失败体可能含环引用，
 * 裸 JSON.stringify 会 throw、裸 String() 会产出 '[object Object]' 把错误文本全丢）；函数剔除。 */
function cycleSafeTextOf(value) {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  if (typeof value !== 'object') return String(value);
  try {
    const seen = new WeakSet();
    return JSON.stringify(value, (k, v) => {
      if (typeof v === 'function') return undefined;
      if (v !== null && typeof v === 'object') {
        if (seen.has(v)) return '[Circular]';
        seen.add(v);
      }
      return v;
    }) ?? '';
  } catch { return ''; }
}
/** 失败对象 → 脱敏后的状态表 error 形状。纯加工不改传入对象；message 取文本按候选链
 * f.message → f.err.message → f.err → f 逐个取：字符串直用；Error 实例走 errTextOf（JSON 串化 Error 得
 * '{}' 无信息）；对象环安全串化（见上）；串化产物 '{}'/'[]'/'[object Object]' 视为无信息交给下一候选。
 * 全部落空 → errTextOf 兜底，仍拿不到可读文本则以 code 占位（红点至少可读出错误类别）。 */
export function sanitizeStatusErrorOf(failure) {
  const f = failure?.failure ?? failure;
  let message = '';
  for (const candidate of [f?.message, f?.err?.message, f?.err, f]) {
    if (typeof candidate === 'string' && candidate) { message = candidate; break; }
    if (candidate instanceof Error) {
      const text = errTextOf(candidate);
      if (text && text !== '未知错误') { message = text; break; }
      continue;
    }
    if (candidate !== undefined && candidate !== null) {
      const text = cycleSafeTextOf(candidate);
      if (text && text !== '{}' && text !== '[]' && text !== '[object Object]') { message = text; break; }
    }
  }
  if (!message) message = errTextOf(f ?? failure);
  if (!message || message === '[object Object]') message = `[${typeof f?.code === 'string' && f.code ? f.code : 'UNKNOWN'}] 错误体不可序列化，无可读详情`;
  const code = typeof f?.code === 'string' && f.code ? f.code : 'UNKNOWN';
  for (const re of API_STATUS_SECRET_RES) message = message.replace(re, '[已脱敏]');
  message = message.length > API_STATUS_MESSAGE_MAX ? `${message.slice(0, API_STATUS_MESSAGE_MAX)}…` : message;
  const out = { code, message };
  const status = Number.isFinite(f?.status) ? f.status : (Number.isFinite(f?.httpStatus) ? f.httpStatus : undefined);
  if (Number.isFinite(status)) out.httpStatus = status;
  return out;
}
/** 状态表读出口（apiStatus.list 端点直接返回的行数组）：键拆回 provider/model（keyOf='provider::model'，首个 '::' 分割）。
 * 无记录的 API 不在返回里＝前端灰（未知）。 */
export function apiStatusRows() {
  const rows = [];
  for (const [key, rec] of apiStatusByApi) {
    const i = key.indexOf('::');
    rows.push({
      provider: i >= 0 ? key.slice(0, i) : key,
      model: i >= 0 ? key.slice(i + 2) : '',
      lastOutcome: rec.lastOutcome,
      at: rec.at,
      ...(rec.error ? { error: rec.error } : {}),
    });
  }
  return rows;
}
/** 状态表写入（recordApiFailure/recordApiSuccess 各一行调用）：成功不带 error；失败带脱敏 error。
 * bump 只在可见状态变化时发一次：结局翻转、或 error→error 内容变化（同错重发/连发成功不 bump——稳态
 * 流量零噪声）。bump 走 config-signal 同一信号面：面板 3s 版本轮询据此重拉 apiStatus.list；等待循环被唤醒
 * 后重算队列签名无变化即继续睡（每段预算照记，与既有 config bump 同类、有界）。 */
function recordApiStatus(api, outcome, failure) {
  const key = keyOf(api);
  const prev = apiStatusByApi.get(key);
  const next = outcome === 'success'
    ? { lastOutcome: 'success', at: Date.now() }
    : { lastOutcome: 'error', at: Date.now(), error: sanitizeStatusErrorOf(failure) };
  apiStatusByApi.delete(key); // 先删后设：Map 迭代序＝最近使用序，淘汰自头部出
  apiStatusByApi.set(key, next);
  while (apiStatusByApi.size > API_STATUS_MAX) {
    apiStatusByApi.delete(apiStatusByApi.keys().next().value);
  }
  const errorChanged = next.lastOutcome === 'error' && (
    prev?.lastOutcome !== 'error'
    || prev?.error?.code !== next.error.code
    || prev?.error?.httpStatus !== next.error.httpStatus
    || prev?.error?.message !== next.error.message
  );
  if (!prev || prev.lastOutcome !== next.lastOutcome || errorChanged) bumpConfig('api-status');
}

// —— 等待/尝试提示的统一计数文案 ——
// 「可用」＝队列 available=true 计数；「共」＝注册表历史登记总数（loadRegistry 全量——每个流经 API 都被
// registerObserved 登记）。scope 按建队同源判据分流：reqCtx.isMainDialogue===true →（mainAPI）（leader
// 队列恒只 mainAPI 一项可用），其余（含 reqCtx 缺省的直调口径）→（mainAPI＋允许清单）——与
// maintainQueue 维护③的跳过/执行分支一一对应，计数含义与队列语义同源。
export function countsPhraseOf(reqCtx, available, total) {
  const scope = reqCtx?.isMainDialogue === true ? '（mainAPI）' : '（mainAPI＋允许清单）';
  return `可用 ${available} 项${scope}/ 共 ${total} 项（历史登记）`;
}
function logRetryEnter(provider, model, reason, meta = {}) { // 进循环前的失败提示（走统一提示通道）
  emitNotice(`请求失败，进入重试：${provider ?? '未知'} / ${model ?? '未知'} 错误：${reason}`, meta);
}
function appendRound(ledgerFile, info) { // 每轮只落一行，替代逐次 notice/stream-error
  try {
    appendLedger(ledgerFile ?? LEDGER_FILE, {
      event: 'round',
      at: new Date().toISOString(),
      round: info.round,
      request: { provider: info.payload?.provider ?? null, model: info.payload?.model ?? null },
      available: info.available,
      total: info.total,
      tried: info.tried ?? [],
      lastFailure: info.lastFailure
        ? { code: info.lastFailure.code ?? null, status: info.lastFailure.status ?? null, message: String(info.lastFailure.message ?? '') }
        : null,
      waitMs: info.waitMs ?? 0,
      nextAttemptAt: info.nextAttemptAt ?? null,
      action: info.action,
      switchedTo: info.switchedTo ?? null,
      // 本轮可用项来源表（key → request-payload／leader-slot／allowlist／model-current／legacy-state）。
      // 增量字段：仅在调用方传入时出现，既有行形状不变（aborted 行不传、零变化）。
      ...(info.sources ? { sources: info.sources } : {}),
    });
  } catch { /* 台账失败不阻断请求 */ }
}
/** 读链换档台账行：读链发生以 model.current() 覆盖 payload 时落一行 event=switch-followed，
 * 使 leader 切换后第几轮才跟随可度量。字段：at（ISO）、sessionId、from（被覆盖前在用的路由）、
 * to（覆盖后的新路由）、roundsSinceSwitch（跟随时本循环已完成的重试轮数：0＝建队期即跟随、未烧任何一轮；
 * 轮数由 handleDisallowed 写入 reqCtx.loopRound）。行只在该次切换的首个采纳点落一次（调用侧以
 * reqCtx.adoptedMainApi 去重，等待段每 3 秒重建不重复落）；事件名 switch-followed 与其他写链
 * 的台账行不同名，互不冲突。台账失败不阻断请求（与 appendRound 同口径）。 */
function appendSwitchFollowedRow(reqCtx, fromApi, toApi) {
  try {
    appendLedger(reqCtx?.ledgerFile ?? LEDGER_FILE, {
      event: 'switch-followed',
      at: new Date().toISOString(),
      sessionId: typeof reqCtx?.identity?.sessionId === 'string' ? reqCtx.identity.sessionId : null,
      from: { provider: fromApi?.provider ?? null, model: fromApi?.model ?? null, ...(typeof fromApi?.reasoningEffort === 'string' ? { reasoningEffort: fromApi.reasoningEffort } : {}) },
      to: { provider: toApi?.provider ?? null, model: toApi?.model ?? null, ...(typeof toApi?.reasoningEffort === 'string' ? { reasoningEffort: toApi.reasoningEffort } : {}) },
      roundsSinceSwitch: Number.isInteger(reqCtx?.loopRound) ? reqCtx.loopRound : 0,
    });
  } catch { /* 台账失败不阻断请求 */ }
}

// —— 会话来源判定（isMainDialogue＝identity.kind==='lead'，unknown 恒 false；
// 避免身份不明的请求走 leader 策略并写 mainAPI 槽） ——
export function isMainDialogueRequest(payload, rt, identity = null) {
  if (isAuxiliaryRequest(payload)) return false; // 辅助/后台请求永非主对话（一律不进循环）
  const id = identity ?? resolveIdentity(payload, rt);
  return id.kind === 'lead';
}

// —— 身份解析（一次请求只解析一次，结果进 reqCtx.identity，供后续按身份分流） ——
// 字段来源：payload.purpose / payload.sessionId；
// 会话头 session.header = { id, createdAt, cwd?, parentSession?, isSeeded, origin?:'subagent',
// delegationDepth?, agentPreset? }；团队席位名经 tryMembership(agent) → { root, id, role:'lead'|'teammate', name }
// （自适应探测：存在即用、缺席即按会话头判，见 teamMembershipOf）；agent 经 agents.get(id)。
// cron 会话在 dsh-schedule 中只带 agentPreset/cwd，无 purpose/origin/delegationDepth 标记，故无法判出 'cron'。
const IDENTITY_KEYS = ['lead', 'teammate', 'subagent', 'cron', 'auto-review', 'unknown'];

/** 团队成员关系（lead/teammate 判定输入）：agents.get(sessionId) → agentTeams.tryMembership(agent)。
 * 任一服务缺席、方法不是函数或抛错 → undefined（按会话头判）。resolveIdentity 与 identityOfSession 共用。
 * 此探测是**自适应**而非硬依赖：有该方法就解析出 lead/teammate，没有就落回会话头判定，两条路都不抛。 */
function teamMembershipOf(sessionId, agents, teams) {
  if (typeof agents?.get !== 'function' || typeof teams?.tryMembership !== 'function') return undefined;
  try {
    const agent = agents.get(sessionId);
    return agent ? teams.tryMembership(agent) : undefined;
  } catch { return undefined; /* 团队服务不可用：按会话头判 */ }
}

/** 会话的**当前** agent 预设（任务类型判定输入）。会话创建头 header.agentPreset 是创建时冻结的事实，不反映中途切换；
 * 宿主注册表 agentPresets.presetForSession(session) 读的是会话投影（创建头初值 + 之后每次 `agent-preset/selected` 事件折叠），
 * 这才是「这个会话此刻跑在哪个预设下」。注册表缺席/抛错/返回空 → null（调用方回落创建头）。
 * @param {object} s 会话注册表条目。
 * @param {{get?: Function}} ctx 插件 ctx（经 ctx.get('agentPresets') 现取服务）。 */
export function currentPresetOfSession(s, ctx) {
  try {
    let svc;
    try { svc = typeof ctx?.get === 'function' ? ctx.get('agentPresets') : undefined; } catch { svc = undefined; }
    if (typeof svc?.presetForSession !== 'function') return null;
    const current = svc.presetForSession(s);
    return typeof current === 'string' && current !== '' ? current : null;
  } catch { return null; }
}

/** 会话条目 → 身份类别（resolveIdentity 的判定段；与无观测会话的席位兜底 identityOfSession 共用同一函数）：
 * 团队成员关系 lead/teammate 优先；其次会话头 origin==='subagent' 或 delegationDepth>0 → subagent；否则 lead（顶层会话）。
 * depth 取自会话头。agentPreset＝会话当前预设（currentPresetOfSession：宿主投影，反映中途切换），读不到回落创建头。
 * 调用方保证 s.header 在场。 */
function classifySessionEntry(s, membership, ctx = undefined) {
  const depth = Number.isSafeInteger(s.header.delegationDepth) ? s.header.delegationDepth : 0;
  const headerPreset = typeof s.header.agentPreset === 'string' && s.header.agentPreset !== '' ? s.header.agentPreset : null;
  const agentPreset = currentPresetOfSession(s, ctx) ?? headerPreset; // 任务类型判定输入（presetTaskMap 映射）
  let classified;
  if (membership?.role === 'lead') classified = { kind: 'lead', name: membership.name || 'lead', depth, agentPreset };
  else if (membership?.role === 'teammate') classified = { kind: 'teammate', name: membership.name || '', depth, agentPreset };
  else if (s.header.origin === 'subagent' || depth > 0) classified = { kind: 'subagent', name: '', depth, agentPreset };
  else classified = { kind: 'lead', name: '', depth, agentPreset };
  // presetAtCreation＝创建时冻结的预设名（header.agentPreset，不随中途切换/预设兜底改写）；agentPreset 是当前预设。
  // 两者不同且创建头预设在注册表查无 → 该会话的预设被兜底换过，类型判定按创建头原预设走（见 queuePlanOf）。
  // 挂成非枚举自有属性：判定/路由可读，identity 的对外形状（既有 deepEqual 契约、identity.current 回执字段）不变。
  return attachPresetAtCreation(classified, headerPreset);
}

/** 给身份对象挂非枚举自有属性 presetAtCreation（见 classifySessionEntry 注释）；返回同一对象。 */
function attachPresetAtCreation(identity, presetAtCreation) {
  Object.defineProperty(identity, 'presetAtCreation', { value: presetAtCreation, enumerable: false, writable: false, configurable: true });
  return identity;
}

export function resolveIdentity(payload, rt) {
  const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : '';
  const identity = { kind: 'unknown', name: '', sessionId, depth: 0, source: 'fallback' };
  try {
    devlog(`身份解析 进入：sessionId=${sessionId || '（空）'}，purpose=${payload?.purpose ?? '（无）'}`);
    if (payload?.purpose === 'auto-review') return { ...identity, kind: 'auto-review', source: 'payload' };
    // 无 sessionId 不得判 lead；身份不明一律 unknown，交由 intercept 直接放行原生流。
    if (!sessionId) {
      devlog('身份解析：payload.sessionId 缺失 → unknown（v4.19：不得判 lead）');
      return identity;
    }
    const ctx = rt?.ctx;
    // 护栏：宿主插件 ctx.get 在真实 waterfall 上下文对部分服务名会抛，身份解析会被 catch 吞成 unknown、
    // 整个钩子对真实请求不生效。此处包 try/catch（服务取不到＝undefined，与既有 serviceOf 口径一致）。
    const get = (name) => { try { return (ctx?.get ? ctx.get(name) : undefined) ?? ctx?.[name]; } catch { return undefined; } };
    const agents = get('agents');
    const teams = get('agentTeams');
    const sessions = get('sessions');
    let list;
    try { list = typeof sessions?.list === 'function' ? sessions.list() : undefined; } catch { list = undefined; }
    if (!Array.isArray(list)) {
      devlog(`身份解析：会话注册表不可用（sessionId=${sessionId}，sessionsType=${typeof sessions}，list=${typeof list}）→ unknown`);
      return identity;
    }
    const s = list.find((x) => x?.id === sessionId || x?.header?.id === sessionId);
    if (!s?.header) { // 查无此会话不得判 lead
      devlog(`身份解析：会话 ${sessionId} 查无 → unknown（v4.19：查无不判 lead）`);
      return identity;
    }
    // 判定段＝classifySessionEntry（与 identityOfSession 共用同一函数：无观测会话按会话推断出的席位，
    // 就是这个会话下一条请求在这里判出的席位——seatRoleOverrideOf 按 identity.kind 取列，两处必须同源）。
    // ctx 传入＝agentPreset 取会话当前预设（宿主投影，反映中途切换），读不到回落创建头。
    const classified = classifySessionEntry(s, teamMembershipOf(sessionId, agents, teams), ctx);
    // 展开只复制可枚举字段，非枚举的 presetAtCreation 须显式重挂，否则请求路径读不到创建头预设。
    return attachPresetAtCreation({ ...identity, ...classified, source: 'sessions' }, classified.presetAtCreation);
  } catch (err) {
    devlog(`身份解析 异常（按 unknown 回落放行）：${errBrief(err)}`);
    return identity;
  }
}
export function isIdentityKind(value) { return IDENTITY_KEYS.includes(value); }

/**
 * 会话注册表元数据 → 身份类别（新会话尚无请求观测时的席位兜底）。
 * 与 resolveIdentity 走同一张会话表（sessions.list）、同一个团队成员关系判定、同一个判定函数 classifySessionEntry，
 * 所以现在按会话推断的席位等于这个会话下一条请求实际读写的席位。
 * 只看会话自身、不看请求：purpose=auto-review 这类请求级判定这里没有输入，故只用于该会话还没有任何请求观测的
 * 时刻（identity.current 无观测分支）；已有观测的会话仍以观测为准。
 * 推不出 → null（sessions 服务缺席／会话不在注册表／无会话头）：调用方显示未知，不猜。
 * @param {string} sessionId 会话 id。
 * @param {{agents?: object, agentTeams?: object, sessions?: object}} [services] 宿主服务（可缺）。
 * @returns {{kind: string, name: string, depth: number, agentPreset: string|null}|null}
 */
export function identityOfSession(sessionId, { agents, agentTeams, sessions, agentPresets } = {}) {
  if (typeof sessionId !== 'string' || sessionId === '') return null;
  try {
    let list;
    try { list = typeof sessions?.list === 'function' ? sessions.list() : undefined; } catch { list = undefined; }
    if (!Array.isArray(list)) return null;
    const s = list.find((x) => x?.id === sessionId || x?.header?.id === sessionId);
    if (!s?.header) return null;
    // agentPresets（宿主注册表）在场 → agentPreset 取会话当前预设（反映中途切换），与请求路径 resolveIdentity 同源；缺席回落创建头
    const ctx = agentPresets !== undefined ? { get: (name) => (name === 'agentPresets' ? agentPresets : undefined) } : undefined;
    return classifySessionEntry(s, teamMembershipOf(sessionId, agents, agentTeams), ctx);
  } catch {
    return null;
  }
}

/** 身份类别 → 席位键（严格三类；与前端 lib/client.js SEAT_OF_IDENTITY_KIND 同映射）：lead→main、teammate→team、subagent→task；
 * 其余（unknown/cron/auto-review）→ null。区别于 api-pool.mjs poolColumnOf——那里其余身份回落 main 是「读哪个池列」的
 * 过滤口径；这里席位是 seatRoles 的写入键，设类型是写动作，席位不明不猜。 */
const SEAT_OF_IDENTITY_KIND = Object.freeze({ lead: 'main', teammate: 'team', subagent: 'task' });
export function seatOfIdentityKind(kind) {
  return typeof kind === 'string' && Object.hasOwn(SEAT_OF_IDENTITY_KIND, kind) ? SEAT_OF_IDENTITY_KIND[kind] : null;
}

// —— 身份→任务类型判定观测（对话窗口标注当前智能体类型） ——
// 目的：面板标签必须与池路由的 taskKind 同源（UI 不许另造判定）。queuePlanOf 每次判定后记一行
// （键＝请求所属会话 id），identity.current 端点只回放这行；纯观测，不参与任何路由决策。
// 上限 IDENTITY_OBS_MAX 防无界增长（超出按插入序淘汰最旧）。
const IDENTITY_OBS_MAX = 2000;
const identityObservations = new Map();
function noteIdentityObservation(row) {
  if (!row || typeof row.sessionId !== 'string' || row.sessionId === '') return;
  try {
    identityObservations.delete(row.sessionId);
    identityObservations.set(row.sessionId, row);
    while (identityObservations.size > IDENTITY_OBS_MAX) {
      const oldest = identityObservations.keys().next().value;
      if (oldest === undefined) break;
      identityObservations.delete(oldest);
    }
  } catch { /* 观测失败不阻断请求 */ }
}
export function getIdentityObservation(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return null;
  const row = identityObservations.get(sessionId);
  return row && typeof row === 'object' ? { ...row } : null;
}
export function clearIdentityObservations() { identityObservations.clear(); }

/** 身份标识 → 任务类型（无图形态）：路由同一纯函数 resolveTaskKindOf（＝taskKindOf＋「子代理/团队席拿不到标识→逻辑型兜底」）。
 * refreshIdentityObservation / notePresetSelected / unobservedSeatState 共用——面板现在显示的类型与下一条请求路由的类型
 * 是同一笔计算（抽出）。identityKind 传身份类别（lead/teammate/subagent），决定无标识时走不走兜底。
 * presetDefaults＝在册预设的现算默认表（与路由同一张：显式传入优先；缺省 null 时用最近一次请求从宿主注册表
 * 取到的 lastPresetDefaults——预设切换事件的调用方 plugin-shell 只传映射表，传不了默认表）。 */
let lastPresetDefaults = null;
function judgeIdentityKey(identityKey, presetTaskMap, identityKind = null, presetDefaults = null) {
  return resolveTaskKindOf({ payload: null, identityKey, identityKind, presetTaskMap: presetTaskMap && typeof presetTaskMap === 'object' ? presetTaskMap : {}, presetDefaults: presetDefaults ?? lastPresetDefaults });
}

/** 该任务类型对应的全局池是否非空（观测行 poolConfigured 字段；reader 缺席 → false）。 */
function poolConfiguredOf(taskKind) {
  const reader = getPoolReader();
  const modelPool = reader && typeof reader.modelPool === 'function' ? reader.modelPool() : null;
  return Array.isArray(modelPool?.pools?.[taskKind]) && modelPool.pools[taskKind].length > 0;
}

/**
 * 席位定位覆盖后的观测即时刷新（改完类型标签立刻反映新定位）：seatRole.set 写成功后由
 * 服务端（lib/index.js）调用。取该会话最近一次观测行，按新覆盖值用与路由同一纯函数 taskKindOf 重算
 * taskKind（payload 传 null＝无图；下一次真实请求会带图重算，窗口极短）。UI 不另造判定——这里用的
 * 就是路由那一个函数，只是提前到保存时刻跑。
 * · 无观测（该会话还没有被钩子处理过的请求）→ 不造观测行，返回 false（该情形的读值改由 unobservedSeatState
 * 现算，不落表）；
 * · overrideRole 非空 → identityKey＝覆盖值、override=true、setting='manual'；
 * · overrideRole 空 → 清覆盖：回退到观测行记录的自动标识 autoIdentityKey（override 前的 payload 标记
 * /角色名/preset 名），override=false、setting='auto'；
 * · poolConfigured 按注入 reader 的 modelPool 现算；taskKindSource 无图形态按 map 命中与否记 map|default
 * （带图判定随下一次真实请求恢复 'image'）。
 * @param {string} sessionId 会话 id。
 * @param {string|null} overrideRole 覆盖定位（null/''＝清除覆盖回自动）。
 * @param {Object|null} presetTaskMap 映射表（presetTaskMapStore.get()；缺省 {}）。
 * @param {Object|null} [presetDefaults] 在册预设的现算默认表（服务端经 presetsSource 现算；缺省 null＝用最近一次请求取到的）。
 * @returns {boolean} 是否刷新了观测行。
 */
export function refreshIdentityObservation(sessionId, overrideRole, presetTaskMap = null, presetDefaults = null) {
  if (typeof sessionId !== 'string' || sessionId === '') return false;
  const row = identityObservations.get(sessionId);
  if (!row || typeof row !== 'object') return false;
  try {
    const role = typeof overrideRole === 'string' ? overrideRole.trim() : '';
    const overridden = role !== '';
    const identityKey = overridden ? role : (typeof row.autoIdentityKey === 'string' && row.autoIdentityKey !== '' ? row.autoIdentityKey : (row.identityKey ?? null));
    const { taskKind, taskKindSource } = judgeIdentityKey(identityKey, presetTaskMap, typeof row.identityKind === 'string' ? row.identityKind : null, presetDefaults);
    const next = {
      ...row,
      identityKey: identityKey ?? null,
      taskKind,
      taskKindSource,
      source: overridden ? 'seat-override' : (row.autoSource ?? row.source),
      autoSource: overridden ? (row.autoSource ?? (row.source !== 'seat-override' ? row.source : 'fallback')) : (row.autoSource ?? row.source),
      poolConfigured: poolConfiguredOf(taskKind),
      override: overridden,
      overrideRole: overridden ? role : null,
      setting: overridden ? 'manual' : 'auto',
      at: new Date().toISOString(),
    };
    noteIdentityObservation(next);
    return true;
  } catch {
    return false; // 刷新失败不阻断保存主流程
  }
}

/** 会话预设变更后的观测即时刷新（其他插件或用户在会话中途切换 agent 预设——宿主以 `agent-preset/selected`
 * 会话事件广播——类型标签必须跟上，不能等下一次 LLM 请求）。
 * 取该会话最近一次观测行，按「新预设名」用与路由同一纯函数 taskKindOf 重算 taskKind。
 * · 无观测（该会话还没有被钩子处理过的请求）→ 不造观测行，返回 false；
 * · agentPreset 非字符串（事件缺 data / 字段不是字符串）→ 视为畸形事件，不改任何状态，返回 false
 *   （宿主契约：'agent-preset/selected' 恒带 { agentPreset: string }；空串不等于「清空预设」，没有这种语义）；
 * · 手选席位定位在场（override=true）→ 定位优先于预设，预设变更不改判定，只更新 agentPreset 字段，返回 'kept'；
 * · 否则 identityKey＝新预设名（payload 标记若存在仍优先——它由请求自带，与预设无关）、override=false、setting='auto'。
 * @param {string} sessionId 会话 id。
 * @param {string|null} agentPreset 新预设名。
 * @param {Object|null} presetTaskMap 映射表（presetTaskMapStore.get()；缺省 {}）。
 * @param {Object|null} [presetDefaults] 在册预设的现算默认表（缺省 null＝用最近一次请求取到的）。
 * @returns {boolean|string} false＝无观测或畸形事件；true＝已重算；'kept'＝手选定位优先、仅更新预设字段。
 */
export function notePresetSelected(sessionId, agentPreset, presetTaskMap = null, presetDefaults = null) {
  if (typeof sessionId !== 'string' || sessionId === '') return false;
  if (typeof agentPreset !== 'string' || agentPreset.trim() === '') return false;
  const row = identityObservations.get(sessionId);
  if (!row || typeof row !== 'object') return false;
  try {
    const preset = agentPreset.trim();
    const payloadKey = typeof row.autoIdentityKey === 'string' && row.autoIdentityKey !== '' && row.autoSource === 'payload-mark' ? row.autoIdentityKey : null;
    const overridden = row.override === true;
    const next = { ...row, agentPreset: preset };
    if (overridden) { noteIdentityObservation(next); return 'kept'; }
    const identityKey = payloadKey ?? preset;
    const { taskKind, taskKindSource } = judgeIdentityKey(identityKey, presetTaskMap, typeof row.identityKind === 'string' ? row.identityKind : null, presetDefaults);
    next.identityKey = identityKey ?? null;
    next.taskKind = taskKind;
    next.taskKindSource = taskKindSource;
    next.source = payloadKey !== null ? 'payload-mark' : (preset !== null ? 'preset' : 'fallback');
    next.autoIdentityKey = identityKey ?? null;
    next.autoSource = next.source;
    next.poolConfigured = poolConfiguredOf(taskKind);
    next.at = new Date().toISOString();
    noteIdentityObservation(next);
    return true;
  } catch {
    return false; // 刷新失败不阻断广播
  }
}

/**
 * 无观测会话的席位状态：该会话还没有任何被钩子处理过的
 * 请求时，identity.current 的回答依据。不落观测表（观测行只记真实请求）；全部现算：
 * · 席位：identityOfSession 按会话注册表推断 → seatOfIdentityKind（严格三类）；推不出 → seat=null
 * （面板显示当前席位未知，不猜）；
 * · 该席位已有手动定位（seatRoles[seat] 非空）→ 按路由同一判定给出下一条请求将用的类型
 * ——用户在新会话里设了类型，标签与面板必须立刻看得到；
 * · 无手动定位 → 按会话**当前预设**走路由同一判定给出自动类型（auto，非覆盖）——标签与对话的代理类型
 *   同步（中途切换预设后无需发请求即可看到）；预设名为空（老会话头／老宿主）→ override=null、auto=null
 *   （面板显示尚未判定，但席位已知，可直接设定）。
 * @param {string} sessionId 会话 id。
 * @param {{agents?: object, agentTeams?: object, sessions?: object}} [services] 宿主服务（可缺）。
 * @param {Object|null} [seatRoles] 该会话的席位定位覆盖 { main?, team?, task? }（pool store getSeatRoles；无 → null）。
 * @param {Object|null} [presetTaskMap] 映射表（缺省 {}）。
 * @param {Object|null} [presetDefaults] 在册预设的现算默认表（缺省 null＝用最近一次请求取到的；与路由同源）。
 * @returns {{identity: {kind: string, name: string, depth: number, agentPreset: string|null}|null, seat: string|null,
 * override: {identityKey: string, taskKind: string, taskKindSource: string, source: 'seat-override', overrideRole: string, poolConfigured: boolean}|null}}
 */
export function unobservedSeatState(sessionId, services = {}, seatRoles = null, presetTaskMap = null, presetDefaults = null) {
  const identity = identityOfSession(sessionId, services);
  const seat = identity ? seatOfIdentityKind(identity.kind) : null;
  if (seat === null) return { identity, seat: null, override: null, auto: null };
  const role = seatRoles && typeof seatRoles === 'object' && typeof seatRoles[seat] === 'string' ? seatRoles[seat].trim() : '';
  if (role !== '') {
    const { taskKind, taskKindSource } = judgeIdentityKey(role, presetTaskMap, identity ? identity.kind : null, presetDefaults);
    return {
      identity,
      seat,
      override: { identityKey: role, taskKind, taskKindSource, source: 'seat-override', overrideRole: role, poolConfigured: poolConfiguredOf(taskKind) },
      auto: null,
    };
  }
  // 无手动定位：按会话当前预设名给出自动类型（与下一条请求的路由判定同源；兜底层由判定函数按 identityKind 自守，主对话不兜底）
  const preset = typeof identity?.agentPreset === 'string' ? identity.agentPreset.trim() : '';
  if (preset === '') return { identity, seat, override: null, auto: null };
  const { taskKind, taskKindSource } = resolveTaskKindOf({ payload: null, identityKey: preset, identityKind: identity.kind, presetTaskMap: presetTaskMap && typeof presetTaskMap === 'object' ? presetTaskMap : {}, presetDefaults: presetDefaults ?? lastPresetDefaults });
  return {
    identity,
    seat,
    override: null,
    auto: { identityKey: preset, taskKind, taskKindSource, source: 'preset', poolConfigured: poolConfiguredOf(taskKind) },
  };
}

export function pickApi(payload) {
  return payload?.provider ? { provider: payload.provider, model: payload.model || '' } : null;
}
/** 请求 payload 的路由（含强度）：pickApi 只取 provider/model（注册表/队列键口径不变）；实时比对与
 * requestUpdates 登记需要强度——payload.reasoningEffort 是宿主为本请求解析出的最终档位，非空字符串才带。 */
function payloadRouteOf(payload) {
  const api = pickApi(payload);
  if (api && typeof payload?.reasoningEffort === 'string' && payload.reasoningEffort) api.reasoningEffort = payload.reasoningEffort;
  return api;
}

// —— mainAPI 按 leader 会话分槽，禁止跨工作区/跨子代理覆写 ——
// 依据（单键 state 被任意 payload 覆写、15 分钟内两条 leader 互相覆盖；
// options.sessionId 可达、leader 会话 id 可由 parentSession 链或
// team membership root 取得）。state 结构：
// { mainApis: { "<leaderSessionId>": { provider, model, source, updatedAt, writerSessionId } },
// mainApi?: <旧单键，只读 fallback，不参与分槽写入> }
// 写入条件（缺一不可）：payload.sessionId 存在、resolveIdentity(payload).kind==='lead'（非子代理/非辅助请求）；
// 写入键＝leader 会话 id。读取顺序：本请求 payload → mainApis[leaderId] → model.current()（次级正源）→
// 旧单键 mainApi → state 旧形态；全链为空时 maintainQueue 以本请求 payload 末位兜底入列并标
// mainApiSource='payload-fallback'。迁移：旧单键不删除、只作 fallback；首次写入分槽记 devlog。
function serviceOf(rt, name) {
  try { return rt?.ctx?.get ? rt.ctx.get(name) : rt?.ctx?.[name]; } catch { return undefined; }
}
function sessionHeaderById(rt, id) {
  if (!id) return null;
  const sessions = serviceOf(rt, 'sessions');
  try {
    const s = typeof sessions?.get === 'function' ? sessions.get(id) : undefined;
    if (s?.header) return s.header;
  } catch { /* 句柄不可用：退 list 查找 */ }
  try {
    const list = typeof sessions?.list === 'function' ? sessions.list() : undefined;
    if (Array.isArray(list)) {
      const s = list.find((x) => x?.id === id || x?.header?.id === id);
      if (s?.header) return s.header;
    }
  } catch { /* 查不到按缺省 */ }
  return null;
}
/** 请求态父链查询——登记端第三级：与 resolveIdentity / resolveLeaderSessionIdFresh
 * **同一条请求态取服务路径**（serviceOf(rt, name) 现查 + sessionHeaderById 的 sessions.get→list 查找），不另起 attach 期的路。
 * 会话头 parentSession 优先；查不到再看团队成员关系（tryMembership 的 root.session.id / root.id，与 leader 解析同源；
 * 该方法是自适应探测——两版基线均无，见 §B.6）。
 * 只查内存活表；查不到/抛错 → null，永不抛。 */
export function parentSessionViaRequestState(sid, rt) {
  if (typeof sid !== 'string' || sid === '') return null;
  try {
    const p = sessionHeaderById(rt, sid)?.parentSession;
    if (typeof p === 'string' && p !== '' && p !== sid) return p;
  } catch { /* 回落团队关系 */ }
  try {
    const agents = serviceOf(rt, 'agents');
    const teams = serviceOf(rt, 'agentTeams');
    if (typeof agents?.get === 'function' && typeof teams?.tryMembership === 'function') {
      const agent = agents.get(sid);
      const m = agent ? teams.tryMembership(agent) : undefined;
      const rootId = m?.root?.session?.id ?? m?.root?.id;
      if (typeof rootId === 'string' && rootId !== '' && rootId !== sid) return rootId;
    }
  } catch { /* 回落 null */ }
  return null;
}
/** leader 会话 id 解析：leader 自身＝本请求 sessionId；
 * 子代理/队友＝agentTeams.tryMembership(agent).root.session.id 优先（自适应探测：两版基线均无，见 §B.6），
 * 其次会话头 parentSession 链根；
 * 取不到只 devlog、返回 null（绝不抛错、绝不猜）。 */
export function resolveLeaderSessionId(reqCtx = null) {
  // 每请求只解析一次——分段等待与每轮重建都会调用本函数，若每次都重新解析 team membership／
  // parentSession 链，既浪费服务调用，也违背身份只解析一次的口径。缓存写在 reqCtx 上（每请求一份），
  // 分槽内容本身仍每段重读（readLeaderMainApi 读 state），所以 leader 切 API 立即生效不受缓存影响。
  if (reqCtx && typeof reqCtx === 'object' && reqCtx.leaderIdResolved === true) return reqCtx.leaderId || null;
  const resolved = resolveLeaderSessionIdFresh(reqCtx);
  if (reqCtx && typeof reqCtx === 'object') { reqCtx.leaderIdResolved = true; reqCtx.leaderId = resolved ?? ''; }
  return resolved ?? null;
}
function resolveLeaderSessionIdFresh(reqCtx = null) {
  const identity = reqCtx?.identity ?? {};
  const sessionId = typeof identity.sessionId === 'string' && identity.sessionId
    ? identity.sessionId
    : (typeof reqCtx?.payload?.sessionId === 'string' ? reqCtx.payload.sessionId : '');
  if (!sessionId) { devlog('leader 解析：无 sessionId → 取不到（本次不写分槽）'); return null; }
  if (identity.kind === 'lead') return sessionId;
  const rt = reqCtx?.rt;
  try {
    const agents = serviceOf(rt, 'agents');
    const teams = serviceOf(rt, 'agentTeams');
    if (typeof agents?.get === 'function' && typeof teams?.tryMembership === 'function') {
      const agent = agents.get(sessionId);
      const m = agent ? teams.tryMembership(agent) : undefined;
      const rootId = m?.root?.session?.id ?? m?.root?.id;
      if (typeof rootId === 'string' && rootId) {
        devlog(`leader 解析（team root）：${sessionId} → ${rootId}`);
        return rootId;
      }
    }
  } catch (err) {
    devlog(`leader 解析：team membership 不可用（${errBrief(err)}），改走 parentSession 链`);
  }
  let cur = sessionId;
  const seen = new Set();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const header = sessionHeaderById(rt, cur);
    if (!header) { devlog(`leader 解析：会话 ${cur} 查无会话头，parentSession 链止步`); break; }
    const parent = typeof header.parentSession === 'string' && header.parentSession ? header.parentSession : '';
    if (!parent) {
      if (cur !== sessionId) { devlog(`leader 解析（parentSession 链根）：${sessionId} → ${cur}`); return cur; }
      break;
    }
    cur = parent;
  }
  devlog(`leader 解析：取不到（sessionId=${sessionId}，identity=${identity.kind ?? 'unknown'}）`);
  return null;
}
function mainApisOf(st) {
  const m = st?.mainApis;
  return m && typeof m === 'object' && !Array.isArray(m) ? m : {};
}
function apiFromSlot(slot) {
  if (!slot || typeof slot !== 'object' || typeof slot.provider !== 'string' || !slot.provider) return null;
  return { provider: slot.provider, model: typeof slot.model === 'string' ? slot.model : '' };
}
/** 只读：按 leader 会话 id 读分槽；无槽返回 null。 */
export function readLeaderMainApi(leaderSessionId) {
  if (typeof leaderSessionId !== 'string' || !leaderSessionId) return null;
  return apiFromSlot(mainApisOf(readState())[leaderSessionId]);
}
// —— 子代理上次胜出 API 记忆（docs/ROUTE_RESOLUTION.md）——
// 语义：
// · 子代理默认 API（进循环前那次直通）永远是上次的；没有上次才兜底读 leader 手选槽。
// · 仅子代理/队友记、键＝请求自身 sessionId；主代理不读不写（每次判断独立，不受历史影响）。
// · 建队顺序与默认 API 是谁无关——本记忆只用于入口 cur，不进建队。
// · 结构 lastWinners[sid] = { provider, model, at }。持久化在 STATE_FILE。绝不写回会话默认 model。
export function readLastWinner(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return null;
  const w = readState().lastWinners;
  if (!w || typeof w !== 'object' || Array.isArray(w)) return null;
  const entry = w[sessionId];
  if (!entry || typeof entry.provider !== 'string' || !entry.provider) return null;
  return { api: { provider: entry.provider, model: typeof entry.model === 'string' ? entry.model : '' }, at: entry.at ?? null };
}
/** 记录子代理上次胜出 API。仅 identity.kind==='subagent'|'teammate' 写入自身 sid；主代理直接跳过。
 * 幂等：provider/model 未变不落盘。绝不抛错（不阻断内容流返回）。 */
export function rememberLastWinner(reqCtx, api) {
  try {
    if (!api?.provider) return false;
    const kind = reqCtx?.identity?.kind;
    if (kind !== 'subagent' && kind !== 'teammate') {
      devlog(`上次胜出记忆 跳过：身份 ${kind ?? 'unknown'} 非子代理/队友（主代理每次独立选择，不沿用上次胜出记忆）`);
      return false;
    }
    const sid = reqCtx?.identity?.sessionId ?? reqCtx?.payload?.sessionId;
    if (typeof sid !== 'string' || !sid) { devlog('上次胜出记忆 跳过：自身会话 id 取不到'); return false; }
    const st = readState();
    const winners = (st.lastWinners && typeof st.lastWinners === 'object' && !Array.isArray(st.lastWinners)) ? st.lastWinners : {};
    const prev = winners[sid];
    if (prev && prev.provider === api.provider && prev.model === (api.model ?? '')) return false;
    winners[sid] = { provider: api.provider, model: typeof api.model === 'string' ? api.model : '', at: new Date().toISOString() };
    st.lastWinners = winners;
    writeState(st);
    devlog(`上次胜出记忆：${sid} ← ${api.provider} / ${api.model}`);
    return true;
  } catch (err) {
    devlog(`上次胜出记忆 异常（不阻断）：${errBrief(err)}`);
    return false;
  }
}
/** 分槽写入（唯一写入口）：仅身份确证 lead 的请求可写；写入键＝leader 会话 id；
 * 旧单键 mainApi 不删除、不被改写（只读 fallback）。幂等：provider/model/source 均未变不落盘。
 * 可选第 4 参 asLeaderSessionId（轮询写入口）：非空＝调用方是等待中的观察者（如子代理
 * 循环的等待段），值取自该 leader 会话自己的 model.current()（不是调用方请求的 payload）——写入键与
 * writerSessionId 均＝该 leader 会话 id，不经 lead 身份请求通道；请求侧写入边界
 * （子代理/未知请求不得以自身 payload 写槽）不变。 */
export function writeLeaderMainApi(reqCtx, api, source, asLeaderSessionId = '') {
  try {
    if (!api?.provider) return false;
    if (isAuxiliaryRequest(reqCtx?.payload)) { devlog('mainAPI 分槽写入拒绝：辅助/后台请求不得写'); return false; }
    const identity = reqCtx?.identity ?? {};
    const pollKey = typeof asLeaderSessionId === 'string' ? asLeaderSessionId.trim() : '';
    let leaderId = null;
    if (pollKey) {
      leaderId = pollKey; // 轮询写入口：写入键＝被观察的 leader 会话 id（见函数头注释）
    } else {
      if (identity.kind !== 'lead') {
        devlog(`mainAPI 分槽写入拒绝：身份 ${identity.kind ?? 'unknown'} 非 lead（子代理/未知请求只读）`);
        return false;
      }
      leaderId = resolveLeaderSessionId(reqCtx);
    }
    if (!leaderId) { devlog('mainAPI 分槽写入跳过：leader 会话 id 取不到（本次不落盘）'); return false; }
    const st = readState();
    const slots = mainApisOf(st);
    st.mainApis = slots;
    const model = typeof api.model === 'string' ? api.model : '';
    const effort = typeof api.reasoningEffort === 'string' && api.reasoningEffort ? api.reasoningEffort : undefined; // 可缺省：仅带强度时写入
    const prev = slots[leaderId];
    if (prev && prev.provider === api.provider && prev.model === model && prev.source === source && prev.reasoningEffort === effort) return false;
    slots[leaderId] = {
      provider: api.provider,
      model,
      source,
      reasoningEffort: effort, // undefined＝无强度：显式覆盖旧值（落盘 JSON 序列化时该键省略，不残留脏值）
      updatedAt: new Date().toISOString(),
      writerSessionId: pollKey ? leaderId : (typeof identity.sessionId === 'string' && identity.sessionId ? identity.sessionId : leaderId),
    };
    writeState(st);
    devlog(`mainAPI 分槽写入：mainApis[${leaderId}] ← ${api.provider} / ${model}${effort ? ` / ${effort}` : ''}（source=${source}）`);
    if (!prev) devlog(`mainAPI 分槽首次写入：leader=${leaderId}；旧单键 mainApi 保留为只读 fallback（迁移口径）`);
    return true;
  } catch (err) {
    devlog(`mainAPI 分槽写入异常（不阻断）：${errBrief(err)}`);
    return false;
  }
}
/** 旧单键 / state 旧形态（只读 fallback）：新代码不写 mainApi，历史值与旧档格式继续可读。 */
export function legacyMainApiOf(st = null) {
  const s = st ?? readState();
  if (s?.mainApi && typeof s.mainApi.provider === 'string' && s.mainApi.provider) {
    return { provider: s.mainApi.provider, model: typeof s.mainApi.model === 'string' ? s.mainApi.model : '' };
  }
  if (typeof s?.provider === 'string' && s.provider) return { provider: s.provider, model: typeof s.model === 'string' ? s.model : '' };
  return null;
}
/** 旧观察写回退役——`mainApi` 只读 fallback（分槽写入见 writeLeaderMainApi），任何请求不得再写旧单键。
 * 保留为只读访问器（旧调用点/兼容），返回旧单键或 state 旧形态，无值返回 null。 */
export function getMainApi() {
  return legacyMainApiOf(readState());
}

// —— mainAPI 正源两级——首选请求 payload、次级宿主同款 model.current() ——
//，「mainAPI＝leader 会话实际采用的 API；所有 agent（leader 与全部子代理）
// 任何情况下必须拿到可用 mainAPI，取不到不可接受」。正源依据：
// ①主对话请求的 payload.provider/model＝宿主为本请求解析的最终值（dsh-agent-loop/lib/index.js:671 取
// model.current()、:1000-1001 禁改 provider/model、dsh-llm/lib/index.js:2329 按此选适配器）；
// ②请求不在场时宿主同款调用是 agents.get(sessionId).model.current()（会话级 model/selection 投影优先，
// dsh-agent/lib/types/model-selection.js:93-96）；
// ③agentDefaultModel.currentSelection() 只读全局默认配置（dsh-agent-default-model/lib/index.js:38-45），
// 不含会话级选择，不能作为建队正源。
/** 次级正源：宿主同款 model.current()（与 agent-loop preStep 同一方法，dsh-agent-loop/lib/index.js:671）。
 * 返回 { provider, model, reasoningEffort? } 或 undefined（宿主类型 dsh-agent/lib/types/model-selection.js:81-87，
 * 结构按宿主类型定义核对，不猜字段）；插件侧归一为 { provider, model, reasoningEffort? } 或 null
 * （reasoningEffort 为非空字符串时带上——手动改强度与换模型同样重置循环，比对经 routeKeyOf）。
 * 故障护栏（所有故障形态按不可达回落，绝不抛错、绝不挂起）：
 * 服务/句柄不可得 → null；current() 抛错 → catch 打 devlog 返 null；返回 thenable（挂起/超时形态——宿主
 * 实现为同步，此为故障注入或异常形态）→ 不等待、打 devlog 返 null；返回无 provider 空值 → null。 */
export function sessionModelCurrentOf(reqCtx = null) {
  const sessionId = reqCtx?.identity?.sessionId ?? reqCtx?.payload?.sessionId ?? '';
  try {
    const rt = reqCtx?.rt;
    const agents = rt?.ctx?.get ? rt.ctx.get('agents') : rt?.ctx?.agents;
    const agent = typeof agents?.get === 'function' && sessionId ? agents.get(sessionId) : undefined;
    const model = agent?.model;
    if (!model || typeof model.current !== 'function') {
      devlog(`mainAPI 次级正源不可达：agents.get(${sessionId || '无会话'}).model.current 不存在`);
      return null;
    }
    const sel = model.current();
    if (sel && typeof sel.then === 'function') {
      devlog('mainAPI 次级正源返回 thenable（挂起/超时形态）：不等待，按不可达回落');
      return null;
    }
    if (sel && typeof sel === 'object' && typeof sel.provider === 'string' && sel.provider) {
      return { provider: sel.provider, model: typeof sel.model === 'string' ? sel.model : '', ...(typeof sel.reasoningEffort === 'string' && sel.reasoningEffort ? { reasoningEffort: sel.reasoningEffort } : {}) };
    }
    devlog(`mainAPI 次级正源无值（current() → ${sel === undefined ? 'undefined' : sel === null ? 'null' : '非路由形状'}）`);
    return null;
  } catch (err) {
    devlog(`mainAPI 次级正源 model.current() 抛错（${errBrief(err)}），按不可达回落`);
    return null;
  }
}
/** 建队用 mainAPI（读取顺序）：本请求 payload → mainApis[leaderId] 分槽 → model.current()（
 * 次级正源）→ 旧单键 mainApi → state 旧形态；全部为空 → null（maintainQueue 维护②跳过，子代理/身份在场时
 * 由请求 provider 末位兜底入列并标 mainApiSource='payload-fallback'）。
 * 写入只发生在身份确证 lead 的请求上（writeLeaderMainApi 内再校验），子代理/未知请求只读不写。
 * 主对话请求 provider 无条件入列的自愈保留在 maintainQueue（防御层）。 */
export function resolveMainApiForQueue(reqCtx = null, trace = null) {
  // payload 基线每次现取 pickApi(reqCtx.payload)，不读 reqCtx.requestApi——该属性
  // 是 intercept 组装的 reqCtx 上的惰性 getter，leader 口径返回 model.current 覆盖后的当下路由，若在此直接
  // 取用，与 model.current() 的比对恒等、覆盖永不发生。手搓 reqCtx（测试/直调）只有 requestApi 数据属性、
  // payload 缺席时仍按原语义回落 requestApi。
  // lead 身份且等待段已采纳在跑路由（requestApiOverride，见 syncMainApiOnWait 与
  // defineRequestApiGetter 的 set 通道）时，首跳值取采纳值——否则 model.current 不可读的形态下每段
  // maintainQueue 的幂等回写会把刚按后来者 payload 写下的槽翻回旧 payload。
  const adoptedApi = reqCtx?.identity?.kind === 'lead' ? (reqCtx?.requestApiOverride ?? null) : null;
  const requestApi = adoptedApi ?? payloadRouteOf(reqCtx?.payload) ?? reqCtx?.requestApi ?? null;
  if (requestApi) {
    // leader 切换 API 后，新 API 要实时进入其旗下所有子代理的可用范围：
    // leader 不再由 payload 一票通过——与宿主同款 model.current()（sessionModelCurrentOf，带全套故障护栏）实时比对，
    // 不一致时以 model.current() 为准（覆盖），服务不可得（null）回落 payload。等待段每段重建与每轮重建都
    // 经此处，leader 的切换由此进入在跑循环。非 lead（子代理/队友/直调）payload 仍为首选正源。
    if (reqCtx?.identity?.kind === 'lead') {
      const current = sessionModelCurrentOf(reqCtx);
      if (current && routeKeyOf(current) !== routeKeyOf(requestApi)) {
        writeLeaderMainApi(reqCtx, current, 'model-current');
        devlog(`mainAPI 解析（leader 实时比对）：payload=${keyOf(requestApi)} 与 model.current()=${keyOf(current)} 不一致，以 model.current() 为准（mainApiSource='model-current'）`);
        if (trace) trace.source = 'model-current'; // 来源枚举内的 model-current（建队与台账 sources 共用）
        // 换档台账行——只在本次切换的首个采纳点落一次；后续每轮/每段重建键不变，不重复落
        if (reqCtx && typeof reqCtx === 'object' && routeKeyOf(reqCtx.adoptedMainApi ?? requestApi) !== routeKeyOf(current)) {
          appendSwitchFollowedRow(reqCtx, reqCtx.adoptedMainApi ?? requestApi, current);
        }
        if (reqCtx && typeof reqCtx === 'object') reqCtx.adoptedMainApi = apiWithEffort(current);
        return current;
      }
      if (reqCtx && typeof reqCtx === 'object') reqCtx.adoptedMainApi = apiWithEffort(requestApi);
      // 主代理不采 last-winner 记忆（见 docs/ROUTE_RESOLUTION.md）：
      // 主对话解析链只有 payload → 槽 → model.current → 旧 state。
      // 实时比对未覆盖（current 不可得或键一致）时，
      // 在跑路由被等待段刷新为 model.current 的口径（reqCtx.requestApiSource==='model-current'，见
      // syncMainApiOnWait）沿用写链标注——槽 source 与台账 sources 沿刷新口径写，否则每段 maintainQueue 的
      // 幂等回写会把刚写下的 'model-current' 槽翻回 'payload'；未刷新时行为不变（枚举不新增）。
      const hopSource = reqCtx?.requestApiSource === 'model-current' ? 'model-current' : 'payload';
      writeLeaderMainApi(reqCtx, requestApi, hopSource);
      if (hopSource === 'model-current' && trace) trace.source = 'model-current'; // 刷新贯通到台账 sources（实时比对已设则不覆盖）
    }
    devlog(`mainAPI 解析（首选 payload）：${keyOf(requestApi)}${reqCtx?.identity?.kind === 'lead' && reqCtx?.requestApiSource === 'model-current' ? '（主对话路由刷新：model-current）' : ''}`);
    if (trace && trace.source !== 'model-current') trace.source = 'request-payload'; // 来源标注（queuePlanOf 建队用）
    return requestApi;
  }
  const leaderId = resolveLeaderSessionId(reqCtx);
  const fromSlot = leaderId ? readLeaderMainApi(leaderId) : null;
  if (fromSlot) {
    devlog(`mainAPI 解析（分槽 mainApis[${leaderId}]）：${keyOf(fromSlot)}`);
    if (trace) trace.source = 'leader-slot';
    return fromSlot;
  }
  const current = sessionModelCurrentOf(reqCtx);
  if (current) {
    if (reqCtx?.identity?.kind === 'lead') writeLeaderMainApi(reqCtx, current, 'model-current');
    devlog(`mainAPI 解析（次级 model.current）：${keyOf(current)}`);
    if (trace) trace.source = 'model-current';
    return current;
  }
  const fromState = legacyMainApiOf();
  if (fromState) devlog(`mainAPI 解析（回落旧单键/旧形态 state）：${keyOf(fromState)}`);
  else devlog('mainAPI 解析：payload、分槽、model.current、旧 state 均无值');
  if (trace) trace.source = 'legacy-state';
  return fromState;
}

// —— 注册表（v3） ——
export function keyOf(a) { return `${a.provider}::${a.model}`; }
/** 路由键＝provider::model::reasoningEffort（强度为非空字符串时带上，否则空尾段）。仅用于「路由是否变化」
 * 的比对（等待段唤醒、实时比对、跟随者采纳、分槽幂等）：手动改强度与换模型同样视为路由变化、重置循环。
 * keyOf 不变——注册表/台账/内容缓存/池键仍用 provider::model。 */
export function routeKeyOf(a) { return `${a.provider}::${a.model}::${typeof a?.reasoningEffort === 'string' ? a.reasoningEffort : ''}`; }
/** {provider, model[, reasoningEffort]} 归一：强度为非空字符串才带（分槽值/采纳值同口径）。 */
function apiWithEffort(a) {
  const out = { provider: a.provider, model: typeof a.model === 'string' ? a.model : '' };
  if (typeof a?.reasoningEffort === 'string' && a.reasoningEffort) out.reasoningEffort = a.reasoningEffort;
  return out;
}
export function loadRegistry() { return readJson(REGISTRY_FILE).apis || []; }
export function saveRegistry(apis) { writeJson(REGISTRY_FILE, { apis }); }
export function registerApi(apis, api) { // 无则增（available 默认 false），有则不动，返回是否新增
  if (!api || apis.some((e) => keyOf(e) === keyOf(api))) return false;
  apis.push({ provider: api.provider, model: api.model, available: false });
  return true;
}

// —— 队列维护（按身份编排——每项带来源标注，leader 分槽优先） ——
/**
  * 建队计划（身份编排；全局池决定顺序和可用，对话池决定可用，主对话手选优先，
 * 其他首选兜底——其他首选兜底即首选池，池全不可用才兜底）。候选计算整体委托 api-pool.mjs planCandidates（纯函数），
 * 本函数只负责按身份拼装手选豁免面与兜底素材。items 顺序＝队列可用项的优先级：
 * · 池内候选（source='model-pool'）＝全局池[taskKind] ∩ 对话池对应列 ∩ apiSwitches，**保持全局池顺序**（全局池决定可用与顺序）。
 * · leader 请求（isMainDialogue===true 或 identity.kind==='lead'）：items＝[手选 mainAPI（候选首位，request-payload）]＋[池内候选]。
 * leader 队列中始终只有手选 mainAPI 与主对话设置的 API 池；允许清单不参与。手选豁免池过滤，并 override apiSwitches 的
 * 手动取消勾选（disabled）与未登记（unmanaged），**但不 override 禁用时段**：
 * 手选 provider 落在禁用段 → 在 all 里仍占首位但 available=false、reason=outside-window|invalid-window，items 自动顺位到
 * 池内下一个有效项（判定 manualPickAvailability）。该类型池为空 → 只有手选。
 * · 子代理/队友请求（identity.kind==='subagent'|'teammate'）：items＝[leader 分槽（leader-slot，手选豁免面，承载主对话手选结果，
 * 仍排第一且不受全局池约束）]＋[池内候选]＋[本请求自身 payload（request-payload，手选豁免面，保证可发可打断；恒入队，不随池空变化）]
 * ＋[仅当池内候选为空时的兜底：允许清单逐项（allowlist）；本请求 payload 不在场（维护时机/直调）时再加 model-current 与旧 state
 * ——兜底项不受必须在全局池约束（池空时无路可走），但仍过对话池与总开关]。池内候选非空时允许清单与回落值不再入队
 * （被全局池排除的记 excludedByPool）。
 * · 未知身份/无 reqCtx 的直调口径：与 subagent 同构——[mainAPI 链产物（payload→分槽→model.current→旧 state，豁免面）]
 * ＋[池内候选]＋[仅当池内候选为空时的允许清单兜底]；unknown 身份的会话池列回落 main（保持现状）。
 * 来源枚举（台账 sources 与 devlog 共用）：request-payload／leader-slot／allowlist／model-current／legacy-state／
 * model-pool（全局池候选）／
 * last-winner（会话级最近胜出 API 记忆，leader 解析次优先源，见 resolveMainApiForQueue）。
 * 任务类型判定：席位定位覆盖最高优先（seatRoleOverrideOf 经 poolReader.seatRole 按会话自身
 * sessionId＋席位取覆盖值，压过 payload 标记与角色名/preset 名；主对话覆盖不传子代理，带图仍 multimodal）；
 * 其次 payload.messages[0] 里的 `[api-master:identity <key>]` 标记行（identityKeyFromPayload，adaptForApi
 * 写在发送拷贝上）；无标记回落 identityKeyOf(identity)（团队角色名覆盖 preset 名）；都拿不到 → taskKind='normal'。
 * taskKindOf：请求含 image → multimodal（身份优先、带图改走多模态）；否则 presetTaskMap[identityKey]（用户改过的）；
 * 在册预设按特征词现算的默认（reqCtx.presetDefaults，presetRegistryFacts）；未命中 → normal；子代理/团队席拿不到任何身份标识 → logic（resolveTaskKindOf 兜底）。
 * 槽键＝leaderId（面板按「本对话」配池，子代理沿 resolveLeaderSessionId 取其 leader 的槽）。
 * 无请求级缓存：会话池允许集、
 * 映射表、全局模型池、apiSwitches 表均在每次 queuePlanOf 现算——等待段每 LOOP_WAIT_SEGMENT_MS 维护一次，池变化 ≤ 一段内生效。
 * （resolveLeaderSessionId 的每请求只解析一次缓存与池无关，保留。）
 * 可观测性：
 * · excludedBySwitch[{provider, model, source, reason}]＝被总开关剔除的自动候选与池内候选，reason ∈
 * unmanaged|disabled|outside-window|invalid-window；手选来源（leader-slot/request-payload）永不进该表——手选进禁用段是
  * 属于暂时不可用而非被剔除，记在 all[] 条目的 reason 字段上。
 * · all[] 每项带 reason：有效且无覆盖 → null；手选 override 可用 → manual-override:disabled|manual-override:unmanaged；
 * 手选进禁用段 → outside-window|invalid-window；池内无效 → pool-unchecked|session-pool|开关原因（UI/台账可读）。
 * · excludedByPool[{provider, model, source, reason:'not-in-task-pool'}]＝池内候选非空时，允许清单/回落值里不在全局池的项
 * （真正被全局池排除的；池空走兜底时不记）。三分支恒为数组。
 */
export function queuePlanOf(reqCtx = null) {
  const identity = reqCtx?.identity ?? null;
  const kind = typeof identity?.kind === 'string' ? identity.kind : 'unknown';
  const isLeader = reqCtx?.isMainDialogue === true || kind === 'lead';
  const requestApi = pickApi(reqCtx?.payload) ?? reqCtx?.requestApi ?? null; // raw payload 基线每次现取（不经惰性 getter，理由见 resolveMainApiForQueue；手搓 reqCtx 的 requestApi 数据属性仍兼容回落）
  const leaderId = resolveLeaderSessionId(reqCtx); // 每请求只解析一次（缓存见该函数）
  const all = [];   // 全量队列（含无效项，按池顺序）：维护时按 available 打标记用（队列是全的）
  const excludedBySwitch = []; // 被总开关标无效的候选（自动候选 + 池内候选；手选豁免不进此表）
  const excludedByPool = [];   // 被全局池排除的候选（池内有有效项时允许清单/回落值不在全局池的项）
  /** 入队（同键去重）。available=false 的条目仍进 all（队列是全的），只是不进 items；reason 写在条目上供 UI/台账读
 * （null＝有效且无覆盖；manual-override:*＝手选 override 可用；outside-window|invalid-window＝手选进禁用段暂不可用；
 * 池内无效项沿用 planCandidates 的 pool-unchecked|session-pool|开关原因）。
 * 已存在：只升不降、位置不动——手选 add(..., false) 不会把池内已标无效的同键条目升回 true（手选不 override 禁用时段）；
 * 升级时来源与原因随升级方（手选）改写。 */
  const add = (api, source, available = true, reason = null) => {
    if (!api?.provider) return;
    const key = keyOf(api);
    const at = all.findIndex((it) => keyOf(it.api) === key);
    if (at >= 0) {
      /** 已存在：手选强制有效（只升不降），位置不动。 */
      if (available === true && all[at].available !== true) all[at] = { api: all[at].api, source, available: true, reason };
      return;
    }
    all.push({ api: { provider: api.provider, model: api.model ?? '' }, source, available: available === true, reason });
  };
  /** 收口：items 只含有效项（旧的对外语义不变）；all 是全量带标记（维护用）。 */
  const finish = (scope, extra) => ({
    scope,
    kind,
    leaderId,
    items: all.filter((it) => it.available === true).map((it) => ({ api: it.api, source: it.source })),
    all,
    ...extra
  });
  /** 记一条总开关剔除（同 provider+model+source 只记一次，避免任务池与 allowlist 同键重复入表）。 */
  const noteSwitchExcluded = (api, source, reason) => {
    const provider = api?.provider;
    if (!provider) return;
    const model = api.model ?? '';
    if (excludedBySwitch.some((e) => e.provider === provider && e.model === model && e.source === source)) return;
    excludedBySwitch.push({ provider, model, source, reason });
  };
  /** 记一条全局池排除（同 provider+model+source 只记一次）。 */
  const notePoolExcluded = (e) => {
    if (!e?.provider) return;
    const model = e.model ?? '';
    if (excludedByPool.some((x) => x.provider === e.provider && x.model === model && x.source === e.source)) return;
    excludedByPool.push({ provider: e.provider, model, source: e.source, reason: e.reason });
  };
  const reader = getPoolReader();
  // —— 素材：每次现算，不写回 reqCtx（池是变化的，每次队列维护重新读取生成）——
  // ① 会话池允许集（槽缺失/useSystem → null＝不限制；列全不勾 → 空 Set＝显式全禁）
  const poolSet = resolvePoolAllowSet(leaderId, kind);
  // ② 身份标识 → 任务类型：席位定位覆盖最高优先（覆盖值直接作为
  // identityKey 压过 payload 标记与角色名/preset 名；范围＝当前席位，按会话自身 sessionId 存取，父覆盖
  // 不传子代理）；无覆盖回落 payload 标记（adaptForApi 写入的发送拷贝）；再无回落 identity（角色名覆盖
  // preset 名）。带图仍走 multimodal（taskKindOf 内 payloadHasImage 先行，不受覆盖影响）。
  const presetTaskMap = reader && typeof reader.presetTaskMap === 'function' ? (reader.presetTaskMap() ?? {}) : {};
  // 在册预设的现算默认表（异步入口查宿主注册表后挂 reqCtx.presetDefaults；见 presetRegistryFacts）。查不到注册表 → null＝不算默认。
  const presetDefaults = reqCtx?.presetDefaults && typeof reqCtx.presetDefaults === 'object' ? reqCtx.presetDefaults : null;
  const seatOverrideKey = seatRoleOverrideOf(identity);
  const payloadIdentityKey = identityKeyFromPayload(reqCtx?.payload);
  // 预设兜底换过后按创建头原预设名判类型（类型兜底 × 预设兜底；规则见 docs/ROUTE_RESOLUTION.md）：
  // 条件＝子代理/队友 ＋ 创建头预设非空且与当前预设不同（换过）＋ 创建头预设在注册表查无（reqCtx.presetCreationUnregistered，
  // 异步入口由 presetRegistryFacts 算好）＋ 无手选覆盖 ＋ payload 无身份标记。手选 > payload 标记 > 角色名/预设名 的既有
  // 优先级不动：payload 标记非空即本条不触发（标记由 adaptForApi 按 identityKeyOf(identity) 写入，换预设后它就是当前预设名；
  // 若在此越过标记，会把「按当前预设写下的标记」静默改写，故不越过）。触发时身份标识改用原预设名并按「查无」传
  // presetUnregistered=true → 用户给原预设设的映射仍先命中（resolveTaskKindOf 内 mappedHit 先于兜底），否则逻辑型 unknown-fallback。
  // 仅当身份键本来会落到预设名时才改判——identityKeyOf(identity) 角色名（name）优先于预设名
  // （api-pool.mjs identityKeyOf：name 为非空字符串即返回 name）。有角色名的队友按角色名判类型、角色名的
  // 用户映射照常命中；故追加 `identityKeyOf(identity) === identity.agentPreset`（等价于无角色名：name 为空串）才走创建头预设，
  // 有角色名的队友按角色名判定。子代理 name 恒为空串（classifySessionEntry），恒满足该条件。
  const presetAtCreation = typeof identity?.presetAtCreation === 'string' && identity.presetAtCreation.trim() !== '' ? identity.presetAtCreation.trim() : '';
  const presetFallbackSwitched = (identity?.kind === 'subagent' || identity?.kind === 'teammate')
    && presetAtCreation !== '' && presetAtCreation !== identity.agentPreset
    && reqCtx?.presetCreationUnregistered === true;
  const useCreationPreset = presetFallbackSwitched && seatOverrideKey === null && payloadIdentityKey === null
    && identityKeyOf(identity) === identity.agentPreset;
  if (useCreationPreset) devlog(`身份解析 会话 ${identity?.sessionId ?? '（空）'} 的预设已被兜底换为 ${identity.agentPreset}（原预设 ${presetAtCreation} 注册表查无或损坏）→ 类型按原预设 ${presetAtCreation} 判`);
  const identityKey = seatOverrideKey ?? payloadIdentityKey ?? (useCreationPreset ? presetAtCreation : identityKeyOf(identity));
  // 任务类型：经 resolveTaskKindOf（taskKindOf + 「子代理/团队席的预设名在系统注册表查无 → 逻辑型兜底」）。
  // presetUnregistered / presetDefaults 由异步入口预先算好挂在 reqCtx 上（宿主注册表无同步读法，queuePlanOf 保持同步）；手搓 reqCtx 不带 → false / null（不兜底、不算默认）。
  const { taskKind, taskKindSource: resolvedKindSource } = resolveTaskKindOf({
    payload: reqCtx?.payload, identityKey, identityKind: typeof identity?.kind === 'string' ? identity.kind : null,
    presetTaskMap, presetDefaults, manual: seatOverrideKey !== null, presetUnregistered: reqCtx?.presetUnregistered === true || useCreationPreset,
  });
  // ③ 全局模型池与 apiSwitches 表（每次现取）：reader 缺席或模型池从未配置 → 表缺席（null）＝开关面 fail-open（M15 口径）；
  // 配置过 → Map，表外 provider 不可用（reason unmanaged）。时段窗按请求时刻算。switchTableOf 无内部 memo。
  const modelPool = reader && typeof reader.modelPool === 'function' ? reader.modelPool() : null;
  const switchTable = modelPool && typeof modelPool === 'object' ? switchTableOf(modelPool) : null;
  const nowMinute = reader && typeof reader.nowMinute === 'function' ? reader.nowMinute() : null;
  // 身份→任务类型判定观测（对话窗口标注当前智能体类型）：与上面路由用的同一组值记一行，
  // 供 identity.current 端点回放；纯观测，异常不阻断请求（noteIdentityObservation 内部兜底）。
  if (typeof identity?.sessionId === 'string' && identity.sessionId !== '') {
    const nameText = typeof identity?.name === 'string' ? identity.name.trim() : '';
    const presetText = typeof identity?.agentPreset === 'string' ? identity.agentPreset.trim() : '';
    // F3：自动标识与路由改判对齐——useCreationPreset 时自动键也用创建头原预设名（否则清覆盖/预设广播重算会按当前预设名得 normal）；
    // autoSource 沿用既有三元值：useCreationPreset 时 nameText 为空、presetText 为当前预设非空 → 'preset'（不新增枚举值）。
    const autoIdentityKey = payloadIdentityKey ?? (useCreationPreset ? presetAtCreation : identityKeyOf(identity));
    const autoSource = payloadIdentityKey !== null ? 'payload-mark' : (nameText !== '' ? 'role-name' : (presetText !== '' ? 'preset' : 'fallback'));
    const identityKeySource = seatOverrideKey !== null ? 'seat-override' : autoSource;
    const mapHit = typeof identityKey === 'string' && identityKey !== '' && Object.hasOwn(presetTaskMap, identityKey) ? presetTaskMap[identityKey] : undefined;
    // 来源标注与路由同一次判定（resolvedKindSource）：unknown-fallback / canonical / preset-default 等形态原样透出，
    // 面板/台账能分辨「异常兜底」「手选规范词」「用户改过的映射命中」「现算默认」「缺省」；带图且未被手选/映射定死时记 image。
    const taskKindSource = resolvedKindSource === 'unknown-fallback' || resolvedKindSource === 'canonical' || resolvedKindSource === 'map' || resolvedKindSource === 'preset-default'
      ? resolvedKindSource
      : (payloadHasImage(reqCtx?.payload) ? 'image' : (mapHit === taskKind ? 'map' : 'default'));
    noteIdentityObservation({
      sessionId: identity.sessionId,
      identityKey: identityKey ?? null,
      taskKind,
      source: identityKeySource,
      identityKind: typeof identity?.kind === 'string' ? identity.kind : 'unknown',
      agentPreset: presetText !== '' ? presetText : null,
      taskKindSource,
      poolConfigured: Array.isArray(modelPool?.pools?.[taskKind]) && modelPool.pools[taskKind].length > 0,
      // 席位定位覆盖：override＝是否手动、overrideRole＝用户设的定位（标签显示用）、
      // setting＝manual|auto、autoIdentityKey/autoSource＝覆盖前的自动标识与来源（清除覆盖时还原用）。
      override: seatOverrideKey !== null,
      overrideRole: seatOverrideKey,
      setting: seatOverrideKey !== null ? 'manual' : 'auto',
      autoIdentityKey: autoIdentityKey ?? null,
      autoSource,
      at: new Date().toISOString(),
    });
  }
  /** 手选入队（三处手选 add 共用：手选可以 override 手动取消勾选，但不能 override 禁用时段；
 * 左档 hard-disabled 与时段同为不可 override 例外（×＝彻底不可用，含手选））：
 * 可用性按 manualPickAvailability——override 手动取消勾选（disabled）/未登记（unmanaged），不 override 禁用时段与左档。
 * 进禁用段/左档 → 仍在 all 的原位（主对话恒首位）但 available=false、reason=outside-window|invalid-window|hard-disabled，
 * 不进 items，可用项自动顺位到池内下一个有效项；打一行 devlog 记录手选未首发的原因。 */
  const addManualPick = (api, source) => {
    if (!api?.provider) return;
    const v = manualPickAvailability(switchTable, api, nowMinute);
    const overridden = typeof v.reason === 'string' && v.reason.startsWith('manual-override:');
    add(api, source, v.available, v.available && !overridden ? null : v.reason);
    if (!v.available) devlog(`手选：${keyOf(api)} 标无效（source=${source}，apiSwitches ${v.reason}）——手选不可覆盖禁用时段或彻底禁用，可用项顺位切到下一个`);
  };
  // ④ 候选规划（纯函数 planCandidates）：池内候选（全局池∩对话池∩开关，保全局池顺序）＋ 仅池空时的兜底；
  // 剔除项逐条记可观测表并 devlog。
  const planWith = (fallbackRequests) => {
    const planned = planCandidates({ taskKind, modelPool, poolSet, switchTable, nowMinute, fallbackRequests });
    for (const e of planned.excludedBySessionPool) devlog(`会话池：标无效 ${e.provider}（source=model-pool，不在会话池允许集；条目保留在队列里）`);
    for (const e of planned.excludedBySwitch) { noteSwitchExcluded(e, e.source, e.reason); devlog(`总开关：候选 ${e.provider} 标无效（source=${e.source}，apiSwitches ${e.reason}）`); }
    for (const e of planned.excludedByPool) { notePoolExcluded(e); devlog(`全局池：排除候选 ${e.provider}（source=${e.source}，not-in-task-pool；池内有有效项故不走兜底）`); }
    // 队列全量：全局池每一行都进队列，带 available 标记与 reason（有效/无效由 planCandidates 判定）
    for (const it of planned.poolAll) add(it.api, 'model-pool', it.available, it.reason ?? null);
    return planned;
  };
  const allowlistRequests = () => getAllowedApis().map((a) => ({ api: a, source: 'allowlist' }));
  if (isLeader) {
    const trace = {};
    const resolvedMain = resolveMainApiForQueue(reqCtx, trace);
    addManualPick(resolvedMain, trace.source ?? 'legacy-state'); // 主对话手选恒首位（主对话默认 API 永远是手选）；可用性按 manualPickAvailability——override 取消勾选/未登记，不 override 禁用时段（进禁用段仍占 all[0] 但 available=false，items 顺位到池内下一个有效项）
    // 真手选入队（最高优先级，手选必须可用，锁死）：payload 显式 API 与解析结果
    // 不一致时（解析结果被 model.current 或记忆覆盖），payload 手选行也必须入队——手选是用户当下明确意图，不得因
    // 解析覆盖而在队列中消失（否则入口 manualRowHit 判队外，手选被劫持成循环切换）。可用性同 manualPickAvailability。
    if (requestApi && keyOf(requestApi) !== keyOf(resolvedMain)) addManualPick(requestApi, 'request-payload');
    planWith([]);                                                        // 其余＝池内全量（按全局池顺序，带标记）；主对话不走允许清单兜底
    return finish('leader', { includeAllowlist: false, taskKind, excludedBySwitch, excludedByPool });
  }
  if (kind === 'subagent' || kind === 'teammate') {
    // 子代理：队列＝全局池全量（带标记）＋池空时兜底；手选（leader 分槽/本请求 payload）位置在队尾区，可用性按 manualPickAvailability（override 取消勾选/未登记，不 override 禁用时段）。
    const fallbackRequests = allowlistRequests();
    if (!requestApi) {
      fallbackRequests.push({ api: sessionModelCurrentOf(reqCtx), source: 'model-current' });
      fallbackRequests.push({ api: legacyMainApiOf(), source: 'legacy-state' });
    }
    const planned = planWith(fallbackRequests);                         // ① 池内全量（有效/无效标记）
    for (const it of planned.fallbackItems) if (it.source === 'allowlist') add(it.api, it.source, true); // ② 池内无有效项时的允许清单兜底
    for (const it of planned.fallbackItems) if (it.source !== 'allowlist') add(it.api, it.source, true); // ③ 池内无有效项时的 model-current/legacy-state 兜底
    addManualPick(leaderId ? readLeaderMainApi(leaderId) : null, 'leader-slot'); // ④ 主对话手选：位置不动（不在队列则补队尾）；可用性按 manualPickAvailability（override 取消勾选/未登记，不 override 禁用时段）
    if (requestApi) addManualPick(requestApi, 'request-payload');              // ⑤ 本请求自身 payload：手选豁免面；可用性同上（进禁用段不进 items）
    return finish('subagent', { includeAllowlist: true, taskKind, excludedBySwitch, excludedByPool });
  }
  const trace = {};
  const directApi = resolveMainApiForQueue(reqCtx, trace);
  const planned = planWith(allowlistRequests());                       // 与 subagent 同构：池内全量 ＋ 池内无有效项时的允许清单兜底
  for (const it of planned.fallbackItems) add(it.api, it.source, true);
  addManualPick(directApi, trace.source ?? 'legacy-state');                 // 手选（已在队内则原位，否则队尾）；可用性按 manualPickAvailability（override 取消勾选/未登记，不 override 禁用时段）
  return finish('direct', { includeAllowlist: true, taskKind, excludedBySwitch, excludedByPool });
}/** 队列来源表：maintainQueue 在返回数组上挂非枚举 sources（Map<key, source>），此处读出为普通对象
 * （台账/测试用；非枚举故不参与 JSON 序列化与 deepEqual）。 */
export function queueSourcesOf(queue) {
  const m = queue?.sources;
  return m instanceof Map ? Object.fromEntries(m) : {};
}
export function maintainQueue(reqCtx = null) {
  const apis = loadRegistry();
  for (const e of apis) e.available = false;                       // 一步：全部置 false
  devlog(`维护① 全部置 false：共 ${apis.length} 项`);
  const plan = queuePlanOf(reqCtx);                                // 身份编排（来源标注见 queuePlanOf）
  const sources = new Map();
  let changed = false;
  for (const { api, source, available } of (Array.isArray(plan.all) ? plan.all : plan.items)) { // 二步/三步：按全量计划打标记（一次落盘）
    if (!api?.provider) continue;
    if (registerApi(apis, api)) changed = true;
    const e = apis.find((x) => keyOf(x) === keyOf(api));
    if (!e) continue;
    e.available = available !== false;
    if (e.available) sources.set(keyOf(e), source);
  }
  if (changed) saveRegistry(apis);
  const mainItems = (Array.isArray(plan.all) ? plan.all : plan.items).filter((it) => it.source !== 'allowlist' && it.available !== false);
  devlog(`维护② mainAPI 置 true：${mainItems.length ? mainItems.map((it) => `${keyOf(it.api)}←${it.source}`).join('、') : '（无 mainAPI 记录，跳过）'}`);
  // 时段拦截 reason 映射（手选强制直通配套）：注册表扁平行不携带 reason，而入口 manualRowHit
  // 需要区分时段拦截（手选唯一例外）与勾选/登记态（手选 override）——plan 行的 reason 经此非枚举
  // 映射传给 maintainQueue 返回值，不改数组序列化语义（与 sources 同款挂法）。
  const reasons = new Map();
  for (const it of (Array.isArray(plan.all) ? plan.all : [])) {
    // hard-disabled 与时段两种 reason 同级映射——否则左档手选行在入口 manualRowHit
    // 查不到 reason（注册表扁平行不携带）→ 会按手选可 override 直通被禁模型。
    if (it?.api?.provider && it.available === false && (it.reason === 'outside-window' || it.reason === 'invalid-window' || it.reason === 'hard-disabled')) {
      reasons.set(keyOf(it.api), it.reason);
    }
  }
  if (plan.includeAllowlist) {
    const allow = plan.items.filter((it) => it.source === 'allowlist').map((it) => keyOf(it.api));
    devlog(`维护③ 设置允许项置 true：${allow.length ? allow.join('、') : '无'}`);
  } else {
    devlog('维护③ 主对话（leader）请求：跳过允许清单解析，队列＝手选 mainAPI＋任务池兜底候选');
  }
  // leader 分槽优先落到尝试顺序——可用项按计划优先级排序，恒 false 项保持注册表原序在后。
  const rank = new Map(plan.items.map((it, i) => [keyOf(it.api), i]));
  const ordered = [...apis].sort((a, b) => {
    const ra = a.available ? (rank.get(keyOf(a)) ?? Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER;
    const rb = b.available ? (rank.get(keyOf(b)) ?? Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER;
    return ra - rb; // 稳定排序：同优先级/同为 false 时保持注册表原序
  });
  // 来源表以非枚举属性挂在返回数组上（不改变数组语义：length/map/filter/JSON 均照旧）
  Object.defineProperty(ordered, 'sources', { value: sources, enumerable: false, configurable: true });
  Object.defineProperty(ordered, 'reasons', { value: reasons, enumerable: false, configurable: true });
  devlog(`维护④ 返回队列 可用 ${ordered.filter((e) => e.available).length} / 共 ${ordered.length} 项（来源：${[...sources].map(([k, v]) => `${k}←${v}`).join('、') || '无'}）`);
  return ordered;
}

// —— 流经观察登记 ——
export function registerObserved(payload) {
  const api = pickApi(payload);
  if (!api) { devlog(`登记 跳过：请求无 provider/model（provider=${payload?.provider ?? '空'}）`); return; }
  const apis = loadRegistry();
  if (registerApi(apis, api)) { saveRegistry(apis); devlog(`登记 新 API 入注册表：${keyOf(api)}`); }
  else devlog(`登记 已在注册表，不重复：${keyOf(api)}`);
}

// —— 静态种子上限与自学习（v2 五件） ——
export const STATIC_LIMITS = {
  'zai-coding-cn::glm-5.3': { maxTokens: 131072 },
};
export function getLimits() { return { ...STATIC_LIMITS, ...readJson(LIMITS_FILE) }; }
export function limitOf(api) { return getLimits()[keyOf(api)] || null; }
export function learnFromError(api, err) {
  const text = String(err?.message ?? err?.err?.message ?? err ?? '');
  const m =
      text.match(/limit\s*\[\s*\d+\s*,\s*(\d+)\s*\]/i)       // 优先区间上界（如 max_tokens (256000) exceeds limit [1, 4096]），避免误捕请求值
   || text.match(/限制[^[\]\d]*\[?\s*\d+\s*,\s*(\d{3,9})/)    // 兼容“限制数值范围[1,131072]”的文本形态
   || text.match(/limit\s*\[?\s*\d+\s*,\s*(\d{3,9})/i)
   || text.match(/max_tokens[^0-9]*(\d{3,9})/);               // 无区间形态时回落首数字逻辑（兼容 no greater than 4096）
  if (!m) return false;
  const learned = readJson(LIMITS_FILE);
  learned[keyOf(api)] = { maxTokens: Number(m[1]) };
  writeJson(LIMITS_FILE, learned);
  return true;
}

// —— 限流标注与重置时刻解析（读 dsh 的 LlmFailure，不靠文本猜测） ——
export function isRateLimit(failure) { // 仅用于日志标注，不参与任何分流
  const f = failure?.failure ?? failure;
  return f?.code === 'RATE_LIMIT' || f?.status === 429;
}
export function parseResetAt(failure, now = Date.now()) { // 优先 providerRetryAfterMs，其次 message 里的时间文案
  const f = failure?.failure ?? failure;
  const after = f?.providerRetryAfterMs;
  if (Number.isFinite(after) && after > 0) return now + after;
  const text = f?.message ?? errTextOf(failure);
  const iso = text.match(/"resetAt"\s*:\s*"([^"]+)"/);
  if (iso) { const t = Date.parse(iso[1]); if (!Number.isNaN(t)) return t; }
  const full = text.match(/(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/); // 限额将在 22:15:12 重置的文本形态
  if (full) { const t = Date.parse(`${full[1]}T${full[2]}`); if (!Number.isNaN(t)) return t; }
  const clock = text.match(/(\d{2}:\d{2}:\d{2})/);                    // 限额将在 22:15:12 重置的文本形态
  if (clock) {
    const [hh, mm, ss] = clock[1].split(':').map(Number);
    const d = new Date(now); d.setHours(hh, mm, ss, 0);
    let t = d.getTime();
    if (t <= now) t += 86_400_000; // 时刻已过 → 顺延到下一次同一钟点
    return t;
  }
  return null;
}

// —— reasoningEffort 按目标模型能力自适应下调（该降就降，但缓存不能改，只在发送拷贝上动） ——
// 能力来源＝宿主 dsh-llm 服务 resolveModelInfo(provider, model) 返回的 info.reasoning
// （dsh-llm/lib/index.js:2201-2221：{efforts:[{id,name,...}], defaultEffort?}；模型不支持任何档位时 reasoning 为
// undefined；带不支持档位调用则宿主抛 UNSUPPORTED_REASONING_EFFORT，:2249-2254）。每 API 每请求查一次，结果记
// reqCtx.effortCaps（Map，键 keyOf(api)）：宿主正常返回且 info.reasoning 在场 → 记该对象；正常返回但无 reasoning
// （宿主语义＝带任何档位即拒，dsh-llm:2249-2250）→ 记 {efforts:[]}（发送前删字段）；抛错/超时/服务缺席/返回非对象
// → 不记键＝未知 → 字段不动（宿主若仍拒则走 effort-adapted 重发）。
/** 通用强度序（弱→强），只用于定位 requested 与各可用档的相对强弱；不在序内的 id 无法比较。 */
export const EFFORT_ORDER = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
/** 纯函数：按模型能力为请求档位挑实际可发档位。
 * reasoning 缺席 / efforts 非数组或空 / requested 非字符串 → undefined（＝不带字段，用模型默认）；
 * efforts 含 id===requested → 原样；否则在通用强度序里取 ≤ requested 的最高可用档（id 不区分大小写匹配序）；
 * requested 或各可用档都不在序内（不可比）→ undefined。 */
export function pickEffortForCapabilities(requested, reasoning) {
  if (reasoning === undefined || reasoning === null) return undefined;
  const efforts = reasoning.efforts;
  if (!Array.isArray(efforts) || efforts.length === 0) return undefined;
  if (typeof requested !== 'string') return undefined;
  if (efforts.some((e) => e?.id === requested)) return requested;
  const rank = (id) => (typeof id === 'string' ? EFFORT_ORDER.indexOf(id.toLowerCase()) : -1);
  const i = rank(requested);
  if (i < 0) return undefined;
  let bestId; let bestRank = -1;
  for (const e of efforts) {
    const r = rank(e?.id);
    if (r >= 0 && r <= i && r > bestRank) { bestRank = r; bestId = e.id; }
  }
  return bestRank >= 0 ? bestId : undefined;
}
export const EFFORT_CAPS_TIMEOUT_MS = 3000;
/** 能力查询（每 API 每请求至多一次）：经 reqCtx.rt.ctx.get('llm').resolveModelInfo(provider, model, signal) 取
 * reasoning 记进 reqCtx.effortCaps。无 reasoning → {efforts:[]}；抛错/超时（EFFORT_CAPS_TIMEOUT_MS，含永不 resolve 的
 * thenable）/signal 已中止/服务缺席/无法建 Map → 不记键（未知，字段不动）。任何异常只按未知处理，不抛——能力查询绝不
 * 阻断、绝不挂起发送。 */
export async function ensureEffortCaps(api, reqCtx, signal = null) {
  if (!api?.provider || !reqCtx || typeof reqCtx !== 'object') return;
  if (!(reqCtx.effortCaps instanceof Map)) reqCtx.effortCaps = new Map();
  const key = keyOf(api);
  if (reqCtx.effortCaps.has(key)) return;
  if (signal?.aborted) return;
  let llm;
  try { llm = reqCtx.rt?.ctx?.get?.('llm'); } catch { llm = undefined; }
  if (!llm || typeof llm.resolveModelInfo !== 'function') return; // 拿不到宿主 llm → 未知（不记键，字段不动）
  let caps;
  try {
    const info = await withTimeout(Promise.resolve(llm.resolveModelInfo(api.provider, api.model, signal ?? undefined)), EFFORT_CAPS_TIMEOUT_MS);
    if (info && typeof info === 'object') caps = info.reasoning ?? { efforts: [] }; // 无 reasoning＝宿主明示不支持任何档位
    else return; // 返回非对象＝未知（不记键）
  } catch (err) {
    devlog(`能力查询 ${key} 未得（${errBrief(err)}）——按未知处理，字段不动`);
    return; // 抛错/超时/中止＝未知（不记键）
  }
  reqCtx.effortCaps.set(key, caps);
}
/** 按能力改写发送拷贝上的 reasoningEffort（就地改 p）：能力未知（无键/键值 undefined）→ 不动；
 * 已知 → pick 结果 ≠ 当前则设/删。导出供直通路径复用。返回 p。 */
export function applyEffortCaps(p, api, reqCtx = null) {
  const caps = reqCtx?.effortCaps instanceof Map ? reqCtx.effortCaps.get(keyOf(api)) : undefined;
  if (caps !== undefined && typeof p.reasoningEffort === 'string') {
    const picked = pickEffortForCapabilities(p.reasoningEffort, caps);
    if (picked === undefined) delete p.reasoningEffort;             // 不支持任何可比档位 → 降到底 = 不带该字段
    else if (picked !== p.reasoningEffort) p.reasoningEffort = picked; // 下调到该模型支持的最高档
  }
  return p;
}

// —— 确定性内容适配（纯函数零网络零模型；reqCtx 只读） ——
// 每个 agent 一个身份标识（可放在 system，与全局 API 策略绑定）：给发送拷贝的
// messages[0].content 末尾追加一行 `[api-master:identity <key>]`（key＝identityKeyOf(reqCtx.identity)：团队角色名覆盖 preset 名；
// null 不追加）。appendIdentityMark 浅拷贝 messages 数组、首条消息及其 content 数组后追加新文本块，原 payload（宿主 deepFreeze）
// 一字不动、其余消息保持引用；只动发送拷贝，不污染会话记录（agent-loop 投影读 session 里的消息，不读发送拷贝）。
// queuePlanOf 经 identityKeyFromPayload 读回该标记决定任务类型池。
export function adaptForApi(payload, api, reqCtx = null) {
  let p = { ...payload };
  p = appendIdentityMark(p, identityKeyOf(reqCtx?.identity));
  p.provider = api.provider;
  p.model = api.model;
  const lim = limitOf(api);
  if (lim?.maxTokens && typeof p.maxTokens === 'number') {
    p.maxTokens = Math.min(p.maxTokens, lim.maxTokens);
  }
  return applyEffortCaps(p, api, reqCtx); // 只动发送拷贝 p；原 payload 与 content 缓存里的其他条目不碰
}

// —— 成功确认（三档：流首块到达 / 空流失败 / 首块超时失败；非流结果按无流降级直通） ——
export function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('first-chunk-timeout')), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer)); // v4：竞速结束清定时器，防 ref 泄漏
}
// —— 与 dsh 同源的失败判据（只认 finish.reason.kind，不按关键字猜） ——
// dsh 的 StreamChunk 联合类型里没有 error 块（dsh-llm/lib/typert.host.js:596），错误只以
// {type:'finish', reason:{kind:'error'|'aborted', failure}} 表达（同文件 356 行 FinishReasonMap，
// 412 行 LlmFailure）；上游异常由 adapterFailureChunk 折成该形状（dsh-llm/lib/types/index.js:965-974）。
export function dshVerdict(chunk) {
  if (!chunk || typeof chunk !== 'object' || chunk.type !== 'finish') return { failed: false };
  const reason = chunk.reason;
  if (!reason || (reason.kind !== 'error' && reason.kind !== 'aborted')) return { failed: false };
  const failure = reason.failure ?? { message: 'unknown', code: reason.kind === 'aborted' ? 'ABORTED' : 'UNKNOWN' };
  return { failed: true, aborted: reason.kind === 'aborted', failure };
}
export function isBodyChunk(chunk) {
  if (!chunk || typeof chunk !== 'object') return false;
  if (chunk.type === 'token' || chunk.type === 'text' || chunk.type === 'text-delta') return true;
  return typeof chunk.text === 'string' && chunk.text.length > 0;
}
function failureSummary(failure) {
  const code = failure?.code ?? 'UNKNOWN';
  const message = failure?.message ?? errTextOf(failure);
  return `${code} ${message}`.trim();
}
// —— 大循环内失败的网络类 / 确定性分类表 ——
// 判据只决定同一 API 是否立刻再试，不改变任何 available 判定、不剔除任何 API、不构成放弃出口。
// 网络类（→ 同一 API 立刻再试，共最多 API_ATTEMPT_MAX=3 次；3 次之间无人为间隔，沿用既有节奏）：
// · code=TIMEOUT 或 message 含 'first-chunk-timeout'（单次读超时；confirmSend 超时归一口径）
// · code=EMPTY_RESPONSE 或 message 含 'empty-stream'（空流）
// · code ∈ NETWORK_ERROR_CODES（连接重置/中断/主机不可达/域名解析：ECONNRESET、ECONNREFUSED、ETIMEDOUT、
// ENOTFOUND、EAI_AGAIN、ECONNABORTED、EPIPE、EHOSTUNREACH、ENETUNREACH）
// · status ∈ [500,599]（5xx 服务端错误）
// · message 命中 NETWORK_ERROR_RE（socket hang up／fetch failed／network 等文本形态）
// 确定性类（→ 首次失败即换下一个 API，不做 3 次）：
// · 限流：code=RATE_LIMIT、status=429、code/message 含 1308（provider 业务限流码）
// · 鉴权：status=401/403
// · 未配置：code=UNAVAILABLE 或 message 含 'Provider is not configured'
// · 参数：status=400 或 message 含 400／参数错误／max_tokens
// · 其余未知码一律按确定性处理——既定口径是只对网络类错误重试，未知不放宽。
export const NETWORK_ERROR_CODES = Object.freeze(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNABORTED', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH']);
export const NETWORK_ERROR_RE = /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNABORTED|EPIPE|EHOSTUNREACH|ENETUNREACH|socket hang up|fetch failed|network error|network request failed/i;
export const RATE_LIMIT_CODE_RE = /(^|[^0-9])1308([^0-9]|$)/;
export function failureClassOf(failure) {
  const f = failure?.failure ?? failure;
  const code = typeof f?.code === 'string' ? f.code : '';
  const status = Number.isInteger(f?.status) ? f.status : null;
  const message = String(f?.message ?? errTextOf(f ?? failure));
  if (code === 'TIMEOUT' || /first-chunk-timeout/.test(message)) return 'network';        // 单次读超时
  if (code === 'EMPTY_RESPONSE' || /empty-stream/.test(message)) return 'network';       // 空流
  if (NETWORK_ERROR_CODES.includes(code)) return 'network';                               // 传输层错误码
  if (status !== null && status >= 500 && status <= 599) return 'network';                // 5xx
  if (NETWORK_ERROR_RE.test(message)) return 'network';                                   // 文本形态的传输错误
  return 'deterministic'; // 限流（429/RATE_LIMIT/1308）、401/403、未配置、400 参数错误、其余未知码
}
/** 仅用于 devlog/测试的展示：确定性类里再分出限流，便于人工对照分类表（不参与控制流）。 */
export function isRateLimitFailure(failure) {
  const f = failure?.failure ?? failure;
  const code = typeof f?.code === 'string' ? f.code : '';
  const status = Number.isInteger(f?.status) ? f.status : null;
  const message = String(f?.message ?? errTextOf(f ?? failure));
  return code === 'RATE_LIMIT' || code === '1308' || status === 429 || RATE_LIMIT_CODE_RE.test(message);
}
// —— 原生形状终局分片构造——与宿主 adapterFailureChunk 同构 ——
// 形状出处（段核对，不自造字段）：分片 {type:'finish', reason:{kind, failure}}（dsh-llm/lib/index.js:
// 2419-2430）；failure 字段白名单＝message/code 必有＋status(100-599)/providerRetryAfterMs(>0 有限)/
// requestId(非空串)/offloadImages(正安全整数) 校验后可选（failureSnapshot，dsh-llm/lib/index.js:439-461）；
// 非 failure 形态（如裸 Error）归一 {code:'UNKNOWN', message}（对照 harnessErrorCode :470-473——非宿主
// 错误码一律 UNKNOWN）；kind 判据 signal?.aborted || code==='ABORTED' → 'aborted'，否则 'error'（:2423）。
export function nativeFailureOf(value) {
  const f = value?.failure ?? value;
  if (f && typeof f === 'object' && typeof f.message === 'string' && f.message && typeof f.code === 'string' && f.code) {
    const out = { message: f.message, code: f.code };
    if (Number.isInteger(f.status) && f.status >= 100 && f.status <= 599) out.status = f.status;
    if (Number.isFinite(f.providerRetryAfterMs) && f.providerRetryAfterMs > 0) out.providerRetryAfterMs = f.providerRetryAfterMs;
    if (typeof f.requestId === 'string' && f.requestId) out.requestId = f.requestId;
    if (Number.isSafeInteger(f.offloadImages) && f.offloadImages > 0) out.offloadImages = f.offloadImages;
    return out;
  }
  return { message: errTextOf(f ?? value) || 'LLM adapter failed', code: 'UNKNOWN' };
}
export function nativeFinishChunk(failure, signal) {
  const f = nativeFailureOf(failure);
  const aborted = signal?.aborted || f.code === 'ABORTED';
  return { type: 'finish', reason: aborted ? { kind: 'aborted', failure: f } : { kind: 'error', failure: f } };
}
/** give-up 出口原语（宿主中断契约末行）：返回单分片原生形状 error finish 流，不 throw。
 * 无轮数上限时 give-up 出口不启用；若未来恢复上限，放弃出口必须用本函数收尾（lastFailure 为
 * 真实 failure 对象，形状同 adapterFailureChunk）。 */
export function errorFinishStream(failure, signal = null) {
  const chunk = nativeFinishChunk(failure, signal);
  return (async function* nativeErrorFinish() { yield chunk; })();
}
export const DEFAULT_STREAM_RETRIES = 3;
export const DEFAULT_BUFFER_BLOCKS = 200;
export const DEFAULT_BUFFER_BYTES = 2 * 1024 * 1024;
function isCommitChunk(chunk) { // 提交点——正文增量或正常终止即提交
  if (!chunk || typeof chunk !== 'object') return false;
  if (chunk.type !== 'finish') return false;          // 正文/工具增量不提交，只认终止成功块
  const k = chunk.reason?.kind;
  return k === 'stop' || k === 'tool-calls';
}
function chunkBytes(chunk) {
  try { return JSON.stringify(chunk)?.length ?? 0; } catch { return 0; }
}
export function replayable(buffer, iterator, meta = {}) { // 已提交：buffer 按序吐出，之后继续读源
  const queue = [...(buffer ?? [])];
  let iter = iterator ?? null;
  const noteStreamError = (failure) => {
    console.log(`[api-master] 流内失败：${failureSummary(failure)}`);
    // stream-error 不逐条落台账（改为每轮一行 event=round），保留控制台可见性
  };
  // 中断收尾放行原生闭环：源迭代器弃置时主动关闭——对齐宿主 adapterStream finally
  // 的 iterator.return?. 惯例（dsh-llm/lib/index.js:2392-2397）；fire-and-forget 不 await 长尾，同步抛吞掉。
  const closeIter = () => {
    const it = iter;
    iter = null;
    try { Promise.resolve(it?.return?.()).catch(() => {}); } catch { /* 同步抛忽略 */ }
  };
  return {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          for (;;) {
            if (queue.length) return { done: false, value: queue.shift() };
            if (!iter) return { done: true, value: undefined };
            let item;
            try { item = await iter.next(); }
            catch (err) {
              noteStreamError({ code: err?.code ?? 'THROW', message: errTextOf(err), status: err?.status });
              // 已提交后的源错误不 throw（宿主注入点会吞错并在 turn 中途重派发原生请求，产生
              // 重复请求/双流错乱）——改为向流内产出原生形状 finish 分片
              // 后正常收尾（形状对照 adapterFailureChunk）。
              queue.push(nativeFinishChunk(err, meta.signal));
              closeIter();
              continue;
            }
            if (item.done) { iter = null; return item; }
            const verdict = dshVerdict(item.value);    // 已提交后仍守同源判据
            if (verdict.failed) {
              noteStreamError(verdict.failure);
              // 同上不 throw，原生形状分片收尾；kind＝源分片 aborted 或 signal 已中止 → 'aborted'。
              queue.push({ type: 'finish', reason: { kind: verdict.aborted || meta.signal?.aborted ? 'aborted' : 'error', failure: verdict.failure } });
              closeIter();
              continue;
            }
            return item;
          }
        },
      };
    },
  };
}
/** payload 为已适配载荷；成功定义已后移到「提交点」：读到 text-delta / tool-call-delta 或 finish(stop|tool-calls)
 * 才算成功。提交前的失败整条流丢弃并内部重发（同 API、同缓存），上限 meta.streamRetries（默认 3）；
 * 超过上限返回 ok:false 并落 stream-error 台账。buffer 上限 meta.bufferBlocks / meta.bufferBytes，超限强制提交。
 * 本读循环不设任何墙钟总时长上限；单次读超时（每块单独计时）与 streamRetries 口径不变。
 * 大循环只靠成功或 signal 中止收环。 */
export async function confirmSend(payload, next, firstChunkTimeoutMs = 30_000, meta = {}) {
  const maxRetries = Number.isFinite(meta.streamRetries) ? Math.max(0, Math.floor(meta.streamRetries)) : DEFAULT_STREAM_RETRIES;
  const maxBlocks = Number.isFinite(meta.bufferBlocks) ? Math.floor(meta.bufferBlocks) : DEFAULT_BUFFER_BLOCKS;
  const maxBytes = Number.isFinite(meta.bufferBytes) ? Math.floor(meta.bufferBytes) : DEFAULT_BUFFER_BYTES;
  const sig = meta.signal ?? null; // abort 感知——大循环内 streamRetries=Infinity，abort 后若不检查，
  const abortedResult = () => ({ ok: false, err: { code: 'ABORTED', message: 'aborted by caller' } }); // 每次 next 立即拿 aborted finish 会无限重发、永不停止
  const noteStreamError = (failure) => {
    console.log(`[api-master] 流内失败：${failureSummary(failure)}`);
    // stream-error 不逐条落台账（改为每轮一行 event=round），保留控制台可见性
  };
  const timeoutErr = { code: 'TIMEOUT', message: `连续 ${firstChunkTimeoutMs} 毫秒没有任何块到达` };
  let retries = 0;
  // 流内重发只对网络类错误生效——
  // 确定性/限流类（含 429/RATE_LIMIT/1308）不流内热重发：同一 API 只试 1 次即返回失败交外层换 API；仅网络类按
  // 调用方上限（大循环传 Infinity，队内五发默认 3）重发。外层 for(;;) 无限轮与 LOOP_WAIT_MS=5min 不动。
  // 外层与内层分工：外层无限轮保留（不在循环内设总上限），仅内层流内重试按失败类分流
  // （fatal：限流不再无限热打 provider）。
  const resendCapFor = (failure) => failureClassOf(failure) === 'network' && retries < maxRetries;
  for (;;) {
    if (sig?.aborted) return abortedResult(); // 调用方已中止则不再发起发送
    let raw;
    let attemptAbort = null; // 单次发送的 AbortController：超时弃流时主动中止底层 HTTP 请求（见 discardIter）
    const openAttempt = async () => {
      let p = payload;
      if (payload && typeof payload === 'object') {
        attemptAbort = new AbortController();
        const outer = sig ?? payload.signal ?? null;
        const signal = outer ? AbortSignal.any([outer, attemptAbort.signal]) : attemptAbort.signal;
        p = { ...payload, signal };
      }
      return next(p);
    };
    try { raw = await openAttempt(); }
    catch (err) { return { ok: false, err }; }
    if (!(raw && typeof raw[Symbol.asyncIterator] === 'function')) { // 非流式整包：按 dsh 判据检查 failure
      const verdict = dshVerdict(raw);
      if (verdict.failed) return { ok: false, err: verdict.failure, aborted: verdict.aborted }; // aborted 终止性，不重发
      if (raw && typeof raw === 'object' && raw.failure && typeof raw.failure.code === 'string') return { ok: false, err: raw.failure };
      return { ok: true, result: raw };
    }
    let iter = raw[Symbol.asyncIterator]();
    let buffer = []; let bytes = 0;
    // 丢弃在观察的流之前主动关闭底层迭代器——对齐宿主
    // adapterStream finally 的 iterator.return?. 惯例（dsh-llm/lib/index.js:2392-2397）；fire-and-forget
    // 不 await 长尾、同步抛吞掉（关闭失败不得产生新错误路径）。调用点＝观察期的一切弃置（见下）。
    const discardIter = () => {
      try { attemptAbort?.abort(); } catch { /* 同步抛忽略 */ }
      attemptAbort = null;
      const it = iter;
      iter = null;
      try { Promise.resolve(it?.return?.()).catch(() => {}); } catch { /* 同步抛忽略 */ }
    };
    for (;;) {
      if (sig?.aborted) { discardIter(); return abortedResult(); } // 读流中 abort 立即停；先关在观察流
      let item;
      try {
        // 单次读超时：每块单独计时，任意块到达即重置（读到块 → 下一轮重新计时）；不被总时长剩余量封顶
        item = await withTimeout(iter.next(), Math.max(1, firstChunkTimeoutMs));
      } catch (err) {
        const isTimeout = String(err?.message) === 'first-chunk-timeout';
        if (isTimeout && resendCapFor(timeoutErr)) {      // 真超时（网络类）也重发（未提交失败的一种）
          if (sig?.aborted) { discardIter(); return abortedResult(); } // abort 后不再重发；先关在观察流
          retries += 1;
          try { discardIter(); const again = await openAttempt(); iter = again[Symbol.asyncIterator](); } // 换流前关旧流（先 abort 旧请求再重发）
          catch (e2) { return { ok: false, err: e2 }; }
          buffer = []; bytes = 0;
          continue;
        }
        noteStreamError(isTimeout ? timeoutErr : { code: err?.code ?? 'THROW', message: errTextOf(err), status: err?.status });
        if (isTimeout) discardIter();                    // 挂死读未结束，关闭；非超时＝源已抛错自终（不重复关）
        return { ok: false, err: isTimeout ? timeoutErr : err };
      }
      if (item.done) {
        if (buffer.length === 0) return { ok: false, err: { code: 'EMPTY_RESPONSE', message: 'empty-stream' } };
        return { ok: true, result: replayable(buffer, null, { ...meta, committed: true }) };
      }
      const chunk = item.value;
      const verdict = dshVerdict(chunk);
      if (verdict.failed) {
        if (resendCapFor(verdict.failure)) {              // 未提交失败：网络类内部重发；确定性/限流类不流内重发（交外层换 API）
          if (sig?.aborted) { discardIter(); return abortedResult(); } // aborted finish 不触发无限重发；先关在观察流
          retries += 1;
          try { discardIter(); const again = await next(payload); iter = again[Symbol.asyncIterator](); } // 换流前关旧流
          catch (err) { return { ok: false, err }; }
          buffer = []; bytes = 0;
          continue;
        }
        noteStreamError(verdict.failure);                // 重发用尽：落台账并交给外层
        discardIter();                                   // 弃置在观察的流先关闭（buffer 未提交块随之丢弃）
        return { ok: false, err: verdict.failure };
      }
      if (isCommitChunk(chunk)) {                        // 提交：buffer 按序 + 该块一起交给调用方
        buffer.push(chunk);
        return { ok: true, result: replayable(buffer, iter, { ...meta, committed: true }) };
      }
      buffer.push(chunk);
      bytes += chunkBytes(chunk);
      if (buffer.length > maxBlocks || bytes > maxBytes) { // 防膨胀：强制提交
        return { ok: true, result: replayable(buffer, iter, { ...meta, committed: true }) };
      }
    }
  }
}

/** 换档写回——大循环内换到新 API 且成功后，把该会话的默认 API 同步为新 API。
 * 边界：仅非主对话（子代理侧）调用，leader 不动；reasoningEffort 不传（强度在调用时按实际情况调整）；
 * 幂等：写回前读会话当前路由（model.current()，dsh-agent/lib/types/model-selection.js:81-87），provider+model
 * 相同即跳过——宿主 select 内部去重要求 provider+model+reasoningEffort 三者全同（同文件 29-31、89-91 行），
 * 本插件不传 effort，会话记录含 effort 时宿主会判「不同」真的追加事件，故插件侧必须按路由自做幂等；
 * 校验：rt.ctx.get('llm')?.resolveCallConfig 可得则先过一道（异步校验 provider/model 路由，非法抛 LlmError，
 * dsh-llm/lib/index.js:2170-2211），不可得则跳过校验；调用形态：agents.get(sessionId) → 活代理对象 .model
 * （dsh-agent-loop/lib/index.js:545；agents.get 契约见 dsh-tool-cordis/lib/types/api-catalog.js:270-275），
 * model.select({provider, model}) 同步追加 model/selection 会话事件（model-selection.js:88-92）；
 * 本函数整体 try/catch、从不抛错，调用侧另有 withTimeout 护栏：失败只 devlog＋stdout 一行，绝不阻断内容流。 */
export const WRITE_BACK_TIMEOUT_MS = 3_000;
export async function writeBackSelection(rt, sessionId, api) {
  try {
    if (!sessionId || !api?.provider) return { done: false, reason: 'no-session-or-api' };
    const agents = rt?.ctx?.get ? rt.ctx.get('agents') : rt?.ctx?.agents;
    const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined;
    const model = agent?.model;
    if (!model || typeof model.select !== 'function') {
      devlog(`写回 跳过：agents.get(${sessionId}).model.select 不可得（会话不活或宿主形态不符）`);
      return { done: false, reason: 'model-unavailable' };
    }
    let current = null;
    try { current = (typeof model.current === 'function' ? model.current() : null) ?? null; }
    catch { current = null; } // 当前路由读不出：不阻断写回，交给宿主内部去重兜底
    if (current && current.provider === api.provider && current.model === (api.model ?? '')) {
      devlog(`写回 幂等跳过：${keyOf(api)} 已是会话 ${sessionId} 当前路由`);
      return { done: false, reason: 'idempotent-skip' };
    }
    const llm = rt?.ctx?.get ? rt.ctx.get('llm') : rt?.ctx?.llm;
    if (llm && typeof llm.resolveCallConfig === 'function') {
      try {
        await llm.resolveCallConfig({ provider: api.provider, model: api.model ?? '' });
        devlog(`写回 校验通过：${keyOf(api)}`);
      } catch (err) {
        console.log(`[api-master] 写回校验未通过，放弃写回 ${api.provider} / ${api.model}：${errBrief(err)}`);
        devlog(`写回 校验失败：${errTextOf(err)}`);
        return { done: false, reason: 'validation-failed' };
      }
    } else {
      devlog('写回 校验跳过：rt 上 llm.resolveCallConfig 不可得');
    }
    model.select({ provider: api.provider, model: api.model ?? '' }); // 不传 reasoningEffort（保留会话调用时调整）
    console.log(`[api-master] 已写回会话默认 API → ${api.provider} / ${api.model}（会话 ${sessionId}）`);
    devlog(`写回 完成：${keyOf(api)} ← 会话 ${sessionId}`);
    return { done: true };
  } catch (err) {
    console.log(`[api-master] 写回失败（不影响内容返回）：${errBrief(err)}`);
    devlog(`写回 异常：${errTextOf(err)}`);
    return { done: false, reason: 'error' };
  }
}

// —— 等待中监听 ——
/** 可用键集合签名（顺序无关）：用于比较两段队列「可用项集合」是否变化。
 * 签名由纯 key 升级为 `key|source`——纳入每项来源标注
 * （maintainQueue 挂在返回数组上的非枚举 sources Map），「同键不同源」（如 leader 读链从 request-payload
 * 切到 model-current）也能唤醒等待。sources 缺席（手搓队列或旧调用形态）时 source 段为空串，退化为纯 key 签名，
 * 保持行为兼容；key（provider::model）与 source 枚举均不含 '|'，不存在拼接歧义。 */
export function queueSignatureOf(queue) {
  const items = (Array.isArray(queue) ? queue : []).filter((e) => e.available);
  const sources = queue?.sources instanceof Map ? queue.sources : null;
  return items.map((e) => { const k = keyOf(e); return `${k}|${sources?.get(k) ?? ''}`; }).sort().join('|');
}
/** 子代理侧 leader 分槽键：leader 自身不返回空串——
 * 返回本会话当前路由键（sessionModelCurrentOf 实时取，不可得回落本请求 payload 键，经惰性
 * getter），使等待期第 ③ 条判据对 leader 也生效：切换后键变化 → waitForQueueChange 提前结束等待。
 * 直调口径（unknown 等）无跟随语义，仍返回空。 */
export function leaderSlotKeyOf(reqCtx = null) {
  const kind = reqCtx?.identity?.kind;
  if (kind === 'lead') {
    const api = sessionModelCurrentOf(reqCtx) ?? reqCtx?.requestApi ?? pickApi(reqCtx?.payload);
    return api ? routeKeyOf(api) : ''; // 路由键含强度：手动改强度同样唤醒
  }
  if (kind !== 'subagent' && kind !== 'teammate') return '';
  const leaderId = resolveLeaderSessionId(reqCtx);
  const api = leaderId ? readLeaderMainApi(leaderId) : null;
  return api ? routeKeyOf(api) : '';
}
/** 等待段实时比对写槽（切换 API 即更新 mainAPI，不等 LLM 调用）。
 * waitForQueueChange 每段在重建队列之前调用；取 leader 当前路由＝宿主同款 model.current()（pending ??
 * lastUsed——切换后即使没有任何请求来兑现 pending，它就是新值），与分槽/在跑
 * 路由比对，不同则走 writeLeaderMainApi 幂等通道以 source:'model-current' 写 mainApis[leaderId]，返回
 * { changed:true } 由等待方视为「变化」立即唤醒。分身份两条：
 * · lead（leader 自己的循环在等待）：
 * ① 先比对单飞门登记的 requestUpdates（最新后来者 payload 路由，见 noteFollowedLeaderRequest），
 * 与在跑路由不一致则采纳（刷新 reqCtx.requestApi，source='payload' 口径）——补 model.current 不可读/
 * 请求级覆盖的残余形态；先于②处理，②若可比对且不同会再覆盖（宿主实时选择优先）。
 * ② sessionModelCurrentOf(reqCtx) 与在跑路由 reqCtx.requestApi 不一致则刷新之，并记
 * reqCtx.requestApiSource='model-current'（resolveMainApiForQueue 首跳据此标注槽 source 与台账
 * sources；不刷新则唤醒后循环仍使用冻结旧路由、每段幂等回写还会把槽翻回 'payload'）；
 * 再与分槽比对，不同则写槽。
 * · subagent/teammate（子代理/队友循环在等待）：读 leader 会话的 model.current()——sessionModelCurrentOf
 * 只读 identity.sessionId、不判 kind，传 { rt, identity:{ sessionId: leaderId } } 即观察 leader 会话；与
 * 分槽不同则经 writeLeaderMainApi 第 4 参 asLeaderSessionId 落槽（轮询写入口：值＝leader 自己的 current，
 * 写入键＝leader 会话 id，不经请求 payload 通道）——leader 无请求在场，切换也能 ≤ 一段落槽。
 * · 其余（unknown/无身份/直调口径）：不做任何事。rt 一律经 reqCtx.rt（intercept 一次性解析进 reqCtx）；
 * 无 rt、服务不可得、current 无值/thenable/抛错（sessionModelCurrentOf 全故障归一 null）：静默跳过。
 * 纯观察＋幂等落盘；任何异常只 devlog 不抛——等待链路绝不因观察失败中断。 */
export function syncMainApiOnWait(reqCtx) {
  const out = { changed: false };
  try {
    const kind = reqCtx?.identity?.kind;
    if (kind !== 'lead' && kind !== 'subagent' && kind !== 'teammate') return out;
    if (kind === 'lead') {
      const routeApi = () => reqCtx?.requestApi ?? pickApi(reqCtx?.payload);
      // ① 单飞门 requestUpdates（最新后来者路由）与在跑路由不一致则采纳
      const upd = reqCtx?.loopGate?.requestUpdates;
      const updApi = upd?.api?.provider ? apiWithEffort(upd.api) : null;
      const before = routeApi();
      if (updApi && (!before || routeKeyOf(updApi) !== routeKeyOf(before))) {
        reqCtx.requestApi = updApi;
        reqCtx.requestApiSource = 'payload'; // 值来自后来者请求 payload：槽与台账按既有 payload 口径
        writeLeaderMainApi(reqCtx, updApi, 'payload');
        out.changed = true;
        devlog(`等待段：采纳单飞门后来者路由 ${keyOf(updApi)}（原在跑 ${before ? keyOf(before) : '（无）'}），已写槽并唤醒`);
      }
      // ② 主路径：model.current() 与在跑路由不一致则刷新 + 按 model-current 写槽
      const current = sessionModelCurrentOf(reqCtx);
      if (current?.provider) {
        const route = routeApi();
        if (!route || routeKeyOf(current) !== routeKeyOf(route)) { // 含强度：只改强度也算路由变化 → 唤醒重置循环
          reqCtx.requestApi = apiWithEffort(current);
          reqCtx.requestApiSource = 'model-current';
          out.changed = true;
          devlog(`等待段：leader 当前路由 ${keyOf(current)} ≠ 在跑路由 ${route ? keyOf(route) : '（无）'}——刷新在跑路由，下轮按新路由重建队列`);
        }
        const leaderId = resolveLeaderSessionId(reqCtx);
        const slotApi = leaderId ? readLeaderMainApi(leaderId) : null;
        if (leaderId && (!slotApi || routeKeyOf(slotApi) !== routeKeyOf(current))) {
          if (writeLeaderMainApi(reqCtx, current, 'model-current')) out.changed = true;
        }
      } else {
        // B′（失明世界退化， 手选切换不唤醒排查）：
        // sessionModelCurrentOf 不可达时，实时比对与队列签名比对全部失效——订阅镜像写下的 {新, model-current}
        // 槽是唯一活信号。读槽与在跑基线（getter：override ?? payload）比对，不同即采纳槽值（setter＝记
        // requestApiOverride，requestApiSource='model-current'）并唤醒；采纳后 getter/解析链/槽三处同值，
        // 幂等不再重触，不破坏 5 分钟轮间判定。alive 世界（current 可得）此分支不可达。
        const leaderIdBlind = resolveLeaderSessionId(reqCtx);
        const slotApiBlind = leaderIdBlind ? readLeaderMainApi(leaderIdBlind) : null;
        const routeBlind = routeApi();
        if (slotApiBlind?.provider && (!routeBlind || routeKeyOf(slotApiBlind) !== routeKeyOf(routeBlind))) {
          reqCtx.requestApi = apiWithEffort(slotApiBlind);
          reqCtx.requestApiSource = 'model-current';
          out.changed = true;
          devlog(`等待段（current 不可达退化）：分槽 ${keyOf(slotApiBlind)} ≠ 在跑基线 ${routeBlind ? keyOf(routeBlind) : '（无）'}——采纳槽值唤醒`);
        }
      }
      return out;
    }
    // subagent/teammate：观察 leader 会话的 model.current()，分槽不同即经轮询写入口落槽
    const rt = reqCtx?.rt;
    if (!rt) return out;
    const leaderId = resolveLeaderSessionId(reqCtx);
    if (!leaderId) return out;
    const current = sessionModelCurrentOf({ rt, identity: { sessionId: leaderId } });
    if (!current?.provider) return out;
    const slotApi = readLeaderMainApi(leaderId);
    if (slotApi && routeKeyOf(slotApi) === routeKeyOf(current)) return out;
    if (writeLeaderMainApi(reqCtx, current, 'model-current', leaderId)) {
      out.changed = true;
      devlog(`等待段（子代理侧观察）：leader ${leaderId} 当前路由 ${keyOf(current)} ≠ 分槽 ${slotApi ? keyOf(slotApi) : '（无）'}——已按 model-current 落槽`);
    }
    return out;
  } catch (err) {
    devlog(`等待段比对写槽异常（不阻断等待）：${errBrief(err)}`);
    return out;
  }
}
/** 分段等待＋每段检查（替代一次睡满 waitMs 再重建）。
 * 每段（默认 LOOP_WAIT_SEGMENT_MS=3000ms；opts.loopWaitSegmentMs 仅供测试注入）执行：
 * ①检查 signal 中止——沿用 abortableSleep（既有可中止语义不变，中止即返回 {aborted:true}）；
 * ②实时比对写槽（syncMainApiOnWait）：leader 切换 → 刷槽 + 刷在跑路由，任一写入/刷新即变化；
 * ③重建队列（复用 maintainQueue，不引入任何额外数值上限）并比较可用键集合；
 * ④子代理侧重新读取 leader 分槽的 API 键（leaderSlotKeyOf）；
 * 任一变化即提前结束等待（{changed:true, queue:新队列}），交给下一轮立即重试；无变化则累计睡满原等待时长
 * （LOOP_WAIT_MS=300000ms 一行不动）。分段只决定检查频率：不是时长上限、不是放弃出口、不加轮次。
 * 实时比对排在重建之前：重建即用刷新后的路由与分槽，且 resolveMainApiForQueue 的幂等回写不会把刚写下的
 * 'model-current' 槽翻回 'payload'（时序见 syncMainApiOnWait 注释）。 */
export async function waitForQueueChange(waitMs, signal, reqCtx, currentQueue, opts = {}) {
  const segmentMs = Number.isFinite(opts.loopWaitSegmentMs) ? Math.max(1, Math.floor(opts.loopWaitSegmentMs)) : LOOP_WAIT_SEGMENT_MS;
  let queue = currentQueue;
  let sig = queueSignatureOf(queue);
  let slotKey = leaderSlotKeyOf(reqCtx);
  let waited = 0;
  while (waited < waitMs) {
    const step = Math.min(segmentMs, waitMs - waited); // 末段取剩余量：累计恰为原等待时长，不多睡
    // 手选模型／会话池／全局池任一变化都必须立即触发 continue——
    // 睡眠改为可被配置信号打断（sleepConfigSignal），醒后照常比对路由与队列签名，有变即提前进入下一轮。
    const sinceVersion = configVersionNow();
    const slept = await sleepConfigSignal(step, signal, sinceVersion);
    if (slept === 'aborted') return { aborted: true, changed: false, queue, waited };
    if (signal?.aborted) return { aborted: true, changed: false, queue, waited };
    if (slept === 'config') {
      // 配置信号触发：按实际睡到的时长记账（不足一段也算一段的感知），立即进入比对
      waited += Math.min(step, Math.max(1, step)); // 信号醒视为用掉一段预算，防止高频变更下无限空转
    } else {
      waited += step;
    }
    const routeChanged = syncMainApiOnWait(reqCtx).changed; // 先比对写槽/刷在跑路由，再重建队列
    const next = maintainQueue(reqCtx);
    const nextSig = queueSignatureOf(next);
    const nextSlot = leaderSlotKeyOf(reqCtx);
    if (routeChanged || nextSig !== sig || nextSlot !== slotKey) {
      devlog(`等待中变化 第 ${(waited / 1000).toFixed(1)} 秒：${routeChanged ? '路由/分槽已更新；' : ''}${slept === 'config' ? '配置信号触发；' : ''}可用队列 ${sig || '（空）'} → ${nextSig || '（空）'}；leader 分槽 ${slotKey || '（无）'} → ${nextSlot || '（无）'}——提前结束等待，立即进入下一轮`);
      return { aborted: false, changed: true, queue: next, waited };
    }
    queue = next;
    sig = nextSig;
    slotKey = nextSlot;
  }
  return { aborted: false, changed: false, queue, waited };
}

// —— 处理过程（内容缓存每请求一份＋两处打印＋无限重试（无上限）＋dev 六类埋点） ——
export async function handleDisallowed(payload, next, rt, signal, opts = {}, reqCtx = null) {
  const timeoutMs = opts.firstChunkTimeoutMs ?? 30_000; // 测试钩子
  const ledgerFile = opts.ledgerFile ?? LEDGER_FILE;    // 测试钩子
  // 台账文件入 reqCtx——读链深处（resolveMainApiForQueue）的 switch-followed 行与循环台账
  // 同文件、同 opts.ledgerFile 注入口径；reqCtx 为 null 的直调形态不受影响（不写该行）。
  if (reqCtx && typeof reqCtx === 'object' && !reqCtx.ledgerFile) reqCtx.ledgerFile = ledgerFile;
  const nextAttemptAt = Number.isFinite(opts.nextAttemptAt) ? opts.nextAttemptAt : null; // 重置时刻（只随台账落字段，不参与睡眠）
  const content = new Map();                            // 内容缓存：每请求一份（防并发载荷串用）
  const contentEffort = new Map();                      // 内容缓存对应的来源强度（keyOf(e) → 路由强度或 null＝按 payload）：leader 等待中改强度后同 API 缓存须重建
  const session = reqCtx?.session ?? null;              // UI 通道句柄（reqCtx 里已解析）
  const sessionId = reqCtx?.identity?.sessionId ?? '';  // 去重表键（intercept 一次性解析的身份）
  const seen = reqCtx?.notified ?? new Set();           // 台账降噪：同轮同类提示只记一次
  let lastFailure = null;                               // 供 UI retry 事件携带的失败原因
  let queue = maintainQueue(reqCtx);                    // 身份已在 intercept 一次性解析，循环内不再解析
  let round = 0;
  // 唯一受控终止口收敛为一处闭包——运行时 abort，不是轮数上限。
  // 钩子的任何中断收尾必须放行 DSH 原生流程自然闭环，不得自造中断路径：
  // 出口从 throw 'llm-pre-send-aborted' 改为原样 return next(payload)（宿主中断契约姿势(a)）——
  // throw 到不了 agent-loop（宿主注入点 try/catch 吞错回落原生派发，dsh-llm/lib/index.js:2316-2325），且
  // 发生在流消费期会触发 turn 中途重派发（重复请求）；放行后宿主在已中止 signal 上立即产出
  // finish{kind:'aborted'} 分片（:2381-2384＋:2419-2430，signal.aborted 即判 aborted，与错误身份无关），
  // agent-loop 落 attempt→step/end→turn/end{aborted} 原生收环。next 异常（宿主形态不可达——next 同步返回
  // adapterStream 生成器）时回落 undefined＝钩子放弃，宿主注入点自然回落原生派发；任何形态零自造错误。
  // 台账行构造抽成 appendAbortedRow（行形状不变）；abort 结局回写单飞门状态（跟随者据此放行）。
  const abortExit = async (r) => {
    if (reqCtx?.loopGate) reqCtx.loopGate.aborted = true; // 在跑循环以 abort 收尾——跟随者同走放行原生流
    if (reqCtx?.comm) reqCtx.comm.outcome = 'aborted';     // 活跃台账：用户打断＝合法退出
    appendAbortedRow(ledgerFile, payload, { rounds: r, queue });
    return passNative(payload, next, 'abort 放行');
  };
  // 进大循环前明确输出当前 API 不可用、需要尝试其他 API；两个入口（队内五次失败后、队外直入）都经此，一处覆盖两条路径。
  // 公告在轮首中止检查之后——signal 已中止时零提示零尝试零等待直接受控退出；
  // 未中止则照常公告再进第 1 轮，两入口语义一致。
  let announced = false;
  for (;;) {                                            // 无轮数上限；出口只有成功与 abort
    if (signal?.aborted) return abortExit(round);        // 入口与每轮开头即查中止——用户打断后秒级退出；放行原生流不再抛
    if (!announced) {
      announced = true;
      emitNotice(`当前 ${payload?.provider ?? '未知'} / ${payload?.model ?? '未知'} 不可用，开始寻找解决方案`, { api: payload, rounds: 0, ledgerFile, session, sessionId, seen, kind: 'switching', delayMs: 1, failure: { message: `当前 ${payload?.provider ?? '未知'} / ${payload?.model ?? '未知'} 不可用，开始寻找解决方案`, code: 'SWITCHING' } });
    }
    round += 1;
    if (reqCtx && typeof reqCtx === 'object') reqCtx.loopRound = round; // 跟随时第几轮可度量（switch-followed 行 roundsSinceSwitch 数据源；等待段检测时值为刚完成的轮数）
    opts.onRound?.(round);                              // 轮次只用于打印与观察
    const availNow = queue.filter((e) => e.available).length;
    const tried = [];
    for (const e of queue) {
      if (!e.available) { devlog(`每项处理 跳过 ${keyOf(e)}：available=false，不生成内容`); continue; }
      let ready = content.get(keyOf(e));
      // leader 当前路由（等待中可被改强度刷成新值）落在本候选上时，发送拷贝按路由强度重适配：非空字符串＝该档，
      // 空串＝模型默认（删字段）；非 lead/路由不在本候选 → null＝按 payload 自带强度。
      const routeNow = reqCtx?.identity?.kind === 'lead' ? (reqCtx.requestApi ?? null) : null;
      const routeEffort = routeNow && keyOf(routeNow) === keyOf(e) ? (typeof routeNow.reasoningEffort === 'string' ? routeNow.reasoningEffort : '') : null;
      if (ready && contentEffort.get(keyOf(e)) !== routeEffort) { ready = undefined; devlog(`每项处理 ${keyOf(e)}：路由强度变化，内容缓存作废重建`); }
      devlog(`每项处理 尝试 ${keyOf(e)}：${ready ? '缓存命中' : '离线生成'}`);
      const src = routeEffort === null ? payload : { ...payload }; // 发送拷贝的来源（缓存命中时也要有：学得上限重适配用）
      if (routeEffort !== null) { if (routeEffort) src.reasoningEffort = routeEffort; else delete src.reasoningEffort; }
      if (!ready) {
        await ensureEffortCaps(e, reqCtx, signal); // 候选首次发送前查能力（每 API 每请求一次；同步 adaptForApi 只读 effortCaps）
        ready = adaptForApi(src, e, reqCtx); content.set(keyOf(e), ready); contentEffort.set(keyOf(e), routeEffort);
      }
      const startedAt = Date.now();
      let r = null;
      let attemptNo = 0;
      // 同一 API 在本轮内最多 API_ATTEMPT_MAX(=3) 次；只有
      // failureClassOf(失败)==='network' 才立刻在同一轮再试，确定性错误首次失败即跳出、换下一个 API。
      // 3 次之间不加人为间隔（沿用既有节奏）；每次尝试都进本轮 tried（带 attempt／failureClass 字段）并各发提示。
      // confirmSend 内部流内重试分流：网络类 Infinity、确定性/限流类不重发（见 confirmSend）；
      // 此处外层再加同一 API 本轮最多 3 次、仅网络类再试判据（确定性错误首次失败即换下一个 API）。
      for (;;) {
        attemptNo += 1;
        const retryTag = attemptNo > 1 ? `（网络类重试 ${attemptNo}/${API_ATTEMPT_MAX}）` : '';
        const attemptKey = attemptNo > 1 ? `:a${attemptNo}` : '';
        // 尝试前后各发一条 UI 状态（kind 含 API 名，同轮多 API 互不撞 seen 键）
        // GUI 摘要走 commandText——尝试前就给全信息：API 名、第几轮、可用/总数；
        // stdout 文案与 seen/台账口径不动。
        // 尝试前带该 API 最近失败标注（lastFailureNoteOf：''＝从未试过或上次
        // 成功，不加标注），stdout 与 commandText 同文案；计数口径用 countsPhraseOf（leader（mainAPI）/
        // 子代理侧（mainAPI＋允许清单）＋共 Y 项（历史登记））。
        // attemptNo>1 时文案加网络类重试 N/3 后缀、seen 键加 :aN——同轮 3 次失败在 stdout 与 GUI 各自
        // 可见，且首发文案/键不变。
        const lastFailNote = lastFailureNoteOf(e);
        emitNotice(`正在尝试 ${e.provider} / ${e.model}…${lastFailNote}${retryTag}`, { api: e, rounds: round, ledgerFile, available: availNow, total: queue.length, session, sessionId, seen, kind: `trying:${keyOf(e)}${attemptKey}`, delayMs: 1000, commandText: `正在尝试 ${e.provider} / ${e.model}…${lastFailNote}${retryTag}（第 ${round} 轮，${countsPhraseOf(reqCtx, availNow, queue.length)}）`, failure: { message: `正在尝试 ${e.provider} / ${e.model}`, code: 'TRYING' } });
        // 流内重发仅网络类 Infinity、
        // 确定性/限流类（429/1308）不流内热重发（confirmSend 内 resendCapFor 分流）；本处传 Infinity 表示
        // 网络类不设上限，确定性类由 confirmSend 直接返回失败、外层即 break 换 API。
        // 循环外（intercept 队内五次）默认 3（仅网络类重发语义一致）。
        // signal 传入 confirmSend——abort 后流内重发立即停（否则 Infinity 重发每次都拿到
        // aborted finish、永不停止），返回 ok:false(code=ABORTED) 后由轮末/下轮开头的受控出口收尾。
        r = await confirmSend(ready, next, timeoutMs, { api: e, rounds: round, ledgerFile, available: availNow, total: queue.length, streamRetries: Infinity, signal });
        const elapsedMs = Date.now() - startedAt;
        // 能力修正重发（不消耗网络重试次数、不换 API、只一次）：宿主判该档位模型不支持（UNSUPPORTED_REASONING_EFFORT）
        // ＝能力查询未拦住（未知/元数据与实际不符）。把该 API 标为不支持任何档位，去掉 effort 字段立刻重发一次；
        // 再失败按原分类走。首次失败只进 tried（failureClass='effort-adapted'，仅台账标注），不算该 API 的失败记录。
        if (!r.ok && !signal?.aborted && r.err?.code === 'UNSUPPORTED_REASONING_EFFORT' && ready.reasoningEffort !== undefined) {
          if (!(reqCtx?.effortCaps instanceof Map) && reqCtx && typeof reqCtx === 'object') reqCtx.effortCaps = new Map();
          reqCtx?.effortCaps?.set?.(keyOf(e), { efforts: [] });
          tried.push({ api: keyOf(e), code: 'UNSUPPORTED_REASONING_EFFORT', status: r.err?.status ?? null, elapsedMs, attempt: attemptNo, failureClass: 'effort-adapted' });
          devlog(`每项结果 ${keyOf(e)}：宿主判 reasoningEffort=${ready.reasoningEffort} 不支持（能力修正）——标定该 API 无档位，去掉字段立刻重发一次`);
          ready = adaptForApi(src, e, reqCtx); content.set(keyOf(e), ready); contentEffort.set(keyOf(e), routeEffort);
          r = await confirmSend(ready, next, timeoutMs, { api: e, rounds: round, ledgerFile, available: availNow, total: queue.length, streamRetries: Infinity, signal });
        }
        if (r.ok) { tried.push({ api: keyOf(e), code: null, status: null, elapsedMs, attempt: attemptNo, failureClass: null }); break; }
        const failureClass = failureClassOf(r.err);
        // 图片超预算（IMAGE_OFFLOAD_REQUIRED）放回宿主剔图：
        // 死链根因 = 本插件把该错误当 ok:false 吞掉,宿主 dsh-compaction-image-offload 的 request-error handler
        // 永不触发,图不肯标 offloaded,每次重发从原始 payload 带图->永远超预算。此处直接返回带 offloadImages 的
        // 原生 error finish,让 agent-loop 走 request-error -> image-offload 插件剔图打标记 -> retry -> 图已脱标收敛。
        // 仅当 image 类错误且未被用户打断时放回;用户打断仍走 abortExit。failure 须含 offloadImages(正整数),
        // 插件 :142 判 offloadImages===void 0 则 return next 不剔图,故透传原始 r.err(nativeFailureOf 已保字段)。
        if (!signal?.aborted && r.err && (r.err.code === 'IMAGE_OFFLOAD_REQUIRED' || /image offload|image budget|must be offloaded/i.test(String(r.err?.message ?? '')))) {
          devlog(`图片超预算 ${keyOf(e)}:error finish 放回宿主剔图(CODE=${r.err.code},offloadImages=${r.err.offloadImages})`);
          if (reqCtx?.comm) { reqCtx.comm.outcome = 'error'; reqCtx.comm.errorNote = 'image-offload-returned-to-host'; } // 活跃台账：放回宿主＝钩子以错误收尾退出，不是「进循环」
          return errorFinishStream(r.err, signal);
        }
        tried.push({ api: keyOf(e), code: r.err?.code ?? 'THROW', status: r.err?.status ?? null, elapsedMs, attempt: attemptNo, failureClass });
        recordApiFailure(e, r.err); // 失败回写该 API 最近失败记录（下次尝试带标注）
        devlog(`每项结果 ${keyOf(e)}：失败 ${errBrief(r.err)}（第 ${attemptNo} 次，判定=${failureClass}${isRateLimitFailure(r.err) ? '，限流标注（仅日志）' : ''}）`);
        // GUI 摘要沿用本条正文 P / M 失败：code message，API 名与失败摘要同现；
        // stdout 文案与 lastFailure/台账原样不动（第 2/3 次尝试加后缀，与首发区分）。
        emitNotice(`${e.provider} / ${e.model} 失败：${failureSummary(r.err)}${retryTag}`, { api: e, rounds: round, ledgerFile, available: availNow, total: queue.length, session, sessionId, seen, kind: `fail:${keyOf(e)}${attemptKey}`, delayMs: 0, failure: r.err });
        lastFailure = r.err;
        if (reqCtx?.loopGate) reqCtx.loopGate.lastFailure = lastFailure; // 末次失败供跟随者 error 收尾
        if (learnFromError(e, r.err)) { // 学得新上限：本轮下一次尝试立即按收敛值重适配（否则要等下一轮才重生成）
          content.delete(keyOf(e));
          ready = adaptForApi(src, e, reqCtx);
          content.set(keyOf(e), ready);
          contentEffort.set(keyOf(e), routeEffort);
          devlog(`学得上限 ${keyOf(e)}：缓存已清，下次尝试按收敛值重生成`);
        }
        if (r.aborted || signal?.aborted) break;           // 轮内中止即停——不烧队列下一项，转受控退出
        if (failureClass !== 'network' || attemptNo >= API_ATTEMPT_MAX) break; // 确定性错误/3 次用尽：换下一个 API
        devlog(`每项重试 ${keyOf(e)}：网络类错误（${r.err?.code ?? 'THROW'}），同一 API 立刻再试（第 ${attemptNo + 1}/${API_ATTEMPT_MAX} 次，无间隔）`);
      }
      if (r?.ok) {
        recordApiSuccess(e); // 成功清除该 API 最近失败记录（下次尝试不再标注）
        devlog(`每项结果 ${keyOf(e)}：成功`);
        // stdout 保留已切换 API → 新（原 旧）句式（既有打印口径/test 断言不变），
        // GUI 摘要用既定文案 已切换到 新API（原 原API），新旧 API 都在同一行，最后成功的是谁一眼可判。
        emitNotice(`已切换 API → ${e.provider} / ${e.model}（原 ${payload.provider ?? '未知'} / ${payload.model ?? '未知'}）`, { api: e, rounds: round, ledgerFile, available: availNow, total: queue.length, session, seen, kind: 'switch', delayMs: 1, commandText: `已切换到 ${e.provider} / ${e.model}（原 ${payload.provider ?? '未知'} / ${payload.model ?? '未知'}）`, failure: { message: `已切换 API → ${e.provider} / ${e.model}（原 ${payload.provider ?? '未知'} / ${payload.model ?? '未知'}）`, code: 'SWITCHED' } });
        appendRound(ledgerFile, { round, payload, available: availNow, total: queue.length, tried, lastFailure: null, waitMs: 0, nextAttemptAt, action: 'recovered', switchedTo: `${e.provider}/${e.model}`, sources: queueSourcesOf(queue) });
        if (reqCtx?.loopGate) reqCtx.loopGate.winner = { provider: e.provider, model: e.model }; // 胜出 API 供单飞门后来者重发
        // 记录会话级最近胜出 API 记忆（leader 也记，只记插件自己的记忆层，不动会话默认
        // model）——避免切到新 API 后宿主 llm-retry 再进钩子又翻回旧手选：current 可得时记忆才有锚（currentKey），
        // current 不可得跳过（保持既有记忆）。与写回（writeBackSelection，仅 isMainDialogue===false）互不影响。
        rememberLastWinner(reqCtx, e);
        // 换档写回——仅非主对话（子代理侧）把会话默认 API 同步为新 API；
        // leader 一律不写回。writeBackSelection 自身从不抛错，
        // 外面再包 withTimeout 护栏：宿主校验挂死时按超时放弃，绝不阻断内容流返回。
        if (reqCtx?.isMainDialogue === false) {
          const wbTimeout = Number.isFinite(opts.writeBackTimeoutMs) ? Math.max(1, Math.floor(opts.writeBackTimeoutMs)) : WRITE_BACK_TIMEOUT_MS;
          await withTimeout(writeBackSelection(rt, sessionId, e), wbTimeout)
            .catch(() => { console.log(`[api-master] 写回超时放弃（>${wbTimeout}ms，不影响内容返回）`); devlog('写回 超时放弃'); });
        }
        if (reqCtx?.comm) { reqCtx.comm.outcome = 'success'; reqCtx.comm.api = { provider: e.provider, model: e.model }; } // 活跃台账：循环成功（实际发出的 API＝胜出者）
        return r.result;
      }
      if (r?.aborted || signal?.aborted) break;           // 轮内中止即停——不烧队列下一项，转受控退出
    }
    const avail = queue.filter((e) => e.available).length;
    if (signal?.aborted) return abortExit(round);       // 轮内尝试后查中止（台账形状不变；放行原生流不再抛）
    devlog(`本轮完毕 第 ${round} 轮：可用 ${avail} / 共 ${queue.length} 项`);
    // 大循环轮间等待固定为 5 分钟（LOOP_WAIT_MS＝300000ms）。
    // 全失败后不可每秒空转重建队列（会导致系统卡死、GUI 刷屏），轮间等待保持 5 分钟。
    // resetAt 不用于睡眠，只随台账落 nextAttemptAt。
    const waitMs = sleepMsOf(opts); // 默认 300000ms；测试/驱动走 opts.loopWaitMs（首选）或旧名 opts.sleepMs 注入，不改常量
    // 计数口径用 countsPhraseOf——可用 X 项（mainAPI｜mainAPI＋允许清单）/
    // 共 Y 项（历史登记），stdout 与 GUI 共用本条 text。
    // 本条 stdout 与 commandText 句首各缀
    // localTimeStamp() 的 [HH:mm:ss]；emitNotice 去重键剥离该前缀（时间戳不参与去重语义）。
    const waitNoticeText = `${localTimeStamp()} 所有 API 路径均不可用，等待 ${Math.round(waitMs / 1000)} 秒后重试（第 ${round} 轮，${countsPhraseOf(reqCtx, avail, queue.length)}）`;
    emitNotice(waitNoticeText, { api: payload, rounds: round, ledgerFile, available: avail, total: queue.length, session, sessionId, seen, kind: 'wait', delayMs: waitMs, commandText: waitNoticeText, failure: lastFailure ?? { message: '所有 API 路径均不可用', code: 'NO_AVAILABLE_API' } });
    appendRound(ledgerFile, { round, payload, available: avail, total: queue.length, tried, lastFailure, waitMs, nextAttemptAt: nextAttemptAt ?? (lastFailure ? parseResetAt(lastFailure) : null), action: 'retry', sources: queueSourcesOf(queue) });
    // 等待为分段等待＋每段检查——
    // 每段查 signal／实时比对写槽（leader 切换即刷槽+刷在跑路由）／重建队列比较可用键集合／子代理侧
    // 重读 leader 分槽键，任一变化即提前进入下一轮；总时长仍是 LOOP_WAIT_MS（sleepMsOf 取值链不变），
    // 中止语义同 abortableSleep 归一受控退出。
    const waited = await waitForQueueChange(waitMs, signal, reqCtx, queue, opts);
    if (waited.aborted) return abortExit(round); // 放行原生流不再抛
    queue = waited.queue; // 变化时是新队列（已含变化后的可用集合）；无变化时是末段重建的队列（与既有行为同）
  }
}

/** 大循环的唯一登记点（同会话单飞门）。所有进入 handleDisallowed 的路径都经此处：
 * ①无 sessionId → 不并入（各自独立，既有形态），直接跑循环；
 * ②同会话已有在跑循环（并发窗口：本请求五次机会期间对方先进了循环）→ 本请求转跟随，不再开第二条；
 * ③否则开门、把门交给 handleDisallowed 回写结局，并在成功/abort/error 三出口与 catch 中清表（禁止泄漏）。 */
async function enterLoopGated(payload, next, rt, signal, opts, reqCtx, comm = null) {
  const sessionId = reqCtx?.identity?.sessionId || (typeof payload?.sessionId === 'string' ? payload.sessionId : '');
  if (comm) { comm.outcome = 'loop-enter'; if (reqCtx && typeof reqCtx === 'object') reqCtx.comm = comm; } // 活跃台账：进循环（结局由 handleDisallowed 的 abortExit／成功点改写）
  if (!sessionId) return handleDisallowed(payload, next, rt, signal, opts, reqCtx);
  const running = runningLoops.get(sessionId);
  if (running) {
    console.log(`[api-master] 单飞门：会话 ${sessionId} 已有循环在跑，本请求不再开循环，等待其结局`);
    noteFollowedLeaderRequest(rt, reqCtx?.identity ?? null, payload, running); // 并发窗口的后来者同样先写槽并登记 requestUpdates
    return awaitLoopThenResend(payload, next, signal, opts, running, '单飞门', reqCtx, comm);
  }
  const gate = openLoopGate(sessionId);
  reqCtx.loopGate = gate;
  try {
    return await handleDisallowed(payload, next, rt, signal, opts, reqCtx);
  } catch (err) {
    settleLoopGate(gate, { kind: 'error', failure: { code: 'UNKNOWN', message: errTextOf(err) } });
    if (comm && !comm.ended) { comm.outcome = 'error'; comm.errorNote = `loop-throw:${errTextOf(err)}`; } // 活跃台账：循环中途异常＝error（finally 据此落行）
    throw err; // handleDisallowed 现状不抛；异常原样上抛，只保证登记表清理
  } finally {
    settleLoopGate(gate, gateOutcomeOf(gate)); // 成功/abort/error 三出口统一在此 settle＋清表（已 settled 则无操作）
  }
}

// —— 钩子本体 ——
// 紧急停用开关：停用判定本身绝不抛错——
// 任何异常（权限、路径非法、homedir 不可用）一律按「未停用」处理，交给正常流程，绝不把开关自身的错抛给宿主。
// 判定顺序：环境变量 API_MASTER_DISABLE=1（与 lib/index.js 杀开关同名同义；旧名 LLM_PRE_SEND_DISABLE=1 兼容
// 一版、命中打 WARN）优先，其次配置注入的标志文件路径（与 lib/index.js 端点 killswitch 同一文件，两道开关合一）。
// 返回值：命中时返回停用原因字符串（写 devlog 用）；未命中返回空串。
// 配置化停用标志路径：index.js 插件 init 时把
// yml disableMarkerPath 注入（setDisableMarkerPath），钩子与端点 killswitch 共用同一标志文件——
// 面板 killswitch.set 写入即全链生效。
// 不回落旧默认的家目录位置，避免独立 DSH_HOME 实例被真实主目录旧标志停掉。
// 标志缺省路径由 index.js 现算（<DSH_HOME>/data/plugins/api-master/api-master.disabled）并注入；未注入时
// 只有 env 一道路径无关开关，不读任何固定家目录位置（旧位置标志不继承）。
let CONFIGURED_DISABLE_MARKER = '';
export function setDisableMarkerPath(p) {
  CONFIGURED_DISABLE_MARKER = typeof p === 'string' && p.trim() !== '' ? p.trim() : '';
}
export function getDisableMarkerPath() {
  return CONFIGURED_DISABLE_MARKER;
}
export function emergencyStopReason() {
  try {
    if (process.env.API_MASTER_DISABLE === '1') return 'env:API_MASTER_DISABLE=1';
    if (process.env.LLM_PRE_SEND_DISABLE === '1') {
      console.warn('[api-master] WARN 旧环境变量 LLM_PRE_SEND_DISABLE 已弃用，按 API_MASTER_DISABLE 处理（本次同样停用）');
      return 'env:LLM_PRE_SEND_DISABLE=1(legacy)';
    }
  } catch { return ''; }
  try {
    // 配置注入路径（＝yml disableMarkerPath 或按 DSH_HOME 现算的缺省，面板 killswitch.set 写的就是它）
    if (CONFIGURED_DISABLE_MARKER !== '' && existsSync(CONFIGURED_DISABLE_MARKER)) return `flag:${CONFIGURED_DISABLE_MARKER}`;
  } catch { /* 探测失败按未停用 */ }
  return '';
}
/** reqCtx.requestApi 由 intercept 时冻结的常量改为
 * 惰性 getter——每次访问重取当下值：leader＝会话当前路由（sessionModelCurrentOf，与模型比对同源；不可得
 * 回落本请求 payload），其余身份＝本请求 payload（子代理本请求可发、可打断语义不变）。等待段与
 * 每轮重建经本 getter 拿到的都是当下值，不再复用 intercept 时刻的旧值。
 * 注意：实时比对的基线在 resolveMainApiForQueue／queuePlanOf 里直接取 pickApi(reqCtx.payload)（raw payload），
 * 不经本 getter——getter 对 leader 已返回覆盖后的值，若比对双方都经它取，恒等、覆盖永不发生。
 * 导出供测试直测 getter 契约（intercept 内部组装同源调用本工厂）。
 * getter 补 set 通道与 requestApiOverride——syncMainApiOnWait 对在跑路由的采纳
 * （采纳单飞门后来者 payload／刷新为 model.current，原为对冻结常量的直接赋值）在 getter-only
 * 访问器上是严格模式 TypeError，会中断同段后续写槽。合并口径：set＝记 requestApiOverride；get 口径
 * lead＝sessionModelCurrentOf()（实时选择恒优先）?? requestApiOverride（采纳值，
 * 服务不可得时兜底）?? 本请求 payload；非 lead＝requestApiOverride ?? payload（该通道仅
 * lead 采纳，该通道对子代理实际不触发，语义不变）。resolveMainApiForQueue 首跳对 lead 先取采纳值
 * （见该函数注释），比对仍以 raw payload 为基线、实时 current 压过采纳值。 */
export function defineRequestApiGetter(reqCtx) {
  Object.defineProperty(reqCtx, 'requestApi', {
    configurable: true,
    get() {
      const p = payloadRouteOf(this.payload); // 回落值带 payload 强度（与 resolveMainApiForQueue 基线同口径）
      const adopted = this.requestApiOverride ?? null; // 等待段采纳的在跑路由（见函数头注释）
      if (this.identity?.kind !== 'lead') return adopted ?? p;
      return sessionModelCurrentOf(this) ?? adopted ?? p;
    },
    set(v) { this.requestApiOverride = v; }, // 采纳通道：只记 override；get 口径不变（实时 current 优先）
  });
  return reqCtx;
}
export async function intercept(payload, next, rt, signal, opts = {}) {
  // 改造②：紧急停用开关是入口第一判——在一切逻辑之前（早于辅助请求分流、登记、身份解析、
  // 队列维护、循环）；命中即直通原生流，其余逻辑一行不跑，也不读写任何状态文件。
  const stopReason = emergencyStopReason();
  if (stopReason) {
    devlog(`入口 紧急停用开关命中（${stopReason}）：直通原生流——不读写状态文件、不登记、不进队、不开循环`);
    return next(payload);
  }
  // —— 活跃通信台账（进入钩子登记、合法退出则退出）——
  // 登记点＝停用判定之后、一切逻辑之前（停用态不记账，与不读写任何状态文件口径一致）。payload 完整存
  // 。外层 try/finally 必达：intercept 任何出口（return／throw）都经 finally endComm 删行——残留
  // 文件＝进程被强行中断（kill -9／崩溃）的通信，重启后由 active-comm.recoverInterruptedComms 恢复。
  // outcome 由各出口显式设（success／aborted／native／loop-enter／error）；未设即退出默认 'error'。
  // beginComm 返回 null（未配置路径／超限／写盘失败）时台账静默，请求照常进行。
  const sid = typeof payload?.sessionId === 'string' ? payload.sessionId : null;
  // 子代理 checkpoint：登记时记父会话。发请求的子代理此刻必然是活的，
  // 父链一定在内存活表里——三级都查活表，服务一律**请求态现取**（不预取、不在 attach 期快照）：
  // ①rt.parentOf（宿主 agents 注册表查 header.parentSession，plugin-shell 每请求现造）
  // ②parentSessionViaFallback（模块级活表层解析器：sessions 会话表 → agentTeams.tryMembership 自适应探测）
  // ③parentSessionViaRequestState（本文件请求态同源路径：sessionHeaderById/serviceOf——与 resolveIdentity、
  // resolveLeaderSessionIdFresh 同一条取服务路径；判据即此级）
  // ①查不到而落 null 的后果：残留被恢复端误判主会话 → no-live-root-after-chain 空转 24h 清扫＝永远无法恢复。
  // 三级全是内存查表、全程 try/catch、失败回落 null——登记热路径不因此抛错变慢。
  let parentSession = null;
  try { parentSession = typeof rt?.parentOf === 'function' ? rt.parentOf(sid) : null; } catch { parentSession = null; }
  const hasParent = () => typeof parentSession === 'string' && parentSession !== '' && parentSession !== sid;
  if (sid && !hasParent()) {
    try { parentSession = parentSessionViaFallback(sid); } catch { parentSession = null; }
  }
  if (sid && !hasParent()) {
    try { parentSession = parentSessionViaRequestState(sid, rt); } catch { parentSession = null; }
  }
  const comm = beginComm({ sessionId: sid, api: pickApi(payload), purpose: payload?.purpose ?? null, payload, parentSession });
  try {
    // 钩子层注入（手动发消息队列优先级低，可能送不到）：重启后本会话（或其子代理）有中断残留时，
    // 把恢复提示注入本次请求首条 system content（appendSystemText 浅拷贝，不写对话历史、不依赖会话队列），随请求发给 LLM。
    // 替代旧 followup/steer 主动推送。辅助请求（purpose 非空）不注入。
    if (sid && !payload?.purpose) {
      try {
        const items = takeResidualsFor(sid);
        if (items.length > 0) {
          const text = residualSystemText(items);
          if (text) { payload = appendSystemText(payload, text); devlog(`入口 钩子层注入恢复提示：${items.length} 条残留（${items.map((i) => i.kind).join(',')}）`); }
          // 目标续轮（自动 resume active 目标）：宿主在 agent/created 强制 disarmed；
          // 本会话有中断残留＝刚经历重启 → 顺带重新武装其 active 目标（经 opts.resumeGoal 注入，取 live agent 走 agents.get）。
          if (resumeGoalForInjection && items.some((i) => i.kind === 'self')) {
            try {
              const agent = rt?.ctx?.get?.('agents')?.get?.(sid);
              if (agent) { const r = await resumeGoalForInjection(agent, sid); if (r?.resumed) devlog(`入口 目标续轮：${r.id} 已重新武装`); }
            } catch (err) { devlog(`入口 目标续轮异常（不阻断）：${errBrief(err)}`); }
          }
        }
      } catch (err) { devlog(`入口 钩子层注入异常（不阻断）：${errBrief(err)}`); }
    }
    const ret = await interceptInner(payload, next, rt, signal, opts, comm);
    // 流尾收尾：返回的是尚未消费的流（replayable / passNative 的原生流）——合法离开钩子以流被消费完为准，
    // 故 endComm 推迟到流的 finally（流 done／throw／调用方 return 都收尾）；流传输中途进程被杀同样留残留
    // （否则流中途重启测不到）。推迟期间 finally 不收尾（comm.deferred 标记）。非流返回值立即收尾。
    if (comm && !comm.ended && ret && typeof ret[Symbol.asyncIterator] === 'function') {
      comm.deferred = true;
      // 死台账保险：流被取走却迟迟不收尾（调用方永不消费／源挂死且无块超时）
      // → COMM_MAX_STREAM_MS 后强制按 'error' 收尾并 WARN；unref 不拖住进程退出。opts.commMaxStreamMs 为测试注入通道。
      const maxMs = Number.isFinite(opts.commMaxStreamMs) && opts.commMaxStreamMs > 0 ? Math.floor(opts.commMaxStreamMs) : COMM_MAX_STREAM_MS;
      const guard = setTimeout(() => {
        if (comm.ended) return;
        comm.outcome = 'error';
        comm.errorNote = 'stream-not-finished-before-guard';
        console.warn(`[api-master] 活跃通信 ${comm.id} 的流 ${maxMs}ms 内未收尾，按 error 收尾（防死台账）`);
        endComm(comm, { ledgerFile: opts.ledgerFile ?? LEDGER_FILE, extra: { identity: comm?.identity ?? null, note: comm.errorNote } });
      }, maxMs);
      guard.unref?.();
      comm.guard = guard;
      return wrapStreamThenEnd(ret, comm, opts);
    }
    return ret;
  } finally {
    if (!comm?.deferred) endComm(comm, { ledgerFile: opts.ledgerFile ?? LEDGER_FILE, extra: { identity: comm?.identity ?? null } });
  }
}
/** 流尾收尾保险时限（死台账兜底；opts.commMaxStreamMs 测试注入）。 */
export const COMM_MAX_STREAM_MS = 30 * 60 * 1000;
/** 把台账收尾挂到流的 finally：流 done／throw／调用方提前 return 都收尾；块原样透传。
 * 结局修正：replayable 在已提交后源出错时不 throw、而是向流内产出原生形状 finish{kind:'error'|'aborted'} 分片
 * 再正常 done——包装层看到 finish 分片即把 outcome 改为 error／aborted，台账不把失败的流记成 success。 */
export function wrapStreamThenEnd(stream, comm, opts) {
  const noteChunk = (chunk) => {
    try {
      if (!chunk || chunk.type !== 'finish' || !chunk.reason) return;
      const k = chunk.reason.kind;
      // 仅在出口未自带更具体的 errorNote 时记通用值（image-offload-returned-to-host 等更具体的值不被覆盖）
      if (k === 'error') { comm.outcome = 'error'; if (!comm.errorNote) comm.errorNote = 'stream-finished-with-error'; }
      else if (k === 'aborted') { comm.outcome = 'aborted'; if (!comm.errorNote) comm.errorNote = 'stream-finished-aborted'; }
    } catch { /* 只做标注，不影响流 */ }
  };
  const finishMeta = () => ({ identity: comm?.identity ?? null, ...(comm?.errorNote ? { note: comm.errorNote } : {}) });
  return {
    [Symbol.asyncIterator]() {
      const it = stream[Symbol.asyncIterator]();
      let closed = false;
      const close = () => { if (comm.guard) { clearTimeout(comm.guard); comm.guard = null; } endComm(comm, { ledgerFile: opts.ledgerFile ?? LEDGER_FILE, extra: finishMeta() }); };
      return {
        async next() {
          try {
            const item = await it.next();
            if (!item.done) noteChunk(item.value);
            if (item.done && !closed) { closed = true; close(); }
            return item;
          } catch (err) {
            if (!closed) { closed = true; comm.outcome = 'error'; comm.errorNote = 'stream-threw'; close(); }
            throw err;
          }
        },
        async return(v) {
          // 迭代器协议：return() 必须返回对象；底层无 return 时兜底 done
          try { const r = await it.return?.(v); return r ?? { done: true, value: undefined }; }
          finally { if (!closed) { closed = true; close(); } }
        },
        async throw(e) {
          try { const r = await it.throw?.(e); return r ?? { done: true, value: undefined }; }
          finally { if (!closed) { closed = true; comm.outcome = 'error'; close(); } }
        },
      };
    },
  };
}
/** intercept 本体（活跃通信台账包在外层 intercept 的 try/finally 里；comm 为台账句柄，各出口设 comm.outcome）。 */
async function interceptInner(payload, next, rt, signal, opts, comm) {
  // 预热：停用开关未命中才预热；早于辅助请求分流——宿主启动后最早请求即触发。
  maybeWarmModelListings(rt, opts);
  // 辅助/背景请求（payload.purpose 非空——session-title／auto-review；compaction 例外，
  // 走主链路）一律不进循环、不附到在跑循环结局、不做任何重试，直接
  // next(payload) 放行原生流（宿主自己发送，失败由宿主报错）。
  if (isAuxiliaryRequest(payload)) {
    devlog(`入口 辅助请求（purpose=${payload.purpose}）：不进循环、不等门、不重试，直接放行原生流（宿主自己发送）`);
    if (comm) { comm.outcome = 'native'; comm.identity = { kind: 'auxiliary', name: payload.purpose }; }
    return passNative(payload, next, '辅助请求');
  }
  // 观察登记：未知身份请求也照常登记流经 API（登记≠写 mainAPI 分槽、≠开循环）。
  registerObserved(payload);
  // 身份不可确证（无 sessionId／会话查无／注册表不可用）→ 不写 mainAPI 分槽、不开大循环，
  // 直接放行原生流——身份不明即无法保证其可被打断。
  const identity = resolveIdentity(payload, rt);
  if (comm) { comm.identity = { kind: identity.kind, name: identity.name ?? null }; comm.sessionId = identity.sessionId ?? comm.sessionId; updateCommSessionId(comm, identity.sessionId); } // 回填真实 sessionId 到文件，恢复才能定位会话
  if (identity.kind === 'unknown') {
    devlog('入口 身份 unknown（无 sessionId 或会话查无）：不写 mainAPI 分槽、不开循环，直接放行原生流');
    if (comm) comm.outcome = 'native';
    return passNative(payload, next, '身份 unknown');
  }
  // 同会话单飞门——已有循环在跑时，本请求不再自起循环，等其结局后按胜出 API 重发一次。
  const runningGate = identity.sessionId ? runningLoops.get(identity.sessionId) : null;
  if (runningGate) {
    console.log(`[api-master] 单飞门：会话 ${identity.sessionId} 已有循环在跑，本请求等待其结局后按胜出 API 重发一次`);
    noteFollowedLeaderRequest(rt, identity, payload, runningGate); // 进等待前先按本次 payload 写槽＋登记 requestUpdates——后来者路由不丢弃
    if (comm) comm.outcome = 'loop-enter'; // 单飞门等待：结局由 awaitLoopThenResend 决定，其内部按结局改写 outcome
    return awaitLoopThenResend(payload, next, signal, opts, runningGate, '单飞门', { identity, rt, payload, isMainDialogue: identity.kind === 'lead' }, comm);
  }
  // rt 与主对话判定（isMainDialogueRequest 同源）一并入 reqCtx，一次性解析、向下只读传递——
  // maintainQueue 分流、正源链、换档写回共用；循环内不重复解析。
  // requestApi＝请求自带 provider/model（pickApi 同源）；它就是建队首选正源
  // （主对话＝leader 实际 API，子代理＝本会话实际 API，恒入列不进队外）。
  // requestApi 改为 defineRequestApiGetter 挂的惰性 getter（不再冻结）；payload／ledgerFile
  // 一并入 reqCtx（只读）：前者供 getter 与模型比对每轮重取 raw 基线，后者供读链深处的 switch-followed
  // 台账行与循环台账同文件（opts.ledgerFile 注入口径不变）。
  const reqCtx = defineRequestApiGetter({ identity, startedAt: Date.now(), session: resolveSession(rt, payload), notified: new Set(), rt, isMainDialogue: isMainDialogueRequest(payload, rt, identity), payload, ledgerFile: opts.ledgerFile ?? LEDGER_FILE, effortCaps: new Map() });
  // 异常形态预判＋在册预设默认表（异步，进路由之前）：子代理/团队席带了预设名但系统注册表查无 → 路由兜底逻辑型；
  // 注册表全部在册预设按特征词现算的默认表 → 路由按「用户数据 > 现算默认 > normal」查（与映射页面板同一纯函数）。
  // 宿主注册表无同步读法，故在此 async 入口算好挂到 reqCtx；queuePlanOf 只读。查询失败/服务缺席 → 不兜底、不算默认（不误伤）。
  // 带预设名的请求都查（主对话的池候选同样按任务类型取）；预设名为空直接跳过（省一次注册表查询）。
  // 创建头预设（presetAtCreation）非空也查——当前预设被兜底换成在册的缺省预设时，要算「原预设查无」这一事实（creationUnregistered）。
  if (typeof identity?.agentPreset === 'string' && identity.agentPreset.trim() !== '' || typeof identity?.presetAtCreation === 'string' && identity.presetAtCreation.trim() !== '') {
    try {
      const facts = await presetRegistryFacts(identity, rt?.ctx);
      reqCtx.presetUnregistered = facts.unregistered;
      reqCtx.presetDefaults = facts.defaults;
      reqCtx.presetCreationUnregistered = facts.creationUnregistered === true;
      lastPresetDefaults = facts.defaults;
    } catch { reqCtx.presetUnregistered = false; reqCtx.presetCreationUnregistered = false; }
    if (reqCtx.presetUnregistered === true) devlog(`身份解析 预设 ${identity.agentPreset} 在系统注册表查无（会话 ${identity.sessionId}）→ 本次请求任务类型兜底逻辑型`);
    else if (reqCtx.presetCreationUnregistered === true) devlog(`身份解析 创建头预设 ${identity.presetAtCreation} 在系统注册表查无、当前预设 ${identity.agentPreset}（会话 ${identity.sessionId}）→ 预设被兜底换过，子代理/团队席按原预设判类型`);
  }
  devlog(`入口 当前请求 API：${payload?.provider ?? '未知'} / ${payload?.model ?? '未知'}；身份：${identity.kind} / ${identity.name || '空'}；主对话=${reqCtx.isMainDialogue ? '是（leader 策略：仅 mainAPI）' : '否（mainAPI＋允许清单）'}`);
  const queue = maintainQueue(reqCtx);
  // 默认 API（进循环前那次直通用的 API；口径见 docs/ROUTE_RESOLUTION.md）：
  // · 主代理（lead）：永远是手选（本请求 payload 的 provider/model）。不读记忆、不读失败记录——
  // 主对话每一次判断独立，不受历史信息影响。
  // · 子代理/队友：永远是上次的（lastWinners[自身 sid]）；没有上次 → 兜底读 leader 手选槽；再无 → 本请求 payload。
  const kind = reqCtx?.identity?.kind;
  let cur = null;
  let rawPayloadApi = pickApi(payload);
  if (kind === 'lead') {
    cur = rawPayloadApi ?? resolveMainApiForQueue(reqCtx, {});
  } else if (kind === 'subagent' || kind === 'teammate') {
    const selfSid = reqCtx?.identity?.sessionId ?? payload?.sessionId ?? null;
    const leaderId = resolveLeaderSessionId(reqCtx);
    const last = selfSid ? readLastWinner(selfSid) : null;
    if (last) { cur = last.api; devlog(`入口 子代理默认 API＝上次胜出 ${keyOf(cur)}（${selfSid}）`); }
    else {
      const slot = leaderId ? readLeaderMainApi(leaderId) : null;
      if (slot) { cur = slot; devlog(`入口 子代理默认 API＝兜底 leader 手选槽 ${keyOf(cur)}（无上次胜出）`); }
      else { cur = rawPayloadApi; devlog(`入口 子代理默认 API＝兜底本请求 payload ${cur ? keyOf(cur) : '无'}（无上次胜出、无 leader 槽）`); }
    }
  } else {
    cur = rawPayloadApi;
  }
  // 默认 API 必须在队列里（否则 manualRowHit 判队外、进循环后按队列发 payload，默认 API 形同虚设）。
  // 子代理「上次胜出」可能不在池/允许清单/槽/payload 任一处（池变更后）——不在则补一行 available=true、source=subagent-default。
  // 不改变既有行顺序（追加到末尾）；可用性仍过 manualPickAvailability（禁用时段不可用）。
  if (cur?.provider && !(Array.isArray(queue) && queue.some((e) => keyOf(e) === keyOf(cur)))) {
    const reader = getPoolReader();
    const mp = reader && typeof reader.modelPool === 'function' ? reader.modelPool() : null;
    const v = manualPickAvailability(mp ? switchTableOf(mp) : null, cur, null);
    queue.push({ provider: cur.provider, model: cur.model ?? '', available: v.available, reason: v.available ? null : v.reason });
    devlog(`入口 默认 API ${keyOf(cur)} 不在队列，补入（available=${v.available}${v.available ? '' : '，' + v.reason}）`);
  }
  // 手选强制可用（最高优先级：手选必须可用，除非在禁用时段与左档 hard-disabled； 
  // ×＝彻底不可用，包括手选也不可用）：
  // 手选 API 只要在队列里（含被池/开关标 available=false 的行）即直通发送——手选是用户当下的明确意图，
  // 不因池勾选/开关登记状态被拒。例外＝时段拦截（manualPickAvailability 判 outside-window/invalid-window）
  // 与左档（hard-disabled）——addManualPick 已把这两类行标 false，进循环顺位；其余 available=false 一律放行。
  const manualRow = cur ? queue.find((e) => keyOf(e) === keyOf(cur)) : null;
  // 手选不可 override 例外＝禁用时段＋左档：addManualPick 已把这两类行标 available=false
  // 且 reason=outside-window|invalid-window|hard-disabled；
  // 其余 available=false（池勾选/开关登记态）对手选一律放行（最高优先级：手选必须可用，除非在禁用时段）。
  const hit = manualRowHit(queue, cur);
  if (!hit && comm?.file) logRouteMiss(comm.file, queue, cur, reqCtx); // 队外诊断：写 route-miss.jsonl（定位手选在队内却显示队外）
  devlog(`入口 队内判定：${hit ? (manualRow && manualRow.available !== true ? '手选在队但时段拦截，进循环顺位' : '在队（手选强制直通，忽略可用标记），直透原生流') : '队外，进处理过程'}`);
  if (hit) {
    const timeoutMs = opts.firstChunkTimeoutMs ?? 30_000;
    const attempts = Number.isFinite(opts.preLoopAttempts) && opts.preLoopAttempts > 0 ? Math.floor(opts.preLoopAttempts) : PRE_LOOP_ATTEMPTS;
    const fixedDelay = Number.isFinite(opts.preLoopDelayMs) ? Math.floor(opts.preLoopDelayMs) : null;
    const ledgerFile = opts.ledgerFile ?? LEDGER_FILE;
    let lastErr = null;
    // 直通发给 cur（默认 API）：payload 显式 API 与 cur 不一致时（子代理默认＝上次胜出/槽，≠本请求 payload），
    // 按 cur 改写发送拷贝（adaptForApi 浅拷贝，不动宿主 deepFreeze 原 payload）；一致则原样直透（主对话手选场景）。
    const rawApi = pickApi(payload);
    // 首发前先查 cur 的模型能力（每请求一次）：payload 带强度而模型不支持该档时，直通首发即按能力下调/删字段。
    // 与 cur 同路由时只浅拷贝改这一个字段（不追加身份标记——主对话直透形态不变），避免空转五发与「不可用→找方案」提示噪音。
    let sendPayload = (cur && rawApi && keyOf(rawApi) !== keyOf(cur)) ? adaptForApi(payload, cur, reqCtx) : payload;
    if (sendPayload === payload) {
      await ensureEffortCaps(cur, reqCtx, signal);
      if (typeof payload.reasoningEffort === 'string' && reqCtx.effortCaps instanceof Map && reqCtx.effortCaps.has(keyOf(cur))) {
        const probed = applyEffortCaps({ ...payload }, cur, reqCtx);
        if (probed.reasoningEffort !== payload.reasoningEffort) { sendPayload = probed; devlog(`入口 直通按模型能力改强度：${payload.reasoningEffort} → ${probed.reasoningEffort ?? '（无字段）'}`); }
      }
    } else {
      await ensureEffortCaps(cur, reqCtx, signal);
      sendPayload = applyEffortCaps(sendPayload, cur, reqCtx);
    }
    if (sendPayload !== payload) devlog(`入口 直通按默认 API 改写：${keyOf(rawApi)} → ${keyOf(cur)}`);
    for (let attempt = 1; attempt <= attempts; attempt += 1) { // 进循环前同一 API 连试 5 次，不换 API
      const sent = await confirmSend(sendPayload, next, timeoutMs, { api: cur, rounds: attempt, ledgerFile, available: queue.filter((e) => e.available).length, total: queue.length }); // 五发不带 signal：每发都真实发出（中止时宿主侧快败、真实错误入账），保留五次机会语义
      if (sent.ok) { recordApiSuccess(cur); rememberLastWinner(reqCtx, cur); if (comm) comm.outcome = 'success'; return sent.result; } // 成功清除；队内直通成功补记 last-winner（守卫内仅 leader 记录）；活跃台账：success（流尾收尾见 intercept 外层）
      lastErr = sent.err;
      recordApiFailure(cur, sent.err); // 失败回写最近失败记录（每发覆盖，末次为准）
      devlog(`首次尝试 ${attempt}/${attempts} 失败：${errBrief(sent.err)}${isRateLimit(sent.err) ? '（限流标注，仅日志）' : ''}`);
      // 间隔等待可中止——已中止时跳过剩余间隔、但不提前结束五发（每发都真实发出，失败即止，
      // 保单飞门五次机会语义：最后一发错误如实进 enter 行）；随后轮首检查受控退出。
      if (attempt < attempts) await abortableSleep(fixedDelay ?? attempt * 1000, signal);
    }
    // 五次全失败：只打印最后一次错误，再进队列重试（失败原因不参与跳过判断）
    logRetryEnter(payload?.provider, payload?.model, errBrief(lastErr), { api: cur, rounds: 1, ledgerFile, available: queue.filter((e) => e.available).length, total: queue.length, session: reqCtx.session, seen: reqCtx.notified, kind: 'enter', delayMs: fixedDelay ?? 1000, failure: lastErr });
    const resetAt = parseResetAt(lastErr);                   // 仅用于决定循环内睡眠时长
    devlog(`队内五次尝试均失败进入重试：${isRateLimit(lastErr) ? '限流标注（仅日志）' : '非限流'}，resetAt=${resetAt === null ? '未解析' : new Date(resetAt).toISOString()}`);
    return enterLoopGated(payload, next, rt, signal, { ...opts, nextAttemptAt: resetAt }, reqCtx, comm);
  }
  logRetryEnter(payload?.provider, payload?.model, '当前 API 不在可用队列（队外请求）', { api: cur, rounds: 1, ledgerFile: opts.ledgerFile ?? LEDGER_FILE, available: queue.filter((e) => e.available).length, total: queue.length, session: reqCtx.session, seen: reqCtx.notified, kind: 'enter', delayMs: 0, failure: { message: '当前 API 不在可用队列（队外请求）', code: 'NOT_IN_QUEUE' } });
  return enterLoopGated(payload, next, rt, signal, opts, reqCtx, comm);
}

/** 手选队内命中判定（纯函数，导出供回归测试 组；最高优先级：
 * 手选必须可用（除非在禁用时段或左档彻底禁用）；
 * ×＝彻底不可用（包括手选也不可用）：
 * · 手选 API 在队列里（含被池/开关标 available=false 的行）→ true 直通发送——手选是用户当下的
 * 明确意图，不因池勾选/开关登记状态被拒（池未勾选 pool-unchecked、总开关 disabled
 * 均放行）。
 * · 例外＝禁用时段（addManualPick 已标 available=false 且 reason=outside-window|invalid-window）
 * 与左档彻底禁用（reason=hard-disabled）：此时 false 进循环
 * 顺位（可用项自动切到池内下一个有效项；全无候选按既有等待循环兜底，不得直通）。
 * @param {Array<{api:{provider:string,model?:string}, available?:boolean, reason?:string|null}>} queue maintainQueue 产物 all[]
 * @param {{provider:string, model?:string}|null} cur 手选解析结果（intercept 的 cur）
 * @returns {boolean} true=队内命中（直通原生流）；false=队外/时段拦截（进处理循环）
 */
export function manualRowHit(queue, cur) {	if (!cur || typeof cur.provider !== 'string' || cur.provider === '') return false;
	const wantP = cur.provider;
	const wantM = typeof cur.model === 'string' ? cur.model : '';
	const rows = Array.isArray(queue) ? queue : [];
	// 时段 reason 映射（maintainQueue 以非枚举属性挂 reasons Map：注册表扁平行不携带 reason，
	// 时段拦截信号经此传递；plan 形态行（测试/内部）自带 row.reason）。
	const reasons = queue && typeof queue === 'object' && queue.reasons instanceof Map ? queue.reasons : null;
	for (const row of rows) {
		// 双形态兼容：plan 行 {api:{provider,model}}（queuePlanOf 内部/测试）；维护后注册表扁平行 {provider,model}
		// （maintainQueue 返回的 ordered——生产 intercept 实际传入形态， 修形态错配漏判）。
		const p = row ? (row.api ? row.api.provider : row.provider) : undefined;
		if (typeof p !== 'string' || p !== wantP) continue;
		const m = row.api ? row.api.model : row.model;
		if ((typeof m === 'string' ? m : '') !== wantM) continue;
		if (row.available !== false) return true;
		// 手选不可 override 的例外集：左档 hard-disabled
		// （enabled:'blocked'，api-pool.mjs switchVerdictOf 判）与禁用时段同级——「×＝彻底不可用（包括
		// 手选也不可用）；左档与时段同为不可 override 例外，否则左档会落进手选可 override 分支而直通被禁模型。
		const reason = row.reason ?? (reasons ? reasons.get(`${wantP}::${wantM}`) : undefined);
		return !(reason === 'outside-window' || reason === 'invalid-window' || reason === 'hard-disabled');
	}
	return false;
}

/** 队外诊断（手选明明在队内却显示队外）：hit=false 时把 cur 与队列 keys 落盘到
 * <ledgerDir>/route-miss.jsonl（一句一行，量小），供离线定位 cur 与队列条目不匹配的确切原因——
 * provider/model 字符串不一致、缺项、还是禁用时段误判。永不抛；comm.file 为空（无台账）则跳过。 */
function logRouteMiss(commFile, queue, cur, reqCtx) {
  try {
    if (typeof commFile !== 'string' || commFile === '') return;
    const dir = dirname(dirname(commFile)); // 上级目录（与 recover-log.jsonl 同目录），不污染 active-llm/ 台账目录
    const keys = {
      cur: cur ? `${cur.provider}::${cur.model ?? ''}` : 'null',
      provider: cur?.provider ?? null,
      model: cur?.model ?? null,
      queueKeys: (Array.isArray(queue) ? queue : []).map((e) => {
        const p = e?.api ? e.api.provider : e?.provider;
        const m = e?.api ? e.api.model : e?.model;
        const avail = e?.available !== true ? false : true;
        const reason = e?.reason ?? null;
        return `${p}::${(m ?? '')}${avail ? '' : '(unavail)'}${reason ? `:${reason}` : ''}`;
      }),
      qCount: Array.isArray(queue) ? queue.length : 0,
      kind: reqCtx?.identity?.kind ?? null,
      isMainDialogue: reqCtx?.isMainDialogue ?? null,
      sessionId: (() => { try { return reqCtx?.session?.id ?? reqCtx?.sessionId ?? null; } catch { return null; } })(),
    };
    appendFileSync(join(dir, 'route-miss.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...keys }) + '\n');
  } catch { /* 诊断落盘失败不影响请求 */ }
}
