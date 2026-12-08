/**
 * state-path 专项测试：DSH_HOME 优先 + $DSH_HOME/data/plugins/api-master/ 新语义 + 旧路径迁移边界
 *
 * 语义基准（2026-12-08 用户裁决 + 同日迁移边界修复，lib/state-path.mjs 为被测事实）：
 *   resolveHome(env)        DSH_HOME 非空 → path.resolve(DSH_HOME)；否则 path.join(os.homedir(), '.dsh')
 *   targetPath(fileName)    <resolveHome>/data/plugins/api-master/<fileName>
 *   legacyPath(fileName)    <API_MASTER_LEGACY_HOME 或 os.homedir()>/<fileName>
 *   resolveStatePath(...)   DSH_HOME 非空（显式实例）→ **不迁移**：不查 legacy、不复制，直接返回目标；
 *                           DSH_HOME 未设/空白（默认安装）→ target===legacy → 零 fs 调用；
 *                           目标已有→返回目标不覆盖；目标无+旧版有→mkdir+复制（不删旧）+迁移日志；
 *                           双无→返回目标不预创建；复制失败→告警且仍返回目标。
 *
 *   迁移边界依据（用户 2026-12-08 实测发现、lead 复现）：显式 DSH_HOME 的实例是独立安装，
 *   ~ 下的旧文件不是它的历史；迁移只服务于「从旧版升级的默认安装用户」。
 *
 * 每条用例注明回归捕捉点：对应代码被改坏时本条必须红。
 *
 * 隔离纪律（硬约束）：
 *   - 注入 DSH_HOME 的用例：DSH_HOME/API_MASTER_LEGACY_HOME 一律注入 os.tmpdir() 下的临时目录；
 *     真实 homedir 只允许以字符串形式出现在守卫断言里。
 *   - DSH_HOME 未设/空白的用例：target 落在真实 ~/.dsh 下——一律注入 memFs 内存 fs，禁一切真实 IO。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveHome, legacyPath, targetPath, resolveStatePath } from '../lib/state-path.mjs';

/** 探针文件名：与任何真实状态文件名不同名，杜绝误碰真实数据。 */
const PROBE = 'am-sp-probe.json';
/** 生产契约文件名（新/旧），专用于 legacyFileName 契约用例。 */
const NEW_NAME = 'api-master-pools.json';
const LEGACY_NAME = '.dsh_rule_api_master_pools.json';

