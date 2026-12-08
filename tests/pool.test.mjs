/**
 * tests/pool.test.mjs — 存储层 lib/pool.mjs 单测（node 直跑，不启宿主）
 *
 * 覆盖（任务书 §7）：pool schema 校验（非法拒）、按 sessionId 读写隔离、原子写（模拟
 * rename 失败不损旧文件）、继承语义 resolve（未单独配置→取 main 列）、pool.clear、
 * 内存 map 行为与写互斥合并。全部用 os.tmpdir() 下一次性目录，不触真实 ~。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import nodeFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createPoolStore,
  validatePool,
  resolveEffectiveApis,
  validSessionId,
  DEFAULT_STATE_PATH,
  STATE_FILE_NAME,
  LEGACY_STATE_FILENAME,
  SCHEMA_VERSION,
} from '../lib/pool.mjs';
import { resolveStatePath, targetPath } from '../lib/state-path.mjs';

/** 一次性临时目录。 */
function tmpDir() {
  return nodeFs.mkdtempSync(path.join(os.tmpdir(), 'api-master-pool-'));
}

/** 合法槽位样板。 */
function samplePool(overrides = {}) {
  return {
    useSystem: false,
    configureTeam: true,
    configureTask: false,
    apis: [{ name: 'opencode-go', main: 'opencode-go', team: '', task: '' }],
    ...overrides,
  };
}

/* ---------- ① schema 校验（非法拒） ---------- */

test('validatePool：合法槽位通过（设计稿 §1 schema 形态）', () => {
  const { ok, errors } = validatePool(samplePool());
  assert.equal(ok, true, JSON.stringify(errors));
});

test('validatePool：useSystem/configureTeam/configureTask 非布尔拒', () => {
  for (const key of ['useSystem', 'configureTeam', 'configureTask']) {
    const { ok, errors } = validatePool(samplePool({ [key]: 'yes' }));
    assert.equal(ok, false);
    assert.match(errors.join(';'), new RegExp(`${key} must be a boolean`));
  }
});

test('validatePool：apis 非数组拒；元素非对象拒；name 空/重复拒', () => {
  assert.equal(validatePool(samplePool({ apis: 'nope' })).ok, false);
  assert.equal(validatePool(samplePool({ apis: [null] })).ok, false);
  assert.match(validatePool(samplePool({ apis: [{ name: '  ', main: '', team: '', task: '' }] })).errors.join(';'), /name must be a non-empty string/);
  const dup = validatePool(samplePool({ apis: [
    { name: 'a', main: '', team: '', task: '' },
    { name: 'a', main: '', team: '', task: '' },
  ] }));
  assert.equal(dup.ok, false);
  assert.match(dup.errors.join(';'), /duplicated: a/);
});

test('validatePool：main/team/task 非字符串拒（空串=不勾选合法）', () => {
  const { ok, errors } = validatePool(samplePool({ apis: [{ name: 'a', main: 1, team: '', task: '' }] }));
  assert.equal(ok, false);
  assert.match(errors.join(';'), /apis\[0\]\.main must be a string/);
  const emptyOk = validatePool(samplePool({ apis: [{ name: 'a', main: '', team: '', task: '' }] }));
  assert.equal(emptyOk.ok, true);
});

test('validatePool：勾选键双形态兼容（2026-12-02 粒度改 API）——含 :: 的 provider::model 新键与旧裸 provider 值都过；normalize 原样保留不强转', async () => {
  const mixed = validatePool(samplePool({ apis: [
    { name: 'P One · m1', main: 'p1::m1', team: '', task: 'p1::m1' }, // 新键（API 级）
    { name: 'p-legacy', main: 'p-legacy', team: 'p-legacy', task: '' }, // 旧 provider 级
  ] }));
  assert.equal(mixed.ok, true, '新键与旧值同槽共存均通过');
  const onlyNew = validatePool(samplePool({ apis: [{ name: 'x · y', main: 'x::y', team: '', task: '' }] }));
  assert.equal(onlyNew.ok, true, 'provider::model 新键通过');
  // store.set normalize：行值原样透传（不解析、不改写——兼容解释在匹配层）
  const store = createPoolStore({ statePath: path.join(tmpDir(), 'pools.json'), onDebug: null });
  const saved = await store.set('session-key', samplePool({ apis: [{ name: 'P One · m1', main: 'p1::m1', team: '', task: 'p1::m1' }] }));
  assert.equal(saved.ok, true);
  assert.equal(saved.pool.apis[0].main, 'p1::m1', 'normalize 不改写含 :: 的行值');
  const legacy = await store.set('session-legacy', samplePool({ apis: [{ name: 'p-legacy', main: 'p-legacy', team: '', task: '' }] }));
  assert.equal(legacy.ok, true);
  assert.equal(legacy.pool.apis[0].main, 'p-legacy', 'normalize 不改写旧裸 provider 行值');
});

