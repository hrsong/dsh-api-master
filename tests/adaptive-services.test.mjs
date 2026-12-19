/**
 * tests/adaptive-services.test.mjs — 双底座自适应（1.0.7）回归锁
 *
 * 设计原则：身份解析自适应，不依赖任何包，有就解析，没有就拉到。
 * 本文件把三件事钉住：
 *   ① 恢复态会话头读取的三级探测（inspectSession → observeSession → readSession），
 *      其中「只有 inspectSession」一格用来锁 0.2.2 原路径一字不动；
 *   ② 宿主服务逐个缺席（agents / agentTeams / sessions / sessionQuery / settings / getService 置
 *      undefined 或 {}）时，身份解析、父链解析、allowedModels 读写都不抛且返回合法形状；
 *   ③ agentTeams.tryMembership 是**自适应探测**，不是硬依赖：两版宿主基线都没有该方法
 *      （两版宿主基线源码逐行核对均无该方法），但存在就解析、缺席/抛错就回落会话头。
 *
 * 全部用临时目录与假服务，不触真实 ~/.dsh、不启宿主。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import nodeFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { API_PATH, collectProviders, createApiHandler, createKillswitch } from '../lib/index.js';
import { resolveIdentity, identityOfSession } from '../lib/adapter/hook-core.mjs';
import { resolveParentChain } from '../lib/adapter/active-comm.mjs';
import { headerOfSession, readSessionHeaderWith } from '../lib/adapter/session-header.mjs';
import { createPoolStore } from '../lib/pool.mjs';

const UNAVAILABLE = 'sessionQuery 服务不可得（待重试）';

function tmpDir() {
  return nodeFs.mkdtempSync(path.join(os.tmpdir(), 'api-master-adaptive-'));
}

/* ---------- ① readSessionHeaderWith：三级探测 ---------- */

test('readSessionHeaderWith：只有 inspectSession → 走它，observeSession / readSession 零调用（锁 0.2.2 原路径）', async () => {
  let observeCalls = 0;
  let readCalls = 0;
  let seenCallback = null;
  const svc = {
    inspectSession: async (sessionId, read) => {
      seenCallback = read;
      return read({ header: { id: sessionId, parentSession: 'p-1', origin: 'subagent', delegationDepth: 2, agentPreset: 'expert-team' } });
    },
    observeSession: async () => { observeCalls += 1; return { header: {} }; },
    readSession: async () => { readCalls += 1; return {}; },
  };
  const got = await readSessionHeaderWith(svc, 's-1');
  assert.deepEqual(got, { id: 's-1', parentSession: 'p-1', origin: 'subagent', delegationDepth: 2, agentPreset: 'expert-team' }, '回调形态取 .header，返回统一形状（含创建头预设名 agentPreset）');
  assert.equal(typeof seenCallback, 'function', 'inspectSession 的 read 回调形态不变');
  assert.equal(observeCalls, 0, 'inspectSession 在场时绝不碰 observeSession');
  assert.equal(readCalls, 0, 'inspectSession 在场时绝不碰 readSession');
});

test('readSessionHeaderWith：只有 observeSession → 传 {projectionMode:"none"}、取 lease.header、lease 立即释放', async () => {
  let disposed = 0;
  let seenOptions = null;
  const svc = {
    observeSession: async (sessionId, options) => {
      seenOptions = options;
      return {
        source: 'prepared',
        header: { id: sessionId, parentSession: 'p-2', origin: undefined, delegationDepth: 1 },
        [Symbol.dispose]() { disposed += 1; },
      };
    },
  };
  const got = await readSessionHeaderWith(svc, 's-2');
  assert.deepEqual(got, { id: 's-2', parentSession: 'p-2', origin: undefined, delegationDepth: 1, agentPreset: undefined });
  assert.deepEqual(seenOptions, { projectionMode: 'none' }, '观测不计算投影（0.3.0 observeSession 选项）');
  assert.equal(disposed, 1, 'lease 必须释放（[Symbol.dispose]，0.3.0 preparedLease/live 只有这一个出口）');
});

