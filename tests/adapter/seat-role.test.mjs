/**
 * tests/adapter/seat-role.test.mjs — 席位定位覆盖（2026-12-09「按席位手动修改定位」）钩子级单测
 *
 * 覆盖：seatRoleOverrideOf 纯读取（席位映射/trim/缺 reader 兜底）、queuePlanOf 覆盖值作为 identityKey
 * （主席位 lead／团队席 teammate／任务席 subagent）、带图仍 multimodal（视觉能力不被覆盖）、
 * 子代理不受父会话覆盖影响（覆盖只作用当前席位）、覆盖值不在映射表也生效（未命中→normal）、
 * refreshIdentityObservation（保存后标签同源即时刷新；清除回自动）。
 *
 * 隔离（硬约束：测试绝不碰真实用户主目录）：hook-core.mjs 的 STATE_FILE/REGISTRY/LIMITS 在模块加载时
 * 求值——本文件先设 DSH_HOME/API_MASTER_STATE_FILE 等再动态 import，主席位（lead）分支的 mainAPI 分槽
 * 读写全落在临时目录。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import nodeFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// —— 隔离先行（必须在动态 import 之前）：状态三件全指临时目录 ——
const home = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'api-master-seatrole-home-'));
process.env.DSH_HOME = home;
process.env.API_MASTER_STATE_FILE = path.join(home, 'hook-state.json');
process.env.API_MASTER_REGISTRY_FILE = path.join(home, 'registry.json');
process.env.API_MASTER_LIMITS_FILE = path.join(home, 'limits.json');

const { queuePlanOf, refreshIdentityObservation, getIdentityObservation, clearIdentityObservations } = await import('../../lib/adapter/hook-core.mjs');
const { setPoolReader, seatRoleOverrideOf } = await import('../../lib/adapter/api-pool.mjs');

/** 判定观测相关用例共用的映射表（键够用即可：architect→logic、backend→normal；ptc 作覆盖值样本）。 */
const MAP = { 'expert-team-architect': 'logic', 'expert-team-backend': 'normal', ptc: 'logic' };

/** 带池读取器的 reader 工厂：seatRole 按 seatRoles 参数返回覆盖。 */
function makeReader({ seatRoles = {}, pools = { logic: [{ provider: 'p-logic', model: 'm1' }], normal: [{ provider: 'p-normal', model: 'm1' }], multimodal: [{ provider: 'p-mm', model: 'm1' }] } } = {}) {
  return {
    sessionAllowSet: () => null,
    seatRole: (sessionId) => (Object.hasOwn(seatRoles, sessionId) ? seatRoles[sessionId] : null),
    modelPool: () => ({ apiSwitches: [], pools }),
    presetTaskMap: () => MAP,
    nowMinute: () => 600,
  };
}

/** 纯文本 payload（无图）。 */
function textPayload(text = 'hi') {
  return { messages: [{ role: 'user', content: [{ type: 'text', text }] }] };
}
/** 带图 payload。 */
function imagePayload() {
  return { messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] }] };
}

test.afterEach(() => {
  setPoolReader(null);
  clearIdentityObservations();
});

/* ---------- ① seatRoleOverrideOf 纯读取 ---------- */

test('seatRoleOverrideOf：席位映射（teammate→team、subagent→task、lead→main、未知→main）＋trim', () => {
  setPoolReader(makeReader({ seatRoles: { s1: { team: '  ptc  ', task: 'expert-team-backend', main: 'expert-team-architect' } } }));
  assert.equal(seatRoleOverrideOf({ sessionId: 's1', kind: 'teammate' }), 'ptc', 'teammate 取 team 列且 trim');
  assert.equal(seatRoleOverrideOf({ sessionId: 's1', kind: 'subagent' }), 'expert-team-backend', 'subagent 取 task 列');
  assert.equal(seatRoleOverrideOf({ sessionId: 's1', kind: 'lead' }), 'expert-team-architect', 'lead 取 main 列');
  assert.equal(seatRoleOverrideOf({ sessionId: 's1', kind: 'unknown' }), 'expert-team-architect', '未知身份回落 main 列（与 poolColumnOf 同源）');
});

test('seatRoleOverrideOf：无 reader／无该会话条目／空白值／缺 sessionId／seatRole 抛错 → 一律 null（自动判定）', () => {
  setPoolReader(null);
  assert.equal(seatRoleOverrideOf({ sessionId: 's1', kind: 'teammate' }), null, '无 reader → null');
  setPoolReader(makeReader({}));
  assert.equal(seatRoleOverrideOf({ sessionId: 'absent', kind: 'team'.replace('team', 'teammate') }), null, '无该会话条目 → null');
  setPoolReader(makeReader({ seatRoles: { s2: { team: '   ' } } }));
  assert.equal(seatRoleOverrideOf({ sessionId: 's2', kind: 'teammate' }), null, '空白值视为无覆盖');
  assert.equal(seatRoleOverrideOf({ kind: 'teammate' }), null, '缺 sessionId → null');
  const throwing = { seatRole: () => { throw new Error('boom'); } };
  setPoolReader(throwing);
  assert.equal(seatRoleOverrideOf({ sessionId: 's3', kind: 'teammate' }), null, 'seatRole 抛错 → null（fail-open 自动判定）');
});