test('validatePool：pool 非对象拒', () => {
  for (const bad of [null, undefined, 'x', 42, []]) {
    const { ok, errors } = validatePool(bad);
    assert.equal(ok, false);
    assert.match(errors.join(';'), /must be an object/);
  }
});

test('validSessionId：非空字符串通过；空串/null/数字拒（风险 1 防空键污染）', () => {
  assert.equal(validSessionId('sess-a1b2'), true);
  assert.equal(validSessionId(''), false);
  assert.equal(validSessionId('   '), false);
  assert.equal(validSessionId(null), false);
  assert.equal(validSessionId(42), false);
});

/* ---------- ② 按 sessionId 读写隔离 ---------- */

test('按 sessionId 分槽：set/get 隔离，互不串槽（设计稿 §1 键即 sessionId）', async () => {
  const dir = tmpDir();
  const store = createPoolStore({ statePath: path.join(dir, 'pools.json') });
  await store.set('session-1111', samplePool());
  await store.set('session-2222', samplePool({ configureTeam: false, apis: [{ name: 'other-api', main: '', team: '', task: '' }] }));
  const first = store.get('session-1111');
  const second = store.get('session-2222');
  assert.equal(first.apis[0].name, 'opencode-go');
  assert.equal(first.configureTeam, true);
  assert.equal(second.apis[0].name, 'other-api');
  assert.equal(second.configureTeam, false);
  assert.equal(store.get('session-3333'), null, '未配置会话返回 null');
});

test('pool.set 覆盖写：同一 sessionId 整槽替换（幂等，不做字段级 merge）', async () => {
  const dir = tmpDir();
  const store = createPoolStore({ statePath: path.join(dir, 'pools.json') });
  await store.set('session-1111', samplePool());
  await store.set('session-1111', samplePool({ apis: [{ name: 'replaced', main: '', team: '', task: '' }], useSystem: true }));
  const pool = store.get('session-1111');
  assert.equal(pool.apis.length, 1);
  assert.equal(pool.apis[0].name, 'replaced');
  assert.equal(pool.useSystem, true);
  assert.equal(pool.configureTeam, true, '未给字段按样板保留——整槽覆盖以提交体为准');
});

test('pool.set 非法 sessionId / 非法 pool：ok=false 且不落盘', async () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'pools.json');
  const store = createPoolStore({ statePath });
  const badSession = await store.set('', samplePool());
  assert.equal(badSession.ok, false);
  const badPool = await store.set('session-1111', { useSystem: 'x' });
  assert.equal(badPool.ok, false);
  assert.match(badPool.errors.join(';'), /must be a boolean/);
  assert.equal(nodeFs.existsSync(statePath), false, '校验失败不落盘');
});

/* ---------- ③ 原子写 ---------- */

test('原子写：落盘内容为顶层 {version, pools} 且槽位完整', async () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'pools.json');
  const store = createPoolStore({ statePath });
  await store.set('session-1111', samplePool());
  const disk = JSON.parse(nodeFs.readFileSync(statePath, 'utf8'));
  assert.equal(disk.version, SCHEMA_VERSION);
  assert.equal(disk.pools['session-1111'].apis[0].name, 'opencode-go');
  assert.ok(Number.isFinite(disk.pools['session-1111'].updatedAt), 'updatedAt 由服务端盖戳');
});

