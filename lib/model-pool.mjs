/**
 * lib/model-pool.mjs — 「模型池设置」全局配置的存储层（api-master 第二阶段：模型池面板）
 *
 * 用户裁决（2026-11-30 需求变更）：全局开关表（apiSwitches）是唯一权威，按 provider 一条；
 * 三个任务池（逻辑/普通/多模态）只保留顺序与纳管，行内不再存 enabled/window。
 *
 * schema 定稿：
 *   {
 *     version: 1,
 *     apiSwitches: [{ provider: string, enabled: boolean, window: "HH:MM-HH:MM" | null }],  // 每 provider 至多一条
 *     pools: { logic: [{provider, model}], normal: [{provider, model}], multimodal: [{provider, model}] }, // 有序
 *     updatedAt: number
 *   }
 *
 * 判定语义（写进 README）：最终可用 = 任务池顺序 ∩ 会话池 ∩ (apiSwitches.enabled && 时段内)。
 * 关一个 API 只需在总开关表关闭，三个池同时失效（防分支太多漏关开导致偷跑）。
 *
 * 持久化模式照 lib/pool.mjs：单文件、写临时文件＋rename 原子替换、进程内内存缓存、
 * 写前重读合并（本文件为全局单槽，无跨会话合并需求，仍保留 read-modify-write 形态）。
 */

import nodeFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { bumpConfig } from './config-signal.mjs';

/** 存储文件默认路径（全局单槽，与 per-session 的 api_master_pools.json 分离）。 */
export const DEFAULT_MODEL_POOL_PATH = path.join(os.homedir(), '.dsh_rule_api_master_model_pools.json');
/** 文件 schema 版本（顶层 version 字段）。 */
export const MODEL_POOL_VERSION = 1;
/** 三类任务池的键（顺序即面板纵向三节顺序）。 */
export const POOL_KINDS = Object.freeze(['logic', 'normal', 'multimodal']);
/** 宿主子代理模型选择命名空间（dsh-tool-subagent/lib/model-selection-settings.js:119，双向同步目标）。 */
export const SUBAGENT_MODEL_SELECTION_NS = 'subagent-model-selection-settings';
/** 时间窗字面量解析（宽松）："HH:MM-HH:MM"（允许 HH 或 H、MM 或 M，冒号分隔；写入前统一补零）。 */
const TIME_WINDOW_RE = /^(\d{1,2}):(\d{1,2})[-\u2013](\d{1,2}):(\d{1,2})$/;

/** 空模型池默认值（get 未配置时返回，结构恒定）。 */
export function emptyModelPool() {
  return { apiSwitches: [], pools: { logic: [], normal: [], multimodal: [] } };
}

/**
 * 校验单个时间窗字符串。合法返回 { ok:true, value: 归一后 "HH:MM-HH:MM"|null }；
 * 非法返回 { ok:false, errors }。空串/缺省归一为 null（留空＝全天，用户裁决）。
 *
 * 归一规则：H 单/双位统一补零成 "HH:MM"；连字符兼容 "–"。
 * @param {string|null|undefined} value
 */
export function validateTimeWindow(value) {
  if (value === null || value === undefined || value === '') return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, errors: ['window must be a "HH:MM-HH:MM" string or null/empty'] };
  const m = TIME_WINDOW_RE.exec(value.trim());
  if (!m) return { ok: false, errors: [`invalid time window: ${value}（应为 "HH:MM-HH:MM"，留空＝全天）`] };
  const startH = Number(m[1]);
  const startM = Number(m[2]);
  const endH = Number(m[3]);
  const endM = Number(m[4]);
  if (startH > 23 || startM > 59 || endH > 23 || endM > 59) {
    return { ok: false, errors: [`time window out of range: ${value}（HH 0-23、MM 0-59）`] };
  }
  const pad = (n) => String(n).padStart(2, '0');
  return { ok: true, value: `${pad(startH)}:${pad(startM)}-${pad(endH)}:${pad(endM)}` };
}

