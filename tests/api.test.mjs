/**
 * tests/api.test.mjs — 服务端 HTTP handler 单测（node 直跑，不启宿主）
 *
 * 覆盖：API 分发（未知 method 400、缺参 400、四方法正路）、服务端杀开关
 * （killswitch.get/set 状态读写；约定：停用只停钩子路由干预，端点数据方法照常 200
 * 可读写，不再 403；钩子直通由 hook-core 侧既有用例覆盖）。
 * handler 直调（Request 构造），全部用临时目录，不触真实 ~。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import nodeFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createApiHandler, createKillswitch, collectProviders, normalizeConfig, resolveCredentialSpec, PROVIDER_CREDENTIAL_MAP, DEEPSEEK_BASE_URL_ENV, API_PATH, DEFAULT_DISABLE_MARKER, createModelPoolStore, DEFAULT_MODEL_POOL_PATH, SUBAGENT_MODEL_SELECTION_NS, apply } from '../lib/index.js';
import { queuePlanOf, clearIdentityObservations, getIdentityObservation, resolveIdentity, notePresetSelected } from '../lib/adapter/hook-core.mjs';
import { setPoolReader, poolColumnOf, taskKindOf } from '../lib/adapter/api-pool.mjs';
import { createPoolStore } from '../lib/pool.mjs';
import { createPresetTaskMapStore, defaultPresetTaskKind, presetDefaultsOf } from '../lib/model-pool.mjs';
import { resolveStatePath } from '../lib/state-path.mjs';
import { bumpConfig, configVersionNow, configBumpedAt, configBumpSource, resetConfigSignalForTest } from '../lib/config-signal.mjs';
import { maybeWarmModelListings, sessionModelCurrentOf, getDisableMarkerPath, setDisableMarkerPath, emergencyStopReason } from '../lib/adapter/hook-core.mjs';
import { recordApiFailure, recordApiSuccess, lastFailureByApi, lastFailureNoteOf, apiStatusByApi, apiStatusRows, API_STATUS_MAX } from '../lib/adapter/hook-core.mjs';

function tmpDir() {
  return nodeFs.mkdtempSync(path.join(os.tmpdir(), 'api-master-api-'));
}

/**
 * 内存 fs：全部 IO 走内存 map，绝不触真实文件系统。
 * 用于「DSH_HOME 未设」的迁移用例——那时 target 落在真实 ~/.dsh 下，硬约束禁真实家目录 IO。
 */
function memFs(initial = {}) {
  const files = new Map(Object.entries(initial).map(([k, v]) => [path.resolve(k), v]));
  const calls = { exists: [], copy: [], mkdir: [] };
  return {
    files,
    calls,
    existsSync(p) {
      calls.exists.push(path.resolve(String(p)));
      return files.has(path.resolve(String(p)));
    },
    copyFileSync(src, dest) {
      const s = path.resolve(String(src));
      const d = path.resolve(String(dest));
      calls.copy.push([s, d]);
      files.set(d, files.get(s));
    },
    mkdirSync(p) {
      calls.mkdir.push(path.resolve(String(p)));
    },
    /** 断言辅助：读内存 map（非 node:fs）。 */
    readFileSync(p) {
      const k = path.resolve(String(p));
      if (!files.has(k)) throw new Error(`ENOENT (memFs): ${k}`);
      return files.get(k);
    },
  };
}

function samplePool(overrides = {}) {
  return {
    useSystem: false,
    configureTeam: true,
    configureTask: false,
    apis: [{ name: 'opencode-go', main: 'opencode-go', team: '', task: '' }],
    ...overrides,
  };
}

/** 造 handler + 临时存储。env 默认无杀开关变量。presetTaskMapStore 可选注入（席位定位刷新观测的映射表用例）。 */
function makeHandler({ env = {}, statePath, modelPoolStatePath, markerPath, markerByEnv = false, getService, includeConfigurable = false, includeUnavailable = false, showUnknown = false, credentialRefs = {}, profileYmlPath = null, fs = undefined, presetTaskMapStore = null } = {}) {
  // 隔离（硬约束：测试绝不写真实家目录）：未显式给 statePath 时也落临时目录，
  // 不让 createPoolStore 走缺省解析（缺省 = <DSH_HOME>/data/plugins/api-master/，DSH_HOME 未设时会解析到真实 ~/.dsh）。
  const store = createPoolStore({ statePath: statePath ?? path.join(tmpDir(), 'pools.json') });
  const modelPoolStore = createModelPoolStore({ statePath: modelPoolStatePath ?? path.join(os.tmpdir(), `api-master-mp-${Math.random().toString(36).slice(2)}.json`) });
  // 隔离（硬约束：测试绝不碰真实家目录）：未显式给 markerPath 时标志也落临时目录，
  // 不让 createKillswitch 走缺省解析（缺省 = <DSH_HOME>/data/plugins/api-master/，DSH_HOME 未设时解析到真实 ~/.dsh）。
  // markerByEnv=true：专供「缺省随 DSH_HOME」用例——不传 markerPath，让 createKillswitch 按注入 env 现算（env 必须带 tmp DSH_HOME）。
  const gate = markerByEnv
    ? createKillswitch({ env })
    : createKillswitch({ env, markerPath: markerPath ?? path.join(tmpDir(), 'api-master.disabled') });
  const handler = createApiHandler({ store, modelPoolStore, presetTaskMapStore, gate, getService, includeConfigurable, includeUnavailable, showUnknown, credentialRefs, env, profileYmlPath, fs });
  return { store, modelPoolStore, gate, handler };
}

async function call(handler, payload, { raw = null } = {}) {
  const body = raw ?? JSON.stringify(payload);
  const response = await handler(new Request('http://x' + API_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  }));
  const json = await response.json();
  return { status: response.status, json };
}

/* ---------- ① 分发与 400 ---------- */

test('未知 method → 400 unknown method', async () => {
  const { handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json') });
  const { status, json } = await call(handler, { method: 'nope' });
  assert.equal(status, 400);
  assert.equal(json.ok, false);
  assert.match(json.error, /unknown method/);
});

test('非法 JSON body → 400 invalid json', async () => {
  const { handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json') });
  const { status, json } = await call(handler, null, { raw: 'not json' });
  assert.equal(status, 400);
  assert.match(json.error, /invalid json/);
});

test('pool.get 缺/空 sessionId → 400（风险 1：防空键污染）', async () => {
  const { handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json') });
  const missing = await call(handler, { method: 'pool.get', params: {} });
  assert.equal(missing.status, 400);
  assert.match(missing.json.error, /sessionId must be a non-empty string/);
  const blank = await call(handler, { method: 'pool.get', params: { sessionId: '   ' } });
  assert.equal(blank.status, 400);
});

test('pool.set 非法 pool → 400 且不落盘', async () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'pools.json');
  const { handler } = makeHandler({ statePath });
  const { status, json } = await call(handler, {
    method: 'pool.set',
    params: { sessionId: 'session-1111', pool: { useSystem: 'x' } },
  });
  assert.equal(status, 400);
  assert.match(json.error, /invalid pool/);
  assert.equal(nodeFs.existsSync(statePath), false);
});

test('pool.clear 缺 sessionId → 400', async () => {
  const { handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json') });
  const { status } = await call(handler, { method: 'pool.clear', params: {} });
  assert.equal(status, 400);
});

/* ---------- ② 四方法正路 ---------- */

test('pool.get：未配置返回 null；set 后回读一致（与部署后端点验收同口径）', async () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'pools.json');
  const { handler } = makeHandler({ statePath });
  const before = await call(handler, { method: 'pool.get', params: { sessionId: 'session-1111' } });
  assert.equal(before.status, 200);
  assert.equal(before.json.ok, true);
  assert.equal(before.json.data, null, '未配置返回 null，前端走默认值');

  const saved = await call(handler, {
    method: 'pool.set',
    params: { sessionId: 'session-1111', pool: samplePool() },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.data.saved, true);
  assert.ok(Number.isFinite(saved.json.data.updatedAt));

  const after = await call(handler, { method: 'pool.get', params: { sessionId: 'session-1111' } });
  assert.deepEqual(
    { useSystem: after.json.data.useSystem, configureTeam: after.json.data.configureTeam, configureTask: after.json.data.configureTask, apis: after.json.data.apis },
    { useSystem: false, configureTeam: true, configureTask: false, apis: samplePool().apis }
  );
  const disk = JSON.parse(nodeFs.readFileSync(statePath, 'utf8'));
  assert.equal(disk.pools['session-1111'].apis[0].name, 'opencode-go', '文件内容核对');
});

test('pool.clear：删除槽位 200 幂等；data.existed 报告', async () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'pools.json');
  const { handler } = makeHandler({ statePath });
  await call(handler, { method: 'pool.set', params: { sessionId: 'session-1111', pool: samplePool() } });
  const cleared = await call(handler, { method: 'pool.clear', params: { sessionId: 'session-1111' } });
  assert.equal(cleared.status, 200);
  assert.deepEqual(cleared.json.data, { cleared: true, sessionId: 'session-1111', existed: true });
  const again = await call(handler, { method: 'pool.clear', params: { sessionId: 'session-1111' } });
  assert.equal(again.json.data.existed, false);
  const got = await call(handler, { method: 'pool.get', params: { sessionId: 'session-1111' } });
  assert.equal(got.json.data, null);
});

test('identity.current：无观测 → unknown:true（不猜类型）；缺 sessionId 也不 500', async () => {
  clearIdentityObservations();
  const { handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json') });
  const missing = await call(handler, { method: 'identity.current', params: {} });
  assert.equal(missing.status, 200);
  assert.equal(missing.json.data.unknown, true);
  const none = await call(handler, { method: 'identity.current', params: { sessionId: 'session-never-requested' } });
  assert.equal(none.status, 200);
  assert.deepEqual(none.json.data, { unknown: true, sessionId: 'session-never-requested' });
});

test('identity.current 与 queuePlanOf 的 taskKind 同源（normal/logic/multimodal 三例＋ptc 一例，值必须相等）', async () => {
  clearIdentityObservations();
  // 映射表由测试自己写（模拟用户在面板设过策略）；插件不再内置任何映射。
  // 本用例只验「面板显示与路由同源」，映射内容是什么不影响这个性质。
  const presetTaskMapStore = createPresetTaskMapStore({ statePath: path.join(tmpDir(), 'user-preset.json') });
  await presetTaskMapStore.set({ 'expert-team': 'logic', 'expert-team-backend': 'normal', ptc: 'logic' });
  const builtinMap = presetTaskMapStore.get();
  setPoolReader({
    sessionAllowSet: () => null,
    modelPool: () => ({ apiSwitches: [], pools: { logic: [{ provider: 'p-logic', model: 'm1' }], normal: [{ provider: 'p-normal', model: 'm1' }], multimodal: [{ provider: 'p-mm', model: 'm1' }] } }),
    presetTaskMap: () => builtinMap,
    nowMinute: () => 600,
  });
  const originalFetch = globalThis.fetch;
  try {
    const { handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json') });
    const cases = [
      { preset: 'expert-team', expect: 'logic', image: false },
      { preset: 'expert-team-backend', expect: 'normal', image: false },
      { preset: 'expert-team', expect: 'multimodal', image: true },
      // ptc（论文写作项目的自定义预设，推理审校类）内置归逻辑型——此前不在表里走缺省普通
      { preset: 'ptc', expect: 'logic', image: false },
    ];
    for (const [i, c] of cases.entries()) {
      const sessionId = `session-identity-${i}`;
      const payload = c.image
        ? { messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] }] }
        : { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] };
      const plan = queuePlanOf({
        identity: { kind: 'subagent', name: '', sessionId, agentPreset: c.preset, depth: 1 },
        payload,
        requestApi: { provider: 'p-logic', model: 'm1' },
        isMainDialogue: false,
        rt: { ctx: { get: () => undefined } },
      });
      assert.equal(plan.taskKind, c.expect);
      const { json } = await call(handler, { method: 'identity.current', params: { sessionId } });
      assert.equal(json.data.unknown, false);
      assert.equal(json.data.taskKind, plan.taskKind, '端点返回的任务类型必须与路由判定同一值');
      assert.equal(json.data.identityKey, c.preset);
      assert.equal(json.data.source, 'preset');
      assert.equal(json.data.agentPreset, c.preset, '端点带回会话头里的 preset（入口类型标签角色名的数据来源之一）');
      assert.equal(json.data.poolConfigured, true);
      assert.ok(json.data.at, '带判定时刻');
    }
  } finally {
    setPoolReader(null);
    clearIdentityObservations();
    globalThis.fetch = originalFetch;
  }
});

test('seatRole.get：无覆盖 → seatRoles:{}；缺/空 sessionId → 400', async () => {
  const { handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json') });
  const none = await call(handler, { method: 'seatRole.get', params: { sessionId: 'session-none' } });
  assert.equal(none.status, 200);
  assert.deepEqual(none.json.data, { sessionId: 'session-none', seatRoles: {} }, '无覆盖 seatRoles 为空对象（前端直接可读）');
  const missing = await call(handler, { method: 'seatRole.get', params: {} });
  assert.equal(missing.status, 400);
  assert.match(missing.json.error, /sessionId must be a non-empty string/);
});

test('seatRole.set：正路 saved:true 回读一致；空串清除；非法 seat 与缺 role → 400 不落盘', async () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'pools.json');
  const { store, handler } = makeHandler({ statePath });
  const set = await call(handler, { method: 'seatRole.set', params: { sessionId: 'session-1111', seat: 'team', role: ' expert-team-architect ' } });
  assert.equal(set.status, 200);
  assert.equal(set.json.data.saved, true);
  assert.deepEqual(set.json.data.seatRoles, { team: 'expert-team-architect' }, 'trim 后回显');
  const got = await call(handler, { method: 'seatRole.get', params: { sessionId: 'session-1111' } });
  assert.deepEqual(got.json.data.seatRoles, { team: 'expert-team-architect' }, 'get 回读一致');
  // 非法 seat → 400（明确报错）
  const badSeat = await call(handler, { method: 'seatRole.set', params: { sessionId: 'session-1111', seat: 'nope', role: 'x' } });
  assert.equal(badSeat.status, 400);
  assert.match(badSeat.json.error, /seat must be one of main\|team\|task/);
  // 缺 role → 400
  const noRole = await call(handler, { method: 'seatRole.set', params: { sessionId: 'session-1111', seat: 'team' } });
  assert.equal(noRole.status, 400);
  assert.match(noRole.json.error, /requires \{ sessionId, seat, role \}/);
  // 空 role → 清除该席位
  const clear = await call(handler, { method: 'seatRole.set', params: { sessionId: 'session-1111', seat: 'team', role: '' } });
  assert.equal(clear.status, 200);
  assert.deepEqual(clear.json.data.seatRoles, {}, '清除后无覆盖');
  assert.equal(store.getSeatRoles('session-1111'), null, '全部清空后条目不残留');
  // 超长 role → 400
  const tooLong = await call(handler, { method: 'seatRole.set', params: { sessionId: 'session-1111', seat: 'main', role: 'r'.repeat(65) } });
  assert.equal(tooLong.status, 400);
  assert.match(tooLong.json.error, /max 64 chars/);
});

