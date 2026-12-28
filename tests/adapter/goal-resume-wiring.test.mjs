/**
 * dsh-api-master — DSH 宿主插件：全局模型池 + 每对话 API 权限池 + LLM 请求前置钩子
 *
 * Copyright (c) 2026 hrsong
 * SPDX-License-Identifier: MIT
 * License text: see LICENSE in the package root.
 */
/**
 * tests/adapter/goal-resume-wiring.test.mjs — 1.0.22 启动即武装 / 失败限量 / 残留点火 resumeGoal 接线（apply 级测试）。
 *
 * 走公开入口 apply(ctx, config)：假 ctx 只提供 host 服务取用口（ctx.get）与 effect；宿主服务由桩模拟。
 * 时钟为真时钟（500ms 级短链），每条用例只等 1–3 秒量级；断言点均为外部可观察的行为：
 *   B0 没有待续目标时不空转、不打「服务尚未就绪」日志；
 *   B1 首拍服务未就绪 → 500ms 级快速重试；服务就绪后秒级武装（远早于 30s 巡检）；「服务尚未就绪」日志同原因只一行；成功只 resume 一次；
 *   B2 目标续轮与残留点火各自独立：残留会话的 resolveAgent 迟迟不返回（占住残留点火批）时，目标照样先武装；
 *   B3 失败限量：resolveAgent 返回 {error} 期间每 500ms 重试，但台账失败行与 stderr 警告同会话同原因各只 1 行；恢复后成功；
 *   C  残留点火接线：apply 把 resumeGoalForRecovery 传进 kickRecoveredSessions，主会话残留点火后其 active 目标被重新武装。
 *
 * 环境隔离同 kick-schedule.test.mjs：假家目录，状态/台账全落临时目录，不碰真实 ~/.dsh。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ISOL_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-wiring-home-'));
process.env.USERPROFILE = ISOL_HOME;
process.env.HOME = ISOL_HOME;
process.env.DSH_HOME = ISOL_HOME;
for (const k of ['API_MASTER_DISABLE', 'LLM_PRE_SEND_DISABLE', 'API_MASTER_STATE_FILE', 'API_MASTER_REGISTRY_FILE', 'API_MASTER_LIMITS_FILE', 'LLM_PRE_SEND_STATE_FILE']) {
  delete process.env[k];
}

const ac = await import('../../lib/adapter/active-comm.mjs');
const { apply } = await import('../../lib/index.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** 台账里的「旧进程 pid」：只需 ≠ 当前进程 pid。 */
const OLD_PID = process.pid + 100_000;
/** 确定已死的 pid（残留记录要模拟原进程已退出；跨平台动态筛，同 active-comm.test.mjs）。 */
const DEAD_PID = [1, 999_999, 999_998, 999_997].find((p) => !ac.isProcessAlive(p));

function baseConfig(home, goalLedgerPath) {
  return {
    statePath: path.join(home, 'pools.json'),
    modelPoolStatePath: path.join(home, 'mp.json'),
    presetTaskMapStatePath: path.join(home, 'ptm.json'),
    activeLedgerPath: path.join(home, 'active'),
    goalLedgerPath,
    disableMarkerPath: path.join(home, 'api-master.disabled'),
    env: { DSH_HOME: home },
  };
}

function seedLedger(file, pid, sessionId, extra = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const row = { at: Date.now(), event: 'goal-registered', sessionId, goalId: `goal-${sessionId}`, revision: 1, roundsStarted: 5, maxGoalRounds: 200, pid, parentSession: null, ...extra };
  fs.writeFileSync(file, JSON.stringify(row) + '\n', 'utf8');
}

function readRows(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
}

function captureConsole() {
  const logs = [];
  const orig = { info: console.info, log: console.log, warn: console.warn };
  console.info = (...a) => logs.push(a.join(' '));
  console.log = (...a) => logs.push(a.join(' '));
  console.warn = (...a) => logs.push(a.join(' '));
  return { logs, restore() { console.info = orig.info; console.log = orig.log; console.warn = orig.warn; } };
}

async function waitFor(pred, timeoutMs, stepMs = 20) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return true;
    await sleep(stepMs);
  }
  return pred();
}

function cleanup(handle, home, cap) {
  try { handle?.dispose(); } catch { /* 已停 */ }
  try { cap?.restore(); } catch { /* 已恢复 */ }
  try { ac.setActiveLedgerPath(''); ac.resetKicked(); ac.resetUnresolvedResiduals(); } catch { /* 无残留 */ }
  try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* Windows 句柄占用时临时目录可留 */ }
}