/**
 * 时段窗判定（api-master 阶段 2 第一项，用户裁决 apiSwitches 时段语义；请求路径专用，永不抛错）。
 *
 * 语义：
 *   · window 为 null / undefined / 空白 → 全天 `{ within:true, reason:'all-day' }`；
 *   · 格式 "HH:MM-HH:MM"（兼容 "–"），起点含、终点不含；支持跨零点（如 "22:00-08:00"：22:00 起至次日 08:00 前）；
 *   · 起止相等（如 "09:00-09:00"）沿用既有口径＝全天（字面歧义按全天，与 isSwitchActive 历史行为一致）；
 *   · 非法格式（含非字符串）→ 视为不可用 `{ within:false, reason:'invalid-window', error }`——
 *     2026-11-30 修订：旧实现「异常形态宽容放行」会在存储层校验被绕过时放行一个用户没配过的时段，
 *     与「防偷跑」裁决相悖，改为不可用；
 *   · now 形态：Date → 本地时分；整数 → 当日分钟 [0,1439]；null/undefined → 当前本地时间；
 *     其他（NaN、字符串、越界数、Invalid Date）→ `{ within:false, reason:'invalid-now', error }`（不可用，不猜）。
 *
 * @param {string|null|undefined} window
 * @param {Date|number|null} [now]
 * @returns {{ within: boolean, reason: 'all-day'|'inside'|'outside'|'invalid-window'|'invalid-now', error?: string }}
 */
export function isWithinWindow(window, now = null) {
  if (window === null || window === undefined || (typeof window === 'string' && window.trim() === '')) {
    return { within: true, reason: 'all-day' };
  }
  const check = validateTimeWindow(window);
  if (!check.ok) return { within: false, reason: 'invalid-window', error: check.errors.join('; ') };
  let minute;
  if (now === null || now === undefined) {
    const d = new Date();
    minute = d.getHours() * 60 + d.getMinutes();
  } else if (now instanceof Date) {
    if (Number.isNaN(now.getTime())) return { within: false, reason: 'invalid-now', error: 'Invalid Date' };
    minute = now.getHours() * 60 + now.getMinutes();
  } else if (typeof now === 'number' && Number.isInteger(now) && now >= 0 && now < 1440) {
    minute = now;
  } else {
    return { within: false, reason: 'invalid-now', error: `now must be a Date or an integer minute-of-day [0,1439], got ${typeof now}` };
  }
  const m = TIME_WINDOW_RE.exec(check.value); // check.value 已归一为 "HH:MM-HH:MM"，必命中
  const start = Number(m[1]) * 60 + Number(m[2]);
  const end = Number(m[3]) * 60 + Number(m[4]);
  if (start === end) return { within: true, reason: 'all-day' };
  const inside = start < end ? minute >= start && minute < end : minute >= start || minute < end;
  return { within: inside, reason: inside ? 'inside' : 'outside' };
}

/** 判某 provider 的总开关是否生效（enabled 且时段窗覆盖 now）。
 *  时段逻辑全部委托 isWithinWindow；nowMinute 非整数时沿用历史口径取当前本地时间。
 *  @param {{provider:string, enabled:boolean, window:string|null}} sw
 *  @param {number} nowMinute 当日分钟 [0,1439)；缺省当前本地时间。 */
export function isSwitchActive(sw, nowMinute = null) {
  if (!sw || sw.enabled !== true) return false;
  return isWithinWindow(sw.window, Number.isInteger(nowMinute) ? nowMinute : null).within;
}

/**
 * 校验整个模型池配置。非法返回 { ok:false, errors }；合法 true。
 * 规则（用户裁决 schema 定稿）：
 *   - apiSwitches 必须数组；元素对象、provider 非空字符串、enabled 布尔、window 合法或 null；
 *     provider 不得重复（唯一权威，只允许一条/ provider）；
 *   - pools 必须含且只含三类键（logic/normal/multimodal），各自为数组；元素对象、
 *     provider/model 均为非空字符串；同一池内 (provider, model) 复合键不得重复
 *     （与宿主 assertAllowedModelRoutes 同口径，model-selection-settings.js:25-39）；
 *   - 未知字段忽略（向前兼容）；updatedAt 由服务端盖戳。
 */
