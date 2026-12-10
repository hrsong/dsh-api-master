/**
 * tests/adapter/kick-schedule.test.mjs — 启动点火节拍器（Q49：巡检接力死锁修复，2026-12-10）
 *
 * 背景（独立复验 reports/VERIFY_FINAL2_20261210.md P2 实证；HEAD 即有的缺陷）：旧实现拿「短链计时器句柄是否非空」
 * 当「短链是否还在跑」——500ms 短链打到第 20 次后不再派生新计时器，可句柄没清空，30s 巡检守卫
 * `if (kickTimerHolder.timer) return` 恒真 → 巡检永久跳过，unresolved 的 attempts 冻结在 20、lastAt 不再前进。
 *
 * 判据（回访席 Q49 验收原话：attempts 持续增长超 20 且 lastAt 持续刷新）在本套件的对应：
 *   KS1 短链到顶后巡检每拍都起批（回归点：旧逻辑此处一拍都起不了）——配合 KS7 与
 *        tests/e2e/parent-chain.realhost.mjs 的 D2（真宿主上 attempts>20 仍在涨）构成完整证据；
 *   KS7 真 apply() 接线、真时钟：首批立即跑、500ms 短链续试、dispose 后停。
 *
 * 层级如实标注：KS1-KS6 是纯节拍器逻辑（假时钟、注入 run），**不是行为级证据**；行为级看 KS7（接线）与真宿主 e2e。
 * 运行：node tests/adapter/kick-schedule.test.mjs（≈5s；无需宿主）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 环境隔离（同 active-comm.test.mjs 口径）：假家目录，状态/台账全落临时目录，不碰真实 ~/.dsh。
const ISOL_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'kick-sched-home-'));
process.env.USERPROFILE = ISOL_HOME;
process.env.HOME = ISOL_HOME;
process.env.DSH_HOME = ISOL_HOME;
for (const k of ['API_MASTER_DISABLE', 'LLM_PRE_SEND_DISABLE', 'API_MASTER_STATE_FILE', 'API_MASTER_REGISTRY_FILE', 'API_MASTER_LIMITS_FILE', 'LLM_PRE_SEND_STATE_FILE']) {
  delete process.env[k];
}

const { createKickScheduler, KICK_SHORT_CHAIN_MAX, KICK_SHORT_DELAY_MS, KICK_PATROL_MS } = await import('../../lib/adapter/kick-schedule.mjs');

/** 假时钟：timeout 排队（手动触发、可查在排个数），interval 登记回调（手动打拍）。 */
function fakeTimers() {
  const timeouts = [];
  const intervals = new Map();
  let seq = 0;
  return {
    setTimeout: (fn, ms) => { const id = ++seq; timeouts.push({ id, fn, ms, cleared: false }); return { id }; },
    clearTimeout: (handle) => { const entry = timeouts.find((x) => x.id === handle?.id); if (entry) entry.cleared = true; },
    setInterval: (fn, ms) => { const id = ++seq; intervals.set(id, { fn, ms }); return { id }; },
    clearInterval: (handle) => intervals.delete(handle?.id),
    fireTimeouts: () => { let fired = 0; for (const entry of timeouts.splice(0)) { if (!entry.cleared) { fired += 1; entry.fn(); } } return fired; },
    fireIntervals: () => { for (const { fn } of [...intervals.values()]) fn(); },
    pendingTimeouts: () => timeouts.filter((x) => !x.cleared).length,
    firstTimeoutDelay: () => timeouts.find((x) => !x.cleared)?.ms ?? null,
    intervalDelay: () => [...intervals.values()][0]?.ms ?? null,
    intervalCount: () => intervals.size,
  };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('KS1 回归点：短链打到上限后，巡检每一拍都能起批（旧实现守卫恒真，一拍都起不了）', async () => {
  const t = fakeTimers();
  const attempts = [];
  const s = createKickScheduler({ run: async (attempt) => { attempts.push(attempt); return 1; }, timers: t }); // 每批都还剩 1 条待重试
  s.start(); // 立即首批
  await tick();
  assert.deepEqual(attempts, [1], '首批立即跑（attempt=1）');
  assert.equal(t.pendingTimeouts(), 1, '还有待重试 → 排一个短链计时器');
  assert.equal(t.firstTimeoutDelay(), KICK_SHORT_DELAY_MS, `短链间隔 ${KICK_SHORT_DELAY_MS}ms`);
  // 把短链一路推到上限
  for (let round = 0; round < KICK_SHORT_CHAIN_MAX + 5; round += 1) {
    const expectTimer = attempts.length < KICK_SHORT_CHAIN_MAX ? 1 : 0;
    assert.equal(t.pendingTimeouts(), expectTimer, `第 ${round} 轮推进前：短链计时器在排个数（到顶后不再派生）`);
    t.fireTimeouts();
    await tick();
  }
  assert.deepEqual(attempts, Array.from({ length: KICK_SHORT_CHAIN_MAX }, (_, i) => i + 1), `短链只到上限 attempt=${KICK_SHORT_CHAIN_MAX}`);
  assert.equal(t.pendingTimeouts(), 0, '到顶：没有计时器在排');
  assert.equal(s.state.inFlight, false, '没有批在跑');
  // 巡检接力：每一拍一批（attempt=上限 → 本批不再派生短链，留待下轮——无限接力）
  assert.equal(t.intervalCount(), 1, '巡检已登记');
  assert.equal(t.intervalDelay(), KICK_PATROL_MS, `巡检间隔 ${KICK_PATROL_MS}ms`);
  t.fireIntervals(); await tick();
  t.fireIntervals(); await tick();
  t.fireIntervals(); await tick();
  assert.equal(attempts.length, KICK_SHORT_CHAIN_MAX + 3, '巡检三拍 → 三批（回归点：旧实现 0 批）');
  assert.deepEqual(attempts.slice(-3), [KICK_SHORT_CHAIN_MAX, KICK_SHORT_CHAIN_MAX, KICK_SHORT_CHAIN_MAX], '巡检批的 attempt 恒为上限');
  assert.equal(t.pendingTimeouts(), 0, '巡检批不派生短链（下一拍再接力）');
});

test('KS2 待重试清零 → 短链不续；巡检照常每拍扫（残留目录空时零成本）', async () => {
  const t = fakeTimers();
  const attempts = [];
  const s = createKickScheduler({ run: async (attempt) => { attempts.push(attempt); return 0; }, timers: t });
  s.start(); await tick();
  assert.deepEqual(attempts, [1]);
  assert.equal(t.pendingTimeouts(), 0, '没有待重试 → 不派生短链');
  t.fireIntervals(); await tick();
  t.fireIntervals(); await tick();
  assert.deepEqual(attempts, [1, KICK_SHORT_CHAIN_MAX, KICK_SHORT_CHAIN_MAX], '巡检两拍各扫一批');
  assert.equal(s.state.lastPending, 0);
});

test('KS3 不叠批：一批没跑完，巡检与外部再调都被挡（旧实现一批超 30s 即并发叠批，同会话可能被重复 prompt）', async () => {
  const t = fakeTimers();
  const attempts = [];
  let release = null;
  const s = createKickScheduler({
    run: async (attempt) => { attempts.push(attempt); if (attempt === 2) await new Promise((resolve) => { release = resolve; }); return 1; },
    timers: t,
  });
  s.start(); await tick(); // 第 1 批完成 → 排短链
  assert.equal(t.pendingTimeouts(), 1);
  t.fireTimeouts(); await tick(); // 第 2 批起跑，卡在 gate
  assert.equal(s.state.inFlight, true, '第 2 批在跑');
  assert.equal(typeof release, 'function', '前置：第 2 批确实卡住');
  assert.equal(t.pendingTimeouts(), 0, '在跑的批还没排下一拍');
  t.fireIntervals(); await tick(); // 巡检拍：让给在跑的批
  assert.deepEqual(attempts, [1, 2], '巡检未叠批');
  await s.batch(7); // 外部再调一批：同样被挡
  assert.deepEqual(attempts, [1, 2], '外部直调也被挡');
  assert.equal(s.state.batches, 2, '只跑了两批');
  release(); await tick(); await tick(); // 放行 → 第 2 批完成 → 排下一拍
  assert.equal(s.state.inFlight, false);
  assert.equal(t.pendingTimeouts(), 1, '在跑的批结束后才排下一拍');
});

test('KS4 短链在排（计时器未触发）时巡检让位，不抢跑', async () => {
  const t = fakeTimers();
  const attempts = [];
  const s = createKickScheduler({ run: async (attempt) => { attempts.push(attempt); return 1; }, timers: t });
  s.start(); await tick();
  assert.equal(t.pendingTimeouts(), 1, '短链计时器在排');
  t.fireIntervals(); await tick();
  assert.deepEqual(attempts, [1], '巡检本拍让位');
  t.fireTimeouts(); await tick();
  assert.deepEqual(attempts, [1, 2], '短链照常续');
});

test('KS5 run 抛错不打断节拍：当轮不续短链，巡检下一拍照常接力（不是放弃）', async () => {
  const t = fakeTimers();
  const attempts = [];
  let calls = 0;
  const s = createKickScheduler({
    run: async (attempt) => { attempts.push(attempt); calls += 1; if (calls === 1) throw new Error('sessionController 不可得'); return 1; },
    timers: t,
  });
  s.start(); await tick();
  assert.deepEqual(attempts, [1]);
  assert.equal(t.pendingTimeouts(), 0, '抛错的那轮不续短链');
  assert.equal(s.state.inFlight, false, '抛错也必须释放在跑标志（否则后面全被挡）');
  t.fireIntervals(); await tick();
  t.fireIntervals(); await tick();
  assert.deepEqual(attempts, [1, KICK_SHORT_CHAIN_MAX, KICK_SHORT_CHAIN_MAX], '巡检两拍照常接力');
});

test('KS6 stop：清短链计时器与巡检，之后不再起批', async () => {
  const t = fakeTimers();
  const attempts = [];
  const s = createKickScheduler({ run: async (attempt) => { attempts.push(attempt); return 1; }, timers: t });
  s.start(); await tick();
  assert.equal(t.pendingTimeouts(), 1);
  assert.equal(t.intervalCount(), 1);
  s.stop();
  assert.equal(t.pendingTimeouts(), 0, '短链计时器已清');
  assert.equal(t.intervalCount(), 0, '巡检已清');
  t.fireTimeouts(); t.fireIntervals(); await tick();
  await s.batch(3);
  assert.deepEqual(attempts, [1], 'stop 后不再起批');
  s.stop(); // 幂等
});

test('KS7 接线（真 apply、真时钟，非纯节拍器面）：首批立即跑 → 待重试按 500ms 短链续试、attempts 累计 → dispose 后停', async () => {
  const ac = await import('../../lib/adapter/active-comm.mjs');
  const { apply } = await import('../../lib/index.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kick-sched-apply-'));
  const ledgerRoot = path.join(home, 'active');
  const activeDir = path.join(ledgerRoot, 'active-llm');
  fs.mkdirSync(activeDir, { recursive: true });
  // 查无此会话的主会话残留（宿主 sessionController 对它的裁定＝session/not-found）→ 每轮都进 unresolved
  fs.writeFileSync(path.join(activeDir, 'q49-ghost.json'), JSON.stringify({
    id: 'q49-ghost', pid: 999_999, at: new Date().toISOString(), sessionId: 'ghost-session', parentSession: null, api: null, payload: {},
  }));
  const resolveCalls = [];
  const ctx = {
    on: () => () => {},
    get: (name) => (name === 'sessionController' ? {
      resolveAgent: async (sid) => { resolveCalls.push(sid); return { error: { code: 'session/not-found', message: `session "${sid}" not found` } }; },
    } : undefined),
    effect: (execute) => execute(),
  };
  const logs = [];
  const origInfo = console.info; const origLog = console.log; const origWarn = console.warn;
  console.info = (...a) => logs.push(a.join(' ')); console.log = (...a) => logs.push(a.join(' ')); console.warn = (...a) => logs.push(a.join(' '));
  const handle = apply(ctx, {
    statePath: path.join(home, 'pools.json'),
    modelPoolStatePath: path.join(home, 'mp.json'),
    presetTaskMapStatePath: path.join(home, 'ptm.json'),
    activeLedgerPath: ledgerRoot,
    disableMarkerPath: path.join(home, 'api-master.disabled'),
    env: { DSH_HOME: home },
  });
  try {
    await realSleep(1900); // 首批 t=0，短链 500/1000/1500ms
    const rows = ac.unresolvedResiduals();
    assert.equal(rows.length, 1, '查无此会话的残留挂在重试台账（不静默消失）');
    assert.equal(rows[0].sessionId, 'ghost-session');
    assert.ok(rows[0].attempts >= 3, `1.9s 内短链至少续试到第 3 次（500ms×3），实得 attempts=${rows[0].attempts}`);
    assert.ok(rows[0].attempts <= 5, `attempts=${rows[0].attempts}（短链间隔 500ms，1.9s 不应超过 5）`);
    assert.ok(resolveCalls.length >= rows[0].attempts, '每轮都真的去问了宿主 sessionController');
    assert.ok(resolveCalls.every((sid) => sid === 'ghost-session'), '只问残留会话自身');
    assert.ok(logs.some((line) => line.includes('启动点火：扫描到 1 条残留')), '首批日志在');
    const attemptsAtDispose = rows[0].attempts;
    handle.dispose();
    await realSleep(1300);
    const after = ac.unresolvedResiduals();
    assert.equal(after[0]?.attempts, attemptsAtDispose, 'dispose 后短链与巡检都停（不再增长）');
  } finally {
    handle.dispose();
    console.info = origInfo; console.log = origLog; console.warn = origWarn;
    ac.setActiveLedgerPath('');
    ac.resetKicked(); ac.resetUnresolvedResiduals();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('清理: 删隔离家目录', () => {
  fs.rmSync(ISOL_HOME, { recursive: true, force: true });
});
