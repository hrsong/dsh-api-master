/**
 * lib/adapter/api-pool.mjs — 钩子侧池消费面（合并 A 方案：进程内直读 store，废除跨仓文件契约）。
 *
 * 2026-11-30 合并（用户裁决 A：pre-send 并入 api-master、单一插件）：
 *   - 原 dsh-llm-pre-send/src/api-pool.mjs 的「四级路径 poolsPathOf ＋ mtime 缓存 ＋ 文件解析」整体废除——
 *     钩子与面板已是同一插件同一进程，池数据直接走 lib/pool.mjs 的 poolStore.get()（内存缓存、零文件 IO）。
 *   - 删除：poolsPathOf / configurePoolsPath / logPoolsPathBanner / POOLS_FILE_ENV（API_MASTER_POOLS_FILE）/
 *     DEFAULT_POOLS_PATH / mtime 缓存。config 键 poolsPath / apiMasterStateDir 同废。
 *   - 旧 env API_MASTER_POOLS_FILE 若仍被设置：仅打一行 WARN 提示「已忽略，改走 store」，不读文件。
 *
 * 候选计算语义（用户四项裁决 2026-11-30）：
 *   最终可用 = 任务类型池（有序）∩ 会话池 ∩ apiSwitches(enabled && 时段内) → 按任务池顺序出队。
 *   · 会话池（per-session，lib/pool.mjs）：身份→列映射不变（teammate→team、subagent→task、其余→main），
 *     槽缺失 / useSystem===true → null＝不限制（fail-open 第一层）；列全不勾 → 空 Set＝显式全禁。
 *   · 任务类型判定 taskKindOf({ payload, agentPreset, presetTaskMap })：请求 content 含 type==='image' 块
 *     → 'multimodal'（请求级优先）；否则按 presetTaskMap[agentPreset]（'logic'|'normal'|'multimodal'）；
 *     未命中 → 'normal'。
 *   · apiSwitches（lib/model-pool.mjs computeCandidates 同口径）：只约束「表内已登记」的 provider；关闭或时段窗外
 *     的 provider 从自动候选（allowlist/model-current/legacy-state）与任务池兜底候选（model-pool，替代旧 pool-fallback）中剔除；
 *     被剔除项记入 plan.excludedBySwitch[{provider, model, source, reason}]（hook-core queuePlanOf）。
 *   · 手选优先（裁决 3）：带手选标识的 provider（来源 leader-slot / request-payload）跳过 apiSwitches 与池过滤。
 *
 * 本模块为纯函数集合（无模块级可变状态）：池读取经 poolReader 注入（setPoolReader），未注入＝fail-open。
 */

import { isWithinWindow } from '../model-pool.mjs';

/** 池过滤只约束的「自动候选」来源（设计档 §5：leader-slot/request-payload 属手选豁免面，不滤）。 */
const POOL_AUTO_SOURCES = new Set(['allowlist', 'model-current', 'legacy-state']);
export function isPoolAutoSource(source) { return POOL_AUTO_SOURCES.has(source); }
/** 手选豁免来源（裁决 3：跳过 apiSwitches 与池过滤）。 */
export const MANUAL_SOURCES = Object.freeze(['leader-slot', 'request-payload']);
export function isManualSource(source) { return MANUAL_SOURCES.includes(source); }

// —— poolReader 注入（plugin-shell attach 时注入；测试可直调；未注入＝fail-open） ——
let poolReader = null;
/** 注入池读取器：{ sessionAllowSet(sessionId, kind): Set|null, modelCandidates(kind, opts): {rows,excluded}|null,
 *  presetTaskMap(): Object, nowMinute(): number|null }。传 null 清除。 */
export function setPoolReader(reader) { poolReader = reader && typeof reader === 'object' ? reader : null; }
export function getPoolReader() { return poolReader; }

/**
 * 钩子身份 → 会话池列（设计档 §1 映射表；2026-11-30 lead 语义修订）。
 * 'teammate'→'team'；'subagent'→'task'；'lead'→'main'（主对话池 main 列＝手选 provider 失败后的
 * 兜底候选集，不参与过滤——hook-core 建队 leader 分支只 add 不过滤）；其余（unknown/cron/auto-review）
 * →'main'（未知身份回落 main 列）。
 */