export function validateModelPool(data) {
  const errors = [];
  const fail = (message) => errors.push(message);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, errors: ['model pool must be an object'] };
  }
  if (!Array.isArray(data.apiSwitches)) {
    fail('apiSwitches must be an array');
  } else {
    const seen = new Set();
    for (const [index, sw] of data.apiSwitches.entries()) {
      if (!sw || typeof sw !== 'object' || Array.isArray(sw)) {
        fail(`apiSwitches[${index}] must be an object`);
        continue;
      }
      if (typeof sw.provider !== 'string' || sw.provider.trim() === '') {
        fail(`apiSwitches[${index}].provider must be a non-empty string`);
      } else if (seen.has(sw.provider)) {
        fail(`apiSwitches[${index}].provider duplicated: ${sw.provider}`);
      } else {
        seen.add(sw.provider);
      }
      if (typeof sw.enabled !== 'boolean') {
        fail(`apiSwitches[${index}].enabled must be a boolean`);
      }
      const win = validateTimeWindow(sw.window);
      if (!win.ok) {
        fail(`apiSwitches[${index}].window: ${win.errors.join('; ')}`);
      }
    }
  }
  if (!data.pools || typeof data.pools !== 'object' || Array.isArray(data.pools)) {
    fail('pools must be an object with logic/normal/multimodal arrays');
  } else {
    for (const kind of POOL_KINDS) {
      const list = data.pools[kind];
      if (!Array.isArray(list)) {
        fail(`pools.${kind} must be an array`);
        continue;
      }
      const seen = new Set();
      for (const [index, entry] of list.entries()) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          fail(`pools.${kind}[${index}] must be an object`);
          continue;
        }
        if (typeof entry.provider !== 'string' || entry.provider.trim() === '') {
          fail(`pools.${kind}[${index}].provider must be a non-empty string`);
        }
        if (typeof entry.model !== 'string' || entry.model.trim() === '') {
          fail(`pools.${kind}[${index}].model must be a non-empty string`);
        }
        if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') {
          fail(`pools.${kind}[${index}].enabled must be a boolean when present`);
        }
        if (typeof entry.provider === 'string' && typeof entry.model === 'string') {
          const key = `${entry.provider}\u0000${entry.model}`;
          if (seen.has(key)) fail(`pools.${kind}[${index}] duplicated route: ${entry.provider}/${entry.model}`);
          seen.add(key);
        }
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * 归一一个模型池配置（写盘前调用）：apiSwitches.window 归一成 "HH:MM-HH:MM"|null，
 * pools 元素只保留 {provider, model}。返回 { ok:true, data } 或 { ok:false, errors }。
 */
export function normalizeModelPool(data) {
  const check = validateModelPool(data);
  if (!check.ok) return check;
  return {
    ok: true,
    data: {
      apiSwitches: data.apiSwitches.map((sw) => ({
        provider: sw.provider,
        enabled: sw.enabled === true,
        window: validateTimeWindow(sw.window).value,
      })),
      pools: {
        logic: data.pools.logic.map((e) => poolEntryOf(e)),
        normal: data.pools.normal.map((e) => poolEntryOf(e)),
        multimodal: data.pools.multimodal.map((e) => poolEntryOf(e)),
      },
    },
  };
}

/** 池条目归一：保留 provider/model；仅在池页取消勾选（enabled=false）时写 enabled，缺省不带该键
 *  （默认可用，保持旧存储形态不变，避免把 enabled:true 写进每个条目）。 */
export function poolEntryOf(e) {
  const out = { provider: e.provider, model: e.model };
  if (e.enabled === false) out.enabled = false;
  return out;
}