test('原子写：模拟 rename 失败 → 旧文件原样、临时文件被清理（不损旧文件）', async () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'pools.json');
  // 先写一个旧文件
  nodeFs.writeFileSync(statePath, JSON.stringify({ version: 1, pools: { old: samplePool() } }), 'utf8');
  const before = nodeFs.readFileSync(statePath, 'utf8');
  // fs 替身：写 tmp 成功，rename 抛错
  const failingFs = {
    ...nodeFs,
    renameSync() { throw new Error('EPERM: rename blocked (simulated)'); },
    unlinkSync(file) { nodeFs.unlinkSync(file); },
  };
  const store = createPoolStore({ statePath, fs: failingFs });
  await assert.rejects(() => store.set('session-1111', samplePool()), /rename blocked/);
  const after = nodeFs.readFileSync(statePath, 'utf8');
  assert.equal(after, before, '旧文件逐字节原样');
  const leftovers = nodeFs.readdirSync(dir).filter((f) => f.startsWith('pools.json.tmp-'));
  assert.equal(leftovers.length, 0, '失败的临时文件已清理');
});

test('原子写：内存与盘同步——重启回载（load）恢复槽位；损坏文件按空 map 不崩', async () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'pools.json');
  const first = createPoolStore({ statePath });
  await first.set('session-1111', samplePool());
  const second = createPoolStore({ statePath });
  assert.equal(second.get('session-1111').apis[0].name, 'opencode-go', '新实例回载盘上槽位');
  // 损坏文件：报错回调被调 + 空 map
  const errors = [];
  nodeFs.writeFileSync(statePath, 'NOT JSON {{{', 'utf8');
  const third = createPoolStore({ statePath, onError: (m) => errors.push(m) });
  assert.equal(third.get('session-1111'), null);
  assert.equal(third.load(), 0);
  assert.ok(errors.length >= 1, `load 失败报错日志（不崩）：${errors.length} 次`);
});

/* ---------- ④ 继承语义 resolve ---------- */

test('resolveEffectiveApis：未单独配置 → 团队席/任务席镜像 main 列（任务书 §3 继承语义）', () => {
  const pool = samplePool({ configureTeam: false, configureTask: false });
  const effective = resolveEffectiveApis(pool);
  assert.equal(effective.main[0].value, 'opencode-go');
  assert.deepEqual(effective.team, effective.main, 'configureTeam=false → team 列=main 列');
  assert.deepEqual(effective.task, effective.main, 'configureTask=false → task 列=main 列');
});

test('resolveEffectiveApis：勾选单独配置 → 各列独立值；pool=null → 三列空', () => {
  const pool = samplePool({ configureTeam: true, configureTask: true });
  const effective = resolveEffectiveApis(pool);
  assert.equal(effective.main[0].value, 'opencode-go');
  assert.equal(effective.team[0].value, '', 'team 独立值（空=不勾）');
  assert.equal(effective.task[0].value, '');
  const empty = resolveEffectiveApis(null);
  assert.deepEqual(empty, { main: [], team: [], task: [] });
});

/* ---------- ⑤ pool.clear ---------- */

test('pool.clear：删除单会话槽位、幂等、不做全局清空（设计稿 §2 语义限定）', async () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'pools.json');
  const store = createPoolStore({ statePath });
  await store.set('session-1111', samplePool());
  await store.set('session-2222', samplePool());
  const first = await store.clear('session-1111');
  assert.equal(first.ok, true);
  assert.equal(first.existed, true);
  assert.equal(store.get('session-1111'), null);
  assert.notEqual(store.get('session-2222'), null, '其它会话槽位不动');
  const disk = JSON.parse(nodeFs.readFileSync(statePath, 'utf8'));
  assert.equal(Object.keys(disk.pools).length, 1, '盘上也只剩一个槽位');
  const again = await store.clear('session-1111');
  assert.equal(again.ok, true, '幂等');
  assert.equal(again.existed, false, '再次 clear 报告不存在');
  const bad = await store.clear('');
  assert.equal(bad.ok, false, '非法 sessionId 拒');
});