test('B0 没有待续目标（空台账）且服务未就绪 → 不空转、不打「目标续轮」日志、不抛', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-wiring-b0-'));
  const ledgerPath = path.join(home, 'goals.jsonl');
  const cap = captureConsole();
  let handle;
  try {
    const ctx = { on: () => () => {}, get: () => undefined, effect: (e) => e() };
    handle = apply(ctx, baseConfig(home, ledgerPath));
    await sleep(700);
    const goalLines = cap.logs.filter((l) => /目标续轮/.test(l));
    assert.deepEqual(goalLines, [], `没有待续目标不打日志（实得 ${JSON.stringify(goalLines)}）`);
  } finally {
    cleanup(handle, home, cap);
  }
});

test('B1 启动即武装：首拍服务未就绪 → 500ms 级快速重试；服务就绪后秒级武装（不等 30s 巡检）；「服务尚未就绪」日志同原因只一行；成功只 resume 一次', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-wiring-b1-'));
  const ledgerPath = path.join(home, 'goals.jsonl');
  seedLedger(ledgerPath, OLD_PID, 'sess-b1');
  const cap = captureConsole();
  const services = {}; // 首拍 goals / sessionController 均未就绪
  const real = { id: 'sess-b1', session: { id: 'sess-b1' } };
  const state = { armed: false, resumes: 0 };
  const goals = {
    get: (a) => (a === real ? { id: 'goal-sess-b1', revision: 1, phase: 'active', activation: state.armed ? 'armed' : 'disarmed', roundsStarted: 5, maxGoalRounds: 200 } : undefined),
    resume: (a, ref) => {
      state.resumes += 1;
      assert.equal(a, real, 'goals.resume 收到解包后的活 agent');
      assert.deepEqual(ref, { id: 'goal-sess-b1', revision: 1 });
      state.armed = true;
    },
  };
  let handle;
  try {
    const t0 = Date.now();
    handle = apply({ on: () => () => {}, get: (n) => services[n], effect: (e) => e() }, baseConfig(home, ledgerPath));
    await sleep(1600); // 期间短链应已拍 0 / 0.5 / 1.0 / 1.5s：服务一直未就绪
    assert.equal(state.resumes, 0, '服务未就绪期间不 resume');
    const notReadyLines = cap.logs.filter((l) => /目标续轮：服务尚未就绪/.test(l));
    assert.equal(notReadyLines.length, 1, `同原因每分钟至多一行（实得 ${notReadyLines.length} 行：${JSON.stringify(notReadyLines)}）`);
    services.sessionController = { resolveAgent: async (sid) => (sid === 'sess-b1' ? { agent: real } : undefined) };
    services.goals = goals;
    const ok = await waitFor(() => state.armed, 5000);
    const armedAfterMs = Date.now() - t0;
    if (!ok) assert.fail(`服务就绪后应快速武装（不等 30s 巡检）；armedAfterMs=${armedAfterMs} logs=${JSON.stringify(cap.logs.filter((l) => /目标续轮|续跑|点火/.test(l)))}`);
    assert.ok(armedAfterMs < 6000, `spawn→armed ${armedAfterMs}ms < 6000ms（30s 巡检之前）`);
    assert.equal(state.resumes, 1);
    assert.equal(cap.logs.filter((l) => /\[api-master\] 目标续轮：1 个 active 目标已重新武装/.test(l)).length, 1, '成功行打一次');
    const row = readRows(ledgerPath).filter((r) => r.event === 'goal-resumed' && r.sessionId === 'sess-b1').at(-1);
    assert.equal(row?.resumed, true, '台账记 goal-resumed resumed:true');
    await sleep(900);
    assert.equal(state.resumes, 1, '武装成功后不再续短链（成功即停）');
    assert.equal(cap.logs.filter((l) => /目标续轮：服务尚未就绪/.test(l)).length, 1, '成功后不再打未就绪日志');
  } finally {
    cleanup(handle, home, cap);
  }
});