/**
 * 候选计算（用户裁决判定语义 + 关键防偷跑测试）：给定模型池与（可注入的）当前时刻，
 * 返回 [kind]: { rows: 该池按 apiSwitches 过滤后的行, excluded: {provider, reason}[] }。
 *
 * 口径（2026-12-01 用户裁决「全局池决定的是顺序和可用」；lead 裁定「空表全放行，避免新用户未登记即无候选」、
 * lead 推定「表非空时未登记的 provider 不再默认放行」、用户未反对）：
 *   · **表为空或缺省（apiSwitches 缺失或为空数组）→ 全放行**，excluded 为空；
 *   · **表非空时表外（apiSwitches 未登记）的 provider 不可用**，excluded 记 reason='unmanaged'
 *     （旧口径「开关表只约束表内已登记的 provider、表外放行」作废；与钩子侧 api-pool.mjs switchVerdictOf 同步，
 *     面板「可用性」展示必须与钩子同口径）；
 *   · 登记且 enabled && 时段内 → 保留；关闭 → 'disabled'；窗外 → 'outside-window'。
 *
 * @param {{apiSwitches:Array, pools:Object}} modelPool
 * @param {{nowMinute?: number}} [opts]
 */
export function computeCandidates(modelPool, opts = {}) {
  const mp = modelPool && typeof modelPool === 'object' ? modelPool : emptyModelPool();
  const apiSwitches = Array.isArray(mp.apiSwitches) ? mp.apiSwitches : [];
  // 空表（缺失或空数组）→ 全放行，不建映射（避免把每个 provider 都判成表外 unmanaged）。
  const switchByProvider = apiSwitches.length === 0 ? null : new Map(apiSwitches.map((sw) => [sw.provider, sw]));
  const pools = mp.pools && typeof mp.pools === 'object' ? mp.pools : {};
  const out = {};
  for (const kind of POOL_KINDS) {
    const list = Array.isArray(pools[kind]) ? pools[kind] : [];
    const rows = [];
    const excluded = [];
    for (const entry of list) {
      /** 池页未勾选：占位但不可用（用户 2026-12-02：池页勾选与总开关都勾才亮）。 */
      if (entry.enabled === false) {
        excluded.push({ provider: entry.provider, reason: 'pool-unchecked' });
        continue;
      }
      if (switchByProvider === null) {
        rows.push(entry);
        continue;
      }
      const sw = switchByProvider.get(entry.provider);
      if (sw === undefined) {
        excluded.push({ provider: entry.provider, reason: 'unmanaged' });
        continue;
      }
      if (!isSwitchActive(sw, opts?.nowMinute)) {
        excluded.push({ provider: entry.provider, reason: sw.enabled === true ? 'outside-window' : 'disabled' });
        continue;
      }
      rows.push(entry);
    }
    out[kind] = { rows, excluded };
  }
  return out;
}

/**
 * 普通任务池 → allowedModels 导出映射（双向同步写回宿主用）：
 * `[{provider, model}]` 有序（顺序即普通池顺序，对应 subagent-model-selection-settings 的 allowedModels）。
 */
export function exportAllowedModels(normalPool) {
  const list = Array.isArray(normalPool) ? normalPool : [];
  return list
    .filter((e) => e && typeof e.provider === 'string' && e.provider !== '' && typeof e.model === 'string' && e.model !== '')
    .map((e) => ({ provider: e.provider, model: e.model }));
}

/**
 * allowedModels → 普通任务池导入映射（面板加载时真源优先）。校验每项 provider/model 非空；
 * 已是 {provider, model} 形态直接收编。
 */
export function importAllowedModels(allowedModels) {
  const list = Array.isArray(allowedModels) ? allowedModels : [];
  return list
    .filter((e) => e && typeof e === 'object' && !Array.isArray(e) && typeof e.provider === 'string' && e.provider !== '' && typeof e.model === 'string' && e.model !== '')
    .map((e) => ({ provider: e.provider, model: e.model }));
}