function tmpdir(tag) {
  const d = path.join(os.tmpdir(), `am-sp-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

/** 只造路径字符串不建目录：memFs 用例的注入家目录（真实 IO 被内存 fs 拦截，无需真实目录存在）。 */
function fakeTmp(tag) {
  return path.join(os.tmpdir(), `am-sp-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
}

/**
 * 内存 fs：全部 IO 走内存 map，绝不触真实文件系统。
 * 用于 DSH_HOME 未设/空白的用例——那时 target 落在真实 ~/.dsh 下，硬约束禁真实 IO。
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

/** 双 tmp 环境：DSH_HOME=新家目录（空），API_MASTER_LEGACY_HOME=旧家目录（空）。 */
function twoHomes(tag) {
  const newHome = tmpdir(`${tag}-new`);
  const legacyHome = tmpdir(`${tag}-legacy`);
  return { newHome, legacyHome, env: { DSH_HOME: newHome, API_MASTER_LEGACY_HOME: legacyHome } };
}

test('A1 resolveHome：DSH_HOME 非空时返回 path.resolve(DSH_HOME)', () => {
  const d = tmpdir('a1');
  // 回归捕捉点：若 resolveHome 忽略/丢弃 DSH_HOME 改回 os.homedir() 或 ~/.dsh，返回值 ≠ tmp → 红
  assert.equal(resolveHome({ DSH_HOME: d }), path.resolve(d));
  assert.equal(targetPath(PROBE, { DSH_HOME: d }), path.join(path.resolve(d), 'data', 'plugins', 'api-master', PROBE));
});

test('A2 resolveHome：DSH_HOME 空白字符串视为未设 → <homedir>/.dsh', () => {
  // 回归捕捉点：若去掉 trim（'   ' 被当作有效路径），resolve('   ') 落在 cwd 下 → ≠ ~/.dsh → 红
  assert.equal(resolveHome({ DSH_HOME: '   ' }), path.join(os.homedir(), '.dsh'));
  assert.equal(resolveHome({ DSH_HOME: '' }), path.join(os.homedir(), '.dsh'));
});

test('A3 resolveHome：DSH_HOME 非字符串/缺失/env 为 null → <homedir>/.dsh', () => {
  // 回归捕捉点：若实现用 String(env.DSH_HOME) 之类硬转，数字 123 会被当路径 → ≠ ~/.dsh → 红
  const expected = path.join(os.homedir(), '.dsh');
  assert.equal(resolveHome({ DSH_HOME: 123 }), expected);
  assert.equal(resolveHome({ DSH_HOME: null }), expected);
  assert.equal(resolveHome({}), expected);
  assert.equal(resolveHome(null), expected);
});

test('B1 targetPath：形态严格为 <home>/data/plugins/api-master/<fileName>', () => {
  const d = tmpdir('b1');
  const t = targetPath(PROBE, { DSH_HOME: d });
  // 回归捕捉点：子目录任一段（data/plugins/api-master）被改名或删段 → relative 比对 → 红
  assert.equal(path.relative(path.resolve(d), t), path.join('data', 'plugins', 'api-master', PROBE));
  assert.ok(path.isAbsolute(t), 'targetPath 必须返回绝对路径');
});

test('B2 targetPath：DSH_HOME 未设（env={}）→ ~/.dsh/data/plugins/api-master/<fileName>', () => {
  // 纯路径计算，不触碰文件系统，无污染。回归捕捉点：缺省家目录从 ~/.dsh 漂移 → 红
  assert.equal(targetPath(PROBE, {}), path.join(os.homedir(), '.dsh', 'data', 'plugins', 'api-master', PROBE));
});

test('C DSH_HOME 未设：目标已有数据 → 返回目标，不查旧文件、不复制、不覆盖（memFs）', () => {
  // 原用例注入 DSH_HOME（现在由 D 守护）；本用例改守「默认安装下的目标存在短路」——
  // 回归捕捉点：目标存在短路被删 → 会去查 legacy → calls.exists 含 legacy → 红
  const env = { API_MASTER_LEGACY_HOME: fakeTmp('c-legacy') };
  const target = targetPath(PROBE, env);
  const legacy = legacyPath(PROBE, env);
  const mem = memFs({ [target]: JSON.stringify({ side: 'target' }), [legacy]: JSON.stringify({ side: 'legacy' }) });
  const p = resolveStatePath(PROBE, { env, fs: mem });
  assert.equal(path.resolve(p), path.resolve(target), '返回目标路径');
  assert.ok(!mem.calls.exists.some((x) => x === path.resolve(legacy)), '不得查询旧文件');
  assert.equal(mem.calls.copy.length, 0, '不得执行复制');
  assert.equal(mem.readFileSync(target), JSON.stringify({ side: 'target' }), '目标数据不被覆盖');
});

test('D 显式 DSH_HOME＝独立实例：旧文件存在也不迁移（探针 fs；lead 要求的新增探针用例）', () => {
  // 语义反转（2026-12-08 迁移边界）：原 D「注入 DSH_HOME 期待迁移发生」→ 现在期待**不迁移**。
  // 回归捕捉点①：explicitHome 短路被删（或条件写反）→ 会查 legacy 并复制 → exists 含 legacy、copy=1、target 被建 → 红
  // 回归捕捉点②：头注边界被撤、迁移块复活 → 同上红
  const { legacyHome, env } = twoHomes('d');
  const legacy = legacyPath(PROBE, env);
  fs.writeFileSync(legacy, JSON.stringify({ legacy: true }), 'utf8'); // 只写注入 tmp，安全
  const calls = { exists: [], copy: 0, mkdir: 0 };
  const probeFs = {
    existsSync(p) {
      calls.exists.push(path.resolve(String(p)));
      return fs.existsSync(p);
    },
    copyFileSync() { calls.copy += 1; throw new Error('显式 DSH_HOME 下不得复制'); },
    mkdirSync() { calls.mkdir += 1; throw new Error('显式 DSH_HOME 下不得建目录'); },
  };
  const logs = [];
  const p = resolveStatePath(PROBE, { env, fs: probeFs, onDebug: (m) => logs.push(m) });
  assert.equal(calls.copy, 0, 'copyFileSync 未被调用');
  assert.equal(calls.mkdir, 0, 'mkdirSync 未被调用');
  assert.ok(!calls.exists.some((x) => x === path.resolve(legacy)), 'existsSync(legacy) 未被调用');
  assert.equal(path.resolve(p), path.resolve(targetPath(PROBE, env)), '返回目标路径');
  assert.equal(fs.existsSync(targetPath(PROBE, env)), false, '目标未被创建（未被污染）');
  assert.ok(!logs.some((m) => m.includes('状态迁移')), '无迁移日志');
  assert.equal(fs.existsSync(legacy), true, `注入 tmp legacyHome 仍在用（${legacyHome} 侧未受影响）`);
});

test('E 显式 DSH_HOME：目标无+旧版也无 → 返回目标，且不预创建文件', () => {
  const { env } = twoHomes('e');
  const p = resolveStatePath(PROBE, { env, fs, onDebug: () => {} });
  // 回归捕捉点：首次启动若被改成预写空文件 → existsSync(p) 为 true → 红
  assert.equal(path.resolve(p), path.resolve(targetPath(PROBE, env)), '返回目标路径');
  assert.equal(fs.existsSync(p), false, '不预创建，交给 store 首次写入');
});

test('F DSH_HOME 未设：copyFileSync 抛错 → 不抛异常，打迁移失败日志，仍返回目标路径（memFs）', () => {
  // 原用例注入 DSH_HOME；显式实例现在根本不迁移，失败容忍语义只存在于默认安装路径——移入 memFs 形态。
  // 回归捕捉点①：失败改为向上抛错 → 该调用本身炸 → 红（不得让宿主启动失败）
  // 回归捕捉点②：告警被静默 → 红
  const env = { API_MASTER_LEGACY_HOME: fakeTmp('f-legacy') };
  const legacy = legacyPath(PROBE, env);
  const mem = memFs({ [legacy]: '{}' });
  mem.copyFileSync = () => { throw new Error('EACCES simulated'); };
  const logs = [];
  const p = resolveStatePath(PROBE, { env, fs: mem, onDebug: (m) => logs.push(m) });
  assert.equal(path.resolve(p), path.resolve(targetPath(PROBE, env)), '失败也返回目标路径（不落旧路径）');
  assert.ok(logs.some((m) => m.includes('迁移失败')), '打迁移失败日志');
  assert.equal(mem.files.has(path.resolve(targetPath(PROBE, env))), false, '失败后目标不落半截文件');
});

test('G DSH_HOME 未设：legacyFileName 契约——传旧名读旧名；不传时缺省与目标同名（memFs）', () => {
  // 原 G 注入 DSH_HOME；legacyFileName 契约现在只在默认安装路径生效——移入 memFs 形态。
  const g1LegacyFile = legacyPath(LEGACY_NAME, { API_MASTER_LEGACY_HOME: fakeTmp('g1-legacy') });
  const g1env = { API_MASTER_LEGACY_HOME: path.dirname(g1LegacyFile) };
  const mem1 = memFs({ [g1LegacyFile]: JSON.stringify({ via: 'legacy-name' }) });
  // 回归捕捉点：legacyFileName 被忽略（永远用 fileName）→ 查的是 NEW_NAME → map 无 → 不迁移 → readFileSync(target) 炸 → 红
  const p1 = resolveStatePath(NEW_NAME, { env: g1env, fs: mem1, legacyFileName: LEGACY_NAME });
  assert.equal(mem1.readFileSync(p1), JSON.stringify({ via: 'legacy-name' }), '按旧名完成迁移');
  assert.equal(mem1.files.has(path.resolve(g1LegacyFile)), true, '旧名文件保留');

  const g2LegacyFile = legacyPath(LEGACY_NAME, { API_MASTER_LEGACY_HOME: fakeTmp('g2-legacy') });
  const g2env = { API_MASTER_LEGACY_HOME: path.dirname(g2LegacyFile) };
  const mem2 = memFs({ [g2LegacyFile]: JSON.stringify({ via: 'legacy-name' }) });
  // 回归捕捉点：缺省 legacyFileName 若漂移成旧名常量 → 旧名文件被误迁移 → target 落 map → 红
  const p2 = resolveStatePath(NEW_NAME, { env: g2env, fs: mem2 });
  assert.equal(path.resolve(p2), path.resolve(targetPath(NEW_NAME, g2env)));
  assert.equal(mem2.files.has(path.resolve(targetPath(NEW_NAME, g2env))), false, '不传 legacyFileName 时不迁移（缺省同名文件不存在）');
});

test('H（新增）DSH_HOME 未设/空白 + 旧文件存在 → 迁移发生（memFs；lead 要求的新增迁移用例）', () => {
  // 默认安装路径的迁移语义由此用例守护（原 D 的断言集移入此内存 fs 形态）。
  // 回归捕捉点：迁移分支整体被删 → copy/mkdir 零调用 → 红；COPY 改 MOVE（删旧）→ mem.files 旧键消失 → 红
  const legacyHome = fakeTmp('h-legacy');
  const payload = JSON.stringify({ pools: { migrated: true } });

  // 子用例 1：env 里没有 DSH_HOME
  const env1 = { API_MASTER_LEGACY_HOME: legacyHome };
  const legacy1 = legacyPath(PROBE, env1);
  const mem1 = memFs({ [legacy1]: payload });
  const logs1 = [];
  const target1 = targetPath(PROBE, env1);
  const p1 = resolveStatePath(PROBE, { env: env1, fs: mem1, onDebug: (m) => logs1.push(m) });
  assert.equal(path.resolve(p1), path.resolve(target1), '返回目标路径');
  assert.equal(mem1.calls.mkdir.length, 1, '目标目录自动创建（mkdir 一次）');
  assert.deepEqual(mem1.calls.copy, [[path.resolve(legacy1), path.resolve(target1)]], '从注入旧目录复制到目标');
  assert.equal(mem1.readFileSync(target1), payload, '内容与旧文件一致');
  assert.equal(mem1.files.has(path.resolve(legacy1)), true, '旧文件保留（可回退）');
  assert.ok(logs1.some((m) => m.includes('状态迁移')), '打迁移日志');
  assert.ok(logs1.some((m) => m.includes(path.resolve(legacyHome))), '迁移日志指到注入的 legacy tmp（而非真实家目录）');

  // 子用例 2：DSH_HOME 为空白字符串（与未设同口径）
  const env2 = { DSH_HOME: '   ', API_MASTER_LEGACY_HOME: legacyHome };
  const legacy2 = legacyPath(PROBE, env2);
  const mem2 = memFs({ [legacy2]: payload });
  const target2 = targetPath(PROBE, env2);
  resolveStatePath(PROBE, { env: env2, fs: mem2, onDebug: () => {} });
  assert.deepEqual(mem2.calls.copy, [[path.resolve(legacy2), path.resolve(target2)]], '空白 DSH_HOME 视为未设 → 迁移照常发生');
});

test('S DSH_HOME 未设：legacy 与 target 重合时零 fs 调用（不自我复制；memFs）', () => {
  // 原 S 注入 DSH_HOME（现在由 D 的 explicitHome 短路守护）；同位置短路本身只作用于默认安装路径——移入 memFs 形态。
  const env = { API_MASTER_LEGACY_HOME: path.join(os.homedir(), '.dsh', 'data', 'plugins', 'api-master') };
  // 构造 legacyPath(fileName, env) === targetPath(fileName, env)（纯字符串计算，无真实 IO）
  assert.equal(
    path.resolve(legacyPath(PROBE, env)),
    path.resolve(targetPath(PROBE, env)),
    '前置：本用例构造出同位置',
  );
  // 回归捕捉点：同位置短路被删 → existsSync≥1 次 → 红
  const mem = memFs();
  const p = resolveStatePath(PROBE, { env, fs: mem, legacyFileName: PROBE });
  assert.equal(mem.calls.exists.length, 0, '同位置时不得发起任何存在性检查');
  assert.equal(mem.calls.copy.length, 0, '同位置时不得复制');
  assert.equal(mem.calls.mkdir.length, 0, '同位置时不得建目录');
  assert.equal(path.resolve(p), path.resolve(targetPath(PROBE, env)));
});

test('T 隔离守卫：DSH_HOME 与 API_MASTER_LEGACY_HOME 注入 tmp 后，所有返回路径必须位于注入 tmp 内', () => {
  const { newHome, legacyHome, env } = twoHomes('t');
  const realHome = os.homedir();
  /** 在注入 tmp 内 = 回归捕捉点：resolveHome/legacyPath 任一忽略 env 注入 → 返回真实缺省位置 → 红 */
  const inside = (base, p) => {
    const rel = path.relative(path.resolve(base), path.resolve(p));
    return (rel === '' || !path.isAbsolute(rel)) && !rel.startsWith('..');
  };
  assert.ok(inside(newHome, resolveHome(env)), 'resolveHome 必须落在注入的 DSH_HOME 内');
  assert.ok(inside(newHome, targetPath(PROBE, env)), 'targetPath 必须落在注入的 DSH_HOME 内');
  assert.ok(inside(legacyHome, legacyPath(PROBE, env)), 'legacyPath 必须落在注入的 API_MASTER_LEGACY_HOME 内');
  assert.ok(inside(newHome, resolveStatePath(PROBE, { env, fs })), 'resolveStatePath 必须落在注入的 DSH_HOME 内');
  // 负向锚定：返回路径不得恰好是真实家目录的缺省形态
  assert.notEqual(path.resolve(resolveHome(env)), path.join(realHome, '.dsh'));
  assert.notEqual(path.resolve(legacyPath(PROBE, env)), path.join(realHome, PROBE));
});
