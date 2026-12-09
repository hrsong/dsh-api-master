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

/**
 * 内存文件系统替身（fake fs）：全部 IO 落在 Map 上，**绝不触真实盘**。
 * 用于「DSH_HOME 未设」这类 target 会指向真实 ~/.dsh 的形态（硬约束：不写真实用户家目录）。
 * 记录调用轨迹（exists/mkdir/copy/read）供断言「查了谁、复制了谁」。
 */
function memoryFs(seed = {}) {
  const files = new Map(Object.entries(seed));
  const calls = { exists: [], mkdir: [], copy: [], read: [] };
  const enoent = (target) => {
    const err = new Error(`ENOENT: ${target}`);
    err.code = 'ENOENT';
    return err;
  };
  return {
    files,
    calls,
    existsSync(p) { calls.exists.push(p); return files.has(p); },
    readFileSync(p) { calls.read.push(p); if (!files.has(p)) throw enoent(p); return files.get(p); },
    statSync(p) { if (!files.has(p)) throw enoent(p); return {}; },
    mkdirSync(p) { calls.mkdir.push(p); },
    copyFileSync(from, to) {
      calls.copy.push([from, to]);
      if (!files.has(from)) throw enoent(from);
      files.set(to, files.get(from));
    },
    writeFileSync(p, data) { files.set(p, typeof data === 'string' ? data : String(data)); },
    renameSync(from, to) { files.set(to, files.get(from)); files.delete(from); },
    unlinkSync(p) { files.delete(p); },
  };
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

test('createPoolStore 缺省路径：设了 DSH_HOME 时即使旧家目录有旧名文件也不迁移（独立实例不继承 ~ 下历史）', () => {
  // 2026-12-08 新语义（lib/state-path.mjs:65-66 explicitHome 短路）：显式 DSH_HOME＝独立安装，
  // 不查 legacy、不复制。旧语义「设了 DSH_HOME 仍迁到新位置」已废（实测：testkit 独立实例被
  // 真实家目录的生产配置污染）。迁移只服务 DSH_HOME 未设的「默认安装升级用户」。
  // 回归捕捉点：把 lib/state-path.mjs 的 explicitHome 短路拿掉 → 旧文件被复制到新位置、store 读到槽位 → 本用例红。
  // 隔离：DSH_HOME 与 API_MASTER_LEGACY_HOME 都注入 tmp，全程无真实 ~ 读写。
  const newHome = tmpDir();
  const legacyHome = tmpDir();
  const legacyFile = path.join(legacyHome, LEGACY_STATE_FILENAME);
  nodeFs.writeFileSync(legacyFile, JSON.stringify({ version: SCHEMA_VERSION, pools: { 's-mig': { useSystem: false, configureTeam: true, configureTask: false, apis: [] } } }), 'utf8');
  const legacyBefore = { mtimeMs: nodeFs.statSync(legacyFile).mtimeMs, size: nodeFs.statSync(legacyFile).size };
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
  try {
    const target = path.join(newHome, 'data', 'plugins', 'api-master', STATE_FILE_NAME);
    assert.equal(store.statePath, target, 'store 落新位置（<DSH_HOME>/data/plugins/api-master/）');
    // store 缺省路径就是 resolveStatePath 的结果；显式 DSH_HOME 下该函数必须短路、零 fs 访问（探针 fs 一律抛）
    const probeFs = {
      existsSync: () => { throw new Error('显式 DSH_HOME 下不得查 fs'); },
      mkdirSync: () => { throw new Error('显式 DSH_HOME 下不得建目录'); },
      copyFileSync: () => { throw new Error('显式 DSH_HOME 下不得复制'); },
    };
    assert.equal(store.statePath, resolveStatePath(STATE_FILE_NAME, {
      env: { DSH_HOME: newHome, API_MASTER_LEGACY_HOME: legacyHome },
      fs: probeFs,
      legacyFileName: LEGACY_STATE_FILENAME,
    }), 'store 缺省路径即 resolveStatePath(...) 的返回值');
    assert.equal(nodeFs.existsSync(target), false, '旧文件没有被复制到新位置');
    assert.equal(nodeFs.existsSync(path.dirname(target)), false, '新位置目录都未被创建（迁移块整个跳过）');
    assert.equal(store.get('s-mig'), null, 'store 启动即空：旧文件内容未被读入');
    assert.deepEqual(store.snapshot(), {}, '内存 map 为空');
    assert.equal(store.list().length, 0, 'list 为空');
    assert.equal(nodeFs.existsSync(legacyFile), true, '旧文件原样保留（可回退）');
    const legacyAfter = { mtimeMs: nodeFs.statSync(legacyFile).mtimeMs, size: nodeFs.statSync(legacyFile).size };
    assert.deepEqual(legacyAfter, legacyBefore, '旧文件未被读改（mtime/大小不变）');
  } finally {
    nodeFs.rmSync(newHome, { recursive: true, force: true });
    nodeFs.rmSync(legacyHome, { recursive: true, force: true });
  }
});

test('DSH_HOME 未设（默认安装）：旧名文件迁移到新位置，createPoolStore 读到迁移数据（fake fs 内存，零真实家目录 IO）', () => {
  // 反向用例：迁移只服务「DSH_HOME 未设」的默认安装用户，必须仍然发生（不能把迁移整个关死）。
  // ⚠该形态 target 会落在真实 ~/.dsh/data/plugins/api-master/——全部 IO 走内存替身，
  // 硬约束：宁可少测一条，也不碰真实用户家目录。
  // 回归捕捉点：删除 resolveStatePath 的迁移块（或让其永不复制）→ 目标文件不生成 → 本用例红。
  const home = os.homedir();
  const target = path.join(home, '.dsh', 'data', 'plugins', 'api-master', STATE_FILE_NAME);
  const legacy = path.join(home, LEGACY_STATE_FILENAME);
  const body = JSON.stringify({ version: SCHEMA_VERSION, pools: { 's-mig': { useSystem: false, configureTeam: true, configureTask: false, apis: [{ name: 'api-x', main: '', team: '', task: '' }] } } });
  const memFs = memoryFs({ [legacy]: body });
  const resolved = resolveStatePath(STATE_FILE_NAME, { env: {}, fs: memFs, legacyFileName: LEGACY_STATE_FILENAME });
  assert.equal(resolved, target, '无 DSH_HOME → 目标 = ~/.dsh/data/plugins/api-master/<新名>');
  assert.equal(memFs.files.has(target), true, '旧文件已复制到新位置（迁移发生）');
  assert.equal(memFs.files.get(target), body, '复制内容逐字一致');
  assert.equal(memFs.files.has(legacy), true, 'COPY 非 MOVE：旧文件保留可回退');
  assert.deepEqual(memFs.calls.copy, [[legacy, target]], '恰复制一次 legacy → target');
  // createPoolStore 读同一 fake fs：迁移后的槽位经存储层可读（解析与存储接上，落盘位置一致）
  const store = createPoolStore({ statePath: resolved, fs: memFs, onDebug: () => {} });
  assert.equal(store.statePath, target, 'store 落迁移目标');
  assert.equal(store.get('s-mig')?.apis?.[0]?.name, 'api-x', '迁移数据经 store 可读');
  assert.equal(store.list().length, 1, '回载槽位数 1');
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

/* ---------- ⑥ 席位定位覆盖 seatRoles（2026-12-09「按席位手动修改定位」） ---------- */

test('seatRoles：新 store 无覆盖键行为不变——getSeatRoles 返回 null、快照空、pool.set 照常', async () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'pools.json');
  const store = createPoolStore({ statePath, onDebug: () => {} });
  assert.equal(store.getSeatRoles('session-a'), null, '无覆盖 → null');
  assert.deepEqual(store.seatRolesSnapshot(), {}, 'seatRoles 快照为空');
  const saved = await store.set('session-a', samplePool());
  assert.equal(saved.ok, true, '无覆盖键不影响 pool.set');
  assert.deepEqual(store.seatRolesSnapshot(), {}, 'pool.set 不产生 seatRoles');
  nodeFs.rmSync(dir, { recursive: true, force: true });
});

test('seatRole.set/get：设覆盖读回一致；值 trim；落盘文件含 seatRoles 顶层键', async () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'pools.json');
  const store = createPoolStore({ statePath, onDebug: () => {} });
  const set = await store.setSeatRole('session-a', 'team', '  expert-team-architect  ');
  assert.equal(set.ok, true, JSON.stringify(set.errors ?? []));
  assert.deepEqual(set.seatRoles, { team: 'expert-team-architect' }, 'trim 后存储');
  assert.deepEqual(store.getSeatRoles('session-a'), { team: 'expert-team-architect' });
  const disk = JSON.parse(nodeFs.readFileSync(statePath, 'utf8'));
  assert.deepEqual(disk.seatRoles, { 'session-a': { team: 'expert-team-architect' } }, '顶层 seatRoles 键落盘');
  assert.equal(disk.version, SCHEMA_VERSION, 'schema 版本不变');
  nodeFs.rmSync(dir, { recursive: true, force: true });
});

