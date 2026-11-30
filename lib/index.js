/**
 * lib/index.js — api-master 第一阶段服务端入口（按会话存储 API 权限池）
 *
 * 设计依据：reports/PER_SESSION_API_POOL_DESIGN.md（2026-11-24 定稿）＋任务书（用户裁决逐条）。
 *   - HTTP 端点 `POST /api/api-master/api`，body `{method, params}`，四方法（设计稿 §2 三法＋
 *     pool.clear）：pool.get / pool.set / providers.list / pool.clear；
 *   - 存储见 lib/pool.mjs（单文件按 sessionId 分槽＋原子写＋内存 map）；
 *   - providers.list 走宿主 llm 服务（ctx.get('llm').listProviders() 为主，join
 *     listConfigurableProviders()，设计稿 §3）；
 *   - 生效口径（设计稿 §5）：保存＝仅落盘＋插件内存生效，不影响任何请求路由——本阶段不接路由。
 *
 * inject 口径（照 super-manager 修好后的形态，HOOKSMANAGER_BOOT_FAILURE.md §5 教训）：
 *   顶层 inject=[]（空数组）——激活不前置等待任何宿主服务，不会因宿主启动序阻塞成
 *   「1 entry did not activate」。connection 走 apply 内延迟注入（ctx.inject(['connection'], …)）；
 *   llm 服务同理不前置声明——providers.list 调用时以 ctx.get('llm') 实时解析（cordis get 口径：
 *   未提供返回 undefined、不抛 without inject），llm 未就位时返回空清单，就位后同一端点即返回
 *   全量（无状态迁移）。
 *
 * 杀开关（任务书 §7；rev-067 热加载型插件必带紧急停用开关）：
 *   env `API_MASTER_DISABLE` === '1'，或标志文件（默认 ~/.dsh/api-master.disabled）存在 →
 *   端点全部方法 403 {ok:false,error:'api-master disabled'}，零副作用（不读不写存储、不碰 llm）。
 */

import nodeFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createPoolStore, DEFAULT_STATE_PATH, SCHEMA_VERSION } from './pool.mjs';

/** 插件名（cordis fiber 标识）。 */
export const name = 'api-master';
/** 激活前置依赖：空数组——不阻塞宿主启动序（见文件头 inject 口径）。 */
export const inject = [];
/** HTTP 端点路径（客户端面板按此调用）。以 /api/ 开头是宿主围栏对精确 fetch 路由的硬要求
 *  （先例 PLUGTEST_RUN1 §④：无前缀路径注册即抛 invalid exact Fetch route 被吞成 warn，全程 404）。 */
export const API_PATH = '/api/api-master/api';
/** 杀开关环境变量名（非空白即停用）。 */
export const DISABLE_ENV = 'API_MASTER_DISABLE';
/** 杀开关标志文件默认路径。 */
export const DEFAULT_DISABLE_MARKER = path.join(os.homedir(), '.dsh', 'api-master.disabled');

/**
 * 杀开关判定（导出供测试直调）：env `API_MASTER_DISABLE` === '1'（与任务书字面及
 * super-manager gate.js:88 的 DSH_HOOKS_DISABLE 精确口径一致）或标志文件存在即停用。
 * 每次实时 stat（本端点调用量＝面板打开频度，量级极低，无需 TTL 缓存）。
 * stat 异常按不存在处理。
 */
export function createKillswitch({ env = process.env, markerPath = DEFAULT_DISABLE_MARKER, fs = nodeFs } = {}) {
  return {
    isDisabled() {
      if (env?.[DISABLE_ENV] === '1') return true;
      try {
        fs.statSync(markerPath);
        return true;
      } catch {
        return false;
      }
    },
    markerPath,
  };
}

