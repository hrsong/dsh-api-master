/**
 * tests/memory-guard.test.mjs — packages/dsh-memory-guard 单元测试
 *
 * 对象（任务书五项＋一补充）：①冷会话被逐出且台账两行；②活跃 agent 关联的会话不逐；③最近事件在窗内的
 * 会话不逐；④逐出（detach）抛错被吞且记错误行；⑤定时器随插件 dispose 清理；补充⑥flush 抛错同样跳过
 * 逐出（保守路径）。另在①中断言 scan 行携带 process.memoryUsage 的 rss/heapUsed/external。
 *
 * 隔离：台账与停用标志全部指向 os.tmpdir() 临时目录；不触宿主、不触在役 profile/state。
 *
 * mock 基件（对照宿主真实形态，见 lib/index.js 头注可行性判定一节）：
 *   - sessions.store 为真 Map，entry 形态＝{id, session, detach()}——detach 即官方拆卸路径的 mock 投影
 *     （真实路径 dsh-session/lib/index.js:1882-1884 entry.detach → detachEntered :1901-1908）；
 *   - session.eventAt(seq)/seq/header.createdAt 与 dsh-session 同构（seq==数组索引，事件带毫秒 time）；
 *   - agents.get(id) 对照 dsh-agent/lib/index.js:725-727（miss 返回 undefined）；
 *   - sessions.flush 对照 dsh-session:1970-1987（async，可注入抛错）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  name, inject, apply, scanOnce, normalizeConfig, readLedger, isDisabled,
  DEFAULTS, DEFAULT_SCAN_INTERVAL_MS, DEFAULT_IDLE_HOURS, MIN_SCAN_INTERVAL_MS,
} from '../../packages/dsh-memory-guard/lib/index.js';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-guard-test-'));
delete process.env.MEMORY_GUARD_DISABLE; // 停用开关测试态必须干净（各用例按需注入）

const ledgerPath = path.join(TMP, 'memory-guard.jsonl');
const disableMarkerPath = path.join(TMP, 'memory-guard.disabled');
const cfgOf = (extra = {}) => normalizeConfig({ ledgerPath, disableMarkerPath, ...extra });

/** 造一个 mock 活会话 entry（含可注入行为的 detach/flush）。 */
function makeEntry(id, { lastEventTime, createdAt, onDetach, onFlush } = {}) {
  const events = (Array.isArray(lastEventTime) ? lastEventTime : [lastEventTime])
    .filter((t) => Number.isFinite(t))
    .map((time, i) => ({ seq: i, time, type: 'test/evt', data: {} }));
  const session = {
    id,
    header: { id, createdAt: Number.isFinite(createdAt) ? createdAt : events.at(-1)?.time ?? Date.now() },
    seq: events.length,
    eventAt: (seq) => events[seq],
    snapshotEvents: () => [...events],
  };
  const entry = {
    id,
    session,
    detach() { if (onDetach) onDetach(); }, // store 绑定由 makeCtx 装配（onDetach 抛错则不删，对应真实 detachEntered :1905 未达）
  };
  return entry;
}

/** 造 mock ctx：sessions（store/flush）＋agents（get）。activeAgentIds 命中的 id 视为挂活跃 agent。 */
function makeCtx({ entries = [], activeAgentIds = [], onFlush } = {}) {
  const store = new Map(entries.map((entry) => [entry.id, entry]));
  for (const entry of entries) {
    const userDetach = entry.detach; // 保留 onDetach 注入，绑定真实 store 删除
    entry.detach = () => { userDetach(); store.delete(entry.id); };
  }
  const flushCalls = [];
  return {
    store,
    flushCalls,
    sessions: {
      store,
      get: (id) => store.get(id)?.session,
      async flush(session) {
        flushCalls.push(session.id);
        if (onFlush) onFlush(session);
        return true;
      },
    },
    agents: {
      get: (id) => (activeAgentIds.includes(id) ? { id, session: store.get(id)?.session } : undefined),
    },
  };
}