test('seatRole.set：非法 seat 拒（明确报错不落盘）；role 非字符串/超 64 字符拒', async () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'pools.json');
  const store = createPoolStore({ statePath, onDebug: () => {} });
  const badSeat = await store.setSeatRole('session-a', 'nope', 'x');
  assert.equal(badSeat.ok, false);
  assert.match(badSeat.errors.join(';'), /seat must be one of main\|team\|task/);
  const badRole = await store.setSeatRole('session-a', 'main', 123);
  assert.equal(badRole.ok, false);
  assert.match(badRole.errors.join(';'), /role must be a non-empty string/);
  const tooLong = await store.setSeatRole('session-a', 'main', 'r'.repeat(65));
  assert.equal(tooLong.ok, false, '65 字符拒');
  assert.equal(nodeFs.existsSync(statePath), false, '非法调用不落盘（此前零次合法写）');
  const okLen = await store.setSeatRole('session-a', 'main', 'r'.repeat(64));
  assert.equal(okLen.ok, true, '64 字符放行');
  assert.equal(nodeFs.existsSync(statePath), true, '合法写落盘');
  nodeFs.rmSync(dir, { recursive: true, force: true });
});

test('seatRole.set：空串/null 清除回自动；全部席位清空后该会话条目不残留', async () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'pools.json');
  const store = createPoolStore({ statePath, onDebug: () => {} });
  await store.setSeatRole('session-a', 'main', 'ptc');
  await store.setSeatRole('session-a', 'team', 'expert-team-architect');
  assert.deepEqual(store.getSeatRoles('session-a'), { main: 'ptc', team: 'expert-team-architect' });
  const cleared = await store.setSeatRole('session-a', 'team', null);
  assert.equal(cleared.ok, true);
  assert.deepEqual(store.getSeatRoles('session-a'), { main: 'ptc' }, '单席清除');
  const clearedEmpty = await store.setSeatRole('session-a', 'main', '   ');
  assert.equal(clearedEmpty.ok, true, '空白串视为清除');
  assert.equal(store.getSeatRoles('session-a'), null, '全部清空 → 条目删除（无覆盖）');
  const disk = JSON.parse(nodeFs.readFileSync(statePath, 'utf8'));
  assert.equal(Object.hasOwn(disk.seatRoles ?? {}, 'session-a'), false, '盘上该会话条目不残留');
  nodeFs.rmSync(dir, { recursive: true, force: true });
});