/**
 * 归一 config。
 *   - statePath：存储文件路径（默认 ~/.dsh_rule_api_master_pools.json，设计稿 §1）；
 *   - home / env / fs：杀开关与存储的参数注入（测试用临时目录）；
 *   - disableMarkerPath：杀开关标志文件路径；
 *   - includeConfigurable：调试开关（默认 false）——为 true 时 providers.list 才把
 *     listConfigurableProviders 的「已声明但未注册凭据」目录并入（用户裁决：默认只展示
 *     已注册 API，44 个未配置项不得进面板）。
 */
export function normalizeConfig(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const home = typeof r.home === 'string' && r.home.trim() !== '' ? r.home.trim() : os.homedir();
  return {
    home,
    env: r.env && typeof r.env === 'object' ? r.env : process.env,
    fs: r.fs && typeof r.fs.writeFileSync === 'function' && typeof r.fs.statSync === 'function' ? r.fs : nodeFs,
    statePath: typeof r.statePath === 'string' && r.statePath.trim() !== '' ? path.resolve(r.statePath.trim()) : DEFAULT_STATE_PATH,
    disableMarkerPath: typeof r.disableMarkerPath === 'string' && r.disableMarkerPath.trim() !== ''
      ? path.resolve(r.disableMarkerPath.trim())
      : path.join(home, '.dsh', 'api-master.disabled'),
    includeConfigurable: r.includeConfigurable === true,
  };
}

/**
 * providers.list 数据装配（设计稿 §3，用户裁决 2026-11-30 修订）：
 *   - 默认只返回**已注册路由**（listProviders 的返回＝有注册 adapter 的 provider，即已配置
 *     凭据/可用的 API）。listConfigurableProviders 的目录只声明「可配置」并不代表可用，
 *     默认不并入——这是 44 行未注册项混入面板的根因；
 *   - `includeConfigurable: true` 为调试开关（默认关闭）：仅此模式才把可配置目录并入，
 *     条目按 provider id 去重，active 以 listProviders 为准；
 *   - llm 服务缺席/任一方法异常 → 对应侧按空清单处理（面板显示空态），不抛错。
 * 返回 [{ id, name, active, configurable }]，以 provider id 为键去重。
 *
 * @param {object|undefined} llm 宿主 llm 服务（ctx.get('llm')）
 * @param {{includeConfigurable?: boolean}} [options] 默认只含已注册路由
 */
export function collectProviders(llm, options = {}) {
  const includeConfigurable = options?.includeConfigurable === true;
  const rows = new Map();
  const put = (row) => {
    const existing = rows.get(row.id);
    if (existing) {
      if (row.active === true) existing.active = true;
      if (row.configurable === true) existing.configurable = true;
    } else {
      rows.set(row.id, row);
    }
  };
  if (llm && typeof llm.listProviders === 'function') {
    try {
      const active = llm.listProviders();
      for (const provider of Array.isArray(active) ? active : []) {
        if (!provider || typeof provider.id !== 'string' || provider.id === '') continue;
        put({ id: provider.id, name: typeof provider.name === 'string' && provider.name !== '' ? provider.name : provider.id, active: true, configurable: false });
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
          active: false,
          configurable: true,
        });
      }
    } catch { /* 单侧失败不挡另一侧 */ }
  }
  return [...rows.values()];
}

/**
 * 创建 HTTP handler（导出供测试直接调用，不启宿主）。
 *
 * @param {object} deps
 * @param {object} deps.store createPoolStore 产物（get/set/clear）
 * @param {object} deps.gate createKillswitch 产物（isDisabled）
 * @param {(name: string) => object|undefined} [deps.getService] 服务解析（生产=ctx.get，测试=mock；
 *   providers.list 用它取 llm 服务）
 * @param {boolean} [deps.includeConfigurable=false] 调试开关：是否并入可配置目录（默认否）
 * @returns {(request: Request) => Promise<Response>}
 */