test('B2 目标续轮独立于残留恢复：残留会话的 resolveAgent 迟迟不返回（占住残留点火批）时，目标依然先武装', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-wiring-b2-'));
  const ledgerPath = path.join(home, 'goals.jsonl');
  seedLedger(ledgerPath, OLD_PID, 'sess-b2');
  const activeDir = path.join(home, 'active', 'active-llm');
  fs.mkdirSync(activeDir, { recursive: true });
  fs.writeFileSync(path.join(activeDir, 'ghost.json'), JSON.stringify({ id: 'ghost', pid: DEAD_PID, at: new Date().toISOString(), sessionId: 'ghost-b2', parentSession: null, api: null, payload: {} }));
  const cap = captureConsole();
  const t0 = Date.now();
  const real = { id: 'sess-b2', session: { id: 'sess-b2' } };
  const state = { armed: false, armedAt: null, ghostResolvedAt: null, followupAt: null };
  const ghostLive = { id: 'ghost-b2', status: 'idle', followup: () => { state.followupAt = Date.now(); } };
  const goals = {
    get: (a) => (a === real ? { id: 'goal-sess-b2', revision: 1, phase: 'active', activation: state.armed ? 'armed' : 'disarmed', roundsStarted: 5, maxGoalRounds: 200 } : undefined),
    resume: (a, ref) => { assert.equal(a, real); state.armed = true; state.armedAt = Date.now(); },
  };
  const services = {
    sessionController: {
      resolveAgent: async (sid) => {
        if (sid === 'ghost-b2') { await sleep(1500); state.ghostResolvedAt = Date.now(); return { agent: ghostLive }; }
        if (sid === 'sess-b2') return { agent: real };
        return undefined;
      },
    },
    goals,
  };
  let handle;
  try {
    handle = apply({ on: () => () => {}, get: (n) => services[n], effect: (e) => e() }, baseConfig(home, ledgerPath));
    const ok = await waitFor(() => state.armed, 1400, 10);
    if (!ok) assert.fail(`残留 resolveAgent 尚在等待（${state.ghostResolvedAt ? '已返回' : '未返回'}）时目标就应武装；logs=${JSON.stringify(cap.logs.filter((l) => /目标续轮|续跑|点火/.test(l)))}`);
    assert.ok(state.ghostResolvedAt === null || state.armedAt < state.ghostResolvedAt,
      `目标武装（${state.armedAt - t0}ms）应早于残留 resolveAgent 返回（${state.ghostResolvedAt ? state.ghostResolvedAt - t0 : '尚未'}ms）：目标续轮不被残留点火批阻塞`);
    const ghostDone = await waitFor(() => state.followupAt !== null, 4000);
    assert.equal(ghostDone, true, '残留会话在 resolveAgent 返回后照常点火');
    assert.ok(state.followupAt >= state.ghostResolvedAt, '残留点火发生在它自己的 resolveAgent 返回之后');
  } finally {
    cleanup(handle, home, cap);
  }
});

