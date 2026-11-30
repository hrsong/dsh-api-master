/**
 * tests/api.test.mjs — 服务端 HTTP handler 单测（node 直跑，不启宿主）
 *
 * 覆盖（任务书 §7）：API 分发（未知 method 400、缺参 400、四方法正路）、服务端杀开关
 * （env API_MASTER_DISABLE=1 或标志文件 → 全方法 403 零副作用）。
 * handler 直调（Request 构造），全部用临时目录，不触真实 ~。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import nodeFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createApiHandler, createKillswitch, collectProviders, normalizeConfig, API_PATH, DEFAULT_DISABLE_MARKER } from '../lib/index.js';
import { createPoolStore } from '../lib/pool.mjs';

function tmpDir() {
  return nodeFs.mkdtempSync(path.join(os.tmpdir(), 'api-master-api-'));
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

/** 造 handler + 临时存储。env 默认无杀开关变量。 */
function makeHandler({ env = {}, statePath, markerPath, getService, includeConfigurable = false } = {}) {
  const store = createPoolStore({ statePath });
  const gate = createKillswitch({ env, markerPath });
  const handler = createApiHandler({ store, gate, getService, includeConfigurable });
  return { store, gate, handler };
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

test('pool.get：未配置返回 null；set 后回读一致（plugtest 验收口径同款）', async () => {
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
  assert.equal(disk.pools['session-1111'].apis[0].name, 'opencode-go', '文件内容核对（设计稿 §5 验收）');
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

test('providers.list：默认只返回已注册路由（active），不并入可配置目录（44 个未配置项排除）', async () => {
  const llm = {
    listProviders: () => [{ id: 'p1', name: 'Provider One' }, { id: 'p2', name: 'Provider Two' }],
    listConfigurableProviders: () => [
      { provider: 'p2', displayName: 'Provider Two', settingsNs: 'ns' },
      { provider: 'p3', displayName: 'Dormant Three', settingsNs: 'ns' },
    ],
  };
  const { handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json'), getService: () => llm });
  const { status, json } = await call(handler, { method: 'providers.list', params: {} });
  assert.equal(status, 200);
  assert.deepEqual(json.data, [
    { id: 'p1', name: 'Provider One', active: true, configurable: false },
    { id: 'p2', name: 'Provider Two', active: true, configurable: false },
  ]);
  assert.equal(json.data.length, 2, '未注册（active:false）的 p3 不得出现在面板数据源');
});

test('providers.list：includeConfigurable=true 调试开关才并入可配置目录（去重合并）', async () => {
  const llm = {
    listProviders: () => [{ id: 'p1', name: 'Provider One' }, { id: 'p2', name: 'Provider Two' }],
    listConfigurableProviders: () => [
      { provider: 'p2', displayName: 'Provider Two', settingsNs: 'ns' },
      { provider: 'p3', displayName: 'Dormant Three', settingsNs: 'ns' },
    ],
  };
  const { handler } = makeHandler({ statePath: path.join(tmpDir(), 'pools.json'), getService: () => llm, includeConfigurable: true });
  const { status, json } = await call(handler, { method: 'providers.list', params: {} });
  assert.equal(status, 200);
  assert.deepEqual(json.data, [
    { id: 'p1', name: 'Provider One', active: true, configurable: false },
    { id: 'p2', name: 'Provider Two', active: true, configurable: true },
    { id: 'p3', name: 'Dormant Three', active: false, configurable: true },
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

test('collectProviders：默认只含已注册；includeConfigurable 才含目录；单侧异常不挡另一侧', () => {
  const llm = {
    listProviders: () => { throw new Error('boom'); },
    listConfigurableProviders: () => [{ provider: 'p3', displayName: 'Dormant Three', settingsNs: 'ns' }],
  };
  assert.deepEqual(collectProviders(llm), [], '默认不并入目录：listProviders 失败即空清单');
  assert.deepEqual(
    collectProviders(llm, { includeConfigurable: true }),
    [{ id: 'p3', name: 'Dormant Three', active: false, configurable: true }],
    '调试开关开启后才含目录条目'
  );
});

test('handler 内部异常 → 500 且不外抛（store.set 抛错形态）', async () => {
  const store = createPoolStore({ statePath: path.join(tmpDir(), 'pools.json') });
  store.set = async () => { throw new Error('disk exploded'); };
  const handler = createApiHandler({ store, gate: { isDisabled: () => false } });
  const { status, json } = await call(handler, { method: 'pool.set', params: { sessionId: 's1', pool: samplePool() } });
  assert.equal(status, 500);
  assert.match(json.error, /disk exploded/);
});

/* ---------- ③ 杀开关 ---------- */

test('杀开关 env API_MASTER_DISABLE=1 → 全部方法 403 零副作用（不建存储文件）', async () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'pools.json');
  const { handler } = makeHandler({ env: { API_MASTER_DISABLE: '1' }, statePath });
  for (const method of ['pool.get', 'pool.set', 'providers.list', 'pool.clear']) {
    const params = method === 'pool.set' ? { sessionId: 's1', pool: samplePool() } : { sessionId: 's1' };
    const { status, json } = await call(handler, { method, params });
    assert.equal(status, 403, `${method} 应 403`);
    assert.equal(json.ok, false);
    assert.match(json.error, /disabled/);
  }
  assert.equal(nodeFs.existsSync(statePath), false, '零副作用：无写盘');
  const { handler: normal } = makeHandler({ env: {}, statePath });
  const ok = await call(normal, { method: 'pool.get', params: { sessionId: 's1' } });
  assert.equal(ok.status, 200, '对照：无杀开关时同端点 200');
});

test('杀开关标志文件存在 → 403；删除后恢复 200（fail 面：env 优先）', async () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'pools.json');
  const marker = path.join(dir, 'disabled.marker');
  nodeFs.writeFileSync(marker, '', 'utf8');
  const { handler } = makeHandler({ statePath, markerPath: marker });
  const blocked = await call(handler, { method: 'pool.get', params: { sessionId: 's1' } });
  assert.equal(blocked.status, 403);
  nodeFs.unlinkSync(marker);
  const allowed = await call(handler, { method: 'pool.get', params: { sessionId: 's1' } });
  assert.equal(allowed.status, 200);
});

test('createKillswitch：env 精确 ===1 触发，其它值不触发；默认标志路径形态', () => {
  assert.equal(createKillswitch({ env: { API_MASTER_DISABLE: '1' } }).isDisabled(), true, '字面口径：=1 即停用');
  assert.equal(createKillswitch({ env: { API_MASTER_DISABLE: '' } }).isDisabled(), false, '空白串不触发');
  assert.equal(createKillswitch({ env: { API_MASTER_DISABLE: '0' } }).isDisabled(), false, '非 1 值不停用（与 gate.js:88 精确口径一致）');
  assert.equal(createKillswitch({ env: {}, markerPath: 'Z:/definitely/not/here' }).isDisabled(), false);
  assert.equal(DEFAULT_DISABLE_MARKER, path.join(os.homedir(), '.dsh', 'api-master.disabled'));
});

test('normalizeConfig：statePath/markerPath 归一与默认值；includeConfigurable 默认关闭', () => {
  const config = normalizeConfig({});
  assert.equal(config.statePath, path.join(os.homedir(), '.dsh_rule_api_master_pools.json'));
  assert.equal(config.disableMarkerPath, DEFAULT_DISABLE_MARKER);
  assert.equal(config.includeConfigurable, false, '调试开关默认关闭（只展示已注册 API）');
  const custom = normalizeConfig({ statePath: '  C:/x/p.json  ', disableMarkerPath: 'C:/y/m', includeConfigurable: true });
  assert.equal(custom.statePath, path.resolve('C:/x/p.json'));
  assert.equal(custom.disableMarkerPath, path.resolve('C:/y/m'));
  assert.equal(custom.includeConfigurable, true);
  assert.equal(normalizeConfig({ includeConfigurable: 'yes' }).includeConfigurable, false, '非严格 true 不开启');
});