test('readSessionHeaderWith：只有 readSession → 走它，取 {session: <cloned header>} 形态（0.3.0 字段名是 session）', async () => {
  let seen = null;
  const svc = {
    readSession: async (sessionId) => {
      seen = sessionId;
      return { session: { id: sessionId, parentSession: 'p-3', origin: 'subagent', delegationDepth: 3 }, inheritedEventCount: 0, events: [] };
    },
  };
  const got = await readSessionHeaderWith(svc, 's-3');
  assert.deepEqual(got, { id: 's-3', parentSession: 'p-3', origin: 'subagent', delegationDepth: 3, agentPreset: undefined });
  assert.equal(seen, 's-3');
});

test('readSessionHeaderWith：服务缺席 / 三个方法都没有 → 抛原错误（不静默返回 null，留给调用方重试）', async () => {
  for (const svc of [undefined, null, {}, { listSessions: () => [] }]) {
    await assert.rejects(() => readSessionHeaderWith(svc, 's-x'), (error) => {
      assert.equal(error.message, UNAVAILABLE, '错误文案与 1.0.6 一致（active-comm 按「读不到」降级）');
      return true;
    });
  }
});

test('headerOfSession：无 session / 无 header / 非对象 → null（三分支共用，形状判定不抛）', () => {
  assert.equal(headerOfSession(undefined), null);
  assert.equal(headerOfSession(null), null);
  assert.equal(headerOfSession({}), null);
  assert.equal(headerOfSession({ header: 'x' }), null);
  assert.deepEqual(headerOfSession({ header: { id: 'a' } }), { id: 'a', parentSession: undefined, origin: undefined, delegationDepth: undefined, agentPreset: undefined });
  assert.equal(headerOfSession({ session: { id: 'b', agentPreset: 'pkg/x' } }).agentPreset, 'pkg/x', 'readSession 形态同样带出创建头预设名');
});

/* ---------- ② 身份解析：服务逐个缺席不抛 ---------- */

test('resolveIdentity / identityOfSession：agents/agentTeams/sessions 逐个缺席或空对象 → 不抛，identity 明确 unknown、identityOfSession 明确 null', () => {
  const payload = { sessionId: 's-none' };
  const cases = [
    ['getService 全缺席', undefined],
    ['ctx 为空', {}],
    ['ctx.get 抛错', { get: () => { throw new Error('boom'); } }],
    ['sessions 为 {}（无 list）', { get: (n) => (n === 'sessions' ? {} : undefined) }],
    ['sessions.list 返回非数组', { get: (n) => (n === 'sessions' ? { list: () => null } : undefined) }],
    ['agents/agentTeams 为 {}，sessions 正常', { get: (n) => (n === 'sessions' ? { list: () => [{ id: 's-none', header: { id: 's-none' } }] } : n === 'agents' ? {} : n === 'agentTeams' ? {} : undefined) }],
  ];
  for (const [label, ctx] of cases) {
    const rt = ctx === undefined ? undefined : { ctx };
    const id = resolveIdentity(payload, rt);
    assert.equal(typeof id, 'object', `${label}：resolveIdentity 不抛`);
    assert.ok(['unknown', 'lead', 'subagent'].includes(id.kind), `${label}：kind 在合法集（实际 ${id.kind}）`);
    if (label !== 'agents/agentTeams 为 {}，sessions 正常') {
      assert.equal(id.kind, 'unknown', `${label}：推不出身份即 unknown，不猜 lead`);
    }
    const inferred = identityOfSession('s-none', { agents: undefined, agentTeams: {}, sessions: undefined });
    assert.equal(inferred, null, `${label}：identityOfSession 推不出 → null（不造数）`);
  }
});