test('seatRoles：旧文件无此键回载不报错；坏条目（非法席位/非法值/非法 sessionId）回载跳过、好条目保留', async () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'pools.json');
  // ① 旧文件（无 seatRoles 键）
  nodeFs.writeFileSync(statePath, JSON.stringify({ version: 1, pools: { 's-old': samplePool() } }), 'utf8');
  const old = createPoolStore({ statePath, onDebug: () => {} });
  assert.equal(old.get('s-old')?.useSystem, false, 'pools 正常回载');
  assert.deepEqual(old.seatRolesSnapshot(), {}, '无键 → 空（＝无覆盖）');
  // ② 混合好坏条目
  const mixed = {
    version: 1,
    pools: {},
    seatRoles: {
      's-good': { team: 'ptc', nope: 'ignored-unknown-seat' },
      's-bad-seat': { wrongSeat: 'x' },
      's-bad-role': { main: '   ' },
      's-bad-long': { task: 'r'.repeat(65) },
      '': { main: 'x' },
    },
  };
  nodeFs.writeFileSync(statePath, JSON.stringify(mixed), 'utf8');
  const store = createPoolStore({ statePath, onDebug: () => {} });
  assert.deepEqual(store.seatRolesSnapshot(), { 's-good': { team: 'ptc' } }, '非法条目跳过、合法条目保留，回载不抛不崩');
  nodeFs.rmSync(dir, { recursive: true, force: true });
});

test('seatRoles 与 pools 同文件互不覆盖：pool.set 保留 seatRoles；seatRole.set 保留 pools（read-modify-write 合并）', async () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'pools.json');
  const store = createPoolStore({ statePath, onDebug: () => {} });
  await store.set('session-a', samplePool());
  await store.setSeatRole('session-a', 'task', 'ptc');
  await store.set('session-b', samplePool({ useSystem: true }));
  await store.setSeatRole('session-c', 'main', 'ptc');
  // pools 与 seatRoles 双双健在（互相的写不抹掉对方）
  assert.equal(store.get('session-a')?.apis?.[0]?.name, 'opencode-go', 'seatRole 写后 pools 保留');
  assert.deepEqual(store.getSeatRoles('session-a'), { task: 'ptc' }, 'pool 写后 seatRoles 保留');
  assert.equal(store.get('session-b')?.useSystem, true);
  assert.deepEqual(store.getSeatRoles('session-c'), { main: 'ptc' });
  // 重启回载：两者都在
  const reloaded = createPoolStore({ statePath, onDebug: () => {} });
  assert.equal(reloaded.get('session-a')?.apis?.[0]?.name, 'opencode-go');
  assert.deepEqual(reloaded.getSeatRoles('session-a'), { task: 'ptc' }, '重启后覆盖仍在');
  nodeFs.rmSync(dir, { recursive: true, force: true });
});