test('① 冷会话被逐出，且台账有 evict-before/evict-after 两行（含 memoryUsage 的 scan 行）', async () => {
  fs.rmSync(ledgerPath, { force: true });
  const now = Date.now();
  const cold = makeEntry('session-cold', { lastEventTime: now - 3 * 3_600_000 }); // 末事件 3h 前 > 2h 窗
  const ctx = makeCtx({ entries: [cold] });
  const result = await scanOnce(ctx, cfgOf());
  assert.equal(ctx.store.has('session-cold'), false, '冷会话应已从 store 逐出');
  assert.equal(result.evicted, 1);
  assert.equal(result.storeSizeBefore, 1);
  assert.equal(result.storeSizeAfter, 0);
  const rows = readLedger(ledgerPath);
  const scanRow = rows.filter((r) => r.event === 'scan');
  assert.equal(scanRow.length, 1, '每次扫描恰一行 scan');
  for (const field of ['rss', 'heapUsed', 'external']) {
    assert.ok(Number.isFinite(scanRow[0][field]), `scan 行缺 ${field}`);
  }
  const evictRows = rows.filter((r) => r.sessionId === 'session-cold');
  assert.equal(evictRows.length, 2, '逐出前后各一行');
  const [before, after] = evictRows;
  assert.equal(before.event, 'evict-before');
  assert.equal(before.evicted, true);
  assert.equal(before.storeSizeBefore, 1);
  assert.equal(after.event, 'evict-after');
  assert.equal(after.evicted, true);
  assert.equal(after.storeSizeBefore, 1);
  assert.equal(after.storeSizeAfter, 0);
  assert.equal(typeof after.lastEventAt, 'string', 'lastEventAt 记 ISO 时刻');
});

test('② 活跃 agent 关联的会话不逐（agents.get 命中即跳过，无台账行）', async () => {
  fs.rmSync(ledgerPath, { force: true });
  const now = Date.now();
  const busy = makeEntry('session-busy', { lastEventTime: now - 3 * 3_600_000 }); // 够冷但挂活跃 agent
  const ctx = makeCtx({ entries: [busy], activeAgentIds: ['session-busy'] });
  const result = await scanOnce(ctx, cfgOf());
  assert.equal(ctx.store.has('session-busy'), true, '活跃会话不得逐出');
  assert.equal(result.evicted, 0);
  assert.equal(result.skippedActive, 1);
  assert.equal(readLedger(ledgerPath).some((r) => r.sessionId === 'session-busy'), false, '不逐即无逐出台账行');
});

test('③ 最近事件在窗内的会话不逐', async () => {
  fs.rmSync(ledgerPath, { force: true });
  const now = Date.now();
  const recent = makeEntry('session-recent', { lastEventTime: now - 30 * 60_000 }); // 30min 前 < 2h 窗
  const ctx = makeCtx({ entries: [recent] });
  const result = await scanOnce(ctx, cfgOf());
  assert.equal(ctx.store.has('session-recent'), true);
  assert.equal(result.evicted, 0);
  assert.equal(result.skippedRecent, 1);
  // 窗口径可调：idleHours 收到 0.1（6 分钟）后 30min 前的会话应判冷
  const ctx2 = makeCtx({ entries: [makeEntry('session-recent', { lastEventTime: now - 30 * 60_000 })] });
  const result2 = await scanOnce(ctx2, cfgOf({ idleHours: 0.1 }));
  assert.equal(ctx2.store.size, 0, 'idleHours=0.1 时 30min 前末事件的会话应被逐');
  assert.equal(result2.evicted, 1);
});

test('④ detach 抛错被吞、记错误行、会话跳过不重试', async () => {
  fs.rmSync(ledgerPath, { force: true });
  const now = Date.now();
  const bad = makeEntry('session-bad', {
    lastEventTime: now - 3 * 3_600_000,
    onDetach() { throw new Error('detach exploded'); },
  });
  const ctx = makeCtx({ entries: [bad, makeEntry('session-ok', { lastEventTime: now - 3 * 3_600_000 })] });
  const result = await scanOnce(ctx, cfgOf()); // 单次 scan 内坏会话不再重试，且不挡后续会话
  assert.equal(result.failed, 1);
  assert.equal(result.evicted, 1, '失败的会话不影响同轮其他冷会话');
  assert.equal(ctx.store.has('session-bad'), true, '抛错的会话仍在 store');
  assert.equal(ctx.store.has('session-ok'), false);
  const failed = readLedger(ledgerPath).filter((r) => r.event === 'evict-failed');
  assert.equal(failed.length, 1);
  assert.equal(failed[0].sessionId, 'session-bad');
  assert.equal(failed[0].evicted, false);
  assert.match(failed[0].error, /detach exploded/);
});

