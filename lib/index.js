/**
 * dsh-api-master — DSH 宿主插件：全局模型池 + 每对话 API 权限池 + LLM 请求前置钩子
 *
 * Copyright (c) 2026 hrsong
 * SPDX-License-Identifier: MIT
 * License text: see LICENSE in the package root.
 */
/**
 * lib/index.js — api-master 服务端入口（按会话存储 API 权限池 ＋ 模型池 ＋ LLM 请求前置钩子）
 *
 * 钩子直接消费模型池，不热加载外部插件。
 * - HTTP 端点 `POST /api/api-master/api`，body `{method, params}`，方法：pool.get / pool.set / pool.clear /
 * providers.list / modelPool.get / modelPool.set / allowedModels.get / allowedModels.set /
 * presetTaskMap.get / presetTaskMap.set / presets.list / killswitch.get / killswitch.set / config.version /
 * activeComms.list / activeComms.interrupted（活跃通信台账）/ seatRole.get / seatRole.set
 * （席位定位覆盖）/ identity.current / pool.list（对话窗口标注与生效预览）；
 * - 模型库跟随：宿主 `llm/adapters-updated` 事件在 apply 内订阅（cordis ctx.on），触发即
 * bumpConfig('adapters-updated')；`providers.list` 每次现算结果短哈希、与上次不同即
 * bumpConfig('providers-changed')；`config.version` 每次调用现算模型目录指纹（yml 的
 * provider→models 全表＋宿主 provider id 集），与上次不同即 bumpConfig('catalog-changed')。
 * yml 只改 models 不换路由时宿主不发事件，而哈希兜底依赖有人调用 providers.list；目录指纹让面板
 * 仅靠自己的 3s 轮询即可发现清单源变化。
 * `config.version` 端点透出 {version, bumpedAt, lastSource}，前端面板打开期间每 3s 轮询该端点，版本变了才重拉
 * providers.list（见 lib/client.js MODEL_CATALOG_POLL_MS 注释）；
 * - 活跃 LLM 通信台账＋重启后恢复（钩子入口登记、合法退出即删行，用于检测因意外强行中断的 LLM 通信，
 * 如宿主重启；中断的钩子在重启后应恢复）：lib/adapter/active-comm.mjs，目录形态
 * <activeLedgerPath>/active-llm/<id>.json，payload 完整存；apply 启动后延迟 RECOVER_DELAY_MS 扫残留
 * → sessionController.resolveAgent → followup/steer 让会话自己继续（不重放 payload；工具重复执行在
 * 最危险窗口无机制保证，防线＝硬约束文案＋risk 标签，边界见 active-comm.mjs 头注五）；端点
 * activeComms.list / activeComms.interrupted；config 键 activeLedgerPath（默认 <statePath 同目录>/active-llm）；
 * - 存储见 lib/pool.mjs（单文件按 sessionId 分槽＋原子写＋内存 map）；模型池与 presetTaskMap 见 lib/model-pool.mjs；
 * - providers.list 走宿主 llm 服务（ctx.get('llm').listProviders() 为主，join listConfigurableProviders()）；
 * - 可用性口径：listProviders() 只反映已注册 adapter 路由，与凭据无关（deepseek adapter 在 apply 期无条件注册）。
 * 真正可用须再探凭据：API key 型 credentials.describe(ref).configured === true；account 型
 * deepseekAccount.resolveToken(endpoint) 返回非空 token。默认只返回 available===true 的 provider；
 * includeUnavailable:true 为调试开关返回全部。
 * - 生效口径：候选计算 = 任务类型池（有序）∩ 会话池 ∩ apiSwitches(enabled && 时段内)，按任务池顺序出队；
 * 手选（leader-slot / request-payload 来源）跳过 apiSwitches 与池过滤；主对话手选优先、失败后池兜底。
 * 钩子（lib/adapter/hook-core.mjs）在 apply 内挂 llm/stream 与 session/event，dispose 即卸载。
 *
 * inject 口径：
 * 顶层 inject=[]（空数组）——激活不前置等待任何宿主服务，不会因宿主启动序阻塞成插件激活失败。
 * connection 走 apply 内延迟注入（ctx.inject(['connection'], …)）；
 * llm 服务同理不前置声明——providers.list 与钩子改路由发送均以 ctx.get('llm') 实时解析（cordis get 口径：
 * 未提供返回 undefined、不抛 without inject），llm 未就位时返回空清单 / 直通原生流，就位后即生效（无状态迁移）。
 *
 * 杀开关：停用的语义＝只停钩子路由干预，不停管理面（面板仍能看配置、改配置）。
 * env `API_MASTER_DISABLE` === '1'，或标志文件（默认 <DSH_HOME>/data/plugins/api-master/api-master.disabled，
 * 与状态文件同目录、随 DSH_HOME）存在 →
 * 钩子入口直通原生流零副作用（lib/adapter/hook-core.mjs 杀开关段）；HTTP 端点数据方法照常工作。
 * `killswitch.get` 读状态（disabled＝env 或标志文件任一命中，实时 stat），`killswitch.set` 写/删标志文件
 * （面板标题栏停用插件开关走这两法，切换即时生效无需重启）。
 * 旧名兼容（LLM_PRE_SEND_DISABLE / ~/.dsh_llm_pre_send_disable）只在钩子入口落地
 * （lib/adapter/hook-core.mjs 杀开关段，命中打 WARN 同样停用）；env 由部署方控制，killswitch.set
 * 无法解除 env 停用（get 如实反映）。
 */

import nodeFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createPoolStore, DEFAULT_STATE_PATH, STATE_FILE_NAME, LEGACY_STATE_FILENAME, SCHEMA_VERSION } from './pool.mjs';
import {
  createModelPoolStore,
  createPresetTaskMapStore,
  DEFAULT_MODEL_POOL_PATH,
  DEFAULT_PRESET_TASK_MAP_PATH,
  MODEL_POOL_FILE_NAME,
  LEGACY_MODEL_POOL_FILENAME,
  PRESET_TASK_MAP_FILE_NAME,
  LEGACY_PRESET_TASK_MAP_FILENAME,
  emptyModelPool,
  exportAllowedModels,
  importAllowedModels,
  readAllowedModelsFromProfileYml,
  resolveProfileYml,
  SUBAGENT_MODEL_SELECTION_NS,
  TASK_KINDS,
  defaultPresetTaskKind,
  presetDefaultsOf,
  withDefaultNormalPool,
} from './model-pool.mjs';
import { resolveStatePath, targetPath } from './state-path.mjs';
import { setDisableMarkerPath, LEDGER_FILE, setResumeGoalForInjection, getIdentityObservation, refreshIdentityObservation, seatOfIdentityKind, unobservedSeatState, apiStatusRows } from './adapter/hook-core.mjs';
import { createHookAdapter, RETRY_PURPOSE } from './adapter/plugin-shell.mjs';
import { bumpConfig, configVersionNow, configBumpedAt, configBumpSource } from './config-signal.mjs';
import { createGoalLedger, resumePendingGoals, clearSubagentOwnedGoals, isGoalChangeEvent } from './adapter/goal-ledger.mjs';
import { setActiveLedgerPath, installExitHooks, listActiveComms, listInterrupted, ACTIVE_COMMS_MAX, kickRecoveredSessions, unresolvedResiduals, RECOVER_DELAY_MS, RESOLVE_TIMEOUT_MS, installPresetFallbackOnResolveAgent } from './adapter/active-comm.mjs';
import { createKickScheduler } from './adapter/kick-schedule.mjs'; // 启动点火节拍器（短链打满后巡检接力，不再死锁）
import { readSessionHeaderWith } from './adapter/session-header.mjs'; // 恢复态会话头读取（inspectSession → observeSession → readSession 三级自适应）

/** 插件名（cordis fiber 标识）。 */
export const name = 'api-master';
/** 激活前置依赖：空数组——不阻塞宿主启动序（见文件头 inject 口径）。 */
export const inject = [];
/** HTTP 端点路径（客户端面板按此调用）。以 /api/ 开头是宿主围栏对精确 fetch 路由的硬要求
 * （宿主对精确 fetch 路由的硬要求：无 /api/ 前缀路径注册即抛 invalid exact Fetch route 被吞成 warn，全程 404）。 */
export const API_PATH = '/api/api-master/api';
/** 杀开关环境变量名（非空白即停用）。 */
export const DISABLE_ENV = 'API_MASTER_DISABLE';
/** 杀开关标志文件名（与三处状态文件同目录，见 DEFAULT_DISABLE_MARKER）。 */
export const DISABLE_MARKER_FILE_NAME = 'api-master.disabled';
/** 目标台账文件名（docs/DESIGN_1.0.20_GOAL_RESUME.md）。 */
export const GOAL_LEDGER_FILE_NAME = 'api-master-goals.jsonl';
/** 杀开关标志文件默认路径：<DSH_HOME>/data/plugins/api-master/api-master.disabled（DSH_HOME 缺省 ~/.dsh）。
 * 与状态文件同目录（targetPath），随 DSH_HOME 解析，不硬编码用户主目录，避免独立 DSH_HOME 的实例
 * 停用标志串到其他实例。瞬态开关不是数据：**不迁移**旧位置——旧位置有标志也不继承。
 * 本常量按模块加载时的 process.env 求值，仅作缺省展示；createKillswitch / normalizeConfig 的缺省
 * 按各自注入的 env 现算（测试可注入临时 DSH_HOME）。 */
export const DEFAULT_DISABLE_MARKER = targetPath(DISABLE_MARKER_FILE_NAME);

/**
  * 内置 provider→凭据映射表（判据来源：dsh-llm 适配器契约）：
 * dsh-llm 不暴露 adapter 的 provider→ref 私有知识（其方法面只有
 * registerAdapter/listProviders/listConfigurableProviders/discoverModels），故 api-master 本地维护：
 * - deepseek-official：API key 型，ref 默认 DEEPSEEK_API_KEY（占位示例值，
 * 与上游适配器的 apiKeyEnv 默认值同名，实际取值由部署环境决定）；
 * - deepseek-account：account 型，探测端点＝Messages baseURL，默认
 * https://api.deepseek.com/anthropic，可被环境变量 DEEPSEEK_BASE_URL 覆盖
 * （resolveToken 按 origin 精确匹配，端点错即按不可用处理）。
 */
const DEEPSEEK_KEY_REF = 'DEEPSEEK_API_KEY'; // 占位示例：与上游适配器 apiKeyEnv 默认值同名，改值即改变凭据查找键
export const PROVIDER_CREDENTIAL_MAP = Object.freeze({
  'deepseek-official': Object.freeze({ kind: 'api-key', ref: DEEPSEEK_KEY_REF }),
  'deepseek-account': Object.freeze({ kind: 'account', endpoint: 'https://api.deepseek.com/anthropic' }),
});
/** account 探测端点的环境变量名（与 dsh-llm-deepseek BASE_URL_ENV 同名同语义）。 */
export const DEEPSEEK_BASE_URL_ENV = 'DEEPSEEK_BASE_URL';

/**
 * 解析一个 provider 的凭据映射（导出供测试）：config 显式映射优先（对应 adapter 的
 * apiKeyEnv 私有配置，llm 服务不暴露、由部署方经 config 下发），否则查内置表，
 * 都查不到返回 undefined（「未知」）。
 * @param {string} providerId llm provider id
 * @param {Record<string, {kind?: string, ref?: string, endpoint?: string}>} [overrides] config.credentialRefs
 */
export function resolveCredentialSpec(providerId, overrides) {
  const explicit = overrides && typeof overrides === 'object' ? overrides[providerId] : undefined;
  if (explicit && typeof explicit === 'object' && (explicit.kind === 'account' || typeof explicit.ref === 'string' && explicit.ref !== '')) {
    return explicit.kind === 'account'
      ? { kind: 'account', endpoint: typeof explicit.endpoint === 'string' && explicit.endpoint !== '' ? explicit.endpoint : PROVIDER_CREDENTIAL_MAP['deepseek-account'].endpoint }
      : { kind: 'api-key', ref: explicit.ref };
  }
  return PROVIDER_CREDENTIAL_MAP[providerId] ?? undefined;
}

/**
  * API key 型凭据探测（与宿主 deepseek 适配器同口径）：装凭据服务则
 * credentials.describe(ref).configured，否则回退查环境变量非空。任何异常上抛（调用方
 * 统一 fail-closed）。
 */
async function probeApiKeyConfigured(credentials, ref, env) {
  if (credentials && typeof credentials.describe === 'function') {
    const info = await credentials.describe(ref);
    return info?.configured === true;
  }
  const value = env?.[ref];
  return typeof value === 'string' && value.length > 0;
}

/**
  * account 型凭据探测（与宿主 deepseek 适配器同口径）：
 * deepseekAccount.resolveToken(endpoint) 返回非空 token 才算可用。
 * 服务缺席＝未登录＝不可用。任何异常上抛（调用方统一 fail-closed）。
 */
async function probeAccountToken(deepseekAccount, endpoint) {
  if (!deepseekAccount || typeof deepseekAccount.resolveToken !== 'function') return false;
  const token = await deepseekAccount.resolveToken(endpoint);
  return typeof token === 'string' && token.length > 0;
}

/**
 * 单 provider 凭据存在性判定（fail-closed）：映射未知、探测抛错一律判不可用。
 * @returns {Promise<boolean>}
 */
async function probeProviderAvailable(providerId, { credentials, deepseekAccount, env, credentialRefs }) {
  const spec = resolveCredentialSpec(providerId, credentialRefs);
  if (!spec) return false; // 未知映射：默认隐藏（fail-closed）
  try {
    if (spec.kind === 'account') {
      return await probeAccountToken(deepseekAccount, spec.endpoint);
    }
    const ref = typeof spec.ref === 'string' && spec.ref !== '' ? spec.ref : '';
    if (ref === '') return false;
    return await probeApiKeyConfigured(credentials, ref, env);
  } catch {
    return false; // 探测异常：fail-closed 隐藏，不崩
  }
}

/**
  * 杀开关判定（导出供测试直调）：env `API_MASTER_DISABLE` === '1' 或标志文件存在即停用。
 * 每次实时 stat（本端点调用量低，无需 TTL 缓存）。
 * stat 异常按不存在处理。
 * markerPath 未指定（undefined／空白）时，缺省按**注入的 env** 现算：<DSH_HOME>/data/plugins/api-master/
 * api-master.disabled（与状态文件同目录，不迁移旧位置）。
 * 显式传入的路径原样使用（normalizeConfig 已做 trim＋resolve）。
 */
