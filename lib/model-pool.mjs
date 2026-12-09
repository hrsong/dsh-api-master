/**
 * dsh-api-master — DSH 宿主插件：全局模型池 + 每对话 API 权限池 + LLM 请求前置钩子
 *
 * Copyright (c) 2026 hrsong
 * SPDX-License-Identifier: MIT
 * License text: see LICENSE in the package root.
 */
/**
 * lib/model-pool.mjs — 「模型池设置」全局配置的存储层（api-master 第二阶段：模型池面板）
 *
 * 设计决定（2026-11-30 需求变更）：全局开关表（apiSwitches）是唯一权威，按 provider 一条；
 * 三个任务池（逻辑/普通/多模态）只保留顺序与纳管，行内不再存 enabled/window。
 *
 * schema 定稿：
 *   {
 *     version: 1,
 *     apiSwitches: [{ provider: string, enabled: boolean, disabledWindows: ["HH:MM-HH:MM", ...], apis?: [{model, inherit, enabled?, disabledWindows?}] }],
 *                  // 每 provider 至多一条；apis 缺省/空数组＝该 provider 下所有 model 全 inherit（设计决定 2026-12-02 两层结构）
 *     pools: { logic: [{provider, model}], normal: [{provider, model}], multimodal: [{provider, model}] }, // 有序
 *     silentNotices?: boolean,   // 静默重试提示（2026-12-08 新增可选键；用户裁决同日「改为默认开启」）：
 *                                // 缺省/缺键/null＝true＝静默（重试过程播报不进对话界面）；显式 false＝播报。
 *                                // 落键策略：只在显式 false 时落 silentNotices:false（显式关闭要跨升级持久），
 *                                // 显式 true/缺省不落键（键缺席＝缺省开）。schema 版本不变，旧文件无此键＝静默。
 *     updatedAt: number
 *   }
 *
 * 时段字段（设计决定 2026-12-02：时间条＋成对滑块，「可能有多个时段」）：
 *   · 新字段 `disabledWindows`＝**禁用段列表**（空数组/缺省＝全天可用），每段 "HH:MM-HH:MM"，起点含终点不含，
 *     允许 start>end 表示跨零点（"22:00-06:00"＝22:00 起至次日 06:00 前）；终点可写 24:00（当日结束）；
 *   · 旧字段 `window`（可用时段单串，null＝全天）**只读兼容一版**：读到时视为可用时段，取补集转成一个禁用段
 *     （圆上半开区间的补集仍是半开区间，跨零点与否都恰是一段；"S-S" 旧口径＝全天可用 → 无禁用段）；写回只用 disabledWindows；
 *   · 判定：now 不落在任一禁用段 → 可用；禁用段可重叠/相邻，校验与写盘前都经 mergeDisabledSegments 归一。
 *
 * 判定语义（写进 README）：最终可用 = 任务池顺序 ∩ 会话池 ∩ (apiSwitches.enabled && 不在禁用段内)。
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
import { resolveStatePath } from './state-path.mjs';

/** 全局模型池状态文件名（新名，落 $DSH_HOME/data/plugins/api-master/ 下；与生产 profile 显式配置一致）。 */
export const MODEL_POOL_FILE_NAME = 'api-master-model-pools.json';
/** 全局模型池旧版文件名（历史行为：带点前缀、直接落在用户主目录根；仅用于迁移识别）。 */
export const LEGACY_MODEL_POOL_FILENAME = '.dsh_rule_api_master_model_pools.json';
/** 旧版存储文件默认路径（全局单槽，与 per-session 的 api-master-pools.json 分离；静态引用，真实缺省经 resolveStatePath 按 DSH_HOME 解析）。 */
export const DEFAULT_MODEL_POOL_PATH = path.join(os.homedir(), LEGACY_MODEL_POOL_FILENAME);
/** 文件 schema 版本（顶层 version 字段）。 */
export const MODEL_POOL_VERSION = 1;
/** 三类任务池的键（顺序即面板纵向三节顺序）。 */
export const POOL_KINDS = Object.freeze(['logic', 'normal', 'multimodal']);
/** 宿主子代理模型选择命名空间（dsh-tool-subagent/lib/model-selection-settings.js:119，双向同步目标）。 */
export const SUBAGENT_MODEL_SELECTION_NS = 'subagent-model-selection-settings';
/** 时间窗字面量解析（宽松，旧字段 window 用）："HH:MM-HH:MM"（允许 HH 或 H、MM 或 M，冒号分隔；写入前统一补零）。 */
const TIME_WINDOW_RE = /^(\d{1,2}):(\d{1,2})[-\u2013](\d{1,2}):(\d{1,2})$/;
/** 禁用段字面量解析（新字段 disabledWindows 用，宽松同 TIME_WINDOW_RE：HH/MM 可单位数，写入前经 formatTimeSegment 补零）；
 *  终点 24:00 与零长段由 validateTimeSegment 单独判定。 */