/* ---------- ⑥ 写互斥与跨槽合并 ---------- */

test('写互斥合并：同进程两次并发 set 各自槽位都在盘上（read-modify-write）', async () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'pools.json');
  const store = createPoolStore({ statePath });
  await Promise.all([
    store.set('session-aaaa', samplePool()),
    store.set('session-bbbb', samplePool({ apis: [{ name: 'api-b', main: '', team: '', task: '' }] })),
  ]);
  const disk = JSON.parse(nodeFs.readFileSync(statePath, 'utf8'));
  assert.deepEqual(Object.keys(disk.pools).sort(), ['session-aaaa', 'session-bbbb']);
  assert.equal(store.get('session-aaaa').apis[0].name, 'opencode-go');
  assert.equal(store.get('session-bbbb').apis[0].name, 'api-b');
});

test('跨实例合并：另一实例写盘后，本实例 set 不覆盖其槽位（§6 风险 2 进程内缓解）', async () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'pools.json');
  const mine = createPoolStore({ statePath });
  const other = createPoolStore({ statePath });
  await other.set('session-outer', samplePool());
  await mine.set('session-mine', samplePool({ useSystem: true }));
  const disk = JSON.parse(nodeFs.readFileSync(statePath, 'utf8'));
  assert.deepEqual(Object.keys(disk.pools).sort(), ['session-mine', 'session-outer'], '写前重读合并：外实例槽位保留');
});

test('DEFAULT_STATE_PATH：静态常量用旧名 ~/.dsh_rule_api_master_pools.json（仅迁移识别/文档引用，lead 2026-12-08 定夺）', () => {
  // 回归捕捉点：DEFAULT_STATE_PATH 若改用新名 STATE_FILE_NAME → 等式不成立 → 红
  assert.equal(LEGACY_STATE_FILENAME, '.dsh_rule_api_master_pools.json', '旧名常量逐字');
  assert.equal(STATE_FILE_NAME, 'api-master-pools.json', '新名常量逐字');
  assert.equal(DEFAULT_STATE_PATH, path.join(os.homedir(), LEGACY_STATE_FILENAME));
});

test('createPoolStore 缺省路径：无 DSH_HOME 时解析为 ~/.dsh/data/plugins/api-master/api-master-pools.json（2026-12-08 新语义）', () => {
  // 隔离（硬约束）：不构造真实缺省 store——那会对真实家目录 existsSync，且若用户真有旧文件 ~/.dsh_rule_api_master_pools.json
  // 会被真实复制到 ~/.dsh/data/plugins/api-master/（写真实家目录）。改以假 fs 拦截全部 IO，只核缺省分支的解析形态；
  // 传 env: {} 使 resolveHome 走 os.homedir()/.dsh 分支（纯字符串计算）。
  // 旧「与钩子侧回落路径逐字一致」契约已废（reports/STATE_PATH_REVIEW_20261208.md）：钩子读的是同一 store 的 statePath，不再各自拼 ~。
  const realHome = os.homedir();
  const spyFs = { existsSync: () => false, mkdirSync: () => { throw new Error('双无时不得建目录'); }, copyFileSync: () => { throw new Error('双无时不得复制'); } };
  const resolved = resolveStatePath(STATE_FILE_NAME, { env: {}, fs: spyFs, legacyFileName: LEGACY_STATE_FILENAME });
  const expectedDefault = path.join(realHome, '.dsh', 'data', 'plugins', 'api-master', STATE_FILE_NAME);
  // 回归捕捉点：resolveHome 回退若改回裸 os.homedir()（v1 语义）→ 路径少一段 .dsh → 红
  assert.equal(resolved, expectedDefault, '无 DSH_HOME 时缺省 = ~/.dsh/data/plugins/api-master/api-master-pools.json');
  assert.notEqual(resolved, DEFAULT_STATE_PATH, '缺省不再是旧版家目录根文件');
  // createPoolStore 的默认参数表达式必须走 resolveStatePath 并带旧名（静态核源码文本；缺省参数只在调用时求值，无法从外部注入 env）
  const src = nodeFs.readFileSync(new URL('../lib/pool.mjs', import.meta.url), 'utf8');
  assert.match(src, /statePath = resolveStatePath\(STATE_FILE_NAME, \{ legacyFileName: LEGACY_STATE_FILENAME \}\)/, 'createPoolStore 默认参数形态');
  // 注入 env 后解析到新家（纯路径计算，双无→不预创建）
  const newHome = tmpDir();
  const legacyHome = tmpDir();
  const env = { DSH_HOME: newHome, API_MASTER_LEGACY_HOME: legacyHome };
  const resolved2 = resolveStatePath(STATE_FILE_NAME, { env, legacyFileName: LEGACY_STATE_FILENAME });
  assert.equal(resolved2, targetPath(STATE_FILE_NAME, env));
  assert.equal(resolved2, path.join(newHome, 'data', 'plugins', 'api-master', STATE_FILE_NAME));
  assert.equal(nodeFs.existsSync(resolved2), false, '双无时不预创建文件');
});