export function createKillswitch({ env = process.env, markerPath, fs = nodeFs } = {}) {
  const resolvedMarkerPath = typeof markerPath === 'string' && markerPath.trim() !== ''
    ? markerPath
    : targetPath(DISABLE_MARKER_FILE_NAME, env);
  return {
    isDisabled() {
      if (env?.[DISABLE_ENV] === '1') return true;
      try {
        fs.statSync(resolvedMarkerPath);
        return true;
      } catch {
        return false;
      }
    },
    markerPath: resolvedMarkerPath,
  };
}

/**
 * 归一 config。
  * - statePath：存储文件路径（默认经 resolveStatePath 落 $DSH_HOME/data/plugins/api-master/api-master-pools.json）；
 * - modelPoolStatePath：模型池（全局，apiSwitches＋三任务池）存储文件路径
 * （lib/model-pool.mjs 的 resolveStatePath 缺省，$DSH_HOME/data/plugins/api-master/ 下）；
 * - profileYmlPath：活动 profile 的 cordis.patch.yml（allowedModels 播报与双向同步的
 * settings 缺席兜底 ＋ 钩子侧 getAllowedApis；默认经 DSH_HOME/DSH_PROFILE env 解析）；
 * - home / env / fs：存储的参数注入（env 注入 DSH_HOME 等供状态文件与杀开关缺省解析，
 * 测试用临时目录）；
 * - disableMarkerPath：杀开关标志文件路径（默认 <DSH_HOME>/data/plugins/api-master/api-master.disabled，
 * 与状态文件同目录、随 DSH_HOME；瞬态开关不迁移旧位置）；
 * - includeConfigurable：调试开关（默认 false）——为 true 时 providers.list 才把
 * listConfigurableProviders 的已声明但未注册凭据目录并入（默认只展示已注册 API）；
 * - credentialRefs：provider→凭据映射的显式覆盖（可选；对应 adapter 私有的 apiKeyEnv
 * 等配置——llm 服务不暴露该知识，部署方经 config 下发，键＝provider id）；
 * - includeUnavailable：调试开关（默认 false）——为 true 时 providers.list 返回全部
 * provider（附 available 字段供甄别），false 只返回凭据探测可用的；
 * - showUnknown：未知映射 provider 的可见性（默认 false）——false 时查不到凭据映射的
 * provider 按不可用隐藏，true 时视为可用展示（调试用）；
 * - activeLedgerPath：活跃 LLM 通信台账根目录（目录形态；默认 <statePath 同目录>/<statePath 文件名去扩展名>-active-llm，
 * 即 ~/.dsh/data/plugins/api-master/api-master-pools-active-llm/——随 statePath 缺省落 DSH_HOME；见 lib/adapter/active-comm.mjs 头注）。
 */
export function normalizeConfig(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const home = typeof r.home === 'string' && r.home.trim() !== '' ? r.home.trim() : os.homedir();
  const env = r.env && typeof r.env === 'object' ? r.env : process.env;
  // 三处状态文件缺省统一经 resolveStatePath：目标 $DSH_HOME/data/plugins/api-master/<新名>（DSH_HOME 缺省 ~/.dsh），
  // 旧版 ~/<旧名> 存在且目标不存在时自动复制迁移（不删旧）。显式配置优先。
  const statePath = typeof r.statePath === 'string' && r.statePath.trim() !== ''
    ? path.resolve(r.statePath.trim())
    : resolveStatePath(STATE_FILE_NAME, { env, legacyFileName: LEGACY_STATE_FILENAME });
  return {
    home,
    env,
    fs: r.fs && typeof r.fs.writeFileSync === 'function' && typeof r.fs.statSync === 'function' ? r.fs : nodeFs,
    statePath,
    modelPoolStatePath: typeof r.modelPoolStatePath === 'string' && r.modelPoolStatePath.trim() !== ''
      ? path.resolve(r.modelPoolStatePath.trim())
      : resolveStatePath(MODEL_POOL_FILE_NAME, { env, legacyFileName: LEGACY_MODEL_POOL_FILENAME }),
    presetTaskMapStatePath: typeof r.presetTaskMapStatePath === 'string' && r.presetTaskMapStatePath.trim() !== ''
      ? path.resolve(r.presetTaskMapStatePath.trim())
      : resolveStatePath(PRESET_TASK_MAP_FILE_NAME, { env, legacyFileName: LEGACY_PRESET_TASK_MAP_FILENAME }),
    profileYmlPath: typeof r.profileYmlPath === 'string' && r.profileYmlPath.trim() !== ''
      ? path.resolve(r.profileYmlPath.trim())
      : resolveProfileYml(env),
    // 杀开关标志缺省与状态文件同目录（targetPath：$DSH_HOME/data/plugins/api-master/，随 DSH_HOME）。
    // 走 targetPath 而非 resolveStatePath：标志是瞬态开关不是数据，**不迁移**旧位置（旧位置有也不继承）。
    disableMarkerPath: typeof r.disableMarkerPath === 'string' && r.disableMarkerPath.trim() !== ''
      ? path.resolve(r.disableMarkerPath.trim())
      : targetPath(DISABLE_MARKER_FILE_NAME, env),
    includeConfigurable: r.includeConfigurable === true,
    credentialRefs: r.credentialRefs && typeof r.credentialRefs === 'object' && !Array.isArray(r.credentialRefs) ? r.credentialRefs : {},
    includeUnavailable: r.includeUnavailable === true,
    showUnknown: r.showUnknown === true,
    // 活跃通信台账根目录：默认与 statePath 同目录（文件名去扩展名＋ -active-llm），显式配置优先
    activeLedgerPath: typeof r.activeLedgerPath === 'string' && r.activeLedgerPath.trim() !== ''
      ? path.resolve(r.activeLedgerPath.trim())
      : path.join(path.dirname(statePath), `${path.basename(statePath, path.extname(statePath))}-active-llm`),
    // 目标台账（docs/DESIGN_1.0.20_GOAL_RESUME.md）：显式配置优先；缺省经 resolveStatePath 落 $DSH_HOME/data/plugins/api-master/api-master-goals.jsonl
    goalLedgerPath: typeof r.goalLedgerPath === 'string' && r.goalLedgerPath.trim() !== ''
      ? path.resolve(r.goalLedgerPath.trim())
      : resolveStatePath(GOAL_LEDGER_FILE_NAME, { env }),
    // 启动恢复延迟（测试用：缩短等 sessionController 的 5s；生产不配＝RECOVER_DELAY_MS）
    commRecoverDelayMs: Number.isFinite(r.commRecoverDelayMs) && r.commRecoverDelayMs >= 0 ? Math.floor(r.commRecoverDelayMs) : null,
  };
}

/**
  * providers.list 数据装配：
 * - 路由层：listProviders() 命中＝adapter 已注册（deepseek adapter 在 apply 期无条件注册，
 * 与凭据无关）。listConfigurableProviders 的目录只声明可配置，默认不并入；
 * - 凭据层：每条 provider 再按映射探凭据——API key 型 credentials.describe(ref).configured、
 * account 型 deepseekAccount.resolveToken(endpoint)。available＝凭据存在；映射未知或探测
 * 异常按不可用（fail-closed 隐藏），showUnknown:true 时未知映射放行（调试）；
 * - 过滤：已映射 provider 只返回凭据探测 available===true 的（includeUnavailable:true
 * 返回全部附 available 供甄别）；未映射 provider 按合并目录收录——目录（yml 优先、回落宿主）非空即
 * 收录（credentialRefs 是部署期静态清单，不包含用户新增的 provider；pi-ai 的 listModels
 * 自带凭据校验，目录非空即宿主给出的可用证明），目录空仍不收录；showUnknown:true 时未知映射
 * 无条件放行（调试）；
 * - `active` 字段向后兼容＝available（字段语义为凭据可用）；
 * - llm 服务缺席/任一方法异常 → 对应侧按空清单处理（面板显示空态），不抛错；
 * - 模型目录：每条附 `models: [{id, name?}]`（llm.listModels(provider.id)；
 * 不可用/抛错/非数组 → []，不阻塞其他 provider）——面板三池页据此完整列出 provider × model。
 * 返回 [{ id, name, active, available, configurable, models }]，以 provider id 为键去重。
 *
 * @param {object|undefined} llm 宿主 llm 服务（ctx.get('llm')）
 * @param {{includeConfigurable?: boolean, includeUnavailable?: boolean, showUnknown?: boolean,
 * credentialRefs?: object, credentials?: object, deepseekAccount?: object, env?: object,
 * getService?: (name: string) => object|undefined}} [options]
 * getService 为 cordis get 解析（生产=ctx.get，测试=mock）；源 B 读取按「service current() →
 * settings.describe」顺序取第一个成功，都不可达则源 B 贡献为空（不抛）。
 */
export async function collectProviders(llm, options = {}) {
  const includeConfigurable = options?.includeConfigurable === true;
  const includeUnavailable = options?.includeUnavailable === true;
  const showUnknown = options?.showUnknown === true;
  const credentialRefs = options?.credentialRefs && typeof options.credentialRefs === 'object' ? options.credentialRefs : {};
  const credentials = options?.credentials;
  const deepseekAccount = options?.deepseekAccount;
  const env = options?.env && typeof options.env === 'object' ? options.env : undefined;
  const getService = typeof options?.getService === 'function' ? options.getService : undefined;
  const rows = new Map();
  const put = (row) => {
    const existing = rows.get(row.id);
    if (existing) {
      if (row.registered === true) existing.registered = true;
      if (row.configurable === true) existing.configurable = true;
    } else {
      rows.set(row.id, row);
    }
  };
  if (llm && typeof llm.listProviders === 'function') {
    try {
      const registered = llm.listProviders();
      for (const provider of Array.isArray(registered) ? registered : []) {
        if (!provider || typeof provider.id !== 'string' || provider.id === '') continue;
        put({ id: provider.id, name: typeof provider.name === 'string' && provider.name !== '' ? provider.name : provider.id, registered: true, configurable: false });
      }
    } catch { /* 单侧失败不挡另一侧 */ }
  }
  if (includeConfigurable === true && llm && typeof llm.listConfigurableProviders === 'function') {
    try {
      const configurable = llm.listConfigurableProviders();
      for (const entry of Array.isArray(configurable) ? configurable : []) {
        if (!entry || typeof entry.provider !== 'string' || entry.provider === '') continue;
        put({
          id: entry.provider,
          name: typeof entry.displayName === 'string' && entry.displayName !== '' ? entry.displayName : entry.provider,
          registered: false,
          configurable: true,
        });
      }
    } catch { /* 单侧失败不挡另一侧 */ }
  }
  // 收录口径（见下方收录闸注释）：
  // 不按凭据映射未知在源头丢弃 provider。凭据探测只决定 available 标记（映射未知＝未探测，标
  // available=true 不误报「不可用」）；显式映射且探测失败仍标 false 并在 includeUnavailable 时可见。
  // 未映射 provider 的收录与否下移到收录闸：目录（yml 优先、回落宿主）非空即收录。
  const candidates = [];
  for (const row of rows.values()) {
    const spec = resolveCredentialSpec(row.id, credentialRefs);
    let available;
    let probed = true;
    if (spec === undefined) {
      probed = false; // 未映射：不探测（credentialRefs 是部署期静态清单，不含用户新增的 provider）。收录与否由下方收录闸按目录非空判定
      available = true;
    } else {
      available = await probeProviderAvailable(row.id, { credentials, deepseekAccount, env, credentialRefs });
    }
    candidates.push({ id: row.id, name: row.name, active: available, available, configurable: row.configurable, probed });
  }
  // 模型目录（读 yml）：真相源＝活动 profile 的 cordis.patch.yml 里
  // llm-pi-ai.config.providers.<id>.models——用户在设置里的模型清单增删改的就是这里，池与它完全一致。
  // 不以宿主 llm.listModels（pi-ai 适配器）为唯一目录源：pi-ai 在 yml 已删模型时仍可能返回它，
  // 会与配置不一致。
  // yml 不可读/未配置 profileYmlPath/无该 provider 段 → 回落 llm.listModels（宿主目录）；两者都无 → models: []。
  // profileYmlPath 未显式配置时不猜路径（不读 ~/.dsh 下的生产 yml——测试与 headless 场景必须与生产隔离）。
  const ymlModels = options?.profileYmlPath ? readProviderModelsFromYml(options.profileYmlPath) : new Map();
  // yml 里该 provider 有非空 models → 以 yml 为准；yml 无该 provider 或 models 为空（用户未限制）→ 回落宿主目录。
  const ymlSourceOf = (id) => { const m = ymlModels.get(id); return m && m.length > 0 ? m : undefined; };
  if (llm && typeof llm.listModels === 'function') {
    await Promise.all(candidates.map(async (row) => {
      const fromYml = ymlSourceOf(row.id);
      row.models = fromYml !== undefined ? fromYml : await listModelsSafely(llm, row.id);
      row.modelsSource = fromYml !== undefined ? 'yml' : 'host';
    }));
  } else {
    for (const row of candidates) { const fromYml = ymlSourceOf(row.id); row.models = fromYml !== undefined ? fromYml : []; row.modelsSource = fromYml !== undefined ? 'yml' : 'none'; }
  }
  for (const row of candidates) if (!Array.isArray(row.models)) row.models = [];
  const result = [];
  for (const row of candidates) {
    // 收录闸：
    // ① 已映射 provider：凭据探测结果说了算——未配置凭据（未登录/无 key）→ 不收录。
    // ② 未映射 provider（映射表里没有该 id）：credentialRefs 是
    // 部署期静态清单，用户经宿主设置页新增的 provider 不在里面。pi-ai 类适配器的 listModels
    // 自带凭据校验（MISSING_CREDENTIAL → 空目录），合并目录非空即宿主给出的可用证明——
    // 目录（yml 优先、回落宿主）非空 → 收录（available=true 不误报不可用）；
    // 目录仍空 → 不收录（未登录的空壳不进池）。
    // ③ includeUnavailable / showUnknown 显式要求时仍放行（诊断用；面板默认不开这两个开关）。
    const catalogNonEmpty = Array.isArray(row.models) && row.models.length > 0;
    const keep = row.probed ? (includeUnavailable || row.available) : (includeUnavailable || showUnknown || catalogNonEmpty);
    if (keep) result.push({ id: row.id, name: row.name, active: row.available, available: row.available, configurable: row.configurable, models: row.models });
  }
  // 宿主策略合并（模型源读全，宿主 UI 加的模型进池）：把 subagent-model-selection-settings 策略
  // allowedModels 里该 provider 的 model 并入 models（按 model id 去重，已有条目跳过）。
  // 边界（读 yml 优先）：该 provider 的目录来自 yml 时，yml 是真相——yml 删了的模型
  // 不因宿主策略仍列它而复活。
  // 只对目录来自宿主（row.modelsSource==='host'）的 provider 并入宿主策略。
  // 不做 enabled/available 过滤——B 是系统里注册过的模型全集，池自动跟随会把它们加进池（enabled:true，
  // 定为自动加入并默认启用）；仅 B 里出现的 provider 不在本返回集（不可用/未注册）时无行可并。
  const selection = readSubagentModelSelection(getService);
  if (selection && Array.isArray(selection.allowedModels) && selection.allowedModels.length > 0) {
    const byId = new Map(result.map((r) => [r.id, r]));
    const sourceOf = new Map(candidates.map((c) => [c.id, c.modelsSource]));
    for (const route of selection.allowedModels) {
      if (!route || typeof route.provider !== 'string' || typeof route.model !== 'string' || route.model === '') continue;
      const row = byId.get(route.provider);
      if (!row) continue;
      if (sourceOf.get(route.provider) === 'yml') continue; // yml 是真相：不让宿主策略复活 yml 已删的模型
      if (row.models.some((m) => m.id === route.model)) continue; // 已有 → 跳过（重复只留一条）
      row.models.push({ id: route.model, name: route.model });
    }
  }
  return result;
}