test('seatRole.set → identity.current 立即带 override/setting/overrideRole，且 taskKind 与覆盖后 queuePlanOf 同值', async () => {
  clearIdentityObservations();
  // 映射表由测试自己写（模拟用户在面板设过 ptc→logic）
  const presetTaskMapStore = createPresetTaskMapStore({ statePath: path.join(tmpDir(), 'user-preset.json') });
  await presetTaskMapStore.set({ ptc: 'logic', 'expert-team-backend': 'normal' });
  const builtinMap = presetTaskMapStore.get();
  const { handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json'), presetTaskMapStore });
  setPoolReader({
    sessionAllowSet: () => null,
    modelPool: () => ({ apiSwitches: [], pools: { logic: [{ provider: 'p-logic', model: 'm1' }], normal: [{ provider: 'p-normal', model: 'm1' }], multimodal: [{ provider: 'p-mm', model: 'm1' }] } }),
    presetTaskMap: () => builtinMap,
    nowMinute: () => 600,
    seatRole: () => null, // 初始无覆盖：钩子判 auto（normal）
  });
  const originalFetch = globalThis.fetch;
  try {
    // ① 造自动观测：teammate 会话，标记 ptc……注意 payload 标记即自动标识；先不给覆盖
    const sessionId = 'session-override-1';
    const payload = { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi\n[api-master:identity expert-team-backend]' }] }] };
    const planAuto = queuePlanOf({
      identity: { kind: 'teammate', name: 'expert-team-frontend', sessionId },
      payload,
      requestApi: { provider: 'p-normal', model: 'm1' },
      rt: { ctx: { get: () => undefined } },
    });
    assert.equal(planAuto.taskKind, 'normal', '自动判定＝标记 backend → normal');
    const before = await call(handler, { method: 'identity.current', params: { sessionId } });
    assert.equal(before.json.data.override, false);
    assert.equal(before.json.data.setting, 'auto');
    assert.equal(before.json.data.taskKind, 'normal');
    assert.equal(before.json.data.identityKey, 'expert-team-backend');
    // ② 面板保存：手动定位 ptc（覆盖值不在映射表也生效，但 ptc 在 → logic）
    const saved = await call(handler, { method: 'seatRole.set', params: { sessionId, seat: 'team', role: 'ptc' } });
    assert.equal(saved.status, 200);
    const after = await call(handler, { method: 'identity.current', params: { sessionId } });
    assert.equal(after.json.data.override, true, '保存后 override 立即翻 true');
    assert.equal(after.json.data.setting, 'manual');
    assert.equal(after.json.data.overrideRole, 'ptc');
    assert.equal(after.json.data.identityKey, 'ptc', '标签数据源＝手动设定的定位');
    assert.equal(after.json.data.taskKind, 'logic', '保存即按同源 taskKindOf 重算（ptc→logic）');
    // ③ 同源断言：钩子（带着同一覆盖）路由判定与端点刷新值一致
    setPoolReader({
      sessionAllowSet: () => null,
      modelPool: () => ({ apiSwitches: [], pools: { logic: [{ provider: 'p-logic', model: 'm1' }], normal: [{ provider: 'p-normal', model: 'm1' }], multimodal: [{ provider: 'p-mm', model: 'm1' }] } }),
      presetTaskMap: () => builtinMap,
      nowMinute: () => 600,
      seatRole: (sid) => (sid === sessionId ? { team: 'ptc' } : null),
    });
    const planAfter = queuePlanOf({
      identity: { kind: 'teammate', name: 'expert-team-frontend', sessionId },
      payload,
      requestApi: { provider: 'p-logic', model: 'm1' },
      rt: { ctx: { get: () => undefined } },
    });
    assert.equal(planAfter.taskKind, 'logic', '钩子按覆盖路由 logic');
    assert.equal(planAfter.taskKind, after.json.data.taskKind, '端点刷新值与路由同值（UI 不另造判定）');
    // ④ 清除覆盖 → 端点回自动（identityKey/来源还原），setting=auto
    const cleared = await call(handler, { method: 'seatRole.set', params: { sessionId, seat: 'team', role: '' } });
    assert.equal(cleared.status, 200);
    const restored = await call(handler, { method: 'identity.current', params: { sessionId } });
    assert.equal(restored.json.data.override, false);
    assert.equal(restored.json.data.setting, 'auto');
    assert.equal(restored.json.data.identityKey, 'expert-team-backend', '回自动标识');
    assert.equal(restored.json.data.taskKind, 'normal');
  } finally {
    setPoolReader(null);
    clearIdentityObservations();
    globalThis.fetch = originalFetch;
  }
});

test('seatRole.set：无观测且推不出席位的会话（宿主会话注册表不可用）保存成功但不造数（identity.current 仍 unknown，不猜）', async () => {
  clearIdentityObservations();
  const { handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json') });
  const saved = await call(handler, { method: 'seatRole.set', params: { sessionId: 'session-never-requested', seat: 'main', role: 'ptc' } });
  assert.equal(saved.status, 200, '保存本身成功（存储面与观测面分离）');
  const obs = await call(handler, { method: 'identity.current', params: { sessionId: 'session-never-requested' } });
  assert.equal(obs.json.data.unknown, true, '无观测不造数（该会话还没有被钩子处理过的请求）');
  const got = await call(handler, { method: 'seatRole.get', params: { sessionId: 'session-never-requested' } });
  assert.deepEqual(got.json.data.seatRoles, { main: 'ptc' }, '覆盖照常存储，等下一次请求即生效');
});

test('会话中途切换预设（agent-preset/selected → notePresetSelected）：类型观测即时按新预设重算，不等下一次 LLM 请求；无观测不造行；手选定位优先；请求自带标记优先', async () => {
  clearIdentityObservations();
  // 映射由用户设（插件不预设）：standard→normal（切换前的对照）、ptc→logic、reviewer→multimodal
  const presetTaskMapStore = createPresetTaskMapStore({ statePath: path.join(tmpDir(), 'user-preset.json') });
  await presetTaskMapStore.set({ standard: 'normal', ptc: 'logic', reviewer: 'multimodal' });
  const map = presetTaskMapStore.get();
  const { handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json'), presetTaskMapStore });
  const pools = { logic: [{ provider: 'p-logic', model: 'm1' }], normal: [{ provider: 'p-normal', model: 'm1' }], multimodal: [{ provider: 'p-mm', model: 'm1' }] };
  const plain = { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] };
  const markOf = (key) => ({ messages: [{ role: 'user', content: [{ type: 'text', text: 'hi\n[api-master:identity ' + key + ']' }] }] });
  const plan = (sessionId, agentPreset, payload = plain) => queuePlanOf({
    identity: { kind: 'lead', name: '', sessionId, agentPreset },
    payload,
    requestApi: { provider: 'p-normal', model: 'm1' },
    rt: { ctx: { get: () => undefined } },
  });
  try {
    const sessionId = 'preset-switch';
    // ① 无观测：不造行
    assert.equal(notePresetSelected(sessionId, 'ptc', map), false, '无观测 → false，不造观测行');
    assert.equal(getIdentityObservation(sessionId), null);
    // ② 造一条真实观测：会话用 standard 预设发过请求（用户设了 standard→normal）
    setPoolReader({ sessionAllowSet: () => null, modelPool: () => ({ apiSwitches: [], pools }), presetTaskMap: () => map, nowMinute: () => 600, seatRole: () => null });
    assert.equal(plan(sessionId, 'standard').taskKind, 'normal', '前置：standard 设了 normal → 普通');
    // ③ 中途切到 ptc：观测立刻重算为 logic，identity.current 立即可见（不经 LLM 请求）
    assert.equal(notePresetSelected(sessionId, 'ptc', map), true, '有观测 → 已重算');
    const after = (await call(handler, { method: 'identity.current', params: { sessionId } })).json.data;
    assert.equal(after.taskKind, 'logic', '切到 ptc 后类型即时变为逻辑型');
    assert.equal(after.agentPreset, 'ptc', 'agentPreset 字段更新');
    assert.equal(after.identityKey, 'ptc', '自动形态按预设名查映射');
    assert.equal(after.source, 'preset');
    assert.equal(after.override, false, '仍是自动（预设变更不等于手选）');
    assert.equal(plan(sessionId, 'ptc').taskKind, 'logic', '下一次真实请求的路由与标签同值（同一纯函数）');
    // ④ 再切到 reviewer → multimodal
    notePresetSelected(sessionId, 'reviewer', map);
    assert.equal(getIdentityObservation(sessionId).taskKind, 'multimodal', '再切一次照样即时重算');
    // ⑤ 用户手选了席位定位 → 预设变更只更新 agentPreset 字段，不改判定
    await call(handler, { method: 'seatRole.set', params: { sessionId, seat: 'main', role: 'ptc' } });
    assert.equal(notePresetSelected(sessionId, 'reviewer', map), 'kept', '手选定位在场 → kept');
    const kept = (await call(handler, { method: 'identity.current', params: { sessionId } })).json.data;
    assert.equal(kept.taskKind, 'logic', '判定仍按手选的 ptc→logic');
    assert.equal(kept.override, true);
    assert.equal(kept.agentPreset, 'reviewer', '预设字段如实更新');
    // ⑥ 请求自带 payload 标记时，标记仍优先于预设名
    clearIdentityObservations();
    const sid2 = 'payload-mark-wins';
    assert.equal(plan(sid2, 'standard', markOf('reviewer')).taskKind, 'multimodal', '前置：payload 标记 reviewer → multimodal');
    notePresetSelected(sid2, 'ptc', map);
    const pm = getIdentityObservation(sid2);
    assert.equal(pm.taskKind, 'multimodal', 'payload 标记优先于预设名，预设变更不改判定');
    assert.equal(pm.agentPreset, 'ptc', '预设字段仍更新');
    assert.equal(pm.source, 'payload-mark');
  } finally {
    setPoolReader(null);
    clearIdentityObservations();
  }
});

/* ---------- 无观测会话的席位兜底（「新会话点『点此设定』：点得开、设不了」） ---------- */

/** 宿主服务替身（与钩子 resolveIdentity 同口径：sessions.list() 找会话、agents.get(sessionId) 取 agent、agentTeams.tryMembership 判团队成员）。 */
function hostServices(sessions, { teams = {}, agentPresets } = {}) {
  return {
    sessions: { list: () => sessions.map((s) => ({ ...s })) },
    agents: { get: (id) => sessions.find((s) => s.id === id)?.agent },
    agentTeams: { tryMembership: (agent) => teams[agent?.id] },
    ...(agentPresets ? { agentPresets } : {}), // 宿主预设注册表（可选）：presetForSession 提供会话当前预设投影
  };
}
const HOST_HEADER = (id, extra = {}) => ({ id, createdAt: 1, isSeeded: false, agentPreset: 'standard', ...extra });

test('会话当前预设以宿主投影为准：创建头写 standard、注册表说当前是 ptc → 路由按 ptc 算（反映中途切换）；注册表缺席/抛错/返回空 → 回落创建头；旧宿主无 presetForSession 也回落', async () => {
  clearIdentityObservations();
  const presetTaskMapStore = createPresetTaskMapStore({ statePath: path.join(tmpDir(), 'user-preset.json') });
  await presetTaskMapStore.set({ ptc: 'logic', standard: 'normal' });
  const map = presetTaskMapStore.get();
  const pools = { logic: [{ provider: 'p-logic', model: 'm1' }], normal: [{ provider: 'p-normal', model: 'm1' }], multimodal: [{ provider: 'p-mm', model: 'm1' }] };
  const sessionId = 'switched-session';
  const entry = { id: sessionId, header: HOST_HEADER(sessionId) }; // 创建头：standard
  const mkRt = (agentPresets) => {
    const services = hostServices([entry]);
    return { ctx: { get: (name) => (name === 'agentPresets' ? agentPresets : services[name]) } };
  };
  const plan = (rt) => queuePlanOf({
    identity: resolveIdentity({ sessionId }, rt),
    payload: { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] },
    requestApi: { provider: 'p-normal', model: 'm1' },
    rt,
  });
  try {
    setPoolReader({ sessionAllowSet: () => null, modelPool: () => ({ apiSwitches: [], pools }), presetTaskMap: () => map, nowMinute: () => 600, seatRole: () => null });
    // ① 宿主投影：当前预设已是 ptc（会话中途切过）→ 路由 logic
    const live = { presetForSession: (s) => (s?.id === sessionId ? 'ptc' : null) };
    const identLive = resolveIdentity({ sessionId }, mkRt(live));
    assert.equal(identLive.agentPreset, 'ptc', 'identity.agentPreset 取会话当前预设，不取创建头');
    assert.equal(plan(mkRt(live)).taskKind, 'logic', '路由按当前预设 ptc → logic');
    // ② 注册表缺席 → 回落创建头 standard → normal
    assert.equal(resolveIdentity({ sessionId }, mkRt(undefined)).agentPreset, 'standard', '注册表缺席 → 创建头');
    assert.equal(plan(mkRt(undefined)).taskKind, 'normal');
    // ③ 旧宿主：服务在但没有 presetForSession 方法 → 回落
    assert.equal(resolveIdentity({ sessionId }, mkRt({ list: () => [] })).agentPreset, 'standard', '无 presetForSession → 创建头');
    // ④ 服务抛错 → 回落，不把身份打成 unknown
    const throwing = { presetForSession: () => { throw new Error('boom'); } };
    assert.equal(resolveIdentity({ sessionId }, mkRt(throwing)).agentPreset, 'standard', '抛错 → 创建头');
    assert.equal(resolveIdentity({ sessionId }, mkRt(throwing)).kind, 'lead', '抛错不影响席位判定');
    // ⑤ 投影返回 null / 空串（该会话没选过预设）→ 回落创建头
    assert.equal(resolveIdentity({ sessionId }, mkRt({ presetForSession: () => null })).agentPreset, 'standard');
    assert.equal(resolveIdentity({ sessionId }, mkRt({ presetForSession: () => '' })).agentPreset, 'standard');
    // ⑥ 面板兜底路径（identityOfSession）与请求路径同源
    const io = await import('../lib/adapter/hook-core.mjs');
    assert.equal(io.identityOfSession(sessionId, { ...hostServices([entry]), agentPresets: live }).agentPreset, 'ptc', 'identityOfSession 同样取当前预设');
    assert.equal(io.identityOfSession(sessionId, hostServices([entry])).agentPreset, 'standard', '无注册表 → 创建头');
  } finally {
    setPoolReader(null);
    clearIdentityObservations();
  }
});

test('identity.current 无观测兜底：会话还没发请求但在宿主注册表 → 按会话推出席位并按当前预设给出自动类型（unknown:false、override:false、setting:auto，带 seat／seatSource=session）；席位与 resolveIdentity 此刻判出的身份同源；面板照这个 seat 写入后第一条请求即读到', async () => {
  clearIdentityObservations();
  const sessions = [
    { id: 'fresh-main', header: HOST_HEADER('fresh-main'), agent: { id: 'fresh-main' } },
    { id: 'fresh-sub', header: HOST_HEADER('fresh-sub', { origin: 'subagent', delegationDepth: 1 }) },
    { id: 'fresh-mate', header: HOST_HEADER('fresh-mate'), agent: { id: 'fresh-mate' } },
  ];
  const services = hostServices(sessions, { teams: { 'fresh-mate': { role: 'teammate', name: 'expert-team-backend' } } });
  const { store, handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json'), getService: (name) => services[name] });
  const rt = { ctx: { get: (name) => services[name] } };
  setPoolReader({
    sessionAllowSet: () => null,
    modelPool: () => ({ apiSwitches: [], pools: { logic: [{ provider: 'p-logic', model: 'm1' }], normal: [{ provider: 'p-normal', model: 'm1' }], multimodal: [{ provider: 'p-mm', model: 'm1' }] } }),
    presetTaskMap: () => ({}),
    nowMinute: () => 600,
    seatRole: (sessionId) => store.getSeatRoles(sessionId), // 钩子读的就是 handler 写的那份 store（端到端，不手搓覆盖）
  });
  const originalFetch = globalThis.fetch;
  try {
    const expected = [['fresh-main', 'main', 'lead'], ['fresh-sub', 'task', 'subagent'], ['fresh-mate', 'team', 'teammate']];
    for (const [sessionId, seat, kind] of expected) {
      const { status, json } = await call(handler, { method: 'identity.current', params: { sessionId } });
      assert.equal(status, 200);
      assert.equal(json.data.unknown, false, `${sessionId}：还没发请求，但会话当前预设已知 → 给出自动类型`);
      assert.equal(json.data.override, false, `${sessionId}：自动形态，不是手动定位`);
      assert.equal(json.data.setting, 'auto');
      assert.equal(json.data.agentPreset, 'standard', `${sessionId}：预设取会话当前值`);
      assert.equal(json.data.at, null, '没有请求观测，就没有判定时刻（at 显式 null）');
      assert.equal(json.data.seat, seat, `${sessionId}：按会话推出的席位`);
      assert.equal(json.data.seatSource, 'session');
      assert.equal(json.data.at, null, '没有请求观测，就没有判定时刻（at 显式 null）');
      assert.equal(getIdentityObservation(sessionId), null, '读值不造观测行');
      // 同源：此刻这个会话真发一条请求，路由判出的身份所属席位列必须就是面板拿到的 seat
      const routed = resolveIdentity({ sessionId }, rt);
      assert.equal(routed.kind, kind);
      assert.equal(poolColumnOf(routed.kind), seat, '面板写入的席位＝路由读覆盖的席位（seatRoleOverrideOf 按 poolColumnOf(identity.kind) 取列）');
    }
    // 端到端（团队席样本；lead 建队会写主对话状态档，放 tests/adapter/seat-role.test.mjs 隔离跑）：面板照
    // identity.current 给的 seat 设「逻辑型」→ 该会话第一条请求按 logic 路由（钩子读的就是 handler 写的那份 store）
    const fresh = await call(handler, { method: 'identity.current', params: { sessionId: 'fresh-mate' } });
    const saved = await call(handler, { method: 'seatRole.set', params: { sessionId: 'fresh-mate', seat: fresh.json.data.seat, role: 'logic' } });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.data.saved, true);
    assert.deepEqual(saved.json.data.seatRoles, { team: 'logic' }, '照推断的席位写入 team 列');
    const plan = queuePlanOf({
      identity: resolveIdentity({ sessionId: 'fresh-mate' }, rt),
      payload: { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] },
      requestApi: { provider: 'p-normal', model: 'm1' },
      rt,
    });
    assert.equal(plan.taskKind, 'logic', '新会话预设的类型对第一条请求即生效（队友席自动形态按角色名 expert-team-backend 查表本为 normal）');
    // 对照（最终规则三档）：
    //   ① 预设正常存在、只是没设映射 → 普通（常态，新用户就是这样）
    //   ② 子代理没带预设名（老会话头/老宿主常态）→ 普通（不兜底）
    //   ③ 子代理带了预设名但系统注册表查无（presetUnregistered，由异步入口算好挂 reqCtx）→ 逻辑型兜底
    clearIdentityObservations();
    const plain = { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] };
    const autoPlan = (agentPreset, extra = {}) => queuePlanOf({
      identity: { kind: 'subagent', name: '', sessionId: 'fresh-sub', agentPreset, depth: 1 },
      payload: plain,
      requestApi: { provider: 'p-normal', model: 'm1' },
      rt,
      ...extra,
    });
    assert.equal(autoPlan('standard').taskKind, 'normal', '① 预设在但没设映射 → 普通（上一条 logic 来自手选）');
    assert.equal(autoPlan(null).taskKind, 'normal', '② 没带预设名 → 普通（不兜底）');
    assert.equal(autoPlan('ghost-preset').taskKind, 'normal', '② 同上：带了名字但未声明查无（同步直调无注册表信息）→ 普通，不误伤');
    assert.equal(autoPlan('ghost-preset', { presetUnregistered: true }).taskKind, 'logic', '③ 预设在系统注册表查无 → 逻辑型兜底');
    assert.equal(autoPlan(null, { presetUnregistered: true }).taskKind, 'normal', '② 没带预设名时即便误传 presetUnregistered 也不兜底（isPresetUnregistered 对空名恒 false）');
    assert.equal(getIdentityObservation('fresh-sub').taskKindSource, 'default', '② 来源 default（不是 unknown-fallback）');
    autoPlan('ghost-preset', { presetUnregistered: true });
    assert.equal(getIdentityObservation('fresh-sub').taskKindSource, 'unknown-fallback', '③ 来源 unknown-fallback（面板/台账可辨异常兜底）');
    // 兜底可被用户覆盖：显式把该预设设成 normal → 按用户的走（映射优先于兜底）
    setPoolReader({
      sessionAllowSet: () => null,
      modelPool: () => ({ apiSwitches: [], pools: { logic: [], normal: [{ provider: 'p-normal', model: 'm1' }], multimodal: [] } }),
      presetTaskMap: () => ({ standard: 'normal', 'ghost-preset': 'normal' }),
      nowMinute: () => 600,
      seatRole: () => null,
    });
    assert.equal(autoPlan('standard').taskKind, 'normal', '用户显式设 standard→normal 后按用户设的走');
    assert.equal(autoPlan('ghost-preset', { presetUnregistered: true }).taskKind, 'normal', '查无预设但用户设了映射 → 按用户映射，不兜底');
    // 带图请求越过兜底：仍是多模态
    setPoolReader({ sessionAllowSet: () => null, modelPool: () => ({ apiSwitches: [], pools: { logic: [], normal: [], multimodal: [] } }), presetTaskMap: () => ({}), nowMinute: () => 600, seatRole: () => null });
    assert.equal(queuePlanOf({
      identity: { kind: 'subagent', name: '', sessionId: 'fresh-sub', agentPreset: 'ghost-preset', depth: 1 },
      presetUnregistered: true,
      payload: { messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] }] },
      requestApi: { provider: 'p-normal', model: 'm1' },
      rt,
    }).taskKind, 'multimodal', '带图请求不受兜底影响，仍走多模态');
  } finally {
    setPoolReader(null);
    clearIdentityObservations();
    globalThis.fetch = originalFetch;
  }
});

test('identity.current 无观测兜底：新会话里设了类型 → 立刻可见（unknown:false、override:true、overrideRole＝所设定位、taskKind 与路由同一纯函数同值、at:null）；清空 → 回 unknown:true＋seat；全程不造观测行', async () => {
  clearIdentityObservations();
  const sessionId = 'fresh-preset';
  const services = hostServices([{ id: sessionId, header: HOST_HEADER(sessionId), agent: { id: sessionId } }]);
  // 映射表由测试自己写（模拟用户在面板设过 ptc→logic）
  const presetTaskMapStore = createPresetTaskMapStore({ statePath: path.join(tmpDir(), 'user-preset.json') });
  await presetTaskMapStore.set({ ptc: 'logic' });
  const { store, handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json'), presetTaskMapStore, getService: (name) => services[name] });
  setPoolReader({
    sessionAllowSet: () => null,
    modelPool: () => ({ apiSwitches: [], pools: { logic: [{ provider: 'p-logic', model: 'm1' }], normal: [], multimodal: [] } }),
    presetTaskMap: () => presetTaskMapStore.get(),
    nowMinute: () => 600,
    seatRole: (sid) => store.getSeatRoles(sid),
  });
  const originalFetch = globalThis.fetch;
  try {
    const current = async () => (await call(handler, { method: 'identity.current', params: { sessionId } })).json.data;
    // ① 刚建、没设手动定位：按会话当前预设（standard，未设映射）给出自动类型「普通」——标签与对话的代理类型同步
    const fresh = await current();
    assert.equal(fresh.unknown, false);
    assert.equal(fresh.override, false);
    assert.equal(fresh.setting, 'auto');
    assert.equal(fresh.agentPreset, 'standard');
    assert.equal(fresh.identityKey, 'standard');
    assert.equal(fresh.taskKind, 'normal', 'standard 未设映射 → 普通');
    assert.equal(fresh.taskKindSource, 'default');
    assert.equal(fresh.source, 'preset');
    assert.equal(fresh.at, null);
    assert.equal(fresh.seat, 'main');
    assert.equal(fresh.seatSource, 'session');
    // ② 设 ptc（内置映射 logic）→ 立刻可见，且与路由同一判定
    assert.equal((await call(handler, { method: 'seatRole.set', params: { sessionId, seat: 'main', role: 'ptc' } })).json.data.saved, true);
    assert.equal(getIdentityObservation(sessionId), null, '保存不造观测行（观测只记真实请求）');
    const manual = await current();
    assert.equal(manual.unknown, false, '设了类型就有结论');
    assert.equal(manual.override, true);
    assert.equal(manual.setting, 'manual');
    assert.equal(manual.overrideRole, 'ptc');
    assert.equal(manual.identityKey, 'ptc', '标签数据源＝手动设定的定位');
    assert.equal(manual.taskKind, 'logic', '按路由同一 taskKindOf 现算（ptc→logic）');
    assert.equal(manual.taskKindSource, 'map');
    assert.equal(manual.source, 'seat-override');
    assert.equal(manual.identityKind, 'lead', '身份类别来自会话注册表');
    assert.equal(manual.agentPreset, 'standard');
    assert.equal(manual.poolConfigured, true, 'logic 池非空');
    assert.equal(manual.at, null, '没有请求观测，就没有判定时刻');
    assert.equal(manual.seat, 'main');
    assert.equal(manual.seatSource, 'session');
    // ③ 清空手动定位 → 回到按当前预设的自动形态（席位仍在）
    assert.equal((await call(handler, { method: 'seatRole.set', params: { sessionId, seat: 'main', role: '' } })).json.data.saved, true);
    const cleared = await current();
    assert.equal(cleared.unknown, false);
    assert.equal(cleared.override, false);
    assert.equal(cleared.setting, 'auto');
    assert.equal(cleared.taskKind, 'normal', '清空后 standard 未设映射 → 普通');
    // ④ 设类型词 logic → 同源：端点读值＝路由用的同一纯函数 taskKindOf 的结果。（lead 身份的端到端建队见
    //    tests/adapter/seat-role.test.mjs「新会话预设类型端到端」——那里状态文件已隔离；本文件不跑 lead 建队，以免写真实状态档）
    assert.equal((await call(handler, { method: 'seatRole.set', params: { sessionId, seat: 'main', role: 'logic' } })).json.data.saved, true);
    const before = await current();
    assert.equal(before.taskKind, 'logic');
    assert.equal(before.taskKindSource, 'canonical', '类型词生效不经映射表（来源记 canonical，与路由同一标注）');
    assert.equal(before.taskKind, taskKindOf({ payload: null, identityKey: 'logic', presetTaskMap: presetTaskMapStore.get() }), '端点读值＝路由同一纯函数 taskKindOf（UI 不另造判定）');
    assert.equal(getIdentityObservation(sessionId), null, '自始至终没发请求：观测表里没有这个会话');
  } finally {
    setPoolReader(null);
    clearIdentityObservations();
    globalThis.fetch = originalFetch;
  }
});

test('identity.current 无观测自动类型跟随会话当前预设：宿主投影从 standard 切到 ptc → 类型随之变（ptc 设了映射 logic）；标签数据与下一条请求的路由判定同值；全程不造观测行', async () => {
  clearIdentityObservations();
  const sessionId = 'fresh-switch';
  // 宿主注册表投影：presetForSession 返回「此刻」的预设（可变），模拟对话中途切换代理类型
  let projected = 'standard';
  const agentPresets = { list: async () => [{ id: 'standard' }, { id: 'ptc' }], presetForSession: () => projected };
  const services = hostServices([{ id: sessionId, header: HOST_HEADER(sessionId), agent: { id: sessionId } }], { agentPresets });
  const presetTaskMapStore = createPresetTaskMapStore({ statePath: path.join(tmpDir(), 'user-preset.json') });
  await presetTaskMapStore.set({ ptc: 'logic' });
  const { store, handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json'), presetTaskMapStore, getService: (name) => services[name] });
  setPoolReader({
    sessionAllowSet: () => null,
    modelPool: () => ({ apiSwitches: [], pools: { logic: [{ provider: 'p-logic', model: 'm1' }], normal: [{ provider: 'p-normal', model: 'm1' }], multimodal: [] } }),
    presetTaskMap: () => presetTaskMapStore.get(),
    nowMinute: () => 600,
    seatRole: (sid) => store.getSeatRoles(sid),
  });
  const originalFetch = globalThis.fetch;
  const rt = { ctx: { get: (name) => services[name] } };
  try {
    const current = async () => (await call(handler, { method: 'identity.current', params: { sessionId } })).json.data;
    const a = await current();
    assert.equal(a.unknown, false);
    assert.equal(a.agentPreset, 'standard', '创建头是 standard，投影也是 standard');
    assert.equal(a.taskKind, 'normal');
    // 中途切换（不发任何请求）：宿主投影变为 ptc
    projected = 'ptc';
    const b = await current();
    assert.equal(b.unknown, false, '切换后无需发请求即有类型');
    assert.equal(b.agentPreset, 'ptc', '读的是会话当前预设，不是创建头');
    assert.equal(b.taskKind, 'logic', 'ptc 设了映射 → 逻辑型');
    assert.equal(b.taskKindSource, 'map');
    assert.equal(b.override, false, '自动形态');
    assert.equal(b.setting, 'auto');
    assert.equal(b.at, null, '仍无请求观测');
    assert.equal(getIdentityObservation(sessionId), null, '读值不造观测行');
    // 同源不变量：此刻真发一条请求，路由判出的 taskKind 必须等于标签数据
    const plan = queuePlanOf({
      identity: resolveIdentity({ sessionId }, rt),
      payload: { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] },
      requestApi: { provider: 'p-normal', model: 'm1' },
      rt,
    });
    assert.equal(plan.taskKind, b.taskKind, '标签数据＝路由判定（UI 不另造一套）');
    assert.equal(getIdentityObservation(sessionId).agentPreset, 'ptc', '观测行记的是切换后的预设');
  } finally {
    setPoolReader(null);
    clearIdentityObservations();
    globalThis.fetch = originalFetch;
  }
});

test('identity.current 无观测兜底：推不出席位（会话不在注册表／sessions 服务缺席／list 抛错）→ { unknown:true, sessionId } 原样不猜；已有观测但身份不在三类 → seat:null', async () => {
  clearIdentityObservations();
  const cases = [
    ['服务缺席', undefined],
    ['会话查无', () => hostServices([])],
    ['list 抛错', () => ({ sessions: { list: () => { throw new Error('boom'); } } })],
  ];
  for (const [label, make] of cases) {
    const { handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json'), getService: make ? (name) => make()[name] : undefined });
    const { status, json } = await call(handler, { method: 'identity.current', params: { sessionId: 'fresh-absent' } });
    assert.equal(status, 200);
    assert.deepEqual(json.data, { unknown: true, sessionId: 'fresh-absent' }, `${label}：推不出席位，不猜`);
  }
  // 已有观测、身份不在三类（如 auto-review）→ unknown:false 但 seat:null（面板仍显示席位未知）
  const { handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json') });
  queuePlanOf({
    identity: { kind: 'auto-review', name: '', sessionId: 'fresh-review' },
    payload: { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] },
    requestApi: { provider: 'p-normal', model: 'm1' },
    rt: { ctx: { get: () => undefined } },
  });
  const { json } = await call(handler, { method: 'identity.current', params: { sessionId: 'fresh-review' } });
  assert.equal(json.data.unknown, false);
  assert.equal(json.data.identityKind, 'auto-review');
  assert.equal(json.data.seat, null, '身份不在三类 → 席位不猜');
  assert.equal(json.data.seatSource, 'observation');
  clearIdentityObservations();
});

test('providers.list：无凭据 provider 被过滤（根因修复——有路由不等于有凭据）', async () => {
  const llm = {
    listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }, { id: 'some-vendor', name: 'Some Vendor' }],
  };
  // 本机实况：refs 无 DEEPSEEK_API_KEY → describe 配置态 false
  const credentials = { describe: async (ref) => ({ configured: ref === 'NEVER_SET', writable: true }) };
  const { handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json'), getService: (n) => (n === 'llm' ? llm : n === 'credentials' ? credentials : undefined) });
  const { status, json } = await call(handler, { method: 'providers.list', params: {} });
  assert.equal(status, 200);
  assert.deepEqual(json.data, [], '无凭据（configured:false）与未知映射（some-vendor）都不得出现在面板数据源');
});

test('providers.list：有凭据保留且 active=available=true；向后兼容字段齐备', async () => {
  const llm = { listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }] };
  const credentials = { describe: async (ref) => {
    assert.equal(ref, 'DEEPSEEK_API_KEY', '按内置映射查 DEEPSEEK_API_KEY');
    return { configured: true, writable: true };
  } };
  const { handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json'), getService: (n) => (n === 'llm' ? llm : n === 'credentials' ? credentials : undefined) });
  const { status, json } = await call(handler, { method: 'providers.list', params: {} });
  assert.equal(status, 200);
  assert.deepEqual(json.data, [{ id: 'deepseek-official', name: 'DeepSeek', active: true, available: true, configurable: false, models: [] }], '凭据可用保留；models 恒为数组（llm 替身无 listModels → []）');
});

