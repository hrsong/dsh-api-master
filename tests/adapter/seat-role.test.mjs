/**
 * tests/adapter/seat-role.test.mjs — 席位定位覆盖（「按席位手动修改定位」）钩子级单测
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

const { queuePlanOf, refreshIdentityObservation, getIdentityObservation, clearIdentityObservations, resolveIdentity, identityOfSession, seatOfIdentityKind, unobservedSeatState } = await import('../../lib/adapter/hook-core.mjs');
const { setPoolReader, seatRoleOverrideOf, poolColumnOf, resolveTaskKindOf } = await import('../../lib/adapter/api-pool.mjs');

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
  assert.equal(obs.identityKey, 'expert-team-architect', '标签数据源＝手动设定的定位');
});

test('queuePlanOf：团队席覆盖压过 payload 标记与角色名（手选最高）；无覆盖回落自动', () => {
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

test('queuePlanOf：手选席位定位是判定依据——带图也不越过（约定）', () => {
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

test('queuePlanOf：覆盖值不在映射表也生效——未命中走 normal（缺省普通），标签仍显示手动设定的定位', () => {
  setPoolReader(makeReader({ seatRoles: { 'sess-x': { team: 'custom-role-not-in-map' } } }));
  const plan = queuePlanOf({
    identity: { kind: 'teammate', name: 'expert-team-frontend', sessionId: 'sess-x' },
    payload: textPayload(),
    requestApi: { provider: 'p-normal', model: 'm1' },
    rt: { ctx: { get: () => undefined } },
  });
  assert.equal(plan.taskKind, 'normal', '未命中映射表 → normal（缺省普通）');
  const obs = getIdentityObservation('sess-x');
  assert.equal(obs.overrideRole, 'custom-role-not-in-map', '标签数据源保留手动设定的定位');
  assert.equal(obs.identityKey, 'custom-role-not-in-map');
  assert.equal(obs.override, true);
});

test('queuePlanOf：席位覆盖值是规范类型词（logic/normal/multimodal）→ 直接按该类型取池（三类型直选，修复「类型选择与模型池类型不一致」）', () => {
  // 用户路径：席位类型面板「直接指定类型」存的就是类型词本身——不再要求映射表里有同名角色。
  // 旧口径 identityKey='logic' 查映射表未命中 → normal，选了「逻辑型」却落普通池。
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
  assert.equal(obs.overrideRole, 'logic', '观测保留手动设定的类型词');
  assert.equal(obs.taskKind, 'logic', '观测与路由同源');
  assert.equal(obs.taskKindSource, 'canonical', '类型词生效不经映射表（source=canonical：手选规范类型词，与「什么都没设」的 default 可区分）');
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

/* ---------- ④ 无观测会话的席位兜底（「新会话点『点此设定』：点得开、设不了」） ---------- */

/** 宿主服务替身（与 resolveIdentity 同口径：sessions.list() 找会话、agents.get(sessionId) 取 agent、agentTeams.tryMembership 判团队成员）。 */
function hostServices(sessions, { teams = {}, teamThrows = false } = {}) {
  return {
    sessions: { list: () => sessions.map((s) => ({ ...s })) },
    agents: { get: (id) => sessions.find((s) => s.id === id)?.agent },
    agentTeams: {
      tryMembership: (agent) => {
        if (teamThrows) throw new Error('team service down');
        return teams[agent?.id];
      },
    },
  };
}
const HDR = (id, extra = {}) => ({ id, createdAt: 1, isSeeded: false, agentPreset: 'standard', ...extra });
const SESSIONS = [
  { id: 'fresh-main', header: HDR('fresh-main'), agent: { id: 'fresh-main' } },                                 // 顶层会话（点「新会话」刚建、还没发消息）
  { id: 'fresh-sub', header: HDR('fresh-sub', { origin: 'subagent', delegationDepth: 1 }) },                   // 子代理会话（会话头 origin＋深度）
  { id: 'fresh-depth', header: HDR('fresh-depth', { delegationDepth: 2 }), agent: { id: 'fresh-depth' } },      // 只有深度（历史形态）
  { id: 'fresh-fork', header: HDR('fresh-fork', { isSeeded: true, parentSession: 'fresh-main' }), agent: { id: 'fresh-fork' } }, // 普通分叉：有 parentSession 但不是 subagent → 仍是顶层
  { id: 'fresh-lead', header: HDR('fresh-lead'), agent: { id: 'fresh-lead' } },                                 // 团队主席
  { id: 'fresh-mate', header: HDR('fresh-mate'), agent: { id: 'fresh-mate' } },                                 // 团队队友
  { id: 'fresh-noheader' },                                                                                      // 无会话头
];
const TEAMS = { 'fresh-lead': { role: 'lead', name: 'lead' }, 'fresh-mate': { role: 'teammate', name: 'expert-team-backend' } };