/* ---------- ② queuePlanOf：覆盖值作为 identityKey ---------- */

test('queuePlanOf：主席位（lead）手动定位覆盖 → 覆盖值查映射表定池；观测行带 override/setting/overrideRole', () => {
  const reader = makeReader({ seatRoles: { 'sess-lead': { main: 'expert-team-architect' } } });
  setPoolReader(reader);
  const reqCtx = {
    identity: { kind: 'lead', name: 'lead', sessionId: 'sess-lead' },
    payload: { provider: 'p-normal', model: 'm1', ...textPayload() },
    isMainDialogue: true,
    rt: { ctx: { get: () => undefined } },
  };
  const plan = queuePlanOf(reqCtx);
  assert.equal(plan.taskKind, 'logic', 'main 席位覆盖 expert-team-architect → logic 池（自动形态该会话无角色名无 preset，本为 normal）');
  const obs = getIdentityObservation('sess-lead');
  assert.ok(obs, '观测行已记');
  assert.equal(obs.source, 'seat-override');
  assert.equal(obs.override, true);
  assert.equal(obs.setting, 'manual');
  assert.equal(obs.overrideRole, 'expert-team-architect');
  assert.equal(obs.autoIdentityKey, 'lead', '自动标识＝角色名（lead 的 name 即 lead）；清除覆盖后按它回自动');
  assert.equal(obs.identityKey, 'expert-team-architect', '标签数据源＝用户设的定位');
});

test('queuePlanOf：团队席覆盖压过 payload 标记与角色名（用户手选最高）；无覆盖回落自动', () => {
  // ① 有覆盖：payload 标记说 expert-team-backend（normal），席位覆盖 expert-team-architect → logic
  const withOverride = makeReader({ seatRoles: { 'sess-t1': { team: 'expert-team-architect' } } });
  setPoolReader(withOverride);
  const marked = textPayload('do things\n[api-master:identity expert-team-backend]');
  const plan = queuePlanOf({
    identity: { kind: 'teammate', name: 'expert-team-frontend', sessionId: 'sess-t1' },
    payload: marked,
    requestApi: { provider: 'p-logic', model: 'm1' },
    rt: { ctx: { get: () => undefined } },
  });
  assert.equal(plan.taskKind, 'logic', '席位覆盖压过 payload 标记（手选最高）');
  assert.equal(getIdentityObservation('sess-t1').source, 'seat-override');
  // ② 无覆盖：同 payload 回落标记 → normal（自动判定不受影响）
  setPoolReader(makeReader({}));
  clearIdentityObservations();
  const plan2 = queuePlanOf({
    identity: { kind: 'teammate', name: 'expert-team-frontend', sessionId: 'sess-t2' },
    payload: marked,
    requestApi: { provider: 'p-normal', model: 'm1' },
    rt: { ctx: { get: () => undefined } },
  });
  assert.equal(plan2.taskKind, 'normal', '无覆盖 → payload 标记（normal）');
  const obs2 = getIdentityObservation('sess-t2');
  assert.equal(obs2.source, 'payload-mark');
  assert.equal(obs2.override, false);
  assert.equal(obs2.setting, 'auto');
  assert.equal(obs2.autoIdentityKey, 'expert-team-backend', '自动标识被记录（清除覆盖时的还原依据）');
});

test('queuePlanOf：手选席位定位是判定依据——带图也不越过（用户裁决 2026-12-09）', () => {
  // 手选 backend（映射 normal）＋带图 → 仍 normal：手选就是判定依据，带图只在自动判定时生效
  const reader = makeReader({ seatRoles: { 'sess-img': { task: 'expert-team-backend' } } });
  setPoolReader(reader);
  const plan = queuePlanOf({
    identity: { kind: 'subagent', name: '', sessionId: 'sess-img' },
    payload: imagePayload(),
    requestApi: { provider: 'p-mm', model: 'm1' },
    rt: { ctx: { get: () => undefined } },
  });
  assert.equal(plan.taskKind, 'normal', '手选命中映射表 → 按手选，带图不越过');
  const obs = getIdentityObservation('sess-img');
  assert.equal(obs.identityKey, 'expert-team-backend', '身份键＝手选角色（观测与路由同源）');
  assert.equal(obs.setting, 'manual');
  assert.equal(obs.taskKind, 'normal', '观测与路由同源');
});