/** 单 provider 的模型目录（容错）：返回 [{id, name}]；任何异常或形态不符 → []。 */
async function listModelsSafely(llm, providerId) {
  try {
    const listed = await llm.listModels(providerId);
    if (!Array.isArray(listed)) return [];
    const out = [];
    const seen = new Set();
    for (const m of listed) {
      if (!m || typeof m !== 'object' || typeof m.id !== 'string' || m.id === '' || seen.has(m.id)) continue;
      seen.add(m.id);
      out.push({ id: m.id, name: typeof m.name === 'string' && m.name !== '' ? m.name : m.id });
    }
    return out;
  } catch {
    return [];
  }
}

/** 读活动 profile 的 cordis.patch.yml 里 llm-pi-ai.config.providers.<id>.models。
 * 逐行状态机（零依赖，与 readAllowedModelsFromProfileYml 同风格）：顶层 `- id:`/`- insert:` 切换条目；
 * 条目为 llm-pi-ai 时，`providers:` 下每个 `<name>:` 开一个 provider；其 `models:` 下每个 `- id: X` 记一条，
 * 后续更缩进的 `name: Y` 归属当前条。返回 Map<providerId, [{id, name}]>；文件不可读 → 空 Map（调用方回落宿主目录）。 */
export function readProviderModelsFromYml(profileYmlPath, fs = nodeFs) {
  const out = new Map();
  let lines;
  try {
    lines = fs.readFileSync(profileYmlPath, 'utf8').split(/\r?\n/);
  } catch {
    return out;
  }
  const indentOf = (s) => s.length - s.trimStart().length;
  let entry = null;        // 当前顶层条目 id（'- id:' 行）；'- insert:' 形态记 '__insert__'
  let providersIndent = -1; // providers: 行缩进；-1＝不在 providers 块
  let providerId = null;    // 当前 provider 名
  let providerIndent = -1;
  let modelsIndent = -1;    // models: 行缩进；-1＝不在 models 块
  let modelIndent = -1;     // 当前 model 条目 `- id:` 缩进
  let current = null;
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    if (line === '' || line.trimStart().startsWith('#')) continue;
    const ind = indentOf(line);
    const t = line.trim();
    // 顶层条目切换
    if (ind === 0 && /^-\s*(id|insert):/.test(t)) {
      entry = t.startsWith('- id:') ? t.slice(5).trim() : '__insert__';
      providersIndent = -1; providerId = null; modelsIndent = -1; current = null;
      continue;
    }
    if (entry !== 'llm-pi-ai') continue;
    // providers: 开块
    if (providersIndent === -1) {
      if (t === 'providers:' && ind === 4) providersIndent = ind;
      continue;
    }
    if (ind <= providersIndent) { // 退出 providers 块
      if (!(ind === providersIndent && t === 'providers:')) { providersIndent = -1; providerId = null; modelsIndent = -1; current = null; }
      continue;
    }
    // provider 名：<name>: 且缩进 = providersIndent + 2
    if (ind === providersIndent + 2 && /^[^\s#][^:]*:$/.test(t) && t !== 'models:') {
      providerId = t.slice(0, -1).trim();
      providerIndent = ind;
      modelsIndent = -1; current = null;
      if (!out.has(providerId)) out.set(providerId, []);
      continue;
    }
    if (providerId === null) continue;
    if (ind <= providerIndent) { // 退出该 provider
      providerId = null; modelsIndent = -1; current = null;
      continue;
    }
    // models: 开块
    if (modelsIndent === -1) {
      if (t === 'models:' && ind === providerIndent + 2) modelsIndent = ind;
      continue;
    }
    if (ind <= modelsIndent && t !== 'models:') { // 退出 models 块（如 apiKeyEnv: 回到 provider 级）
      modelsIndent = -1; current = null;
      continue;
    }
    // model 条目
    if (t.startsWith('- id:') && ind === modelsIndent + 2) {
      const id = t.slice(5).trim();
      if (id !== '') { current = { id, name: id }; out.get(providerId)?.push(current); }
      modelIndent = ind;
      continue;
    }
    if (current && t.startsWith('name:') && ind > modelIndent) {
      const n = t.slice(5).trim();
      if (n !== '') current.name = n;
    }
  }
  return out;
}

/**
   * 读宿主子代理模型选择策略当前值：
 * a) 优先 ctx.get('subagentModelSelection')（Service 名；Config.enabled/allowedModels 均 volatile）→
 * 实例.current() 返回 { enabled, allowedModels: [{provider, model}] }；
 * a2) 0.3.0 起 current() 更名 allowedRoutes()：关闭返回 undefined、开启返回已校验的 [{provider, model}]；
 * 探测在，返回数组即采用，undefined 落 b) 同源读；
 * b) 回落宿主 settings 服务 describe 找 SUBAGENT_MODEL_SELECTION_NS 的 ns 值（与 allowedModels.get 同款映射）。
 * 返回 { enabled, allowedModels }（allowedModels 经 importAllowedModels 归一）或 null（宿主策略不可读）。
 * 任一路径抛错按不可达处理——current() 在 enabled&&全空列表时会抛，属配置非法而非读取失败，
 * 按宿主策略贡献为空处理，不阻断 providers.list。
 * @param {(name: string) => object|undefined} getService cordis get 解析
 */
function readSubagentModelSelection(getService) {
  if (typeof getService !== 'function') return null;
  let svc;
  try { svc = getService('subagentModelSelection'); } catch { svc = undefined; }
  if (svc && typeof svc.current === 'function') {
    try {
      const cur = svc.current();
      if (cur && typeof cur === 'object' && !Array.isArray(cur)) {
        return { enabled: cur.enabled === true, allowedModels: importAllowedModels(cur.allowedModels) };
      }
    } catch { /* current() 抛错（含 enabled+空列表）→ 落 settings 兜底再试 */ }
  }
  if (svc && typeof svc.allowedRoutes === 'function') {
    try {
      const routes = svc.allowedRoutes(); // allowedRoutes：关闭→undefined（不采用，落 b 同源读）；开启→路由数组
      if (Array.isArray(routes)) return { enabled: true, allowedModels: importAllowedModels(routes) };
    } catch { /* enabled+空列表/非法路由（SubagentError）→ 落 settings 兜底再试 */ }
  }
  try {
    const settings = getService('settings');
    if (settings && typeof settings.describe === 'function') {
      const descriptors = settings.describe({ redactSecrets: true });
      const found = Array.isArray(descriptors) ? descriptors.find((d) => d && d.ns === SUBAGENT_MODEL_SELECTION_NS) : undefined;
      if (found) {
        const value = found.value && typeof found.value === 'object' && !Array.isArray(found.value) ? found.value : {};
        return { enabled: value.enabled === true, allowedModels: importAllowedModels(value.allowedModels) };
      }
    }
  } catch { /* settings 读失败 → 宿主策略不可达 */ }
  return null;
}

/**
 * 创建 HTTP handler（导出供测试直接调用，不启宿主）。
 *
 * @param {object} deps
  * @param {object} deps.store createPoolStore 产物（get/set/clear）——per-session 池。
 * @param {object} [deps.modelPoolStore] createModelPoolStore 产物（get/set）——模型池（apiSwitches＋三任务池）。
 * @param {object} [deps.presetTaskMapStore] createPresetTaskMapStore 产物（get/set）——preset→任务类型映射。
 * @param {object} deps.gate createKillswitch 产物（isDisabled ＋ markerPath；killswitch.get/set 用）
 * @param {(name: string) => object|undefined} [deps.getService] 服务解析（生产=ctx.get，测试=mock；
 * providers.list 用它取 llm / credentials / deepseekAccount ；allowedModels 用它取 settings——
 * 均 cordis 口径：未声明 inject、调用时动态 get 并容错，缺席按 undefined 处理）
 * @param {string} [deps.profileYmlPath] 活动 profile 的 cordis.patch.yml（allowedModels 的 settings
 * 缺席兜底与钩子允许清单用；默认 normalizeConfig 已解析）。
 * @param {object} [deps.fs] 文件系统实现（profile yml 读取用；默认 node:fs）。
 * @param {boolean} [deps.includeConfigurable=false] 调试开关：是否并入可配置目录（默认否）
 * @param {boolean} [deps.includeUnavailable=false] 调试开关：是否返回凭据不可用的 provider（默认否）
 * @param {boolean} [deps.showUnknown=false] 未知凭据映射 provider 是否放行（默认否）
 * @param {object} [deps.credentialRefs] provider→凭据映射显式覆盖（键＝provider id）
 * @param {object} [deps.env] 环境变量（API key 探测的无凭据服务回退层；默认 process.env）
 * @returns {(request: Request) => Promise<Response>}
 */