test('agentTeams.tryMembership 是自适应探测（甲）：方法不是函数 / 抛错 → 回落会话头判定，不抛；存在且返回值合法 → 正常判 teammate', () => {
  const sessions = { list: () => [{ id: 's-mate', header: { id: 's-mate', delegationDepth: 1 } }] };
  const mkRt = (agentTeams) => ({ ctx: { get: (n) => (n === 'sessions' ? sessions : n === 'agents' ? { get: () => ({ id: 's-mate' }) } : n === 'agentTeams' ? agentTeams : undefined) } });

  const notFunction = resolveIdentity({ sessionId: 's-mate' }, mkRt({ tryMembership: 'nope' }));
  assert.equal(notFunction.kind, 'subagent', 'tryMembership 不是函数 → 按会话头（delegationDepth>0）判 subagent');

  const throws = resolveIdentity({ sessionId: 's-mate' }, mkRt({ tryMembership: () => { throw new Error('team service down'); } }));
  assert.equal(throws.kind, 'subagent', 'tryMembership 抛错 → 同样的会话头判定，不抛');

  const absent = resolveIdentity({ sessionId: 's-mate' }, mkRt(undefined));
  assert.equal(absent.kind, 'subagent', 'agentTeams 服务缺席 → 同样回落');

  const present = resolveIdentity({ sessionId: 's-mate' }, mkRt({ tryMembership: () => ({ role: 'teammate', name: 'expert-team-backend' }) }));
  assert.deepEqual(
    { kind: present.kind, name: present.name },
    { kind: 'teammate', name: 'expert-team-backend' },
    '宿主真有此方法时照常解析（有就解析——守卫不得改成硬调或删掉）',
  );

  const sameSource = identityOfSession('s-mate', { agents: { get: () => ({ id: 's-mate' }) }, agentTeams: { tryMembership: () => { throw new Error('x'); } }, sessions });
  assert.deepEqual(sameSource, { kind: 'subagent', name: '', depth: 1, agentPreset: null }, 'identityOfSession 与 resolveIdentity 同一回落口径');
});

/* ---------- ③ 父链解析：服务缺席不抛 ---------- */

test('resolveParentChain：服务全缺席 / 读头抛错 / 无父提示 → 形状恒定的空结果，不抛', async () => {
  const empty = await resolveParentChain('s-orphan', { liveParentOf: () => null, readSessionHeader: null });
  assert.deepEqual(empty, { parent: null, root: null, rootIsSubagent: null, chain: [], source: null }, '查不到不猜');

  const throwing = await resolveParentChain('s-orphan', { liveParentOf: () => null, readSessionHeader: async () => { throw new Error('sessionQuery 不可得'); } });
  assert.deepEqual(throwing, { parent: null, root: null, rootIsSubagent: null, chain: [], source: null }, '读头抛错按「读不到」处理，退其它来源');

  // 默认 liveParentOf（模块级解析器）在无 ctx 情况下也不抛：等价「宿主服务全缺席」
  const defaulted = await resolveParentChain('s-orphan');
  assert.equal(defaulted.parent, null);
  assert.equal(defaulted.source, null);

  const known = new Map([['s-child', 's-root'], ['s-root', null]]);
  const viaKnown = await resolveParentChain('s-child', { liveParentOf: () => null, readSessionHeader: null, knownParents: known });
  assert.equal(viaKnown.parent, 's-root', '只有残留记录时照常上溯');
  assert.equal(viaKnown.source, 'residual');
  assert.equal(viaKnown.root, 's-root');
});

/* ---------- ④ allowedModels 读写：settings/getService 缺席 → 如实降级 ---------- */

function makeHandler({ statePath, profileYmlPath, getService }) {
  const store = createPoolStore({ statePath });
  const gate = createKillswitch({ env: {}, markerPath: path.join(path.dirname(statePath), 'api-master.disabled') });
  return createApiHandler({ store, gate, getService, profileYmlPath, env: {} });
}