export function poolColumnOf(kind) {
  if (kind === 'teammate') return 'team';
  if (kind === 'subagent') return 'task';
  return 'main';
}

/** 会话池单槽解析（纯函数，原 resolvePoolAllowSet 的槽内逻辑）：pool=null/useSystem → null；否则 Set<provider>。 */
export function sessionAllowSetOf(pool, kind) {
  if (!pool || typeof pool !== 'object' || Array.isArray(pool)) return null;
  if (pool.useSystem === true) return null;
  const column = poolColumnOf(kind);
  let effective = column;
  if (column === 'team' && pool.configureTeam !== true) effective = 'main';
  if (column === 'task' && pool.configureTask !== true) effective = 'main';
  const rows = Array.isArray(pool.apis) ? pool.apis : [];
  const set = new Set();
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const ticked = row[effective];
    if (typeof row.name === 'string' && row.name.trim() !== '' && typeof ticked === 'string' && ticked !== '') {
      set.add(row.name);
    }
  }
  return set;
}

/**
 * 解析某会话某身份的会话池允许集（经注入的 poolReader；未注入 → null＝不限制）。
 * @returns {Set<string>|null} provider id 集合；null＝不限制。
 */
export function resolvePoolAllowSet(sessionId, kind) {
  const reader = poolReader;
  if (!reader || typeof reader.sessionAllowSet !== 'function') return null;
  try { return reader.sessionAllowSet(sessionId, kind); } catch { return null; }
}

/** 单候选会话池判定：set null → 恒 true；非自动候选来源 → 恒 true；否则 set.has(provider)。 */
export function poolAllowsCandidate(set, api, source) {
  if (!set) return true;
  if (!isPoolAutoSource(source)) return true;
  return set.has(api?.provider);
}

// —— 任务类型判定（用户裁决 2：逻辑型按 agentPreset 映射；多模态按请求 content） ——

/** 请求 content 是否含 type==='image' 块（dsh-llm/srcon/content.ts:127 contentHasImage 同款语义）。
 *  content 形态：string | 块数组 | 嵌套数组；块 { type:'image', ... } 即命中。保守遍历，不抛错。 */
export function contentHasImage(content) {
  const stack = [content];
  const seen = new Set();
  while (stack.length) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    if (seen.has(cur)) continue;
    seen.add(cur);
    if (Array.isArray(cur)) { for (const it of cur) stack.push(it); continue; }
    if (cur.type === 'image') return true;
    if (Array.isArray(cur.content)) stack.push(cur.content);
  }
  return false;
}

/** 请求 payload 是否含 image（messages[].content 或顶层 content）。 */
export function payloadHasImage(payload) {
  if (!payload || typeof payload !== 'object') return false;
  const msgs = Array.isArray(payload.messages) ? payload.messages : [];
  for (const m of msgs) {
    if (m && typeof m === 'object' && contentHasImage(m.content)) return true;
  }
  return contentHasImage(payload.content);
}

/**
 * 任务类型判定（纯函数）：请求含 image → 'multimodal'（请求级优先）；否则 presetTaskMap[agentPreset]
 * ∈ {logic, normal, multimodal}；未命中 → 'normal'。
 * @param {{payload?: object, agentPreset?: string|null, presetTaskMap?: Object}} input
 * @returns {'logic'|'normal'|'multimodal'}
 */
export function taskKindOf({ payload = null, agentPreset = null, presetTaskMap = null } = {}) {
  if (payloadHasImage(payload)) return 'multimodal';
  const map = presetTaskMap && typeof presetTaskMap === 'object' ? presetTaskMap : {};
  const hit = typeof agentPreset === 'string' && agentPreset !== '' ? map[agentPreset] : undefined;
  if (hit === 'logic' || hit === 'normal' || hit === 'multimodal') return hit;
  return 'normal';
}

// —— apiSwitches 判定（总开关＋时段窗；手选优先） ——

/** 由 apiSwitches 表建 Map<provider, sw>。 */
export function switchTableOf(modelPool) {
  const list = modelPool && Array.isArray(modelPool.apiSwitches) ? modelPool.apiSwitches : [];
  return new Map(list.map((sw) => [sw.provider, sw]));
}