export function createApiHandler({ store, modelPoolStore, presetTaskMapStore = null, gate, getService, profileYmlPath = null, fs = nodeFs, includeConfigurable = false, includeUnavailable = false, showUnknown = false, credentialRefs = {}, env = process.env, presetsSource = null, ctx = null, goalLedgerRef = null } = {}) {
  const reply = (body, status) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
  /** 活跃通信台账最近一次启动扫描时刻（activeComms.interrupted 端点透出；apply 的 scheduleRecovery onDone 回调写入）。 */
  let interruptedScannedAt = null;
  const noteInterruptedScanned = () => { interruptedScannedAt = new Date().toISOString(); };

  const invalid = (message) => {
    const error = new Error(message);
    error.httpStatus = 400;
    return error;
  };

  /* ---------- 预设登记表与映射的两个共用读法（presetTaskMap.get/set、presets.list、identity.current、seatRole.set） ----------
   * 默认类型按特征词现算（model-pool.mjs defaultPresetTaskKind）：路由判定与映射页面板同一来源，默认不落盘。 */
  /** 用户改过的映射（内存缓存拷贝）；store 缺席 → {}。 */
  const presetMapNow = () => { const m = presetTaskMapStore && typeof presetTaskMapStore.get === 'function' ? presetTaskMapStore.get() : {}; return m && typeof m === 'object' ? m : {}; };
  /** 宿主预设登记表（presetsSource 现读，每次不缓存）→ 归一后的行 [{ id, name?, description?, broken? }]：
   * 按 id 去空、去重，保持注册表顺序。取不到（服务缺席/抛错/非数组）→ null。 */
  const readPresetRows = async () => {
    let presets;
    try { presets = typeof presetsSource === 'function' ? await presetsSource() : undefined; } catch { presets = undefined; }
    if (!Array.isArray(presets)) return null;
    const seen = new Set();
    const rows = [];
    for (const p of presets) {
      const id = typeof p === 'string' ? p.trim() : (p && typeof p === 'object' && (typeof p.id === 'string' || typeof p.name === 'string') ? String(p.id ?? p.name).trim() : '');
      if (id === '' || seen.has(id)) continue;
      seen.add(id);
      if (typeof p === 'string') { rows.push({ id }); continue; }
      // 系统显示名：只在它不是 id 的来源、且与 id 不同时带出（id 由 name 回落时不再重复）
      const shownName = typeof p.name === 'string' ? p.name.trim() : '';
      const row = { id };
      if (shownName !== '' && shownName !== id) row.name = shownName;
      if (typeof p.description === 'string') row.description = p.description;
      if (typeof p.broken === 'string') row.broken = p.broken;
      rows.push(row);
    }
    return rows;
  };
  /** 登记表行 → 在册预设的现算默认表（与路由 reqCtx.presetDefaults 同一纯函数 presetDefaultsOf）；登记表读不到 → null＝不算默认。 */
  const presetDefaultsNow = async () => { const rows = await readPresetRows(); return rows === null ? null : presetDefaultsOf(rows); };

  /* ---------- 模型库变更兜底信号（见 index.js 文件头模型库跟随段） ----------
 * providers.list 每次现算清单；与上次返回集的短哈希不同即 bumpConfig('providers-changed')。这样任何调用方
 * （面板打开拉取、3s 版本轮询后的重拉、钩子侧）拉到不同清单时，config.version 都会前进，面板据此跟随。
 * 哈希只比较「返回集内容」（JSON 序列化后 FNV-1a 32 位），不比较调用次数——同集不 bump，无噪声。 */
  let lastProvidersHash = null;
  /** 字符串 → FNV-1a 32 位短哈希（8 位十六进制）。providers 返回集与模型目录指纹共用同一口径。 */
  const hashText = (text) => {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
  };
  const providersHashOf = (list) => hashText(JSON.stringify(Array.isArray(list) ? list : null) ?? 'null');
  const noteProvidersResult = (list) => {
    const next = providersHashOf(list);
    const changed = lastProvidersHash !== null && lastProvidersHash !== next;
    lastProvidersHash = next;
    // 每次都对账：清洗不依赖变化事件——宿主重启后系统库已是删过的
    // 状态时哈希不变，但磁盘池里的死条目照样要清。prunePoolAgainstCatalog 内部无死条目即不回写，幂等。
    prunePoolAgainstCatalog(list);
    pruneSessionPoolsAgainstCatalog(list);
    if (changed) bumpConfig('providers-changed');
    return changed;
  };

  /* ---------- 模型目录指纹 ----------
 * 机制：用户改 profile yml 的 models 时，`config.version` 原有的三种前进来源（写动作、
 * 宿主 llm/adapters-updated、providers.list 返回集哈希）都不会触发，面板只读版本号会一直读到同一个值。
 * 因此把目录源本身纳入版本信号——`config.version` 每次现算目录指纹（yml 解析出的 provider→models 全表
 * ＋宿主 provider id 集），与上次不同即 bumpConfig('catalog-changed')。面板不依赖写动作或宿主事件，
 * 仅凭自己的 3s 轮询就能发现清单源变化，随后重拉 providers.list。
 * 成本：一次 yml 解析（profileYmlPath 已在 config 里）＋一次 llm.listProviders（内存数组），
 * 只在有人调 config.version 时发生（面板关闭即无调用）。
 * 边界：指纹覆盖 yml 的模型增删改与 adapter 注册集；凭据可用性变化、宿主私有 listModels 目录
 * 变化不在指纹内——那两类仍由既有信号承担（池写 bump / adapters-updated / providers.list 返回集哈希）。 */
  let lastCatalogFingerprint = null;
  const catalogFingerprintNow = () => {
    let ymlCatalog = [];
    if (profileYmlPath) {
      const map = readProviderModelsFromYml(profileYmlPath);
      ymlCatalog = [...map.entries()]
        .map(([pid, models]) => [pid, (Array.isArray(models) ? models : []).map((m) => `${m?.id ?? ''}\u0000${m?.name ?? ''}`)])
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    }
    let hostIds = [];
    try {
      const llm = getService?.('llm');
      const listed = typeof llm?.listProviders === 'function' ? llm.listProviders() : [];
      hostIds = (Array.isArray(listed) ? listed : []).map((p) => (p && typeof p.id === 'string' ? p.id : '')).filter(Boolean).sort();
    } catch { hostIds = []; }
    return hashText(JSON.stringify({ ymlCatalog, hostIds }));
  };
  /** 记一次目录指纹；与上次不同即 bump（首次只记基线，不造噪声）。返回是否发生变化。 */
  const noteCatalogFingerprint = () => {
    const next = catalogFingerprintNow();
    const changed = lastCatalogFingerprint !== null && lastCatalogFingerprint !== next;
    lastCatalogFingerprint = next;
    if (changed) bumpConfig('catalog-changed');
    return changed;
  };

  /** 系统库变更后清洗磁盘池（宿主删模型则池同步移除，治本在状态源而非显示层）：
 * 三池里 provider 目录已知且不含该 model 的条目剔除；provider 缺席清单或缺 models 字段时保留（目录不可得，
 * 防误删）。有变更才回写，回写失败只记日志（不阻断 providers.list 应答）。钩子路由读的是同一份磁盘池，
 * 所以此处清掉即同时清掉路由死条目。 */
  const prunePoolAgainstCatalog = (list) => {
    try {
      if (!modelPoolStore) return;
      const catalogOf = new Map();
      for (const p of Array.isArray(list) ? list : []) {
        if (!p || typeof p.id !== 'string' || !Array.isArray(p.models)) continue;
        catalogOf.set(p.id, new Set(p.models.filter((m) => m && typeof m.id === 'string').map((m) => m.id)));
      }
      if (catalogOf.size === 0) return; // 系统库整体不可得：不动池
      const stored = modelPoolStore.get();
      if (!stored || typeof stored !== 'object' || !stored.pools) return;
      const pools = {};
      let pruned = false;
      for (const kind of ['logic', 'normal', 'multimodal']) {
        const src = Array.isArray(stored.pools?.[kind]) ? stored.pools[kind] : [];
        const kept = [];
        for (const e of src) {
          const cat = catalogOf.get(e?.provider);
          if (cat !== undefined && !cat.has(e?.model)) { pruned = true; continue; }
          kept.push(e);
        }
        pools[kind] = kept;
      }
      if (!pruned) return;
      const result = modelPoolStore.set({ apiSwitches: stored.apiSwitches, pools });
      if (result && result.ok === false) { try { console.warn(`[api-master] prune pool write rejected: ${(result.errors || []).join('; ')}`); } catch { /* 无 console */ } }
      else { try { console.info('[api-master] pool pruned against host catalog (dead entries removed)'); } catch { /* 无 console */ } }
    } catch (error) {
      try { console.warn(`[api-master] prune pool failed: ${error?.message || error}`); } catch { /* 无 console */ }
    }
  };

  /** 会话池清洗（设置里删除模型时，全局池与会话池都须跟随同步）：
  * 遍历全部已配会话槽位，三席位（main/team/task）里命中目录已知 provider 的已删 model 的 `provider::model`
  * 键清空；裸 provider 行（无 `::`）保留——provider 本身仍在目录。`useSystem=true` 的槽位 apis 不参与路由
 * 但仍清洗（防用户切回单独配置时死键复活）。有变更才 set（走 schema 校验＋原子写＋bumpConfig）。 */
  const pruneSessionPoolsAgainstCatalog = (list) => {
    try {
      if (!store || typeof store.list !== 'function') return;
      const catalogOf = new Map();
      for (const p of Array.isArray(list) ? list : []) {
        if (!p || typeof p.id !== 'string' || !Array.isArray(p.models)) continue;
        catalogOf.set(p.id, new Set(p.models.filter((m) => m && typeof m.id === 'string').map((m) => m.id)));
      }
      if (catalogOf.size === 0) return;
      const deadKey = (value) => {
        if (typeof value !== 'string') return false;
        const idx = value.indexOf('::');
        if (idx <= 0) return false; // 裸 provider 旧行：不判死
        const provider = value.slice(0, idx);
        const model = value.slice(idx + 2);
        const cat = catalogOf.get(provider);
        return cat !== undefined && !cat.has(model);
      };
      const dirty = [];
      for (const { sessionId, pool } of store.list()) {
        if (!pool || !Array.isArray(pool.apis)) continue;
        let touched = false;
        const apis = pool.apis.map((row) => {
          const next = { ...row };
          for (const seat of ['main', 'team', 'task']) {
            if (deadKey(row?.[seat])) { next[seat] = ''; touched = true; }
          }
          return next;
        });
        if (touched) dirty.push({ sessionId, pool: { ...pool, apis } });
      }
      if (dirty.length === 0) return;
      for (const { sessionId, pool } of dirty) {
        Promise.resolve(store.set(sessionId, pool)).then((r) => {
          if (r && r.ok === false) { try { console.warn(`[api-master] prune session pool write rejected (${sessionId.slice(0, 8)}): ${(r.errors || []).join('; ')}`); } catch { /* 无 console */ } }
        }).catch((error) => { try { console.warn(`[api-master] prune session pool failed (${sessionId.slice(0, 8)}): ${error?.message || error}`); } catch { /* 无 console */ } });
      }
      try { console.info(`[api-master] session pools pruned against host catalog (${dirty.length} slot(s))`); } catch { /* 无 console */ }
    } catch (error) {
      try { console.warn(`[api-master] prune session pools failed: ${error?.message || error}`); } catch { /* 无 console */ }
    }
  };

  /**
  * 读宿主允许清单（subagent-model-selection-settings）的三级来源，`allowedModels.get` 与 `modelPool.get`
 * 的普通池缺省补齐共用同一份实现（两处口径必须同源）。
 * ① settings 服务 describe 命中该 ns（source='settings'）；② 活动 profile 的 cordis.patch.yml 该段
 * （source='profile'）；③ 都不可 → { source:'none', allowedModels:[] }。不抛错。
  * `profileFallback=false` 时不做按进程环境自推 profile 那一步：只认显式配置的 profileYmlPath。
  * 为什么要这个开关（测试隔离）：未装箱 profileYmlPath 且进程 DSH_HOME 未设时，
 * resolveProfileYml 会落到**真实用户主目录**的 profiles/web——modelPool.get 是高频端点，不能让它
 * 在未显式装配的环境里读真实主目录（测试隔离约束；也避免 headless 行为随机器而变）。
 */
  const allowedViewNow = ({ profileFallback = true } = {}) => {
    let settings;
    try { settings = getService?.('settings'); } catch { settings = undefined; }
    if (settings && typeof settings.describe === 'function') {
      try {
        const descriptors = settings.describe({ redactSecrets: true });
        const found = Array.isArray(descriptors) ? descriptors.find((d) => d && d.ns === SUBAGENT_MODEL_SELECTION_NS) : undefined;
        if (found) {
          const value = found.value && typeof found.value === 'object' && !Array.isArray(found.value) ? found.value : {};
          return {
            source: 'settings',
            enabled: value.enabled === true,
            allowedModels: importAllowedModels(value.allowedModels),
            revision: Number.isFinite(found.revision) ? found.revision : undefined,
            writable: settings.writable === true,
          };
        }
      } catch { /* settings 读失败：落 profile 兜底，不抛 */ }
    }
    const ymlPath = profileYmlPath || (profileFallback ? resolveProfileYml(env) : null);
    const fromYml = ymlPath ? readAllowedModelsFromProfileYml(ymlPath, fs) : [];
    if (fromYml.length > 0) {
      return { source: 'profile', enabled: true, allowedModels: fromYml, revision: undefined, writable: false };
    }
    return { source: 'none', enabled: false, allowedModels: [], revision: undefined, writable: false };
  };

  const methods = Object.freeze({
    /** 面板打开时拉取；未配置返回 null，前端走默认值。 */
    async 'pool.get'(params) {
      if (typeof params.sessionId !== 'string' || params.sessionId.trim() === '') {
        throw invalid('sessionId must be a non-empty string');
      }
      return store.get(params.sessionId);
    },
    /** 整槽覆盖写（幂等）；schema 校验失败 400 不落盘。 */
    async 'pool.set'(params) {
      if (typeof params.sessionId !== 'string' || params.sessionId.trim() === '') {
        throw invalid('sessionId must be a non-empty string');
      }
      const result = await store.set(params.sessionId, params.pool);
      if (!result.ok) throw invalid(`invalid pool: ${result.errors.join('; ')}`);
      return { saved: true, sessionId: params.sessionId, updatedAt: result.pool.updatedAt };
    },
    /** 可勾选 API 清单（凭据过滤修订）。默认只含凭据可用的 provider；
  * llm 未就位或凭据全缺 → 空数组（前端显示当前没有已配置凭据的 API 空态）。
 * 返回集与上次不同即 bumpConfig('providers-changed')（模型库跟随兜底，见 createApiHandler 顶部）。 */
    async 'providers.list'() {
      let llm;
      let credentials;
      let deepseekAccount;
      try { llm = getService?.('llm'); } catch { llm = undefined; }
      try { credentials = getService?.('credentials'); } catch { credentials = undefined; }
      try { deepseekAccount = getService?.('deepseekAccount'); } catch { deepseekAccount = undefined; }
      const list = await collectProviders(llm, {
        includeConfigurable,
        includeUnavailable,
        showUnknown,
        credentialRefs,
        credentials,
        deepseekAccount,
        env,
        // 宿主策略解析器（getService 透传）：collectProviders 内读宿主 subagent-model-selection-settings 插件配置
        // （ctx.get('subagentModelSelection').current()）；测试 mock 传同形 getService。
        getService,
        profileYmlPath,
      });
      noteProvidersResult(list);
      return list;
    },
    /** API 最近调用状态全表
 * （内存态，非持久化；返回 [{provider, model, lastOutcome:'success'|'error', at, error?}]，error 已脱敏；
 * 无记录的 API 不在表内＝前端灰）。
 * 独立端点、不并入 providers.list 的理由：
 * ① providers.list 的返回集短哈希参与 providers-changed bump（noteProvidersResult）——混入高频变化的状态
 * 会让每次调用状态变化都改写指纹 → 无谓 bump ＋ 打开中的面板整体重拉，噪声面大；
 * ② providers.list 是池编辑的写路径数据源（保存 payload 由它推导），状态是只读观测面——分端点保证状态
 * 字段不可能漏进保存 payload；
 * ③ 前端已有 3s config.version 轮询，状态变化由服务端 bump 一次驱动（hook-core recordApiStatus），多拉一个
 * 轻端点零新增机制。 */
    async 'apiStatus.list'() {
      return apiStatusRows();
    },
    /** 删除单会话槽位（不做全局清空；幂等）。 */
    async 'pool.clear'(params) {
      if (typeof params.sessionId !== 'string' || params.sessionId.trim() === '') {
        throw invalid('sessionId must be a non-empty string');
      }
      const result = await store.clear(params.sessionId);
      if (!result.ok) throw invalid(`clear failed: ${result.errors.join('; ')}`);
      return { cleared: true, sessionId: params.sessionId, existed: result.existed === true };
    },
    /** 列出所有已配会话池的槽位（生效预览用：选一个对话看会话池把候选收窄成什么）。
 * 返回 [{ sessionId, useSystem, configureTeam, configureTask, apis: [{name, main, team, task}] }]，按 updatedAt 倒序。 */
    async 'pool.list'() {
      const rows = store.list();
      return rows
        .slice()
        .sort((a, b) => Number(b.pool?.updatedAt ?? 0) - Number(a.pool?.updatedAt ?? 0))
        .map((row) => ({
          sessionId: row.sessionId,
          useSystem: row.pool?.useSystem === true,
          configureTeam: row.pool?.configureTeam === true,
          configureTask: row.pool?.configureTask === true,
          apis: Array.isArray(row.pool?.apis) ? row.pool.apis : [],
          updatedAt: row.pool?.updatedAt ?? 0,
        }));
    },
    /* ---------- 模型池设置（apiSwitches 唯一权威＋三类任务池） ---------- */

    /** 读全局模型池（apiSwitches＋pools）。未配置返回空默认（结构恒定，前端直接可编辑）。
 * 无参数；modelPoolStore 缺席（headless 等未装配面）返回空默认（不抛）。
 * 统一三处口径：普通池为空（含「从未保存」）时，用宿主允许清单
 * （allowedModels：settings → profile yml 两级来源）补齐，并附 `defaults.normal='allowedModels'` 视图标记。
 * 依据＝路由侧真实语义：钩子 planCandidates 在任务池为空时回落允许清单（空池＝不限，不是全禁）。
 * 不改磁盘、不改钩子读取路径（钩子直读 store，仍走自己的兜底）——本端点只是把「生效缺省」如实说给界面。 */
    async 'modelPool.get'() {
      const stored = modelPoolStore ? modelPoolStore.get() : null;
      const base = stored && typeof stored === 'object' ? JSON.parse(JSON.stringify(stored)) : emptyModelPool();
      return withDefaultNormalPool(base, allowedViewNow({ profileFallback: false }).allowedModels);
    },
    /** 整配置覆盖写（全局单槽，幂等）。schema 校验失败 400 不落盘。
 * 静默重试提示键（silentNotices，默认开启）：显式携带才写；未携带由存储层粘滞
 * 保留盘上现值（显式 false 不被池清洗等内部写方抹回缺省开）。 */
    async 'modelPool.set'(params) {
      if (!modelPoolStore) throw invalid('model pool store unavailable');
      if (!params || typeof params !== 'object' || Array.isArray(params)) {
        throw invalid('modelPool.set requires apiSwitches and pools');
      }
      const result = await modelPoolStore.set({
        apiSwitches: params.apiSwitches,
        pools: params.pools,
        ...(params.silentNotices === undefined ? {} : { silentNotices: params.silentNotices === true }),
      });
      if (!result.ok) throw invalid(`invalid model pool: ${result.errors.join('; ')}`);
      return { saved: true, updatedAt: result.data.updatedAt };
    },
    /** 静默重试提示单键写：全局模型池对象可选键
 * silentNotices 的「切换即保存」端，killswitch.set 同款形态——服务端读现值、只翻一键、整存，
 * 不经 modelPool.set 全量覆盖，面板未保存的池/开关编辑不会被顺带写盘。
 * 缺省 true（键缺席/null＝静默）；显式 false 落盘（跨升级持久），显式 true 不落键（键缺席＝缺省开）。 */
    async 'modelPool.silentNotices.set'(params) {
      if (!modelPoolStore) throw invalid('model pool store unavailable');
      if (!params || typeof params.silentNotices !== 'boolean') {
        throw invalid('modelPool.silentNotices.set requires { silentNotices: boolean }');
      }
      const stored = modelPoolStore.get();
      const base = stored && typeof stored === 'object' ? stored : emptyModelPool();
      const result = await modelPoolStore.set({
        apiSwitches: Array.isArray(base.apiSwitches) ? base.apiSwitches : [],
        pools: base.pools && typeof base.pools === 'object' ? base.pools : emptyModelPool().pools,
        silentNotices: params.silentNotices,
      });
      if (!result.ok) throw invalid(`invalid model pool: ${result.errors.join('; ')}`);
      return { saved: true, silentNotices: params.silentNotices, updatedAt: result.data.updatedAt };
    },
    /** 读宿主 subagent-model-selection-settings 的 allowedModels（普通池双向同步的读取端）：
 * ① 优先期待 settings 服务（SettingsForms::describe 找 ns）；② 服务缺席/未登记该 ns →
 * 读活动 profile 的 cordis.patch.yml 该段；③ 都不可 → {source:'none', allowedModels:[]}。
 * source 字段如实上报（'settings' | 'profile' | 'none'），前端据此提示同步口径。 */
    async 'allowedModels.get'() {
      return allowedViewNow();
    },
    /** 普通任务池 → 宿主 allowedModels 写回（保存端）。新池为真源，导出为 allowedModels；
 * 若宿主 settings 端点不可用，如实降级 { written:false, reason }（前端提示手动同步），
 * 绝不静默假同步。patch 内同时把 enabled 置为入参值（缺省 true）——
 * 宿主 SubagentModelSelectionConfig.current() 在 enabled 时才消费 allowedModels
 * （dsh-tool-subagent/lib/model-selection-settings.js:112-113）。 */
    async 'allowedModels.set'(params) {
      const list = params && Array.isArray(params.allowedModels) ? params.allowedModels : null;
      if (list === null) throw invalid('allowedModels must be an array');
      const seen = new Set();
      for (const [index, e] of list.entries()) {
        if (!e || typeof e !== 'object' || Array.isArray(e) || typeof e.provider !== 'string' || e.provider.trim() === '' || typeof e.model !== 'string' || e.model.trim() === '') {
          throw invalid(`allowedModels[${index}] must be {provider, model} with non-empty strings`);
        }
        const key = `${e.provider}\u0000${e.model}`;
        if (seen.has(key)) throw invalid(`allowedModels[${index}] duplicated route: ${e.provider}/${e.model}`);
        seen.add(key);
      }
      const enabled = params.enabled === undefined ? true : params.enabled === true;
      const exported = exportAllowedModels(list);
      if (exported.length === 0) {
        return {
          written: false,
          reason: 'empty-pool-not-synced',
          message: '普通列表为空，未同步到宿主',
        };
      }
      let settings;
      try { settings = getService?.('settings'); } catch { settings = undefined; }
      if (!settings || typeof settings.update !== 'function') {
        return {
          written: false,
          reason: 'settings-service-unavailable',
          message: '宿主 settings 服务不可用：已存本插件，需手动同步 profile 的 subagent-model-selection-settings 段',
        };
      }
      try {
        const revision = Number.isFinite(params.revision) ? params.revision : undefined;
        await settings.update(SUBAGENT_MODEL_SELECTION_NS, { enabled, allowedModels: exported }, revision);
        let newRevision;
        try {
          const descriptors = settings.describe?.({ redactSecrets: true });
          const found = Array.isArray(descriptors) ? descriptors.find((d) => d && d.ns === SUBAGENT_MODEL_SELECTION_NS) : undefined;
          newRevision = found && Number.isFinite(found.revision) ? found.revision : undefined;
        } catch { newRevision = undefined; }
        return { written: true, enabled, allowedModels: exported, revision: newRevision };
      } catch (error) {
        return {
          written: false,
          reason: 'settings-write-rejected',
          code: error?.code ?? null,
          message: `写回宿主设置被拒：${String(error?.message ?? error)}（已存本插件，需手动同步）`,
        };
      }
    },
    /* ---------- Preset 任务类型映射（逻辑型任务按 agentPreset 映射） ----------
     * 行＝宿主预设登记表全部在册预设 ∪ 用户文件已有键；默认类型按特征词现算（model-pool.mjs defaultPresetTaskKind，
     * 路由判定与面板同一来源），默认不落盘，presetTaskMap.set 只存用户改过的键。查表顺序＝用户数据 > 现算默认 > normal。 */

    /** 读映射表。无参数；store 缺席返回 {}（结构恒定）。返回 { map, taskKinds }——taskKinds 供前端三选一。
     * map 只有用户改过的键（默认值不落盘，由 presets.list 按登记表现算带出）。 */
    async 'presetTaskMap.get'() {
      return { map: presetMapNow(), taskKinds: [...TASK_KINDS] };
    },
    /** 整表覆盖写（幂等）。校验失败 400 不落盘（键非空、值 ∈ logic/normal/multimodal）。
     * 键的口径＝宿主预设登记表里在册的 id，或用户文件里已有的旧键（预设被卸载后保留、可删）；
     * 登记表里没有的新键一律拒绝（映射页不再有「添加」，行只能来自登记表）。登记表读不到时只放行文件里已有的键。 */
    async 'presetTaskMap.set'(params) {
      if (!presetTaskMapStore) throw invalid('preset task map store unavailable');
      if (!params || typeof params !== 'object' || Array.isArray(params) || !params.map || typeof params.map !== 'object' || Array.isArray(params.map)) {
        throw invalid('presetTaskMap.set requires { map: { <preset>: logic|normal|multimodal } }');
      }
      const rows = await readPresetRows();
      const registered = new Set((rows ?? []).map((r) => r.id));
      const existing = presetMapNow();
      const unknown = [...new Set(Object.keys(params.map).map((k) => (typeof k === 'string' ? k.trim() : '')).filter((k) => k !== '' && !registered.has(k) && !Object.hasOwn(existing, k)))];
      if (unknown.length > 0) {
        throw invalid(`preset task map rejected: not registered with the host: ${unknown.join(', ')} — rows come from the host preset registry; change an existing row instead of adding one`);
      }
      const result = await presetTaskMapStore.set(params.map);
      if (!result.ok) throw invalid(`invalid preset task map: ${result.errors.join('; ')}`);
      return { saved: true, map: result.data };
    },
    /** 当前智能体类型（对话窗口标注；只读观测，不参与路由）：回放钩子在 queuePlanOf 里
 * 与路由同一次计算出的判定（identity → presetTaskMap → taskKind），UI 不另造一套。
 * 有观测（该会话已有被钩子处理的请求）→ 回放观测行，seat＝观测身份映射的席位（seatSource='observation'）。
 * 无观测（新会话尚未发过请求）→ 席位改按会话自身推断（unobservedSeatState：
 * 会话注册表元数据，与 resolveIdentity 同一判定函数；seatSource='session'）：
 * 推出席位且该席位已有手动定位 → unknown:false，按路由同一判定给出下一条请求将用的类型（override=true）；
 * 推出席位、无手动定位、会话当前预设已知 → 自动类型（override:false、setting='auto'、source='preset'、
     * seatSource='session'；标签按对话当前代理类型显示，中途切换预设后无需发请求即可见）；无手动定位且预设名为空
     * → unknown:true 但带 seat（面板显示尚未判定，三键可点）；推不出席位 → { unknown:true, sessionId }
 * （面板显示未知，不猜）。source ∈ payload-mark|role-name|preset|fallback
 * |seat-override（席位定位覆盖）；taskKindSource ∈ image|map|default；poolConfigured＝该
 * taskKind 全局池是否非空。override/setting/overrideRole：该席位定位是手动指定还是
 * 自动判定——override=true 时 setting='manual'、overrideRole＝用户设的定位标识（标签显示用），
 * setting='auto'＝自动；source 保留既有语义（判定键的来源），手动/自动看 setting。 */
    async 'identity.current'(params) {
      const sessionId = typeof params?.sessionId === 'string' ? params.sessionId.trim() : '';
      if (sessionId === '') return { unknown: true, reason: 'sessionId required' };
      const obs = getIdentityObservation(sessionId);
      if (obs) {
        return {
          unknown: false,
          sessionId,
          identityKey: obs.identityKey ?? null,
          taskKind: obs.taskKind,
          source: obs.source,
          taskKindSource: obs.taskKindSource,
          identityKind: obs.identityKind,
          agentPreset: obs.agentPreset ?? null,
          poolConfigured: obs.poolConfigured === true,
          override: obs.override === true,
          setting: obs.setting === 'manual' ? 'manual' : 'auto',
          overrideRole: typeof obs.overrideRole === 'string' ? obs.overrideRole : null,
          at: obs.at ?? null,
          seat: seatOfIdentityKind(obs.identityKind),
          seatSource: 'observation',
        };
      }
      // 无观测：席位按会话注册表推断。getService 与钩子 resolveIdentity 同为 cordis ctx.get 口径；服务取不到＝推不出，不猜。
      const serviceOrNull = (name) => { try { return getService?.(name); } catch { return undefined; } };
      const seatRoles = store && typeof store.getSeatRoles === 'function' ? store.getSeatRoles(sessionId) : null;
      const presetTaskMap = presetMapNow();
      // 在册预设的现算默认表（与路由 reqCtx.presetDefaults 同一纯函数 presetDefaultsOf）；登记表读不到 → null＝不算默认。
      const presetDefaults = await presetDefaultsNow();
      const state = unobservedSeatState(sessionId, { agents: serviceOrNull('agents'), agentTeams: serviceOrNull('agentTeams'), sessions: serviceOrNull('sessions'), agentPresets: serviceOrNull(AGENT_PRESETS_SERVICE) }, seatRoles, presetTaskMap, presetDefaults);
      if (state.seat === null) return { unknown: true, sessionId };
      if (state.override === null) {
        // 无手动定位、但会话当前预设已知 → 自动类型（与下一条请求的路由判定同源；标签与对话的代理类型同步）
        if (state.auto) {
          return {
            unknown: false,
            sessionId,
            identityKey: state.auto.identityKey,
            taskKind: state.auto.taskKind,
            source: 'preset',
            taskKindSource: state.auto.taskKindSource,
            identityKind: state.identity.kind,
            agentPreset: state.auto.identityKey,
            poolConfigured: state.auto.poolConfigured === true,
            override: false,
            setting: 'auto',
            overrideRole: null,
            at: null, // 无请求观测：没有判定时刻（下一次真实请求会补上观测行）
            seat: state.seat,
            seatSource: 'session',
          };
        }
        return { unknown: true, sessionId, seat: state.seat, seatSource: 'session' };
      }
      return {
        unknown: false,
        sessionId,
        identityKey: state.override.identityKey,
        taskKind: state.override.taskKind,
        source: state.override.source,
        taskKindSource: state.override.taskKindSource,
        identityKind: state.identity.kind,
        agentPreset: state.identity.agentPreset,
        poolConfigured: state.override.poolConfigured === true,
        override: true,
        setting: 'manual',
        overrideRole: state.override.overrideRole,
        at: null, // 无请求观测：没有判定时刻（下一次真实请求会补上观测行）
        seat: state.seat,
        seatSource: 'session',
      };
    },
    /* ---------- 席位定位覆盖 ----------
 * 存储在会话池文件顶层可选键 seatRoles（按 sessionId＋席位），判定链在 queuePlanOf 用覆盖值作为
 * identityKey（手选覆盖优先；带图仍 multimodal；主对话覆盖不传子代理）。 */
    /** 读某会话的席位定位覆盖：{ sessionId, seatRoles: { main?, team?, task? } }；无覆盖 seatRoles={}。 */
    async 'seatRole.get'(params) {
      if (typeof params?.sessionId !== 'string' || params.sessionId.trim() === '') {
        throw invalid('sessionId must be a non-empty string');
      }
      if (!store || typeof store.getSeatRoles !== 'function') throw invalid('pool store unavailable');
      const entry = store.getSeatRoles(params.sessionId);
      return { sessionId: params.sessionId, seatRoles: entry && typeof entry === 'object' ? entry : {} };
    },
    /** 设/清某会话某席位的定位覆盖。role 非空字符串（trim 后 ≤64 字符）＝设；''/null＝清（回自动判定）。
 * seat ∈ main|team|task（其他 400）。写成功后即时刷新该会话的判定观测（identity.current 立即可见），
 * 并 bumpConfig 唤醒等待循环（等待段重建队列即按新定位过滤）。 */
    async 'seatRole.set'(params) {
      if (typeof params?.sessionId !== 'string' || params.sessionId.trim() === '') {
        throw invalid('sessionId must be a non-empty string');
      }
      if (!store || typeof store.setSeatRole !== 'function') throw invalid('pool store unavailable');
      if (!params || typeof params !== 'object' || (!('role' in params))) {
        throw invalid('seatRole.set requires { sessionId, seat, role }');
      }
      const result = await store.setSeatRole(params.sessionId, params.seat, params.role);
      if (!result.ok) throw invalid(`invalid seat role: ${result.errors.join('; ')}`);
      // 即时刷新观测（同源判定：hook-core refreshIdentityObservation 用路由同一 taskKindOf 重算）；
      // 无观测（该会话还没有请求过）→ no-op，不造观测行（此时 identity.current 走 unobservedSeatState 现算：
      // 按会话推出席位＋读刚写入的 seatRoles，面板与标签立即可见）。失败不阻断保存（下一次真实请求会按新覆盖判定）。
      const map = presetMapNow();
      refreshIdentityObservation(params.sessionId, result.seatRoles[params.seat] ?? null, map, await presetDefaultsNow());
      return { saved: true, sessionId: params.sessionId, seat: params.seat, seatRoles: result.seatRoles };
    },
    /** 枚举宿主 agentPreset 登记表（映射页每行一个；席位类型面板候选同源）。来源：presetsSource()（apply 注入，每次现读宿主 preset
     * 注册表）；取不到 → { source:'unavailable', presets:[] }。
     * presets 元素恒为对象 { id, name?, description?, broken?, kind, source, defaultKind }：
     * defaultKind＝按特征词现算的默认类型（defaultPresetTaskKind，看 id 各段与显示名，不看描述）；
     * kind＝最终生效类型（用户改过的用用户值，否则默认）；source＝'user'（用户改过）|'default'（现算默认）。
     * broken 非空＝该预设挂载失败、不可派发（照列，行上标不可用）。去重按 id，保持注册表顺序。 */
    async 'presets.list'() {
      const rows = await readPresetRows();
      if (rows === null) return { source: 'unavailable', presets: [] };
      const userMap = presetMapNow();
      return {
        source: 'host',
        presets: rows.map((row) => {
          const defaultKind = defaultPresetTaskKind(row);
          const userKind = Object.hasOwn(userMap, row.id) ? userMap[row.id] : undefined;
          const hit = TASK_KINDS.includes(userKind) ? userKind : null;
          return { ...row, kind: hit ?? defaultKind, source: hit ? 'user' : 'default', defaultKind };
        }),
      };
    },

    /* ---------- 杀开关（面板「停用插件」开关；停用只停钩子干预，端点与管理面照常） ---------- */

    /** 读杀开关状态：{ disabled, markerPath }。disabled＝env API_MASTER_DISABLE=1 或标志文件存在
 * （实时 stat，与钩子入口同口径）；markerPath 供前端展示/排障。 */
    async 'killswitch.get'() {
      return { disabled: gate?.isDisabled?.() === true, markerPath: gate?.markerPath ?? '' };
    },
    /** 配置版本（模型库跟随）：{ version, bumpedAt, lastSource }。version＝config-signal 模块级单调递增
 * 版本号（任一依赖写成功／宿主 adapters-updated／providers.list 返回集变化／模型目录指纹变化都 +1）；
 * bumpedAt＝最近一次 bump 的 ISO 时刻（从未为 null）；lastSource＝最近一次 bump 的来源标签（从未为 null）。
 * 供面板打开期间 3s 轮询，版本变了才重拉 providers.list。
 * 补：调用本方法时先现算模型目录指纹（noteCatalogFingerprint，见 createApiHandler 顶部注释）——
  * 这是改 yml 的 models 之后没人调 providers.list 也能让版本前进的唯一入口，打破自我锁死。 */
    async 'config.version'() {
      noteCatalogFingerprint();
      return { version: configVersionNow(), bumpedAt: configBumpedAt(), lastSource: configBumpSource() };
    },
    /* ---------- 活跃 LLM 通信台账（机制见 lib/adapter/active-comm.mjs 头注） ---------- */
    /** 当前活跃通信清单（索引，不含 payload）：{ active: [{id, at, sessionId, api, outcome}], max }。
 * 正常状态恒为空（钩子合法退出即删行）；非空＝此刻正在钩子里的请求。 */
    async 'activeComms.list'() {
      return { active: listActiveComms(), max: ACTIVE_COMMS_MAX };
    },
    /** 上次重启中断清单：{ interrupted: [{id, sessionId, api, at, pid, status: 'recovered'|'unrecoverable'|'stale', via?, reason?, archivedAt?, archivedTo?}], scannedAt,
 * unresolved: [{sessionId, isSubagent, reason, attempts, lastAt, detail?}] }。
  * status＝recovered（已 followup/steer 让会话继续）／unrecoverable（会话已删或宿主拒绝，带 reason）／stale（超 24h 归档不恢复）。
 * unresolved＝启动点火待重试清单：恢复暂未成功的残留会话（含子代理），带重试计数与最近尝试时刻；
 * 500ms 短重试链 + 30s 巡检持续重试，恢复成功即出清——该清单非空＝仍有会话未回到工作状态。
 * reason＝错误因果链（外层 ← cause[code]，宿主把真因放在 cause 里）；主会话路径 reason 字面固定
 * no-live-root-after-chain，宿主对 resolveAgent 的真实裁定另放 detail。 */
    async 'activeComms.interrupted'() {
      return { interrupted: listInterrupted(), scannedAt: interruptedScannedAt, unresolved: unresolvedResiduals() };
    },
    /** 待 resume 的目标清单（机制见 lib/adapter/goal-ledger.mjs 与 docs/DESIGN_1.0.20_GOAL_RESUME.md）：
 * { pending: [{sessionId, goalId, revision, roundsStarted, maxGoalRounds, pid, at, parentSession}], scannedAt }。
 * 非空＝有 phase=active 的目标在重启后失去续轮授权、尚未被重新武装（500ms 短链 + 30s 巡检持续重试）。 */
    async 'goals.pending'() {
      const lg = typeof goalLedgerRef === 'function' ? goalLedgerRef() : null;
      return lg ? lg.pendingView() : { pending: [], scannedAt: Date.now() };
    },
    /** 测试专用（仅 DSH_PROFILE 非 web 时可用；生产 web profile 一律 400）：经宿主 llm 服务发一个真实 LLM 请求，
 * 走 llm/stream 钩子 → 活跃台账登记 → 流消费完退出。用于真实重启测试（kill 在流中途 → 残留 → 重启检测）。
 * 参数 {provider, model, prompt, holdMs?}：holdMs 内保持流打开（默认 0=消费完即退）。
 * 返回 {ok, chunks, text}。本方法不发往任何会话、不写会话日志，纯钩子层探测。 */
    async 'test.llmProbe'(params) {
      // 守卫按活动 profile 判：生产 web profile 的 yml 路径含 /profiles/web/；非 web 的测试 profile 一律放行。
      // 不信 env（宿主 --profile 参数不一定进 env）。
      const ymlPath = String(profileYmlPath || resolveProfileYml(env) || '').replace(/\\/g, '/');
      const isProduction = /\/profiles\/web\//i.test(ymlPath);
      if (isProduction) throw invalid('test.llmProbe forbidden on production web profile');
      const provider = params && typeof params.provider === 'string' ? params.provider : '';
      const model = params && typeof params.model === 'string' ? params.model : '';
      const prompt = params && typeof params.prompt === 'string' ? params.prompt : 'Reply with exactly: OK';
      if (!provider || !model) throw invalid('provider and model required');
      const holdMs = Number.isFinite(params?.holdMs) ? Math.max(0, Math.floor(params.holdMs)) : 0;
      let llm; try { llm = getService?.('llm'); } catch { llm = undefined; }
      if (!llm || typeof llm.stream !== 'function') throw invalid('llm service unavailable');
      const payload = { provider, model, messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }], purpose: 'api-master-test-probe' };
      const t0 = Date.now();
      let raw; try { raw = await llm.stream(payload); } catch (err) { return { ok: false, error: String(err?.message ?? err), ms: Date.now() - t0 }; }
      const chunks = []; let text = '';
      const push = (c) => { chunks.push(c); try { const t = c?.delta?.text ?? c?.text ?? (typeof c === 'string' ? c : ''); if (typeof t === 'string') text += t; } catch { /* 非文本块 */ } };
      if (raw && typeof raw[Symbol.asyncIterator] === 'function') {
        const iter = raw[Symbol.asyncIterator]();
        for (;;) { const item = await iter.next(); if (item.done) break; push(item.value); if (holdMs) await new Promise((r) => setTimeout(r, holdMs)); }
      } else if (raw && typeof raw.body?.[Symbol.asyncIterator] === 'function') {
        for await (const c of raw.body) push(c);
      } else if (raw && typeof raw.text === 'function') { text = await raw.text(); chunks.push(text); }
      else { push(raw); }
      return { ok: true, chunks: chunks.length, text: text.slice(0, 200), ms: Date.now() - t0 };
    },
    /** 测试专用（与 test.llmProbe 同守卫，仅非生产 profile）：报告 api-master 的 ctx 对宿主 Agent 注册表的可及性。
 * 子代理断点续传需从 ctx.agents（AgentRegistry）取子代理 Agent；
 * 此探针判 `ctx.agents`/`ctx.sessions`/`ctx.root` 是否在 api-master 的 ctx 可见面。 */
    async 'test.ctxProbe'(params) {
      const ymlPath = String(profileYmlPath || resolveProfileYml(env) || '').replace(/\\/g, '/');
      const isProduction = /\/profiles\/web\//i.test(ymlPath);
      if (isProduction) throw invalid('test.ctxProbe forbidden on production web profile');
      const c = ctx;
      const safe = (fn) => { try { return fn(); } catch (e) { return 'throw:' + String(e?.message ?? e); } };
      const probe = {
        ctxPresent: !!c,
        getIsFn: typeof c?.get === 'function',
        agentsOwn: safe(() => { const v = c.agents; return typeof v; }),
        sessionsOwn: safe(() => { const v = c.sessions; return typeof v; }),
        rootOwn: safe(() => { const v = c.root; return typeof v; }),
        rootAgentsGet: safe(() => typeof c.root.agents?.get),
        getSvcAgents: safe(() => typeof getService?.('agents')),
        getSvcSessions: safe(() => typeof getService?.('sessions')),
        // agents 服务方法面
        svcAgentsKeys: safe(() => { const a = getService?.('agents'); return a ? Object.getOwnPropertyNames(Object.getPrototypeOf(a)).slice(0, 30) : 'n/a'; }),
        svcAgentsGet: safe(() => typeof getService?.('agents')?.get),
        svcAgentsResume: safe(() => typeof getService?.('agents')?.resume),
        svcAgentsList: safe(() => typeof getService?.('agents')?.list),
        // params.listAgents=true → 列出当前注册 agent
        agentListSample: params && params.listAgents === true ? safe(() => {
          const a = getService('agents');
          const list = typeof a?.list === 'function' ? a.list() : [];
          const arr = Array.isArray(list) ? list : [list];
          return arr.slice(0, 25).map((x) => (x && typeof x === 'object') ? { id: x.id ?? x.sessionId ?? x.header?.id ?? null, status: x.status ?? null, origin: x.session?.header?.origin ?? x.header?.origin ?? null } : String(x));
        }) : 'not-requested',
        // params.tryResolve=<sid> → 调 sessionController.resolveAgent(sid)，返回原始错误形态
        resolveRaw: params && typeof params.tryResolve === 'string' && params.tryResolve ? safe(() => {
          const svc = getService('sessionController');
          if (!svc || typeof svc.resolveAgent !== 'function') return 'no-sessionController';
          const r = typeof svc.resolveAgent === 'function' ? svc.resolveAgent(params.tryResolve) : null;
          return r && typeof r.then === 'function' ? r.then((v) => { v = v ?? {}; return { ok: !(v && typeof v === 'object' && v.error), raw: JSON.stringify(v).slice(0, 400), errorCode: v?.error?.code ?? null, errorMessage: v?.error?.message ?? null }; }).catch((e) => 'THROW:' + String(e?.message)) : JSON.stringify(r ?? {}).slice(0, 400);
        }) : 'not-requested',
        // params.tryResume=<sid> → 调 getService('agents').resume(sid)，验证能否从持久化重建已死子代理 Agent
        // params.tryResume=<sid> → 调 getService('agents').resume({resumeSessionId})，
        // 验证能否从持久化重建已死子代理 Agent（原上下文，非重派）。resume 的参数形态为对象。
        // params.tryChildPrompt=<childSid> → 进程内 ctx.get('subagents').prompt(...)（宿主公开 remote face），
        // 对已死子代理做 cold resume（宿主 deliverToMember→restoreTarget 原样重建，同 id 同历史；非重派）。不修改宿主。
        tryChildPrompt: params && typeof params.tryChildPrompt === 'string' && params.tryChildPrompt ? await (async () => {
          try {
            const svc = ctx.get('subagents');
            if (!svc || typeof svc.prompt !== 'function') return 'no-subagents-service';
            const r = await svc.prompt({ requestId: 'probe-' + Date.now(), childSessionId: params.tryChildPrompt, delivery: 'queue', content: [{ type: 'text', text: '[api-master 恢复] 宿主在上次响应中途中断，你之前最后一步的工具调用结果未知，请先核实该步是否已完成，然后从被打断的那一步继续，不要重做已完成的步骤。' }] }, new AbortController().signal);
            return { ok: true, messageId: r && r.messageId };
          } catch (e) { return { ok: false, err: String(e && e.message ? e.message : e).slice(0, 300), code: String(e && e.code ? e.code : ''), name: String(e && e.name ? e.name : '') }; }
        })() : 'not-requested',
        resumeRaw: params && typeof params.tryResume === 'string' && params.tryResume ? safe(() => {
          const ag = getService('agents');
          if (!ag || typeof ag.resume !== 'function') return 'no-agents-resume';
          let p;
          try { p = ag.resume({ resumeSessionId: params.tryResume }); } catch (e) { return 'sync-throw:' + String(e && e.message ? e.message : e).slice(0, 160); }
          if (!p || typeof p.then !== 'function') return 'not-thenable:' + String(p);
          return p.then((v) => ({
            got: !!v,
            hasFollowup: !!(v && typeof v === 'object' && typeof v.followup === 'function'),
            hasAgent: !!(v && typeof v === 'object' && v.agent),
            keys: v && typeof v === 'object' ? Object.keys(v).slice(0, 8) : null,
            sid: v && typeof v === 'object' && typeof v.id === 'string' ? v.id.slice(0, 40) : null,
          })).catch((e) => ({ err: String(e && e.message ? e.message : e).slice(0, 200), code: String(e && e.code ? e.code : '') }));
        }) : 'not-requested',
        // params.goalSid=<sessionSid> → 读该会话当前 goal 视图（phase/activation/roundsStarted），验证重启后 disarmed 实态
        goalView: params && typeof params.goalSid === 'string' && params.goalSid ? await (async () => {
          try {
            const goals = getService('goals');
            if (!goals || typeof goals.get !== 'function') return 'no-goals-service';
            const svc = getService('sessionController');
            const found = await svc?.resolveAgent(params.goalSid);
            const agent = found?.agent ?? found;
            if (!agent || typeof agent !== 'object' || !agent.id) return { resolve: 'empty', goalsKeys: Object.getOwnPropertyNames(Object.getPrototypeOf(goals)).slice(0, 25) };
            const view = goals.get(agent);
            return { resolve: 'ok', agentId: agent.id, view: view ? { id: view.id, phase: view.phase, activation: view.activation, roundsStarted: view.roundsStarted, maxGoalRounds: view.maxGoalRounds, revision: view.revision } : null };
          } catch (e) { return 'THROW:' + String(e?.message ?? e); }
        })() : 'not-requested',
      };
      return { ok: true, probe };
    },
    /** 写/删标志文件（幂等）。disabled:true 建（内容＝ISO 时间戳），false 删（force 容忍不存在）。
 * 注意 env 停用无法经本方法解除（env 由部署方控制），killswitch.get 会如实反映。
 * fs 写失败按 400 带原因返回（不静默伪装成功）。 */
    async 'killswitch.set'(params) {
      if (!params || typeof params.disabled !== 'boolean') throw invalid('killswitch.set requires { disabled: boolean }');
      const markerPath = gate?.markerPath;
      if (typeof markerPath !== 'string' || markerPath === '') throw invalid('killswitch marker path unavailable');
      try {
        if (params.disabled === true) {
          // 缺省标志落 <DSH_HOME>/data/plugins/api-master/（与状态文件同目录）：全新实例该目录可能尚未创建
          // （状态文件首次保存才建），先建目录再写，否则 ENOENT 被当成「写失败」400。
          if (typeof fs.mkdirSync === 'function') fs.mkdirSync(path.dirname(markerPath), { recursive: true });
          fs.writeFileSync(markerPath, new Date().toISOString());
        } else {
          fs.rmSync(markerPath, { force: true });
        }
      } catch (error) {
        throw invalid(`failed to ${params.disabled === true ? 'write' : 'remove'} disable marker: ${String(error?.message ?? error)}`);
      }
      return { disabled: params.disabled };
    },
  });

  return async function handler(request) {
    try {
      // 停用只停钩子路由干预，端点数据方法照常——
      // 停用态下面板仍能看配置、改配置、切恢复；killswitch.get/set 供标题栏开关读写标志文件。
      let payload;
      try {
        payload = await request.json();
      } catch {
        return reply({ ok: false, error: 'invalid json' }, 400);
      }
      const method = typeof payload?.method === 'string' ? payload.method : '';
      if (!Object.hasOwn(methods, method)) {
        return reply({ ok: false, error: 'unknown method' }, 400);
      }
      const rawParams = payload?.params;
      const params = rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams) ? rawParams : {};
      const data = await methods[method](params);
      return reply({ ok: true, data }, 200);
    } catch (error) {
      const status = Number.isInteger(error?.httpStatus) ? error.httpStatus : 500;
      return reply({ ok: false, error: String(error?.message ?? error) }, status);
    }
  };
  /** apply 侧回调入口：启动恢复扫描完成时记时刻（端点 activeComms.interrupted.scannedAt）。 */
  handler.noteInterruptedScanned = noteInterruptedScanned;
  return handler;
}

