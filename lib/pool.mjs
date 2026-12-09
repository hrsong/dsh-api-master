/**
 * dsh-api-master — DSH 宿主插件：全局模型池 + 每对话 API 权限池 + LLM 请求前置钩子
 *
 * Copyright (c) 2026 hrsong
 * SPDX-License-Identifier: MIT
 * License text: see LICENSE in the package root.
 */
/**
 * lib/pool.mjs — 每对话专属 API 池的存储层（api-master 第一阶段）
 *
 * 设计依据：每对话专属 API 池设计（2026-11-24 定稿）。
 *   - 单文件 ~/.dsh_rule_api_master_pools.json，顶层按 sessionId 分槽的 map；
 *   - 写入幂等：pool.set 全量替换该 sessionId 的槽位（整槽覆盖，不做字段级 merge），
 *     写前校验 schema；文件写用「写临时文件＋rename 原子替换」防半写；
 *   - 进程内内存 map：保存时写盘＋更新内存；pool.get 走内存零文件 IO；插件重启时回载
 *     （load 失败→视为空 map 并报错日志，不崩）；
 *   - 跨会话写合并：写前重读文件合并（read-modify-write 持一把进程内互斥锁，
 *     风险 2 的第一阶段缓解；跨进程并写标注为已知边界）；
 *   - 孤儿清理：第一阶段不做自动清理（无消费方），README 注明待办。
 *
 * 槽位 schema（2026-12-02 会话池粒度改 API，设计决定「粒度必须是 api」）：
 *   { useSystem: boolean, configureTeam: boolean, configureTask: boolean,
 *     apis: [{ name: string, main: string, team: string, task: string }], updatedAt: number }
 * main/team/task 为字符串槽位：勾选（允许该 API 用于该席位）存勾选键、不勾存空字符串。
 * 勾选键自 2026-12-02 起为 `provider::model`（API 级，与全局池 keyOf 同形）；不含 `::` 的裸 provider
 * 值＝旧版 provider 级行（命中该 provider 下任何 model），服务端 normalize 不改写、原样保留（匹配层
 * lib/adapter/api-pool.mjs sessionPoolAllows 兼容双形态）。name 字段为显示标签（新行 `provider · model`，
 * 旧行＝provider 名），不参与匹配。面板是勾选框形态（设计决定）。
 *
 * 顶层可选键 seatRoles（2026-12-09「按席位手动修改定位」）：{ [sessionId]: { main?, team?, task? } }，
 * 值＝定位标识（角色名，非空字符串 ≤64）。作用：用户手动指定某会话某席位按哪个定位参与 presetTaskMap
 * 映射（用户手选最高优先）；空/缺键＝无覆盖（自动判定）。只影响任务类型判定（带图仍走多模态），不碰
 * 会话池允许集。旧文件无此键＝无覆盖（schema 版本不变，双向兼容：旧版插件读新文件忽略此键）。
 */

import nodeFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { bumpConfig } from './config-signal.mjs';
import { resolveStatePath } from './state-path.mjs';

/** 状态文件名（新名，落 $DSH_HOME/data/plugins/api-master/ 下；与生产 profile 显式配置一致）。 */
export const STATE_FILE_NAME = 'api-master-pools.json';
/** 旧版文件名（历史行为：带点前缀、直接落在用户主目录根；仅用于迁移识别）。 */
export const LEGACY_STATE_FILENAME = '.dsh_rule_api_master_pools.json';
/** 旧版存储文件路径（单文件 ~/.dsh_rule_api_master_pools.json，静态引用：仅供迁移识别与文档引用）。
 *  真实缺省路径不再用本常量：createPoolStore / normalizeConfig 均经 resolveStatePath(STATE_FILE_NAME, { legacyFileName })
 *  按 DSH_HOME 解析（目标 = $DSH_HOME/data/plugins/api-master/api-master-pools.json，DSH_HOME 缺省 ~/.dsh）。
 *  面板写 / 钩子读经 store 同一文件：两侧共用同一 store 实例的 statePath，部署方改 statePath 时只改这一处。 */