/**
 * 读 profile 的 cordis.patch.yml 里 subagent-model-selection-settings 区块的 allowedModels
 * （后端代理落点：宿主 settings 服务缺席时面板加载仍可读真值）。
 * 解析逻辑与钩子侧 lib/adapter/hook-core.mjs getAllowedApis 同源（合并阶段 2 ⑤：钩子直接调用本函数，不再各存一份）。
 * @param {string} profileYmlPath
 * @param {object} [fs]
 * @returns {Array<{provider:string, model:string}>}
 */
export function readAllowedModelsFromProfileYml(profileYmlPath, fs = nodeFs) {
  let lines;
  try {
    lines = fs.readFileSync(profileYmlPath, 'utf8').split(/\r?\n/);
  } catch {
    return [];
  }
  const allowed = [];
  let inBlock = false;
  let pending = null;
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    const sec = line.match(/^- id:\s*(\S+)/);
    if (sec) {
      inBlock = sec[1] === SUBAGENT_MODEL_SELECTION_NS;
      pending = null;
      continue;
    }
    if (!inBlock) continue;
    const p = line.match(/^\s*-\s*provider:\s*(\S+)/);
    if (p) { pending = { provider: p[1] }; continue; }
    const m = line.match(/^\s*model:\s*(\S+)/);
    if (m && pending) { pending.model = m[1]; allowed.push(pending); pending = null; }
  }
  return allowed;
}

/** 解析活动 profile 的 cordis.patch.yml 路径（DST_HOME/profile 两级都认：testkit 隔离家园 DSH_HOME 优先）。 */
export function resolveProfileYml(env = process.env) {
  const byEnv = env.DSH_PROFILE || env.DSH_ACTIVE_PROFILE || 'web';
  const home = typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim() !== ''
    ? path.resolve(env.DSH_HOME)
    : os.homedir();
  return path.join(home, '.dsh', 'profiles', byEnv, 'cordis.patch.yml');
}

// —— presetTaskMap（合并 A 方案新增，用户裁决 2：逻辑型任务按 agentPreset 映射；2026-12-01 扩为「身份标识 → 池」映射） ——
// 独立小存储：{ version: 1, presetTaskMap: { "<身份标识>": "logic"|"normal"|"multimodal" } }。
// 文件默认 ~/.dsh_rule_api_master_preset_task_map.json；同款原子写＋内存缓存。未命中标识由钩子侧落普通池。
// 键＝身份标识（api-pool.mjs identityKeyOf）：preset 名为主，团队角色名覆盖。

/** presetTaskMap 存储文件默认路径。 */
export const DEFAULT_PRESET_TASK_MAP_PATH = path.join(os.homedir(), '.dsh_rule_api_master_preset_task_map.json');
/** 任务类型枚举（与 POOL_KINDS 同源）。 */
export const TASK_KINDS = Object.freeze(['logic', 'normal', 'multimodal']);
/** presetTaskMap schema 版本。 */
export const PRESET_TASK_MAP_VERSION = 1;

/**
 * 预填默认映射：存储文件不存在时 createPresetTaskMapStore 的初始值（文件存在时不覆盖、不合并用户数据）。
 * 键是 preset 名或团队角色名（角色名覆盖优先，见 api-pool.mjs identityKeyOf）。分类依据用户 2026-12-01 原话：
 * 「读写这类基础任务，就用普通，涉及到生成多模态产品或者识图，就用多模态，如果涉及到逻辑推导，比如审查，分析，规划，
 * 以及守护类（如目录守护，模块守护，系统守护，长任务守护）就用逻辑」。
 * 这些英文键是依据上述口述分类的预填，实际 preset 名需用户在面板里改。
 */
export const DEFAULT_PRESET_TASK_MAP = Object.freeze({
  review: 'logic', audit: 'logic', analysis: 'logic', planning: 'logic',
  'guard-directory': 'logic', 'guard-module': 'logic', 'guard-system': 'logic', 'guard-long-task': 'logic',
  reader: 'normal', writer: 'normal', 'file-io': 'normal',
  vision: 'multimodal', multimodal: 'multimodal',
});

/**
 * 校验 presetTaskMap：对象；键为非空字符串（agentPreset 名）；值为 TASK_KINDS 之一。
 * @returns {{ok: boolean, errors: string[]}}
 */