export function createApiHandler({ store, gate, getService, includeConfigurable = false } = {}) {
  const reply = (body, status) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

  const invalid = (message) => {
    const error = new Error(message);
    error.httpStatus = 400;
    return error;
  };

  const methods = Object.freeze({
    /** 面板打开时拉取；未配置返回 null，前端走默认值（设计稿 §2）。 */
    async 'pool.get'(params) {
      if (typeof params.sessionId !== 'string' || params.sessionId.trim() === '') {
        throw invalid('sessionId must be a non-empty string');
      }
      return store.get(params.sessionId);
    },
    /** 整槽覆盖写（幂等）；schema 校验失败 400 不落盘（设计稿 §2）。 */
    async 'pool.set'(params) {
      if (typeof params.sessionId !== 'string' || params.sessionId.trim() === '') {
        throw invalid('sessionId must be a non-empty string');
      }
      const result = await store.set(params.sessionId, params.pool);
      if (!result.ok) throw invalid(`invalid pool: ${result.errors.join('; ')}`);
      return { saved: true, sessionId: params.sessionId, updatedAt: result.pool.updatedAt };
    },
    /** 可勾选 API 清单（设计稿 §2/§3）。默认只含已注册路由；llm 未就位返回空数组。 */
    async 'providers.list'() {
      let llm;
      try { llm = getService?.('llm'); } catch { llm = undefined; }
      return collectProviders(llm, { includeConfigurable });
    },
    /** 删除单会话槽位（设计稿 §2：不做全局清空；幂等）。 */
    async 'pool.clear'(params) {
      if (typeof params.sessionId !== 'string' || params.sessionId.trim() === '') {
        throw invalid('sessionId must be a non-empty string');
      }
      const result = await store.clear(params.sessionId);
      if (!result.ok) throw invalid(`clear failed: ${result.errors.join('; ')}`);
      return { cleared: true, sessionId: params.sessionId, existed: result.existed === true };
    },
  });

  return async function handler(request) {
    try {
      // 杀开关最先：命中即 403，零副作用（不读不写存储、不解析 llm）
      if (gate?.isDisabled?.() === true) {
        return reply({ ok: false, error: 'api-master disabled (killswitch active)' }, 403);
      }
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

/** 在给定 scope 上解析 connection（get 与属性访问各自防护，异常按缺席归一——照 super-manager
 *  修好后的形态：旧版 `scope?.get?.('connection') ?? scope?.connection` 的属性访问在未声明
 *  inject 时代理陷阱必抛，被吞后延迟注入分支永不触发、路由 404）。 */
function resolveConnection(scope) {
  let connection;
  try { connection = scope?.get?.('connection'); } catch { connection = undefined; }
  if (connection === undefined || connection === null) {
    try { connection = scope?.connection; } catch { return undefined; }
  }
  return connection;
}

/**
 * 插件入口。
 *
 * @param {object} ctx cordis 上下文（connection 可选；llm 不注入声明、调用时动态 get）
 * @param {object} [rawConfig] 见 normalizeConfig
 * @returns {{store, gate, handler, config, dispose}}
 */
export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig);
  const gate = createKillswitch({ env: config.env, markerPath: config.disableMarkerPath, fs: config.fs });
  const store = createPoolStore({
    statePath: config.statePath,
    fs: config.fs,
    onError: (message) => warn(ctx, message),
  });
  const getService = (serviceName) => {
    try { return ctx?.get?.(serviceName); } catch { return undefined; }
  };
  const handler = createApiHandler({ store, gate, getService, includeConfigurable: config.includeConfigurable });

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

  const dispose = () => {
    closeRoute();
  };
  try {
    if (typeof ctx?.effect === 'function') ctx.effect(() => dispose);
    else if (typeof ctx?.on === 'function') ctx.on('dispose', dispose);
  } catch { /* 清理注册失败不影响主体 */ }

  return { store, gate, handler, config, dispose };
}

/** 文件 schema 版本（与 lib/pool.mjs 同源导出，供测试与文档引用）。 */
export { SCHEMA_VERSION };
