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
const g = await import('../../lib/adapter/goal-ledger.mjs');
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

/** 经 apply 返回的公开 HTTP handler 读 goals.pending 端点（与 test ⑨ 同一调用形态）。 */
async function pendingVia(handle) {
  const res = await handle.handler(new Request('http://x/api/api-master/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method: 'goals.pending' }) }));
  const j = await res.json();
  return j.result?.pending ?? j.data?.pending ?? j.pending ?? [];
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

test('D2 运行态（apply）：台账仅有一条旧 pid 子代理记录（parentSession 非空）→ 立即出清 goal-cleared reason=subagent-owned、goals.pending 空、resolveAgent/goals.* 零调用、不写失败行', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-wiring-d2-'));
  const ledgerPath = path.join(home, 'goals.jsonl');
  seedLedger(ledgerPath, OLD_PID, 'child-d2', { parentSession: 'root-x' });
  const cap = captureConsole();
  let resolveCalls = 0;
  let getCalls = 0;
  let resumeCalls = 0;
  const services = {
    sessionController: { resolveAgent: async () => { resolveCalls += 1; return undefined; } },
    goals: { get: () => { getCalls += 1; return undefined; }, resume: () => { resumeCalls += 1; } },
  };
  let handle;
  try {
    handle = apply({ on: () => () => {}, get: (n) => services[n], effect: (e) => e() }, baseConfig(home, ledgerPath));
    const clearedOk = await waitFor(() => readRows(ledgerPath).some((r) => r.event === 'goal-cleared' && r.sessionId === 'child-d2'), 2500);
    if (!clearedOk) assert.fail(`apply 运行态应清掉仅剩的子代理旧记录；rows=${JSON.stringify(readRows(ledgerPath))} logs=${JSON.stringify(cap.logs)}`);
    const cleared = readRows(ledgerPath).find((r) => r.event === 'goal-cleared' && r.sessionId === 'child-d2');
    assert.equal(cleared.reason, 'subagent-owned');
    assert.deepEqual(await pendingVia(handle), [], 'goals.pending 端点应为空');
    assert.equal(resolveCalls, 0, '不调 resolveAgent');
    assert.equal(getCalls, 0, '不调 goals.get');
    assert.equal(resumeCalls, 0, '不调 goals.resume');
    const rowsBefore = readRows(ledgerPath).length;
    await sleep(700);
    assert.equal(readRows(ledgerPath).length, rowsBefore, '出清后不再重复写行');
    assert.equal(readRows(ledgerPath).filter((r) => r.event === 'goal-resumed' && r.resumed === false).length, 0, '不写失败行');
  } finally {
    cleanup(handle, home, cap);
  }
});

test('B5 运行态（apply）：唯一旧记录已耗尽 → 出清 goal-cleared exhausted、不 resume、不写「待重试（exhausted）」误导警告', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-wiring-b5-'));
  const ledgerPath = path.join(home, 'goals.jsonl');
  seedLedger(ledgerPath, OLD_PID, 'sess-b5');
  const cap = captureConsole();
  const real = { id: 'sess-b5', session: { id: 'sess-b5' } };
  let getCalls = 0;
  let resumeCalls = 0;
  const goals = {
    get: (a) => { getCalls += 1; return (a === real ? { id: 'goal-sess-b5', revision: 1, phase: 'active', activation: 'disarmed', roundsStarted: 5, maxGoalRounds: 5 } : undefined); },
    resume: () => { resumeCalls += 1; },
  };
  const services = {
    sessionController: { resolveAgent: async (sid) => (sid === 'sess-b5' ? { agent: real } : undefined) },
    goals,
  };
  let handle;
  try {
    handle = apply({ on: () => () => {}, get: (n) => services[n], effect: (e) => e() }, baseConfig(home, ledgerPath));
    const clearedOk = await waitFor(() => readRows(ledgerPath).some((r) => r.event === 'goal-cleared' && r.sessionId === 'sess-b5' && r.reason === 'exhausted'), 3000);
    if (!clearedOk) assert.fail(`已耗尽旧记录应出清 exhausted；rows=${JSON.stringify(readRows(ledgerPath))} logs=${JSON.stringify(cap.logs)}`);
    await sleep(300);
    assert.equal(resumeCalls, 0, '已耗尽不得 resume');
    assert.ok(getCalls >= 1, '前置：确实走了 goals.get');
    const bad = cap.logs.filter((l) => /待重试/.test(l) && /exhausted/.test(l));
    assert.deepEqual(bad, [], `exhausted 已出清不得打「待重试（exhausted）」：${JSON.stringify(bad)}`);
    assert.deepEqual(await pendingVia(handle), [], '出清后 pending 为空');
  } finally {
    cleanup(handle, home, cap);
  }
});

test('R1 竞争窗口（apply 级）：台账旧记录 + 同会话残留恢复并存 → 残留恢复的 resumeGoal 先武装并同步重登记（当前 pid、rev4）；目标续轮的 already-armed 分支不得清掉新记录；重启凭据仍在、只 resume 1 次、无失败行', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-wiring-r1-'));
  const ledgerPath = path.join(home, 'goals.jsonl');
  seedLedger(ledgerPath, OLD_PID, 'sess-r1', { revision: 3, roundsStarted: 5 });
  const activeDir = path.join(home, 'active', 'active-llm');
  fs.mkdirSync(activeDir, { recursive: true });
  fs.writeFileSync(path.join(activeDir, 'r1.json'), JSON.stringify({ id: 'r1', pid: DEAD_PID, at: new Date().toISOString(), sessionId: 'sess-r1', parentSession: null, api: null, payload: {} }));
  const cap = captureConsole();
  const sessionListeners = [];
  const real = { id: 'sess-r1', session: { id: 'sess-r1' }, status: 'idle' };
  const followups = [];
  real.followup = (m) => { followups.push(m); };
  const state = { armed: false, revision: 3, resumeCalls: 0, getCalls: 0, resolveCalls: 0 };
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const goals = {
    get: (a) => { state.getCalls += 1; return (a === real ? { id: 'goal-sess-r1', revision: state.revision, phase: 'active', activation: state.armed ? 'armed' : 'disarmed', roundsStarted: 5, maxGoalRounds: 200 } : undefined); },
    resume: (a, ref) => {
      state.resumeCalls += 1;
      assert.equal(a, real);
      state.armed = true;
      state.revision += 1; // 3 → 4
      // 宿主 goals.resume 内同步 append goal/change 并广播 session/event → 本插件台账监听器同步重登记（当前 pid、rev4）
      const ev = { type: 'goal/change', data: { kind: 'goal/change', version: 1, operation: 'resume', goal: { id: 'goal-sess-r1', revision: state.revision, objective: 'do x', phase: 'active', maxGoalRounds: 200 }, roundsStarted: 5, createdAt: 1, updatedAt: 2 } };
      for (const fn of sessionListeners) { try { fn({ id: 'sess-r1', header: { id: 'sess-r1' } }, ev); } catch { /* 伪监听器 */ } }
    },
  };
  const services = {
    sessionController: {
      resolveAgent: async (sid) => {
        if (sid !== 'sess-r1') return undefined;
        state.resolveCalls += 1;
        if (state.resolveCalls === 1) return firstGate; // 目标续轮路径的第一次调用挂在 await resolveAgent
        return { agent: real }; // 同会话残留点火路径的调用立即返回活 agent
      },
    },
    goals,
  };
  const ctx = { on: (n, fn) => { if (n === 'session/event') sessionListeners.push(fn); return () => {}; }, get: (n) => services[n], effect: (e) => e() };
  let handle;
  try {
    handle = apply(ctx, baseConfig(home, ledgerPath));
    const raced = await waitFor(() => state.resumeCalls === 1 && readRows(ledgerPath).some((r) => r.event === 'goal-registered' && r.sessionId === 'sess-r1' && r.pid === process.pid && r.revision === 4), 3000);
    if (!raced) assert.fail(`前置：残留恢复应先调 resumeGoal 并同步重登记 rev4；resolveCalls=${state.resolveCalls} resumeCalls=${state.resumeCalls} rows=${JSON.stringify(readRows(ledgerPath))} logs=${JSON.stringify(cap.logs.filter((l) => /目标续轮|点火|重启延续/.test(l)))}`);
    assert.equal(sessionListeners.length >= 1, true, '前置：apply 已挂 session/event 台账监听器');
    assert.equal(followups.length, 1, '同会话残留点火 1 次');
    assert.equal(followups[0].content[0].text, ac.KICK_MESSAGE, '点火消息为 KICK_MESSAGE');
    // 放行目标续轮路径挂起的 resolveAgent：它随后 goals.get 看到 armed → 走 already-armed 分支
    releaseFirst({ agent: real });
    await sleep(500);
    const rowsNow = readRows(ledgerPath);
    const still = (await pendingVia(handle)).find((p) => p.sessionId === 'sess-r1');
    assert.ok(still, `目标续轮 already-armed 分支不得清掉另一路径刚重登记的当前记录；rows=${JSON.stringify(rowsNow)}`);
    assert.equal(still.pid, process.pid);
    assert.equal(still.revision, 4);
    assert.equal(rowsNow.filter((r) => r.event === 'goal-cleared' && r.sessionId === 'sess-r1' && r.reason === 'already-armed').length, 0, '不得写 goal-cleared already-armed');
    assert.equal(rowsNow.filter((r) => r.event === 'goal-resumed' && r.resumed === false && r.sessionId === 'sess-r1').length, 0, '不得把被另一路径抢先武装记成失败');
    assert.equal(state.resumeCalls, 1, '直接 resume 只 1 次（另一路径那次），目标续轮不再重复 resume');
    await sleep(700);
    assert.equal(state.resumeCalls, 1);
    assert.equal(readRows(ledgerPath).filter((r) => r.event === 'goal-cleared' && r.sessionId === 'sess-r1').length, 0, '后续拍也不得清掉当前记录');
    const next = g.createGoalLedger({ ledgerPath, pid: process.pid + 1 });
    next.loadFromLedger();
    assert.equal(next.pending().some((p) => p.sessionId === 'sess-r1' && p.revision === 4), true, '下次重启 loadFromLedger 仍能载入 rev4 凭据');
  } finally {
    try { releaseFirst({ agent: real }); } catch { /* 已释放 */ }
    cleanup(handle, home, cap);
  }
});

test('清理: 删隔离家目录', () => {
  fs.rmSync(ISOL_HOME, { recursive: true, force: true });
});