export function validatePresetTaskMap(map) {
  const errors = [];
  if (!map || typeof map !== 'object' || Array.isArray(map)) return { ok: false, errors: ['presetTaskMap must be an object'] };
  for (const [preset, kind] of Object.entries(map)) {
    if (typeof preset !== 'string' || preset.trim() === '') errors.push('presetTaskMap key must be a non-empty string');
    if (!TASK_KINDS.includes(kind)) errors.push(`presetTaskMap[${preset}] must be one of ${TASK_KINDS.join('/')}`);
  }
  return { ok: errors.length === 0, errors };
}

/** 归一：只保留合法键值（trim 键）。 */
export function normalizePresetTaskMap(map) {
  const check = validatePresetTaskMap(map);
  if (!check.ok) return check;
  const out = {};
  for (const [preset, kind] of Object.entries(map)) out[preset.trim()] = kind;
  return { ok: true, data: out };
}

/**
 * 创建 presetTaskMap 存储实例（内存缓存＋原子落盘；照 createModelPoolStore 形态）。
 * 初始值（用户裁决 2026-12-01）：存储文件不存在（或不可读/非法 JSON）→ 预填 DEFAULT_PRESET_TASK_MAP；
 * 文件存在 → 只认文件里的用户数据（presetTaskMap 缺失或非法 → {}），不与默认值合并、不覆盖。
 * @returns {{ statePath, get, set, load, snapshot }}
 */
export function createPresetTaskMapStore({ statePath = DEFAULT_PRESET_TASK_MAP_PATH, fs = nodeFs, onError = null } = {}) {
  let data = { ...DEFAULT_PRESET_TASK_MAP };
  const report = (message) => { if (typeof onError === 'function') { try { onError(message); } catch { /* 静默 */ } } };
  const readFile = () => {
    let text;
    try { text = fs.readFileSync(statePath, 'utf8'); } catch { return null; }
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch { return null; }
  };
  const load = () => {
    const parsed = readFile();
    // 文件不存在/不可读/非法 → 预填默认映射；文件存在 → 只认用户数据（缺失或非法 → {}），不与默认值合并
    data = parsed === null ? { ...DEFAULT_PRESET_TASK_MAP } : {};
    if (parsed && parsed.presetTaskMap && typeof parsed.presetTaskMap === 'object') {
      const { ok, data: norm } = normalizePresetTaskMap(parsed.presetTaskMap);
      if (ok) data = norm;
    }
    return data;
  };
  const persist = (next) => {
    const body = { version: PRESET_TASK_MAP_VERSION, presetTaskMap: next };
    const tmp = `${statePath}.tmp-${process.pid}-${randomUUID()}`;
    const dir = path.dirname(statePath);
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* 交给后续写报错 */ }
    fs.writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, 'utf8');
    try { fs.renameSync(tmp, statePath); } catch (error) { try { fs.unlinkSync(tmp); } catch { /* 清理失败不放大 */ } throw error; }
  };
  let writeChain = Promise.resolve();
  const serializedWrite = (mutate) => {
    const run = async () => {
      const disk = readFile();
      const base = disk && disk.presetTaskMap && typeof disk.presetTaskMap === 'object' ? disk.presetTaskMap : {};
      const next = mutate(base);
      if (next === null) return null;
      persist(next);
      data = next;
      return next;
    };
    writeChain = writeChain.then(run, run);
    return writeChain;
  };
  load();
  return {
    statePath,
    /** 读映射（内存缓存；文件不存在时为预填默认映射 DEFAULT_PRESET_TASK_MAP 的拷贝；文件存在且未配置 → {}）。 */
    get() { return { ...data }; },
    /** 整表覆盖写（幂等）。校验失败 → { ok:false, errors } 不落盘。写成功后 bump 配置信号（在跑等待循环立即醒）。 */
    async set(map) {
      const norm = normalizePresetTaskMap(map);
      if (!norm.ok) return { ok: false, errors: norm.errors };
      const next = await serializedWrite(() => norm.data);
      bumpConfig('presetTaskMap');
      return { ok: true, data: next };
    },
    load,
    snapshot() { return { ...data }; },
  };
}