const TIME_SEGMENT_RE = /^(\d{1,2}):(\d{1,2})[-\u2013](\d{1,2}):(\d{1,2})$/;
/** 一天的分钟数（时间条满宽＝1440）。 */
const MINUTES_PER_DAY = 1440;

/** 空模型池默认值（get 未配置时返回，结构恒定）。 */
export function emptyModelPool() {
  return { apiSwitches: [], pools: { logic: [], normal: [], multimodal: [] } };
}

/**
 * 校验单个时间窗字符串。合法返回 { ok:true, value: 归一后 "HH:MM-HH:MM"|null }；
 * 非法返回 { ok:false, errors }。空串/缺省归一为 null（留空＝全天，设计决定）。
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
 * 时段窗判定（api-master 阶段 2 第一项，设计决定 apiSwitches 时段语义；请求路径专用，永不抛错）。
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

/* ---------- 禁用段（disabledWindows，设计决定 2026-12-02：时间条＋成对滑块，可有多个时段） ---------- */

/**
 * 校验单个禁用段字面量 "HH:MM-HH:MM"。合法返回 { ok:true, value:{start,end} }（当日分钟，起点含、终点不含）。
 * 规则：
 *   · 起点 00:00-23:59；终点 00:00-24:00（24:00 只接受整点，表示当日结束，使「到午夜」可精确表达）；
 *   · 允许 start>end（跨零点："22:00-06:00"＝22:00 起至次日 06:00 前）；
 *   · start===end 拒绝——判定依据：2026-12-02 的决定只定了「允许 start>end 跨零点」，零长段在圆上既可读作
 *     空集也可读作全天，语义歧义，按「不猜、拒收」处理；全天禁用写 "00:00-24:00"。面板滑块经 setSegmentBound 约束
 *     起点<终点，不会产出零长段。
 */
export function validateTimeSegment(value) {
  if (typeof value !== 'string') return { ok: false, errors: ['disabled window must be a "HH:MM-HH:MM" string'] };
  const m = TIME_SEGMENT_RE.exec(value.trim());
  if (!m) return { ok: false, errors: [`invalid time segment: ${value}（应为 "HH:MM-HH:MM"，终点可写 24:00）`] };
  const sH = Number(m[1]);
  const sM = Number(m[2]);
  const eH = Number(m[3]);
  const eM = Number(m[4]);
  if (sH > 23 || sM > 59) return { ok: false, errors: [`time segment start out of range: ${value}（HH 0-23、MM 0-59）`] };
  if (eH > 24 || eM > 59 || (eH === 24 && eM !== 0)) {
    return { ok: false, errors: [`time segment end out of range: ${value}（HH 0-24，24 只接受 24:00）`] };
  }
  const start = sH * 60 + sM;
  const end = eH * 60 + eM;
  if (start === end) return { ok: false, errors: [`time segment start and end must differ: ${value}（全天禁用请写 00:00-24:00）`] };
  return { ok: true, value: { start, end } };
}