export const DEFAULT_STATE_PATH = path.join(os.homedir(), LEGACY_STATE_FILENAME);
/** 文件 schema 版本（顶层 version 字段）。 */
export const SCHEMA_VERSION = 1;
/** 席位常量（面板三列与 resolve 继承共用）。 */
export const SEATS = Object.freeze(['main', 'team', 'task']);
/** 席位定位覆盖（2026-12-09「按席位手动修改定位」）：文件顶层可选键 seatRoles 的单值上限（字符数）。
 *  值＝定位标识（角色名，如 'expert-team-architect'、'ptc'），用户手动指定某会话某席位按哪个定位参与
 *  presetTaskMap 映射；空＝无覆盖（自动判定）。 */
export const SEAT_ROLE_MAX_LENGTH = 64;

/** 校验席位定位值：非空字符串、trim 后 1..SEAT_ROLE_MAX_LENGTH 字符。返回 trim 后的值或 null（非法）。 */
export function normalizeSeatRole(role) {
  if (typeof role !== 'string') return null;
  const trimmed = role.trim();
  if (trimmed === '' || trimmed.length > SEAT_ROLE_MAX_LENGTH) return null;
  return trimmed;
}

/**
 * 校验单个槽位对象（pool.set 的 pool 参数体）。
 * 校验失败返回 { ok: false, errors: string[] }（不抛错，由 API 层折 400）。
 * 规则（schema 校验 ＋ 风险 1；2026-12-02 会话池粒度改 API 的兼容口径）：
 *   - useSystem / configureTeam / configureTask 必须是布尔；
 *   - apis 必须是数组；元素必须是对象且 name 为非空字符串；name 不得重复；
 *   - main / team / task 必须是字符串：空串＝不勾选；非空＝勾选键——允许 `provider::model`（API 级新键）
 *     与裸 provider（旧版 provider 级行值）两种形态，均放行（validate 不限制勾选键格式，
 *     唯一硬约束＝非空串必须可空、格式由匹配层 sessionPoolAllows 兼容解释，不强转）；
 *   - 未知字段忽略（向前兼容）；updatedAt 由服务端 pool.set 覆盖，不要求调用方给。
 */