/**
 * 创建模型池存储实例（内存缓存 + 原子落盘）。
 *
 * @param {object} [options]
 * @param {string} [options.statePath] 状态文件路径。
 * @param {object} [options.fs] 文件系统实现（默认 node:fs；测试替身）。
 * @param {(message: string) => void} [options.onError] 回载失败日志。
 * @param {typeof console.log} [options.onDebug] 启动横幅出口（默认 console.log）。
 * @returns {{ get, set, load, snapshot, statePath }}
 */
export function createModelPoolStore({ statePath = DEFAULT_MODEL_POOL_PATH, fs = nodeFs, onError = null, onDebug = console?.log?.bind?.(console) ?? null } = {}) {
  /** 内存单槽。 */
  let data = null;

  const report = (message) => {
    if (typeof onError === 'function') {
      try { onError(message); } catch { /* 日志失败不影响主流程 */ }
    }
  };

  const readFile = () => {
    let text;
    try {
      text = fs.readFileSync(statePath, 'utf8');
    } catch {
      return null;
    }
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      return parsed;
    } catch {
      return null;
    }
  };

  /** 从盘回载：非法/损坏 → 推进默认空值（报错日志，不崩）。 */
  const load = () => {
    const parsed = readFile();
    data = null;
    if (parsed && parsed.modelPool && typeof parsed.modelPool === 'object') {
      const { ok } = validateModelPool(parsed.modelPool);
      if (ok) data = parsed.modelPool;
    }
    if (parsed === null) {
      try {
        fs.statSync(statePath);
        report(`api-master: 模型池状态文件存在但不可解析，按空配置处理（${statePath}）`);
      } catch { /* 不存在属首存，不报 */ }
    }
    return data;
  };

  const persist = (next) => {
    const body = { version: MODEL_POOL_VERSION, modelPool: next };
    const tmp = `${statePath}.tmp-${process.pid}-${randomUUID()}`;
    const dir = path.dirname(statePath);
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* 交给后续写报错 */ }
    fs.writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, 'utf8');
    try {
      fs.renameSync(tmp, statePath);
    } catch (error) {
      try { fs.unlinkSync(tmp); } catch { /* 清理失败不放大 */ }
      throw error;
    }
  };

  let writeChain = Promise.resolve();
  const serializedWrite = (mutate) => {
    const run = async () => {
      const disk = readFile();
      const base = disk && disk.modelPool && typeof disk.modelPool === 'object' ? disk.modelPool : null;
      const next = mutate(base);
      if (next === null) return null;
      persist(next);
      data = next;
      return next;
    };
    writeChain = writeChain.then(run, run);
    return writeChain;
  };

  load();

  try {
    let exists = false;
    try { exists = fs.statSync(statePath) !== undefined; } catch { exists = false; }
    if (typeof onDebug === 'function') onDebug(`[api-master] model-pool state=${statePath} exists=${exists}`);
  } catch { /* 横幅失败不影响存储 */ }

  return {
    statePath,
    /** 读全局模型池（内存缓存，未配置返回 null——前端走空默认）。 */
    get() {
      return data;
    },
    /**
     * set：整配置覆盖写（全局单槽，幂等）。schema 校验失败 → { ok:false, errors } 不落盘；
     * 成功 → { ok:true, data }（data 为落盘后的配置，updatedAt 由本层盖戳）。
     */
    async set(next) {
      const norm = normalizeModelPool(next);
      if (!norm.ok) return { ok: false, errors: norm.errors };
      const withStamp = await serializedWrite((base) => ({ ...norm.data, updatedAt: Date.now() }));
      bumpConfig('modelPool');
      return { ok: true, data: withStamp };
    },
    /** 回载（插件重启/测试用）。 */
    load,
    /** 只读快照（测试断言用）。 */
    snapshot() {
      return data;
    },
  };
}