test('createPoolStore 缺省路径带旧→新迁移：旧家目录有旧名文件且 DSH_HOME 隔离时，启动即复制到新位置', () => {
  // 回归捕捉点：createPoolStore 默认参数若漏传 legacyFileName（或缺省仍用 DEFAULT_STATE_PATH）→ 不迁移 → 新位置无文件 → 红。
  // 隔离：只动 process.env 的两个键，用例结束恢复；两个目录都是 tmp。
  const newHome = tmpDir();
  const legacyHome = tmpDir();
  const legacyFile = path.join(legacyHome, LEGACY_STATE_FILENAME);
  nodeFs.writeFileSync(legacyFile, JSON.stringify({ version: SCHEMA_VERSION, pools: { 's-mig': { useSystem: false, configureTeam: true, configureTask: false, apis: [] } } }), 'utf8');
  const saved = { DSH_HOME: process.env.DSH_HOME, LEGACY: process.env.API_MASTER_LEGACY_HOME };
  process.env.DSH_HOME = newHome;
  process.env.API_MASTER_LEGACY_HOME = legacyHome;
  let store;
  try {
    store = createPoolStore({ onDebug: () => {} });
  } finally {
    if (saved.DSH_HOME === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = saved.DSH_HOME;
    if (saved.LEGACY === undefined) delete process.env.API_MASTER_LEGACY_HOME; else process.env.API_MASTER_LEGACY_HOME = saved.LEGACY;
  }
  const target = path.join(newHome, 'data', 'plugins', 'api-master', STATE_FILE_NAME);
  assert.equal(store.statePath, target, 'store 落新位置');
  assert.equal(nodeFs.existsSync(target), true, '旧文件已复制到新位置');
  assert.equal(nodeFs.existsSync(legacyFile), true, '旧文件保留（可回退）');
  assert.equal(typeof store.get('s-mig'), 'object', '迁移后数据可读');
});

test('启动横幅：构造时打 `[api-master] state=<path> exists=<bool>`（落盘位置对账）', () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'pools.json');
  const lines = [];
  const store = createPoolStore({ statePath, onDebug: (m) => lines.push(m) });
  assert.equal(lines.length, 1, '构造时恰打一条横幅');
  assert.equal(lines[0], `[api-master] state=${statePath} exists=false`, '文件未建时 exists=false');
  assert.equal(store.statePath, statePath);
  // 已存在文件 → exists=true
  nodeFs.writeFileSync(statePath, '{"version":1,"pools":{}}', 'utf8');
  const lines2 = [];
  const store2 = createPoolStore({ statePath, onDebug: (m) => lines2.push(m) });
  assert.equal(lines2[0], `[api-master] state=${statePath} exists=true`, '文件已存在时 exists=true');
  nodeFs.rmSync(dir, { recursive: true, force: true });
});

test('启动横幅：onDebug 缺省（默认 console.log）不抛错', () => {
  // 不传 onDebug → 走默认 console.log；构造不抛即通过。
  const dir = tmpDir();
  assert.doesNotThrow(() => createPoolStore({ statePath: path.join(dir, 'pools.json') }));
  nodeFs.rmSync(dir, { recursive: true, force: true });
});
