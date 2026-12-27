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