test('identityOfSession 与 resolveIdentity 同源：同一份会话注册表判出同一身份（lead/teammate/subagent/普通分叉/团队服务抛错回落会话头）；推不出 → null', () => {
  const services = hostServices(SESSIONS, { teams: TEAMS });
  const rt = { ctx: { get: (name) => services[name] } };
  const expected = {
    'fresh-main': { kind: 'lead', name: '', depth: 0, agentPreset: 'standard' },
    'fresh-sub': { kind: 'subagent', name: '', depth: 1, agentPreset: 'standard' },
    'fresh-depth': { kind: 'subagent', name: '', depth: 2, agentPreset: 'standard' },
    'fresh-fork': { kind: 'lead', name: '', depth: 0, agentPreset: 'standard' },
    'fresh-lead': { kind: 'lead', name: 'lead', depth: 0, agentPreset: 'standard' },
    'fresh-mate': { kind: 'teammate', name: 'expert-team-backend', depth: 0, agentPreset: 'standard' },
  };
  for (const [sessionId, want] of Object.entries(expected)) {
    const inferred = identityOfSession(sessionId, services);
    assert.deepEqual(inferred, want, `${sessionId}：按会话推出的身份`);
    const routed = resolveIdentity({ sessionId }, rt);
    assert.equal(routed.kind, inferred.kind, `${sessionId}：此刻真发一条请求，路由判出的身份类别与推断一致`);
    assert.equal(routed.name, inferred.name, `${sessionId}：角色名一致`);
    assert.equal(routed.agentPreset, inferred.agentPreset, `${sessionId}：preset 一致`);
    assert.equal(poolColumnOf(routed.kind), seatOfIdentityKind(inferred.kind), `${sessionId}：路由读覆盖的席位列＝面板写入的席位`);
  }
  // 团队服务抛错 → 回落会话头（顶层会话仍判 lead），不因服务故障丢席位
  assert.deepEqual(identityOfSession('fresh-main', hostServices(SESSIONS, { teamThrows: true })), expected['fresh-main']);
  // 推不出：无会话头／会话查无／服务缺席／list 抛错 → null（调用方显示未知，不猜）
  assert.equal(identityOfSession('fresh-noheader', services), null, '会话条目无会话头');
  assert.equal(identityOfSession('absent', services), null, '会话不在注册表');
  assert.equal(identityOfSession('fresh-main', {}), null, '服务缺席');
  assert.equal(identityOfSession('fresh-main', { sessions: { list: () => { throw new Error('boom'); } } }), null, 'sessions.list 抛错');
  assert.equal(identityOfSession('', services), null, '空 sessionId');
});

test('seatOfIdentityKind：严格三类（lead→main、teammate→team、subagent→task），其余 → null（不回落 main——席位是写 seatRoles 的键，区别于 poolColumnOf 的读列过滤口径）', () => {
  assert.equal(seatOfIdentityKind('lead'), 'main');
  assert.equal(seatOfIdentityKind('teammate'), 'team');
  assert.equal(seatOfIdentityKind('subagent'), 'task');
  for (const kind of ['unknown', 'cron', 'auto-review', 'constructor', '', undefined, null, 1]) {
    assert.equal(seatOfIdentityKind(kind), null, `${String(kind)} → null`);
  }
  assert.equal(poolColumnOf('unknown'), 'main', '对照：读列口径 unknown 回落 main（两套口径各有用途，不混用）');
});

