/**
 * dsh-api-master — DSH 宿主插件：全局模型池 + 每对话 API 权限池 + LLM 请求前置钩子
 *
 * Copyright (c) 2026 hrsong
 * SPDX-License-Identifier: MIT
 * License text: see LICENSE in the package root.
 */
/**
 * tests/adapter/goal-resume.test.mjs — 目标台账与启动 resume（设计：docs/DESIGN_1.0.20_GOAL_RESUME.md）。
 *
 * 判据从公开入口触发：goal/change 事件登记/出清；resumePendingGoals 对「死 pid 登记的 active 目标」调 goals.resume；
 * 本进程登记不 resume；耗尽不 resume；子代理不单独 resume；resolveAgent 拿不到留下一拍；端点列表。
 * 旧树（1.0.19）无本模块：整文件在旧树上为红（新功能的「旧树无此行为」证据）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-resume-test-'));
const LEDGER = path.join(TMP, 'api-master-goals.jsonl');
const g = await import('../../lib/adapter/goal-ledger.mjs');

test.after(() => { fs.rmSync(TMP, { recursive: true, force: true }); });

const rows = () => (fs.existsSync(LEDGER) ? fs.readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

/** 造一个 goal/change 事件（宿主 payload 形状，dsh-goal:121-160）。 */
const goalChange = (operation, phase, extra = {}) => ({
  type: 'goal/change',
  data: { kind: 'goal/change', version: 1, operation, goal: { id: 'g1', revision: 3, objective: 'do x', phase, maxGoalRounds: 256 }, roundsStarted: 5, createdAt: 1, updatedAt: 2, ...extra },
});
const clearEvent = () => ({ type: 'goal/change', data: { kind: 'goal/change', version: 1, operation: 'clear', cleared: { id: 'g1', revision: 4 }, clearedAt: 2 } });

test('① goal/change(active) → 台账登记一行、索引有该会话；不存 objective', () => {
  const led = g.createGoalLedger({ ledgerPath: LEDGER, pid: 100 });
  led.onSessionEvent({ id: 's1', header: { id: 's1' } }, goalChange('resume', 'active'));
  assert.equal(led.pending().length, 1);
  assert.equal(led.pending()[0].sessionId, 's1');
  assert.equal(led.pending()[0].goalId, 'g1');
  assert.equal(led.pending()[0].revision, 3);
  assert.equal(led.pending()[0].pid, 100);
  assert.equal(/do x/.test(fs.readFileSync(LEDGER, 'utf8')), false, 'objective 正文不得落盘');
  const r = rows().at(-1);
  assert.equal(r.event, 'goal-registered');
  assert.equal(r.sessionId, 's1');
});

test('② goal/change(clear) 与 phase≠active → 出清、索引无', () => {
  const led = g.createGoalLedger({ ledgerPath: LEDGER, pid: 100 });
  led.onSessionEvent({ id: 's2', header: { id: 's2' } }, goalChange('resume', 'active'));
  assert.equal(led.pending().length, 1);
  led.onSessionEvent({ id: 's2', header: { id: 's2' } }, goalChange('pause', 'paused'));
  assert.equal(led.pending().length, 0);
  assert.equal(rows().at(-1).event, 'goal-cleared');
  led.onSessionEvent({ id: 's3', header: { id: 's3' } }, goalChange('resume', 'active'));
  led.onSessionEvent({ id: 's3', header: { id: 's3' } }, clearEvent());
  assert.equal(led.pending().length, 0);
});