test('补充⑥ flush 抛错同样跳过逐出（保守：不 detach）', async () => {
  fs.rmSync(ledgerPath, { force: true });
  const now = Date.now();
  const cold = makeEntry('session-flushfail', { lastEventTime: now - 3 * 3_600_000 });
  const ctx = makeCtx({
    entries: [cold],
    onFlush() { throw new Error('flush failed'); },
  });
  const result = await scanOnce(ctx, cfgOf());
  assert.equal(result.failed, 1);
  assert.equal(ctx.store.has('session-flushfail'), true, 'flush 失败时不得 detach');
  assert.deepEqual(ctx.flushCalls, ['session-flushfail'], 'flush 确被调用过');
  const failed = readLedger(ledgerPath).filter((r) => r.event === 'evict-failed');
  assert.equal(failed.length, 1);
  assert.match(failed[0].error, /flush failed/);
});

test('⑤ 定时器随插件 dispose 清理；停用开关生效时不注册', () => {
  fs.rmSync(ledgerPath, { force: true });
  // cordis 形态：ctx.setInterval 返回 effect disposer（函数），fiber 卸载时由 cordis 调用
  const registered = [];
  const madeCtx = (base) => ({
    ...base,
    setInterval(callback, delay) {
      registered.push({ callback, delay, disposed: false });
      return () => { registered.at(-1).disposed = true; };
    },
  });
  const ctx = madeCtx(makeCtx({}));
  const handle = apply(ctx, cfgOf());
  assert.equal(handle.disabled, false);
  assert.equal(registered.length, 1, '恰注册一个定时器');
  assert.equal(registered[0].delay, DEFAULT_SCAN_INTERVAL_MS, '默认间隔 15 分钟');
  handle.stop();
  assert.equal(registered[0].disposed, true, 'stop() 后定时器被清理（=cordis fiber 卸载同效）');
  // 停用开关：标志文件存在 → apply 不注册定时器
  fs.writeFileSync(disableMarkerPath, '', 'utf8');
  const before = registered.length;
  const disabledHandle = apply(ctx, cfgOf());
  assert.equal(disabledHandle.disabled, true);
  assert.equal(registered.length, before, '停用时不注册任何定时器');
  assert.equal(isDisabled(cfgOf()), true);
  fs.rmSync(disableMarkerPath, { force: true });
  // env 开关同效
  process.env.MEMORY_GUARD_DISABLE = '1';
  assert.equal(isDisabled(cfgOf()), true);
  delete process.env.MEMORY_GUARD_DISABLE;
  // 扫描回调本身可安全手触发（tick 直通 scanOnce）
  const ctx2 = madeCtx(makeCtx({}));
  const h2 = apply(ctx2, cfgOf());
  return h2.scan();
});

test('config 归一：默认值、下限与非法回落（判定依据无隐藏数值）', () => {
  assert.deepEqual(
    { scanIntervalMs: DEFAULTS.scanIntervalMs, idleHours: DEFAULTS.idleHours, dryRun: DEFAULTS.dryRun },
    { scanIntervalMs: 900_000, idleHours: 2, dryRun: false },
  );
  assert.equal(DEFAULT_SCAN_INTERVAL_MS, 15 * 60 * 1000);
  assert.equal(DEFAULT_IDLE_HOURS, 2);
  assert.equal(MIN_SCAN_INTERVAL_MS, 60_000);
  const cfg = normalizeConfig({ scanIntervalMs: 5_000, idleHours: -1, dryRun: true });
  assert.equal(cfg.scanIntervalMs, DEFAULT_SCAN_INTERVAL_MS, '低于下限（误配秒级）回落默认');
  assert.equal(cfg.idleHours, DEFAULT_IDLE_HOURS, '负数非法回落默认');
  assert.equal(cfg.dryRun, true, 'dryRun 仅接受显式 true');
  assert.equal(normalizeConfig({ scanIntervalMs: 120_000 }).scanIntervalMs, 120_000, '合法自定义生效');
  assert.equal(name, 'memory-guard');
  assert.deepEqual(inject, ['sessions', 'agents']);
});

test('补充⑦ dryRun 只记台账不逐出', async () => {
  fs.rmSync(ledgerPath, { force: true });
  const now = Date.now();
  const cold = makeEntry('session-dry', { lastEventTime: now - 3 * 3_600_000 });
  const ctx = makeCtx({ entries: [cold] });
  const result = await scanOnce(ctx, cfgOf({ dryRun: true }));
  assert.equal(ctx.store.has('session-dry'), true, 'dryRun 不得逐出');
  assert.equal(result.evicted, 0);
  const rows = readLedger(ledgerPath).filter((r) => r.sessionId === 'session-dry');
  assert.deepEqual(rows.map((r) => r.event), ['evict-dryrun']);
});