test('queuePlanOf：手选了映射表里没有的角色 → 带图仍 multimodal（手选查不到时回落自动）', () => {
  const reader = makeReader({ seatRoles: { 'sess-img2': { task: 'no-such-role' } } });
  setPoolReader(reader);
  const plan = queuePlanOf({
    identity: { kind: 'subagent', name: '', sessionId: 'sess-img2' },
    payload: imagePayload(),
    requestApi: { provider: 'p-mm', model: 'm1' },
    rt: { ctx: { get: () => undefined } },
  });
  assert.equal(plan.taskKind, 'multimodal', '手选角色不在映射表 → 回落带图判定');
  assert.equal(getIdentityObservation('sess-img2').identityKey, 'no-such-role', '身份键仍是手选值（标签能看到设了什么）');
});

test('queuePlanOf：无手选时带图 → multimodal（自动判定不变）', () => {
  const reader = makeReader({});
  setPoolReader(reader);
  const plan = queuePlanOf({
    identity: { kind: 'subagent', name: '', sessionId: 'sess-img3' },
    payload: imagePayload(),
    requestApi: { provider: 'p-mm', model: 'm1' },
    rt: { ctx: { get: () => undefined } },
  });
  assert.equal(plan.taskKind, 'multimodal');
  assert.equal(getIdentityObservation('sess-img3').taskKindSource, 'image');
});

test('queuePlanOf：子代理不受父会话覆盖影响（覆盖只作用当前席位）；子代理用自己的任务席覆盖', () => {
  // 父（lead）main 席位覆盖 architect；子代理自己的 sessionId 无覆盖 → 按自身自动判定（backend→normal）
  const reader = makeReader({ seatRoles: { 'sess-parent': { main: 'expert-team-architect' } } });
  setPoolReader(reader);
  const childAuto = queuePlanOf({
    identity: { kind: 'subagent', name: '', sessionId: 'sess-child', agentPreset: 'expert-team-backend', depth: 1 },
    payload: textPayload(),
    requestApi: { provider: 'p-normal', model: 'm1' },
    rt: { ctx: { get: () => undefined } },
  });
  assert.equal(childAuto.taskKind, 'normal', '父的 main 覆盖不传给子代理（键按会话自身 sessionId）');
  // 子代理自己的 task 席位覆盖 → 用自己的
  setPoolReader(makeReader({ seatRoles: { 'sess-parent': { main: 'expert-team-architect' }, 'sess-child': { task: 'expert-team-architect' } } }));
  clearIdentityObservations();
  const childOverride = queuePlanOf({
    identity: { kind: 'subagent', name: '', sessionId: 'sess-child', agentPreset: 'expert-team-backend', depth: 1 },
    payload: textPayload(),
    requestApi: { provider: 'p-logic', model: 'm1' },
    rt: { ctx: { get: () => undefined } },
  });
  assert.equal(childOverride.taskKind, 'logic', '子代理用自己的任务席覆盖');
});

test('queuePlanOf：覆盖值不在映射表也生效——未命中走 normal（缺省普通），标签仍显示用户设的定位', () => {
  setPoolReader(makeReader({ seatRoles: { 'sess-x': { team: 'custom-role-not-in-map' } } }));
  const plan = queuePlanOf({
    identity: { kind: 'teammate', name: 'expert-team-frontend', sessionId: 'sess-x' },
    payload: textPayload(),
    requestApi: { provider: 'p-normal', model: 'm1' },
    rt: { ctx: { get: () => undefined } },
  });
  assert.equal(plan.taskKind, 'normal', '未命中映射表 → normal（缺省普通）');
  const obs = getIdentityObservation('sess-x');
  assert.equal(obs.overrideRole, 'custom-role-not-in-map', '标签数据源保留用户设的定位');
  assert.equal(obs.identityKey, 'custom-role-not-in-map');
  assert.equal(obs.override, true);
});