/** 打一条 warn（宿主 logger 可缺；缺席时走 console）。 */
function warn(ctx, message) {
  try {
    if (typeof ctx?.logger?.warn === 'function') {
      ctx.logger.warn(message);
      return;
    }
  } catch { /* logger 面异常：落 console */ }
  try { console.warn(`[api-master] ${message}`); } catch { /* 无 console 的极端宿主 */ }
}

/** 在给定 scope 上解析 connection（get 与属性访问各自防护，异常按缺席归一：
 * 直接属性访问 `scope?.connection` 在未声明 inject 时代理陷阱必抛，被吞后延迟注入分支
 * 永不触发、路由 404）。 */
function resolveConnection(scope) {
  let connection;
  try { connection = scope?.get?.('connection'); } catch { connection = undefined; }
  if (connection === undefined || connection === null) {
    try { connection = scope?.connection; } catch { return undefined; }
  }
  return connection;
}

/** 宿主 agentPreset 注册表服务名（dsh-agent-preset-registry/lib/index.js:456 `super(ctx, "agentPresets")`）。 */
export const AGENT_PRESETS_SERVICE = 'agentPresets';

/**
 * 插件入口。
 *
 * @param {object} ctx cordis 上下文（connection 可选；llm/agentPresets 不注入声明、调用时动态 get）
 * @param {object} [rawConfig] 见 normalizeConfig
 * @returns {{store, modelPoolStore, presetTaskMapStore, gate, handler, hook, config, dispose}}
 */