export function validatePool(pool) {
  const errors = [];
  const fail = (message) => errors.push(message);
  if (!pool || typeof pool !== 'object' || Array.isArray(pool)) {
    return { ok: false, errors: ['pool must be an object'] };
  }
  for (const key of ['useSystem', 'configureTeam', 'configureTask']) {
    if (typeof pool[key] !== 'boolean') {
      fail(`${key} must be a boolean`);
    }
  }
  if (!Array.isArray(pool.apis)) {
    fail('apis must be an array');
  } else {
    const seen = new Set();
    for (const [index, entry] of pool.apis.entries()) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        fail(`apis[${index}] must be an object`);
        continue;
      }
      if (typeof entry.name !== 'string' || entry.name.trim() === '') {
        fail(`apis[${index}].name must be a non-empty string`);
      } else if (seen.has(entry.name)) {
        fail(`apis[${index}].name duplicated: ${entry.name}`);
      } else {
        seen.add(entry.name);
      }
      for (const seat of SEATS) {
        if (typeof entry[seat] !== 'string') {
          fail(`apis[${index}].${seat} must be a string (empty = unchecked)`);
        }
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * 继承语义 resolve：未单独配置的席位镜像主对话列。
 *   - main 列原样；
 *   - configureTeam=false → team 列有效值 = main 列值（镜像，只读）；
 *   - configureTask=false → task 列有效值 = main 列值；
 *   - configure*=true → 该列独立值。
 * 返回 { main, team, task } 三个 { name, value } 数组；pool 为 null（无槽位＝系统默认）
 * 时三列全部为空数组。
 */
export function resolveEffectiveApis(pool) {
  if (!pool || typeof pool !== 'object') return { main: [], team: [], task: [] };
  const rows = Array.isArray(pool.apis) ? pool.apis : [];
  const pick = (seat) => rows.map((row) => ({ name: row.name, value: typeof row[seat] === 'string' ? row[seat] : '' }));
  // 继承链（设计决定 2026-12-02）：任务席默认继承团队席，团队席默认继承主对话。
  // 团队席未单独配置 → 用 main 列；任务席未单独配置 → 用团队席的有效列（而非直接跳到 main）。
  const teamEffective = pool.configureTeam === true ? pick('team') : pick('main');
  const taskEffective = pool.configureTask === true ? pick('task') : teamEffective;
  return {
    main: pick('main'),
    team: teamEffective,
    task: taskEffective,
  };
}

/** 校验 sessionId（风险 1：非空字符串，否则整文件可能被空键污染）。 */
export function validSessionId(sessionId) {
  return typeof sessionId === 'string' && sessionId.trim() !== '';
}

/**
 * 创建存储实例（内存 map + 原子落盘 + 进程内写互斥）。
 *
 * 启动横幅（构造时打一次）：`[api-master] state=<path> exists=<bool>`，落盘位置对账用（面板写 /
 * 钩子读必须指向同一文件）。`onDebug` 可注入日志出口（默认 console.log）；为 null/非函数时静默。
 *
 * @param {object} [options]
 * @param {string} [options.statePath] 状态文件路径（测试注入临时目录）。
 * @param {object} [options.fs] 文件系统实现（默认 node:fs；测试注入替身模拟 rename 失败）。
 * @param {(message: string) => void} [options.onError] 回载失败日志（默认静默；插件装配时接
 *   ctx.logger，遵循「load 失败→视为空 map 并报错日志，不崩」）。
 * @param {typeof console.log} [options.onDebug] 启动横幅出口（默认 console.log）。
 * @returns {{ get, set, clear, load, snapshot, statePath }}
 */
export function createPoolStore({ statePath = resolveStatePath(STATE_FILE_NAME, { legacyFileName: LEGACY_STATE_FILENAME }), fs = nodeFs, onError = null, onDebug = console?.log?.bind?.(console) ?? null } = {}) {
  /** 内存 map：pools（顶层为按 sessionId 键的 map）。 */
  let pools = new Map();
  /** 内存 map：seatRoles（2026-12-09 席位定位覆盖；按 sessionId 键 → { main?, team?, task? }）。
   *  旧文件无此键＝无覆盖（可选键，schema 版本不变）；回载时跳过非法条目（坏值不致 load 失败）。 */
  let seatRoles = new Map();

  const report = (message) => {
    if (typeof onError === 'function') {
      try { onError(message); } catch { /* 日志失败不影响主流程 */ }
    }
  };

  /** 读整个文件（失败/非法 → null，不抛）。 */
  const readFile = () => {
    let text;
    try {
      text = fs.readFileSync(statePath, 'utf8');
    } catch {
      return null; // 文件不存在（首存）或不可读
    }
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      return parsed;
    } catch {
      return null; // 半写/损坏：按空文件处理（rename 原子写防半写，此为兜底）
    }
  };

  /** 从盘回载（load 失败→空 map＋报错日志，不崩）。返回回载的槽位数。 */
  const load = () => {
    const parsed = readFile();
    pools = new Map();
    seatRoles = new Map();
    if (parsed && parsed.pools && typeof parsed.pools === 'object' && !Array.isArray(parsed.pools)) {
      for (const [sessionId, pool] of Object.entries(parsed.pools)) {
        const { ok } = validatePool(pool);
        if (ok) pools.set(sessionId, pool);
      }
    }
    // 席位定位覆盖（可选键；旧文件无此键 → 空 map＝无覆盖）。逐条校验：键＝合法 sessionId、
    // 席位 ∈ SEATS、值＝非空字符串 ≤ 上限；非法条目跳过不致 load 失败（手改坏文件兜底）。
    if (parsed && parsed.seatRoles && typeof parsed.seatRoles === 'object' && !Array.isArray(parsed.seatRoles)) {
      for (const [sessionId, entry] of Object.entries(parsed.seatRoles)) {
        if (!validSessionId(sessionId) || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const clean = {};
        for (const seat of SEATS) {
          const role = normalizeSeatRole(entry[seat]);
          if (role !== null) clean[seat] = role;
        }
        if (Object.keys(clean).length > 0) seatRoles.set(sessionId, clean);
      }
    }
    if (parsed === null) {
      try {
        fs.statSync(statePath);
        report(`api-master: 状态文件存在但不可解析，按空 map 处理（${statePath}）`);
      } catch { /* 文件不存在属正常首存，不报 */ }
    }
    return pools.size;
  };

  /**
   * 原子写（写临时文件＋rename 原子替换防半写）。
   * 写前把磁盘上其它 sessionId 的槽位合并进来（进程外并发写的第一阶段缓解）。
   * seatRoles 顶层键同写（2026-12-09；旧版插件读新文件只取 pools、忽略 seatRoles，双向兼容）。
   */
  const persist = (mergedPools, mergedSeatRoles) => {
    const body = {
      version: SCHEMA_VERSION,
      pools: Object.fromEntries(mergedPools),
      seatRoles: Object.fromEntries(mergedSeatRoles),
    };
    const tmp = `${statePath}.tmp-${process.pid}-${randomUUID()}`;
    const dir = path.dirname(statePath);
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* 已存在或不可建：交给后续写报错 */ }
    fs.writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, 'utf8');
    try {
      fs.renameSync(tmp, statePath);
    } catch (error) {
      // rename 失败：清理临时文件，旧文件保持原样（单测「模拟 rename 失败不损旧文件」断言此路径）
      try { fs.unlinkSync(tmp); } catch { /* 清理失败不放大 */ }
      throw error;
    }
  };

  /** 进程内写互斥（promise 链）：同一进程内的 pool.set/pool.clear/seatRole 写串行化，
   *  每次写前重读盘上文件合并（read-modify-write）。mutate 收两个盘上 map（pools、seatRoles），
   *  返回 { pools, seatRoles }（落盘并写内存）或 null（调用方放弃，如校验失败）。 */
  let writeChain = Promise.resolve();
  const serializedWrite = (mutate) => {
    const run = async () => {
      const disk = readFile();
      const validMap = (value) => {
        return value && typeof value === 'object' && !Array.isArray(value)
          ? new Map(Object.entries(value))
          : new Map();
      };
      const diskPools = validMap(disk?.pools);
      const diskSeatRoles = validMap(disk?.seatRoles);
      const next = mutate(diskPools, diskSeatRoles);
      if (next === null) return null; // 调用方放弃（如校验失败）
      persist(next.pools, next.seatRoles);
      pools = next.pools;
      seatRoles = next.seatRoles;
      return next;
    };
    writeChain = writeChain.then(run, run);
    return writeChain;
  };

  load();

  // 启动横幅：打落盘位置与存在性（面板写 / 钩子读经 store 同一文件，见 DEFAULT_STATE_PATH 注释）。
  // 失败静默（onDebug 不可用/stat 异常均不打断构造）。
  try {
    let exists = false;
    try { exists = fs.statSync(statePath) !== undefined; } catch { exists = false; }
    if (typeof onDebug === 'function') onDebug(`[api-master] state=${statePath} exists=${exists}`);
  } catch { /* 横幅失败不影响存储功能 */ }

  return {
    statePath,
    /** pool.get：走内存（不做文件 IO）。未配置返回 null。 */
    get(sessionId) {
      return pools.get(sessionId) ?? null;
    },
    /** pool.list：列出所有已配槽位（生效预览用；按内存快照，不触盘）。 */
    list() {
      return [...pools.entries()].map(([sessionId, pool]) => ({ sessionId, pool }));
    },
    /**
     * pool.set：整槽覆盖写（幂等）。schema 校验失败→ { ok:false, errors }，不落盘；
     * 成功→ { ok:true, pool }（pool 为落盘后的槽位，updatedAt 由本层盖上）。
     */
    async set(sessionId, pool) {
      if (!validSessionId(sessionId)) {
        return { ok: false, errors: ['sessionId must be a non-empty string'] };
      }
      const { ok, errors } = validatePool(pool);
      if (!ok) return { ok: false, errors };
      const normalized = {
        useSystem: pool.useSystem === true,
        configureTeam: pool.configureTeam === true,
        configureTask: pool.configureTask === true,
        apis: pool.apis.map((row) => ({
          name: row.name,
          main: String(row.main ?? ''),
          team: String(row.team ?? ''),
          task: String(row.task ?? ''),
        })),
        updatedAt: Date.now(),
      };
      const next = await serializedWrite((diskPools, diskSeatRoles) => {
        diskPools.set(sessionId, normalized);
        return { pools: diskPools, seatRoles: diskSeatRoles };
      });
      bumpConfig('sessionPool');
      return { ok: true, pool: next.pools.get(sessionId) };
    },
    /**
     * pool.clear：删除单会话槽位（语义限定删除单会话槽位，不做全局清空）。
     * 幂等：槽位不存在也返回 ok（面板「重置为默认」按钮真实需求）。
     */
    async clear(sessionId) {
      if (!validSessionId(sessionId)) {
        return { ok: false, errors: ['sessionId must be a non-empty string'] };
      }
      let existed = false;
      const next = await serializedWrite((diskPools, diskSeatRoles) => {
        existed = diskPools.has(sessionId);
        diskPools.delete(sessionId);
        return { pools: diskPools, seatRoles: diskSeatRoles };
      });
      bumpConfig('sessionPool');
      return { ok: true, existed, sessionId, remaining: next instanceof Object && next.pools instanceof Map ? next.pools.size : 0 };
    },
    /**
     * seatRole.get（2026-12-09 席位定位覆盖）：读某会话的覆盖 { main?, team?, task? }；无覆盖返回 null。
     * 走内存（不做文件 IO）。值＝trim 后的定位标识（非空）。
     */
    getSeatRoles(sessionId) {
      const entry = seatRoles.get(sessionId);
      return entry && typeof entry === 'object' ? { ...entry } : null;
    },
    /**
     * seatRole.set（2026-12-09）：设/清某会话某席位的定位覆盖。
     *   - seat ∈ SEATS（非法 → { ok:false, errors }）；
     *   - role 非空字符串（trim 后 1..SEAT_ROLE_MAX_LENGTH）→ 设覆盖；
     *   - role 为 null / 空白串 → 清除该席位覆盖（该会话条目清空时整条删除）；
     *   - 全部席位清空后该 sessionId 的条目不残留（无覆盖＝回自动判定）。
     * 写盘走同一 serializedWrite（read-modify-write 合并磁盘其它会话数据）＋bumpConfig('seatRole')。
     */
    async setSeatRole(sessionId, seat, role) {
      if (!validSessionId(sessionId)) {
        return { ok: false, errors: ['sessionId must be a non-empty string'] };
      }
      if (!SEATS.includes(seat)) {
        return { ok: false, errors: [`seat must be one of ${SEATS.join('|')}`] };
      }
      const clearing = role === null || role === undefined || (typeof role === 'string' && role.trim() === '');
      let trimmed = '';
      if (!clearing) {
        const normalized = normalizeSeatRole(role);
        if (normalized === null) {
          return { ok: false, errors: [`role must be a non-empty string (max ${SEAT_ROLE_MAX_LENGTH} chars) or empty/null to clear`] };
        }
        trimmed = normalized;
      }
      const next = await serializedWrite((diskPools, diskSeatRoles) => {
        const entry = { ...(diskSeatRoles.get(sessionId) ?? {}) };
        if (clearing) delete entry[seat];
        else entry[seat] = trimmed;
        if (Object.keys(entry).length === 0) diskSeatRoles.delete(sessionId);
        else diskSeatRoles.set(sessionId, entry);
        return { pools: diskPools, seatRoles: diskSeatRoles };
      });
      bumpConfig('seatRole');
      const entry = next.seatRoles.get(sessionId);
      return { ok: true, sessionId, seat, seatRoles: entry && typeof entry === 'object' ? { ...entry } : {} };
    },
    /** seatRoles 只读快照（测试断言用）：plain object。 */
    seatRolesSnapshot() {
      return Object.fromEntries([...seatRoles.entries()].map(([k, v]) => [k, { ...v }]));
    },
    /** 回载（插件重启场景/测试用）。 */
    load,
    /** 只读快照（测试断言用）。 */
    snapshot() {
      return Object.fromEntries(pools);
    },
  };
}
