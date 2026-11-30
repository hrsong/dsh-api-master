/**
 * src/api-pool.mjs — api-master 每会话 API 池的钩子侧读取面（api-master 两步直连·第二步新增）。
 *
 * 设计依据：reports/AGENT_ROLE_MAP_DESIGN.md（2026-11-26 第一步定稿）。本模块自含池文件的解析与
 * 角色映射，不 import dsh-api-master 仓代码——两仓独立部署，仅共享文件格式契约（数据面而非代码面）。
 *
 * 文件契约（dsh-api-master/lib/pool.mjs persist/load 同构）：
 *   <池文件> = { version: 1, pools: { "<sessionId>": {
 *     useSystem: boolean, configureTeam: boolean, configureTask: boolean,
 *     apis: [{ name, main, team, task }], updatedAt } } }
 *   apis[].name = provider id；main/team/task 为勾选槽位：非空字符串（=name 本身）＝勾选，空串＝不勾。
 *   池文件路径两侧必须指向同一文件（api-master 写 / 钩子读）：api-master 侧 config.statePath，
 *   钩子侧按 poolsPathOf 四级解析（config poolsPath → env API_MASTER_POOLS_FILE → api-master
 *   state 目录 → ~/.dsh_rule_api_master_pools.json）。两侧默认值逐字一致，测试域显式对齐。
 *
 * 语义（用户裁决三条 ②手选优先 A／③面板三列；2026-11-30 修订 lead 豁免为「手选优先、失败后池兜底」——
 * 用户原话逐字：「主对话手动选择的模型优先，不可用时使用为主对话设置的api池」）：
 *   - lead → main 列（不再 null）：主对话的池 main 列只作「手选 provider 失败后的兜底候选集」，
 *     手选 provider 本身恒豁免池过滤（hook-core 建队 leader 分支只 add、不过滤——GenerateOptions／
 *     ModelSelection／SessionSelectModelRequest 均无来源字段，请求特征无法区分手选/自动，设计档 §5）；
 *   - teammate → team 列；subagent → task 列；未知身份（unknown/cron/auto-review）→ main 列回落；
 *   - 槽缺失／useSystem===true → null（不限制，fail-open 第一层；lead 兜底候选集随之为空＝走原有逻辑）；
 *   - configureTeam/configureTask !== true → 对应列镜像 main 列（继承，pool.mjs resolveEffectiveApis 同构）；
 *   - 列内全不勾 → 空 Set（限制：自动候选全剔除——设计档 §4 修正口径，空勾选＝明确配置全关）。
 *
 * 过滤只作用于自动候选来源（allowlist／model-current／legacy-state）；leader-slot 与
 * request-payload 豁免（v4.15「mainAPI 取不到不可接受」＋v4.20「本请求可发、可打断」，
 * hook-core.mjs 注释 :168-175／:1225）；lead 的 poolSet 不参与过滤，只作兜底候选集源。
 * killswitch 直通与本模块无关（入口前置）。
 */

import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** 存储文件默认路径（与 dsh-api-master/lib/pool.mjs:28 DEFAULT_STATE_PATH 逐字一致——两侧必须指向同一文件）。 */
export const DEFAULT_POOLS_PATH = join(homedir(), '.dsh_rule_api_master_pools.json');
/** 池文件路径环境变量名（api-master 侧 statePath 未配时的跨仓唯一约定点）。 */
export const POOLS_FILE_ENV = 'API_MASTER_POOLS_FILE';

/** 第①级：钩子 config 显式 poolsPath（plugin.mjs apply 时经 configurePoolsPath 注入；null＝未配）。 */
let configuredPoolsPath = null;
/** 第③级素材：api-master 的 state 目录（钩子 config.apiMasterStateDir 注入；null＝未配）。 */
let apiMasterStateDir = null;

/**
 * 注入钩子 config 中的池路径信息（plugin.mjs apply 调一次；测试亦可直调）。
 *   - poolsPath：非空白字符串→第①级，最高优先；空白/非字符串视同未配。
 *   - stateDir：api-master 的 state 目录；非空白→第③级拼 <dir>/api_master_pools.json。
 * 两参均可单独使用；传 null/undefined 清除对应项。
 */
