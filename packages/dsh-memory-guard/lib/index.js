/**
 * packages/dsh-memory-guard/lib/index.js — 会话冷逐出插件（封堵宿主 SessionStore 无界增长）
 *
 * 背景（reports/MEMORY_LEAK_AUDIT.md §一.A.1、§五.1）：宿主 `SessionStore.store = new Map()`
 * （dsh-session/lib/index.js:1724）终身持有全部活会话（各含全量事件数组与 projectedMessages），
 * 无任何淘汰——长驻 GUI 下内存按「活会话数 × 事件量」单调增长，GC 不回落。用户裁决：独立插件封堵。
 *
 * 可行性判定（B 案，动笔前只读核验，2026-11-22）：
 *   - A 案不成立：SessionStore 无公开 dispose/evict/release/close（公开面＝registerMessageProjection/
 *     create/prepare/enter/announce/flush/get/list/fork，dsh-session/lib/index.js:1738-2068）。
 *   - B 案成立：`store` 是公开 Map 字段（:1724）；每个 entry 上挂 `detach()`（:1882-1884），调用即走
 *     `detachEntered`（:1901-1908）——与「创建 fiber 卸载」完全相同的官方拆卸路径：store.delete、
 *     attachments 置空、`session/disposed` 广播（:1907 → emitDisposed :1944-1956）。
 *   - 从盘重入：GUI/消费方在 `agents.get` 与 `sessions.get` 双 miss 时走 `sessionQuery.observeSession`
 *     （盘）→ `agents.resume` 重建活会话（dsh-api-session-controller/lib/index.js:192-217 resolve、
 *     :283-317 resume、:328-378 claim；dsh-agent/lib/index.js:589-600「Load a persisted session and
 *     resume an agent on it」）。prepare 只在 store 仍有同 id 时抛错（dsh-session:1814），已逐出则无冲突。
 *   - 持久化安全：事件运行期经 writer.enqueueLive 异步落盘（dsh-session-persistence-jsonl:421-424）；
 *     `session/disposed` 触发 writer.close() 排干缓冲（:434-440）。本插件逐出前还先调公开 `flush`
 *     （dsh-session:1970-1987）兜底，flush 抛错则放弃本次逐出（保守跳过，不重试）。
 *   - 防误删：外部逐出后，创建方 fiber 卸载时再触发 detachEntered，被 `store.get(entry.id) !== entry`
 *     检查挡住（dsh-session:1903-1904）——即使同 id 会话已被 resume 重建也不会误删新会话。
 *
 * 冷会话判定（两条件同时满足才逐出）：
 *   1) `ctx.agents.get(sessionId) === undefined`——会话 id 不在任何活跃 agent 上（与
 *      dsh-api-session-controller liveAgent 同款用法，lib/index.js:278-281）。逐出挂活跃 agent 的会话
 *      会经 agent-loop 的 session/disposed→checkReleased 释放 agent（dsh-agent-loop:1438），必须避开。
 *   2) 最近事件（末事件 time，无事件则 header.createdAt，dsh-session:1539/:1564/:1834）距今超过
 *      idleHours（默认 2 小时）。
 *
 * 已知边界（README 详述）：逐出后首次访问有冷读代价（zstd 日志解压+全事件折叠，审计 §一.A.5）；
 * entry.detach() 属「对象上可达但未文档化」的接口面，dsh-session 升级需复核。
 *
 * 紧急停用开关（红线卡 rev-067：热加载型生产插件必须自带，不得依赖改代码止血）：
 * 环境变量 MEMORY_GUARD_DISABLE 非空白，或停用标志文件（默认 ~/.dsh/memory-guard.disabled）存在
 * ——满足其一即不注册定时器、扫描直通。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const name = 'memory-guard';
export const inject = ['sessions', 'agents']; // 扫描需两个服务句柄就位（cordis 保证 apply 时可用）

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** 台账默认路径＝包内 state/evidence/（经 profile file: 硬链接挂载后相对路径会指向 profile 内部，
 *  部署时必须显式传 config.ledgerPath 指回仓库路径——同 model-switch-signal 的做法，见其 :36-38）。 */
export const DEFAULT_LEDGER_PATH = path.resolve(HERE, '..', '..', 'state', 'evidence', 'memory-guard.jsonl');
/** 停用标志文件默认路径（存在即停用）。 */
export const DEFAULT_DISABLE_MARKER_PATH = path.join(os.homedir(), '.dsh', 'memory-guard.disabled');