test('providers.list：models 来自 llm.listModels(provider.id)，map 成 [{id,name}]（name 缺省取 id、去重）；单个 provider 抛错/非数组 → []，不阻塞其他 provider', async () => {
  const llm = {
    listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }, { id: 'deepseek-account', name: 'DeepSeek Account' }, { id: 'some-vendor', name: 'Some Vendor' }],
    listModels: async (provider) => {
      if (provider === 'deepseek-official') return [{ provider, id: 'deepseek-chat', name: 'DeepSeek Chat' }, { provider, id: 'deepseek-reasoner' }, { provider, id: 'deepseek-chat', name: 'dup' }, null, { provider, id: '' }];
      if (provider === 'deepseek-account') throw new Error('NO_ADAPTER');
      return 'not-an-array';
    },
  };
  const credentialsAll = { describe: async () => ({ configured: true }) };
  const deepseekAccount = { resolveToken: async () => 'tok' };
  const handler2 = makeHandler({ statePath: path.join(tmpDir(), 'pools.json'), getService: (n) => (n === 'llm' ? llm : n === 'credentials' ? credentialsAll : n === 'deepseekAccount' ? deepseekAccount : undefined), credentialRefs: { 'some-vendor': { kind: 'api-key', ref: 'SOME_VENDOR_KEY' } } }).handler;
  const { status, json } = await call(handler2, { method: 'providers.list', params: {} });
  assert.equal(status, 200);
  assert.deepEqual(json.data.map((p) => [p.id, p.models]), [
    ['deepseek-official', [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }, { id: 'deepseek-reasoner', name: 'deepseek-reasoner' }]],
    ['deepseek-account', []],
    ['some-vendor', []],
  ], 'listModels 正常 → [{id,name}]（name 缺省取 id、同 id 去重、空 id/非对象剔除）；抛错或非数组 → []，其他 provider 照常');
});

test('providers.list：account 型凭据——resolveToken 非空 token 保留，undefined 过滤', async () => {
  const llm = { listProviders: () => [{ id: 'deepseek-account', name: 'DeepSeek Account' }] };
  const good = makeHandler({
    statePath: path.join(tmpDir(), 'pools.json'),
    getService: (n) => (n === 'llm' ? llm : n === 'deepseekAccount' ? { resolveToken: async (endpoint) => {
      assert.equal(endpoint, PROVIDER_CREDENTIAL_MAP['deepseek-account'].endpoint, '按内置映射端点探测');
      return 'tok-123';
    } } : undefined),
  });
  const kept = await call(good.handler, { method: 'providers.list', params: {} });
  assert.deepEqual(kept.json.data, [{ id: 'deepseek-account', name: 'DeepSeek Account', active: true, available: true, configurable: false, models: [] }]);
  const bad = makeHandler({
    statePath: path.join(tmpDir(), 'pools.json'),
    getService: (n) => (n === 'llm' ? llm : n === 'deepseekAccount' ? { resolveToken: async () => undefined } : undefined),
  });
  const dropped = await call(bad.handler, { method: 'providers.list', params: {} });
  assert.deepEqual(dropped.json.data, [], 'token undefined（未登录）→ 不可用 → 过滤');
});

test('providers.list：includeUnavailable=true 调试开关返回全部（附 available 供甄别）', async () => {
  const llm = {
    listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }, { id: 'some-vendor', name: 'Some Vendor' }],
  };
  const credentials = { describe: async () => ({ configured: false, writable: true }) };
  const { handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json'), getService: (n) => (n === 'llm' ? llm : n === 'credentials' ? credentials : undefined), includeUnavailable: true });
  const { status, json } = await call(handler, { method: 'providers.list', params: {} });
  assert.equal(status, 200);
  assert.deepEqual(json.data, [
    { id: 'deepseek-official', name: 'DeepSeek', active: false, available: false, configurable: false, models: [] },
    // 未映射 provider（约定后）：收录闸＝includeUnavailable/showUnknown 显式放行（下方默认面守住
    // 「不打开开关即不收录」）；未做凭据探测故 available=true（不误报「不可用」），本替身 llm 无 listModels → 目录空。
    { id: 'some-vendor', name: 'Some Vendor', active: true, available: true, configurable: false, models: [] },
  ]);
});

test('providers.list（修订·实测回归）：credentialRefs 未映射的 provider 宿主目录非空 → 收录（available=true 不误报）；目录空 → 仍不收录', async () => {
  // 旧决定「未映射一律不收录」被实测证伪（报告「设置里新增模型后所有池都没有同步」）：
  // credentialRefs 是部署期静态清单，用户经宿主设置页新增的 provider 永远不在里面（生产 yml 现证：
  // ustc-xxzx 在 providers 段但不在 credentialRefs），其模型从此在所有池中消失。
  // pi-ai 类适配器的 listModels 自带凭据校验（MISSING_CREDENTIAL → 空目录），「目录非空」即宿主给出的可用证明。
  const llm = {
    listProviders: () => [{ id: 'ustc-ping', name: 'ustc-ping' }, { id: 'ustc-lgj', name: 'ustc-lgj' }],
    listModels: async (provider) => (provider === 'ustc-lgj' ? [{ provider, id: 'deepseek-v4-flash', name: 'deepseek-v4-flash-lgj' }] : [{ provider, id: 'deepseek-v4-flash' }]),
  };
  const credentials = { describe: async (ref) => ({ configured: ref === 'USTC_PING_API_KEY', writable: true }) };
  const { handler } = makeHandler({
    statePath: path.join(tmpDir(), 'pools.json'),
    getService: (n) => (n === 'llm' ? llm : n === 'credentials' ? credentials : undefined),
    credentialRefs: { 'ustc-ping': { kind: 'api-key', ref: 'USTC_PING_API_KEY' } }, // 只映射了 ustc-ping——ustc-lgj 故意不映射
  });
  const { status, json } = await call(handler, { method: 'providers.list', params: {} });
  assert.equal(status, 200);
  const ids = json.data.map((r) => r.id);
  // 回归捕捉点（实测缺陷）：收录闸收回到 旧口径（未映射一律隐藏）→ ustc-lgj 消失 → 本断言红
  assert.deepEqual(ids, ['ustc-ping', 'ustc-lgj'], `未映射但宿主目录非空 → 收录（实际 ${JSON.stringify(ids)}）`);
  const lgj = json.data.find((r) => r.id === 'ustc-lgj');
  assert.deepEqual(lgj.models, [{ id: 'deepseek-v4-flash', name: 'deepseek-v4-flash-lgj' }], '收录行带出宿主目录');
  assert.equal(lgj.available, true, '未探测（映射未知）→ available=true 不误报「不可用」');
});

test('providers.list（修订补面）：未映射 provider 仅 yml 有 models（宿主目录空，如凭据未配）→ 仍收录（yml 是用户配置的真相）', async () => {
  // 用户在设置页加了 provider+models（写进 yml）但 key 尚未保存：宿主 listModels 空（MISSING_CREDENTIAL 口径），
  // yml 目录非空 → 收录——面板能看到用户加的模型，请求时凭据缺失由路由层如实报错，不在显示层静默吞掉。
  const dir = tmpDir();
  const yml = path.join(dir, 'cordis.patch.yml');
  nodeFs.writeFileSync(yml, [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      new-guy:',
    '        apiKeyEnv: NEW_GUY_API_KEY',
    '        models:',
    '          - id: m1',
    '            name: ModelOne',
  ].join('\n'), 'utf8');
  const llm = {
    listProviders: () => [{ id: 'new-guy', name: 'new-guy' }],
    listModels: async () => [], // 宿主凭据校验失败 → 空目录
  };
  const { handler } = makeHandler({ statePath: path.join(dir, 'pools.json'), profileYmlPath: yml, getService: (n) => (n === 'llm' ? llm : undefined) });
  const { json } = await call(handler, { method: 'providers.list', params: {} });
  assert.deepEqual(json.data.map((r) => r.id), ['new-guy'], 'yml 目录非空 → 未映射 provider 收录');
  assert.deepEqual(json.data[0].models, [{ id: 'm1', name: 'ModelOne' }], '目录取 yml（name 同步）');
});

test('providers.list：includeUnavailable=true 调试开关对「目录也空的未映射 provider」仍放行（诊断面不因收录闸收窄而失效）', async () => {
  // 修订后收录闸＝已映射看探测、未映射看目录非空；两者都不满足的 provider（未映射＋目录空）
  // 只有诊断开关显式打开才可见——本用例锁这条诊断面。
  const llm = {
    listProviders: () => [{ id: 'ghost-um', name: 'ghost-um' }],
    listModels: async () => [], // 目录空（未配置/无凭据）
  };
  const getService = (n) => (n === 'llm' ? llm : undefined);
  const shown = makeHandler({ statePath: path.join(tmpDir(), 'pools.json'), getService, includeUnavailable: true });
  const a = await call(shown.handler, { method: 'providers.list', params: {} });
  assert.deepEqual(a.json.data.map((r) => r.id), ['ghost-um'], 'includeUnavailable 显式打开 → 目录空的未映射 provider 也可见（诊断）');
  const hidden = makeHandler({ statePath: path.join(tmpDir(), 'pools.json'), getService });
  const b = await call(hidden.handler, { method: 'providers.list', params: {} });
  assert.deepEqual(b.json.data, [], '同一替身不打开开关 → 不收录（目录空，无可用证明）');
});

test('providers.list（既定效果补面）：未映射 provider 且宿主 listModels 返回空（无凭据/未配置）→ 不收录（交宿主判，不误收）', async () => {
  const llm = {
    listProviders: () => [{ id: 'ghost-vendor', name: 'Ghost' }],
    listModels: async () => [], // 宿主凭据校验失败时 listModels 返回空数组（dsh-llm-pi-ai MISSING_CREDENTIAL 口径）
  };
  const { handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json'), getService: (n) => (n === 'llm' ? llm : undefined) });
  const { json } = await call(handler, { method: 'providers.list', params: {} });
  assert.deepEqual(json.data, [], '无模型的未映射 provider 不出现（不会被池自动跟随收录成空壳行）');
});

test('providers.list：凭据探测异常 fail-closed 隐藏（不崩、不 500）', async () => {
  const llm = { listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }, { id: 'deepseek-account', name: 'DeepSeek Account' }] };
  const credentials = { describe: async () => { throw new Error('credential store exploded'); } };
  const deepseekAccount = { resolveToken: async () => { throw new Error('account service exploded'); } };
  const { handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json'), getService: (n) => (n === 'llm' ? llm : n === 'credentials' ? credentials : n === 'deepseekAccount' ? deepseekAccount : undefined) });
  const { status, json } = await call(handler, { method: 'providers.list', params: {} });
  assert.equal(status, 200, '探测异常折成不可用，不外抛');
  assert.deepEqual(json.data, [], 'fail-closed：异常即隐藏');
});

test('providers.list：showUnknown=true 放行未知映射（调试口径）；默认隐藏', async () => {
  const llm = { listProviders: () => [{ id: 'mystery', name: 'Mystery Vendor' }] };
  const shown = makeHandler({ statePath: path.join(tmpDir(), 'pools.json'), getService: () => llm, showUnknown: true });
  const a = await call(shown.handler, { method: 'providers.list', params: {} });
  assert.deepEqual(a.json.data, [{ id: 'mystery', name: 'Mystery Vendor', active: true, available: true, configurable: false, models: [] }]);
  const hidden = makeHandler({ statePath: path.join(tmpDir(), 'pools.json'), getService: () => llm });
  const b = await call(hidden.handler, { method: 'providers.list', params: {} });
  assert.deepEqual(b.json.data, []);
});

test('providers.list：credentialRefs 显式覆盖内置映射（apiKeyEnv 私有知识经 config 下发）', async () => {
  const llm = { listProviders: () => [{ id: 'some-vendor', name: 'Some Vendor' }] };
  const credentials = { describe: async (ref) => ({ configured: ref === 'SOME_VENDOR_KEY' }) };
  const { handler } = makeHandler({
    statePath: path.join(tmpDir(), 'pools.json'),
    getService: (n) => (n === 'llm' ? llm : n === 'credentials' ? credentials : undefined),
    credentialRefs: { 'some-vendor': { kind: 'api-key', ref: 'SOME_VENDOR_KEY' } },
  });
  const a = await call(handler, { method: 'providers.list', params: {} });
  assert.deepEqual(a.json.data, [{ id: 'some-vendor', name: 'Some Vendor', active: true, available: true, configurable: false, models: [] }], '显式映射命中即保留');
  const noOverride = makeHandler({
    statePath: path.join(tmpDir(), 'pools.json'),
    getService: (n) => (n === 'llm' ? llm : n === 'credentials' ? credentials : undefined),
  });
  const b = await call(noOverride.handler, { method: 'providers.list', params: {} });
  assert.deepEqual(b.json.data, [], '无映射时仍按未知隐藏');
});

test('providers.list：无凭据服务时回退查环境变量（dsh-llm-deepseek:39-42 口径）', async () => {
  const llm = { listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }] };
  const withKey = makeHandler({ statePath: path.join(tmpDir(), 'pools.json'), getService: () => llm, env: { DEEPSEEK_API_KEY: 'PLACEHOLDER-TEST-KEY' } });
  const a = await call(withKey.handler, { method: 'providers.list', params: {} });
  assert.deepEqual(a.json.data, [{ id: 'deepseek-official', name: 'DeepSeek', active: true, available: true, configurable: false, models: [] }]);
  const withoutKey = makeHandler({ statePath: path.join(tmpDir(), 'pools.json'), getService: () => llm, env: {} });
  const b = await call(withoutKey.handler, { method: 'providers.list', params: {} });
  assert.deepEqual(b.json.data, []);
});

test('providers.list：includeConfigurable=true 调试开关才并入可配置目录（去重合并，凭据过滤同样生效）', async () => {
  const llm = {
    listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
    listConfigurableProviders: () => [
      { provider: 'deepseek-official', displayName: 'DeepSeek', settingsNs: 'ns' },
      { provider: 'deepseek-account', displayName: 'DeepSeek Account', settingsNs: 'ns' },
    ],
  };
  const credentials = { describe: async (ref) => ({ configured: ref === 'DEEPSEEK_API_KEY' }) };
  const { handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json'), getService: (n) => (n === 'llm' ? llm : n === 'credentials' ? credentials : undefined), includeConfigurable: true, includeUnavailable: true });
  const { status, json } = await call(handler, { method: 'providers.list', params: {} });
  assert.equal(status, 200);
  assert.deepEqual(json.data, [
    { id: 'deepseek-official', name: 'DeepSeek', active: true, available: true, configurable: true, models: [] },
    { id: 'deepseek-account', name: 'DeepSeek Account', active: false, available: false, configurable: true, models: [] },
  ]);
});

test('providers.list：llm 缺席 → 空数组（不抛错）；getService 抛错同口径', async () => {
  const missing = makeHandler({ statePath: path.join(tmpDir(), 'pools.json') });
  const first = await call(missing.handler, { method: 'providers.list', params: {} });
  assert.equal(first.status, 200);
  assert.deepEqual(first.json.data, []);
  const throwing = makeHandler({ statePath: path.join(tmpDir(), 'pools.json'), getService: () => { throw new Error('boom'); } });
  const second = await call(throwing.handler, { method: 'providers.list', params: {} });
  assert.equal(second.status, 200);
  assert.deepEqual(second.json.data, []);
});

test('providers.list：合并源 B——subagentModelSelection.current().allowedModels 并入 models（源 A 没有的才加、重复跳过）；策略 enabled=false 也并入（全集语义）；provider 不在返回集则无行可并', async () => {
  const llm = {
    listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
    listModels: async () => [{ id: 'deepseek-chat' }],
  };
  const credentials = { describe: async () => ({ configured: true }) };
  const subSelect = {
    current: () => ({
      enabled: false, // 策略关闭也并入：B 是「系统里注册过的模型」全集
      allowedModels: [
        { provider: 'deepseek-official', model: 'deepseek-reasoner' }, // 源 A 没有 → 并入
        { provider: 'deepseek-official', model: 'deepseek-chat' },     // 源 A 已有 → 跳过
        { provider: 'deepseek-account', model: 'some-account-model' }, // provider 不在返回集 → 无行可并
      ],
    }),
  };
  const { handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json'), getService: (n) => (n === 'llm' ? llm : n === 'credentials' ? credentials : n === 'subagentModelSelection' ? subSelect : undefined) });
  const { status, json } = await call(handler, { method: 'providers.list', params: {} });
  assert.equal(status, 200);
  assert.deepEqual(json.data, [{ id: 'deepseek-official', name: 'DeepSeek', active: true, available: true, configurable: false, models: [{ id: 'deepseek-chat', name: 'deepseek-chat' }, { id: 'deepseek-reasoner', name: 'deepseek-reasoner' }] }], '源 A 模型在前、源 B 新模型并入尾部；重复跳过；enabled=false 仍并入；仅 B 出现的 provider 无行可并');
});

test('providers.list：源 B 不可达（getService 无 subagentModelSelection/settings）→ 只有源 A，不抛', async () => {
  const llm = {
    listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
    listModels: async () => [{ id: 'deepseek-chat' }],
  };
  const credentials = { describe: async () => ({ configured: true }) };
  const { handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json'), getService: (n) => (n === 'llm' ? llm : n === 'credentials' ? credentials : undefined) });
  const { status, json } = await call(handler, { method: 'providers.list', params: {} });
  assert.equal(status, 200);
  assert.deepEqual(json.data, [{ id: 'deepseek-official', name: 'DeepSeek', active: true, available: true, configurable: false, models: [{ id: 'deepseek-chat', name: 'deepseek-chat' }] }], '源 B 缺席 → 仅源 A，models 不变');
});

test('providers.list：源 B 回落 settings.describe（subagentModelSelection.current 抛错/可用性路径 b）——同一 volatile 配置经宿主 settings 命名空间读出', async () => {
  const llm = {
    listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
    listModels: async () => [],
  };
  const credentials = { describe: async () => ({ configured: true }) };
  const subSelect = { current: () => { throw new Error('enabled with empty allowed (model-selection-settings.js:112)'); } };
  const settings = { describe: () => [{ ns: SUBAGENT_MODEL_SELECTION_NS, value: { enabled: true, allowedModels: [{ provider: 'deepseek-official', model: 'from-settings' }] }, revision: 3 }] };
  const { handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json'), getService: (n) => (n === 'llm' ? llm : n === 'credentials' ? credentials : n === 'subagentModelSelection' ? subSelect : n === 'settings' ? settings : undefined) });
  const { status, json } = await call(handler, { method: 'providers.list', params: {} });
  assert.equal(status, 200);
  assert.deepEqual(json.data, [{ id: 'deepseek-official', name: 'DeepSeek', active: true, available: true, configurable: false, models: [{ id: 'from-settings', name: 'from-settings' }] }], 'current() 抛错 → settings.describe 兜底取同 ns 配置');
});

test('collectProviders：凭据过滤、includeUnavailable、异常 fail-closed（直调口径同端点）', async () => {
  const llm = { listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }], listConfigurableProviders: () => { throw new Error('boom'); } };
  const credentials = { describe: async () => ({ configured: true }) };
  assert.deepEqual(
    await collectProviders(llm, { credentials, env: {} }),
    [{ id: 'deepseek-official', name: 'DeepSeek', active: true, available: true, configurable: false, models: [] }],
    '凭据存在 → 保留'
  );
  const failing = { listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }] };
  assert.deepEqual(await collectProviders(failing, { credentials: { describe: async () => { throw new Error('x'); } }, env: {} }), [], '探测异常 fail-closed');
  const all = await collectProviders(failing, { credentials: { describe: async () => { throw new Error('x'); } }, env: {}, includeUnavailable: true });
  assert.deepEqual(all, [{ id: 'deepseek-official', name: 'DeepSeek', active: false, available: false, configurable: false, models: [] }], 'includeUnavailable 全返回');
});

test('resolveCredentialSpec：内置表、显式覆盖、未知三态；DEEPSEEK_BASE_URL_ENV 名称', () => {
  assert.deepEqual(resolveCredentialSpec('deepseek-official'), { kind: 'api-key', ref: 'DEEPSEEK_API_KEY' });
  assert.deepEqual(resolveCredentialSpec('deepseek-account'), { kind: 'account', endpoint: 'https://api.deepseek.com/anthropic' });
  assert.equal(resolveCredentialSpec('nope'), undefined, '查不到＝未知');
  assert.deepEqual(resolveCredentialSpec('x', { x: { kind: 'api-key', ref: 'CUSTOM_KEY' } }), { kind: 'api-key', ref: 'CUSTOM_KEY' }, '显式覆盖优先');
  assert.equal(DEEPSEEK_BASE_URL_ENV, 'DEEPSEEK_BASE_URL');
  assert.equal(PROVIDER_CREDENTIAL_MAP['deepseek-official'].ref, 'DEEPSEEK_API_KEY');
});

test('handler 抛出异常 → 500 且不外抛（store.set 抛错形态）', async () => {
  const store = createPoolStore({ statePath: path.join(tmpDir(), 'pools.json') });
  store.set = async () => { throw new Error('disk exploded'); };
  const handler = createApiHandler({ store, gate: { isDisabled: () => false } });
  const { status, json } = await call(handler, { method: 'pool.set', params: { sessionId: 's1', pool: samplePool() } });
  assert.equal(status, 500);
  assert.match(json.error, /disk exploded/);
});

/* ---------- ③ 杀开关 ---------- */