test('queuePlanOf：席位覆盖值是规范类型词（logic/normal/multimodal）→ 直接按该类型取池（2026-12-09 三类型直选，修复「类型选择与模型池类型不一致」）', () => {
  // 用户路径：席位类型面板「直接指定类型」存的就是类型词本身——不再要求映射表里有同名角色。
  // 旧口径 identityKey='logic' 查映射表未命中 → normal，用户选「逻辑型」却落普通池。
  const reader = makeReader({ seatRoles: { 'sess-kind': { main: 'logic' } } });
  setPoolReader(reader);
  const plan = queuePlanOf({
    identity: { kind: 'lead', name: 'lead', sessionId: 'sess-kind' },
    payload: { provider: 'p-logic', model: 'm1', ...textPayload() },
    isMainDialogue: true,
    rt: { ctx: { get: () => undefined } },
  });
  assert.equal(plan.taskKind, 'logic', '手选类型词 logic → logic 池（旧口径落 normal）');
  let obs = getIdentityObservation('sess-kind');
  assert.equal(obs.overrideRole, 'logic', '观测保留用户设的类型词');
  assert.equal(obs.taskKind, 'logic', '观测与路由同源');
  assert.equal(obs.taskKindSource, 'default', '类型词生效不经映射表（source=default）');
  // 手选类型词＋带图 → 仍按手选（与「手选命中映射表」同一支：手选即判定依据，带图不越过）
  clearIdentityObservations();
  const planImg = queuePlanOf({
    identity: { kind: 'lead', name: 'lead', sessionId: 'sess-kind' },
    payload: { provider: 'p-logic', model: 'm1', ...imagePayload() },
    isMainDialogue: true,
    rt: { ctx: { get: () => undefined } },
  });
  assert.equal(planImg.taskKind, 'logic', '手选类型词＋带图 → 按手选 logic');
  // multimodal 类型词同样直接生效（无图）
  setPoolReader(makeReader({ seatRoles: { 'sess-kind2': { team: 'multimodal' } } }));
  const planMm = queuePlanOf({
    identity: { kind: 'teammate', name: 'expert-team-frontend', sessionId: 'sess-kind2' },
    payload: textPayload(),
    requestApi: { provider: 'p-mm', model: 'm1' },
    rt: { ctx: { get: () => undefined } },
  });
  assert.equal(planMm.taskKind, 'multimodal', '手选类型词 multimodal → multimodal 池');
});

/* ---------- ③ refreshIdentityObservation（保存后标签同源即时刷新） ---------- */

test('refreshIdentityObservation：设覆盖 → identityKey/taskKind/override 即时重算（与路由同一 taskKindOf）；清覆盖 → 回自动标识与来源', () => {
  setPoolReader(makeReader({}));
  // 种一条自动观测（teammate，标记 backend→normal）
  queuePlanOf({
    identity: { kind: 'teammate', name: 'expert-team-frontend', sessionId: 'sess-r1' },
    payload: textPayload('x\n[api-master:identity expert-team-backend]'),
    requestApi: { provider: 'p-normal', model: 'm1' },
    rt: { ctx: { get: () => undefined } },
  });
  // 设覆盖：ptc → logic
  assert.equal(refreshIdentityObservation('sess-r1', 'ptc', MAP), true, '有观测 → 刷新成功');
  let obs = getIdentityObservation('sess-r1');
  assert.equal(obs.identityKey, 'ptc');
  assert.equal(obs.taskKind, 'logic', '与路由同一 taskKindOf 重算');
  assert.equal(obs.override, true);
  assert.equal(obs.setting, 'manual');
  assert.equal(obs.source, 'seat-override');
  assert.equal(obs.autoIdentityKey, 'expert-team-backend', '自动标识保留');
  assert.equal(obs.autoSource, 'payload-mark', '自动来源保留');
  // 清除覆盖：回自动
  assert.equal(refreshIdentityObservation('sess-r1', null, MAP), true);
  obs = getIdentityObservation('sess-r1');
  assert.equal(obs.identityKey, 'expert-team-backend', '回自动标识');
  assert.equal(obs.taskKind, 'normal');
  assert.equal(obs.override, false);
  assert.equal(obs.setting, 'auto');
  assert.equal(obs.source, 'payload-mark', '来源还原（非 seat-override）');
});

test('refreshIdentityObservation：无观测返回 false（不造数）；空串视为清除', () => {
  clearIdentityObservations();
  setPoolReader(makeReader({}));
  assert.equal(refreshIdentityObservation('sess-none', 'ptc', MAP), false, '该会话还没有被钩子处理过的请求 → 不猜');
  assert.equal(getIdentityObservation('sess-none'), null);
  // 空串＝清除语义（与 seatRole.set role='' 对应）
  queuePlanOf({
    identity: { kind: 'subagent', name: '', sessionId: 'sess-r2', agentPreset: 'expert-team-backend', depth: 1 },
    payload: textPayload(),
    requestApi: { provider: 'p-normal', model: 'm1' },
    rt: { ctx: { get: () => undefined } },
  });
  assert.equal(refreshIdentityObservation('sess-r2', '   ', MAP), true);
  const obs = getIdentityObservation('sess-r2');
  assert.equal(obs.override, false, '空白串 → 清覆盖');
  assert.equal(obs.identityKey, 'expert-team-backend', '回自动（preset）');
});

/* ---------- 清理 ---------- */

test.after(() => {
  try { nodeFs.rmSync(home, { recursive: true, force: true }); } catch { /* 清理失败不放大 */ }
});