/** 判定依据常量——全部公开导出，禁止隐藏数值（任务书要求）。 */
export const DEFAULT_SCAN_INTERVAL_MS = 15 * 60 * 1000; // 扫描间隔默认 15 分钟
export const DEFAULT_IDLE_HOURS = 2;                    // 冷会话窗口默认 2 小时
export const MIN_SCAN_INTERVAL_MS = 60 * 1000;          // 扫描间隔下限 1 分钟（防把毫秒当秒误配）
export const MS_PER_HOUR = 3_600 * 1000;                // 小时→毫秒换算（唯一换算点）

export const DEFAULTS = Object.freeze({
  scanIntervalMs: DEFAULT_SCAN_INTERVAL_MS,
  idleHours: DEFAULT_IDLE_HOURS,
  ledgerPath: DEFAULT_LEDGER_PATH,
  disableMarkerPath: DEFAULT_DISABLE_MARKER_PATH,
  dryRun: false,
});

/** config 归一：缺省/非法回落默认值（数值须为有限数且不低于下限；idleHours 允许 0＝立即冷）。 */
export function normalizeConfig(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const num = (value, fallback, min) => (Number.isFinite(value) && value >= min ? value : fallback);
  const str = (value, fallback) => (typeof value === 'string' && value.trim() !== '' ? path.resolve(value.trim()) : fallback);
  return {
    scanIntervalMs: num(r.scanIntervalMs, DEFAULTS.scanIntervalMs, MIN_SCAN_INTERVAL_MS),
    idleHours: num(r.idleHours, DEFAULTS.idleHours, 0),
    ledgerPath: str(r.ledgerPath, DEFAULTS.ledgerPath),
    disableMarkerPath: str(r.disableMarkerPath, DEFAULTS.disableMarkerPath),
    dryRun: r.dryRun === true,
  };
}

/** 紧急停用开关：env 非空白或标志文件存在即停。 */
export function isDisabled(cfg) {
  const byEnv = process.env.MEMORY_GUARD_DISABLE;
  if (typeof byEnv === 'string' && byEnv.trim() !== '') return true;
  try {
    return fs.existsSync(cfg.disableMarkerPath);
  } catch {
    return false;
  }
}

/** 会话最近活动时刻（毫秒）：末事件 time（O(1)，seq==数组索引，dsh-session _forkBoundary :2049-2055）；
 *  空会话回落 header.createdAt（store 构造时必填，:1834）；两者皆缺视为「热」（返回 Infinity，不逐）。 */
function lastActivityAt(session) {
  try {
    const last = session.eventAt(session.seq - 1);
    if (last !== undefined && Number.isFinite(last.time)) return last.time;
  } catch { /* 越界/形态异常走 fallback */ }
  const created = session.header?.createdAt;
  return Number.isFinite(created) ? created : Infinity;
}

/** 台账追加（JSONL）。写失败静默——台账不可写不影响逐出主功能（同 model-switch-signal ledgerAppend 口径）。 */
function ledgerAppend(file, record) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
  } catch { /* 见上 */ }
}

/** 读台账（测试/巡检用）：按行解析 JSON，坏行跳过。 */
export function readLedger(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '')
      .map((line) => { try { return JSON.parse(line); } catch { return null; } })
      .filter((record) => record !== null);
  } catch {
    return [];
  }
}

/**
 * 执行一次扫描（导出供测试与手动触发复用；apply 的定时器只是周期调用它）。
 * 逐出仅限冷会话；逐出失败的会话跳过并记错误行，不重试；扫描全程不抛错（异常上抛由调用方记 warn）。
 * @param {object} ctx 宿主 cordis ctx（需 sessions/agents 两个服务）
 * @param {object} cfg normalizeConfig 的产物
 * @returns {Promise<{scanned:number, evicted:number, failed:number, skippedActive:number, skippedRecent:number, storeSizeBefore:number, storeSizeAfter:number}>}
 */