async function call(handler, payload) {
  const response = await handler(new Request('http://x' + API_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }));
  return { status: response.status, json: await response.json() };
}

test('allowedModels.get / set：getService 全缺席（settings 也缺席）→ source:"none" / written:false+reason，形状合法不抛', async () => {
  const dir = tmpDir();
  const emptyYml = path.join(dir, 'cordis.patch.yml');
  nodeFs.writeFileSync(emptyYml, '', 'utf8');
  const handler = makeHandler({ statePath: path.join(dir, 'pools.json'), profileYmlPath: emptyYml, getService: () => undefined });

  const got = await call(handler, { method: 'allowedModels.get', params: {} });
  assert.equal(got.status, 200, '服务缺席不是错误（面板要能显示「未同步」）');
  assert.equal(got.json.data.source, 'none');
  assert.deepEqual(got.json.data.allowedModels, []);
  assert.equal(got.json.data.enabled, false);

  const set = await call(handler, { method: 'allowedModels.set', params: { allowedModels: [{ provider: 'p1', model: 'm1' }] } });
  assert.equal(set.status, 200);
  assert.equal(set.json.data.written, false, '不静默假同步');
  assert.equal(set.json.data.reason, 'settings-service-unavailable');
  assert.equal(typeof set.json.data.message, 'string');
});

test('allowedModels.get：getService 存在但 settings 服务未就位（返回 {}）→ 同样落 source:"none"，不抛', async () => {
  const dir = tmpDir();
  const emptyYml = path.join(dir, 'cordis.patch.yml');
  nodeFs.writeFileSync(emptyYml, '', 'utf8');
  const handler = makeHandler({ statePath: path.join(dir, 'pools.json'), profileYmlPath: emptyYml, getService: () => ({}) });
  const got = await call(handler, { method: 'allowedModels.get', params: {} });
  assert.equal(got.status, 200);
  assert.equal(got.json.data.source, 'none');
  assert.deepEqual(got.json.data.allowedModels, []);
});

/* ---------- ⑤ allowedRoutes 优先探测（0.3.0 更名） ---------- */

test('collectProviders 源 B：subagentModelSelection.allowedRoutes() 返回数组 → 模型并入；返回 undefined（0.3.0 关闭语义）→ 不并入、落 settings', async () => {
  const llm = { listProviders: () => [{ id: 'p-b', name: 'PB' }], listModels: async () => [{ id: 'm-base', name: 'm-base' }] };
  const base = { credentials: undefined, env: {} };

  const enabled = await collectProviders(llm, {
    ...base,
    getService: (n) => (n === 'subagentModelSelection' ? { allowedRoutes: () => [{ provider: 'p-b', model: 'm-extra' }] } : undefined),
  });
  assert.deepEqual(enabled.map((r) => r.models.map((m) => m.id)), [['m-base', 'm-extra']], '0.3.0 allowedRoutes 数组 → 并入源 B 模型');

  let settingsRead = 0;
  const disabled = await collectProviders(llm, {
    ...base,
    getService: (n) => {
      if (n === 'subagentModelSelection') return { allowedRoutes: () => undefined }; // 0.2.2 current() 的 0.3.0 等价：关闭
      if (n === 'settings') { settingsRead += 1; return { describe: () => [] }; }
      return undefined;
    },
  });
  assert.deepEqual(disabled.map((r) => r.models.map((m) => m.id)), [['m-base']], 'undefined 不当作「读不到」，落 settings 同源读');
  assert.equal(settingsRead, 1, '确实落到了 settings 兜底（两版口径一致）');

  const legacy = await collectProviders(llm, {
    ...base,
    getService: (n) => (n === 'subagentModelSelection' ? { current: () => ({ enabled: true, allowedModels: [{ provider: 'p-b', model: 'm-legacy' }] }) } : undefined),
  });
  assert.deepEqual(legacy.map((r) => r.models.map((m) => m.id)), [['m-base', 'm-legacy']], '0.2.2 current() 老路径不回归');
});