test('③ 重启模拟：死 pid 登记的 active 目标 → goals.resume 被调一次、记 goal-resumed、索引出清；activation 回 armed（行为级）', async () => {
  const led = g.createGoalLedger({ ledgerPath: LEDGER, pid: 200 }); // 新进程
  // 旧进程（pid 100）留下的登记：直接从台账恢复索引
  led.loadFromLedger();
  const pendingBefore = led.pending().filter((p) => p.sessionId === 's1');
  assert.equal(pendingBefore.length >= 1, true, '旧进程登记应从台账恢复进索引');

  // 宿主 goals 服务桩：agent/created 已把 activation 置 disarmed
  const agent = { id: 'a-s1', session: { id: 's1' } };
  const state = { view: { id: 'g1', revision: 3, phase: 'active', activation: 'disarmed', roundsStarted: 5, maxGoalRounds: 256 } };
  let resumes = 0;
  const goals = {
    get: (a) => (a === agent ? { ...state.view } : undefined),
    resume: (a, ref) => { resumes += 1; assert.deepEqual(ref, { id: 'g1', revision: 3 }); state.view.activation = 'armed'; },
  };
  const r = await g.resumePendingGoals({ ledger: led, goals, resolveAgent: async (sid) => (sid === 's1' ? agent : undefined), pid: 200 });
  assert.equal(resumes, 1, 'resume 被调一次');
  assert.equal(state.view.activation, 'armed', '行为级：disarmed → armed');
  assert.equal(r.resumed, 1);
  assert.equal(led.pending().some((p) => p.sessionId === 's1'), false, '成功即出清');
  const last = rows().filter((x) => x.event === 'goal-resumed').at(-1);
  assert.equal(last.resumed, true);
  assert.equal(last.sessionId, 's1');
});

test('④ 本进程登记（pid 相同）→ 不 resume', async () => {
  const led = g.createGoalLedger({ ledgerPath: LEDGER, pid: 300 });
  led.onSessionEvent({ id: 's4', header: { id: 's4' } }, goalChange('resume', 'active'));
  let resumes = 0;
  const agent = { id: 'a-s4', session: { id: 's4' } };
  const goals = { get: () => ({ id: 'g1', revision: 3, phase: 'active', activation: 'disarmed', roundsStarted: 1, maxGoalRounds: 256 }), resume: () => { resumes += 1; } };
  await g.resumePendingGoals({ ledger: led, goals, resolveAgent: async () => agent, pid: 300 });
  assert.equal(resumes, 0);
});

test('⑤ roundsStarted >= maxGoalRounds → 不 resume、出清标 exhausted', async () => {
  const led = g.createGoalLedger({ ledgerPath: LEDGER, pid: 400 });
  led.onSessionEvent({ id: 's5', header: { id: 's5' } }, goalChange('resume', 'active'));
  let resumes = 0;
  const agent = { id: 'a-s5', session: { id: 's5' } };
  const goals = { get: () => ({ id: 'g1', revision: 3, phase: 'active', activation: 'disarmed', roundsStarted: 256, maxGoalRounds: 256 }), resume: () => { resumes += 1; } };
  const r = await g.resumePendingGoals({ ledger: led, goals, resolveAgent: async () => agent, pid: 401 });
  assert.equal(resumes, 0);
  assert.equal(r.exhausted, 1);
  assert.equal(led.pending().some((p) => p.sessionId === 's5'), false);
});

test('⑥ 有 parentSession 的子代理记录 → 不单独 resume', async () => {
  const led = g.createGoalLedger({ ledgerPath: LEDGER, pid: 500 });
  led.onSessionEvent({ id: 'child-1', header: { id: 'child-1', parentSession: 'root-1' } }, goalChange('resume', 'active'));
  let resumes = 0;
  const goals = { get: () => ({ id: 'g1', revision: 3, phase: 'active', activation: 'disarmed', roundsStarted: 1, maxGoalRounds: 256 }), resume: () => { resumes += 1; } };
  await g.resumePendingGoals({ ledger: led, goals, resolveAgent: async () => ({ id: 'c' }), pid: 501 });
  assert.equal(resumes, 0);
});

test('⑦ resolveAgent 拿不到 → 不 resume、不丢、下一拍重试', async () => {
  const led = g.createGoalLedger({ ledgerPath: LEDGER, pid: 600 });
  led.onSessionEvent({ id: 's7', header: { id: 's7' } }, goalChange('resume', 'active'));
  const goals = { get: () => undefined, resume: () => { assert.fail('不应 resume'); } };
  const r = await g.resumePendingGoals({ ledger: led, goals, resolveAgent: async () => undefined, pid: 601 });
  assert.equal(r.resumed, 0);
  assert.equal(led.pending().some((p) => p.sessionId === 's7'), true, '记录保留给下一拍');
  const last = rows().filter((x) => x.event === 'goal-resumed').at(-1);
  assert.equal(last.resumed, false);
  assert.equal(last.reason, 'agent-unreachable');
});