export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig);
  const gate = createKillswitch({ env: config.env, markerPath: config.disableMarkerPath, fs: config.fs });
  // 停用标志路径统一：钩子 emergencyStopReason 与端点 killswitch 共用
  // yml disableMarkerPath 同一文件——面板 killswitch.set 写入即全链生效（含请求直通）。
  setDisableMarkerPath(gate.markerPath);
  const store = createPoolStore({
    statePath: config.statePath,
    fs: config.fs,
    onError: (message) => warn(ctx, message),
  });
  const modelPoolStore = createModelPoolStore({
    statePath: config.modelPoolStatePath,
    fs: config.fs,
    onError: (message) => warn(ctx, message),
  });
  const presetTaskMapStore = createPresetTaskMapStore({
    statePath: config.presetTaskMapStatePath,
    fs: config.fs,
    onError: (message) => warn(ctx, message),
  });
  const getService = (serviceName) => {
    try { return ctx?.get?.(serviceName); } catch { return undefined; }
  };
  /** 目标台账路径（normalizeConfig 已归一：显式配置优先，缺省经 resolveStatePath）。 */
  const goalLedgerStatePath = (cfg) => (typeof cfg?.goalLedgerPath === 'string' ? cfg.goalLedgerPath : '');
  /** 宿主 agentPreset 列表（presets.list 端点用；服务缺席 → undefined → 前端回落文本输入）。
   * 每次调用现读注册表（agentPresets.list() 本身每次审计挂载状态），本插件不缓存名单。
   * 注册表行形状 { id, name?, description?, order?, broken? }（dsh-agent-preset-registry/lib/index.js list()）；
   * 透传 id/name/description/broken，前端据此显示系统名与「不可用」标记。 */
  const presetsSource = async () => {
    const svc = getService(AGENT_PRESETS_SERVICE);
    if (!svc || typeof svc.list !== 'function') return undefined;
    const rows = await svc.list();
    if (!Array.isArray(rows)) return undefined;
    return rows.map((r) => {
      if (typeof r === 'string') return { id: r };
      const id = r?.id ?? r?.name ?? null;
      if (typeof id !== 'string' || id.trim() === '') return null;
      const out = { id: id.trim() };
      if (typeof r?.name === 'string' && r.name.trim() !== '') out.name = r.name.trim();
      if (typeof r?.description === 'string' && r.description.trim() !== '') out.description = r.description.trim();
      if (typeof r?.broken === 'string' && r.broken !== '') out.broken = r.broken;
      return out;
    });
  };
  const handler = createApiHandler({
    store,
    modelPoolStore,
    presetTaskMapStore,
    gate,
    getService,
    profileYmlPath: config.profileYmlPath,
    fs: config.fs,
    includeConfigurable: config.includeConfigurable,
    includeUnavailable: config.includeUnavailable,
    showUnknown: config.showUnknown,
    credentialRefs: config.credentialRefs,
    env: config.env,
    presetsSource,
    ctx,
    goalLedgerRef: () => goalLedger, // 延迟取值：goalLedger 在 apply 内后段才创建（避开 TDZ）
  });

  // 钩子接入：llm/stream 与 session/event 两处监听
  // 在本 apply 内注册，经 ctx.effect 清理（插件禁用即钩子零生效）。inject 保持 []（见文件头）；llm 服务
  // 由适配器按需 ctx.get('llm') 运行时解析。池数据经 poolReader 进程内直读上面三个 store（不读文件）。
  const hook = createHookAdapter({ poolStore: store, modelPoolStore, presetTaskMapStore });
  let hookAttachment = null;
  try {
    hookAttachment = hook.attach(ctx, { ledgerPath: null });
  } catch (error) {
    warn(ctx, `钩子适配器挂载失败（池面板仍可用，钩子不生效）：${String(error?.message ?? error)}`);
  }

  // HTTP 路由：connection 就位即挂；未就位走延迟注入（headless 宿主则永不触发，存储层仍可用）
  const routes = [{ path: API_PATH, methods: ['POST'], requestBody: 'buffered', fetch: handler }];
  const routeDisposers = [];
  let routeClosed = false;
  const closeRoute = () => {
    if (routeClosed) return;
    routeClosed = true;
    for (const disposer of routeDisposers) {
      try { disposer(); } catch { /* 路由已随 fiber 卸载 */ }
    }
  };
  const attachRoute = (scope, label) => {
    let connection;
    try {
      connection = resolveConnection(scope);
      if (!connection || typeof connection.fetch?.register !== 'function') {
        warn(ctx, `${label}：connection 服务缺席，HTTP 端点（${API_PATH}）暂未注册`);
        return 'missing';
      }
    } catch {
      warn(ctx, `${label}：connection 服务缺席，HTTP 端点（${API_PATH}）暂未注册`);
      return 'missing';
    }
    try {
      const disposer = connection.fetch.register(routes[0]);
      if (typeof disposer === 'function') routeDisposers.push(disposer);
    } catch (error) {
      warn(ctx, `${label}：HTTP 端点注册失败（${API_PATH}）：${String(error?.message ?? error)}`);
      return 'error';
    }
    try {
      if (typeof scope?.effect === 'function') scope.effect(() => () => closeRoute());
    } catch { /* effect 挂不上不影响已注册路由 */ }
    return 'ok';
  };
  const routeStatus = attachRoute(ctx, 'api-master');
  if (routeStatus === 'missing' && typeof ctx?.inject === 'function') {
    try {
      ctx.inject(['connection'], (scope) => { attachRoute(scope, 'api-master(deferred)'); });
    } catch (error) {
      warn(ctx, `api-master：延迟注册 HTTP 端点失败：${String(error?.message ?? error)}`);
    }
  }

  // 模型库跟随：订阅宿主 `llm/adapters-updated`（dsh-llm LlmService.emitAdaptersUpdated →
  // ctx.events.dispatch("emit", [...])，适配器 register/replace/dispose 时触发；yml 热重载换路由走这里），
  // 触发即 bumpConfig('adapters-updated')——钩子等待循环立即重算队列，config.version 端点版本前进，
  // 面板 3s 版本轮询据此重拉 providers.list。cordis ctx.on 返回反注册函数，并入 dispose；ctx.on 缺席
  // （测试裸 ctx / 无事件总线）静默跳过，兜底仍由 providers.list 哈希承担。
  let adaptersUpdatedOff = null;
  if (typeof ctx?.on === 'function') {
    try {
      adaptersUpdatedOff = ctx.on('llm/adapters-updated', () => { bumpConfig('adapters-updated'); });
    } catch (error) {
      warn(ctx, `api-master：订阅 llm/adapters-updated 失败（模型库跟随退回 providers.list 哈希兜底）：${String(error?.message ?? error)}`);
      adaptersUpdatedOff = null;
    }
  }

  // —— 活跃 LLM 通信台账＋钩子层注入恢复 ——
  // ① 台账路径注入钩子核心（模块级 setActiveLedgerPath）。
  // ② 恢复走钩子层注入（不依赖手动发消息的队列优先级）：请求进 intercept 时按会话取走残留
  // → 注入首条 system content（不写对话历史、不依赖会话队列、不调 sessionController——消除服务未就绪竞态）。
  // ③ 目标续轮：注入时经 opts.resumeGoal 取 live agent 重新武装 active 目标（宿主 dsh-goal:600 在 agent/created 强制 disarmed）。
  // ④ 进程退出钩子：正常关停把活跃表标 interrupted-by-shutdown 并保留文件。
  setActiveLedgerPath(config.activeLedgerPath);
  // 目标台账（docs/DESIGN_1.0.20_GOAL_RESUME.md）：goal/change(active) 登记、其它/clear 出清；
  // 重启后由点火节拍 resumePendingGoals 重新武装 pid≠当前 的 active 目标。只记 id/轮数/pid，不存 objective 正文。
  const goalLedgerPath = goalLedgerStatePath(config);
  const goalLedger = createGoalLedger({ ledgerPath: goalLedgerPath, pid: process.pid });
  goalLedger.loadFromLedger();
  const goalLedgerOff = typeof ctx?.on === 'function' ? ctx.on('session/event', (session, event) => {
    try { if (isGoalChangeEvent(event)) goalLedger.onSessionEvent(session, event); } catch { /* 台账失败不阻断事件流 */ }
  }) : null;
  const resumeGoalForRecovery = async (agent, sessionId) => {
    const goals = getService('goals');
    if (!goals || typeof goals.get !== 'function' || typeof goals.resume !== 'function') return { resumed: false, reason: 'goals-service-unavailable' };
    const view = goals.get(agent);
    if (!view) return { resumed: false, reason: 'no-goal' };
    if (view.phase !== 'active') return { resumed: false, reason: 'not-active', phase: view.phase };
    if (view.activation === 'armed') return { resumed: false, reason: 'already-armed', id: view.id };
    if (view.roundsStarted >= view.maxGoalRounds) return { resumed: false, reason: 'exhausted', id: view.id };
    try {
      goals.resume(agent, { id: view.id, revision: view.revision });
      return { resumed: true, id: view.id, revision: view.revision };
    } catch (error) {
      const msg = String(error?.message ?? error);
      return { resumed: false, error: msg.slice(0, 160), id: view.id };
    }
  };
  setResumeGoalForInjection(resumeGoalForRecovery); // 模块级注入（hook-core），钩子层注入残留时顺带续轮目标
  // ⑤ 启动点火（重启后无外部触发也要自动续跑）：**apply 后立即跑、一批全并发点火全部残留会话**（不串行不轮询）。
  // 仅当 sessionController 未就绪（整批失败）时 500ms 后整批重试（宿主就绪即停）。
  // 恢复详情由钩子层注入 system 补（点火消息本身极短）。
  const resolveAgentForKick = async (sessionId) => {
    const svc = getService('sessionController');
    if (!svc || typeof svc.resolveAgent !== 'function') throw new Error('sessionController 不可得（待重试）');
    return svc.resolveAgent(sessionId);
  };
  const promptSubagentForKick = async (childSessionId, userMessage) => {
    // 子代理冷恢复：宿主原生 subagents.prompt → restoreTarget 原样重建同 id 同历史，不修改宿主。
    // 宿主前置（树根须为活 Agent）由 active-comm.kickRecoveredSessions 负责（先 resolveAgent(rootSid)，只装配不发消息）。
    // 服务每次现取（getService）；被拒时错误带 cause 链原样上抛，由恢复端记进重试台账。
    const svc = getService('subagents');
    if (!svc || typeof svc.prompt !== 'function') throw new Error('subagents 服务不可得');
    return svc.prompt({ requestId: 'kick-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8), childSessionId, delivery: 'queue', content: userMessage.content }, new AbortController().signal);
  };
  /** 恢复态持久化会话头读取（父链持久层）：**每次调用现取** sessionQuery（getService 内部即
 * ctx.get——不在 apply/attach 期预取服务）。读法三级自适应（见 adapter/session-header.mjs 头注）：
 * inspectSession 不附着、不恢复冷会话地读一项状态（活会话优先）；0.3.0 起 inspectSession 从公开面消失，回落
 * observeSession（lease 取 header 后 [Symbol.dispose]）或 readSession（{session: header}）。
 * 返回脱离值 {id, parentSession, origin, delegationDepth}；会话不存在时宿主抛 SESSION_QUERY_SESSION_NOT_FOUND——
 * 原样上抛，由 resolveParentChain 按读不到处理（下一轮重试会再读）。 */
  const readSessionHeaderForKick = (sessionId) => readSessionHeaderWith(getService('sessionQuery'), sessionId);
  // 节拍（机制见 adapter/kick-schedule.mjs 头注）：立即首批 + 500ms 短链（上限 20 次）+ 30s 巡检。
  // 巡检的职责：宿主不重启时，会话二次中断产生的新残留没有启动事件
  // 触发 kick——每 30s 轻量扫一次（readdir + 幂等表），残留目录空时零成本。
  // 短链计时器触发即清；巡检按没有批在跑、没有短链在排接力——unresolved 的 attempts 持续增长、
  // lastAt 持续刷新，不含放弃逻辑。
  /** 发消息入口的预设兜底：包 sessionController.agents.resolveAgent（预设失效 → 换缺省预设 → 重试一次）。
   * 服务此刻未就绪则不打扰，随每拍点火重试；形状不符时 installPresetFallbackOnResolveAgent 自己打一行 warn 并返回空函数（不再重试）。 */
  let presetFallbackTried = false;
  let presetFallbackRestore = null;
  function installPresetFallbackOnce() {
    if (presetFallbackTried) return;
    const controller = getService('sessionController');
    if (!controller) return; // 服务缺席：下一拍再试
    try {
      const restore = installPresetFallbackOnResolveAgent(controller, { sessionPersistence: () => getService('sessionPersistence'), agentPresets: () => getService(AGENT_PRESETS_SERVICE) });
      if (restore?.installed) {
        presetFallbackRestore = restore;
        presetFallbackTried = true;
        console.info('[api-master] 发消息入口的预设兜底已装（预设失效的会话在发消息时自动换成缺省预设并重试）');
      } else if (restore?.reason !== 'sessionController.agents 尚未初始化') {
        presetFallbackTried = true; // 形状不符：不再重试（原因已由被调函数打印）
      } // agents 尚未初始化：下一拍再试
    } catch (err) { console.warn(`[api-master] 发消息入口的预设兜底安装失败：${String(err?.message ?? err).slice(0, 160)}`); }
  }
  installPresetFallbackOnce();
  // 安装时机：宿主启动那一拍 sessionController.agents 往往还没初始化，而巡检要 30 秒后才来——这段空窗里用户点开失效会话照样报错。
  // 所以启动后用一个短周期重试盯着装（每 200ms 一次、最多 15 秒），装上或确认形状不符即停；之后仍由每拍巡检兜底。
  let presetFallbackTimer = null;
  function schedulePresetFallbackRetry() {
    if (presetFallbackTried || presetFallbackTimer !== null) return;
    let tries = 0;
    presetFallbackTimer = setInterval(() => {
      tries += 1;
      installPresetFallbackOnce();
      if (presetFallbackTried || tries >= 75) { clearInterval(presetFallbackTimer); presetFallbackTimer = null; }
    }, 200);
    presetFallbackTimer.unref?.(); // 不拽住宿主进程退出
  }
  schedulePresetFallbackRetry();

  // —— 目标续轮：独立节拍（docs/DESIGN_1.0.22_GOAL_RESUME_FIXES.md）——
  // apply 首拍时 goals / sessionController 往往尚未就绪（1.0.21 实测首拍静默跳过，直到 30s 巡检才武装，spawn→armed ≈ 48–50s）。
  // 这里单独起一个 kickScheduler（与残留点火的 kickScheduler 各自独立：互不阻塞、互不因对方抛错而跳过）：
  //   立即首批 → 服务未就绪或有失败、且仍有「非本进程登记、非子代理」的待续目标 → 500ms 短链续试，
  //   至多 GOAL_RESUME_SHORT_CHAIN_MAX(120) 拍（约 60s）后回落 30s 巡检（该调度器自带 patrolMs）。
  //   成功 / 无待办即停（run 返回 0）。
  // 日志限量：服务未就绪 / 失败 / 异常均按原因 60s 内至多一行；成功行只在真的 resumed 时打一次。台账失败行另由 goal-ledger 按 60s 节流。
  const GOAL_RESUME_SHORT_CHAIN_MAX = 120;
  const GOAL_RETRY_LOG_INTERVAL_MS = 60 * 1000;
  const goalRetryLogAt = new Map();
  const goalRetryableCount = () => goalLedger.pending().filter((p) => p.pid !== process.pid && !p.parentSession).length;
  const logGoalRetryThrottled = (key, line) => {
    const now = Date.now();
    const last = goalRetryLogAt.get(key);
    if (last !== undefined && now - last < GOAL_RETRY_LOG_INTERVAL_MS) return;
    goalRetryLogAt.set(key, now);
    console.warn(line);
  };
  const goalKickScheduler = createKickScheduler({
    shortChainMax: GOAL_RESUME_SHORT_CHAIN_MAX,
    run: async () => {
      // D（运行态）：子代理旧记录（非本进程 pid 且有 parentSession）不能经 resolveAgent 单独恢复，出清也不依赖宿主服务。
      // 必须在 retryable===0 提前返回之前无条件出清——否则台账只剩这类记录时永远走不到 resumePendingGoals，pending 永久挂着。
      clearSubagentOwnedGoals(goalLedger, process.pid);
      const retryable = goalRetryableCount();
      if (retryable === 0) return 0; // 没有待续目标：零成本，不试探服务
      try {
        const gsvc = getService('goals');
        const goalsReady = Boolean(gsvc) && typeof gsvc.get === 'function' && typeof gsvc.resume === 'function';
        const controller = getService('sessionController');
        const resolveReady = Boolean(controller) && typeof controller.resolveAgent === 'function';
        if (!goalsReady || !resolveReady) {
          logGoalRetryThrottled('service-not-ready', `[api-master] 目标续轮：服务尚未就绪（${!goalsReady ? 'goals' : 'sessionController'} 未就绪；待续 ${retryable} 个目标），500ms 级快速重试中（同原因每分钟至多一行）`);
          return retryable;
        }
        const gres = await resumePendingGoals({ ledger: goalLedger, goals: gsvc, resolveAgent: resolveAgentForKick, pid: process.pid });
        if (gres.resumed) console.info(`[api-master] 目标续轮：${gres.resumed} 个 active 目标已重新武装${gres.failed ? `，${gres.failed} 个待重试` : ''}${gres.exhausted ? `，${gres.exhausted} 个已耗尽` : ''}`);
        for (const f of gres.failures ?? []) {
          logGoalRetryThrottled(`failed:${f.reason}`, `[api-master] 目标续轮：会话 ${f.sessionId} 待重试（${f.reason}），继续重试（同原因每分钟至多一行）`);
        }
        return goalRetryableCount();
      } catch (err) {
        const msg = String(err?.message ?? err).slice(0, 120);
        logGoalRetryThrottled(`exception:${msg}`, `[api-master] 目标续轮整批异常（不阻断其它恢复）：${msg}`);
        return goalRetryableCount();
      }
    },
  });
  goalKickScheduler.start();

  const kickScheduler = createKickScheduler({
    run: async (attempt) => {
      let unresolved = [];
      try {
        installPresetFallbackOnce();
        // 冷恢复预设兜底：传宿主 sessionPersistence（写句柄把预设
        // 缺失或损坏的子会话换成缺省预设）与 agentPresets（登记表）取用器——运行时现取 ctx.get，不写进 inject。
        // resumeGoal：主会话残留点火后重新武装该会话 active 目标（与 recoverInterruptedComms 的 deps.resumeGoal 同形）。
        const r = await kickRecoveredSessions({ resolveAgent: resolveAgentForKick, promptSubagent: promptSubagentForKick, resumeGoal: resumeGoalForRecovery, resolveTimeoutMs: RESOLVE_TIMEOUT_MS, readSessionHeader: readSessionHeaderForKick, sessionPersistence: () => getService('sessionPersistence'), agentPresets: () => getService(AGENT_PRESETS_SERVICE) });
        unresolved = r?.unresolved ?? [];
        if (r?.kicked?.length || r?.resumed?.length) console.info(`[api-master] 启动点火：会话 ${r.kicked.length} 个点火，子代理 ${r.resumed.length} 个冷恢复${unresolved.length ? `，${unresolved.length} 个待重试` : ''}`);
      } catch (err) {
        console.warn(`[api-master] 启动点火第 ${attempt} 次整批失败（sessionController 未就绪？）：${String(err?.message ?? err).slice(0, 120)}`);
      }
      return unresolved.length;
    },
  });
  kickScheduler.start();
  installExitHooks(LEDGER_FILE);

  const dispose = () => {
    closeRoute();
    hookAttachment?.dispose?.();
    setResumeGoalForInjection(null);
    kickScheduler.stop();
    goalKickScheduler.stop();
    try { goalLedgerOff?.(); } catch { /* 事件总线已随 fiber 卸载 */ }
    if (presetFallbackTimer !== null) { clearInterval(presetFallbackTimer); presetFallbackTimer = null; }
    try { presetFallbackRestore?.(); } catch { /* 宿主服务已随进程卸载 */ }
    presetFallbackRestore = null;
    if (typeof adaptersUpdatedOff === 'function') {
      try { adaptersUpdatedOff(); } catch { /* 事件总线已随 fiber 卸载 */ }
    }
    adaptersUpdatedOff = null;
  };
  try {
    if (typeof ctx?.effect === 'function') ctx.effect(() => dispose);
    else if (typeof ctx?.on === 'function') ctx.on('dispose', dispose);
  } catch { /* 清理注册失败不影响主体 */ }

  return { store, modelPoolStore, presetTaskMapStore, gate, handler, hook, config, dispose };
}

/** 文件 schema 版本（与 lib/pool.mjs 同源导出，供测试与文档引用）。 */
export { SCHEMA_VERSION };
/** 模型池 schema 版本与宿主命名空间常量（测试/文档引用）。 */
export {
  MODEL_POOL_VERSION,
  DEFAULT_MODEL_POOL_PATH,
  DEFAULT_PRESET_TASK_MAP_PATH,
  SUBAGENT_MODEL_SELECTION_NS,
  POOL_KINDS,
  TASK_KINDS,
} from './model-pool.mjs';
export {
  validateModelPool,
  validateTimeWindow,
  isSwitchActive,
  computeCandidates,
  exportAllowedModels,
  importAllowedModels,
  normalizeModelPool,
  readAllowedModelsFromProfileYml,
  resolveProfileYml,
  validatePresetTaskMap,
  normalizePresetTaskMap,
} from './model-pool.mjs';
export { createModelPoolStore, createPresetTaskMapStore } from './model-pool.mjs';
/** 钩子适配层。 */
export { createHookAdapter, RETRY_PURPOSE, KILLSWITCH_KEY } from './adapter/plugin-shell.mjs';
export { core as hookCore } from './adapter/plugin-shell.mjs';