export function configurePoolsPath({ poolsPath = undefined, stateDir = undefined } = {}) {
  if (poolsPath !== undefined) {
    configuredPoolsPath = typeof poolsPath === 'string' && poolsPath.trim() !== '' ? poolsPath.trim() : null;
  }
  if (stateDir !== undefined) {
    apiMasterStateDir = typeof stateDir === 'string' && stateDir.trim() !== '' ? stateDir.trim() : null;
  }
}

/** 测试注入用：清第①③级注入值（生产不调用）。 */
export function __resetPoolsPathConfigForTest() { configurePoolsPath({ poolsPath: null, stateDir: null }); }

/**
 * 池文件路径（惰性求值，每次调用现算——比 hook-core statePathOf 的模块加载期求值更利于测试）。
 * 解析顺序（2026-11-30 契约修正：原实现只认环境变量，面板写的文件从未被钩子读到——
 * reports/APIMASTER_E2E_ISOLATION.md 根因）：
 *   ① config 显式 poolsPath（plugin.mjs normalizeConfig.poolsPath）；
 *   ② 环境变量 API_MASTER_POOLS_FILE（空白视同未设）；
 *   ③ api-master 同目录兜底：钩子 config 给了 api-master 的 state 目录（plugin.mjs config.apiMasterStateDir）
 *      → <stateDir>/api_master_pools.json（api-master 测试域/部署约定该目录的默认文件名）；
 *   ④ 回落 ~/.dsh_rule_api_master_pools.json（与 api-master DEFAULT_STATE_PATH 逐字一致）。
 * 各级空白值一律视同未设，继续向下一级。
 */
export function poolsPathOf() {
  if (configuredPoolsPath) return configuredPoolsPath;
  const byEnv = process.env[POOLS_FILE_ENV];
  if (typeof byEnv === 'string' && byEnv.trim() !== '') return byEnv.trim();
  if (apiMasterStateDir) return join(apiMasterStateDir, 'api_master_pools.json');
  return DEFAULT_POOLS_PATH;
}

/** 文件存在性（stat 失败一律 false，不抛）。 */
function poolsFileExists(file) {
  try { return statSync(file, { throwIfNoEntry: false }) !== undefined; } catch { return false; }
}

/**
 * 启动横幅（plugin.mjs apply 时打一次）：`[api-pool] pools=<path> exists=<bool>`；
 * 文件不存在时追加 WARN 明示「池文件不存在，过滤 fail-open」（不限制、不阻断）。
 * 返回 { path, exists, lines } 供测试断言；lines 为实际输出的全部行。
 */
export function logPoolsPathBanner({ log = console.log, warn = console.warn } = {}) {
  const path = poolsPathOf();
  const exists = poolsFileExists(path);
  const lines = [`[api-pool] pools=${path} exists=${exists}`];
  try { log(lines[0]); } catch { /* 无 console 的极端宿主 */ }
  if (!exists) {
    const w = `${lines[0]} WARN: 池文件不存在，过滤 fail-open（会话池不限制任何候选；api-master 面板保存后即生成）`;
    lines.push(w);
    try { warn(w); } catch { /* 同上 */ }
  }
  return { path, exists, lines };
}

// —— mtime 缓存（任务书钦定：mtime 缓存；「pool.set 后下一请求生效」依赖 stat 变化即重读） ——
// 缓存键＝path＋mtimeMs＋size 三因子（size 兜底 Windows 高频写 mtime 分辨率不足的情形）。
let poolCache = null;

/** 测试注入用：清缓存（生产不调用）。 */
export function __resetPoolCacheForTest() { poolCache = null; }

/**
 * 读 pools 顶层对象（带 mtime 缓存）。文件不存在／不可 stat／坏 JSON／缺 pools 键 → null
 * （null＝不限制，fail-open；「不存在」也缓存——文件创建后 stat 变化即失效）。绝不抛错。
 * statSync 用 throwIfNoEntry:false（Node ≥18）：文件不存在返回 undefined 而非抛 ENOENT——
 * 每轮建队都会走到这里，异常抛接的开销曾使 5ms 级时序单测（B2/R1）偶发超时。
 */