test('⑧ 端点列表：pendingView() 返回 pending 与 scannedAt', async () => {
  const led = g.createGoalLedger({ ledgerPath: LEDGER, pid: 700 });
  led.onSessionEvent({ id: 's8', header: { id: 's8' } }, goalChange('resume', 'active'));
  const v = led.pendingView();
  assert.ok(Array.isArray(v.pending));
  assert.equal(v.pending.some((p) => p.sessionId === 's8'), true);
  assert.equal(typeof v.scannedAt, 'number');
});

test('⑨ 端点 goals.pending 经 createApiHandler 可达（回归：曾 ReferenceError→HTTP 500）', async () => {
  const h = await import('../../lib/index.js');
  const st = h.makeStores ? null : null;
  const handler = h.createApiHandler({ store: { get: () => ({}), set: () => {} }, gate: { isDisabled: () => false }, getService: () => null, goalLedgerRef: () => null });
  const res = await handler(new Request('http://x/api/api-master/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method: 'goals.pending' }) }));
  assert.equal(res.status, 200, '端点不应 500');
  const j = await res.json();
  assert.equal(j.ok, true, JSON.stringify(j).slice(0, 200));
  assert.ok(Array.isArray(j.result?.pending ?? j.data?.pending ?? j.pending), '应返回 pending 数组：' + JSON.stringify(j).slice(0, 200));
});

test('⑩ X1：resume 内部同步重登记（新进程 pid 新 revision）时保留新记录，下一次重启仍能捡到', async () => {
  // 旧进程 pid 900 登记过 → 新进程 pid 901 从台账文件载入 → resume → 宿主同步写 goal/change(resume) 触发本进程重登记
  const X1LEDGER = path.join(TMP, 'api-master-goals-x1.jsonl');
  const old = g.createGoalLedger({ ledgerPath: X1LEDGER, pid: 900 });
  old.onSessionEvent({ id: 'sx', header: { id: 'sx' } }, goalChange('resume', 'active'));
  const led = g.createGoalLedger({ ledgerPath: X1LEDGER, pid: 901 });
  led.loadFromLedger();
  assert.equal(led.pending().some((p) => p.sessionId === 'sx' && p.pid === 900), true, '新进程应载入旧进程的记录');
  const agent = { id: 'a-sx', session: { id: 'sx' } };
  const st = { view: { id: 'g1', revision: 3, phase: 'active', activation: 'disarmed', roundsStarted: 5, maxGoalRounds: 256 } };
  const goals = {
    get: () => ({ ...st.view }),
    resume: () => { st.view.activation = 'armed'; st.view.revision = 4; led.onSessionEvent({ id: 'sx', header: { id: 'sx' } }, goalChange('resume', 'active', { roundsStarted: 6, goal: { id: 'g1', revision: 4, objective: 'do x', phase: 'active', maxGoalRounds: 256 } })); },
  };
  const r = await g.resumePendingGoals({ ledger: led, goals, resolveAgent: async () => agent, pid: 901 });
  assert.equal(r.resumed, 1);
  const still = led.pending().find((p) => p.sessionId === 'sx');
  assert.ok(still, '重登记后的记录应保留（下一次重启还要用）');
  assert.equal(still.revision, 4);
  assert.equal(still.pid, 901);
  const next = g.createGoalLedger({ ledgerPath: X1LEDGER, pid: 902 });
  next.loadFromLedger();
  assert.equal(next.pending().some((p) => p.sessionId === 'sx' && p.revision === 4), true, '下一次重启仍可捡到');
});

test('⑪ resolveAgent 返回 {agent} 包装（宿主形态）：解包取 agent；包装里 agent 为 undefined 视为拿不到（回归：曾把包装传给 goals.get 报 agent "undefined" is not live）', async () => {
  const led = g.createGoalLedger({ ledgerPath: LEDGER, pid: 1000 });
  led.onSessionEvent({ id: 's11', header: { id: 's11' } }, goalChange('resume', 'active'));
  const real = { id: 'a-s11', session: { id: 's11' } };
  let getCalls = [];
  const goals = { get: (a) => { getCalls.push(a); return { id: 'g1', revision: 3, phase: 'active', activation: 'disarmed', roundsStarted: 1, maxGoalRounds: 256 }; }, resume: () => {} };
  const r1 = await g.resumePendingGoals({ ledger: led, goals, resolveAgent: async () => ({ agent: real }), pid: 1001 });
  assert.equal(r1.resumed, 1, '{agent:<live>} 应解包并 resume');
  assert.equal(getCalls[0], real, 'goals.get 收到的是解包后的 agent');
  // 包装里 agent 为 undefined（宿主「会话查无」形态）→ 视为拿不到，不得调 goals.get
  const led2 = g.createGoalLedger({ ledgerPath: LEDGER, pid: 1000 });
  led2.onSessionEvent({ id: 's11b', header: { id: 's11b' } }, goalChange('resume', 'active'));
  let getCalls2 = 0;
  const goals2 = { get: () => { getCalls2 += 1; return {}; }, resume: () => assert.fail('不应 resume') };
  const r2 = await g.resumePendingGoals({ ledger: led2, goals: goals2, resolveAgent: async () => ({ agent: undefined }), pid: 1001 });
  assert.equal(getCalls2, 0, 'goals.get 不应被调');
  assert.equal(r2.failed, 1);
  assert.equal(rows().filter((x) => x.event === 'goal-resumed' && x.sessionId === 's11b').at(-1).reason, 'agent-unreachable');
});

test('⑫ 失败行不刷屏：同一会话连续失败的台账行须被节流（回归：曾 500ms 短链每拍一行，20 行/10 秒）', async () => {
  const led = g.createGoalLedger({ ledgerPath: LEDGER, pid: 1100 });
  led.onSessionEvent({ id: 's12', header: { id: 's12' } }, goalChange('resumé', 'active', { goal: { id: 'g1', revision: 3, objective: 'do x', phase: 'active', maxGoalRounds: 256 } }));
  // 用 active 的正确事件（上面拼写是刻意的无效 op 但 phase active 也会登记——统一用 op=resume）
  const goals = { get: () => { throw new Error('not-live'); }, resume: () => {} };
  const before = rows().filter((x) => x.event === 'goal-resumed' && x.sessionId === 's12').length;
  for (let i = 0; i < 8; i++) await g.resumePendingGoals({ ledger: led, goals, resolveAgent: async () => ({ id: 'a' }), pid: 1101 });
  const after = rows().filter((x) => x.event === 'goal-resumed' && x.sessionId === 's12').length;
  const added = after - before;
  assert.ok(added <= 2, '8 次连续失败只应追加 ≤2 行（首行 + 节流后再记一行），实得 ' + added);
});

test('⑬ unwrapResolvedAgent：宿主 {agent}/{error} 两种包装解包；{error} 取真实错误码/消息截 120；裸对象兼容；非对象/空 agent → agent-unreachable', () => {
  const real = { id: 'a-u13', session: { id: 's-u13' } };
  assert.deepEqual(g.unwrapResolvedAgent({ agent: real }), { ok: true, agent: real }, '{agent:<live>} → ok');
  assert.deepEqual(g.unwrapResolvedAgent(real), { ok: true, agent: real }, '兼容裸 Agent 对象（mock/旧宿主）');
  for (const bad of [null, undefined, 0, '', 'agent', false]) {
    assert.deepEqual(g.unwrapResolvedAgent(bad), { ok: false, reason: 'agent-unreachable' }, `非对象 ${String(bad)} → agent-unreachable`);
  }
  for (const badAgent of [undefined, null, 'nope', 7, false, []]) {
    assert.deepEqual(g.unwrapResolvedAgent({ agent: badAgent }), { ok: false, reason: 'agent-unreachable' }, `agent 键存在但非对象值 ${JSON.stringify(badAgent)} → agent-unreachable`);
  }
  assert.deepEqual(g.unwrapResolvedAgent({ error: { code: 'session/writer-held', message: 'held by another writer' } }), { ok: false, reason: 'resolve-error:session/writer-held' }, '优先 error.code');
  assert.deepEqual(g.unwrapResolvedAgent({ error: { code: 'session/not-found', message: 'session "x" not found' } }), { ok: false, reason: 'resolve-error:session/not-found' });
  assert.deepEqual(g.unwrapResolvedAgent({ error: { message: 'no code here' } }), { ok: false, reason: 'resolve-error:no code here' }, '无 code 取 message');
  assert.deepEqual(g.unwrapResolvedAgent({ error: 'plain failure' }), { ok: false, reason: 'resolve-error:plain failure' }, '原始值取 String');
  const long = 'x'.repeat(300);
  const longRes = g.unwrapResolvedAgent({ error: { code: long } });
  assert.equal(longRes.ok, false);
  assert.equal(longRes.reason, 'resolve-error:' + 'x'.repeat(120), '错误文本截 120');
  assert.deepEqual(g.unwrapResolvedAgent({ agent: real, error: { code: 'x' } }), { ok: true, agent: real }, 'agent 键优先于 error 键');
});

test('⑭ resolveAgent 返回 {error}（宿主失败形态）→ 不得把 {error} 包装传给 goals.get；失败行记真实错误码并保留待重试；错误消失后同一记录可 resume', async () => {
  const led = g.createGoalLedger({ ledgerPath: LEDGER, pid: 1200 });
  led.onSessionEvent({ id: 's14', header: { id: 's14' } }, goalChange('resume', 'active'));
  let getCalls = 0;
  const goals = { get: () => { getCalls += 1; return undefined; }, resume: () => { assert.fail('不应 resume'); } };
  const r = await g.resumePendingGoals({ ledger: led, goals, resolveAgent: async () => ({ error: { code: 'session/writer-held', message: 'session "s14" is held by another writer' } }), pid: 1201 });
  assert.equal(getCalls, 0, 'goals.get 不应被调（{error} 不是 agent）');
  assert.equal(r.failed, 1);
  assert.equal(r.resumed, 0);
  const row = rows().filter((x) => x.event === 'goal-resumed' && x.sessionId === 's14').at(-1);
  assert.equal(row.resumed, false);
  assert.equal(row.reason, 'resolve-error:session/writer-held', '真实错误码进台账，不再报误导性 agent "undefined" is not live');
  assert.equal(led.pending().some((p) => p.sessionId === 's14'), true, '记录保留给下一拍');
  // 错误消失后同一记录能成功 resume
  const real = { id: 'a-s14', session: { id: 's14' } };
  let resumes = 0;
  const goals2 = {
    get: (a) => (a === real ? { id: 'g1', revision: 3, phase: 'active', activation: 'disarmed', roundsStarted: 5, maxGoalRounds: 256 } : undefined),
    resume: (a, ref) => { resumes += 1; assert.equal(a, real); assert.deepEqual(ref, { id: 'g1', revision: 3 }); },
  };
  const r2 = await g.resumePendingGoals({ ledger: led, goals: goals2, resolveAgent: async () => ({ agent: real }), pid: 1201 });
  assert.equal(resumes, 1);
  assert.equal(r2.resumed, 1);
  assert.equal(led.pending().some((p) => p.sessionId === 's14'), false, '成功后出清');
});

test('⑮ 子代理自有目标（parentSession 在场）→ 不单独走 resolveAgent/goals.resume；记录出清（goal-cleared reason=subagent-owned），不再永远挂 pending；下一拍零新增行', async () => {
  const led = g.createGoalLedger({ ledgerPath: LEDGER, pid: 1300 });
  led.onSessionEvent({ id: 'child-15', header: { id: 'child-15', parentSession: 'root-15' } }, goalChange('resume', 'active'));
  assert.equal(led.pending().some((p) => p.sessionId === 'child-15'), true);
  let resolveCalls = 0;
  let getCalls = 0;
  let resumes = 0;
  const goals = { get: () => { getCalls += 1; return undefined; }, resume: () => { resumes += 1; } };
  const r = await g.resumePendingGoals({ ledger: led, goals, resolveAgent: async () => { resolveCalls += 1; return { agent: { id: 'c' } }; }, pid: 1301 });
  assert.equal(resolveCalls, 0, '子代理会话不单独调 resolveAgent（宿主对 origin=subagent 一律 session/agent-busy，无法单独冷恢复）');
  assert.equal(getCalls, 0);
  assert.equal(resumes, 0);
  assert.equal(r.skipped, 1);
  assert.equal(r.failed, 0);
  assert.equal(led.pending().some((p) => p.sessionId === 'child-15'), false, '不得永远挂 pending');
  const cleared = rows().filter((x) => x.event === 'goal-cleared' && x.sessionId === 'child-15').at(-1);
  assert.ok(cleared, '写一行 goal-cleared 记录原因');
  assert.equal(cleared.reason, 'subagent-owned');
  const before = rows().length;
  await g.resumePendingGoals({ ledger: led, goals, resolveAgent: async () => undefined, pid: 1301 });
  assert.equal(rows().length, before, '出清后下一拍零新增行');
  assert.equal(led.pending().length, 0, 'goals.pending 不再恒挂子代理记录');
});

test('⑯ 竞争窗口（R）：await resolveAgent 挂起期间另一路径已 resume 并同步重登记（当前 pid、新 revision）→ already-armed 不得清掉新记录；保留 {pid:2000,revision:4}；直接 resume 只 1 次、无失败行；普通 already-armed（仍是旧记录）仍出清', async () => {
  const RLEDGER = path.join(TMP, 'api-master-goals-r.jsonl');
  const rrows = () => fs.readFileSync(RLEDGER, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const old = g.createGoalLedger({ ledgerPath: RLEDGER, pid: 1000 });
  old.onSessionEvent({ id: 'sr', header: { id: 'sr' } }, goalChange('resume', 'active'));
  assert.equal(rrows().at(-1).event, 'goal-registered');
  const led = g.createGoalLedger({ ledgerPath: RLEDGER, pid: 2000 }); // 新进程
  led.loadFromLedger();
  assert.equal(led.pending().find((p) => p.sessionId === 'sr')?.pid, 1000, '前置：载入的是旧进程 pid 1000、rev3 的记录');
  const agent = { id: 'a-sr', session: { id: 'sr' } };
  const state = { view: { id: 'g1', revision: 3, phase: 'active', activation: 'disarmed', roundsStarted: 5, maxGoalRounds: 256 } };
  let resumeCalls = 0;
  const goals = {
    get: (a) => (a === agent ? { ...state.view } : undefined),
    resume: (a, ref) => {
      resumeCalls += 1;
      assert.equal(a, agent);
      // 另一路径（残留恢复 tryResumeGoal / 外部 GUI）先 resume：宿主同步 append goal/change 并广播 session/event → 本进程同步重登记成「当前 pid 2000、新 revision 4」
      state.view.activation = 'armed';
      state.view.revision = 4;
      led.onSessionEvent({ id: 'sr', header: { id: 'sr' } }, goalChange('resume', 'active', { roundsStarted: 6, goal: { id: 'g1', revision: 4, objective: 'do x', phase: 'active', maxGoalRounds: 256 } }));
    },
  };
  let releaseResolve;
  const gate = new Promise((resolve) => { releaseResolve = resolve; });
  const runP = g.resumePendingGoals({ ledger: led, goals, resolveAgent: async () => { const v = await gate; return v; }, pid: 2000 });
  // 本函数此刻挂在 await resolveAgent 上：另一路径先完成 resume + 重登记
  goals.resume(agent, { id: 'g1', revision: 3 });
  assert.equal(resumeCalls, 1);
  const reReg = led.pending().find((p) => p.sessionId === 'sr');
  assert.ok(reReg, '另一路径重登记后索引应有当前 pid 的新记录');
  assert.equal(reReg.pid, 2000);
  assert.equal(reReg.revision, 4);
  releaseResolve({ agent });
  const r = await runP;
  assert.equal(r.resumed, 0, '本函数不再重复 resume');
  assert.equal(r.failed, 0, '不得记失败');
  assert.equal(r.skipped, 1);
  assert.equal(resumeCalls, 1, '直接 resume 只 1 次（另一路径那次）');
  const kept = led.pending().find((p) => p.sessionId === 'sr');
  assert.ok(kept, '不得清掉刚重登记的当前记录（否则下次重启丢凭据）');
  assert.equal(kept.pid, 2000);
  assert.equal(kept.revision, 4);
  assert.equal(kept.goalId, 'g1');
  assert.equal(rrows().filter((x) => x.event === 'goal-cleared' && x.reason === 'already-armed').length, 0, '末行不得是 goal-cleared already-armed');
  assert.equal(rrows().filter((x) => x.event === 'goal-resumed' && x.resumed === false).length, 0, '不得把被另一路径抢先武装记成失败刷屏');
  const next = g.createGoalLedger({ ledgerPath: RLEDGER, pid: 2001 });
  next.loadFromLedger();
  assert.equal(next.pending().some((p) => p.sessionId === 'sr' && p.revision === 4), true, '下次重启仍能载入 rev4 记录');
  // 对照：不是竞争（另一路径没动，仍是旧记录 pid1000/rev3）时 already-armed 照旧出清
  const CLEANLEDGER = path.join(TMP, 'api-master-goals-already-armed-clean.jsonl');
  const old2 = g.createGoalLedger({ ledgerPath: CLEANLEDGER, pid: 1500 });
  old2.onSessionEvent({ id: 'sc', header: { id: 'sc' } }, goalChange('resume', 'active'));
  const led2 = g.createGoalLedger({ ledgerPath: CLEANLEDGER, pid: 2000 });
  led2.loadFromLedger();
  const agent2 = { id: 'a-sc', session: { id: 'sc' } };
  const goals2 = { get: (a) => (a === agent2 ? { id: 'g1', revision: 3, phase: 'active', activation: 'armed', roundsStarted: 5, maxGoalRounds: 256 } : undefined), resume: () => { assert.fail('armed 不应再 resume'); } };
  const r2 = await g.resumePendingGoals({ ledger: led2, goals: goals2, resolveAgent: async () => ({ agent: agent2 }), pid: 2000 });
  assert.equal(r2.skipped, 1);
  assert.equal(r2.failed, 0);
  assert.equal(led2.pending().some((p) => p.sessionId === 'sc'), false, '仍是旧记录且已 armed → 出清');
  const crows = fs.readFileSync(CLEANLEDGER, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(crows.at(-1).event, 'goal-cleared');
  assert.equal(crows.at(-1).reason, 'already-armed');
});

test('⑰ exhausted 已出清不进 failures（上层不得打「待重试（exhausted）」）；out.exhausted 仍计数、台账仍记结果行', async () => {
  const ELEDGER = path.join(TMP, 'api-master-goals-exhausted.jsonl');
  const led = g.createGoalLedger({ ledgerPath: ELEDGER, pid: 1600 });
  led.onSessionEvent({ id: 'se', header: { id: 'se' } }, goalChange('resume', 'active'));
  const agent = { id: 'a-se', session: { id: 'se' } };
  let resumes = 0;
  const goals = { get: (a) => (a === agent ? { id: 'g1', revision: 3, phase: 'active', activation: 'disarmed', roundsStarted: 256, maxGoalRounds: 256 } : undefined), resume: () => { resumes += 1; } };
  const r = await g.resumePendingGoals({ ledger: led, goals, resolveAgent: async () => ({ agent }), pid: 1601 });
  assert.equal(r.exhausted, 1);
  assert.equal(r.failed, 0);
  assert.equal(resumes, 0);
  assert.deepEqual(r.failures, [], 'exhausted 已出清、不需要重试，不得进 failures（否则上层打「待重试（exhausted）」）');
  assert.equal(led.pending().some((p) => p.sessionId === 'se'), false);
  const erows = fs.readFileSync(ELEDGER, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const last = erows.filter((x) => x.event === 'goal-resumed').at(-1);
  assert.equal(last.resumed, false);
  assert.equal(last.reason, 'exhausted');
});
