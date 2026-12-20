/**
 * lib/weekend.mjs — 周末/工作日双时段配置的核心纯函数（零依赖，node: 内置模块不用）。
 *
 * 语义（1.0.11）：
 * - apiSwitches[i].weekend 可选键：{ enabled: boolean, disabledWindows?: Array }
 * - weekend 缺失 或 enabled !== true → 单套语义：全周用 disabledWindows（与 1.0.10 字节级一致）
 * - weekend.enabled === true → 按当天星期选套：周六(6)/周日(0) 用 weekend.disabledWindows；其余日用 disabledWindows
 * - weekend.enabled === true 且 weekend.disabledWindows 缺失 → 惰性兜底视同复制 disabledWindows（不落盘）
 */

/** 判某天是否周末。0=周日 6=周六。 */
export function isWeekendDay(day) {
  return day === 0 || day === 6;
}

/** 从 Date 取星期（本地时区；非法 Date → null）。 */
export function dayOfDate(date) {
  return date instanceof Date && !Number.isNaN(date.getTime()) ? date.getDay() : null;
}

/** 判定入口统一的星期取法（1.0.11）：Date → getDay()；其余形态（整数分钟/null/undefined，hook 旧路径）→ 真实时钟；Invalid Date → null。 */
export function dayForNow(now) {
  return now instanceof Date ? dayOfDate(now) : dayOfDate(new Date());
}

/**
 * 选套（纯函数）：按 weekend 配置与星期，返回该用的 disabledWindows 数组。
 * @param {{disabledWindows?: Array, weekend?: {enabled?: boolean, disabledWindows?: Array}}} sw 总开关行（provider 级或 API 级同构）
 * @param {number|null} day 星期（Date.getDay() 口径 0-6）；null/非整数＝无法判星期 → 用工作日套（单套语义保守）
 * @returns {Array} 该生效的禁用段数组（引用透传，不拷贝）
 */
export function effectiveWindowsOf(sw, day) {
  if (!sw || typeof sw !== 'object') return [];
  const base = Array.isArray(sw.disabledWindows) ? sw.disabledWindows : [];
  const wk = sw.weekend && typeof sw.weekend === 'object' ? sw.weekend : null;
  if (!wk || wk.enabled !== true) return base; // 未启用周末 → 单套
  if (!isWeekendDay(day)) return base; // 启用了但今天是工作日 → 工作日套
  return Array.isArray(wk.disabledWindows) ? wk.disabledWindows : base; // 周末套缺失 → 惰性兜底复制
}

/** 周末套是否对该行实际生效（启用 ∧ 今天是周末；day=null＝无法判星期 → false）。 */
export function weekendActiveOf(sw, day) {
  const wk = sw && typeof sw.weekend === 'object' ? sw.weekend : null;
  return !!(wk && wk.enabled === true && day !== null && isWeekendDay(day));
}

/**
 * 选可用性套（1.0.11 扩展，纯函数）：返回该生效的 enabled 值（true|false|'blocked'|undefined）。
 * 周末生效且 weekend.availability 已配（true/false/'blocked'）→ 用周末档；否则用默认档。
 * @param {{enabled?: boolean|'blocked', weekend?: {enabled?: boolean, availability?: boolean|'blocked'}}} sw
 */
export function effectiveAvailabilityOf(sw, day) {
	if (!sw || typeof sw !== 'object') return undefined;
	if (!weekendActiveOf(sw, day)) return sw.enabled;
	const wk = sw.weekend || {};
	return wk.availability !== undefined ? wk.availability : sw.enabled;
}

/**
 * API 级：选「时段继承/独立」套（1.0.11 扩展，纯函数）。
 * 周末生效且 weekend.inherit 已配（布尔）→ 用周末档；否则用默认档。
 * @param {{windowsInherited?: boolean, weekend?: {enabled?: boolean, inherit?: boolean}}} apiEntry API 级覆盖行
 */
export function effectiveWindowsInheritedOf(apiEntry, day) {
	if (!apiEntry || typeof apiEntry !== 'object') return true;
	if (!weekendActiveOf(apiEntry, day)) return apiEntry.windowsInherited !== false;
	const wk = apiEntry.weekend || {};
	return typeof wk.inherit === 'boolean' ? wk.inherit : apiEntry.windowsInherited !== false;
}

/**
 * switchTimeVerdict 的星期感知包装：与 lib/model-pool.mjs switchTimeVerdict 同判定，
 * 但 now 为 Date 时先按星期选套。构造 { ...sw, disabledWindows: 选套结果 }——
 * 保留原对象其余字段（旧数据 window 字段的兼容读依赖 disabledSegmentsOf 看到它，不能丢）。
 * 这里不 import model-pool（避免引入重依赖）；调用方（api-pool.mjs）持有 switchTimeVerdict。
 * @param {(sw: object, now: any) => {within:boolean, reason:string}} switchTimeVerdict 原判定函数
 * @param {object} sw 总开关行
 * @param {Date|number|null} now Date＝按其星期选套；整数分钟/null＝按真实时钟的星期选套（分钟：整数取传入值，null 取当前）
 */
export function weekendAwareTimeVerdict(switchTimeVerdict, sw, now = null) {
  // 星期来源：Date → 其 getDay()；null/整数分钟（hook 旧路径）→ 真实时钟判星期（分钟仍由原判定从整数取）；
  // 无法判星期（Invalid Date）→ day=null → 不启用周末套（按默认套，保守）。
  const day = now instanceof Date ? dayOfDate(now) : dayOfDate(new Date());
  const wk = sw && typeof sw.weekend === 'object' ? sw.weekend : null;
  const weekendActive = !!(wk && wk.enabled === true && day !== null && isWeekendDay(day));
  // 周末套实际生效（启用 ∧ 今天是周末）→ 只换 disabledWindows 为周末套（其余字段原样保留）；
  // 其余一切情形（未启用/工作日/无法判星期）→ 原对象直通原判定（window 兼容读、停用段语义全保）。
  if (weekendActive && Array.isArray(wk.disabledWindows)) return switchTimeVerdict({ ...sw, disabledWindows: wk.disabledWindows }, now);
  return switchTimeVerdict(sw, now);
}