test('B3/A 失败限量：resolveAgent 返回 {error} 期间按 500ms 级重试，但台账失败行与 stderr 警告同会话同原因各只 1 行（记真实错误码）；错误消失后成功', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-wiring-b3-'));
  const ledgerPath = path.join(home, 'goals.jsonl');
  seedLedger(ledgerPath, OLD_PID, 'sess-b3');
  const cap = captureConsole();
  const t0 = Date.now();
  const FAIL_TIMES = 3; // 前 3 次 resolveAgent 返回 {error}，第 4 次返回 {agent}（按次数不按墙钟，避免 apply 启动耗时影响）
  const real = { id: 'sess-b3', session: { id: 'sess-b3' } };
  let resolveCalls = 0;
  let getCalls = 0;
  const state = { armed: false };
  const goals = {
    get: (a) => { getCalls += 1; return (a === real ? { id: 'goal-sess-b3', revision: 1, phase: 'active', activation: state.armed ? 'armed' : 'disarmed', roundsStarted: 5, maxGoalRounds: 200 } : undefined); },
    resume: (a, ref) => { assert.equal(a, real); state.armed = true; },
  };
  const services = {
    sessionController: {
      resolveAgent: async (sid) => {
        if (sid !== 'sess-b3') return undefined;
        resolveCalls += 1;
        if (resolveCalls <= FAIL_TIMES) return { error: { code: 'session/writer-held', message: 'session "sess-b3" is held by another writer' } };
        return { agent: real };
      },
    },
    goals,
  };
  let handle;
  try {
    handle = apply({ on: () => () => {}, get: (n) => services[n], effect: (e) => e() }, baseConfig(home, ledgerPath));
    const ok = await waitFor(() => state.armed, 6000);
    if (!ok) assert.fail(`错误消失后应恢复成功；resolveCalls=${resolveCalls} logs=${JSON.stringify(cap.logs.filter((l) => /目标续轮/.test(l)))}`);
    assert.equal(resolveCalls, FAIL_TIMES + 1, `失败 3 次后第 4 次成功（按 500ms 级重试；共调 resolveAgent ${resolveCalls} 次）`);
    const elapsed = Date.now() - t0;
    assert.ok(elapsed >= 900, `3 次失败重试说明是 500ms 级短链而非瞬时连刷（耗时 ${elapsed}ms）`);
    assert.equal(getCalls, 1, '失败期间 {error} 包装不得送进 goals.get（只有成功后 1 次）');
    const failureRows = readRows(ledgerPath).filter((r) => r.event === 'goal-resumed' && r.sessionId === 'sess-b3' && r.resumed === false);
    assert.equal(failureRows.length, 1, `台账失败行同会话同原因 60s 内只 1 行（实得 ${failureRows.length}）`);
    assert.equal(failureRows[0].reason, 'resolve-error:session/writer-held', '失败行记真实错误码');
    const warnLines = cap.logs.filter((l) => /目标续轮/.test(l) && /writer-held/.test(l));
    assert.equal(warnLines.length, 1, `stderr 重试日志同原因每分钟至多一行（实得 ${warnLines.length}：${JSON.stringify(warnLines)}）`);
    assert.equal(cap.logs.filter((l) => /\[api-master\] 目标续轮：1 个 active 目标已重新武装/.test(l)).length, 1, '成功行只打一次');
  } finally {
    cleanup(handle, home, cap);
  }
});

test('C 残留点火接线：apply 的 kickRecoveredSessions 收到 resumeGoal（resumeGoalForRecovery），主会话残留点火后其原有 active 目标被重新武装', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-wiring-c-'));
  const ledgerPath = path.join(home, 'goals.jsonl'); // 不造目标台账：排除 resumePendingGoals 路径，只验残留点火接线
  const activeDir = path.join(home, 'active', 'active-llm');
  fs.mkdirSync(activeDir, { recursive: true });
  fs.writeFileSync(path.join(activeDir, 'c1.json'), JSON.stringify({ id: 'c1', pid: DEAD_PID, at: new Date().toISOString(), sessionId: 'sess-c1', parentSession: null, api: null, payload: {} }));
  const cap = captureConsole();
  const followups = [];
  const live = { id: 'sess-c1', status: 'idle', followup: (m) => followups.push(m) };
  const state = { armed: false, resumes: [] };
  const goals = {
    get: (a) => (a === live ? { id: 'goal-c1', revision: 2, phase: 'active', activation: state.armed ? 'armed' : 'disarmed', roundsStarted: 3, maxGoalRounds: 10 } : undefined),
    resume: (a, ref) => { state.resumes.push({ a, ref }); state.armed = true; },
  };
  const services = {
    sessionController: { resolveAgent: async (sid) => (sid === 'sess-c1' ? { agent: live } : undefined) },
    goals,
  };
  let handle;
  try {
    handle = apply({ on: () => () => {}, get: (n) => services[n], effect: (e) => e() }, baseConfig(home, ledgerPath));
    const called = await waitFor(() => state.resumes.length > 0, 3000);
    if (!called) assert.fail(`残留点火后应调用 goals.resume（resumeGoal 已接线）；followups=${followups.length} logs=${JSON.stringify(cap.logs.filter((l) => /目标续轮|点火|重启延续/.test(l)))}`);
    assert.equal(followups.length, 1, '主会话残留点火一次');
    assert.equal(followups[0].content[0].text, ac.KICK_MESSAGE, '点火消息为 KICK_MESSAGE');
    assert.equal(state.resumes.length, 1);
    assert.equal(state.resumes[0].a, live, 'resumeGoal 拿到的是点火的活 agent');
    assert.deepEqual(state.resumes[0].ref, { id: 'goal-c1', revision: 2 }, 'ref 取 goals.get 当前 id/revision');
    assert.equal(state.armed, true, '目标 activation 由 disarmed 变 armed');
  } finally {
    cleanup(handle, home, cap);
  }
});

test('清理: 删隔离家目录', () => {
  fs.rmSync(ISOL_HOME, { recursive: true, force: true });
});