/** 分钟数 → "HH:MM"（1440 → "24:00"）。 */
export function formatMinute(minute) {
  return `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
}

/** 段 {start,end} → "HH:MM-HH:MM"。 */
export function formatTimeSegment(seg) {
  return `${formatMinute(seg.start)}-${formatMinute(seg.end)}`;
}

/**
 * 合并禁用段（圆 [0,1440) 上的半开区间）：跨零点段先拆成 [start,1440) 与 [0,end) 两段，按起点排序，
 * 重叠或相邻（后段起点 ≤ 前段终点）即合并；合并后若首段从 00:00 起、末段到 24:00 止，接回一段跨零点段（start>end）。
 * 返回 canonical 形态：互不相交、无相邻、按起点序；全天禁用为 [{start:0,end:1440}]；零长段忽略。
 */
export function mergeDisabledSegments(segments) {
  const spans = [];
  for (const seg of Array.isArray(segments) ? segments : []) {
    if (!seg || !Number.isInteger(seg.start) || !Number.isInteger(seg.end)) continue;
    const { start, end } = seg;
    if (start === end) continue;
    if (start < end) {
      spans.push([start, end]);
    } else {
      spans.push([start, MINUTES_PER_DAY]);
      if (end > 0) spans.push([0, end]);
    }
  }
  spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const [s, e] of spans) {
    const last = merged[merged.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else merged.push([s, e]);
  }
  if (merged.length >= 2 && merged[0][0] === 0 && merged[merged.length - 1][1] === MINUTES_PER_DAY) {
    const first = merged.shift();
    const last = merged.pop();
    merged.push([last[0], first[1]]); // start>end：跨零点一段
  }
  return merged.map(([start, end]) => ({ start, end }));
}

/** 校验禁用段列表：须为数组（null/undefined 视作 []＝全天可用），每项经 validateTimeSegment；返回归一后的段。 */
export function validateDisabledWindows(value) {
  if (value === undefined || value === null) return { ok: true, value: [] };
  if (!Array.isArray(value)) return { ok: false, errors: ['disabledWindows must be an array of "HH:MM-HH:MM" strings'] };
  const segments = [];
  for (const [index, item] of value.entries()) {
    const r = validateTimeSegment(item);
    if (!r.ok) return { ok: false, errors: [`disabledWindows[${index}]: ${r.errors.join('; ')}`] };
    segments.push(r.value);
  }
  return { ok: true, value: mergeDisabledSegments(segments) };
}

/** 判分钟是否落在任一禁用段（start<end 同日；start>end 跨零点：m>=start || m<end；零长段忽略）。 */
export function isMinuteInSegments(segments, minute) {
  if (!Number.isInteger(minute)) return false;
  for (const seg of Array.isArray(segments) ? segments : []) {
    if (!seg || seg.start === seg.end) continue;
    const hit = seg.start < seg.end ? minute >= seg.start && minute < seg.end : minute >= seg.start || minute < seg.end;
    if (hit) return true;
  }
  return false;
}

/**
 * 可用段＝禁用段在圆上的补集（线性切分 [0,1440]，不接回跨零点——供面板 aria 文案按"00:00-02:00, 06:00-24:00"读）。
 * 无禁用段 → [{start:0,end:1440}]（全天）；全天禁用 → []。
 */
export function availableSegmentsOf(disabled) {
  const segs = mergeDisabledSegments(disabled);
  if (segs.length === 0) return [{ start: 0, end: MINUTES_PER_DAY }];
  const spans = [];
  for (const s of segs) {
    if (s.start < s.end) {
      spans.push([s.start, s.end]);
    } else {
      spans.push([s.start, MINUTES_PER_DAY]);
      if (s.end > 0) spans.push([0, s.end]);
    }
  }
  spans.sort((a, b) => a[0] - b[0]);
  const gaps = [];
  let cursor = 0;
  for (const [s, e] of spans) {
    if (s > cursor) gaps.push([cursor, s]);
    cursor = Math.max(cursor, e);
  }
  if (cursor < MINUTES_PER_DAY) gaps.push([cursor, MINUTES_PER_DAY]);
  return gaps.map(([start, end]) => ({ start, end }));
}

/**
 * 旧字段 window（可用时段单串）→ 禁用段：null/空白 → []；"S-E"（S≠E）→ 补集恰为一段 {start:E, end:S}
 * （圆上半开区间的补集仍是半开区间：E<S 时即跨零点段）；"S-S"（旧口径＝全天可用）→ []；非法串 → ok:false。
 */
export function legacyWindowToDisabled(window) {
  if (window === null || window === undefined || (typeof window === 'string' && window.trim() === '')) return { ok: true, value: [] };
  const w = validateTimeWindow(window);
  if (!w.ok) return w;
  const m = TIME_WINDOW_RE.exec(w.value);
  const s = Number(m[1]) * 60 + Number(m[2]);
  const e = Number(m[3]) * 60 + Number(m[4]);
  if (s === e) return { ok: true, value: [] };
  return { ok: true, value: [{ start: e, end: s }] };
}

/**
 * 兼容读（请求路径与面板共用）：sw.disabledWindows 优先（新字段）；否则读旧字段 sw.window 取补集；两者皆无 → 全天可用。
 * 任一项非法 → { ok:false, reason:'invalid-window' }（沿用旧口径：非法时段视为不可用，不放行——2026-11-30 防偷跑修订）。
 */
export function disabledSegmentsOf(sw) {
  if (!sw || typeof sw !== 'object') return { ok: true, segments: [] };
  if (sw.disabledWindows !== undefined && sw.disabledWindows !== null) {
    const r = validateDisabledWindows(sw.disabledWindows);
    return r.ok ? { ok: true, segments: r.value } : { ok: false, reason: 'invalid-window', errors: r.errors };
  }
  const legacy = legacyWindowToDisabled(sw.window);
  return legacy.ok ? { ok: true, segments: legacy.value } : { ok: false, reason: 'invalid-window', errors: legacy.errors };
}

/** 解析 now：缺省 → 当前本地分钟；Date → 本地时分；整数 → 当日分钟 [0,1439]；其他 → null。 */
function minuteOf(now) {
  if (now === null || now === undefined) {
    const d = new Date();
    return d.getHours() * 60 + d.getMinutes();
  }
  if (now instanceof Date) return Number.isNaN(now.getTime()) ? null : now.getHours() * 60 + now.getMinutes();
  if (typeof now === 'number' && Number.isInteger(now) && now >= 0 && now < MINUTES_PER_DAY) return now;
  return null;
}

/**
 * 总开关时段判定（disabledWindows 口径，永不抛错）：now 不落在任一禁用段 → within。
 * reason：'all-day'（无禁用段）｜'inside'（可用）｜'outside'（落在禁用段）｜'invalid-window'（字段非法→不可用）｜'invalid-now'。
 * @param {{enabled:boolean, disabledWindows?:string[], window?:string|null}} sw
 * @param {Date|number|null} [now]
 */
export function switchTimeVerdict(sw, now = null) {
  const seg = disabledSegmentsOf(sw);
  if (!seg.ok) return { within: false, reason: 'invalid-window', error: seg.errors.join('; ') };
  if (seg.segments.length === 0) return { within: true, reason: 'all-day' };
  const minute = minuteOf(now);
  if (minute === null) {
    return { within: false, reason: 'invalid-now', error: `now must be a Date or an integer minute-of-day [0,1439], got ${typeof now}` };
  }
  const outside = isMinuteInSegments(seg.segments, minute);
  return { within: !outside, reason: outside ? 'outside' : 'inside' };
}

/** 判某 provider 的总开关是否生效（enabled 且 now 不在任一禁用段）。
 *  时段逻辑全部委托 switchTimeVerdict（disabledWindows 口径＋window 兼容读）；nowMinute 非整数时沿用历史口径取当前本地时间。
 *  @param {{provider:string, enabled:boolean, disabledWindows?:string[], window?:string|null}} sw
 *  @param {number} nowMinute 当日分钟 [0,1439)；缺省当前本地时间。 */
export function isSwitchActive(sw, nowMinute = null) {
  if (!sw || sw.enabled !== true) return false;
  return switchTimeVerdict(sw, Number.isInteger(nowMinute) ? nowMinute : null).within;
}

/**
 * 校验整个模型池配置。非法返回 { ok:false, errors }；合法 true。
 * 规则（设计决定 schema 定稿）：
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
  // 静默重试提示（2026-12-08 新增可选键；用户裁决同日「改为默认开启」）：缺省/缺键/null＝true（静默）。
  // 校验只管显式形态：null 宽容放行（视作缺省开），其余非布尔拒收——「旧文件无此键不报错」口径不变。
  if (data.silentNotices !== undefined && data.silentNotices !== null && typeof data.silentNotices !== 'boolean') {
    fail('silentNotices must be a boolean when present');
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
      // 时段字段：新字段 disabledWindows（数组）优先；旧字段 window 只读兼容（校验口径不变，写盘时转成禁用段）
      if (sw.disabledWindows !== undefined && sw.disabledWindows !== null) {
        const seg = validateDisabledWindows(sw.disabledWindows);
        if (!seg.ok) fail(`apiSwitches[${index}].disabledWindows: ${seg.errors.join('; ')}`);
      } else if (sw.window !== undefined) {
        const win = validateTimeWindow(sw.window);
        if (!win.ok) fail(`apiSwitches[${index}].window: ${win.errors.join('; ')}`);
      }
      // API 级覆盖（设计决定 2026-12-02「provider 分块两层」）：apis 数组（缺省/空数组＝全 inherit）。
      // 每项 { model: 非空串, inherit: 布尔 }；inherit=false 时 enabled（缺省 true）、disabledWindows（缺省 []）须合法。
      if (sw.apis !== undefined && sw.apis !== null) {
        if (!Array.isArray(sw.apis)) {
          fail(`apiSwitches[${index}].apis must be an array`);
        } else {
          const seenApi = new Set();
          for (const [apiIndex, ae] of sw.apis.entries()) {
            if (!ae || typeof ae !== 'object' || Array.isArray(ae)) {
              fail(`apiSwitches[${index}].apis[${apiIndex}] must be an object`);
              continue;
            }
            if (typeof ae.model !== 'string' || ae.model.trim() === '') {
              fail(`apiSwitches[${index}].apis[${apiIndex}].model must be a non-empty string`);
            } else if (seenApi.has(ae.model)) {
              fail(`apiSwitches[${index}].apis[${apiIndex}].model duplicated: ${ae.model}`);
            } else {
              seenApi.add(ae.model);
            }
            if (typeof ae.inherit !== 'boolean') {
              fail(`apiSwitches[${index}].apis[${apiIndex}].inherit must be a boolean`);
            }
            if (ae.inherit === false) {
              if (ae.enabled !== undefined && typeof ae.enabled !== 'boolean') {
                fail(`apiSwitches[${index}].apis[${apiIndex}].enabled must be a boolean when inherit=false`);
              }
              if (ae.disabledWindows !== undefined && ae.disabledWindows !== null) {
                const aseg = validateDisabledWindows(ae.disabledWindows);
                if (!aseg.ok) fail(`apiSwitches[${index}].apis[${apiIndex}].disabledWindows: ${aseg.errors.join('; ')}`);
              }
            }
          }
        }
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
 * 归一一个模型池配置（写盘前调用）：apiSwitches 只写 disabledWindows（旧字段 window 经 disabledSegmentsOf 取补集转入，
 * 不再写回 window；段经 mergeDisabledSegments 归一），pools 元素只保留 {provider, model[, enabled]}；
 * 静默重试提示键 silentNotices（用户裁决 2026-12-08「默认开启」）只在显式 false 时落键——键缺席＝缺省开（静默），
 * 落 silentNotices:false 才是显式关闭且跨升级持久；显式 true/缺省/null 不落键（缺省开，存储形态零变化）。
 * 返回 { ok:true, data } 或 { ok:false, errors }。
 */
export function normalizeModelPool(data) {
  const check = validateModelPool(data);
  if (!check.ok) return check;
  return {
    ok: true,
    data: {
      ...(data.silentNotices === false ? { silentNotices: false } : {}),
      apiSwitches: data.apiSwitches.map((sw) => {
        const seg = disabledSegmentsOf(sw); // 已过 validateModelPool，此处必 ok
        return {
          provider: sw.provider,
          enabled: sw.enabled === true,
          disabledWindows: seg.segments.map(formatTimeSegment),
          ...(normalizeApiOverrides(sw.apis)),
        };
      }),
      pools: {
        logic: data.pools.logic.map((e) => poolEntryOf(e)),
        normal: data.pools.normal.map((e) => poolEntryOf(e)),
        multimodal: data.pools.multimodal.map((e) => poolEntryOf(e)),
      },
    },
  };
}

/**
 * 归一某 provider 的 API 级覆盖（设计决定 2026-12-02「provider 分块两层」）：
 *  · apis 缺失/非数组/空数组 → 不输出该字段（缺省＝该 provider 下所有 model 全 inherit）；
 *  · 每项（已过 validateModelPool）：
 *     - inherit=true（或 undefined）→ 输出 { model, inherit:true }（剥掉 enabled/disabledWindows——存了也忽略）；
 *     - inherit=false → 输出 { model, inherit:false, enabled, disabledWindows }：
 *       enabled 缺省 true；disabledWindows 缺省 []（经 mergeDisabledSegments 归一）；
 *  · 同 model 已由 validateModelPool 去重。
 * @param {object|undefined} apis apiSwitches[].apis
 * @returns {{apis?: Array}} 归一后的 apis 字段（空则不带）。
 */
export function normalizeApiOverrides(apis) {
  if (!Array.isArray(apis) || apis.length === 0) return {};
  const out = [];
  for (const ae of apis) {
    if (!ae || typeof ae !== 'object') continue; // 已过 validate，防再判
    if (ae.inherit === false) {
      const seg = ae.disabledWindows === undefined || ae.disabledWindows === null ? [] : validateDisabledWindows(ae.disabledWindows).value;
      out.push({
        model: ae.model,
        inherit: false,
        enabled: ae.enabled === true,
        disabledWindows: seg.map(formatTimeSegment),
      });
    } else {
      out.push({ model: ae.model, inherit: true });
    }
  }
  return out.length === 0 ? {} : { apis: out };
}

/** 池条目归一：保留 provider/model；仅在池页取消勾选（enabled=false）时写 enabled，缺省不带该键
 *  （默认可用，保持旧存储形态不变，避免把 enabled:true 写进每个条目）。 */
export function poolEntryOf(e) {
  const out = { provider: e.provider, model: e.model };
  if (e.enabled === false) out.enabled = false;
  return out;
}

/**
 * 候选计算（设计决定判定语义 + 关键防偷跑测试）：给定模型池与（可注入的）当前时刻，
 * 返回 [kind]: { rows: 该池按 apiSwitches 过滤后的行, excluded: {provider, reason}[] }。
 *
 * 口径（2026-12-01 设计决定「全局池决定的是顺序和可用」；空表全放行，避免新用户未登记即无候选；
 * 2026-12-03 设计决定「所有勾选直接反映状态」取代 2026-12-01「表非空时表外不可用」）：
 *   · **表为空或缺省（apiSwitches 缺失或为空数组）→ 全放行**，excluded 为空；
 *   · **表外（apiSwitches 未登记）的 provider 自动可用**（视为 enabled:true 且无禁用段）——仅表内明确 enabled:false
 *     （或落在禁用段内）才不可用；与钩子侧 api-pool.mjs switchVerdictOf 同步，面板「可用性」展示必须与钩子同口径；
 *   · 登记且 enabled && 不在禁用段内 → 保留；关闭 → 'disabled'；落在禁用段 → 'outside-window'。
 *
 * @param {{apiSwitches:Array, pools:Object}} modelPool
 * @param {{nowMinute?: number}} [opts]
 */
export function computeCandidates(modelPool, opts = {}) {
  const mp = modelPool && typeof modelPool === 'object' ? modelPool : emptyModelPool();
  const apiSwitches = Array.isArray(mp.apiSwitches) ? mp.apiSwitches : [];
  // 空表（缺失或空数组）→ 全放行，不建映射（与表外放行同结果，省一次构建）。
  const switchByProvider = apiSwitches.length === 0 ? null : new Map(apiSwitches.map((sw) => [sw.provider, sw]));
  const pools = mp.pools && typeof mp.pools === 'object' ? mp.pools : {};
  const out = {};
  for (const kind of POOL_KINDS) {
    const list = Array.isArray(pools[kind]) ? pools[kind] : [];
    const rows = [];
    const excluded = [];
    for (const entry of list) {
      /** 池页未勾选：占位但不可用（设计决定 2026-12-02：池页勾选与总开关都勾才亮）。 */
      if (entry.enabled === false) {
        excluded.push({ provider: entry.provider, reason: 'pool-unchecked' });
        continue;
      }
      if (switchByProvider === null) {
        rows.push(entry);
        continue;
      }
      const sw = switchByProvider.get(entry.provider);
      // 2026-12-03 裁决：表外自动可用（视为 enabled:true 无禁用段）；旧 2026-12-01「剔除记 unmanaged」作废
      if (sw === undefined) {
        rows.push(entry);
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

// —— presetTaskMap（合并 A 方案新增，设计决定 2：逻辑型任务按 agentPreset 映射；2026-12-01 扩为「身份标识 → 池」映射） ——
// 独立小存储：{ version: 1, presetTaskMap: { "<身份标识>": "logic"|"normal"|"multimodal" } }。
// 文件缺省经 resolveStatePath 落 $DSH_HOME/data/plugins/api-master/api-master-preset-task-map.json（DSH_HOME 缺省 ~/.dsh；
// 旧版 ~/.dsh_rule_api_master_preset_task_map.json 仅用于迁移识别）；同款原子写＋内存缓存。未命中标识由钩子侧落普通池。
// 键＝身份标识（api-pool.mjs identityKeyOf）：preset 名为主，团队角色名覆盖。

/** presetTaskMap 存储文件名（新名）。 */
export const PRESET_TASK_MAP_FILE_NAME = 'api-master-preset-task-map.json';
/** presetTaskMap 旧版文件名（历史行为：带点前缀、直接落在用户主目录根；仅用于迁移识别）。 */
export const LEGACY_PRESET_TASK_MAP_FILENAME = '.dsh_rule_api_master_preset_task_map.json';
/** 旧版存储文件默认路径（静态引用，真实缺省经 resolveStatePath 按 DSH_HOME 解析）。 */
export const DEFAULT_PRESET_TASK_MAP_PATH = path.join(os.homedir(), LEGACY_PRESET_TASK_MAP_FILENAME);
/** 任务类型枚举（与 POOL_KINDS 同源）。 */
export const TASK_KINDS = Object.freeze(['logic', 'normal', 'multimodal']);
/** presetTaskMap schema 版本。 */
export const PRESET_TASK_MAP_VERSION = 1;

/**
 * 预填默认映射：存储文件不存在时 createPresetTaskMapStore 的初始值（文件存在时不覆盖、不合并用户数据）。
 * 键是 preset 名或团队角色名（角色名覆盖优先，见 api-pool.mjs identityKeyOf）。分类依据：
 * 「读写这类基础任务，就用普通，涉及到生成多模态产品或者识图，就用多模态，如果涉及到逻辑推导，比如审查，分析，规划，
 * 以及守护类（如目录守护，模块守护，系统守护，长任务守护）就用逻辑」。
 * 这些英文键是依据上述分类的预填，实际 preset 名需用户在面板里改。
 */
export const DEFAULT_PRESET_TASK_MAP = Object.freeze({
  review: 'logic', audit: 'logic', analysis: 'logic', planning: 'logic',
  'guard-directory': 'logic', 'guard-module': 'logic', 'guard-system': 'logic', 'guard-long-task': 'logic',
  reader: 'normal', writer: 'normal', 'file-io': 'normal',
  vision: 'multimodal', multimodal: 'multimodal',
});

/**
 * 内置专家团角色预设映射（2026-12-03 产物「agent 类型内置」；与 DEFAULT_PRESET_TASK_MAP 分开）。
 * 行为：读取侧「缺省补齐」——BUILTIN ∪ 用户数据（用户数据优先，BUILTIN 只补缺失键），无论用户文件是否存在都生效；
 * 写盘侧不落 BUILTIN 键（与 BUILTIN 同值＝运行时兜底已有，无需持久化；用户改值则照常落盘为显式覆盖）。
 * 键＝团队角色名（api-pool.mjs identityKeyOf 角色名优先）＋standard（宿主默认 preset 显式归 normal）＋ptc（见下）。
 * expert-team-ui 归 normal 是初值（multimodal 待用户面板改）；键值取舍见面板设计（2026-12-03）。
 * ptc（2026-12-09）：Ephfit 论文项目的自定义预设（出版编辑／审阅／写章节），属推理审校类 → logic。
 * 它不在表里时按缺省落普通池（taskKindOf 未命中 → normal），与其审校性质不符，故显式内置；
 * 用户在面板改过的值仍优先（读取侧用户数据优先，BUILTIN 只补缺失键）。
 */
export const BUILTIN_PRESET_TASK_MAP = Object.freeze({
  'expert-team': 'logic',
  'expert-team-reviewer': 'logic',
  'expert-team-architect': 'logic',
  'expert-team-qa': 'logic',
  'expert-team-pm': 'logic',
  'expert-team-researcher': 'logic',
  'expert-team-backend': 'normal',
  'expert-team-devops': 'normal',
  'expert-team-frontend': 'normal',
  'expert-team-dba': 'normal',
  'expert-team-sec': 'normal',
  'expert-team-docs': 'normal',
  'expert-team-ui': 'normal',
  'standard': 'normal',
  'ptc': 'logic',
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
 * 初始值（设计决定 2026-12-01）：存储文件不存在（或不可读/非法 JSON）→ 预填 DEFAULT_PRESET_TASK_MAP；
 * 文件存在 → 只认文件里的用户数据（presetTaskMap 缺失或非法 → {}），不与默认值合并、不覆盖。
 * 读取侧（2026-12-03「agent 类型内置」缺省补齐）：get() 返回 BUILTIN_PRESET_TASK_MAP ∪ 用户数据（用户数据优先，
 * BUILTIN 只补缺失键，无论文件存不存在都生效）；写盘侧不落 BUILTIN 键——set 会把与 BUILTIN 同值的键剥掉
 * （运行时兜底已有，保持用户文件干净），用户对 BUILTIN 键改值则照常落盘为显式覆盖。
 * @returns {{ statePath, get, set, load, snapshot }}
 */
export function createPresetTaskMapStore({ statePath = resolveStatePath(PRESET_TASK_MAP_FILE_NAME, { legacyFileName: LEGACY_PRESET_TASK_MAP_FILENAME }), fs = nodeFs, onError = null } = {}) {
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
  /** 剥 BUILTIN 同值键：与 BUILTIN_PRESET_TASK_MAP 同值的键＝运行时兜底已有，不落盘；用户改值/非 BUILTIN 键照常保留。 */
  const stripBuiltinDefaults = (map) => {
    const out = {};
    for (const [k, v] of Object.entries(map)) {
      if (Object.hasOwn(BUILTIN_PRESET_TASK_MAP, k) && BUILTIN_PRESET_TASK_MAP[k] === v) continue;
      out[k] = v;
    }
    return out;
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
    /** 读映射（内存缓存；返回 BUILTIN_PRESET_TASK_MAP ∪ 用户数据——文件不存在时为 BUILTIN∪DEFAULT 的拷贝，
     *  文件存在时 BUILTIN 只补用户缺失键；用户数据优先）。 */
    get() { return { ...BUILTIN_PRESET_TASK_MAP, ...data }; },
    /** 整表覆盖写（幂等；写入前剥 BUILTIN 同值键，不落 BUILTIN 默认值）。
     *  校验失败 → { ok:false, errors } 不落盘。写成功后 bump 配置信号（在跑等待循环立即醒）。 */
    async set(map) {
      const norm = normalizePresetTaskMap(map);
      if (!norm.ok) return { ok: false, errors: norm.errors };
      const next = await serializedWrite(() => stripBuiltinDefaults(norm.data));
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
export function createModelPoolStore({ statePath = resolveStatePath(MODEL_POOL_FILE_NAME, { legacyFileName: LEGACY_MODEL_POOL_FILENAME }), fs = nodeFs, onError = null, onDebug = console?.log?.bind?.(console) ?? null } = {}) {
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
     * 静默重试提示键（silentNotices，用户裁决 2026-12-08「默认开启」）粘滞保留「显式 false」：调用方未显式携带
     * 此键时保留盘上现值——本 set 是整配置覆盖写，池清洗（index.js prunePoolAgainstCatalog）等内部写方与
     * 旧调用方不带此键，不粘滞会在保存池数据时把用户显式关闭（silentNotices:false）抹回缺省开启；
     * 显式 true 照常开启（键不落盘＝缺省开，normalize 只在 false 时落键）。
     */
    async set(next) {
      const norm = normalizeModelPool(next);
      if (!norm.ok) return { ok: false, errors: norm.errors };
      const withStamp = await serializedWrite((base) => ({
        ...norm.data,
        ...((next && next.silentNotices === undefined && base && base.silentNotices === false) ? { silentNotices: false } : {}),
        updatedAt: Date.now(),
      }));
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