export async function scanOnce(ctx, cfg) {
  const { sessions, agents } = ctx;
  const now = Date.now();
  const idleMs = cfg.idleHours * MS_PER_HOUR;
  const storeSizeBefore = sessions.store.size;
  // 进程内视角：与宿主外 MEM_MONITOR 采样对应的 rss/heapUsed/external（任务书要求，每次扫描一行）
  ledgerAppend(cfg.ledgerPath, {
    event: 'scan',
    at: new Date(now).toISOString(),
    storeSize: storeSizeBefore,
    rss: process.memoryUsage().rss,
    heapUsed: process.memoryUsage().heapUsed,
    external: process.memoryUsage().external,
  });
  let evicted = 0;
  let failed = 0;
  let skippedActive = 0;
  let skippedRecent = 0;
  // 快照后遍历：detach 会改 store，不能边遍历边删
  const entries = [...sessions.store.values()];
  for (const entry of entries) {
    const sessionId = entry.id;
    if (agents.get(sessionId) !== undefined) { skippedActive += 1; continue; } // 活跃 agent 关联：不逐
    const lastAt = lastActivityAt(entry.session);
    if (now - lastAt < idleMs) { skippedRecent += 1; continue; } // 最近事件在窗内：不逐
    if (cfg.dryRun) {
      ledgerAppend(cfg.ledgerPath, {
        event: 'evict-dryrun', at: new Date().toISOString(), sessionId,
        lastEventAt: Number.isFinite(lastAt) ? new Date(lastAt).toISOString() : null,
        evicted: false, reason: 'dry-run',
      });
      continue;
    }
    ledgerAppend(cfg.ledgerPath, {
      event: 'evict-before', at: new Date().toISOString(), sessionId,
      lastEventAt: Number.isFinite(lastAt) ? new Date(lastAt).toISOString() : null,
      evicted: true, storeSizeBefore: sessions.store.size,
    });
    try {
      // 先冲盘（公开 API，dsh-session:1970-1987）：把缓冲事件交给 durability 监听者；抛错→放弃逐出
      await sessions.flush(entry.session);
      // 官方拆卸路径（entry.detach → detachEntered）：store.delete + attachments 置空 + session/disposed 广播
      entry.detach();
    } catch (error) {
      failed += 1;
      ledgerAppend(cfg.ledgerPath, {
        event: 'evict-failed', at: new Date().toISOString(), sessionId,
        lastEventAt: Number.isFinite(lastAt) ? new Date(lastAt).toISOString() : null,
        evicted: false, storeSizeBefore: sessions.store.size,
        error: String(error?.message ?? error),
      });
      continue; // 跳过且不重试
    }
    evicted += 1;
    ledgerAppend(cfg.ledgerPath, {
      event: 'evict-after', at: new Date().toISOString(), sessionId,
      lastEventAt: Number.isFinite(lastAt) ? new Date(lastAt).toISOString() : null,
      evicted: true, storeSizeBefore, storeSizeAfter: sessions.store.size,
    });
  }
  return {
    scanned: entries.length,
    evicted,
    failed,
    skippedActive,
    skippedRecent,
    storeSizeBefore,
    storeSizeAfter: sessions.store.size,
  };
}

/** 停定时器：兼容 cordis effect disposer（函数）、带 dispose() 的对象、原生 timer id 三种形态。 */
function stopTimer(timer) {
  try {
    if (typeof timer === 'function') { timer(); return; } // cordis setInterval 返回值（effect disposer）
    if (timer && typeof timer.dispose === 'function') { timer.dispose(); return; }
    if (timer !== undefined && timer !== null) clearInterval(timer); // 原生回退
  } catch { /* 重复清理无害 */ }
}

/**
 * 插件入口。注册 cordis 定时器（ctx.setInterval 随插件 fiber 卸载自动 clearInterval，
 * cordis-plugin-timer/lib/index.js:48-54），周期执行 scanOnce；返回带 stop() 的控制句柄
 * （cordis 不识别该返回值，仅供测试与手动停表；生产清理以 fiber 卸载为准）。
 * @param {object} ctx 宿主 cordis ctx
 * @param {object} [config] 插件 config（profile 传入；见 normalizeConfig）
 */
export function apply(ctx, config) {
  const cfg = normalizeConfig(config);
  if (isDisabled(cfg)) {
    try { ctx.logger?.warn?.('memory-guard: 停用开关生效（MEMORY_GUARD_DISABLE 或标志文件），不注册定时器'); } catch { /* logger 可缺 */ }
    return { disabled: true, stop() {} };
  }
  let scanning = false;
  const tick = async () => {
    if (scanning) return; // 防重入：上一轮未完则跳过本次 tick
    scanning = true;
    try {
      await scanOnce(ctx, cfg);
    } catch (error) {
      try { ctx.logger?.warn?.(`memory-guard: scan failed: ${String(error?.message ?? error)}`); } catch { /* 同上 */ }
    } finally {
      scanning = false;
    }
  };
  const register = typeof ctx.setInterval === 'function'
    ? ctx.setInterval.bind(ctx)
    : (callback, delay) => setInterval(callback, delay); // timer 服务缺席时原生回退（README 部署前提）
  const timer = register(() => { void tick(); }, cfg.scanIntervalMs);
  return {
    disabled: false,
    scan: () => tick(),
    stop: () => stopTimer(timer),
    config: cfg,
  };
}