/**
 * provider 是否被总开关放行（自动候选口径）：表内未登记 → 放行（computeCandidates 同口径：无开关可关，
 * 见 lib/model-pool.mjs:237-238「sw !== undefined && !isSwitchActive」——表外 provider 不受约束）；
 * 登记且 enabled && 时段内 → 放行；否则剔除。nowMinute 缺省取当前本地分钟。
 * reason 区分：'disabled'（enabled!==true）／'invalid-window'（时段串非法，isWithinWindow 判不可用）／
 * 'outside-window'（时段合法但 now 不在窗内）。供 plan.excludedBySwitch 可观测记录。
 * @returns {{allowed: boolean, reason: 'unmanaged'|'on'|'disabled'|'outside-window'|'invalid-window'}}
 */
export function switchVerdictOf(switchTable, provider, nowMinute = null) {
  if (!switchTable || !(switchTable instanceof Map)) return { allowed: true, reason: 'unmanaged' };
  const sw = switchTable.get(provider);
  if (sw === undefined) return { allowed: true, reason: 'unmanaged' };
  if (sw.enabled !== true) return { allowed: false, reason: 'disabled' };
  const w = isWithinWindow(sw.window, Number.isInteger(nowMinute) ? nowMinute : null);
  if (!w.within) return { allowed: false, reason: w.reason === 'invalid-window' ? 'invalid-window' : 'outside-window' };
  return { allowed: true, reason: 'on' };
}

/**
 * 单候选总开关判定（供 queuePlanOf 的 addAuto）：source 为手选来源 → 恒放行（裁决 3）；
 * 否则按 switchVerdictOf。
 */
export function switchAllowsCandidate(switchTable, api, source, nowMinute = null) {
  if (isManualSource(source)) return true;
  return switchVerdictOf(switchTable, api?.provider, nowMinute).allowed;
}

/**
 * 任务类型池候选（有序）：取 modelPool.pools[kind] 按 apiSwitches 过滤，保持池顺序。
 * @returns {{ rows: Array<{provider,model}>, excluded: Array<{provider, model, source, reason}> }}
 *  excluded 每项带 source='model-pool'，可直接并入 plan.excludedBySwitch。
 */
export function taskPoolCandidates(modelPool, kind, nowMinute = null) {
  const mp = modelPool && typeof modelPool === 'object' ? modelPool : {};
  const pools = mp.pools && typeof mp.pools === 'object' ? mp.pools : {};
  const list = kind && Array.isArray(pools[kind]) ? pools[kind] : [];
  const table = switchTableOf(mp);
  const rows = [];
  const excluded = [];
  for (const entry of list) {
    if (!entry || typeof entry.provider !== 'string' || entry.provider === '') continue;
    const model = typeof entry.model === 'string' ? entry.model : '';
    const v = switchVerdictOf(table, entry.provider, nowMinute);
    if (v.allowed) rows.push({ provider: entry.provider, model });
    else excluded.push({ provider: entry.provider, model, source: 'model-pool', reason: v.reason });
  }
  return { rows, excluded };
}

// —— 池横幅（保留用户排障依赖；改读 store） ——

/**
 * 启动横幅（plugin attach 时打一次）：`[api-pool] sessions=<n> modelPool=<configured|empty> `；
 * 会话池为空时追加 WARN 明示「会话池未配置，过滤 fail-open」。返回 { lines } 供测试断言。
 */
export function logPoolsBanner({ sessionCount = 0, modelPoolConfigured = false, log = console.log, warn = console.warn } = {}) {
  const lines = [`[api-pool] sessions=${sessionCount} modelPool=${modelPoolConfigured ? 'configured' : 'empty'}`];
  try { log(lines[0]); } catch { /* 无 console 的极端宿主 */ }
  if (sessionCount === 0) {
    const w = `${lines[0]} WARN: 会话池未配置，过滤 fail-open（会话池不限制任何候选；面板保存后即生成）`;
    lines.push(w);
    try { warn(w); } catch { /* 同上 */ }
  }
  return { lines };
}
