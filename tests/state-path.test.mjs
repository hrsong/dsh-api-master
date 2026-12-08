/**
 * state-path 专项测试：DSH_HOME 优先 + $DSH_HOME/data/plugins/api-master/ 新语义 + 旧路径迁移
 *
 * 语义基准（2026-12-08 用户裁决，lib/state-path.mjs 为被测事实）：
 *   resolveHome(env)        DSH_HOME 非空 → path.resolve(DSH_HOME)；否则 path.join(os.homedir(), '.dsh')
 *   targetPath(fileName)    <resolveHome>/data/plugins/api-master/<fileName>
 *   legacyPath(fileName)    <API_MASTER_LEGACY_HOME 或 os.homedir()>/<fileName>
 *   resolveStatePath(...)   目标已有→返回目标不覆盖；目标无+旧版有→mkdir+复制（不删旧）+迁移日志；
 *                           双无→返回目标不预创建；复制失败→告警且仍返回目标。
 *
 * 每条用例注明回归捕捉点：对应代码被改坏时本条必须红。
 *
 * 隔离纪律（硬约束）：DSH_HOME 与 API_MASTER_LEGACY_HOME 一律注入 os.tmpdir() 下的临时目录，
 * 测试绝不读写真实用户家目录（真实 homedir 只允许以字符串形式出现在守卫断言里）。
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

test('C resolveStatePath：目标已有数据 → 返回目标，不查旧文件、不复制、不覆盖', () => {
  const { newHome, legacyHome, env } = twoHomes('c');
  const target = targetPath(PROBE, env);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify({ side: 'target' }), 'utf8');
  fs.writeFileSync(legacyPath(PROBE, env), JSON.stringify({ side: 'legacy' }), 'utf8');
  // 侦察 fs：一旦实现去查 legacy 或执行复制立即红。回归捕捉点：「目标存在短路」被删 → 红
  const calls = { existsSync: [], copy: 0 };
  const spyFs = {
    existsSync(p) {
      calls.existsSync.push(path.resolve(String(p)));
      return fs.existsSync(p);
    },
    copyFileSync() { calls.copy += 1; throw new Error('target 已存在时不得复制'); },
  };
  const p = resolveStatePath(PROBE, { env, fs: spyFs });
  assert.equal(path.resolve(p), path.resolve(target));
  assert.ok(!calls.existsSync.some((x) => x === path.resolve(legacyPath(PROBE, env))), '不得查询旧文件');
  assert.equal(calls.copy, 0, '不得执行复制');
  assert.equal(fs.readFileSync(target, 'utf8'), JSON.stringify({ side: 'target' }), '目标数据不被覆盖');
});

test('D 迁移：目标无+旧版有 → 复制成功且内容一致，旧文件保留，打迁移日志，目标目录自动创建', () => {
  const { newHome, legacyHome, env } = twoHomes('d');
  const legacy = legacyPath(PROBE, env);
  const payload = JSON.stringify({ pools: { migrated: true } });
  fs.writeFileSync(legacy, payload, 'utf8');
  const logs = [];
  const p = resolveStatePath(PROBE, { env, fs, onDebug: (m) => logs.push(m) });
  const target = targetPath(PROBE, env);
  // 回归捕捉点①：迁移分支整体被删（双无路径直通）→ target 不存在 → 红
  assert.equal(path.resolve(p), path.resolve(target), '返回目标路径');
  assert.ok(fs.existsSync(target), '目标文件已创建');
  assert.equal(fs.readFileSync(target, 'utf8'), payload, '内容与旧文件一致');
  // 回归捕捉点②：改 COPY 为 MOVE（删旧文件）→ 旧文件消失 → 红
  assert.ok(fs.existsSync(legacy), '旧文件保留（可回退）');
  assert.equal(fs.readFileSync(legacy, 'utf8'), payload, '旧文件内容不变');
  // 回归捕捉点③：mkdirSync(recursive) 被删 → 目标父目录不存在 → 红（此处 newHome 初始只有根目录）
  assert.ok(fs.statSync(path.dirname(target)).isDirectory(), '目标目录 data/plugins/api-master 已自动创建');
  // 回归捕捉点④：迁移日志被静默 → 红；日志中的迁移路径必须就是两个注入 tmp 之间的路径（隔离守卫）
  assert.ok(logs.some((m) => m.includes('状态迁移')), '打迁移日志');
  assert.ok(
    logs.some((m) => m.includes(path.resolve(newHome)) && m.includes(path.resolve(legacyHome))),
    '迁移日志指向注入的 tmp 家目录（而非真实家目录）',
  );
});

test('E 迁移：目标无+旧版也无 → 返回目标，且不预创建文件', () => {
  const { newHome, legacyHome, env } = twoHomes('e');
  const p = resolveStatePath(PROBE, { env, fs, onDebug: () => {} });
  // 回归捕捉点：首次启动若被改成预写空文件 → existsSync(p) 为 true → 红
  assert.equal(path.resolve(p), path.resolve(targetPath(PROBE, env)), '返回目标路径');
  assert.equal(fs.existsSync(p), false, '不预创建，交给 store 首次写入');
});

test('F 迁移：copyFileSync 抛错 → 不抛异常，打迁移失败日志，仍返回目标路径', () => {
  const { newHome, legacyHome, env } = twoHomes('f');
  fs.writeFileSync(legacyPath(PROBE, env), '{}', 'utf8');
  const fakeFs = {
    existsSync: (p) => fs.existsSync(p),
    copyFileSync: () => { throw new Error('EACCES simulated'); },
  };
  const logs = [];
  // 回归捕捉点①：失败改为向上抛错 → 该调用本身炸 → 红（不得让宿主启动失败）
  const p = resolveStatePath(PROBE, { env, fs: fakeFs, onDebug: (m) => logs.push(m) });
  assert.equal(path.resolve(p), path.resolve(targetPath(PROBE, env)), '失败也返回目标路径（不落旧路径）');
  // 回归捕捉点②：告警被静默 → 红
  assert.ok(logs.some((m) => m.includes('迁移失败')), '打迁移失败日志');
});

test('G legacyFileName 参数契约：传旧名读旧名；不传时缺省与目标同名', () => {
  const g1 = twoHomes('g1');
  fs.writeFileSync(legacyPath(LEGACY_NAME, g1.env), JSON.stringify({ via: 'legacy-name' }), 'utf8');
  // 回归捕捉点：legacyFileName 被忽略（永远用 fileName）→ 旧名文件查不到 → 不迁移 → 红
  const p1 = resolveStatePath(NEW_NAME, { env: g1.env, fs, legacyFileName: LEGACY_NAME });
  assert.equal(fs.readFileSync(p1, 'utf8'), JSON.stringify({ via: 'legacy-name' }), '按旧名完成迁移');
  assert.ok(fs.existsSync(legacyPath(LEGACY_NAME, g1.env)), '旧名文件保留');

  const g2 = twoHomes('g2');
  fs.writeFileSync(legacyPath(LEGACY_NAME, g2.env), JSON.stringify({ via: 'legacy-name' }), 'utf8');
  // 回归捕捉点：缺省 legacyFileName 若漂移成旧名常量 → 旧名文件被误迁移 → target 存在 → 红
  const p2 = resolveStatePath(NEW_NAME, { env: g2.env, fs });
  assert.equal(path.resolve(p2), path.resolve(targetPath(NEW_NAME, g2.env)));
  assert.equal(fs.existsSync(p2), false, '不传 legacyFileName 时不迁移（缺省同名文件不存在）');
});

test('S 同位置短路：legacy 与 target 重合时零 fs 调用（不自我复制）', () => {
  const home = tmpdir('s');
  const env = {
    DSH_HOME: home,
    API_MASTER_LEGACY_HOME: path.join(home, 'data', 'plugins', 'api-master'),
  };
  // 构造 legacyPath(fileName, env) === targetPath(fileName, env)
  assert.equal(
    path.resolve(legacyPath(PROBE, env)),
    path.resolve(targetPath(PROBE, env)),
    '前置：本用例构造出同位置',
  );
  // 回归捕捉点：同位置短路被删 → existsSync≥1 次 → 红
  const calls = { exists: 0, copy: 0, mkdir: 0 };
  const fakeFs = {
    existsSync: () => { calls.exists += 1; return false; },
    copyFileSync: () => { calls.copy += 1; },
    mkdirSync: () => { calls.mkdir += 1; },
  };
  const p = resolveStatePath(PROBE, { env, fs: fakeFs, legacyFileName: PROBE });
  assert.equal(calls.exists, 0, '同位置时不得发起任何存在性检查');
  assert.equal(calls.copy, 0, '同位置时不得复制');
  assert.equal(calls.mkdir, 0, '同位置时不得建目录');
  assert.equal(path.resolve(p), path.resolve(targetPath(PROBE, env)));
});

test('H 隔离守卫：DSH_HOME 与 API_MASTER_LEGACY_HOME 注入 tmp 后，所有返回路径必须位于注入 tmp 内', () => {
  const { newHome, legacyHome, env } = twoHomes('h');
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