function readPoolsRaw() {
  const file = poolsPathOf();
  let st;
  try { st = statSync(file, { throwIfNoEntry: false }); } catch { st = undefined; }
  if (!st) {
    if (!poolCache || poolCache.file !== file) poolCache = { file, mtimeMs: -1, size: -1, data: null };
    return null; // 文件不存在 → null＝不限制（fail-open；启动横幅已 WARN，此处不再逐请求刷日志）
  }
  if (poolCache && poolCache.file === file && poolCache.mtimeMs === st.mtimeMs && poolCache.size === st.size) {
    return poolCache.data;
  }
  let data = null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      && parsed.pools && typeof parsed.pools === 'object' && !Array.isArray(parsed.pools)) {
      data = parsed.pools;
    }
  } catch { data = null; }
  poolCache = { file, mtimeMs: st.mtimeMs, size: st.size, data };
  return data;
}

/**
 * 钩子身份 → 池列（设计档 §1 映射表；2026-11-30 lead 语义修订）。
 * 'teammate'→'team'；'subagent'→'task'；'lead'→'main'（主对话池 main 列＝手选 provider 失败后的
 * 兜底候选集，不参与过滤——hook-core 建队 leader 分支只 add 不过滤）；其余（unknown/cron/auto-review）
 * →'main'（未知身份回落 main 列——fail-open 链第一层，第二层是槽缺失/useSystem→null）。
 */
export function poolColumnOf(kind) {
  if (kind === 'teammate') return 'team';
  if (kind === 'subagent') return 'task';
  return 'main'; // lead 与未知身份同回落 main 列，但 lead 的口径＝兜底候选集（2026-11-30 用户原话），非过滤豁免
}

/**
 * 解析某会话某身份的允许集。
 * @returns {Set<string>|null} provider id 集合；null＝不限制（槽缺失/useSystem/无池文件——lead 时＝
 *   无兜底候选，走原有 leader 换挡逻辑）；空 Set＝该列全不勾＝自动候选全剔除（限制语义，设计档 §4 修正
 *   口径；lead 时＝池显式全禁，同样无兜底候选、不崩溃）。
 */
export function resolvePoolAllowSet(sessionId, kind) {
  const column = poolColumnOf(kind);
  if (column === null) return null;
  const pools = readPoolsRaw();
  if (!pools) return null;
  const pool = pools[typeof sessionId === 'string' ? sessionId : ''];
  if (!pool || typeof pool !== 'object' || Array.isArray(pool)) return null;
  if (pool.useSystem === true) return null;
  // 继承镜像（pool.mjs:95-96 resolveEffectiveApis 同构）：configure*=true 才用独立列，否则镜像 main 列。
  let effective = column;
  if (column === 'team' && pool.configureTeam !== true) effective = 'main';
  if (column === 'task' && pool.configureTask !== true) effective = 'main';
  const rows = Array.isArray(pool.apis) ? pool.apis : [];
  const set = new Set();
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const ticked = row[effective];
    // 行身份＝name（面板 provider.id，设计档 §3）；槽值非空＝勾选，空串＝不勾。
    if (typeof row.name === 'string' && row.name.trim() !== '' && typeof ticked === 'string' && ticked !== '') {
      set.add(row.name);
    }
  }
  return set;
}

/** 池过滤只约束的「自动候选」来源（设计档 §5：leader-slot/request-payload 属手选豁免面，不滤）。 */
const POOL_AUTO_SOURCES = new Set(['allowlist', 'model-current', 'legacy-state']);
export function isPoolAutoSource(source) { return POOL_AUTO_SOURCES.has(source); }

/**
 * 单候选判定（供 queuePlanOf 的 addAuto 与直测共用）。
 * set 为 null → 恒 true（不限制）；source 非自动候选来源 → 恒 true（豁免）；
 * 否则 → set.has(api.provider)。provider 空/缺失时 has 必为 false（调用方 add 前已有同判跳过）。
 */
export function poolAllowsCandidate(set, api, source) {
  if (!set) return true;
  if (!isPoolAutoSource(source)) return true;
  return set.has(api?.provider);
}