test('杀开关 env API_MASTER_DISABLE=1 → 数据方法照常 200（定调：停用只停钩子，端点不停）；killswitch.get 如实报 disabled', async () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'pools.json');
  const { handler } = makeHandler({ env: { API_MASTER_DISABLE: '1' }, statePath });
  const get = await call(handler, { method: 'pool.get', params: { sessionId: 's1' } });
  assert.equal(get.status, 200, 'env 停用态 pool.get 仍 200（不再 403）');
  assert.equal(get.json.ok, true);
  const ks = await call(handler, { method: 'killswitch.get' });
  assert.equal(ks.status, 200);
  assert.equal(ks.json.data.disabled, true, 'env 命中 → disabled:true');
  const { handler: normal } = makeHandler({ env: {}, statePath });
  const ok = await call(normal, { method: 'pool.get', params: { sessionId: 's1' } });
  assert.equal(ok.status, 200);
  const ksOff = await call(normal, { method: 'killswitch.get' });
  assert.equal(ksOff.json.data.disabled, false);
});

test('杀开关标志文件存在 → killswitch.get 报 disabled:true；端点照常 200；删标志后恢复 false', async () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'pools.json');
  const marker = path.join(dir, 'disabled.marker');
  nodeFs.writeFileSync(marker, '', 'utf8');
  const { handler } = makeHandler({ statePath, markerPath: marker });
  const ks = await call(handler, { method: 'killswitch.get' });
  assert.equal(ks.json.data.disabled, true);
  assert.equal(ks.json.data.markerPath, marker, 'get 返回标志路径（前端展示/排障用）');
  const allowed = await call(handler, { method: 'pool.get', params: { sessionId: 's1' } });
  assert.equal(allowed.status, 200, '停用态数据方法照常 200（管理面不受影响）');
  nodeFs.unlinkSync(marker);
  const off = await call(handler, { method: 'killswitch.get' });
  assert.equal(off.json.data.disabled, false);
});

test('killswitch.set：true 建标志文件、false 删（幂等）；get 状态同步；非 boolean 400；fs 失败 400 带原因', async () => {
  const dir = tmpDir();
  const marker = path.join(dir, 'ks.marker');
  const { handler } = makeHandler({ statePath: path.join(dir, 'pools.json'), markerPath: marker });
  const bad = await call(handler, { method: 'killswitch.set', params: { disabled: 'yes' } });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /requires \{ disabled: boolean \}/);
  const disable = await call(handler, { method: 'killswitch.set', params: { disabled: true } });
  assert.equal(disable.status, 200);
  assert.deepEqual(disable.json.data, { disabled: true });
  assert.equal(nodeFs.existsSync(marker), true, 'true → 建标志文件');
  const ksOn = await call(handler, { method: 'killswitch.get' });
  assert.equal(ksOn.json.data.disabled, true, 'set 后 get 状态同步');
  // 幂等：再 set true 不抛
  const again = await call(handler, { method: 'killswitch.set', params: { disabled: true } });
  assert.equal(again.status, 200);
  const restore = await call(handler, { method: 'killswitch.set', params: { disabled: false } });
  assert.equal(restore.status, 200);
  assert.deepEqual(restore.json.data, { disabled: false });
  assert.equal(nodeFs.existsSync(marker), false, 'false → 删标志文件');
  const ksOff = await call(handler, { method: 'killswitch.get' });
  assert.equal(ksOff.json.data.disabled, false);
  // fs 失败面：markerPath 指向目录（写必然失败）→ 400 带原因，不伪装成功
  const dirMarker = path.join(tmpDir(), 'as-directory');
  nodeFs.mkdirSync(dirMarker);
  const { handler: broken } = makeHandler({ statePath: path.join(tmpDir(), 'p2.json'), markerPath: dirMarker });
  const fail = await call(broken, { method: 'killswitch.set', params: { disabled: true } });
  assert.equal(fail.status, 400);
  assert.match(fail.json.error, /failed to write disable marker/);
});

test('createKillswitch：env 精确 ===1 触发，其它值不触发；默认标志路径形态（随 DSH_HOME，与状态文件同目录）', () => {
  const none = path.join(tmpDir(), 'none.marker');
  assert.equal(createKillswitch({ env: { API_MASTER_DISABLE: '1' } }).isDisabled(), true, '字面口径：=1 即停用');
  // 隔离（硬约束：不碰真实家目录）：非 1 值用例显式给 tmp 标志路径，缺省路径另由下方 DSH_HOME 用例覆盖
  assert.equal(createKillswitch({ env: { API_MASTER_DISABLE: '' }, markerPath: none }).isDisabled(), false, '空白串不触发');
  assert.equal(createKillswitch({ env: { API_MASTER_DISABLE: '0' }, markerPath: none }).isDisabled(), false, '非 1 值不停用（与 gate.js:88 精确口径一致）');
  assert.equal(createKillswitch({ env: {}, markerPath: 'Z:/definitely/not/here' }).isDisabled(), false);
});

test('DEFAULT_DISABLE_MARKER 缺省形态：DSH_HOME 未设时与状态文件同目录（~/.dsh/data/plugins/api-master/），不再是 ~/.dsh/api-master.disabled', (t) => {
  // 常量按本进程 env 求值：宿主 shell 继承了 DSH_HOME 时字面断言不适用，显式跳过而非误报
  if (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== '') {
    t.skip(`本进程 DSH_HOME=${process.env.DSH_HOME}，缺省形态由下方 DSH_HOME 用例覆盖`);
    return;
  }
  assert.equal(DEFAULT_DISABLE_MARKER, path.join(os.homedir(), '.dsh', 'data', 'plugins', 'api-master', 'api-master.disabled'));
});

test('normalizeConfig：statePath/markerPath 归一与默认值；includeConfigurable/includeUnavailable/showUnknown 默认关闭', () => {
  // 新语义：三处状态文件缺省经 resolveStatePath 落 <DSH_HOME>/data/plugins/api-master/<新名>（DSH_HOME 缺省 ~/.dsh）。
  // 隔离（硬约束）：normalizeConfig({}) 会读 process.env 并对真实家目录 existsSync（旧文件存在时真实复制），故一律注入 env：
  // DSH_HOME=新家 tmp、API_MASTER_LEGACY_HOME=旧家 tmp；双无→resolveStatePath 不预创建，零真实家目录访问、零写盘。
  const newHome = tmpDir();
  const legacyHome = tmpDir();
  const isoEnv = { DSH_HOME: newHome, API_MASTER_LEGACY_HOME: legacyHome };
  const SUB = path.join('data', 'plugins', 'api-master');
  const config = normalizeConfig({ env: isoEnv });
  assert.equal(config.statePath, path.join(newHome, SUB, 'api-master-pools.json'), 'statePath 缺省随 DSH_HOME 变化');
  assert.equal(config.modelPoolStatePath, path.join(newHome, SUB, 'api-master-model-pools.json'));
  assert.equal(config.presetTaskMapStatePath, path.join(newHome, SUB, 'api-master-preset-task-map.json'));
  assert.equal(nodeFs.existsSync(config.statePath), false, '双无时不预创建');
  assert.equal(nodeFs.existsSync(config.modelPoolStatePath), false);
  // 新语义：杀开关标志缺省与状态文件同目录（随 DSH_HOME），不再落 ~/.dsh/api-master.disabled
  assert.equal(config.disableMarkerPath, path.join(newHome, SUB, 'api-master.disabled'), 'disableMarkerPath 缺省随 DSH_HOME，与 statePath 同目录');
  assert.equal(path.dirname(config.disableMarkerPath), path.dirname(config.statePath), '标志文件与状态文件同目录');
  assert.notEqual(config.disableMarkerPath, path.join(os.homedir(), '.dsh', 'api-master.disabled'), '不再落旧位置 ~/.dsh/api-master.disabled（独立实例不得写真实主目录）');
  assert.equal(config.includeConfigurable, false, '调试开关默认关闭（只展示已注册 API）');
  assert.equal(config.includeUnavailable, false, '凭据过滤默认开启（只返回 available）');
  assert.equal(config.showUnknown, false, '未知凭据映射默认隐藏（fail-closed）');
  assert.deepEqual(config.credentialRefs, {}, '映射覆盖默认空');
  const custom = normalizeConfig({ env: isoEnv, statePath: '  C:/x/p.json  ', disableMarkerPath: 'C:/y/m', includeConfigurable: true, includeUnavailable: true, showUnknown: true, credentialRefs: { 'some-vendor': { kind: 'api-key', ref: 'K' } } });
  assert.equal(custom.statePath, path.resolve('C:/x/p.json'));
  assert.equal(custom.disableMarkerPath, path.resolve('C:/y/m'));
  assert.equal(custom.includeConfigurable, true);
  assert.equal(custom.includeUnavailable, true);
  assert.equal(custom.showUnknown, true);
  assert.deepEqual(custom.credentialRefs, { 'some-vendor': { kind: 'api-key', ref: 'K' } });
  assert.equal(normalizeConfig({ env: isoEnv, includeConfigurable: 'yes' }).includeConfigurable, false, '非严格 true 不开启');
  assert.equal(normalizeConfig({ env: isoEnv, includeUnavailable: 'yes' }).includeUnavailable, false, '非严格 true 不开启');
  // 显式配置优先于 resolveStatePath（三元前件）
  assert.equal(normalizeConfig({ env: isoEnv, statePath: 'C:/x/explicit.json' }).statePath, path.resolve('C:/x/explicit.json'));
  assert.deepEqual(normalizeConfig({ env: isoEnv, credentialRefs: 'nope' }).credentialRefs, {}, '非对象映射归一为空');
});

/* ---------- 杀开关标志随 DSH_HOME（缺陷 B：独立 DSH_HOME 实例点「停用」曾把生产一起停掉） ----------
 * 隔离（硬约束：禁碰真实用户主目录）：os.homedir() 在 Windows 读 USERPROFILE、POSIX 读 HOME；用例内临时把两者指向
 * tmp「伪主目录」来模拟「真实主目录里有旧位置标志」，finally 恢复。前置校验 os.homedir() 确已重定向，否则跳过而非碰真家目录。
 * 回归捕捉点（每条改回旧实现即红）：
 *   B1/B1b 路径：缺省改回 os.homedir()/.dsh/api-master.disabled → 路径断言红；
 *   B2 隔离：改回硬编码 → 伪主目录旧位置有标志时 isDisabled()=true ≠ false → 红；
 *   B3 不迁移：改走带 legacyFileName 的 resolveStatePath → 旧标志被复制进新位置 → existsSync(target)=true → 红；
 *   B4 建目录：killswitch.set 去掉 mkdirSync → 全新 DSH_HOME 目录不存在时写 ENOENT → 400 → 红；
 *   B5 apply：apply 不再把 gate.markerPath 注入钩子 → getDisableMarkerPath() ≠ expected → 红。
 */