test('unobservedSeatState：推出席位＋该席位有手动定位 → 按路由同一判定给出类型（不落观测表）；无手动定位 → override:null；只取对应席位列（main 的覆盖不算到 task 上）；推不出席位 → seat:null', () => {
  clearIdentityObservations();
  setPoolReader(makeReader({ pools: { logic: [{ provider: 'p-logic', model: 'm1' }], normal: [], multimodal: [] } }));
  const services = hostServices(SESSIONS, { teams: TEAMS });
  // ① 顶层会话（main）、已设类型词 logic → logic（类型词直接生效）；poolConfigured 按该类型池现算
  const main = unobservedSeatState('fresh-main', services, { main: 'logic' }, MAP);
  assert.equal(main.seat, 'main');
  assert.equal(main.identity.kind, 'lead');
  assert.deepEqual(main.override, { identityKey: 'logic', taskKind: 'logic', taskKindSource: 'canonical', source: 'seat-override', overrideRole: 'logic', poolConfigured: true });
  // ② 同一会话只设了 task 列的覆盖（不是它的席位）→ 视为无手动定位
  const wrongSeat = unobservedSeatState('fresh-main', services, { task: 'logic' }, MAP);
  assert.equal(wrongSeat.seat, 'main');
  assert.equal(wrongSeat.override, null, '别的席位的覆盖不算到本席位');
  // ③ 子代理会话（task）、覆盖 ptc → 映射表 logic；taskKindSource=map
  const sub = unobservedSeatState('fresh-sub', services, { task: 'ptc' }, MAP);
  assert.equal(sub.seat, 'task');
  assert.deepEqual(sub.override, { identityKey: 'ptc', taskKind: 'logic', taskKindSource: 'map', source: 'seat-override', overrideRole: 'ptc', poolConfigured: true });
  // ④ 无覆盖／空白覆盖／无 seatRoles → override:null、按会话当前预设（standard，未设映射）给出自动类型（席位仍推出）
  assert.deepEqual(unobservedSeatState('fresh-main', services, null, MAP), {
    identity: { kind: 'lead', name: '', depth: 0, agentPreset: 'standard' },
    seat: 'main',
    override: null,
    auto: { identityKey: 'standard', taskKind: 'normal', taskKindSource: 'default', source: 'preset', poolConfigured: false },
  });
  const blank = unobservedSeatState('fresh-main', services, { main: '   ' }, MAP);
  assert.equal(blank.override, null, '空白覆盖＝无');
  assert.equal(blank.auto.identityKey, 'standard', '空白覆盖＝无 → 走自动形态');
  // ④b 自动形态与路由同源：auto.taskKind 等于路由用的同一纯函数 resolveTaskKindOf 对同一输入的结果（不调 queuePlanOf——它会写观测行）
  const subAuto = unobservedSeatState('fresh-sub', services, null, MAP);
  assert.equal(subAuto.override, null);
  assert.equal(subAuto.auto.identityKey, subAuto.identity.agentPreset, '自动形态的判定键＝会话当前预设');
  assert.equal(
    subAuto.auto.taskKind,
    resolveTaskKindOf({ payload: null, identityKey: subAuto.identity.agentPreset, identityKind: 'subagent', presetTaskMap: MAP }).taskKind,
    '自动形态的类型＝路由同一纯函数（UI 不另造一套）',
  );
  // ⑤ 推不出席位 → seat:null、override:null、auto:null
  assert.deepEqual(unobservedSeatState('absent', services, { main: 'logic' }, MAP), { identity: null, seat: null, override: null, auto: null });
  // ⑥ 全程不落观测表（观测行只记真实请求）
  assert.equal(getIdentityObservation('fresh-main'), null);
  assert.equal(getIdentityObservation('fresh-sub'), null);
});

test('新会话预设类型端到端（主对话；本文件状态档已隔离）：按会话推出席位 main → 面板照该席位写覆盖 → 这个会话第一条请求按预设类型路由；对照无预设＝normal', () => {
  clearIdentityObservations();
  const services = hostServices(SESSIONS, { teams: TEAMS });
  const rt = { ctx: { get: (name) => services[name] } };
  const payload = { provider: 'p-normal', model: 'm1', ...textPayload() };
  const request = () => queuePlanOf({ identity: resolveIdentity({ sessionId: 'fresh-main' }, rt), payload, rt });
  // ① 没预设：自动形态（无角色名、无标记，preset=standard 不在映射表）→ normal
  setPoolReader(makeReader({}));
  assert.equal(request().taskKind, 'normal', '对照：无预设的新会话自动形态＝normal');
  // ② 面板照 identity.current 推出的席位写「逻辑型」（写的就是 seatRoles[会话][席位]）→ 第一条请求即 logic
  const seat = unobservedSeatState('fresh-main', services, null, MAP).seat;
  assert.equal(seat, 'main');
  setPoolReader(makeReader({ seatRoles: { 'fresh-main': { [seat]: 'logic' } } }));
  clearIdentityObservations();
  assert.equal(request().taskKind, 'logic', '预设对第一条请求即生效');
  const obs = getIdentityObservation('fresh-main');
  assert.equal(obs.identityKind, 'lead', '请求之后观测行记的身份＝按会话推出的身份');
  assert.equal(obs.override, true);
  assert.equal(obs.overrideRole, 'logic');
  assert.equal(obs.taskKind, 'logic', '观测与路由同值');
});

/* ---------- 清理 ---------- */

test.after(() => {
  try { nodeFs.rmSync(home, { recursive: true, force: true }); } catch { /* 清理失败不放大 */ }
});