async function withFakeHome(t, fn) {
  const fakeHome = tmpDir();
  const saved = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
  process.env.USERPROFILE = fakeHome;
  process.env.HOME = fakeHome;
  try {
    if (path.resolve(os.homedir()).toLowerCase() !== path.resolve(fakeHome).toLowerCase()) {
      t.skip(`os.homedir() 无法经 USERPROFILE/HOME 重定向（实得 ${os.homedir()}），跳过以免碰真实主目录`);
      return;
    }
    await fn(fakeHome);
  } finally {
    if (saved.USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = saved.USERPROFILE;
    if (saved.HOME === undefined) delete process.env.HOME; else process.env.HOME = saved.HOME;
  }
}
const MARKER_SUB = path.join('data', 'plugins', 'api-master');

test('normalizeConfig 缺省 disableMarkerPath 落 <DSH_HOME>/data/plugins/api-master/api-master.disabled（与状态文件同目录；显式配置仍优先）', () => {
  const newHome = tmpDir();
  const expected = path.join(newHome, MARKER_SUB, 'api-master.disabled');
  const config = normalizeConfig({ env: { DSH_HOME: newHome } });
  assert.equal(config.disableMarkerPath, expected, '缺省随 DSH_HOME');
  assert.equal(path.dirname(config.disableMarkerPath), path.dirname(config.statePath), '与 statePath 同目录');
  assert.notEqual(config.disableMarkerPath, path.join(os.homedir(), '.dsh', 'api-master.disabled'), '不再是旧位置 ~/.dsh/api-master.disabled');
  // 空白显式值视同未配置 → 走缺省（与 statePath 三元前件口径一致）
  assert.equal(normalizeConfig({ env: { DSH_HOME: newHome }, disableMarkerPath: '   ' }).disableMarkerPath, expected);
  // 显式配置优先（yml disableMarkerPath）
  const custom = path.join(tmpDir(), 'custom.marker');
  assert.equal(normalizeConfig({ env: { DSH_HOME: newHome }, disableMarkerPath: `  ${custom}  ` }).disableMarkerPath, path.resolve(custom));
});

test('createKillswitch 未指定 markerPath 时按注入 env 现算缺省：标志在哪个 DSH_HOME 就只停哪个实例', () => {
  const newHome = tmpDir();
  const other = tmpDir();
  const gate = createKillswitch({ env: { DSH_HOME: newHome } });
  assert.equal(gate.markerPath, path.join(newHome, MARKER_SUB, 'api-master.disabled'), '返回的 markerPath 随 DSH_HOME（面板 killswitch.get 透出）');
  assert.equal(gate.isDisabled(), false);
  // 另一个 DSH_HOME 实例（模拟生产）自己目录里有标志 → 只停它自己
  nodeFs.mkdirSync(path.join(other, MARKER_SUB), { recursive: true });
  nodeFs.writeFileSync(path.join(other, MARKER_SUB, 'api-master.disabled'), '', 'utf8');
  assert.equal(createKillswitch({ env: { DSH_HOME: other } }).isDisabled(), true, '标志所在实例停用');
  assert.equal(createKillswitch({ env: { DSH_HOME: newHome } }).isDisabled(), false, '另一实例不受影响');
  // 空白 markerPath 同样走缺省（不再原样 stat 空串）
  assert.equal(createKillswitch({ env: { DSH_HOME: other }, markerPath: '  ' }).isDisabled(), true);
});

test('独立 DSH_HOME 实例：真实主目录旧位置有 ~/.dsh/api-master.disabled 也不停用它（缺陷 B 后果面）', async (t) => {
  await withFakeHome(t, async (fakeHome) => {
    nodeFs.mkdirSync(path.join(fakeHome, '.dsh'), { recursive: true });
    nodeFs.writeFileSync(path.join(fakeHome, '.dsh', 'api-master.disabled'), new Date().toISOString(), 'utf8');
    const newHome = tmpDir();
    const env = { DSH_HOME: newHome };
    const config = normalizeConfig({ env });
    assert.equal(config.disableMarkerPath, path.join(newHome, MARKER_SUB, 'api-master.disabled'));
    assert.equal(createKillswitch({ env, markerPath: config.disableMarkerPath }).isDisabled(), false, '独立实例不被真实主目录旧位置标志停用');
    assert.equal(createKillswitch({ env }).isDisabled(), false, '直调缺省同口径');
    assert.equal(createKillswitch({ env: {} }).isDisabled(), false, '缺省实例（伪主目录）读新位置：旧位置标志不被继承');
  });
});

test('不迁移：缺省实例旧位置的 ~/.dsh/api-master.disabled 不被继承（不复制/不预建/不删旧），任何「复制旧标志」实现即红', async (t) => {
  await withFakeHome(t, async (fakeHome) => {
    // 两个诱饵位：①真实历史位置 ~/.dsh/api-master.disabled；②旧版路径解析器 resolveStatePath 的 legacy 位
    //   ~/<fileName>（= 伪主目录根）。②是专门给「有人把标志缺省改成 resolveStatePath」准备的：那样它会复制②
    //   进新位置 → 下方 existsSync(target) 红。两处都是 tmp 伪主目录内，零真实家目录访问。
    nodeFs.mkdirSync(path.join(fakeHome, '.dsh'), { recursive: true });
    const legacyMarker = path.join(fakeHome, '.dsh', 'api-master.disabled');
    nodeFs.writeFileSync(legacyMarker, 'old', 'utf8');
    const decoyRootMarker = path.join(fakeHome, 'api-master.disabled');
    nodeFs.writeFileSync(decoyRootMarker, 'decoy', 'utf8');
    // env 无 DSH_HOME（缺省实例）。不设 API_MASTER_LEGACY_HOME：伪主目录已是 tmp，状态文件与标志的 legacy 探测
    // 都落 fakeHome（零真实家目录访问）。
    const env = {};
    const config = normalizeConfig({ env });
    const target = path.join(fakeHome, '.dsh', MARKER_SUB, 'api-master.disabled');
    assert.equal(config.disableMarkerPath, target, '缺省实例的标志在 ~/.dsh/data/plugins/api-master/（与状态文件同目录）');
    assert.equal(nodeFs.existsSync(target), false, '旧位置标志未被复制到新位置（不迁移）');
    assert.equal(nodeFs.readFileSync(legacyMarker, 'utf8'), 'old', '真实历史位置文件原样保留（不删不改）');
    assert.equal(nodeFs.readFileSync(decoyRootMarker, 'utf8'), 'decoy', '家目录根诱饵原样保留（未被当旧标志搬走）');
    assert.equal(createKillswitch({ env }).isDisabled(), false, '新版本启动不会被旧位置标志停用');
  });
});

test('killswitch.set：全新 DSH_HOME（状态目录尚未创建）下停用 → 200，标志落 <DSH_HOME>/data/plugins/api-master/api-master.disabled，不写真实主目录', async (t) => {
  await withFakeHome(t, async (fakeHome) => {
    const newHome = tmpDir();
    const expected = path.join(newHome, MARKER_SUB, 'api-master.disabled');
    const { gate, handler } = makeHandler({ env: { DSH_HOME: newHome }, markerByEnv: true });
    assert.equal(gate.markerPath, expected);
    assert.equal(nodeFs.existsSync(path.dirname(expected)), false, '前置：状态目录尚未创建');
    const on = await call(handler, { method: 'killswitch.set', params: { disabled: true } });
    assert.equal(on.status, 200, `全新 DSH_HOME 下写标志应成功（实际 ${JSON.stringify(on.json)}）`);
    assert.equal(on.json.data.disabled, true);
    assert.equal(nodeFs.existsSync(expected), true, '标志落在 <DSH_HOME>/data/plugins/api-master/');
    const ks = await call(handler, { method: 'killswitch.get' });
    assert.equal(ks.json.data.disabled, true, 'set 后 get 同步');
    assert.equal(ks.json.data.markerPath, expected, 'get 透出新路径（前端排障用）');
    assert.equal(nodeFs.existsSync(path.join(fakeHome, '.dsh', 'api-master.disabled')), false, '真实主目录旧位置未被写');
    assert.equal(nodeFs.existsSync(path.join(fakeHome, '.dsh', MARKER_SUB, 'api-master.disabled')), false, '真实主目录新位置也未被写——独立实例只写自己的 DSH_HOME');
    const off = await call(handler, { method: 'killswitch.set', params: { disabled: false } });
    assert.equal(off.status, 200);
    assert.equal(nodeFs.existsSync(expected), false, 'false → 删标志');
  });
});

test('apply：不配 disableMarkerPath 时 gate.markerPath 落 <DSH_HOME>/data/plugins/api-master/，且注入钩子（setDisableMarkerPath）同一文件', () => {
  resetConfigSignalForTest();
  const newHome = tmpDir();
  const ctx = {
    on: () => () => {},
    get: () => undefined,
    effect: (execute) => execute(),
  };
  const handle = apply(ctx, {
    statePath: path.join(newHome, 'pools.json'),
    modelPoolStatePath: path.join(newHome, 'mp.json'),
    presetTaskMapStatePath: path.join(newHome, 'ptm.json'),
    env: { DSH_HOME: newHome },
  });
  try {
    const expected = path.join(newHome, MARKER_SUB, 'api-master.disabled');
    assert.equal(handle.config.disableMarkerPath, expected);
    assert.equal(handle.gate.markerPath, expected);
    assert.equal(getDisableMarkerPath(), expected, '钩子 emergencyStopReason 与端点 killswitch 共用同一标志文件（面板停用＝钩子直通）');
  } finally {
    handle.dispose();
    resetConfigSignalForTest();
  }
});

test('emergencyStopReason 不回落固定家目录位置：真实主目录旧标志（~/.dsh/api-master.disabled 与旧标志）都不停用；注入路径与 env 判照常', async (t) => {
  // 事实来源：lib/adapter/hook-core.mjs 杀开关段（删两段无条件家目录回落）。
  // 回归捕捉点：把任一回落加回去 → 首个断言红（返回 flag:~/.dsh/api-master.disabled 或 flag:...llm_pre_send_disable）。
  await withFakeHome(t, async (fakeHome) => {
    nodeFs.mkdirSync(path.join(fakeHome, '.dsh'), { recursive: true });
    nodeFs.writeFileSync(path.join(fakeHome, '.dsh', 'api-master.disabled'), new Date().toISOString(), 'utf8');
    nodeFs.writeFileSync(path.join(fakeHome, '.dsh_llm_pre_send_disable'), new Date().toISOString(), 'utf8');
    const saved = { disable: process.env.API_MASTER_DISABLE, legacyDisable: process.env.LLM_PRE_SEND_DISABLE };
    delete process.env.API_MASTER_DISABLE;
    delete process.env.LLM_PRE_SEND_DISABLE;
    const prevConfigured = getDisableMarkerPath();
    setDisableMarkerPath('');
    try {
      assert.equal(emergencyStopReason(), '', '旧位置两个标志都在也不停用（旧位置不继承；独立 DSH_HOME 实例不被真实主目录停掉）');
      const injected = path.join(tmpDir(), 'injected.marker');
      nodeFs.writeFileSync(injected, new Date().toISOString(), 'utf8');
      setDisableMarkerPath(injected);
      assert.equal(emergencyStopReason(), `flag:${injected}`, '配置注入路径仍生效（面板停用=钩子直通）');
      setDisableMarkerPath('');
      process.env.API_MASTER_DISABLE = '1';
      assert.equal(emergencyStopReason(), 'env:API_MASTER_DISABLE=1', 'env 判保留（与路径无关的显式开关）');
    } finally {
      setDisableMarkerPath(prevConfigured);
      if (saved.disable === undefined) delete process.env.API_MASTER_DISABLE; else process.env.API_MASTER_DISABLE = saved.disable;
      if (saved.legacyDisable === undefined) delete process.env.LLM_PRE_SEND_DISABLE; else process.env.LLM_PRE_SEND_DISABLE = saved.legacyDisable;
    }
  });
});

test('normalizeConfig（迁移边界）：设了 DSH_HOME 的独立实例 → 旧家目录有旧名文件也不迁移（生产入口行为级）', () => {
  // 语义反转（实测 + mig-fix）：旧用例编码「注入了 DSH_HOME 仍期待迁移」——已被推翻。
  // 新语义：显式 DSH_HOME 的实例是独立安装，~ 下旧文件不是它的历史，不查 legacy、不复制。
  // 回归捕捉点：state-path.mjs 的 explicitHome 短路被删或写反 → 旧文件被复制进新实例 → existsSync(target)=true → 红。
  // 隔离：两个家目录都是 tmp；normalizeConfig 的 env 注入点被 resolveStatePath 消费。
  const newHome = tmpDir();
  const legacyHome = tmpDir();
  const env = { DSH_HOME: newHome, API_MASTER_LEGACY_HOME: legacyHome };
  const SUB = path.join('data', 'plugins', 'api-master');
  nodeFs.writeFileSync(path.join(legacyHome, '.dsh_rule_api_master_pools.json'), JSON.stringify({ version: 1, pools: { mig: 1 } }), 'utf8');
  nodeFs.writeFileSync(path.join(legacyHome, '.dsh_rule_api_master_model_pools.json'), JSON.stringify({ version: 1, modelPool: {} }), 'utf8');
  nodeFs.writeFileSync(path.join(legacyHome, '.dsh_rule_api_master_preset_task_map.json'), JSON.stringify({ version: 1, presetTaskMap: { reviewer: 'logic' } }), 'utf8');
  const config = normalizeConfig({ env });
  const target = path.join(newHome, SUB, 'api-master-pools.json');
  assert.equal(config.statePath, target, 'statePath 指向新位置');
  assert.equal(nodeFs.existsSync(target), false, '独立实例不继承旧文件：pools 未被复制');
  assert.equal(nodeFs.existsSync(path.join(newHome, SUB, 'api-master-model-pools.json')), false, 'model-pools 未被复制');
  assert.equal(nodeFs.existsSync(path.join(newHome, SUB, 'api-master-preset-task-map.json')), false, 'preset-task-map 未被复制');
  assert.equal(nodeFs.existsSync(path.join(legacyHome, '.dsh_rule_api_master_pools.json')), true, '旧文件原样保留（不复制也不删）');
});

test('normalizeConfig（迁移边界补面）：DSH_HOME 未设的默认安装 → 旧文件迁移到 <home>/.dsh/...（memFs，零真实家目录 IO）', () => {
  // 迁移只服务于「从旧版升级的默认安装用户」。此分支 target 落在真实 ~/.dsh 下，故一律用内存 fs，
  // 并对三处状态文件各验一遍（normalizeConfig 的缺省路径走的正是 resolveStatePath 这条同一分支）。
  // 回归捕捉点：迁移分支被删 → copyFileSync/mkdirSync 零调用 → 红；COPY 改 MOVE（删旧）→ 旧键消失 → 红；
  // legacyFileName 契约被忽略 → 按新名查不到旧文件 → 不迁移 → readFileSync(target) 炸 → 红。
  const legacyHome = path.join(os.tmpdir(), `am-api-legacy-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const env = { API_MASTER_LEGACY_HOME: legacyHome }; // 故意不含 DSH_HOME
  const pairs = [
    ['api-master-pools.json', '.dsh_rule_api_master_pools.json', JSON.stringify({ pools: { migrated: 1 } })],
    ['api-master-model-pools.json', '.dsh_rule_api_master_model_pools.json', JSON.stringify({ modelPool: { migrated: 2 } })],
    ['api-master-preset-task-map.json', '.dsh_rule_api_master_preset_task_map.json', JSON.stringify({ presetTaskMap: { migrated: 3 } })],
  ];
  for (const [fileName, legacyName, payload] of pairs) {
    const legacy = path.join(legacyHome, legacyName);
    const target = path.join(os.homedir(), '.dsh', 'data', 'plugins', 'api-master', fileName);
    const mem = memFs({ [legacy]: payload });
    const logs = [];
    const p = resolveStatePath(fileName, { env, fs: mem, legacyFileName: legacyName, onDebug: (m) => logs.push(m) });
    assert.equal(path.resolve(p), path.resolve(target), `${fileName}：默认安装返回 <home>/.dsh 目标路径`);
    assert.deepEqual(mem.calls.copy, [[path.resolve(legacy), path.resolve(target)]], `${fileName}：旧文件被复制到新位置`);
    assert.equal(mem.readFileSync(target), payload, `${fileName}：迁移内容一致`);
    assert.equal(mem.files.has(path.resolve(legacy)), true, `${fileName}：旧文件保留（可回退）`);
    assert.ok(logs.some((m) => m.includes('状态迁移')), `${fileName}：打迁移日志`);
  }
});

/* ---------- ④ 模型池 API（modelPool.get/set） ---------- */

function modelPoolPayload(overrides = {}) {
  return {
    apiSwitches: [{ provider: 'zai-coding-cn', enabled: true, disabledWindows: [] }],
    pools: { logic: [{ provider: 'zai-coding-cn', model: 'glm-5' }], normal: [], multimodal: [] },
    ...overrides,
  };
}

test('modelPool.get：未配置返回空默认（结构恒定）；set 后回读一致且顺序保持', async () => {
  const dir = tmpDir();
  const { handler } = makeHandler({ modelPoolStatePath: path.join(dir, 'model-pool.json') });
  const before = await call(handler, { method: 'modelPool.get', params: {} });
  assert.equal(before.status, 200);
  assert.deepEqual(before.json.data, { apiSwitches: [], pools: { logic: [], normal: [], multimodal: [] } }, '未配置返回空默认（可直接编辑）');

  const saved = await call(handler, { method: 'modelPool.set', params: modelPoolPayload() });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.data.saved, true);
  assert.ok(Number.isFinite(saved.json.data.updatedAt));

  const after = await call(handler, { method: 'modelPool.get', params: {} });
  assert.deepEqual(after.json.data.pools.logic, [{ provider: 'zai-coding-cn', model: 'glm-5' }]);
  assert.deepEqual(after.json.data.apiSwitches[0], { provider: 'zai-coding-cn', enabled: true, disabledWindows: [] }, 'disabledWindows 空数组回读（无禁用＝全天可用），不再写 window 字段');
  const disk = JSON.parse(nodeFs.readFileSync(path.join(dir, 'model-pool.json'), 'utf8'));
  assert.equal(disk.modelPool.pools.logic[0].model, 'glm-5', '文件内容核对');
  assert.equal(Object.prototype.hasOwnProperty.call(disk.modelPool.apiSwitches[0], 'window'), false, '落盘只有 disabledWindows，无旧字段 window');
});

/* ---------- ④b 全局普通池缺省语义（三处答案口径统一） ----------
 * 缺陷现场：状态文件 exists=false 时，API 池面板 checked:0、模型池页 10/10、生效预览 10/10。
 * 判定：路由 planCandidates 在池空时回落允许清单 → 空池语义是「不限」不是「全禁」，
 * 错在 modelPool.get 把「从未配置」表述成空池。修法：普通池为空时用宿主允许清单补齐 + defaults 标记。
 * 回归捕捉点：删掉 withDefaultNormalPool 调用 → 第一条用例红。 */
test('modelPool.get：普通池为空时按宿主允许清单补齐（空池＝不限，与路由同语义）；标 defaults 但不落盘；显式普通池不被改写', async () => {
  const dir = tmpDir();
  const modelPoolStatePath = path.join(dir, 'model-pool.json');
  const settings = {
    describe: () => [{
      ns: SUBAGENT_MODEL_SELECTION_NS,
      value: { enabled: true, allowedModels: [{ provider: 'p1', model: 'm1' }, { provider: 'p1', model: 'm2' }] },
      revision: 4,
    }],
    writable: false,
  };
  const { handler } = makeHandler({ modelPoolStatePath, getService: (n) => (n === 'settings' ? settings : undefined) });

  // ① 从未保存：普通池补齐 = 宿主允许清单；逻辑/多模态保持空；带 defaults 视图标记
  const before = await call(handler, { method: 'modelPool.get', params: {} });
  assert.equal(before.status, 200);
  assert.deepEqual(before.json.data.pools.normal, [{ provider: 'p1', model: 'm1' }, { provider: 'p1', model: 'm2' }], '普通池缺省＝允许清单（与模型池页/生效预览/路由兜底同源）');
  assert.deepEqual(before.json.data.pools.logic, [], '其它两类池不动（本缺陷只涉及普通池，逻辑/多模态三处本来就一致）');
  assert.deepEqual(before.json.data.defaults, { normal: 'allowedModels' }, '视图标记：界面可据此说明「池未配置，按宿主允许清单」');
  assert.equal(nodeFs.existsSync(modelPoolStatePath), false, '只读端点：补齐不落盘（用户未保存前磁盘与钩子读到的仍是原值）');

  // ② 显式保存过普通池：原样返回，不被允许清单改写、不标 defaults（存储是路由真源，界面必须跟存储）
  const saved = await call(handler, { method: 'modelPool.set', params: modelPoolPayload({ pools: { logic: [], normal: [{ provider: 'p2', model: 'm9' }], multimodal: [] } }) });
  assert.equal(saved.status, 200);
  const after = await call(handler, { method: 'modelPool.get', params: {} });
  assert.deepEqual(after.json.data.pools.normal, [{ provider: 'p2', model: 'm9' }], '显式普通池原样返回（不拿允许清单覆盖用户配置）');
  assert.equal(after.json.data.defaults, undefined, '有显式普通池时不标 defaults');
});

test('modelPool.get（边界）：settings 缺席、只配了 profileYmlPath → 用 yml 的 allowedModels 补齐；两者都没有 → 保持空默认（不读真实主目录）', async () => {
  const dir = tmpDir();
  const ymlPath = path.join(dir, 'cordis.patch.yml');
  nodeFs.writeFileSync(ymlPath, [
    '- id: subagent-model-selection-settings',
    '  config:',
    '    allowedModels:',
    '      - provider: p3',
    '        model: m5',
  ].join('\n'), 'utf8');
  const fromYml = makeHandler({ modelPoolStatePath: path.join(dir, 'mp1.json'), profileYmlPath: ymlPath });
  const got = await call(fromYml.handler, { method: 'modelPool.get', params: {} });
  assert.deepEqual(got.json.data.pools.normal, [{ provider: 'p3', model: 'm5' }], 'profile 兜底来源也纳入缺省补齐');
  assert.deepEqual(got.json.data.defaults, { normal: 'allowedModels' });

  // 没有 settings、也没有显式 profileYmlPath → 不按进程环境自推真实主目录（测试隔离硬约束），保持空默认
  const bare = makeHandler({ modelPoolStatePath: path.join(dir, 'mp2.json') });
  const empty = await call(bare.handler, { method: 'modelPool.get', params: {} });
  assert.deepEqual(empty.json.data, { apiSwitches: [], pools: { logic: [], normal: [], multimodal: [] } }, '无可信来源 → 结构恒定的空默认');
});

test('modelPool.set：非法配置 400 不落盘；缺参 400；旧字段 window 归一补零并转成禁用补集段', async () => {
  const dir = tmpDir();
  const modelPoolStatePath = path.join(dir, 'model-pool.json');
  const { handler } = makeHandler({ modelPoolStatePath });
  const bad = await call(handler, { method: 'modelPool.set', params: modelPoolPayload({ apiSwitches: [{ provider: 'a', enabled: true, window: '9-18' }] }) });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /invalid model pool/);
  assert.equal(nodeFs.existsSync(modelPoolStatePath), false, '校验失败不落盘');
  const missing = await call(handler, { method: 'modelPool.set', params: {} });
  assert.equal(missing.status, 400);
  const dup = await call(handler, { method: 'modelPool.set', params: modelPoolPayload({ pools: { logic: [{ provider: 'a', model: 'm1' }, { provider: 'a', model: 'm1' }], normal: [], multimodal: [] } }) });
  assert.equal(dup.status, 400);
  assert.match(dup.json.error, /duplicated route/);
  // 旧字段 window（可用时段 09:05-18:00）只读兼容：写盘转成补集禁用段 18:00-09:05（跨零点一段），不再写 window
  const norm = await call(handler, { method: 'modelPool.set', params: modelPoolPayload({ apiSwitches: [{ provider: 'a', enabled: true, window: '9:5-18:00' }] }) });
  assert.equal(norm.status, 200);
  const got = await call(handler, { method: 'modelPool.get', params: {} });
  assert.deepEqual(got.json.data.apiSwitches[0], { provider: 'a', enabled: true, disabledWindows: ['18:00-09:05'] }, 'window 补零后取补集落成 disabledWindows');
});

test('modelPool.set：disabledWindows 校验——非数组/非法段/零长段 400；跨零点与 24:00 终点合法；重叠相邻段保存前合并', async () => {
  const dir = tmpDir();
  const { handler } = makeHandler({ modelPoolStatePath: path.join(dir, 'model-pool.json') });
  for (const [label, sw, re] of [
    ['非数组', { provider: 'a', enabled: true, disabledWindows: '02:00-06:00' }, /disabledWindows must be an array/],
    ['非法串', { provider: 'a', enabled: true, disabledWindows: ['2-6'] }, /invalid time segment/],
    ['终点 24:30', { provider: 'a', enabled: true, disabledWindows: ['02:00-24:30'] }, /time segment end out of range/],
    ['零长段', { provider: 'a', enabled: true, disabledWindows: ['02:00-02:00'] }, /must differ/],
  ]) {
    const r = await call(handler, { method: 'modelPool.set', params: modelPoolPayload({ apiSwitches: [sw] }) });
    assert.equal(r.status, 400, `${label} → 400`);
    assert.match(r.json.error, re, `${label} 错误文案`);
  }
  const ok = await call(handler, { method: 'modelPool.set', params: modelPoolPayload({ apiSwitches: [{ provider: 'a', enabled: true, disabledWindows: ['22:00-06:00', '12:00-13:00', '13:00-14:00', '23:00-24:00', '06:00-06:30'] }] }) });
  assert.equal(ok.status, 200, '跨零点段与 24:00 终点合法');
  const got = await call(handler, { method: 'modelPool.get', params: {} });
  // 22:00-06:00 ∪ 23:00-24:00 ∪ 06:00-06:30 → 跨零点合并为 22:00-06:30；12:00-13:00 与 13:00-14:00 相邻 → 12:00-14:00
  assert.deepEqual(got.json.data.apiSwitches[0].disabledWindows, ['12:00-14:00', '22:00-06:30'], '保存前归一：重叠/相邻合并、跨零点接回一段、按起点排序');
});

/* ---------- ④c 时段停用与按序号缓存（元素双形态 string|object、disabledWindowCache 服务端自推导） ---------- */

test('modelPool.set/get（时段停用 ）：对象形态 {start,end,enabled:false} 合法且落盘保留对象；启用段仍归一成字符串（旧版本可读）；enabled 非布尔 400；停用段不参与判定（outside-window 判定只吃生效段）', async () => {
  const dir = tmpDir();
  const { handler } = makeHandler({ modelPoolStatePath: path.join(dir, 'model-pool.json') });
  const ok = await call(handler, { method: 'modelPool.set', params: modelPoolPayload({ apiSwitches: [
    { provider: 'a', enabled: true, disabledWindows: ['22:00-06:00', { start: '12:00', end: '13:00', enabled: false }, { start: '05:00', end: '07:00' }] },
  ] }) });
  assert.equal(ok.status, 200, '对象形态合法');
  const got = (await call(handler, { method: 'modelPool.get', params: {} })).json.data;
  // 22:00-06:00 ∪ 05:00-07:00 → 跨零点合并 22:00-07:00（启用段字符串）；停用段对象原样保留在后
  assert.deepEqual(got.apiSwitches[0].disabledWindows, [
    '22:00-07:00',
    { start: '12:00', end: '13:00', enabled: false },
  ], '启用段合并为字符串在前；停用段对象在后（旧版本读到也不报错）');
  const disk = JSON.parse(nodeFs.readFileSync(path.join(dir, 'model-pool.json'), 'utf8'));
  assert.deepEqual(disk.modelPool.apiSwitches[0].disabledWindows, got.apiSwitches[0].disabledWindows, '落盘形态与回读一致');
  for (const [label, item, re] of [
    ['enabled 非布尔', { start: '12:00', end: '13:00', enabled: 'yes' }, /enabled must be a boolean/],
    ['start 越界', { start: '25:00', end: '13:00' }, /invalid time segment start/],
    ['end 24:30', { start: '12:00', end: '24:30' }, /invalid time segment end/],
    ['起止相同', { start: '12:00', end: '12:00' }, /must differ/],
  ]) {
    const r = await call(handler, { method: 'modelPool.set', params: modelPoolPayload({ apiSwitches: [{ provider: 'a', enabled: true, disabledWindows: [item] }] }) });
    assert.equal(r.status, 400, `${label} → 400`);
    assert.match(r.json.error, re, `${label} 错误文案`);
  }
});

test('modelPool.set/get（时段缓存 ）：set 后 disabledWindowCache 按模型键落盘回读（provider 级与 API 级键各一）；删除时段进缓存；清空不删缓存；客户端提交缓存被忽略', async () => {
  const dir = tmpDir();
  const { handler } = makeHandler({ modelPoolStatePath: path.join(dir, 'model-pool.json') });
  const sw = (apiWindows) => ({ apiSwitches: [
    { provider: 'a', enabled: true, disabledWindows: ['02:00-06:00'], apis: [
      { model: 'mA', inherit: false, enabled: true, disabledWindows: apiWindows },
      { model: 'mB', inherit: false, enabled: true, disabledWindows: [] },
    ] },
  ], pools: { logic: [], normal: [], multimodal: [] } });
  // 第一次保存：mA 两段
  const r1 = await call(handler, { method: 'modelPool.set', params: modelPoolPayload(sw(['22:00-23:00', '08:00-09:00'])) });
  assert.equal(r1.status, 200);
  const c1 = (await call(handler, { method: 'modelPool.get', params: {} })).json.data.disabledWindowCache;
  assert.deepEqual(c1['a::_provider_'], { 0: '02:00-06:00' }, 'provider 级键');
  // 段保存前归一按起点排序：08:00-09:00 在前、22:00-23:00 在后
  assert.deepEqual(c1['a::mA'], { 0: '08:00-09:00', 1: '22:00-23:00' }, 'mA 独立键两槽');
  assert.equal(c1['a::mB'], undefined, '无时段无键');
  // 第二次保存：mA 只留一段 → 槽1 保留上次值（删除进缓存）
  await call(handler, { method: 'modelPool.set', params: modelPoolPayload(sw(['06:00-07:00'])) });
  const c2 = (await call(handler, { method: 'modelPool.get', params: {} })).json.data.disabledWindowCache;
  assert.deepEqual(c2['a::mA'], { 0: '06:00-07:00', 1: '22:00-23:00' }, '槽0 本次；槽1 删除进缓存');
  // 第三次保存：客户端提交 disabledWindowCache 被忽略
  const params = sw(['06:00-07:00']);
  params.disabledWindowCache = { 'a::mA': { 5: '11:00-12:00' } };
  await call(handler, { method: 'modelPool.set', params });
  const c3 = (await call(handler, { method: 'modelPool.get', params: {} })).json.data.disabledWindowCache;
  assert.equal(c3['a::mA']?.[5], undefined, '客户端提交的缓存不入盘');
  assert.deepEqual(c3['a::mA'], { 0: '06:00-07:00', 1: '22:00-23:00' }, '服务端自推导不受客户端提交影响');
});

/* ---------- ④b 静默重试提示（modelPool.silentNotices.set，新端点；约定「默认开启」） ---------- */

test('modelPool.silentNotices.set：单键写读现值整存；池数据原样保留；缺参 400；modelPool.get 回读开关值（缺省开）', async () => {
  const dir = tmpDir();
  const { handler } = makeHandler({ modelPoolStatePath: path.join(dir, 'model-pool.json') });
  // 缺参 → 400
  const missing = await call(handler, { method: 'modelPool.silentNotices.set', params: {} });
  assert.equal(missing.status, 400);
  assert.match(missing.json.error, /requires \{ silentNotices: boolean \}/);
  const wrongType = await call(handler, { method: 'modelPool.silentNotices.set', params: { silentNotices: 'yes' } });
  assert.equal(wrongType.status, 400, '非布尔 → 400');
  // 先存一份池数据，再单键显式关闭（false）：池/开关数据必须原样保留（只翻一键）
  await call(handler, { method: 'modelPool.set', params: modelPoolPayload() });
  const off = await call(handler, { method: 'modelPool.silentNotices.set', params: { silentNotices: false } });
  assert.equal(off.status, 200);
  assert.equal(off.json.data.saved, true);
  assert.equal(off.json.data.silentNotices, false);
  assert.ok(Number.isFinite(off.json.data.updatedAt), '返回 updatedAt 盖戳');
  const afterOff = (await call(handler, { method: 'modelPool.get', params: {} })).json.data;
  assert.equal(afterOff.silentNotices, false, 'modelPool.get 回读显式关闭（UI 镜像源）');
  assert.deepEqual(afterOff.apiSwitches, modelPoolPayload().apiSwitches.map((sw) => ({ ...sw })), 'apiSwitches 原样保留');
  assert.deepEqual(afterOff.pools, modelPoolPayload().pools, 'pools 原样保留');
  // 开静默（显式 true）：键不落盘＝缺省开，池数据仍在
  const on = await call(handler, { method: 'modelPool.silentNotices.set', params: { silentNotices: true } });
  assert.equal(on.status, 200);
  assert.equal(on.json.data.silentNotices, true);
  const afterOn = (await call(handler, { method: 'modelPool.get', params: {} })).json.data;
  assert.equal(afterOn.silentNotices !== false, true, '显式 true 后读取＝静默（键缺席＝缺省开）');
  assert.equal(afterOn.apiSwitches.length, 1, '池数据仍保留');
});

test('modelPool.set：不携带 silentNotices 的保存保留显式 false（粘滞）；显式携带 true/false 照写（回归防抹回）', async () => {
  const dir = tmpDir();
  const { handler } = makeHandler({ modelPoolStatePath: path.join(dir, 'model-pool.json') });
  await call(handler, { method: 'modelPool.silentNotices.set', params: { silentNotices: false } });
  // 不带键的整配置覆盖写（如池保存/池清洗）→ 显式 false 保留（若被抹回缺省开即本用例红）
  const save = await call(handler, { method: 'modelPool.set', params: modelPoolPayload() });
  assert.equal(save.status, 200);
  const kept = (await call(handler, { method: 'modelPool.get', params: {} })).json.data;
  assert.equal(kept.silentNotices, false, 'modelPool.set 未携带键 → 保留盘上显式 false（粘滞）');
  // 显式携带 → 照写
  await call(handler, { method: 'modelPool.set', params: { ...modelPoolPayload(), silentNotices: true } });
  const enabled = (await call(handler, { method: 'modelPool.get', params: {} })).json.data;
  assert.equal(enabled.silentNotices !== false, true, '显式 true → 静默（键不落盘＝缺省开）');
  await call(handler, { method: 'modelPool.set', params: { ...modelPoolPayload(), silentNotices: false } });
  const disabled = (await call(handler, { method: 'modelPool.get', params: {} })).json.data;
  assert.equal(disabled.silentNotices, false, '显式 false → 播报');
});

/* ---------- ⑤ 普通池双向同步（allowedModels.get/set） ---------- */

test('allowedModels.get：settings 服务命中 → source=settings（含 enabled、allowedModels、revision、writable）', async () => {
  const { handler } = makeHandler({
    statePath: path.join(tmpDir(), 'pools.json'),
    getService: (n) => (n === 'settings' ? {
      writable: true,
      describe: () => [{
        ns: SUBAGENT_MODEL_SELECTION_NS,
        revision: 9,
        value: { enabled: true, allowedModels: [{ provider: 'zai-coding-cn', model: 'glm-5' }] },
      }],
    } : undefined),
  });
  const { status, json } = await call(handler, { method: 'allowedModels.get', params: {} });
  assert.equal(status, 200);
  assert.equal(json.data.source, 'settings');
  assert.equal(json.data.enabled, true);
  assert.deepEqual(json.data.allowedModels, [{ provider: 'zai-coding-cn', model: 'glm-5' }]);
  assert.equal(json.data.revision, 9, 'revision 供写回 expectedRevision（防并发覆盖）');
  assert.equal(json.data.writable, true);
});

test('allowedModels.get：settings 缺席 → profile yml 兜底 source=profile；都没有 → source=none', async () => {
  const dir = tmpDir();
  const profileYmlPath = path.join(dir, 'cordis.patch.yml');
  nodeFs.writeFileSync(profileYmlPath, [
    '- id: subagent-model-selection-settings',
    '  config:',
    '    - provider: zai-coding-cn',
    '      model: glm-5',
  ].join('\n'), 'utf8');
  const { handler } = makeHandler({ statePath: path.join(dir, 'pools.json'), profileYmlPath });
  const fromYml = await call(handler, { method: 'allowedModels.get', params: {} });
  assert.equal(fromYml.json.data.source, 'profile');
  assert.deepEqual(fromYml.json.data.allowedModels, [{ provider: 'zai-coding-cn', model: 'glm-5' }]);
  const noneYml = path.join(dir, 'empty.yml');
  nodeFs.writeFileSync(noneYml, '', 'utf8');
  const noneHandler = makeHandler({ statePath: path.join(dir, 'pools.json'), profileYmlPath: noneYml });
  const none = await call(noneHandler.handler, { method: 'allowedModels.get', params: {} });
  assert.equal(none.status, 200, 'settings 缺席 + profile 无段 → source=none（不抛错）');
  assert.equal(none.json.data.source, 'none');
  assert.deepEqual(none.json.data.allowedModels, []);
});

test('allowedModels.set：settings 可用 → settings.update 被调（enabled+allowedModels+revision）→ written:true', async () => {
  let updated = null;
  let updatedWith = null;
  const settings = {
    writable: true,
    describe: () => [{
      ns: SUBAGENT_MODEL_SELECTION_NS,
      revision: 10,
      value: { enabled: true, allowedModels: [{ provider: 'zai-coding-cn', model: 'glm-5' }] },
    }],
    async update(ns, patch, expectedRevision) { updated = ns; updatedWith = { patch, expectedRevision }; },
  };
  const { handler } = makeHandler({
    statePath: path.join(tmpDir(), 'pools.json'),
    getService: (n) => (n === 'settings' ? settings : undefined),
  });
  const { status, json } = await call(handler, {
    method: 'allowedModels.set',
    params: { allowedModels: [{ provider: 'zai-coding-cn', model: 'glm-5' }, { provider: 'deepseek', model: 'deepseek-chat' }], enabled: true, revision: 9 },
  });
  assert.equal(status, 200);
  assert.equal(json.data.written, true);
  assert.equal(updated, SUBAGENT_MODEL_SELECTION_NS, '写回 subagent-model-selection-settings 命名空间');
  assert.deepEqual(updatedWith.patch.allowedModels, [{ provider: 'zai-coding-cn', model: 'glm-5' }, { provider: 'deepseek', model: 'deepseek-chat' }]);
  assert.equal(updatedWith.patch.enabled, true, '写回带 enabled，宿主 current() 才消费');
  assert.equal(updatedWith.expectedRevision, 9, '回传宿主 revision（expectedRevision）');
  assert.equal(json.data.revision, 10, '写后 describe 读新 revision');
});

test('allowedModels.set：空列表跳过 settings.update，返回 empty-pool-not-synced；池态文件照常保存', async () => {
  const dir = tmpDir();
  let updateCalls = 0;
  const settings = {
    writable: true,
    describe: () => [{ ns: SUBAGENT_MODEL_SELECTION_NS, revision: 5, value: { enabled: true, allowedModels: [{ provider: 'p1', model: 'm1' }] } }],
    async update() { updateCalls += 1; },
  };
  const modelPoolStatePath = path.join(dir, 'model-pool.json');
  const { handler } = makeHandler({
    statePath: path.join(dir, 'pools.json'),
    modelPoolStatePath,
    getService: (n) => (n === 'settings' ? settings : undefined),
  });
  const mpSet = await call(handler, {
    method: 'modelPool.set',
    params: { apiSwitches: [], pools: { logic: [], normal: [], multimodal: [] } },
  });
  assert.equal(mpSet.status, 200, '空普通池时模型池状态文件照常保存');
  const { status, json } = await call(handler, {
    method: 'allowedModels.set',
    params: { allowedModels: [], enabled: true, revision: 5 },
  });
  assert.equal(status, 200);
  assert.equal(updateCalls, 0, '空列表不得调用 settings.update（避免写空 allowedModels 影响宿主新建会话）');
  assert.equal(json.data.written, false);
  assert.equal(json.data.reason, 'empty-pool-not-synced');
  assert.equal(json.data.message, '普通列表为空，未同步到宿主');
  const onDisk = JSON.parse(nodeFs.readFileSync(modelPoolStatePath, 'utf8'));
  assert.deepEqual(onDisk.modelPool.pools.normal, [], '模型池磁盘状态文件照常保存为空普通池');
});

test('allowedModels.set：非空列表照常调 settings.update 写回宿主（不回归）', async () => {
  let updateCalls = 0;
  let lastPatch = null;
  const settings = {
    writable: true,
    describe: () => [{ ns: SUBAGENT_MODEL_SELECTION_NS, revision: 12, value: { enabled: true, allowedModels: [{ provider: 'p1', model: 'm1' }] } }],
    async update(ns, patch) { updateCalls += 1; lastPatch = { ns, patch }; },
  };
  const { handler } = makeHandler({
    statePath: path.join(tmpDir(), 'pools.json'),
    getService: (n) => (n === 'settings' ? settings : undefined),
  });
  const { status, json } = await call(handler, {
    method: 'allowedModels.set',
    params: { allowedModels: [{ provider: 'p1', model: 'm1' }], enabled: true, revision: 11 },
  });
  assert.equal(status, 200);
  assert.equal(updateCalls, 1, '非空列表正常调用一次 settings.update');
  assert.equal(json.data.written, true);
  assert.deepEqual(lastPatch, { ns: SUBAGENT_MODEL_SELECTION_NS, patch: { enabled: true, allowedModels: [{ provider: 'p1', model: 'm1' }] } });
});

test('allowedModels.set：settings 缺席 → 如实降级 written:false（200，不静默假同步）', async () => {
  const { handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json') });
  const { status, json } = await call(handler, {
    method: 'allowedModels.set',
    params: { allowedModels: [{ provider: 'a', model: 'm' }] },
  });
  assert.equal(status, 200, '业务降级不是请求非法，200 携带降级语义');
  assert.equal(json.data.written, false);
  assert.equal(json.data.reason, 'settings-service-unavailable');
  assert.match(json.data.message, /仅本插件存储|手动同步/);
});

test('allowedModels.set：settings.update 拒绝（抛错）→ written:false 带 code；非法列表 → 400', async () => {
  const settings = {
    describe: () => [],
    async update() { const e = new Error('stale editor'); e.code = 'SETTINGS_CONFLICT'; throw e; },
  };
  const { handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json'), getService: (n) => (n === 'settings' ? settings : undefined) });
  const rejected = await call(handler, { method: 'allowedModels.set', params: { allowedModels: [{ provider: 'a', model: 'm' }] } });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.json.data.written, false);
  assert.equal(rejected.json.data.reason, 'settings-write-rejected');
  assert.equal(rejected.json.data.code, 'SETTINGS_CONFLICT');
  const badShape = await call(handler, { method: 'allowedModels.set', params: { allowedModels: 'nope' } });
  assert.equal(badShape.status, 400);
  const badRow = await call(handler, { method: 'allowedModels.set', params: { allowedModels: [{ provider: 'a' }] } });
  assert.equal(badRow.status, 400);
  const dup = await call(handler, { method: 'allowedModels.set', params: { allowedModels: [{ provider: 'a', model: 'm' }, { provider: 'a', model: 'm' }] } });
  assert.equal(dup.status, 400);
});

test('杀开关覆盖新法：modelPool.get/set、allowedModels.get/set 停用态照常 200 可读写（定调）＋killswitch 状态如实', async () => {
  const dir = tmpDir();
  const modelPoolStatePath = path.join(dir, 'model-pool.json');
  const { handler } = makeHandler({ env: { API_MASTER_DISABLE: '1' }, statePath: path.join(dir, 'pools.json'), modelPoolStatePath });
  const mpGet = await call(handler, { method: 'modelPool.get', params: {} });
  assert.equal(mpGet.status, 200, 'modelPool.get 停用态 200');
  const mpSet = await call(handler, { method: 'modelPool.set', params: modelPoolPayload() });
  assert.equal(mpSet.status, 200, 'modelPool.set 停用态照常写');
  const amGet = await call(handler, { method: 'allowedModels.get', params: {} });
  assert.equal(amGet.status, 200, 'allowedModels.get 停用态 200');
  const amSet = await call(handler, { method: 'allowedModels.set', params: { allowedModels: [{ provider: 'a', model: 'm' }] } });
  assert.equal(amSet.status, 200, 'allowedModels.set 停用态照常写');
  const ks = await call(handler, { method: 'killswitch.get' });
  assert.equal(ks.json.data.disabled, true, '钩子停用态由 killswitch.get 如实反映（拦截由 hook-core 侧既有用例覆盖）');
});

test('normalizeConfig：modelPoolStatePath 默认随 DSH_HOME 落新位置、自定义归一；DEFAULT_MODEL_POOL_PATH 导出为旧名静态常量', () => {
  // 隔离：注入双 tmp env（理由同上一用例：缺省分支对真实家目录 existsSync）。
  const newHome = tmpDir();
  const legacyHome = tmpDir();
  const config = normalizeConfig({ env: { DSH_HOME: newHome, API_MASTER_LEGACY_HOME: legacyHome } });
  // 回归捕捉点：缺省若仍为 DEFAULT_MODEL_POOL_PATH（~ 硬编码旧名）→ 等式不成立 → 红
  assert.equal(config.modelPoolStatePath, path.join(newHome, 'data', 'plugins', 'api-master', 'api-master-model-pools.json'));
  assert.notEqual(config.modelPoolStatePath, DEFAULT_MODEL_POOL_PATH, '缺省不再是旧版家目录根文件');
  assert.equal(config.presetTaskMapStatePath, path.join(newHome, 'data', 'plugins', 'api-master', 'api-master-preset-task-map.json'));
  assert.match(config.profileYmlPath, /cordis\.patch\.yml$/, 'profileYmlPath 默认解析到 cordis.patch.yml');
  const custom = normalizeConfig({ env: { DSH_HOME: newHome, API_MASTER_LEGACY_HOME: legacyHome }, modelPoolStatePath: '  C:/x/mp.json  ', profileYmlPath: 'C:/y/cordis.patch.yml' });
  assert.equal(custom.modelPoolStatePath, path.resolve('C:/x/mp.json'));
  assert.equal(custom.profileYmlPath, path.resolve('C:/y/cordis.patch.yml'));
  // DEFAULT_* 三常量保持旧文件名（静态引用，仅用于旧版迁移识别与文档说明）
  assert.equal(DEFAULT_MODEL_POOL_PATH, path.join(os.homedir(), '.dsh_rule_api_master_model_pools.json'));
});

/* ---------- ⑨ presets.list（映射页每行一个的登记表数据源；apply 注入的 presetsSource 为 async，见 lib/index.js:575） ---------- */

test('presets.list：presetsSource 为 async（apply 注入形态）→ await 后 source=host；每次调用现读源（不缓存）；trim/去空/去重；对象行透传 id/name/description/broken', async () => {
  // makeHandler 不透传 presetsSource，这里直接造 handler 以注入 async 源（createApiHandler 参数，apply 侧同形态）
  const store = createPoolStore({ statePath: path.join(tmpDir(), 'pools2.json') });
  const gate = createKillswitch({ env: {}, markerPath: path.join(tmpDir(), 'none.marker') });
  const h = createApiHandler({ store, gate, getService: () => null, presetsSource: async () => [' reviewer ', '', 'builder', { id: 'ptc' }, { name: 'standard' }, 'builder'] });
  const { status, json } = await call(h, { method: 'presets.list', params: {} });
  assert.equal(status, 200);
  assert.equal(json.ok, true, '未 await 时 async 源会拿到 Promise → 恒 unavailable；本断言守住 await');
  assert.deepEqual(json.data, { source: 'host', presets: [
    { id: 'reviewer', kind: 'logic', source: 'default', defaultKind: 'logic' },
    { id: 'builder', kind: 'normal', source: 'default', defaultKind: 'normal' },
    { id: 'ptc', kind: 'normal', source: 'default', defaultKind: 'normal' },
    { id: 'standard', kind: 'normal', source: 'default', defaultKind: 'normal' },
  ] }, 'trim、去空、去重；对象行取 id ?? name；每行恒带 kind/source/defaultKind（按特征词现算，reviewer → 逻辑型）');
  // 元数据透传：name/description/broken
  const h2 = createApiHandler({ store, gate, getService: () => null, presetsSource: async () => [
    { id: ' expert-team-reviewer ', name: ' 审查员 ', description: '代码审查', order: 5, broken: 'persona: missing', extra: 'dropped' },
    { id: 'ok' },
  ] });
  const r2 = await call(h2, { method: 'presets.list', params: {} });
  assert.deepEqual(r2.json.data.presets, [
    { id: 'expert-team-reviewer', name: '审查员', description: '代码审查', broken: 'persona: missing', kind: 'logic', source: 'default', defaultKind: 'logic' },
    { id: 'ok', kind: 'normal', source: 'default', defaultKind: 'normal' },
  ], 'name/description/broken 透传（trim）；order/未知字段不带；broken 的照列；description 不参与默认判定');
  // 每次现读源：源变化后下一次调用即反映（插件不缓存名单）
  let roster = ['a'];
  const h3 = createApiHandler({ store, gate, getService: () => null, presetsSource: async () => roster });
  assert.deepEqual((await call(h3, { method: 'presets.list', params: {} })).json.data.presets, [{ id: 'a', kind: 'normal', source: 'default', defaultKind: 'normal' }]);
  roster = ['a', 'b-new', 'qa-bot'];
  assert.deepEqual((await call(h3, { method: 'presets.list', params: {} })).json.data.presets.map((p) => [p.id, p.kind]), [['a', 'normal'], ['b-new', 'normal'], ['qa-bot', 'logic']], '注册表新增的预设下次调用即出现（自带默认类型）');
});

test('presets.list × presetTaskMap：行完备（N 个在册 N 行）、路由与显示同一个默认来源；用户改过的行 kind 用用户值、source=user，且默认不落盘', async () => {
  const store = createPoolStore({ statePath: path.join(tmpDir(), 'pools-rows.json') });
  const gate = createKillswitch({ env: {}, markerPath: path.join(tmpDir(), 'none.marker') });
  const mapPath = path.join(tmpDir(), 'user-preset-rows.json');
  const presetTaskMapStore = createPresetTaskMapStore({ statePath: mapPath });
  const roster = [
    { id: 'cc-agent/code-modernization:test-engineer', name: '测试工程师' },
    { id: 'vision-reader', name: '识图助手', description: '审查代码并产出多模态报告' },
    { id: 'expert-team-pm' }, { id: 'prompt-manager' }, { id: 'Zeta' }, { id: 'broken-one', broken: 'persona: missing' },
  ];
  const h = createApiHandler({ store, gate, presetTaskMapStore, getService: () => null, presetsSource: async () => roster });
  // 没改过：数据文件不存在（默认不落盘）
  assert.equal(nodeFs.existsSync(mapPath), false, '全新状态：没有数据文件');
  const r1 = await call(h, { method: 'presets.list', params: {} });
  const rows = r1.json.data.presets;
  assert.equal(rows.length, roster.length, 'N 个在册预设 → N 行（broken 的也照列）');
  assert.deepEqual(rows.map((p) => [p.id, p.kind, p.source, p.defaultKind]), [
    ['cc-agent/code-modernization:test-engineer', 'logic', 'default', 'logic'],
    ['vision-reader', 'multimodal', 'default', 'multimodal'],
    ['expert-team-pm', 'logic', 'default', 'logic'],
    ['prompt-manager', 'normal', 'default', 'normal'],
    ['Zeta', 'normal', 'default', 'normal'],
    ['broken-one', 'normal', 'default', 'normal'],
  ], '默认类型＝defaultPresetTaskKind 同一函数对同一预设的输出（显示名「识图助手」命中多模态；描述里的「审查/多模态」不参与；prompt-manager 认不出落普通）');
  for (const p of roster) assert.equal(rows.find((x) => x.id === p.id).defaultKind, defaultPresetTaskKind(p), `${p.id}：面板默认＝纯函数现算`);
  assert.equal(nodeFs.existsSync(mapPath), false, '读 presets.list 不落盘');
  // 用户改两行：vision-reader → 普通（≠默认，入文件）；Zeta → 普通（＝默认，不入文件）
  const r2 = await call(h, { method: 'presetTaskMap.set', params: { map: { 'vision-reader': 'normal' } } });
  assert.equal(r2.status, 200, JSON.stringify(r2.json));
  assert.deepEqual(JSON.parse(nodeFs.readFileSync(mapPath, 'utf8')).presetTaskMap, { 'vision-reader': 'normal' }, '文件里只有用户改过的这一个键');
  const r3 = await call(h, { method: 'presets.list', params: {} });
  const after = r3.json.data.presets;
  assert.deepEqual(after.map((p) => [p.id, p.kind, p.source]), [
    ['cc-agent/code-modernization:test-engineer', 'logic', 'default'],
    ['vision-reader', 'normal', 'user'],
    ['expert-team-pm', 'logic', 'default'],
    ['prompt-manager', 'normal', 'default'],
    ['Zeta', 'normal', 'default'],
    ['broken-one', 'normal', 'default'],
  ], '改过的一行 kind＝用户值、source=user；其余仍是现算默认');
  // 路由同源：路由查表（用户数据 > 现算默认 > normal）与面板对同一预设给出同一类型
  const { taskKindOf } = await import('../lib/adapter/api-pool.mjs');
  const userMap = presetTaskMapStore.get();
  const presetDefaults = presetDefaultsOf(roster);
  assert.deepEqual(after.map((p) => p.kind), roster.map((p) => taskKindOf({ payload: {}, identityKey: p.id, presetTaskMap: userMap, presetDefaults })), '面板 kind ＝ 路由 taskKindOf 的结果，逐行相等');
  assert.equal(taskKindOf({ payload: {}, identityKey: 'vision-reader', presetTaskMap: userMap, presetDefaults }), 'normal', '用户数据压过默认');
  assert.equal(taskKindOf({ payload: {}, identityKey: 'expert-team-pm', presetTaskMap: userMap, presetDefaults }), 'logic', '无用户数据 → 现算默认');
  assert.equal(taskKindOf({ payload: {}, identityKey: 'prompt-manager', presetTaskMap: userMap, presetDefaults }), 'normal', '认不出 → 普通');
});

test('规范默认·expert-team：在册 expert-team → kind logic / source default / defaultKind logic（路由同源）；用户改 normal → kind normal / source user；改回 logic 即回默认（键移除）', async () => {
  const store = createPoolStore({ statePath: path.join(tmpDir(), 'pools-et.json') });
  const gate = createKillswitch({ env: {}, markerPath: path.join(tmpDir(), 'none.marker') });
  const mapPath = path.join(tmpDir(), 'user-preset-et.json');
  const presetTaskMapStore = createPresetTaskMapStore({ statePath: mapPath });
  const roster = ['expert-team', 'expert-team-backend', 'expert-team-pm', 'expert-team-reviewer'];
  const h = createApiHandler({ store, gate, presetTaskMapStore, getService: () => null, presetsSource: async () => roster });
  const { taskKindOf } = await import('../lib/adapter/api-pool.mjs');
  // ① 没改过：expert-team 本体＝规范默认逻辑型（不是词表命中），backend 普通，pm/reviewer 按特征词逻辑型
  const r1 = await call(h, { method: 'presets.list', params: {} });
  assert.deepEqual(r1.json.data.presets.map((p) => [p.id, p.kind, p.source, p.defaultKind]), [
    ['expert-team', 'logic', 'default', 'logic'],
    ['expert-team-backend', 'normal', 'default', 'normal'],
    ['expert-team-pm', 'logic', 'default', 'logic'],
    ['expert-team-reviewer', 'logic', 'default', 'logic'],
  ], '在册 expert-team 本体 kind logic、source default、defaultKind logic；expert-team-* 角色名按特征词（backend 普通）');
  assert.equal(nodeFs.existsSync(mapPath), false, '默认不落盘（expert-team 的 logic 是现算，不进文件）');
  const defaults = presetDefaultsOf(roster);
  assert.deepEqual(defaults, { 'expert-team': 'logic', 'expert-team-pm': 'logic', 'expert-team-reviewer': 'logic' }, '默认表含 expert-team，不含 backend');
  assert.deepEqual(r1.json.data.presets.map((p) => p.kind), roster.map((id) => taskKindOf({ payload: {}, identityKey: id, presetTaskMap: {}, presetDefaults: defaults })), '路由 taskKindOf 与面板逐行相等（含 expert-team → logic）');
  // ② 用户把 expert-team 改成普通：kind normal、source user，文件里只有这一个键
  const r2 = await call(h, { method: 'presetTaskMap.set', params: { map: { 'expert-team': 'normal' } } });
  assert.equal(r2.status, 200, JSON.stringify(r2.json));
  assert.deepEqual(JSON.parse(nodeFs.readFileSync(mapPath, 'utf8')).presetTaskMap, { 'expert-team': 'normal' }, '用户覆盖落盘（唯一键）');
  const r3 = await call(h, { method: 'presets.list', params: {} });
  assert.deepEqual(r3.json.data.presets.map((p) => [p.id, p.kind, p.source, p.defaultKind])[0], ['expert-team', 'normal', 'user', 'logic'], '用户改 normal → kind normal、source user，defaultKind 仍是 logic');
  const userMap = presetTaskMapStore.get();
  assert.equal(taskKindOf({ payload: {}, identityKey: 'expert-team', presetTaskMap: userMap, presetDefaults: defaults }), 'normal', '路由同源：用户数据压过规范默认');
  // ③ 改回默认（logic）：面板把与默认相等的值视为「撤销改动」→ 该键从 map 移除；整表写回 {} 后文件里无此键、回到 kind logic / source default
  const r4 = await call(h, { method: 'presetTaskMap.set', params: { map: {} } });
  assert.equal(r4.status, 200, JSON.stringify(r4.json));
  assert.deepEqual(JSON.parse(nodeFs.readFileSync(mapPath, 'utf8')).presetTaskMap, {}, '改回默认后键移除，文件为空表');
  const r5 = await call(h, { method: 'presets.list', params: {} });
  assert.deepEqual(r5.json.data.presets.map((p) => [p.id, p.kind, p.source])[0], ['expert-team', 'logic', 'default'], '回到规范默认 logic / source default');
  assert.equal(taskKindOf({ payload: {}, identityKey: 'expert-team', presetTaskMap: presetTaskMapStore.get(), presetDefaults: defaults }), 'logic', '路由同源：回到规范默认逻辑型');
  // ④ 用户显式写回与默认相同的 logic 也照存（是否等于默认由前端判定要不要移除，服务端只存用户写的）
  const r6 = await call(h, { method: 'presetTaskMap.set', params: { map: { 'expert-team': 'logic' } } });
  assert.equal(r6.status, 200);
  const r7 = await call(h, { method: 'presets.list', params: {} });
  assert.deepEqual(r7.json.data.presets.map((p) => [p.id, p.kind, p.source, p.defaultKind])[0], ['expert-team', 'logic', 'user', 'logic'], '文件里有键即 source user（前端改回默认时会移除键，不会写出这条）');
});

test('presetTaskMap.set：拒绝登记表里没有的新键（400 不落盘，错误讲明出路）；文件里已有的旧键允许保留与删除；登记表读不到时只放行已有键', async () => {
  const store = createPoolStore({ statePath: path.join(tmpDir(), 'pools-reject.json') });
  const gate = createKillswitch({ env: {}, markerPath: path.join(tmpDir(), 'none.marker') });
  const mapPath = path.join(tmpDir(), 'user-preset-reject.json');
  const presetTaskMapStore = createPresetTaskMapStore({ statePath: mapPath });
  let roster = ['reviewer', 'builder'];
  const h = createApiHandler({ store, gate, presetTaskMapStore, getService: () => null, presetsSource: async () => roster });
  // 新键（登记表里没有、文件里也没有）→ 400，不落盘
  const r1 = await call(h, { method: 'presetTaskMap.set', params: { map: { 'ghost-preset': 'logic' } } });
  assert.equal(r1.status, 400, '未登记的新键被拒');
  assert.match(r1.json.error, /not registered with the host: ghost-preset/, '错误点名被拒的键');
  assert.match(r1.json.error, /change an existing row instead of adding one/, '带一步可达的正确路径');
  assert.equal(nodeFs.existsSync(mapPath), false, '被拒不落盘');
  // 在册键放行
  const r2 = await call(h, { method: 'presetTaskMap.set', params: { map: { reviewer: 'multimodal' } } });
  assert.equal(r2.status, 200, JSON.stringify(r2.json));
  // 该键后来被卸载（不在登记表）：文件里已有 → 保留放行；可以删（整表写回不含它）
  roster = ['builder'];
  const r3 = await call(h, { method: 'presetTaskMap.set', params: { map: { reviewer: 'multimodal', builder: 'logic' } } });
  assert.equal(r3.status, 200, '文件里已有的旧键（预设已卸载）允许保留');
  assert.deepEqual(JSON.parse(nodeFs.readFileSync(mapPath, 'utf8')).presetTaskMap, { reviewer: 'multimodal', builder: 'logic' });
  const r4 = await call(h, { method: 'presetTaskMap.set', params: { map: { builder: 'logic' } } });
  assert.equal(r4.status, 200, '旧键可删');
  assert.deepEqual(JSON.parse(nodeFs.readFileSync(mapPath, 'utf8')).presetTaskMap, { builder: 'logic' }, '删后文件里无此键');
  // 登记表读不到：只放行文件里已有的键
  const absent = createApiHandler({ store, gate, presetTaskMapStore, getService: () => null, presetsSource: async () => undefined });
  const r5 = await call(absent, { method: 'presetTaskMap.set', params: { map: { builder: 'logic', 'brand-new': 'logic' } } });
  assert.equal(r5.status, 400, '登记表读不到时新键同样被拒');
  const r6 = await call(absent, { method: 'presetTaskMap.set', params: { map: { builder: 'normal' } } });
  assert.equal(r6.status, 200, '已有键照常可改');
  assert.deepEqual(JSON.parse(nodeFs.readFileSync(mapPath, 'utf8')).presetTaskMap, { builder: 'normal' });
});

test('presets.list：服务缺席（presetsSource 返回 undefined）或抛错 → source=unavailable，不 500', async () => {
  const store = createPoolStore({ statePath: path.join(tmpDir(), 'pools3.json') });
  const gate = createKillswitch({ env: {}, markerPath: path.join(tmpDir(), 'none.marker') });
  const absent = createApiHandler({ store, gate, getService: () => null, presetsSource: async () => undefined });
  const r1 = await call(absent, { method: 'presets.list', params: {} });
  assert.equal(r1.status, 200);
  assert.deepEqual(r1.json.data, { source: 'unavailable', presets: [] }, '服务缺席 → 前端回落文本输入');
  const throws = createApiHandler({ store, gate, getService: () => null, presetsSource: async () => { throw new Error('boom'); } });
  const r2 = await call(throws, { method: 'presets.list', params: {} });
  assert.equal(r2.status, 200);
  assert.deepEqual(r2.json.data, { source: 'unavailable', presets: [] }, '源抛错 → 吞成 unavailable，不 500');
  const none = createApiHandler({ store, gate, getService: () => null });
  const r3 = await call(none, { method: 'presets.list', params: {} });
  assert.deepEqual(r3.json.data, { source: 'unavailable', presets: [] }, '未注入源 → unavailable');
});

/* ---------- ⑩ 模型库跟随（约定「系统模型库变化后模型池第一时间获悉并跟随」） ---------- */

/** 可变的 llm/credentials mock：`setModels(id, models)` 改清单，模拟 yml 加/删模型后宿主 listModels 的返回变化。
 *  口径照既有用例（:141-142 / :167）：listProviders 同步返回；listModels async 返回 [{provider, id, name}]。 */
function makeMutableLlm(initial) {
  const byProvider = new Map(initial.map((p) => [p.id, [...p.models]]));
  const llm = {
    listProviders: () => [...byProvider.keys()].map((id) => ({ id, name: id.toUpperCase() })),
    listModels: async (providerId) => [...(byProvider.get(providerId) ?? [])].map((id) => ({ provider: providerId, id, name: id })),
    setModels(providerId, models) { byProvider.set(providerId, [...models]); },
    listConfigurableProviders: () => [],
  };
  const credentials = { describe: async () => ({ configured: true }) };
  const getService = (n) => (n === 'llm' ? llm : n === 'credentials' ? credentials : undefined);
  return { llm, getService };
}

test('config.version：返回 {version, bumpedAt, lastSource}，与 config-signal 模块读数一致；停用态照常 200', async () => {
  resetConfigSignalForTest();
  const { handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json') });
  const r0 = await call(handler, { method: 'config.version', params: {} });
  assert.equal(r0.status, 200);
  assert.deepEqual(r0.json.data, { version: 0, bumpedAt: null, lastSource: null }, '从未 bump：version 0、bumpedAt/lastSource null');
  bumpConfig('adapters-updated');
  const r1 = await call(handler, { method: 'config.version', params: {} });
  assert.equal(r1.json.data.version, 1, 'bump 后 version +1');
  assert.equal(r1.json.data.lastSource, 'adapters-updated');
  assert.equal(r1.json.data.bumpedAt, configBumpedAt(), 'bumpedAt 与模块读数一致');
  assert.equal(typeof r1.json.data.bumpedAt, 'string');
  resetConfigSignalForTest();
});

test('providers-changed 兜底：两次 providers.list 返回集相同 → version 不变；返回集变化（加/删 model）→ version +1 且 lastSource=providers-changed；再相同 → 不变', async () => {
  resetConfigSignalForTest();
  // 修订：未映射 ghost-x（宿主目录非空）→ 收录进返回集——它也是「返回集内容」的一部分，
  // 其目录变化同样该触发 bump（用户路径：设置页新增 provider 即此形态）。
  const box = makeMutableLlm([{ id: 'p1', models: ['m1'] }, { id: 'ghost-x', models: ['g1'] }]);
  const { handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json'), getService: box.getService, credentialRefs: { p1: { kind: 'api-key', ref: 'P1_KEY' } } });
  const v0 = configVersionNow();
  const first = await call(handler, { method: 'providers.list', params: {} });
  // 回归捕捉点（实测缺陷 ）：收录闸收回到 旧口径（未映射一律隐藏）→ ghost-x 消失 → 长度变 1 → 红
  assert.deepEqual(first.json.data.map((r) => r.id), ['p1', 'ghost-x'], '首拉：p1（已映射可用）＋ghost-x（未映射目录非空）都在返回集');
  assert.equal(configVersionNow(), v0, '首拉只记基线哈希，不 bump（没有「上次」可比）');
  const second = await call(handler, { method: 'providers.list', params: {} });
  assert.deepEqual(second.json.data, first.json.data);
  assert.equal(configVersionNow(), v0, '同集 → 不 bump');
  box.llm.setModels('p1', ['m1', 'm2']); // yml 加 model（不换路由，adapters-updated 可能不发）
  const third = await call(handler, { method: 'providers.list', params: {} });
  assert.equal(third.json.data[0].models.length, 2, '返回集已含 m2');
  assert.equal(configVersionNow(), v0 + 1, '返回集变化 → bump 一次');
  assert.equal(configBumpSource(), 'providers-changed');
  const fourth = await call(handler, { method: 'providers.list', params: {} });
  assert.equal(configVersionNow(), v0 + 1, '再同集 → 不再 bump');
  box.llm.setModels('p1', []); // 删光 model
  await call(handler, { method: 'providers.list', params: {} });
  assert.equal(configVersionNow(), v0 + 2, '删 model 同样 bump');
  resetConfigSignalForTest();
});

/** 写一份最小可解析的 profile yml（llm-pi-ai 段＋providers.<id>.models）：缩进口径照 readProviderModelsFromYml
 *  的要求（顶层 `- id:` / `providers:` 缩进 4 / provider 名缩进 6 / `models:` 缩进 8 / 模型条目缩进 10）。 */
function writeLlmYml(ymlPath, providers) {
  const lines = ['- id: llm-pi-ai', '  name: "@deepseek-ai/dsh-llm-pi-ai"', '  config:', '    providers:'];
  for (const [pid, models] of Object.entries(providers)) {
    lines.push(`      ${pid}:`, '        apiKeyEnv: SOME_KEY', '        models:');
    for (const m of models) lines.push(`          - id: ${m}`, `            name: ${m}-display`);
  }
  nodeFs.writeFileSync(ymlPath, lines.join('\n') + '\n', 'utf8');
}

test('catalog-changed（实测缺陷后半段「新增模型后所有池都不同步，必须手点刷新」）：改 profile yml 的 models 后**没人调 providers.list**，config.version 自己前进；yml 不动不噪声；删模型同样前进', async () => {
  // 缺陷现场：改 yml 的 models 不触发宿主 llm/adapters-updated，providers.list 返回集哈希又要求「先有人调」才可能变，
  // 于是面板 3s 只读版本号永远读到同一个值（实测 25 秒 / 8 个轮询周期三个池一行没多）。
  // 回归捕捉点：config.version 若不再现算目录指纹（或指纹只哈希数组把对象哈希成常量），v2 仍是 base → 红。
  resetConfigSignalForTest();
  const dir = tmpDir();
  const yml = path.join(dir, 'cordis.patch.yml');
  writeLlmYml(yml, { p1: ['m1'] });
  const box = makeMutableLlm([{ id: 'p1', models: ['m1'] }]);
  const { handler } = makeHandler({ statePath: path.join(dir, 'pools.json'), getService: box.getService, profileYmlPath: yml });
  const versionOf = async () => (await call(handler, { method: 'config.version', params: {} })).json.data;
  const base = configVersionNow();
  const v0 = await versionOf();
  assert.equal(v0.version, base, '首次调用只记指纹基线，不 bump');
  const v1 = await versionOf();
  assert.equal(v1.version, base, 'yml 未变 → 不 bump（不造噪声）');
  // 用户加模型：只改 yml，全程没有任何 providers.list 调用
  writeLlmYml(yml, { p1: ['m1', 'm2'] });
  const v2 = await versionOf();
  assert.equal(v2.version, base + 1, 'yml 加模型 → config.version 自己前进（不依赖有人调 providers.list）');
  assert.equal(v2.lastSource, 'catalog-changed', '来源标签可辨（排障用）');
  const v3 = await versionOf();
  assert.equal(v3.version, base + 1, '同一份 yml → 不再前进');
  // 用户删模型
  writeLlmYml(yml, { p1: ['m1'] });
  const v4b = await versionOf();
  assert.equal(v4b.version, base + 2, 'yml 删模型同样前进');
  // 与内容一致（bump 不是空响）：此刻 providers.list 就是新清单
  const list = await call(handler, { method: 'providers.list', params: {} });
  assert.deepEqual(list.json.data[0].models.map((m) => m.id), ['m1'], 'providers.list 与 yml 一致');
  resetConfigSignalForTest();
});

test('系统库删模型 → 磁盘池死条目自动清洗（约定「宿主删模型→池同步移除」，治本在状态源）：providers.list 检测到目录变化时剔除三池里系统库已无的条目并回写；目录不可得时不动', async () => {
  resetConfigSignalForTest();
  const statePath = path.join(tmpDir(), 'prune-pools.json');
  // 清洗只认宿主清单（providers.list 返回集）。zai/ustc 显式映射 → 在宿主清单里；
  // ghost 未映射且目录空（models: []）→ 不在返回集里，不得参与清洗（收录口径：未映射要有目录才收录，
  // 这里故意给空目录让它留在返回集之外——「provider 缺席清单不参与清洗」的语义由本用例锁住）。
  const box = makeMutableLlm([{ id: 'zai', models: ['glm-4.6v', 'glm-5.3', 'glm-5.4'] }, { id: 'ustc', models: ['v4'] }, { id: 'ghost', models: [] }]);
  const { handler } = makeHandler({
    statePath,
    getService: box.getService,
    credentialRefs: { zai: { kind: 'api-key', ref: 'ZAI_KEY' }, ustc: { kind: 'api-key', ref: 'USTC_KEY' } },
  });
  // 先落一份含 zai 三模型的池（三池都有），作为「用户此前配置」
  const dead = { apiSwitches: [], pools: {
    logic: [{ provider: 'zai', model: 'glm-4.6v' }, { provider: 'zai', model: 'glm-5.3' }, { provider: 'zai', model: 'glm-5.4' }, { provider: 'ustc', model: 'v4' }],
    normal: [{ provider: 'zai', model: 'glm-5.3' }, { provider: 'ustc', model: 'v4' }],
    multimodal: [{ provider: 'zai', model: 'glm-4.6v' }, { provider: 'zai', model: 'glm-5.4' }],
  } };
  const w = await call(handler, { method: 'modelPool.set', params: dead });
  assert.equal(w.json.data.saved, true, '前置：池落盘');
  // 真实场景（宿主重启后系统库已是删过的状态，哈希不变化）：首拉即对账清洗——清洗看状态不看变化事件
  box.llm.setModels('zai', ['glm-5.4']);
  const firstList = await call(handler, { method: 'providers.list', params: {} });
  // 回归捕捉点：ghost 若进返回集（目录非空被收录）→ 本断言红；固件故意给 ghost 空目录（见上）锁定「缺席清单不参与清洗」
  assert.deepEqual(firstList.json.data.map((p) => p.id).sort(), ['ustc', 'zai'], 'ghost（未映射且目录空）不进返回集（也就不参与清洗）');
  let pool = (await call(handler, { method: 'modelPool.get', params: {} })).json.data;
  const keysOf = (k) => pool.pools[k].map((e) => `${e.provider}::${e.model}`);
  assert.deepEqual(keysOf('logic'), ['zai::glm-5.4', 'ustc::v4'], 'logic 池：两条死条目（glm-4.6v/glm-5.3）首拉即清洗，存活条目保序');
  assert.deepEqual(keysOf('normal'), ['ustc::v4'], 'normal 池：死条目清洗');
  assert.deepEqual(keysOf('multimodal'), ['zai::glm-5.4'], 'multimodal 池：死条目清洗');
  // 再拉一次：幂等（无死条目不回写，池不变）
  await call(handler, { method: 'providers.list', params: {} });
  pool = (await call(handler, { method: 'modelPool.get', params: {} })).json.data;
  assert.deepEqual(keysOf('logic'), ['zai::glm-5.4', 'ustc::v4'], '再拉幂等，池稳定');
  // 系统库整体不可得（providers 空）→ 目录不可得，不清洗（防误删）
  const before = (await call(handler, { method: 'modelPool.get', params: {} })).json.data.pools;
  box.llm.listProviders = () => []; // 模拟宿主目录不可得
  await call(handler, { method: 'providers.list', params: {} });
  const after = (await call(handler, { method: 'modelPool.get', params: {} })).json.data.pools;
  assert.deepEqual(after, before, '系统库不可得 → 池原样不动（防误删）');
  resetConfigSignalForTest();
});

test('池读 yml（约定「池读 yml」）：providers.list 的模型目录以 cordis.patch.yml 的 providers.<id>.models 为准；yml 删了的模型即使宿主 listModels 仍返回也不收录；yml 无该 provider 段才回落宿主', async () => {
  resetConfigSignalForTest();
  const dir = tmpDir();
  const yml = path.join(dir, 'cordis.patch.yml');
  const writeYml = (zaiModels) => nodeFs.writeFileSync(yml, [
    '- id: agent-default-model',
    '  name: "@deepseek-ai/dsh-agent-default-model"',
    '- id: llm-pi-ai',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    providers:',
    '      zai-coding-cn:',
    '        models:',
    ...zaiModels.flatMap((m) => [`          - id: ${m.id}`, `            name: ${m.name}`, '            contextWindow: 1000000']),
    '        apiKeyEnv: ZAI_CODING_CN_API_KEY',
    '      ustc:',
    '        apiKeyEnv: USTC_API_KEY',
    '        api: openai-completions',
    '        baseURL: https://api.llm.ustc.edu.cn/',
    '        models:',
    '          - id: deepseek-v4-flash',
    '            name: deepseek-v4-flash',
    '      newprov:',
    '        apiKeyEnv: NEWPROV_API_KEY',
    '- id: subagent',
    '  name: "@deepseek-ai/dsh-subagent"',
    '  config:',
    '    providers:',           // 另一条目的 providers 块——不得被误读
    '      fake:',
    '        models:',
    '          - id: should-not-appear',
    '    maxDepth: 3',
  ].join('\n'), 'utf8');
  // 宿主 listModels 故意「多说」：zai 返回 3 个（含 yml 已删的 glm-5.3-flash），newprov 返回 1 个（yml 无 models 段）
  const hostCatalog = {
    'zai-coding-cn': ['glm-5.4', 'glm-5.3-flash', 'glm-4.6v'],
    'ustc': ['deepseek-v4-flash', 'ghost-model'],
    'newprov': ['host-only-model'],
  };
  const llm = {
    listProviders: () => Object.keys(hostCatalog).map((id) => ({ id, name: id })),
    listModels: async (pid) => (hostCatalog[pid] || []).map((id) => ({ provider: pid, id, name: id.toUpperCase() })),
    listConfigurableProviders: () => [],
  };
  const getService = (n) => (n === 'llm' ? llm : n === 'credentials' ? { describe: async () => ({ configured: true }) } : undefined);
  writeYml([{ id: 'glm-5.4', name: 'GLM-5.4' }]); // 用户在宿主清单删了 glm-5.3-flash 与 glm-4.6v → yml 只剩 glm-5.4
  const { handler } = makeHandler({ statePath: path.join(dir, 'pools.json'), profileYmlPath: yml, getService, credentialRefs: { 'zai-coding-cn': { kind: 'api-key', ref: 'ZAI' }, ustc: { kind: 'api-key', ref: 'U' }, newprov: { kind: 'api-key', ref: 'N' } } });
  const r = await call(handler, { method: 'providers.list', params: {} });
  const byId = Object.fromEntries(r.json.data.map((p) => [p.id, p]));
  assert.deepEqual(byId['zai-coding-cn'].models.map((m) => m.id), ['glm-5.4'], 'zai：只收录 yml 的 glm-5.4——宿主多说的 glm-5.3-flash/glm-4.6v 不收录（用户删了就是删了）');
  assert.equal(byId['zai-coding-cn'].models[0].name, 'GLM-5.4', 'name 取 yml 的 name');
  assert.deepEqual(byId.ustc.models.map((m) => m.id), ['deepseek-v4-flash'], 'ustc：yml 为准，宿主的 ghost-model 不收录');
  assert.deepEqual(byId.newprov.models.map((m) => m.id), ['host-only-model'], 'newprov：yml 无 models 段 → 回落宿主目录');
  // 用户再加一个模型进 yml → 下次拉取即出现
  writeYml([{ id: 'glm-5.4', name: 'GLM-5.4' }, { id: 'glm-5.3', name: 'GLM-5.3' }]);
  const r2 = await call(handler, { method: 'providers.list', params: {} });
  assert.deepEqual(r2.json.data.find((p) => p.id === 'zai-coding-cn').models.map((m) => m.id), ['glm-5.4', 'glm-5.3'], 'yml 加模型 → 即时收录（读的是状态）');
  // 另一条目的 providers 块不被误读
  assert.equal(r.json.data.some((p) => p.id === 'fake'), false, '非 llm-pi-ai 条目的 providers 不读');
  // 源 B（宿主 allowedModels）不得复活 yml 已删的模型（3082 实爆：yml 删 glm-5.3-flash 但宿主策略仍列它）
  const svcB = (n) => (n === 'llm' ? llm : n === 'credentials' ? { describe: async () => ({ configured: true }) } : n === 'subagentModelSelection' ? { current: () => ({ enabled: true, allowedModels: [{ provider: 'zai-coding-cn', model: 'glm-5.3-flash' }, { provider: 'newprov', model: 'from-policy' }] }) } : undefined);
  const hB = makeHandler({ statePath: path.join(dir, 'pools-b.json'), profileYmlPath: yml, getService: svcB, credentialRefs: { 'zai-coding-cn': { kind: 'api-key', ref: 'Z' }, ustc: { kind: 'api-key', ref: 'U' }, newprov: { kind: 'api-key', ref: 'N' } } });
  const rB = (await call(hB.handler, { method: 'providers.list', params: {} })).json.data;
  assert.deepEqual(rB.find((p) => p.id === 'zai-coding-cn').models.map((m) => m.id), ['glm-5.4', 'glm-5.3'], 'zai 目录来自 yml → 源 B 的 glm-5.3-flash 不复活');
  assert.deepEqual(rB.find((p) => p.id === 'newprov').models.map((m) => m.id).sort(), ['from-policy', 'host-only-model'], 'newprov 目录来自宿主 → 源 B 照并（宿主 UI 加的模型进池）');
  resetConfigSignalForTest();
});

test('会话池清洗（实报缺陷「全局和会话两个池都没有跟随同步」）：宿主清单删模型后，全部会话槽位三席位里该 provider::model 键清空；裸 provider 旧行保留；无死键不写', async () => {
  resetConfigSignalForTest();
  const statePath = path.join(tmpDir(), 'prune-session-pools.json');
  // 清洗只认宿主清单（providers.list 返回集）。zai/ustc 显式映射 → 在宿主清单里；ghostv 未映射且目录空
  // （models: []，收录口径下留在返回集之外）→ 不参与清洗。
  const box = makeMutableLlm([{ id: 'zai', models: ['glm-5.4', 'glm-5.3-flash'] }, { id: 'ustc', models: ['v4'] }, { id: 'ghostv', models: [] }]);
  const { handler } = makeHandler({
    statePath,
    getService: box.getService,
    credentialRefs: { zai: { kind: 'api-key', ref: 'ZAI_KEY' }, ustc: { kind: 'api-key', ref: 'USTC_KEY' } },
  });
  // 两个会话槽位：槽一三席位都勾了将删的 zai::glm-5.3-flash ＋ 一个裸 provider 旧行；槽二只 team 席勾了它；槽三干净
  const slot = (apis, useSystem = false) => ({ useSystem, configureTeam: false, configureTask: false, apis });
  const row = (name, main, team, task) => ({ name, main, team, task });
  await call(handler, { method: 'pool.set', params: { sessionId: 'sess-0001-prune', pool: slot([
    row('zai · glm-5.3-flash', 'zai::glm-5.3-flash', 'zai::glm-5.3-flash', 'zai::glm-5.3-flash'),
    row('zai · glm-5.4', 'zai::glm-5.4', '', 'zai::glm-5.4'),
    row('ustc（旧版 provider 级）', 'ustc', 'ustc', ''),
  ]) } });
  await call(handler, { method: 'pool.set', params: { sessionId: 'sess-0002-prune', pool: slot([
    row('zai · glm-5.3-flash', '', 'zai::glm-5.3-flash', ''),
    row('ustc · v4', 'ustc::v4', 'ustc::v4', ''),
  ]) } });
  await call(handler, { method: 'pool.set', params: { sessionId: 'sess-0003-clean', pool: slot([row('ustc · v4', 'ustc::v4', '', '')]) } });
  const baselineList = await call(handler, { method: 'providers.list', params: {} }); // 基线拉取（无死键，不写）
  // 回归捕捉点：ghostv 若进返回集 → 本断言红；固件故意给 ghostv 空目录（见上）锁定「缺席清单不参与清洗」
  assert.deepEqual(baselineList.json.data.map((p) => p.id).sort(), ['ustc', 'zai'], 'ghostv（未映射且目录空）不进返回集（也就不参与清洗）');
  const s1Before = (await call(handler, { method: 'pool.get', params: { sessionId: 'sess-0001-prune' } })).json.data;
  assert.equal(s1Before.apis[0].main, 'zai::glm-5.3-flash', '基线：死键尚在（系统库未变，不动）');
  // 宿主清单删掉 zai 的 glm-5.3-flash
  box.llm.setModels('zai', ['glm-5.4']);
  await call(handler, { method: 'providers.list', params: {} });
  await new Promise((r) => setTimeout(r, 30)); // 会话池 set 是异步
  const s1 = (await call(handler, { method: 'pool.get', params: { sessionId: 'sess-0001-prune' } })).json.data;
  assert.deepEqual([s1.apis[0].main, s1.apis[0].team, s1.apis[0].task], ['', '', ''], '槽一：三席位的死键全部清空');
  assert.deepEqual([s1.apis[1].main, s1.apis[1].task], ['zai::glm-5.4', 'zai::glm-5.4'], '槽一：存活键不动');
  assert.deepEqual([s1.apis[2].main, s1.apis[2].team], ['ustc', 'ustc'], '槽一：裸 provider 旧行保留（provider 仍在目录）');
  const s2 = (await call(handler, { method: 'pool.get', params: { sessionId: 'sess-0002-prune' } })).json.data;
  assert.deepEqual([s2.apis[0].team, s2.apis[1].main], ['', 'ustc::v4'], '槽二：team 席死键清空、存活键不动');
  const s3 = (await call(handler, { method: 'pool.get', params: { sessionId: 'sess-0003-clean' } })).json.data;
  assert.deepEqual(s3.apis, [row('ustc · v4', 'ustc::v4', '', '')], '槽三：无死键槽位原样');
  resetConfigSignalForTest();
});

test('readProviderModelsFromYml：对生产形态 yml 解析 5 家 provider 的 models（含 name）；文件不可读 → 空 Map', async () => {
  const { readProviderModelsFromYml } = await import('../lib/index.js');
  const dir = tmpDir();
  const yml = path.join(dir, 'cordis.patch.yml');
  nodeFs.writeFileSync(yml, [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      zai-coding-cn:',
    '        models:',
    '          - id: glm-5.3-flash',
    '            name: GLM-5.3-Flash',
    '            input:',
    '              - text',
    '          - id: glm-5.4',
    '            name: GLM-5.4',
    '        apiKeyEnv: ZAI_CODING_CN_API_KEY',
    '      ustc:',
    '        apiKeyEnv: USTC_API_KEY',
    '        models:',
    '          - id: deepseek-v4-flash',
    '      nomodels:',
    '        apiKeyEnv: X',
  ].join('\n'), 'utf8');
  const r = readProviderModelsFromYml(yml);
  assert.deepEqual(r.get('zai-coding-cn'), [{ id: 'glm-5.3-flash', name: 'GLM-5.3-Flash' }, { id: 'glm-5.4', name: 'GLM-5.4' }], 'input 子块不干扰、apiKeyEnv 后置不截断');
  assert.deepEqual(r.get('ustc'), [{ id: 'deepseek-v4-flash', name: 'deepseek-v4-flash' }], 'name 缺省取 id');
  assert.deepEqual(r.get('nomodels'), [], '无 models 段 → 空数组（调用方据此回落宿主）');
  assert.equal(readProviderModelsFromYml(path.join(dir, 'nope.yml')).size, 0, '文件不可读 → 空 Map');
});

test('apply：订阅宿主 llm/adapters-updated → 触发即 bumpConfig(adapters-updated)；dispose 反注册（再触发不 bump）；ctx.on 缺席静默跳过不抛', () => {
  resetConfigSignalForTest();
  const listeners = new Map();
  const ctx = {
    on(type, fn) { listeners.set(type, [...(listeners.get(type) ?? []), fn]); return () => { const arr = listeners.get(type) ?? []; const i = arr.indexOf(fn); if (i >= 0) arr.splice(i, 1); }; },
    get: () => undefined,
    effect: (execute) => execute(),
  };
  const dir = tmpDir();
  const handle = apply(ctx, {
    statePath: path.join(dir, 'pools.json'),
    modelPoolStatePath: path.join(dir, 'mp.json'),
    presetTaskMapStatePath: path.join(dir, 'ptm.json'),
    disableMarkerPath: path.join(dir, 'none.marker'),
    env: {},
  });
  const onUpdate = listeners.get('llm/adapters-updated') ?? [];
  assert.equal(onUpdate.length, 1, '恰好一个 llm/adapters-updated 监听');
  const handler0 = onUpdate[0];
  assert.equal(typeof handler0, 'function');
  const v0 = configVersionNow();
  handler0();
  assert.equal(configVersionNow(), v0 + 1, '事件触发 → 版本 +1');
  assert.equal(configBumpSource(), 'adapters-updated');
  handle.dispose();
  assert.equal(listeners.get('llm/adapters-updated')?.length ?? 0, 0, 'dispose 反注册');
  handler0(); // 旧引用再调（模拟事件总线残留）：反注册后宿主不再派发；即便被直接调用，也只是多一次无害 bump（见下一行断言口径）
  assert.equal(configVersionNow(), v0 + 2, '直接调旧 handler 仍 bump（版本号机制幂等无害：等待者按版本比对，前端只多拉一次）——反注册的意义是宿主不再派发，不是让旧函数失效');
  // ctx.on 缺席（裸 ctx）：订阅静默跳过，apply 不抛
  const bare = apply({ get: () => undefined, effect: (execute) => execute() }, {
    statePath: path.join(tmpDir(), 'pools-bare.json'),
    modelPoolStatePath: path.join(tmpDir(), 'mp-bare.json'),
    presetTaskMapStatePath: path.join(tmpDir(), 'ptm-bare.json'),
    disableMarkerPath: path.join(tmpDir(), 'none-bare.marker'),
    env: {},
  });
  assert.equal(typeof bare.dispose, 'function', 'ctx.on 缺席 → apply 照常返回句柄');
  bare.dispose();
  resetConfigSignalForTest();
});

/* ---------- ⑪ 模型库增删改 → LLM 调用相关读取随变（追加·约定「增删改检验 llm 调用时相关信息是否更新」） ----------
 * 三处读取点逐一验证「实时读、不残留旧缓存」：
 *   ① hook-core.mjs:501 maybeWarmModelListings 预热读 llm.listModels(id)——只提前加载不进请求路径；
 *   ② hook-core.mjs:1191 sessionModelCurrentOf 读 agent.model.current()（leader 实时路由）；
 *   ③ lib/index.js collectProviders（池面板数据源）。既有 providers-changed 用例已覆盖③的增/删/同集；
 *      本组补「增/删」的预热行为与「改元数据」方向，并显式断言无残留缓存。
 */

test('模型库增删改·预热（hook-core:501 maybeWarmModelListings）：加 provider → 新 provider 触发预热并读到新模型；删 provider → 不再触发、无残留读取', async () => {
  // mock llm：listProviders/listModels 由可变数组驱动（模拟 yml 增删 provider）
  const Mock = () => {
    const providers = new Map([['p1', ['m1', 'm2']]]);
    const listModelsCalls = [];
    return {
      providers,
      listModelsCalls,
      llm: {
        listProviders: () => [...providers.keys()].map((id) => ({ id })),
        listModels: async (id) => { listModelsCalls.push(id); return (providers.get(id) ?? []).map((m) => ({ id: m })); },
      },
    };
  };
  const box = Mock();
  // 首次：只 p1 → 预热 p1，listModels('p1') 被调
  maybeWarmModelListings({ ctx: { get: (n) => (n === 'llm' ? box.llm : undefined) } });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(box.listModelsCalls, ['p1'], '加 provider 前只预热 p1');
  // 加 provider p3 → 再次预热 → p3 触发，读到 p3 的模型
  box.providers.set('p3', ['m9']);
  maybeWarmModelListings({ ctx: { get: (n) => (n === 'llm' ? box.llm : undefined) } });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(box.listModelsCalls, ['p1', 'p3'], '加 p3 → 预热补触发 p3 并读 p3 模型');
  // 删 provider p3（listProviders 不再含 p3）→ 再次预热 → 不再触发 p3，也不对已删 p3 发残留请求
  box.providers.delete('p3');
  maybeWarmModelListings({ ctx: { get: (n) => (n === 'llm' ? box.llm : undefined) } });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(box.listModelsCalls, ['p1', 'p3'], '删 p3 → 预热不再触发 p3、无残留读取（warmedProviders 残留 p3 键无害：getter 不再遍历它）');
});

test('模型库增删改·leader 实时路由（hook-core:1191 sessionModelCurrentOf）：agent.model.current 从 m1 改 m2 → 连续读取返回新值（不缓存旧路由）', () => {
  // 可变 current：模拟用户在会话级把 model 从 m1 切成 m2（宿主 agents.get(sessionId).model 指向同一对象）
  const sel = { provider: 'deepseek-official', model: 'm1' };
  const reqCtx = {
    identity: { sessionId: 's-lead', kind: 'lead' },
    rt: { ctx: { get: (n) => (n === 'agents' ? { get: () => ({ model: { current: () => sel } }) } : undefined) } },
  };
  const first = sessionModelCurrentOf(reqCtx);
  assert.deepEqual(first, { provider: 'deepseek-official', model: 'm1' }, '初始路由 m1');
  sel.model = 'm2'; // 模型库/会话被改写为 m2
  const second = sessionModelCurrentOf(reqCtx);
  assert.deepEqual(second, { provider: 'deepseek-official', model: 'm2' }, '改 model → 实时读新值，无旧路由缓存残留');
  assert.equal(sel.model, 'm2', '宿主侧对象未被读取污染');
});

test('模型库增删改·池面板数据源（collectProviders）：改 model 元数据（name）→ 返回集含新元数据；再次读取稳定', async () => {
  // 改模型元数据：listModels 返回的 name 变化（宿主 UI 改名）→ collectProviders 反映新 name
  const llm = {
    listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
    listModels: async () => [{ provider: 'deepseek-official', id: 'deepseek-chat', name: 'DeepSeek Chat' }],
    listConfigurableProviders: () => [],
  };
  const credentials = { describe: async () => ({ configured: true }) };
  const col = (l) => collectProviders(l, { credentials, getService: (n) => (n === 'credentials' ? credentials : n === 'llm' ? l : undefined) });
  const r1 = await col(llm);
  assert.equal(r1[0].models[0].name, 'DeepSeek Chat', '初始元数据 name=DeepSeek Chat');
  // 改元数据：宿主把该模型改名 → 下次实时读取新名
  llm.listModels = async () => [{ provider: 'deepseek-official', id: 'deepseek-chat', name: 'DeepSeek Chat 改名' }];
  const r2 = await col(llm);
  assert.equal(r2[0].models[0].name, 'DeepSeek Chat 改名', '改 model 元数据 → 新 name，无旧元数据缓存残留');
  const r3 = await col(llm);
  assert.equal(r3[0].models[0].name, 'DeepSeek Chat 改名', '再次读取仍新值（稳定）');
});

/* ---------- API 最近调用状态红绿灯状态表（约定「内存 Map 足够…重启后未调用显示灰色即未知」） ----------
 * 与 lastFailureByApi（尝试前标注，10 分钟 TTL）并行的第二张内存表：
 * 成功留痕（绿）、失败带脱敏错误（红）、无记录不在表内（前端灰）；不过期、不持久化、上限 API_STATUS_MAX。 */

test('API 状态红绿灯 状态表：失败记 error（含 code/httpStatus/message）；成功记 success 不删（红→绿翻转）；无记录不在表内（前端灰）', () => {
  lastFailureByApi.clear();
  apiStatusByApi.clear();
  recordApiFailure({ provider: 'sx', model: 'm1' }, { code: 'HTTP_500', status: 500, message: 'Rate limit exceeded' });
  const rec = apiStatusRows().find((r) => r.provider === 'sx' && r.model === 'm1');
  assert.ok(rec, '失败后状态表出现该 API');
  assert.equal(rec.lastOutcome, 'error', 'lastOutcome=error（红）');
  assert.equal(typeof rec.at, 'number', 'at=失败时刻（毫秒数）');
  assert.equal(rec.error.code, 'HTTP_500', 'error.code 透传');
  assert.equal(rec.error.httpStatus, 500, 'error.httpStatus 取 failure.status');
  assert.equal(rec.error.message, 'Rate limit exceeded', 'error.message 透传');
  // 红→绿：成功后翻转且记录仍在（与旧 recordApiSuccess「成功即删」的语义差异点，C5 判据）
  const atFailure = rec.at;
  recordApiSuccess({ provider: 'sx', model: 'm1' });
  const rec2 = apiStatusRows().find((r) => r.provider === 'sx' && r.model === 'm1');
  assert.ok(rec2, '成功后记录仍在（不删——绿态留存）');
  assert.equal(rec2.lastOutcome, 'success', '红→绿翻转');
  assert.ok(rec2.at >= atFailure, 'at 刷新为成功时刻');
  assert.equal(rec2.error, undefined, '成功记录不带 error 字段');
  assert.equal(apiStatusRows().some((r) => r.provider === 'never-called'), false, '无记录模型不在表内（前端灰=未知）');
  assert.equal(apiStatusRows().every((r) => typeof r.provider === 'string' && typeof r.model === 'string'), true, '行形状＝{provider, model, lastOutcome, at, error?}');
});

test('API 状态红绿灯 脱敏：错误消息里的 key/token 形态字符串不出现在 apiStatusRows（sk- 系、Bearer、api_key=、长 hex）', () => {
  apiStatusByApi.clear();
  const skPlaceholder = 'sk-PLACEHOLDER-NOT-REAL';
  const bearerPlaceholder = 'Bearer PLACEHOLDER-TOKEN-NOT-REAL';
  const apiKeyPlaceholder = 'api_key=PLACEHOLDER-VALUE';
  const hexPlaceholder = 'a'.repeat(40);
  recordApiFailure({ provider: 'sx-sec', model: 'm' }, {
    code: 'AUTH',
    status: 401,
    message: `Invalid key ${skPlaceholder}; try ${bearerPlaceholder} or ${apiKeyPlaceholder}; hex ${hexPlaceholder}`,
  });
  const rec = apiStatusRows().find((r) => r.provider === 'sx-sec');
  const text = JSON.stringify(rec);
  assert.ok(!text.includes(skPlaceholder), 'sk- 系 key 被脱敏');
  assert.ok(!text.includes(bearerPlaceholder), 'Bearer token 被脱敏');
  assert.ok(!text.includes('PLACEHOLDER-VALUE'), 'api_key= 值被脱敏');
  assert.ok(!text.includes(hexPlaceholder), '长 hex token 被脱敏');
  assert.ok(rec.error.message.includes('[已脱敏]'), '脱敏处以 [已脱敏] 占位（可读）');
  assert.ok(rec.error.message.includes('Invalid key'), '非敏感正文保留');
  // message 为对象形态（部分适配器把解析后的错误体整个放 message）：JSON 串化后照常脱敏，不出 '[object Object]'
  recordApiFailure({ provider: 'sx-obj', model: 'm' }, { code: 'HTTP_500', status: 500, message: { type: 'api_error', detail: 'Upstream exploded; key sk-PLACEHOLDER-OBJ inside' } });
  const recObj = apiStatusRows().find((r) => r.provider === 'sx-obj');
  assert.ok(!recObj.error.message.includes('[object Object]'), '对象 message 不产出 [object Object]');
  assert.ok(recObj.error.message.includes('"type":"api_error"'), '对象 message JSON 串化保留正文');
  assert.ok(!recObj.error.message.includes('sk-PLACEHOLDER-OBJ'), '对象形态同样脱敏');
  // err.message 为对象形态（宿主 aborted finish 的 LlmFailure 实测：message 缺席、err 携带对象）
  recordApiFailure({ provider: 'sx-err-obj', model: 'm' }, { code: 'ABORTED', err: { message: { kind: 'user', detail: 'caller aborted' } } });
  const recErr = apiStatusRows().find((r) => r.provider === 'sx-err-obj');
  assert.ok(!recErr.error.message.includes('[object Object]'), 'err.message 对象同样不出 [object Object]');
  assert.ok(recErr.error.message.includes('"kind":"user"'), 'err.message 对象 JSON 串化保留正文');
  // Error 实例形态：errTextOf 兜底取 .message
  recordApiFailure({ provider: 'sx-throw', model: 'm' }, Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
  const recThrow = apiStatusRows().find((r) => r.provider === 'sx-throw');
  assert.ok(recThrow.error.message.includes('socket hang up'), 'Error 实例 message 经 errTextOf 取出');
  assert.equal(recThrow.error.code, 'ECONNRESET', 'code 透传');
  // 环引用对象形态（宿主 aborted finish 实测含环）：环安全串化不 throw、不出 '[object Object]'
  const circular = { kind: 'user' }; circular.self = circular;
  recordApiFailure({ provider: 'sx-circ', model: 'm' }, { code: 'ABORTED', message: circular });
  const recCirc = apiStatusRows().find((r) => r.provider === 'sx-circ');
  assert.ok(!recCirc.error.message.includes('[object Object]'), '环引用对象不出 [object Object]');
  assert.ok(recCirc.error.message.includes('"kind":"user"') && recCirc.error.message.includes('[Circular]'), '环安全串化保留正文并以 [Circular] 标环');
  // 全部落空（message 为纯空对象）：以 code 占位，红点至少可读出错误类别
  recordApiFailure({ provider: 'sx-empty', model: 'm' }, { code: 'ABORTED', message: {} });
  const recEmpty = apiStatusRows().find((r) => r.provider === 'sx-empty');
  assert.ok(recEmpty.error.message.includes('ABORTED'), '不可读错误体以 code 占位');
  lastFailureByApi.clear();
  apiStatusByApi.clear();
});

test('API 状态红绿灯 上限 1000：超出淘汰最旧（最近使用留存）', () => {
  apiStatusByApi.clear();
  for (let i = 0; i < API_STATUS_MAX + 10; i += 1) recordApiSuccess({ provider: 'cap', model: `m${i}` });
  assert.equal(apiStatusByApi.size, API_STATUS_MAX, '上限=API_STATUS_MAX（1000）');
  assert.equal(apiStatusByApi.has('cap::m0'), false, '最旧被淘汰');
  assert.ok(apiStatusByApi.has(`cap::m${API_STATUS_MAX + 9}`), '最新留存');
});

test('API 状态红绿灯 C10 TTL 不回归：lastFailureNoteOf 超 10 分钟返回空并清标注（既有语义）；状态表同源记录不受 TTL 清除影响（红点不过期）', () => {
  lastFailureByApi.clear();
  apiStatusByApi.clear();
  recordApiFailure({ provider: 'ttl', model: 'm1' }, { code: 'RATE', message: '429' });
  assert.match(lastFailureNoteOf({ provider: 'ttl', model: 'm1' }), /上次失败/, '新鲜失败：标注在');
  const staleAt = Date.now() - (10 * 60 * 1000 + 60_000); // 11 分钟前
  lastFailureByApi.set('ttl::m1', { code: 'RATE', brief: 'RATE 429', at: staleAt });
  assert.equal(lastFailureNoteOf({ provider: 'ttl', model: 'm1' }), '', '超 10 分钟标注返回空（旧语义保留）');
  assert.equal(lastFailureByApi.has('ttl::m1'), false, '过期即清（旧语义）');
  assert.equal(apiStatusByApi.get('ttl::m1')?.lastOutcome, 'error', '状态表不随 TTL 消失（两条读路径分离）');
});

test('API 状态红绿灯 状态变化才 bump：失败首记 bump(api-status)；同错重发不 bump；错误内容变 bump；翻绿 bump；连发成功不 bump', () => {
  lastFailureByApi.clear();
  apiStatusByApi.clear();
  resetConfigSignalForTest();
  const v0 = configVersionNow();
  recordApiFailure({ provider: 'bmp', model: 'm' }, { code: 'X', message: 'boom' });
  assert.equal(configVersionNow(), v0 + 1, '首记失败 → bump');
  assert.equal(configBumpSource(), 'api-status', 'bump 来源=api-status');
  recordApiFailure({ provider: 'bmp', model: 'm' }, { code: 'X', message: 'boom' });
  assert.equal(configVersionNow(), v0 + 1, '同结局同错误 → 不 bump（稳态流量零噪声）');
  recordApiFailure({ provider: 'bmp', model: 'm' }, { code: 'X', message: 'boom 2' });
  assert.equal(configVersionNow(), v0 + 2, '错误内容变化 → bump（tooltip 要更新）');
  recordApiSuccess({ provider: 'bmp', model: 'm' });
  assert.equal(configVersionNow(), v0 + 3, '红→绿翻转 → bump');
  assert.equal(configBumpSource(), 'api-status');
  recordApiSuccess({ provider: 'bmp', model: 'm' });
  assert.equal(configVersionNow(), v0 + 3, '连发成功 → 不 bump');
  resetConfigSignalForTest();
});

test('apiStatus.list 端点：返回状态全表（error 带 error、success 不带）；无记录=缺席（灰）；停用态照常 200', async () => {
  lastFailureByApi.clear();
  apiStatusByApi.clear();
  recordApiFailure({ provider: 'ep', model: 'm1' }, { code: 'HTTP_500', status: 500, message: 'boom' });
  recordApiSuccess({ provider: 'ep', model: 'm2' });
  const { handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json') });
  const r = await call(handler, { method: 'apiStatus.list', params: {} });
  assert.equal(r.status, 200, '正常 200');
  assert.ok(Array.isArray(r.json.data), '返回数组');
  const e1 = r.json.data.find((x) => x.provider === 'ep' && x.model === 'm1');
  const e2 = r.json.data.find((x) => x.provider === 'ep' && x.model === 'm2');
  assert.equal(e1.lastOutcome, 'error', 'error 行');
  assert.equal(e1.error.httpStatus, 500, 'error.httpStatus 透传到端点');
  assert.equal(e2.lastOutcome, 'success', 'success 行');
  assert.equal(e2.error, undefined, 'success 行无 error 字段');
  assert.equal(r.json.data.some((x) => x.provider === 'never-called'), false, '无记录模型缺席（前端灰）');
  lastFailureByApi.clear();
  apiStatusByApi.clear();
});
