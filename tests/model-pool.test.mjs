/**
 * tests/model-pool.test.mjs — 模型池设置存储层单测（node 直跑，不启宿主）
 *
 * 覆盖：apiSwitches 的 CRUD/时段校验/非法拒绝；三任务池结构校验
 * （池内不再有 enabled/window，schema 拒绝多余结构或忽略并测试）；池 CRUD 与顺序保持；
 * 关键防偷跑测试（关闭 apiSwitches 某 provider 后三个池候选都排除它）；普通池与
 * allowedModels 的导出/导入映射；空池；profile yml 解析；presetTaskMap 存储。
 * 迁移说明：原「成对自检 inspectPreSendPresence」三断言随函数删除（自己检自己无意义）。
 * 全部用 os.tmpdir() 一次性目录，不触真实 ~。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import nodeFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createModelPoolStore,
  createPresetTaskMapStore,
  validateModelPool,
  normalizeApiOverrides,
  validatePresetTaskMap,
  normalizePresetTaskMap,
  validateTimeWindow,
  normalizeModelPool,
  isSwitchActive,
  computeCandidates,
  validateTimeSegment,
  formatTimeSegment,
  mergeDisabledSegments,
  validateDisabledWindows,
  isMinuteInSegments,
  availableSegmentsOf,
  legacyWindowToDisabled,
  disabledSegmentsOf,
  switchTimeVerdict,
  exportAllowedModels,
  importAllowedModels,
  readAllowedModelsFromProfileYml,
  resolveProfileYml,
  emptyModelPool,
  DEFAULT_MODEL_POOL_PATH,
  DEFAULT_PRESET_TASK_MAP_PATH,
  MODEL_POOL_FILE_NAME,
  LEGACY_MODEL_POOL_FILENAME,
  PRESET_TASK_MAP_FILE_NAME,
  LEGACY_PRESET_TASK_MAP_FILENAME,
  MODEL_POOL_VERSION,
  POOL_KINDS,
  TASK_KINDS,
  validateDisabledWindowEntry,
  disabledWindowCacheKey,
  sanitizeDisabledWindowCache,
  deriveDisabledWindowCache,
  DISABLED_WINDOW_CACHE_LIMIT,
  DISABLED_WINDOW_PROVIDER_SLOT,
} from '../lib/model-pool.mjs';
import { taskKindOf } from '../lib/adapter/api-pool.mjs';
import { resolveStatePath, targetPath } from '../lib/state-path.mjs';

function tmpDir() {
  return nodeFs.mkdtempSync(path.join(os.tmpdir(), 'api-master-model-pool-'));
}

/** 合法模型池样板。 */
function samplePool(overrides = {}) {
  return {
    apiSwitches: [
      { provider: 'zai-coding-cn', enabled: true, window: null },
      { provider: 'deepseek-official', enabled: false, window: '09:00-18:00' },
    ],
    pools: {
      logic: [{ provider: 'zai-coding-cn', model: 'glm-5' }],
      normal: [{ provider: 'zai-coding-cn', model: 'glm-5' }, { provider: 'deepseek-official', model: 'deepseek-chat' }],
      multimodal: [{ provider: 'deepseek-official', model: 'deepseek-vl' }],
    },
    ...overrides,
  };
}

/* ---------- ① schema 校验 ---------- */

test('validateModelPool 合法模型池通过（apiSwitches＋三类池）', () => {
  const { ok, errors } = validateModelPool(samplePool());
  assert.equal(ok, true, JSON.stringify(errors));
  assert.deepEqual(emptyModelPool(), { apiSwitches: [], pools: { logic: [], normal: [], multimodal: [] } });
  assert.deepEqual(POOL_KINDS, ['logic', 'normal', 'multimodal']);
});

test('validateTimeWindow：合法格式通过并补零归一；空/null → null（留空＝全天）', () => {
  assert.deepEqual(validateTimeWindow('09:00-18:00'), { ok: true, value: '09:00-18:00' });
  assert.deepEqual(validateTimeWindow('9:5-18:00'), { ok: true, value: '09:05-18:00' }, '单/双位统一补零');
  assert.deepEqual(validateTimeWindow('22:00-06:00'), { ok: true, value: '22:00-06:00' }, '跨午夜合法');
  assert.deepEqual(validateTimeWindow(''), { ok: true, value: null });
  assert.deepEqual(validateTimeWindow(null), { ok: true, value: null });
  assert.deepEqual(validateTimeWindow(undefined), { ok: true, value: null });
});

test('validateTimeWindow：非法格式拒绝（越界/位数/非字符串）', () => {
  for (const bad of ['25:00-18:00', '12:60-13:00', '12:00-24:00', '09-18', '9-18', 'abc', '09:00 18:00', '09:00-', 42, ['09:00-18:00']]) {
    const { ok } = validateTimeWindow(bad);
    assert.equal(ok, false, `应拒绝：${String(bad)}`);
  }
});

test('validateModelPool：apiSwitches provider 重复拒、enabled 非布尔拒、window 非法拒', () => {
  const dup = validateModelPool(samplePool({ apiSwitches: [
    { provider: 'a', enabled: true, window: null },
    { provider: 'a', enabled: true, window: null },
  ] }));
  assert.equal(dup.ok, false);
  assert.match(dup.errors.join(';'), /apiSwitches\[1\]\.provider duplicated: a/);
  const notBool = validateModelPool(samplePool({ apiSwitches: [{ provider: 'a', enabled: 'yes', window: null }] }));
  assert.equal(notBool.ok, false);
  assert.match(notBool.errors.join(';'), /enabled must be a boolean/);
  const badWindow = validateModelPool(samplePool({ apiSwitches: [{ provider: 'a', enabled: true, window: '9-18' }] }));
  assert.equal(badWindow.ok, false);
  assert.match(badWindow.errors.join(';'), /invalid time window/);
  const emptyProvider = validateModelPool(samplePool({ apiSwitches: [{ provider: '  ', enabled: true, window: null }] }));
  assert.equal(emptyProvider.ok, false);
});

test('validateModelPool：pools 三类缺失/非数组拒；行 provider/model 空拒；复合键重复拒', () => {
  assert.equal(validateModelPool({ apiSwitches: [], pools: {} }).ok, false, 'pools 缺 logic');
  assert.equal(validateModelPool({ apiSwitches: [], pools: { logic: 'x', normal: [], multimodal: [] } }).ok, false, 'logic 非数组');
  assert.equal(validateModelPool(samplePool({ pools: { logic: [{ provider: ' ', model: 'm' }], normal: [], multimodal: [] } })).ok, false, '空 provider');
  assert.equal(validateModelPool(samplePool({ pools: { logic: [{ provider: 'a', model: '' }], normal: [], multimodal: [] } })).ok, false, '空 model');
  const dupRoute = validateModelPool(samplePool({ pools: {
    logic: [{ provider: 'a', model: 'm1' }, { provider: 'a', model: 'm1' }],
    normal: [], multimodal: [],
  } }));
  assert.equal(dupRoute.ok, false);
  assert.match(dupRoute.errors.join(';'), /duplicated route: a\/m1/, '与宿主 assertAllowedModelRoutes 同口径拒绝重复路由');
  // 池行不再有 enabled/window 字段：忽略多余字段（向前兼容），不再拒绝
  const extra = validateModelPool(samplePool({ pools: { logic: [{ provider: 'a', model: 'm', enabled: true, window: '09:00-18:00' }], normal: [], multimodal: [] } }));
  assert.equal(extra.ok, true, '未知字段忽略（向前兼容），但整除结构已不再存储启用/时段');
});

test('validateModelPool：整体非对象/数组拒', () => {
  for (const bad of [null, undefined, 'x', 42, []]) {
    const { ok } = validateModelPool(bad);
    assert.equal(ok, false);
  }
});

/* ---------- ② 存储 CRUD：顺序保持 / 空池 / 原子写 ---------- */

test('模型池 set/get：整配置回读一致且顺序保持（apiSwitches 与三类池顺序不动）', async () => {
  const dir = tmpDir();
  const store = createModelPoolStore({ statePath: path.join(dir, 'model-pool.json') });
  const res = await store.set(samplePool());
  assert.equal(res.ok, true, JSON.stringify(res?.errors));
  assert.equal(res.data.apiSwitches.length, 2, 'apiSwitches 两条都回读');
  assert.equal(res.data.pools.normal[0].model, 'glm-5');
  assert.equal(res.data.pools.normal[1].model, 'deepseek-chat', '普通池顺序保持');
  assert.ok(Number.isFinite(res.data.updatedAt));
  assert.equal(store.get().apiSwitches[0].provider, 'zai-coding-cn');
  // 落盘内容
  const disk = JSON.parse(nodeFs.readFileSync(path.join(dir, 'model-pool.json'), 'utf8'));
  assert.equal(disk.version, MODEL_POOL_VERSION);
  assert.deepEqual(disk.modelPool.pools.logic, [{ provider: 'zai-coding-cn', model: 'glm-5' }]);
});

test('模型池：重叠写覆盖且顺序按提交体；set 非法 → ok=false 不落盘', async () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'model-pool.json');
  const store = createModelPoolStore({ statePath });
  await store.set(samplePool());
  const res = await store.set({ apiSwitches: [], pools: { logic: [{ provider: 'b', model: 'm2' }], normal: [], multimodal: [] } });
  assert.equal(res.ok, true);
  assert.deepEqual(store.get().pools.logic, [{ provider: 'b', model: 'm2' }], '整配置覆盖（幂等，不做字段级 merge）');
  const bad = await store.set({ apiSwitches: [{ provider: 'a', enabled: true, window: 'nope' }], pools: { logic: [], normal: [], multimodal: [] } });
  assert.equal(bad.ok, false);
  assert.equal(store.get().pools.logic[0].provider, 'b', '校验失败不落盘，内存保持原值');
});

test('模型池空池：三类全空合法、get 回读、重启回载仍空', async () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'model-pool.json');
  const store = createModelPoolStore({ statePath });
  const res = await store.set({ apiSwitches: [], pools: { logic: [], normal: [], multimodal: [] } });
  assert.equal(res.ok, true);
  assert.deepEqual(res.data.pools, { logic: [], normal: [], multimodal: [] });
  const reloaded = createModelPoolStore({ statePath });
  assert.deepEqual(reloaded.get().pools, { logic: [], normal: [], multimodal: [] });
});

test('模型池原子写：模拟 rename 失败 → 旧文件原样、临时文件被清理', async () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'model-pool.json');
  nodeFs.writeFileSync(statePath, JSON.stringify({ version: 1, modelPool: samplePool() }), 'utf8');
  const before = nodeFs.readFileSync(statePath, 'utf8');
  const failingFs = {
    ...nodeFs,
    renameSync() { throw new Error('EPERM: rename blocked (simulated)'); },
    unlinkSync(file) { nodeFs.unlinkSync(file); },
  };
  const store = createModelPoolStore({ statePath, fs: failingFs });
  await assert.rejects(() => store.set({ apiSwitches: [], pools: { logic: [], normal: [], multimodal: [] } }), /rename blocked/);
  assert.equal(nodeFs.readFileSync(statePath, 'utf8'), before, '旧文件逐字节原样');
  const leftovers = nodeFs.readdirSync(dir).filter((f) => f.startsWith('model-pool.json.tmp-'));
  assert.equal(leftovers.length, 0, '失败临时文件已清理');
});

test('DEFAULT_MODEL_POOL_PATH：静态常量用旧名（仅迁移识别）；缺省解析经 resolveStatePath 落 ~/.dsh/data/plugins/api-master/api-master-model-pools.json（新语义）', () => {
  // 回归捕捉点：DEFAULT_MODEL_POOL_PATH 若改用新名 → 第一条等式不成立 → 红
  assert.equal(LEGACY_MODEL_POOL_FILENAME, '.dsh_rule_api_master_model_pools.json', '旧名常量逐字');
  assert.equal(MODEL_POOL_FILE_NAME, 'api-master-model-pools.json', '新名常量逐字');
  assert.equal(DEFAULT_MODEL_POOL_PATH, path.join(os.homedir(), LEGACY_MODEL_POOL_FILENAME));
  // 隔离（硬约束）：不构造真实缺省 store（会 existsSync 真实家目录、旧文件存在时真实复制）；假 fs 拦截全部 IO，只核解析形态。
  const spyFs = { existsSync: () => false, mkdirSync: () => { throw new Error('双无时不得建目录'); }, copyFileSync: () => { throw new Error('双无时不得复制'); } };
  const resolved = resolveStatePath(MODEL_POOL_FILE_NAME, { env: {}, fs: spyFs, legacyFileName: LEGACY_MODEL_POOL_FILENAME });
  // 回归捕捉点：resolveHome 回退若改回裸 os.homedir()（v1）→ 路径少一段 .dsh → 红
  assert.equal(resolved, path.join(os.homedir(), '.dsh', 'data', 'plugins', 'api-master', MODEL_POOL_FILE_NAME), '无 DSH_HOME 时缺省新路径');
  assert.notEqual(resolved, DEFAULT_MODEL_POOL_PATH, '缺省不再是旧版家目录根文件');
  const src = nodeFs.readFileSync(new URL('../lib/model-pool.mjs', import.meta.url), 'utf8');
  assert.match(src, /statePath = resolveStatePath\(MODEL_POOL_FILE_NAME, \{ legacyFileName: LEGACY_MODEL_POOL_FILENAME \}\)/, 'createModelPoolStore 默认参数形态');
});

/* ---------- ③ 候选计算（关键防偷跑） ---------- */

test('computeCandidates：关闭 apiSwitches 某 provider 后，三个池的候选都排除它（防偷跑，约定核心）', () => {
  const mp = samplePool();
  const result = computeCandidates(mp, { nowMinute: 12 * 60 + 0 });
  // deepseek-official enabled=false → 三个池全部排除
  assert.deepEqual(result.logic.rows, [{ provider: 'zai-coding-cn', model: 'glm-5' }]);
  assert.deepEqual(result.logic.excluded, [], 'logic 池无 deepseek 行');
  assert.deepEqual(result.normal.rows, [{ provider: 'zai-coding-cn', model: 'glm-5' }], '普通池排除 deepseek-official');
  assert.deepEqual(result.normal.excluded, [{ provider: 'deepseek-official', reason: 'disabled' }]);
  assert.deepEqual(result.multimodal.rows, [], '多模态池只剩 deepseek 行 → 全被排除');
  assert.deepEqual(result.multimodal.excluded, [{ provider: 'deepseek-official', reason: 'disabled' }]);
});

test('computeCandidates：时段窗过滤——时段内保留、时段外排除；留空＝全天；表外 provider 自动可用（旧 reason=unmanaged 剔除已废）', () => {
  // 约定「所有勾选直接反映状态」取代 「表非空时表外不可用」：表外 provider 视为
  // enabled:true 且无禁用段 → 保留；仅表内 enabled:false / 禁用段内 才剔除。
  const mp = {
    apiSwitches: [
      { provider: 'a', enabled: true, window: '09:00-18:00' },
      { provider: 'b', enabled: true, window: null },
      { provider: 'c', enabled: true, window: '22:00-06:00' }, // 跨午夜
    ],
    pools: { logic: [{ provider: 'a', model: 'm1' }, { provider: 'b', model: 'm2' }, { provider: 'c', model: 'm3' }, { provider: 'free', model: 'm4' }], normal: [], multimodal: [] },
  };
  const noon = computeCandidates(mp, { nowMinute: 12 * 60 });
  assert.deepEqual(noon.logic.rows, [{ provider: 'a', model: 'm1' }, { provider: 'b', model: 'm2' }, { provider: 'free', model: 'm4' }], '09-18 内保留、22-06 外排除、表外 free 自动可用');
  assert.deepEqual(noon.logic.excluded, [{ provider: 'c', reason: 'outside-window' }], '窗外记 outside-window，表外 free 不再进 excluded，按池顺序');
  const night = computeCandidates(mp, { nowMinute: 23 * 60 + 30 });
  assert.deepEqual(night.logic.rows, [{ provider: 'b', model: 'm2' }, { provider: 'c', model: 'm3' }, { provider: 'free', model: 'm4' }], '跨午夜 22:00-06:00 在 23:30 命中；表外 free 可用');
  assert.deepEqual(night.logic.excluded, [{ provider: 'a', reason: 'outside-window' }], '夜里 a 窗外记 outside-window、c 回窗内、free 表外可用');
  // 表为空或缺省 → 全放行（约定：避免新用户未登记即无候选）；excluded 为空
  const noSwitch = computeCandidates({ apiSwitches: [], pools: { logic: [{ provider: 'a', model: 'm1' }], normal: [], multimodal: [] } }, { nowMinute: 12 * 60 });
  assert.deepEqual(noSwitch.logic.rows, [{ provider: 'a', model: 'm1' }], '空开关表＝全放行，池内候选保留');
  assert.deepEqual(noSwitch.logic.excluded, [], '空开关表 excluded 为空');
  // 表缺失（apiSwitches 字段缺省）同样按空表全放行
  const noField = computeCandidates({ pools: { logic: [{ provider: 'a', model: 'm1' }], normal: [], multimodal: [] } }, { nowMinute: 12 * 60 });
  assert.deepEqual(noField.logic.rows, [{ provider: 'a', model: 'm1' }], 'apiSwitches 字段缺失＝空表全放行');
  assert.deepEqual(noField.logic.excluded, [], 'apiSwitches 字段缺失 excluded 为空');
  // 表只登记 a 但池里还有 b → 表外 b 自动可用（旧口径 b unmanaged 剔除已废）
  const onlyA = computeCandidates({ apiSwitches: [{ provider: 'a', enabled: true, window: null }], pools: { logic: [{ provider: 'a', model: 'm1' }, { provider: 'b', model: 'm2' }], normal: [], multimodal: [] } }, { nowMinute: 12 * 60 });
  assert.deepEqual(onlyA.logic.rows, [{ provider: 'a', model: 'm1' }, { provider: 'b', model: 'm2' }], '表非空：登记放行，表外 b 自动可用');
  assert.deepEqual(onlyA.logic.excluded, [], '表外 b 不再记 unmanaged');
});

test('isSwitchActive：enabled=false 恒不可用；window=null 恒可用；起止相等＝全天', () => {
  assert.equal(isSwitchActive({ provider: 'a', enabled: false, window: null }, 600), false);
  assert.equal(isSwitchActive({ provider: 'a', enabled: true, window: null }, 600), true);
  assert.equal(isSwitchActive({ provider: 'a', enabled: true, window: '09:00-09:00' }, 600), true, '起止相等按全天放行');
  assert.equal(isSwitchActive({ provider: 'a', enabled: true, window: '09:00-18:00' }, 12 * 60), true);
  assert.equal(isSwitchActive({ provider: 'a', enabled: true, window: '09:00-18:00' }, 20 * 60), false);
  assert.equal(isSwitchActive({ provider: 'a', enabled: true, window: '22:00-06:00' }, 1 * 60), true, '跨午夜凌晨命中');
});

/* ---------- ④ 普通池与 allowedModels 映射 ---------- */

test('导出/导入映射：普通池 → allowedModels（provider+model 复合、顺序保持），反向一致', () => {
  const normal = [
    { provider: 'zai-coding-cn', model: 'glm-5' },
    { provider: 'deepseek-official', model: 'deepseek-chat' },
  ];
  const exported = exportAllowedModels(normal);
  assert.deepEqual(exported, normal);
  assert.deepEqual(importAllowedModels(exported), normal, '导入导出互逆');
  // 无效行剥离
  assert.deepEqual(exportAllowedModels([{ provider: '', model: 'x' }, null, { provider: 'a', model: '' }]), []);
  assert.deepEqual(importAllowedModels('nope'), []);
  assert.deepEqual(importAllowedModels([{ provider: 'a' }]), [], '缺 model 拒绝');
});

/* ---------- ⑤ profile 解析（合并后钩子侧 getAllowedApis 与面板兜底同源） ---------- */

function sampleProfileYml() {
  return [
    '- id: agent-default-model',
    '  name: "@deepseek-ai/dsh-agent-default-model"',
    '  config: { provider: test-y, model: test-model }',
    '- id: api-master',
    '  name: "@local/api-master"',
    '  config: {}',
    '- id: subagent-model-selection-settings',
    '  name: "@deepseek-ai/dsh-tool-subagent"',
    '  config:',
    '    - provider: zai-coding-cn',
    '      model: glm-5',
    '    - provider: deepseek-official',
    '      model: deepseek-chat',
    '',
  ].join('\n');
}

test('readAllowedModelsFromProfileYml：解析 subagent-model-selection-settings 段的 provider/model 列表', () => {
  const dir = tmpDir();
  const yml = path.join(dir, 'cordis.patch.yml');
  nodeFs.writeFileSync(yml, sampleProfileYml(), 'utf8');
  const allowed = readAllowedModelsFromProfileYml(yml);
  assert.deepEqual(allowed, [
    { provider: 'zai-coding-cn', model: 'glm-5' },
    { provider: 'deepseek-official', model: 'deepseek-chat' },
  ]);
  assert.deepEqual(readAllowedModelsFromProfileYml(path.join(dir, 'missing.yml')), [], '文件缺失 → 空');
});

test('合并迁移：lib/model-pool.mjs 不再导出 inspectPreSendPresence（成对自检整体移除）', async () => {
  const mod = await import('../lib/model-pool.mjs');
  assert.equal('inspectPreSendPresence' in mod, false, '函数已删除——单一插件自己检自己无意义');
  const idx = await import('../lib/index.js');
  assert.equal('inspectPreSendPresence' in idx, false, 'index.js 再导出面同步删除');
});

test('resolveProfileYml：DSH_PROFILE/DSH_HOME 两级解析（显式 DSH_HOME 直接拼 profiles）', () => {
  const p = resolveProfileYml({ DSH_HOME: 'C:/x/home', DSH_PROFILE: 'testprofile-x' });
  assert.equal(p, path.join(path.resolve('C:/x/home'), 'profiles', 'testprofile-x', 'cordis.patch.yml'));
  const web = resolveProfileYml({});
  assert.equal(web, path.join(os.homedir(), '.dsh', 'profiles', 'web', 'cordis.patch.yml'), '缺省 web profile');
});

test('resolveProfileYml：显式 DSH_HOME 与缺省 ~/.dsh 两形态均不重复拼 .dsh', () => {
  const customHome = path.join(os.tmpdir(), 'custom-dsh-home');
  const explicit = resolveProfileYml({ DSH_HOME: customHome, DSH_ACTIVE_PROFILE: 'dev' });
  assert.equal(explicit, path.join(path.resolve(customHome), 'profiles', 'dev', 'cordis.patch.yml'), '显式 DSH_HOME 不多拼 .dsh');
  assert.equal(explicit.includes(`${path.sep}.dsh${path.sep}profiles`), false, '显式 DSH_HOME 下路径不含额外 .dsh');
  const blankHome = resolveProfileYml({ DSH_HOME: '   ', DSH_PROFILE: 'web' });
  assert.equal(blankHome, path.join(os.homedir(), '.dsh', 'profiles', 'web', 'cordis.patch.yml'), '空白 DSH_HOME 回落 ~/.dsh');
  const unsetHome = resolveProfileYml({});
  assert.equal(unsetHome, path.join(os.homedir(), '.dsh', 'profiles', 'web', 'cordis.patch.yml'), '未设 DSH_HOME 回落 ~/.dsh/profiles/web');
});

/* ---------- ⑥ presetTaskMap 存储（逻辑型按 agentPreset 映射） ---------- */

test('validatePresetTaskMap/normalizePresetTaskMap：合法映射通过；非法值/空键/非对象拒绝', () => {
  assert.deepEqual(validatePresetTaskMap({ reviewer: 'logic', worker: 'normal', vision: 'multimodal' }), { ok: true, errors: [] });
  const norm = normalizePresetTaskMap({ ' reviewer ': 'logic', worker: 'normal' });
  assert.deepEqual(norm.data, { reviewer: 'logic', worker: 'normal' }, '键 trim');
  assert.equal(validatePresetTaskMap({ x: 'unknown' }).ok, false, '值不在 TASK_KINDS 拒绝');
  assert.equal(validatePresetTaskMap({ '': 'logic' }).ok, false, '空键拒绝');
  assert.equal(validatePresetTaskMap(null).ok, false);
  assert.equal(validatePresetTaskMap([]).ok, false, '数组拒绝');
  assert.deepEqual([...TASK_KINDS], ['logic', 'normal', 'multimodal'], '任务类型枚举与 POOL_KINDS 同序');
});

test('createPresetTaskMapStore（新用户视角）：构造/get/load/snapshot 都不建目录不落文件，映射为空；set 才首次落盘（原子写）；非法不落盘；回载原样恢复；整表覆盖；默认路径常量', async () => {
  const dir = tmpDir();
  const p = path.join(dir, 'nested', 'preset.json');
  const store = createPresetTaskMapStore({ statePath: p, fs: nodeFs });
  // 新用户首次打开前：什么都不该存在——不预设任何映射、不生成缓存文件、不建目录
  assert.deepEqual(store.get(), {}, '新用户：映射为空（插件不预设）');
  assert.deepEqual(store.load(), {}, 'load() 也是空');
  assert.deepEqual(store.snapshot(), {}, 'snapshot() 也是空');
  assert.equal(nodeFs.existsSync(path.dirname(p)), false, '未保存前不建目录');
  assert.equal(nodeFs.existsSync(p), false, '未保存前不生成缓存文件');
  // 用户第一次保存 → 才首次落盘；落盘内容只有用户设的条目
  const r = await store.set({ reviewer: 'logic', worker: 'normal' });
  assert.equal(r.ok, true);
  assert.deepEqual(store.get(), { reviewer: 'logic', worker: 'normal' }, '内存读＝用户设的条目');
  const onDisk = JSON.parse(nodeFs.readFileSync(p, 'utf8'));
  assert.deepEqual(onDisk, { version: 1, presetTaskMap: { reviewer: 'logic', worker: 'normal' } }, '盘上形状：只有用户键，无任何内置键');
  const tmpLeft = nodeFs.readdirSync(path.dirname(p)).filter((f) => f.includes('.tmp-'));
  assert.deepEqual(tmpLeft, [], '原子写不留临时文件');
  // 非法不落盘
  const bad = await store.set({ x: 'nope' });
  assert.equal(bad.ok, false, '非法不落盘');
  assert.deepEqual(JSON.parse(nodeFs.readFileSync(p, 'utf8')).presetTaskMap, { reviewer: 'logic', worker: 'normal' }, '盘上值不变');
  // 回载：另一实例读同一文件，原样恢复（用户设过的＋以前存进去的，都算缓存）
  const store2 = createPresetTaskMapStore({ statePath: p, fs: nodeFs });
  assert.deepEqual(store2.get(), { reviewer: 'logic', worker: 'normal' }, '新实例从盘回载');
  // 整表覆盖（删除键）；不会被任何内置表补回
  await store.set({ worker: 'multimodal' });
  assert.deepEqual(store.get(), { worker: 'multimodal' }, '整表覆盖：reviewer 键被移除，无内置表补缺');
  assert.deepEqual(store.load(), { worker: 'multimodal' }, 'load() 回读盘上值');
  assert.equal(DEFAULT_PRESET_TASK_MAP_PATH, path.join(os.homedir(), LEGACY_PRESET_TASK_MAP_FILENAME), '默认路径常量用旧名（静态引用；真实缺省经 resolveStatePath 落 ~/.dsh/data/plugins/api-master/api-master-preset-task-map.json）');
  // 缺省解析新语义（假 fs 拦截 IO，零真实家目录访问）
  const spyFs = { existsSync: () => false, mkdirSync: () => { throw new Error('双无时不得建目录'); }, copyFileSync: () => { throw new Error('双无时不得复制'); } };
  assert.equal(resolveStatePath(PRESET_TASK_MAP_FILE_NAME, { env: {}, fs: spyFs, legacyFileName: LEGACY_PRESET_TASK_MAP_FILENAME }), path.join(os.homedir(), '.dsh', 'data', 'plugins', 'api-master', PRESET_TASK_MAP_FILE_NAME));
  const src = nodeFs.readFileSync(new URL('../lib/model-pool.mjs', import.meta.url), 'utf8');
  assert.match(src, /statePath = resolveStatePath\(PRESET_TASK_MAP_FILE_NAME, \{ legacyFileName: LEGACY_PRESET_TASK_MAP_FILENAME \}\)/, 'createPresetTaskMapStore 默认参数形态');
});

test('createPresetTaskMapStore 缓存恢复语义: 文件不存在 → 空且不落盘；文件存在有用户数据 → 原样恢复；文件存在但 {} → 空；坏 JSON → 空；旧版曾内置的名字不在文件里就不存在（代码零写死名单）', async () => {
  const dir = tmpDir();
  const p = path.join(dir, 'ptm-cache.json');
  // 文件不存在 → 空，不落盘
  const store = createPresetTaskMapStore({ statePath: p, fs: nodeFs });
  assert.deepEqual(store.get(), {}, '文件不存在 → 空');
  assert.equal(nodeFs.existsSync(p), false, '不生成文件');
  // 文件存在且有数据：原样恢复
  nodeFs.writeFileSync(p, JSON.stringify({ version: 1, presetTaskMap: { mine: 'logic', 'expert-team-reviewer': 'normal' } }), 'utf8');
  assert.deepEqual(createPresetTaskMapStore({ statePath: p, fs: nodeFs }).get(), { mine: 'logic', 'expert-team-reviewer': 'normal' }, '文件里有啥就恢复啥（含以前系统生成后存进去的）');
  // 文件存在但 {} → 空
  nodeFs.writeFileSync(p, JSON.stringify({ version: 1, presetTaskMap: {} }), 'utf8');
  assert.deepEqual(createPresetTaskMapStore({ statePath: p, fs: nodeFs }).get(), {}, '文件存在但 {} → 空');
  // 坏 JSON → 空
  nodeFs.writeFileSync(p, '{ not json', 'utf8');
  assert.deepEqual(createPresetTaskMapStore({ statePath: p, fs: nodeFs }).get(), {}, '坏 JSON → 空');
  // 代码零写死名单：导出面不再有 BUILTIN/DEFAULT 两张表
  const mod = await import('../lib/model-pool.mjs');
  assert.equal('BUILTIN_PRESET_TASK_MAP' in mod, false, '不再导出 BUILTIN_PRESET_TASK_MAP');
  assert.equal('DEFAULT_PRESET_TASK_MAP' in mod, false, '不再导出 DEFAULT_PRESET_TASK_MAP');
  const src = nodeFs.readFileSync(new URL('../lib/model-pool.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /BUILTIN_PRESET_TASK_MAP|DEFAULT_PRESET_TASK_MAP\b(?!_PATH)/, '源码零写死名单（DEFAULT_PRESET_TASK_MAP_PATH 是路径常量，保留）');
  // set 整表覆盖后不被补回
  nodeFs.writeFileSync(p, JSON.stringify({ version: 1, presetTaskMap: { a: 'logic' } }), 'utf8');
  const store3 = createPresetTaskMapStore({ statePath: p, fs: nodeFs });
  assert.equal((await store3.set({ only: 'normal' })).ok, true);
  assert.deepEqual(store3.get(), { only: 'normal' }, 'set 整表覆盖：无内置键补回');
});

/* ---------- ⑦ 预设 → 任务类型的自动默认（特征词；纯函数，默认不落盘） ---------- */
const mod = await import('../lib/model-pool.mjs');

test('defaultPresetTaskKind·splitPresetWords：按 - _ / : . 空白与大小写变化切词并转小写；非字符串/空串 → []', () => {
  const W = mod.splitPresetWords;
  assert.deepEqual(W('cc-agent/code-modernization:test-engineer'), ['cc', 'agent', 'code', 'modernization', 'test', 'engineer']);
  assert.deepEqual(W('VisionReader'), ['vision', 'reader']);
  assert.deepEqual(W('OCRCopilot'), ['ocr', 'copilot'], '连续大写缩写后的新词切开');
  assert.deepEqual(W('HTTPServer2Go'), ['http', 'server2', 'go']);
  assert.deepEqual(W('  a_b  c.d '), ['a', 'b', 'c', 'd'], '多余分隔与空白不产生空词');
  assert.deepEqual(W('识图助手'), ['识图助手'], '中日韩文字不按大小写切');
  assert.deepEqual(W(''), []);
  assert.deepEqual(W(null), []);
  assert.deepEqual(W(42), []);
});

test('defaultPresetTaskKind：三类特征词各若干；认不出落普通；多模态优先于逻辑型；显示名参与、描述不参与；id 各段与显示名都看', () => {
  const D = mod.defaultPresetTaskKind;
  // 多模态（英文整词或前缀、中文包含）
  for (const id of ['vision', 'glm-4v-vision', 'visual-vision', 'multimodal-writer', 'image_gen', 'OCRTool', 'VisionReader', 'visionary-cartoonist', '识图助手', '多模态产品']) {
    assert.equal(D({ id }), 'multimodal', `${id} → 多模态`);
  }
  // 逻辑型（含 expert-team 规范默认，见下一条用例）
  for (const id of ['review', 'expert-team', 'expert-team-reviewer', 'code-audit', 'deep-analysis', 'analytic', 'planning-agent', 'planner', 'architect', 'architectural-review', 'researcher', 'qa-bot', 'test-engineer', 'tester', 'testing-bot', 'verify', 'verification', 'critic', 'judge', 'expert-team-pm', 'pm', 'guard', 'guardian', '审计员', '评审', '核查', '解析', '规划师', '守护者', '专家团-审查']) {
    assert.equal(D({ id }), 'logic', `${id} → 逻辑型`);
  }
  // 普通（含旧表里显式归普通的读写/开发类词，以及完全认不出的）
  for (const id of ['standard', 'ptc', 'minimal', 'cordis', 'reader', 'writer', 'backend', 'frontend', 'devops', 'dba', 'sec', 'docs', 'ui', 'explore', 'build', 'impl', 'prompt-manager', 'Zeta', 'cc-agent/expert-team:general-purpose', 'a']) {
    assert.equal(D({ id }), 'normal', `${id} → 普通`);
  }
  // 多模态优先：同时命中两类词 → 多模态
  assert.equal(D({ id: 'vision-reviewer' }), 'multimodal', '多模态优先于逻辑型');
  assert.equal(D({ id: 'test-image-gen' }), 'multimodal');
  assert.equal(D({ id: 'reviewer', name: '识图审查员' }), 'multimodal', '显示名里的多模态词同样优先');
  // 显示名参与；描述不参与
  assert.equal(D({ id: 'plain', name: '审查员' }), 'logic', 'id 无词、显示名有 → 逻辑型');
  assert.equal(D({ id: 'plain', name: '识图' }), 'multimodal');
  assert.equal(D({ id: 'plain', description: '负责审查、分析与识图' }), 'normal', '描述不参与判定');
  assert.equal(D({ id: 'plain', name: '通用助手', description: '审查' }), 'normal');
  // 大小写/空白不敏感；入参异常
  assert.equal(D({ id: ' REVIEWER ' }), 'logic');
  assert.equal(D({ id: 'Reviewer' }), 'logic');
  assert.equal(D({}), 'normal');
  assert.equal(D(null), 'normal');
  assert.equal(D({ id: '', name: '' }), 'normal');
  assert.equal(D({ name: 'reviewer' }), 'logic', '只有显示名也算');
  // 词表本身冻结
  assert.ok(Object.isFrozen(mod.PRESET_KIND_WORDS) && Object.isFrozen(mod.PRESET_KIND_WORDS.logic), '词表冻结');
});

test('PRESET_CANONICAL_DEFAULTS·精确 id 规范默认：expert-team → logic；只认精确 id，不作前缀/包含；expert-team-* 角色名仍按特征词走', () => {
  const D = mod.defaultPresetTaskKind;
  assert.deepEqual(mod.PRESET_CANONICAL_DEFAULTS, { 'expert-team': 'logic' });
  assert.ok(Object.isFrozen(mod.PRESET_CANONICAL_DEFAULTS), '规范默认表冻结');
  assert.equal(D({ id: 'expert-team' }), 'logic');
  assert.equal(D({ id: 'expert-team', name: '专家团' }), 'logic', '显示名不改变规范默认');
  // 精确 id 之外一律按特征词走（不做前缀/包含）
  assert.equal(D({ id: 'expert-team-backend' }), 'normal', 'backend 无命中词 → 普通（与旧表一致）');
  assert.equal(D({ id: 'expert-team-ui' }), 'normal');
  assert.equal(D({ id: 'expert-team-devops' }), 'normal');
  assert.equal(D({ id: 'expert-team-pm' }), 'logic', 'pm 整词命中（现有规则）');
  for (const id of ['expert-team-reviewer', 'expert-team-qa', 'expert-team-architect', 'expert-team-researcher']) assert.equal(D({ id }), 'logic', `${id} 按特征词命中逻辑型`);
  assert.equal(D({ id: 'expert-team2' }), 'normal', '只认精确 id：后缀数字不命中');
  assert.equal(D({ id: 'my-expert-team' }), 'normal', '只认精确 id：前加前缀不命中');
  assert.equal(D({ id: 'expert-team ' }), 'normal', '只认精确 id：带空白不命中（注册表给入的 id 已 trim）');
  assert.equal(D({ id: 'EXPERT-TEAM' }), 'normal', '只认精确 id：大小写不同不命中（也不命中特征词）');
  assert.equal(D({ id: 'expert' }), 'normal', 'expert 无命中词');
  assert.equal(D({ id: 'expert-teammate' }), 'normal');
  // 规范默认排在特征词之前：expert-team 即使显示名带多模态词仍是 logic；其他 id 的「多模态优先」不变
  assert.equal(D({ id: 'expert-team', name: '识图专家团' }), 'logic', '规范默认先于特征词判定');
  assert.equal(D({ id: 'expert-team-x', name: '识图' }), 'multimodal', '其他 id 仍多模态优先');
  // presetDefaultsOf：在册 expert-team 进默认表（logic）；backend 不入
  assert.deepEqual(mod.presetDefaultsOf(['expert-team', 'expert-team-backend']), { 'expert-team': 'logic' });
  assert.deepEqual(mod.presetDefaultsOf([{ id: 'expert-team', name: '专家团模式' }]), { 'expert-team': 'logic' });
});

test('presetWordHit·整词或前缀（不做任意子串）：短词 pm/qa 只认整词；review/plan/analy/research/test/guard 前缀命中；不误中 npm/tmp/prompt/processor/quality 等', () => {
  const H = mod.presetWordHit;
  const D = mod.defaultPresetTaskKind;
  // 整词相等
  assert.equal(H('review', 'review'), true);
  assert.equal(H('pm', 'pm'), true);
  assert.equal(H('qa', 'qa'), true);
  // 长度 ≥3 的前缀命中（特征词是词的前缀）
  assert.equal(H('reviewer', 'review'), true, 'reviewer←review');
  assert.equal(H('planning', 'plan'), true, 'planning←plan');
  assert.equal(H('planner', 'plan'), true);
  assert.equal(H('analysis', 'analy'), true, 'analysis←analy');
  assert.equal(H('researcher', 'research'), true, 'researcher←research');
  assert.equal(H('tester', 'test'), true, 'tester←test');
  assert.equal(H('testing', 'test'), true, 'testing←test');
  assert.equal(H('guardian', 'guard'), true, 'guardian←guard');
  assert.equal(H('architecture', 'architect'), true);
  // 只在词首匹配：特征词出现在词中/词尾不算
  assert.equal(H('preview', 'review'), false, 'preview 里的 review 不在词首');
  assert.equal(H('unreviewed', 'review'), false);
  assert.equal(H('prereviewer', 'review'), false);
  assert.equal(H('contest', 'test'), false, 'contest 不以 test 开头');
  assert.equal(H('latest', 'test'), false);
  // 短词（<3）只认整词相等，不认前缀也不认子串
  assert.equal(H('npm', 'pm'), false, 'npm 不是 pm');
  assert.equal(H('pmo', 'pm'), false, 'pmo 不以 pm 整词命中（pm 长度 2 <3，不算前缀）');
  assert.equal(H('tmp', 'pm'), false);
  assert.equal(H('prompt', 'pm'), false);
  assert.equal(H('quality', 'qa'), false, 'quality 不含 qa 连续子串');
  assert.equal(H('qat', 'qa'), false, 'qat 不是 qa（短词不算前缀）');
  assert.equal(H('quad', 'qa'), false);
  // 3 字母词可以前缀：ocr 命中的词必须是它开头，不咬进词中的 ocr
  assert.equal(H('ocr', 'ocr'), true);
  assert.equal(H('processor', 'ocr'), false, 'processor 里没有连续的 ocr，也不是以 ocr 开头');
  assert.equal(H('recognize', 'ocr'), false);
  // 中文特征词：包含（中文无空格分词）
  assert.equal(H('审查', '审'), true);
  assert.equal(H('审计员', '审'), true);
  assert.equal(H('识图助手', '识图'), true);
  assert.equal(H('多模态产品', '多模态'), true);
  assert.equal(H('普通助手', '审'), false);
  // 端到端（defaultPresetTaskKind）：不误中
  for (const id of ['npm', 'npm-publisher', 'tmp', 'tmp-viewer', 'prompt', 'prompt-manager', 'processor', 'processor-optimizer', 'quality', 'quality-check', 'pmo', 'qat', 'preview', 'unreviewed', 'contest', 'latest', 'recognize']) {
    assert.equal(D({ id }), 'normal', `${id} 不误中 → 普通`);
  }
  // 端到端：该中的仍中
  assert.equal(D({ id: 'expert-team-reviewer' }), 'logic');
  assert.equal(D({ id: 'ptc' }), 'normal');
  assert.equal(D({ id: 'visual-vision' }), 'multimodal');
  assert.equal(D({ id: 'test-engineer' }), 'logic');
  assert.equal(D({ id: '专家团-审查' }), 'logic');
  assert.equal(D({ id: 'expert-team-pm' }), 'logic');
  assert.equal(D({ id: 'npm', name: '审查员' }), 'logic', 'id 不误中但显示名命中 → 逻辑型');
  assert.equal(D({ id: 'npm', name: '识图' }), 'multimodal');
});

test('presetDefaultsOf：一批登记表行 → { id: 非普通的默认类型 }（字符串行/对象行、去重去空、显示名参与）；非数组 → {}', () => {
  const P = mod.presetDefaultsOf;
  assert.deepEqual(P(['reviewer', { id: 'vision-reader', name: '识图' }, { id: 'writer' }, { id: 'reviewer' }, '', { id: ' ' }, null, { name: 'planner' }]), {
    reviewer: 'logic', 'vision-reader': 'multimodal', planner: 'logic',
  }, '只收非普通项；去重保序；空/坏行丢弃；对象行按 id（缺 id 回落 name）');
  assert.deepEqual(P([]), {});
  assert.deepEqual(P(null), {});
  assert.deepEqual(P('reviewer'), {});
});

test('presetTaskMap 存储不碰默认：默认表不进文件、不进 get()；文件里只有用户 set 过的键', async () => {
  const p = path.join(os.tmpdir(), `api-master-ptm-default-${process.pid}-${Date.now()}.json`);
  nodeFs.rmSync(p, { force: true });
  const store = createPresetTaskMapStore({ statePath: p, fs: nodeFs });
  assert.deepEqual(store.get(), {}, '新用户：映射为空（默认由 defaultPresetTaskKind 现算，不在这里）');
  assert.equal(nodeFs.existsSync(p), false, '构造不落盘');
  assert.equal((await store.set({ reviewer: 'normal' })).ok, true, '只存用户改过的键（哪怕等于某预设的默认值也照存——是否等于默认由调用方判）');
  assert.deepEqual(JSON.parse(nodeFs.readFileSync(p, 'utf8')), { version: 1, presetTaskMap: { reviewer: 'normal' } }, '文件里只有这一个键，没有任何默认条目');
  assert.deepEqual(createPresetTaskMapStore({ statePath: p, fs: nodeFs }).get(), { reviewer: 'normal' }, '回载原样');
});


test('isSwitchActive 跨零点时段：22:00-08:00 → 23:00 与 03:00 在窗内，12:00 在窗外', () => {
  const sw = { provider: 'p', enabled: true, window: '22:00-08:00' };
  const min = (h, m) => h * 60 + m;
  assert.equal(isSwitchActive(sw, min(23, 0)), true, '23:00 在跨零点窗内');
  assert.equal(isSwitchActive(sw, min(3, 0)), true, '03:00 在跨零点窗内（次日段）');
  assert.equal(isSwitchActive(sw, min(22, 0)), true, '起点含');
  assert.equal(isSwitchActive(sw, min(8, 0)), false, '终点不含');
  assert.equal(isSwitchActive(sw, min(12, 0)), false, '12:00 在窗外');
  assert.equal(isSwitchActive({ ...sw, enabled: false }, min(23, 0)), false, '关闭恒不可用');
});

/* ---------- 禁用段 disabledWindows（约定：时间条＋成对滑块，可有多个时段；旧 window 只读兼容） ---------- */

const minOf = (h, m = 0) => h * 60 + m;

test('validateTimeSegment：合法段 → {start,end}；跨零点合法；终点 24:00 仅整点；零长段拒绝；越界/非法拒绝', () => {
  assert.deepEqual(validateTimeSegment('02:00-06:00'), { ok: true, value: { start: 120, end: 360 } });
  assert.deepEqual(validateTimeSegment('22:00-06:00'), { ok: true, value: { start: 1320, end: 360 } }, 'start>end＝跨零点，原样保留');
  assert.deepEqual(validateTimeSegment('22:00-24:00'), { ok: true, value: { start: 1320, end: 1440 } }, '终点 24:00＝当日结束');
  assert.deepEqual(validateTimeSegment('00:00-24:00'), { ok: true, value: { start: 0, end: 1440 } }, '全天禁用的写法');
  assert.deepEqual(validateTimeSegment('2:00-6:00'), { ok: true, value: { start: 120, end: 360 } }, '单位数小时/分钟宽松接受（同旧 window 正则），落盘经 formatTimeSegment 补零');
  assert.equal(formatTimeSegment(validateTimeSegment('2:5-6:00').value), '02:05-06:00', '补零输出');
  for (const [bad, re] of [
    ['02:00-02:00', /must differ/], ['24:00-06:00', /start out of range/], ['02:00-24:30', /end out of range/],
    ['02:00-25:00', /end out of range/], ['02:60-06:00', /start out of range/], ['2-6:00', /invalid time segment/],
    ['02-06', /invalid time segment/], ['', /invalid time segment/], [null, /must be a/], [42, /must be a/], [['02:00-06:00'], /must be a/],
  ]) {
    const r = validateTimeSegment(bad);
    assert.equal(r.ok, false, `应拒绝：${JSON.stringify(bad)}`);
    assert.match(r.errors.join(';'), re, `错误文案：${JSON.stringify(bad)}`);
  }
  assert.equal(formatTimeSegment({ start: 1320, end: 1440 }), '22:00-24:00', '1440 格式化为 24:00');
});

test('mergeDisabledSegments：重叠/相邻合并；跨零点拆合；首尾相接接回跨零点一段；全天；零长忽略；按起点排序', () => {
  const seg = (start, end) => ({ start, end });
  assert.deepEqual(mergeDisabledSegments([seg(minOf(12), minOf(13)), seg(minOf(13), minOf(14))]), [seg(720, 840)], '相邻（13:00 相接）合并为 12:00-14:00');
  assert.deepEqual(mergeDisabledSegments([seg(minOf(12), minOf(14)), seg(minOf(13), minOf(15))]), [seg(720, 900)], '重叠合并');
  assert.deepEqual(mergeDisabledSegments([seg(minOf(2), minOf(6)), seg(minOf(12), minOf(13))]), [seg(120, 360), seg(720, 780)], '不相交保持两段，按起点排序');
  assert.deepEqual(mergeDisabledSegments([seg(minOf(22), minOf(2)), seg(minOf(23), minOf(1))]), [seg(1320, 120)], '跨零点段与同向跨零点段合并为 22:00-02:00');
  assert.deepEqual(mergeDisabledSegments([seg(minOf(23), minOf(24)), seg(minOf(0), minOf(1))]), [seg(1380, 60)], '23:00-24:00 与 00:00-01:00 接回跨零点一段 23:00-01:00');
  assert.deepEqual(mergeDisabledSegments([seg(minOf(22), minOf(24)), seg(minOf(0), minOf(6)), seg(minOf(6), minOf(6, 30))]), [seg(1320, 390)], '22:00-24:00 ∪ 00:00-06:00 ∪ 06:00-06:30 → 22:00-06:30');
  assert.deepEqual(mergeDisabledSegments([seg(0, 720), seg(720, 1440)]), [seg(0, 1440)], '00:00-12:00 ∪ 12:00-24:00 → 全天一段（不接回）');
  assert.deepEqual(mergeDisabledSegments([seg(0, 100), seg(200, 300), seg(1300, 1440)]), [seg(200, 300), seg(1300, 100)], '首段起 0、末段止 1440 → 接回 [1300,100]，中间段保持且仍按起点序');
  assert.deepEqual(mergeDisabledSegments([seg(300, 300), seg(120, 360)]), [seg(120, 360)], '零长段忽略');
  assert.deepEqual(mergeDisabledSegments([]), []);
  assert.deepEqual(mergeDisabledSegments(null), []);
  assert.deepEqual(mergeDisabledSegments([{ start: 1.5, end: 2 }, { start: 1 }]), [], '非整数字段忽略');
});

test('isMinuteInSegments：同日段起点含终点不含；跨零点段两侧命中；多段任一命中', () => {
  const segs = [{ start: 120, end: 360 }, { start: 1320, end: 60 }]; // 02:00-06:00 与 22:00-01:00
  assert.equal(isMinuteInSegments(segs, 120), true, '02:00 含');
  assert.equal(isMinuteInSegments(segs, 359), true, '05:59 含');
  assert.equal(isMinuteInSegments(segs, 360), false, '06:00 不含');
  assert.equal(isMinuteInSegments(segs, 1320), true, '22:00 跨零点段起点含');
  assert.equal(isMinuteInSegments(segs, 30), true, '00:30 落在次日段');
  assert.equal(isMinuteInSegments(segs, 60), false, '01:00 终点不含');
  assert.equal(isMinuteInSegments(segs, 720), false, '12:00 两段都不在');
  assert.equal(isMinuteInSegments([], 720), false);
  assert.equal(isMinuteInSegments([{ start: 300, end: 300 }], 300), false, '零长段不命中');
  assert.equal(isMinuteInSegments(segs, NaN), false, '非法分钟 false');
});

test('availableSegmentsOf：禁用段补集按线性切分（不接回跨零点）；无禁用→全天；全天禁用→空', () => {
  const seg = (start, end) => ({ start, end });
  assert.deepEqual(availableSegmentsOf([]), [seg(0, 1440)], '无禁用 → 全天一段');
  assert.deepEqual(availableSegmentsOf([seg(120, 360)]), [seg(0, 120), seg(360, 1440)], '02:00-06:00 禁用 → 可用 00:00-02:00, 06:00-24:00');
  assert.deepEqual(availableSegmentsOf([seg(1320, 480)]), [seg(480, 1320)], '22:00-08:00 禁用 → 可用 08:00-22:00');
  assert.deepEqual(availableSegmentsOf([seg(0, 1440)]), [], '全天禁用 → 无可用段');
  assert.deepEqual(availableSegmentsOf([seg(0, 720), seg(720, 1440)]), [], '两段相接覆盖全天 → 无可用段');
});

test('legacyWindowToDisabled：旧 window 可用时段取补集恰一段；S-S（旧口径全天）→ []；null/空白 → []；非法 → ok:false', () => {
  assert.deepEqual(legacyWindowToDisabled('09:00-18:00'), { ok: true, value: [{ start: 1080, end: 540 }] }, '可用 09-18 → 禁用 18:00-09:00（跨零点一段）');
  assert.deepEqual(legacyWindowToDisabled('22:00-06:00'), { ok: true, value: [{ start: 360, end: 1320 }] }, '可用 22-06 → 禁用 06:00-22:00（同日一段）');
  assert.deepEqual(legacyWindowToDisabled('9:5-18:00'), { ok: true, value: [{ start: 1080, end: 545 }] }, '先补零再取补集');
  assert.deepEqual(legacyWindowToDisabled('09:00-09:00'), { ok: true, value: [] }, '起止相等＝全天可用 → 无禁用段');
  assert.deepEqual(legacyWindowToDisabled('00:00-23:59'), { ok: true, value: [{ start: 1439, end: 0 }] }, '补集为 23:59-00:00 一分钟段');
  assert.deepEqual(legacyWindowToDisabled(null), { ok: true, value: [] });
  assert.deepEqual(legacyWindowToDisabled(''), { ok: true, value: [] });
  assert.equal(legacyWindowToDisabled('25:00-99:00').ok, false, '非法串 ok:false');
});

test('disabledSegmentsOf：disabledWindows 优先；缺席时读旧 window；两者皆无 → []；任一非法 → invalid-window', () => {
  assert.deepEqual(disabledSegmentsOf({ enabled: true, disabledWindows: ['02:00-06:00', '05:00-07:00'], window: '09:00-18:00' }), { ok: true, segments: [{ start: 120, end: 420 }] }, '新字段优先（旧 window 忽略），重叠合并');
  assert.deepEqual(disabledSegmentsOf({ enabled: true, window: '09:00-18:00' }), { ok: true, segments: [{ start: 1080, end: 540 }] }, '只有旧字段 → 补集');
  assert.deepEqual(disabledSegmentsOf({ enabled: true, window: null }), { ok: true, segments: [] });
  assert.deepEqual(disabledSegmentsOf({ enabled: true }), { ok: true, segments: [] }, '两者皆无 → 全天可用');
  assert.deepEqual(disabledSegmentsOf({ enabled: true, disabledWindows: null }), { ok: true, segments: [] }, 'disabledWindows:null 视作 []');
  const notArray = disabledSegmentsOf({ enabled: true, disabledWindows: '02:00-06:00' });
  assert.equal(notArray.ok, false);
  assert.equal(notArray.reason, 'invalid-window', '非数组 → invalid-window');
  assert.match(notArray.errors.join(';'), /must be an array/);
  const zero = disabledSegmentsOf({ enabled: true, disabledWindows: ['02:00-02:00'] });
  assert.equal(zero.ok, false);
  assert.equal(zero.reason, 'invalid-window', '零长段 → invalid-window');
  const legacyBad = disabledSegmentsOf({ enabled: true, window: '25:00-99:00' });
  assert.equal(legacyBad.ok, false);
  assert.equal(legacyBad.reason, 'invalid-window', '旧字段非法 → invalid-window');
  assert.deepEqual(disabledSegmentsOf(null), { ok: true, segments: [] });
});

test('switchTimeVerdict / isSwitchActive（disabledWindows 口径）：不在任一禁用段可用；跨零点段两侧禁用；非法字段不可用；多段合并', () => {
  const night = { enabled: true, disabledWindows: ['22:00-06:00'] };
  assert.deepEqual(switchTimeVerdict(night, minOf(12)), { within: true, reason: 'inside' });
  assert.deepEqual(switchTimeVerdict(night, minOf(23)), { within: false, reason: 'outside' }, '22:00-06:00 跨零点：23:00 禁用');
  assert.deepEqual(switchTimeVerdict(night, minOf(3)), { within: false, reason: 'outside' }, '03:00 禁用（次日段）');
  assert.deepEqual(switchTimeVerdict(night, minOf(6)), { within: true, reason: 'inside' }, '06:00 终点不含 → 可用');
  assert.equal(isSwitchActive(night, minOf(22)), false, '起点含 → 禁用');
  assert.equal(isSwitchActive({ enabled: false, disabledWindows: [] }, minOf(12)), false, '关闭恒不可用');
  assert.deepEqual(switchTimeVerdict({ enabled: true, disabledWindows: [] }, minOf(12)), { within: true, reason: 'all-day' }, '无禁用段 → all-day');
  assert.deepEqual(switchTimeVerdict({ enabled: true }, minOf(12)), { within: true, reason: 'all-day' }, '字段缺席 → all-day');
  const multi = { enabled: true, disabledWindows: ['02:00-06:00', '12:00-13:00'] };
  assert.equal(isSwitchActive(multi, minOf(3)), false, '多段：第一段禁用');
  assert.equal(isSwitchActive(multi, minOf(12, 30)), false, '多段：第二段禁用');
  assert.equal(isSwitchActive(multi, minOf(8)), true, '多段：段外可用');
  assert.equal(isSwitchActive({ enabled: true, disabledWindows: ['00:00-24:00'] }, minOf(12)), false, '全天禁用 → 恒不可用');
  assert.equal(isSwitchActive({ enabled: true, disabledWindows: ['22:00-24:00'] }, minOf(23, 30)), false, '24:00 终点：23:30 禁用');
  assert.equal(isSwitchActive({ enabled: true, disabledWindows: ['22:00-24:00'] }, minOf(12)), true, '24:00 终点：12:00 可用');
  assert.match(switchTimeVerdict({ enabled: true, disabledWindows: ['02:00-02:00'] }, minOf(12)).reason, /invalid-window/, '非法字段 → 不可用（防偷跑口径）');
  assert.equal(switchTimeVerdict({ enabled: true, disabledWindows: ['02:00-02:00'] }, minOf(12)).within, false);
  assert.equal(switchTimeVerdict(night, 'nope').reason, 'invalid-now', '非法 now → invalid-now（带段时才解析 now）');
  assert.equal(switchTimeVerdict(night, 'nope').within, false);
  assert.equal(switchTimeVerdict({ enabled: true, disabledWindows: [] }, 'nope').reason, 'all-day', '无禁用段时 now 不参与判定（同旧 isWithinWindow(null,·) 先返回 all-day 的顺序）');
  assert.deepEqual(switchTimeVerdict(night, new Date(2026, 11, 2, 23, 0)), { within: false, reason: 'outside' }, 'Date 形态 now');
  assert.equal(isSwitchActive(night, 1.5), isSwitchActive(night, null), 'nowMinute 非整数沿用历史口径取当前时间');
});

test('validateModelPool / normalizeModelPool：disabledWindows 校验与归一（只写 disabledWindows，旧 window 转补集段）', () => {
  assert.equal(validateModelPool(samplePool({ apiSwitches: [{ provider: 'a', enabled: true, disabledWindows: ['22:00-06:00', '02:00-04:00'] }] })).ok, true, '合法多段通过');
  const bad = validateModelPool(samplePool({ apiSwitches: [{ provider: 'a', enabled: true, disabledWindows: ['02:00-02:00'] }] }));
  assert.equal(bad.ok, false);
  assert.match(bad.errors.join(';'), /apiSwitches\[0\]\.disabledWindows: .*must differ/);
  const notArray = validateModelPool(samplePool({ apiSwitches: [{ provider: 'a', enabled: true, disabledWindows: 'x' }] }));
  assert.match(notArray.errors.join(';'), /disabledWindows must be an array/);
  assert.equal(validateModelPool(samplePool({ apiSwitches: [{ provider: 'a', enabled: true, disabledWindows: null }] })).ok, true, 'disabledWindows:null 视作 []');
  const legacy = normalizeModelPool(samplePool({ apiSwitches: [{ provider: 'a', enabled: true, window: '09:00-18:00' }] }));
  assert.deepEqual(legacy.data.apiSwitches, [{ provider: 'a', enabled: true, disabledWindows: ['18:00-09:00'] }], '旧 window → 补集段，不再写 window');
  const merged = normalizeModelPool(samplePool({ apiSwitches: [{ provider: 'a', enabled: true, disabledWindows: ['12:00-13:00', '13:00-14:00', '22:00-24:00', '00:00-02:00'] }] }));
  assert.deepEqual(merged.data.apiSwitches, [{ provider: 'a', enabled: true, disabledWindows: ['12:00-14:00', '22:00-02:00'] }], '相邻合并、跨零点接回、按起点排序');
  const none = normalizeModelPool(samplePool({ apiSwitches: [{ provider: 'a', enabled: true }] }));
  assert.deepEqual(none.data.apiSwitches, [{ provider: 'a', enabled: true, disabledWindows: [] }], '字段缺席 → []');
});

test('validateModelPool / normalizeModelPool：apis（API 级覆盖，约定 两层）——校验、normalize 剥 inherit 多余字段、去重、非法拒收', () => {
  // 合法：inherit:false 带 enabled+disabledWindows；inherit:true 可带但忽略；缺省/空数组合法
  assert.equal(validateModelPool(samplePool({ apiSwitches: [{ provider: 'a', enabled: true, apis: [
    { model: 'm1', inherit: false, enabled: false, disabledWindows: ['02:00-06:00'] },
    { model: 'm2', inherit: true },
  ] }] })).ok, true, '合法 apis');
  assert.equal(validateModelPool(samplePool({ apiSwitches: [{ provider: 'a', enabled: true, apis: [] }] })).ok, true, '空数组合法');
  assert.equal(validateModelPool(samplePool({ apiSwitches: [{ provider: 'a', enabled: true, apis: [{ model: 'm1', inherit: false }] }] })).ok, true, 'inherit:false 缺 enabled/disabledWindows 合法');
  // 非法
  const nonArr = validateModelPool(samplePool({ apiSwitches: [{ provider: 'a', enabled: true, apis: 'x' }] }));
  assert.match(nonArr.errors.join(';'), /apis must be an array/);
  const badModel = validateModelPool(samplePool({ apiSwitches: [{ provider: 'a', enabled: true, apis: [{ model: '  ', inherit: true }] }] }));
  assert.match(badModel.errors.join(';'), /apis\[0\]\.model must be a non-empty string/);
  const dupModel = validateModelPool(samplePool({ apiSwitches: [{ provider: 'a', enabled: true, apis: [{ model: 'm1', inherit: true }, { model: 'm1', inherit: false }] }] }));
  assert.match(dupModel.errors.join(';'), /apis\[1\]\.model duplicated: m1/);
  const badInherit = validateModelPool(samplePool({ apiSwitches: [{ provider: 'a', enabled: true, apis: [{ model: 'm1', inherit: 'yes' }] }] }));
  assert.match(badInherit.errors.join(';'), /\.inherit must be a boolean/);
  const badApiWindow = validateModelPool(samplePool({ apiSwitches: [{ provider: 'a', enabled: true, apis: [{ model: 'm1', inherit: false, disabledWindows: ['02:00-02:00'] }] }] }));
  assert.match(badApiWindow.errors.join(';'), /apis\[0\]\.disabledWindows: .*must differ/);
  const badApiEnabled = validateModelPool(samplePool({ apiSwitches: [{ provider: 'a', enabled: true, apis: [{ model: 'm1', inherit: false, enabled: 'yes' }] }] }));
  assert.match(badApiEnabled.errors.join(';'), /apis\[0\]\.enabled must be a boolean or 'blocked' when inherit=false/);
  // normalize：inherit:true 剥多余字段；inherit:false 归一时段；缺省 → 不输出 apis 字段
  const norm = normalizeModelPool(samplePool({ apiSwitches: [{ provider: 'a', enabled: true, apis: [
    { model: 'm1', inherit: false, enabled: true, disabledWindows: ['12:00-13:00', '13:00-14:00'] },
    { model: 'm2', inherit: true, enabled: false, disabledWindows: ['09:00-10:00'] },
  ] }] }));
  assert.deepEqual(norm.data.apiSwitches, [{ provider: 'a', enabled: true, disabledWindows: [], apis: [
    { model: 'm1', inherit: false, enabled: true, disabledWindows: ['12:00-14:00'] },
    { model: 'm2', inherit: true },
  ] }], 'inherit:true 剥 enabled/disabledWindows；inherit:false 段相邻合并格式化；apis 保序（m1<m2）');
  const none = normalizeModelPool(samplePool({ apiSwitches: [{ provider: 'a', enabled: true }] }));
  assert.equal(Object.prototype.hasOwnProperty.call(none.data.apiSwitches[0], 'apis'), false, '无 apis 字段 → 不输出 apis');
});

test('勾选态标记（1.0.13）：validate 接受布尔 availIndependent/windowsInherited、非布尔拒收；normalize 原样写穿（缺键不发明）；windowsInherited:true + 保留 disabledWindows 不丢；store 往返保真', async () => {
  const ok = validateModelPool(samplePool({ apiSwitches: [{ provider: 'a', enabled: true, apis: [
    { model: 'm1', inherit: false, enabled: true, disabledWindows: ['02:00-06:00'], availIndependent: false, windowsInherited: true },
  ] }] }));
  assert.equal(ok.ok, true, JSON.stringify(ok.errors ?? []));
  assert.match(validateModelPool(samplePool({ apiSwitches: [{ provider: 'a', enabled: true, apis: [{ model: 'm1', inherit: false, availIndependent: 'yes' }] }] })).errors.join(';'), /availIndependent must be a boolean/);
  assert.match(validateModelPool(samplePool({ apiSwitches: [{ provider: 'a', enabled: true, apis: [{ model: 'm1', inherit: false, windowsInherited: 1 }] }] })).errors.join(';'), /windowsInherited must be a boolean/);
  const norm = normalizeModelPool(samplePool({ apiSwitches: [{ provider: 'a', enabled: true, apis: [
    { model: 'm1', inherit: false, enabled: true, disabledWindows: ['02:00-06:00'], availIndependent: false, windowsInherited: true },
    { model: 'm2', inherit: false, enabled: true },
  ] }] }));
  assert.equal(norm.ok, true, JSON.stringify(norm.errors ?? []));
  assert.deepEqual(norm.data.apiSwitches[0].apis, [
    { model: 'm1', inherit: false, enabled: true, disabledWindows: ['02:00-06:00'], availIndependent: false, windowsInherited: true },
    { model: 'm2', inherit: false, enabled: true },
  ], '保留段 + 两个显式标记写穿；缺标记不发明键（旧形态零漂移）');
  const dir = tmpDir();
  const statePath = path.join(dir, 'mp-flags.json');
  const store = createModelPoolStore({ statePath });
  const r = await store.set({ apiSwitches: [{ provider: 'p1', enabled: true, disabledWindows: [], apis: [{ model: 'mA', inherit: false, enabled: true, disabledWindows: ['02:00-06:00'], availIndependent: false, windowsInherited: true }] }], pools: { logic: [], normal: [], multimodal: [] } });
  assert.equal(r.ok, true, JSON.stringify(r.errors ?? []));
  const onDisk = JSON.parse(nodeFs.readFileSync(statePath, 'utf8')).modelPool.apiSwitches[0].apis[0];
  assert.deepEqual(onDisk, { model: 'mA', inherit: false, enabled: true, disabledWindows: ['02:00-06:00'], availIndependent: false, windowsInherited: true }, 'store 往返：保留段与勾选态标记原样落盘回载');
});

test('normalizeApiOverrides 时段字段保真（语义解耦）：inherit=false 缺 disabledWindows 字段 → 输出不带该键（＝时段继承 provider，旧实现会发明空数组，本用例对旧代码红）；空数组 → 保留空数组（存在空数组≠缺字段）；validate 两种形态都放行', () => {
  const out = normalizeApiOverrides([
    { model: 'm1', inherit: false, enabled: true }, // 字段缺省 → 时段继承 provider
    { model: 'm2', inherit: false, enabled: false, disabledWindows: [] }, // 字段存在空数组 → 独立且无自有时段
    { model: 'm3', inherit: false, enabled: true, disabledWindows: ['02:00-06:00'] },
  ]).apis;
  assert.deepEqual(out, [
    { model: 'm1', inherit: false, enabled: true },
    { model: 'm2', inherit: false, enabled: false, disabledWindows: [] },
    { model: 'm3', inherit: false, enabled: true, disabledWindows: ['02:00-06:00'] },
  ], '缺字段 → 不发明键；空数组 → 保真写回；有时段 → 归一');
  assert.equal(Object.hasOwn(out[0], 'disabledWindows'), false, 'm1 输出无 disabledWindows 键（保真缺省＝继承）');
  assert.equal(Object.hasOwn(out[1], 'disabledWindows'), true, 'm2 输出保留 disabledWindows 键（保真空数组）');
  assert.equal(validateModelPool(samplePool({ apiSwitches: [{ provider: 'a', enabled: true, apis: [{ model: 'm1', inherit: false, enabled: true }] }] })).ok, true, 'validate：字段缺省合法（时段继承 provider）');
});

test('存储往返（语义解耦）：inherit=false 无 disabledWindows 字段的条目经 store.set → 盘上 JSON 仍无该键（旧行为发明空数组即红）；已有空数组不漂移', async () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'mp-absent-win.json');
  const store = createModelPoolStore({ statePath });
  const r = await store.set({ apiSwitches: [{ provider: 'p1', enabled: true, disabledWindows: [], apis: [{ model: 'mA', inherit: false, enabled: false }] }], pools: { logic: [], normal: [], multimodal: [] } });
  assert.equal(r.ok, true, JSON.stringify(r.errors ?? []));
  const onDisk = JSON.parse(nodeFs.readFileSync(statePath, 'utf8')).modelPool.apiSwitches[0].apis[0];
  assert.deepEqual(Object.keys(onDisk).sort(), ['enabled', 'inherit', 'model'], '盘上条目只有 model/inherit/enabled 三键——字段缺省保真（不发明 disabledWindows 空数组）');
  const r2 = await store.set({ apiSwitches: [{ provider: 'p1', enabled: true, disabledWindows: [], apis: [{ model: 'mA', inherit: false, enabled: true, disabledWindows: [] }] }], pools: { logic: [], normal: [], multimodal: [] } });
  assert.equal(r2.ok, true, JSON.stringify(r2.errors ?? []));
  const onDisk2 = JSON.parse(nodeFs.readFileSync(statePath, 'utf8')).modelPool.apiSwitches[0].apis[0];
  assert.deepEqual(onDisk2.disabledWindows, [], '已有空数组 → 保留空数组（存量配置不漂移、不删除）');
});

test('computeCandidates（disabledWindows 口径）：落在禁用段的 provider 剔除记 outside-window；旧 window 数据同口径', () => {
  const mp = {
    apiSwitches: [
      { provider: 'a', enabled: true, disabledWindows: ['12:00-13:00'] },
      { provider: 'b', enabled: true, disabledWindows: ['22:00-06:00'] },
      { provider: 'c', enabled: true, window: '09:00-17:00' }, // 旧数据兼容
    ],
    pools: { logic: [{ provider: 'a', model: 'ma' }, { provider: 'b', model: 'mb' }, { provider: 'c', model: 'mc' }], normal: [], multimodal: [] },
  };
  const noon = computeCandidates(mp, { nowMinute: minOf(12, 30) });
  assert.deepEqual(noon.logic.rows.map((e) => e.provider), ['b', 'c'], '12:30：a 在禁用段；b 段外、c 旧 window 09-17 窗内 → 可用');
  assert.deepEqual(noon.logic.excluded, [{ provider: 'a', reason: 'outside-window' }]);
  const night = computeCandidates(mp, { nowMinute: minOf(23) });
  assert.deepEqual(night.logic.rows.map((e) => e.provider), ['a'], '23:00：b 在跨零点禁用段、c 旧 window 窗外，只有 a');
  assert.deepEqual(night.logic.excluded, [{ provider: 'b', reason: 'outside-window' }, { provider: 'c', reason: 'outside-window' }]);
  const morning = computeCandidates(mp, { nowMinute: minOf(10) });
  assert.deepEqual(morning.logic.rows.map((e) => e.provider), ['a', 'b', 'c'], '10:00：a、b 段外，c 旧 window 窗内 → 全可用');
  assert.deepEqual(morning.logic.excluded, []);
});

/* ---------- 静默重试提示开关（silentNotices，新增可选键；约定同日默认开启） ---------- */

test('silentNotices schema（默认开启）：缺键/null/true 放行且不落键；显式 false 落 silentNotices:false；非布尔拒', () => {
  assert.equal(validateModelPool(samplePool()).ok, true, '旧形态无此键 → 校验通过（schema 兼容，缺省＝静默开）');
  assert.equal(validateModelPool(samplePool({ silentNotices: null })).ok, true, 'null 视作缺省开');
  assert.equal(validateModelPool(samplePool({ silentNotices: true })).ok, true);
  assert.equal(validateModelPool(samplePool({ silentNotices: false })).ok, true);
  const bad = validateModelPool(samplePool({ silentNotices: 'yes' }));
  assert.equal(bad.ok, false, '非布尔拒收');
  assert.ok(bad.errors.some((e) => e.includes('silentNotices')), '错误信息指名 silentNotices');
  const off = normalizeModelPool(samplePool()).data;
  assert.equal(Object.prototype.hasOwnProperty.call(off, 'silentNotices'), false, '缺省 → 不落键（键缺席＝缺省开，旧存储形态不变）');
  assert.equal(normalizeModelPool(samplePool({ silentNotices: true })).data.silentNotices === false, false, '显式 true → 不落键（缺省开）');
  assert.equal(normalizeModelPool(samplePool({ silentNotices: null })).data.silentNotices === false, false, 'null → 不落键（缺省开）');
  const disabled = normalizeModelPool(samplePool({ silentNotices: false })).data;
  assert.equal(disabled.silentNotices, false, '显式 false → 落键（显式关闭跨升级持久）');
  assert.deepEqual(disabled.apiSwitches, normalizeModelPool(samplePool()).data.apiSwitches, '开关键不影响其余归一');
});

test('silentNotices store（默认开启）：未配置/缺键读＝静默；显式 false 可写可读、落盘、回载保持；未携带键的覆盖写粘滞保留显式 false；显式 true 回到缺省开；旧文件（无此键）＝静默不报错', async () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'mp-silent.json');
  const store = createModelPoolStore({ statePath });
  // 未配置 → get() 返回 null → 读开关＝静默（缺省 true，钩子侧 `!== false` 判据）
  assert.equal(store.get()?.silentNotices !== false, true, '未配置 → 静默（缺省开）');
  // 显式 false：写 → 落盘 → 回载保持（显式关闭跨升级持久）
  const saved = await store.set({ ...samplePool(), silentNotices: false });
  assert.equal(saved.ok, true, JSON.stringify(saved.errors ?? []));
  assert.equal(saved.data.silentNotices, false);
  assert.equal(JSON.parse(nodeFs.readFileSync(statePath, 'utf8')).modelPool.silentNotices, false, '落盘含 silentNotices:false');
  store.load();
  assert.equal(store.get().silentNotices, false, '回载保持显式关闭');
  // 不携带此键的覆盖写（池保存/池清洗等写方）→ 粘滞保留显式 false（若被抹回缺省开即本用例红）
  const kept = await store.set(samplePool());
  assert.equal(kept.ok, true);
  assert.equal(kept.data.silentNotices, false, '未携带键的 set 保留盘上显式 false');
  store.load();
  assert.equal(store.get().silentNotices, false, '粘滞保留后回载仍是 false');
  // 显式 true → 开启（键不落盘＝缺省开）
  const enabled = await store.set({ ...samplePool(), silentNotices: true });
  assert.equal(enabled.ok, true);
  assert.equal(Object.prototype.hasOwnProperty.call(enabled.data, 'silentNotices'), false, '显式 true → 键不落盘（缺省开）');
  store.load();
  assert.equal(store.get()?.silentNotices !== false, true, '显式 true 后读取＝静默（键缺席＝缺省开）');
  // 旧文件（无此键）回载不报错、读＝静默（缺省开；升级前未配置的用户升级后默认静默）
  const legacyPath = path.join(dir, 'mp-legacy.json');
  nodeFs.writeFileSync(legacyPath, JSON.stringify({ version: MODEL_POOL_VERSION, modelPool: samplePool() }), 'utf8');
  const legacy = createModelPoolStore({ statePath: legacyPath });
  assert.equal(legacy.get()?.silentNotices !== false, true, '旧文件无此键 → 静默，不报错');
});

/* ---------- 时段停用与按序号缓存（元素双形态 string|object、enabled:false 当不存在、缓存键按模型隔离） ---------- */

const stopped = (start, end) => ({ start, end, enabled: false });

test('时段双形态：validateDisabledWindowEntry 字符串＝启用、{start,end,enabled:false}＝停用；enabled:true 对象按启用；enabled 非布尔/越界/零长拒收', () => {
  // 字符串（旧形态）：启用，归一后仍是字符串
  assert.deepEqual(validateDisabledWindowEntry('2:5-6:00'), { ok: true, value: { start: 125, end: 360, enabled: true, entry: '02:05-06:00' } }, '宽松解析并补零，存储形态不变');
  // 对象形态：停用
  assert.deepEqual(validateDisabledWindowEntry({ start: '22:00', end: '06:00', enabled: false }), { ok: true, value: { start: 1320, end: 360, enabled: false, entry: { start: '22:00', end: '06:00', enabled: false } } }, '停用段对象保留原时刻');
  // 对象形态：enabled 缺省＝启用 → 归一成字符串（旧版本可读）
  assert.deepEqual(validateDisabledWindowEntry({ start: '02:00', end: '06:00' }), { ok: true, value: { start: 120, end: 360, enabled: true, entry: '02:00-06:00' } }, '对象缺 enabled ＝ 启用，归一写回字符串');
  assert.deepEqual(validateDisabledWindowEntry({ start: '02:00', end: '06:00', enabled: true }).value.entry, '02:00-06:00', 'enabled:true 同字符串形态');
  // 终点 24:00
  assert.deepEqual(validateDisabledWindowEntry({ start: '00:00', end: '24:00', enabled: false }).value.entry, { start: '00:00', end: '24:00', enabled: false });
  // 拒收
  for (const [bad, re] of [
    [42, /must be a/], [null, /must be a/], [{}, /invalid time segment start/],
    [{ start: '02:00', end: '25:00' }, /invalid time segment end/], [{ start: '02:00', end: '24:30' }, /invalid time segment end/],
    [{ start: '02:00', end: 360 }, /invalid time segment end/], [{ start: '02:00', end: '02:00' }, /must differ/],
    [{ start: '02:00', end: '06:00', enabled: 'yes' }, /enabled must be a boolean/],
  ]) {
    const r = validateDisabledWindowEntry(bad);
    assert.equal(r.ok, false, `应拒收：${JSON.stringify(bad)}`);
    assert.match(r.errors.join(';'), re, `错误文案：${JSON.stringify(bad)}`);
  }
});

test('时段双形态：validateDisabledWindows 返回生效段（value）与存储形态（entries）——启用段合并排序为字符串在前、停用段对象在后', () => {
  const r = validateDisabledWindows(['22:00-06:00', { start: '12:00', end: '13:00', enabled: false }, '12:30-14:00', { start: '20:00', end: '21:00' }]);
  assert.equal(r.ok, true);
  // 生效段：22:00-06:00 跨零点 + 12:30-14:00 + 20:00-21:00（缺 enabled 的对象＝启用；停用段 12:00-13:00 不参与）
  assert.deepEqual(r.value, [{ start: 750, end: 840 }, { start: 1200, end: 1260 }, { start: 1320, end: 360 }], 'value＝生效段归一（停用段当不存在）');
  // 存储形态：启用段字符串在前（合并排序），停用段对象按原相对顺序在后
  assert.deepEqual(r.entries, ['12:30-14:00', '20:00-21:00', '22:00-06:00', { start: '12:00', end: '13:00', enabled: false }], 'entries＝存储形态');
  // 全旧字符串：entries 全字符串＝旧存储形态零变化
  const legacy = validateDisabledWindows(['02:00-06:00', '05:00-07:00']);
  assert.deepEqual(legacy.entries, ['02:00-07:00'], '纯字符串输入 → 归一后仍全字符串（旧形态不变）');
  assert.deepEqual(legacy.value, [{ start: 120, end: 420 }]);
  // 非法元素带下标
  const bad = validateDisabledWindows(['02:00-02:00']);
  assert.equal(bad.ok, false);
  assert.match(bad.errors.join(';'), /disabledWindows\[0\]: .*must differ/);
  assert.deepEqual(validateDisabledWindows(null), { ok: true, value: [], entries: [] });
});

test('回归用例（停用判定）：enabled:false 的时段当不存在——落在停用段内不判 outside-window（删掉 enabled 判定此用例即红）', () => {
  // 12:00 落在停用段 12:00-13:00 内：停用段不参与判定 → within
  const onlyStopped = { enabled: true, disabledWindows: [{ start: '12:00', end: '13:00', enabled: false }] };
  assert.deepEqual(switchTimeVerdict(onlyStopped, 720), { within: true, reason: 'all-day' }, '只有停用段 ＝ 无生效段 → all-day');
  // 混合：生效段 02:00-06:00 + 停用段 12:00-13:00：12:30 可用、03:00 仍禁用
  const mixed = { enabled: true, disabledWindows: ['02:00-06:00', { start: '12:00', end: '13:00', enabled: false }] };
  assert.deepEqual(switchTimeVerdict(mixed, 750), { within: true, reason: 'inside' }, '12:30 落停用段 → 可用（当不存在）');
  assert.equal(isSwitchActive(mixed, 180), false, '03:00 落生效段 → 仍禁用');
  // 归一后停用段仍保留在存储里（删掉 enabled 判定把它当生效段的话，value 会含 12:00-13:00 → 12:30 变 outside，本用例红）
  assert.deepEqual(validateDisabledWindows(mixed.disabledWindows).value, [{ start: 120, end: 360 }], '生效段只含启用段');
});

test('时段缓存键：provider::model——不同模型键不同、provider 级用 _provider_ 占位（删掉 cacheKey 的 model 部分此用例即红）', () => {
  assert.equal(disabledWindowCacheKey('p1', 'mA'), 'p1::mA', 'API 级键＝provider::model');
  assert.equal(disabledWindowCacheKey('p1', 'mB'), 'p1::mB', '不同 model → 不同键（互不影响）');
  assert.equal(disabledWindowCacheKey('p1'), `p1::${DISABLED_WINDOW_PROVIDER_SLOT}`, 'provider 级键用占位');
  assert.equal(disabledWindowCacheKey('p1', null), `p1::${DISABLED_WINDOW_PROVIDER_SLOT}`);
  assert.equal(disabledWindowCacheKey('p1', ''), `p1::${DISABLED_WINDOW_PROVIDER_SLOT}`, '空串 model 视作 provider 级');
  assert.notEqual(disabledWindowCacheKey('p1', 'mA'), disabledWindowCacheKey('p1'), 'API 级与 provider 级键必不同');
  assert.notEqual(disabledWindowCacheKey('p1', 'mA'), disabledWindowCacheKey('p2', 'mA'), '不同 provider 也不同键');
  assert.equal(DISABLED_WINDOW_CACHE_LIMIT, 10, '缓存槽位上限 10');
});

test('时段缓存清洗：sanitize 只留合法键/槽位/时段串；坏形态丢弃不抛错；上限外的槽位丢弃', () => {
  const clean = sanitizeDisabledWindowCache({
    'p1::mA': { 0: '2:5-6:00', '1': '22:00-24:00', 9: '00:00-24:00', 10: '01:00-02:00', bad: 'x', '-1': '01:00-02:00', 2: 'nonsense', 3: 42 },
    'p1::mB': { 0: '08:00-09:00' },
    nokey: { 0: '01:00-02:00' },
    broken: 'not-an-object',
    empty: {},
  });
  assert.deepEqual(clean, {
    'p1::mA': { 0: '02:05-06:00', 1: '22:00-24:00', 9: '00:00-24:00' },
    'p1::mB': { 0: '08:00-09:00' },
  }, '槽位 10/-1/非整数丢弃；非法时段丢弃；无 "::" 键丢弃；空表丢弃；其余归一补零');
  assert.deepEqual(sanitizeDisabledWindowCache(null), {});
  assert.deepEqual(sanitizeDisabledWindowCache('x'), {});
});

test('时段缓存推导：本次仍在取本次值；本次删除取上次值（删了再建能回填）；清空不删缓存；客户端提交的缓存被忽略', async () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'mp-cache.json');
  const store = createModelPoolStore({ statePath });
  const sw = (disabledWindows) => [{ provider: 'p1', enabled: true, disabledWindows, apis: [
    { model: 'mA', inherit: false, enabled: true, disabledWindows },
    { model: 'mB', inherit: false, enabled: true, disabledWindows: [] },
  ] }];
  // 第一次保存：两段（provider 级与 mA 同形）
  const r1 = await store.set({ apiSwitches: sw(['02:00-06:00', '22:00-23:00']), pools: { logic: [], normal: [], multimodal: [] } });
  assert.equal(r1.ok, true, JSON.stringify(r1.errors ?? []));
  const c1 = r1.data.disabledWindowCache;
  assert.deepEqual(c1['p1::_provider_'], { 0: '02:00-06:00', 1: '22:00-23:00' }, 'provider 级两槽');
  assert.deepEqual(c1['p1::mA'], { 0: '02:00-06:00', 1: '22:00-23:00' }, 'mA 独立键两槽');
  assert.equal(c1['p1::mB'], undefined, '无时段的键不落缓存');
  // 第二次保存：删掉第二段（第一段换时刻）→ 槽0 取本次新值、槽1 取上次值（删了再建能回填）
  const r2 = await store.set({ apiSwitches: sw(['09:00-10:00']), pools: { logic: [], normal: [], multimodal: [] } });
  assert.deepEqual(r2.data.disabledWindowCache['p1::_provider_'], { 0: '09:00-10:00', 1: '22:00-23:00' }, '槽0 记本次；槽1 保留上次（删除进缓存）');
  // 第三次保存：清空 → 缓存不删（仍两个槽）
  const r3 = await store.set({ apiSwitches: sw([]), pools: { logic: [], normal: [], multimodal: [] } });
  assert.deepEqual(r3.data.disabledWindowCache['p1::mA'], { 0: '09:00-10:00', 1: '22:00-23:00' }, '清空时段不删缓存');
  // 第四次保存：客户端提交 disabledWindowCache 一律忽略（推导不看入参）
  const r4 = await store.set({
    apiSwitches: sw(['02:00-06:00']),
    pools: { logic: [], normal: [], multimodal: [] },
    disabledWindowCache: { 'p1::mA': { 5: '11:00-12:00' } },
  });
  assert.equal(r4.data.disabledWindowCache['p1::mA']?.[5], undefined, '客户端提交的槽位不入缓存');
  assert.equal(r4.data.disabledWindowCache['p1::mA']?.[1], '22:00-23:00', '推导链不受客户端提交影响');
  // 停用段只记时刻串（回填回来是启用态）
  const r5 = await store.set({ apiSwitches: sw([{ start: '03:00', end: '05:00', enabled: false }]), pools: { logic: [], normal: [], multimodal: [] } });
  assert.equal(r5.data.disabledWindowCache['p1::mA'][0], '03:00-05:00', '停用段进缓存只记时刻');
});

test('时段缓存键隔离（行为级，走 store）：A 模型写缓存不影响 B 模型与 provider 级（删掉 cacheKey 的 model 部分，A/B 同键互踩，本用例红）', async () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'mp-cache-isolation.json');
  const store = createModelPoolStore({ statePath });
  const saveOnce = async (model, disabledWindows) => {
    const r = await store.set({ apiSwitches: [{ provider: 'p1', enabled: true, disabledWindows: [], apis: [
      { model, inherit: false, enabled: true, disabledWindows },
    ] }], pools: { logic: [], normal: [], multimodal: [] } });
    assert.equal(r.ok, true, JSON.stringify(r.errors ?? []));
    return r.data.disabledWindowCache;
  };
  await saveOnce('mA', ['02:00-06:00', '22:00-23:00']);
  // B 模型自己只建过一段
  const afterB = await saveOnce('mB', ['08:00-09:00']);
  assert.deepEqual(afterB['p1::mB'], { 0: '08:00-09:00' }, 'B 模型只有自己的槽');
  assert.deepEqual(afterB['p1::mA'], { 0: '02:00-06:00', 1: '22:00-23:00' }, 'A 模型缓存原样——B 的保存不影响 A（不同模型互不影响）');
  assert.equal(afterB['p1::_provider_'], undefined, 'provider 行从未有过时段 → provider 级键不出现');
  // 再单独改 provider 级 → A/B 均不动
  const r = await store.set({ apiSwitches: [{ provider: 'p1', enabled: true, disabledWindows: ['12:00-13:00'] }], pools: { logic: [], normal: [], multimodal: [] } });
  const afterProvider = r.data.disabledWindowCache;
  assert.deepEqual(afterProvider['p1::mA'], { 0: '02:00-06:00', 1: '22:00-23:00' }, 'provider 级保存不动 A');
  assert.deepEqual(afterProvider['p1::mB'], { 0: '08:00-09:00' }, 'provider 级保存不动 B');
  assert.deepEqual(afterProvider['p1::_provider_'], { 0: '12:00-13:00' }, 'provider 级键独立自记，不串 A/B 的槽');
});

test('旧文件零变化读入（回归用例）：纯字符串时段＋无缓存键的盘上文件，load 后 modelPool 原样、无 disabledWindowCache 键；对象形态可回载', async () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'mp-legacy-read.json');
  const legacyPool = {
    apiSwitches: [
      { provider: 'p1', enabled: true, disabledWindows: ['02:00-06:00', '22:00-06:00'], apis: [{ model: 'mA', inherit: false, enabled: true, disabledWindows: ['08:00-09:00'] }] },
      { provider: 'p2', enabled: false, window: '09:00-18:00' },
    ],
    pools: { logic: [], normal: [], multimodal: [], },
    updatedAt: 1700000000000,
  };
  nodeFs.writeFileSync(statePath, JSON.stringify({ version: MODEL_POOL_VERSION, modelPool: legacyPool }, null, 2), 'utf8');
  const store = createModelPoolStore({ statePath });
  const got = store.get();
  assert.deepEqual(got, legacyPool, '回载逐字段一致（无缓存键 → 不新增键、时段仍是纯字符串）');
  assert.equal(Object.prototype.hasOwnProperty.call(got, 'disabledWindowCache'), false, '旧文件读入零变化');
  // 带 disabledWindowCache 键的文件也照常回载（清洗）；坏缓存只丢缓存不拖垮整池
  nodeFs.writeFileSync(statePath, JSON.stringify({ version: MODEL_POOL_VERSION, modelPool: {
    ...legacyPool,
    apiSwitches: [{ provider: 'p1', enabled: true, disabledWindows: [{ start: '02:00', end: '06:00', enabled: false }] }],
    disabledWindowCache: { 'p1::mA': { 0: '08:00-09:00' }, junk: { 0: 'x' } },
  } }), 'utf8');
  const store2 = createModelPoolStore({ statePath });
  const got2 = store2.get();
  assert.deepEqual(got2.apiSwitches[0].disabledWindows, [{ start: '02:00', end: '06:00', enabled: false }], '停用段对象形态回载原样');
  assert.deepEqual(got2.disabledWindowCache, { 'p1::mA': { 0: '08:00-09:00' } }, '合法键保留、junk 键丢弃');
});

test('时段缓存上限：每 cacheKey 至多 10 槽；derive 只写 0..9；第 11 段不进缓存', () => {
  const many = Array.from({ length: 12 }, (_, i) => `${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}-${String(Math.floor((i + 1) / 60)).padStart(2, '0')}:${String((i + 1) % 60).padStart(2, '0')}`);
  const prev = [], next = [{ provider: 'p1', enabled: true, disabledWindows: many }];
  const out = deriveDisabledWindowCache({}, prev, next);
  const slots = out['p1::_provider_'];
  assert.equal(Object.keys(slots).length, DISABLED_WINDOW_CACHE_LIMIT, '只记 10 槽');
  assert.equal(slots[0], '00:00-00:01');
  assert.equal(slots[9], '00:09-00:10');
  assert.equal(slots[10], undefined, '第 11 段不进缓存');
});

// ===== 三档可用性存储：enabled 扩 true|false|'blocked'，布尔两态零漂移 =====

test('validateModelPool 三态：provider 级与 API 级（inherit=false）enabled 接受 true/false/\'blocked\'；其它字符串/数字/null 拒收；布尔两态校验零漂移', () => {
  const mk = (enabled, apiEnabled) => ({
    apiSwitches: [
      { provider: 'p1', enabled, disabledWindows: [], ...(apiEnabled === undefined ? {} : { apis: [{ model: 'm1', inherit: false, enabled: apiEnabled, disabledWindows: [] }] }) },
    ],
    pools: { logic: [], normal: [], multimodal: [] },
  });
  assert.equal(validateModelPool(mk(true)).ok, true, 'provider true 合法（不变）');
  assert.equal(validateModelPool(mk(false)).ok, true, 'provider false 合法（不变）');
  assert.equal(validateModelPool(mk('blocked')).ok, true, 'provider \'blocked\' 合法（新档）');
  assert.equal(validateModelPool(mk(true, true)).ok, true, 'API true 合法（不变）');
  assert.equal(validateModelPool(mk(true, false)).ok, true, 'API false 合法（不变）');
  assert.equal(validateModelPool(mk(true, 'blocked')).ok, true, 'API \'blocked\' 合法（新档）');
  for (const bad of ['x', 'BLOCKED', 'true', 1, null]) {
    const r = validateModelPool(mk(bad));
    assert.equal(r.ok, false, `provider enabled=${JSON.stringify(bad)} 拒收`);
    assert.ok(r.errors.some((e) => e.includes('enabled')), '错误信息提 enabled');
  }
  for (const bad of ['x', 'blocked ', 0, null]) {
    const r = validateModelPool(mk(true, bad));
    assert.equal(r.ok, false, `API enabled=${JSON.stringify(bad)} 拒收`);
  }
});

test('normalizeModelPool/normalizeApiOverrides 三态写穿：\'blocked\' 原样落盘；缺省 API enabled 仍归 true；旧布尔数据输出逐字段零漂移；inherit:true 条目 enabled 字段照旧剥除', () => {
  const norm = normalizeModelPool({
    apiSwitches: [
      { provider: 'p1', enabled: 'blocked', disabledWindows: [], apis: [{ model: 'm1', inherit: false, enabled: 'blocked' }] },
      { provider: 'p2', enabled: true, disabledWindows: [], apis: [{ model: 'm2', inherit: false }] },
      { provider: 'p3', enabled: false, disabledWindows: [] },
    ],
    pools: { logic: [], normal: [], multimodal: [] },
  });
  assert.equal(norm.ok, true);
  assert.equal(norm.data.apiSwitches[0].enabled, 'blocked', 'provider 左档原样写穿');
  assert.deepEqual(norm.data.apiSwitches[0].apis, [{ model: 'm1', inherit: false, enabled: 'blocked' }], 'API 左档原样写穿');
  assert.deepEqual(norm.data.apiSwitches[1].apis, [{ model: 'm2', inherit: false, enabled: false }], 'API enabled 缺省归 false（改前既有行为零漂移——唯一写方面板恒显式携带 enabled，此为休眠边界）');
  assert.equal(norm.data.apiSwitches[2].enabled, false, '中档写穿（不变）');
  // 旧布尔数据零漂移：与改造前输出逐字段一致
  const legacy = normalizeModelPool({
    apiSwitches: [{ provider: 'p1', enabled: true, disabledWindows: ['02:00-06:00'] }],
    pools: { logic: [], normal: [], multimodal: [] },
  });
  assert.deepEqual(legacy.data, {
    apiSwitches: [{ provider: 'p1', enabled: true, disabledWindows: ['02:00-06:00'] }],
    pools: { logic: [], normal: [], multimodal: [] },
  }, '旧布尔数据归一输出零漂移（无新键新值）');
  // inherit:true 条目 enabled 照旧剥除（存了也忽略）
  const strip = normalizeApiOverrides([{ model: 'm3', inherit: true, enabled: 'blocked' }]);
  assert.deepEqual(strip, { apis: [{ model: 'm3', inherit: true }] }, 'inherit:true 剥 enabled（含左档值）');
});

test('store 落盘回载 \'blocked\' 保真 + isSwitchActive/computeCandidates 左档判定：\'blocked\' → inactive；computeCandidates excluded reason=hard-disabled（不再报 disabled）；布尔行 reason 零漂移', async () => {
  const dir = nodeFs.mkdtempSync(path.join(os.tmpdir(), 't24-tri-'));
  try {
    const statePath = path.join(dir, 'mp.json');
    const store = createModelPoolStore({ statePath, onDebug: null });
    const setRes = await store.set({
      apiSwitches: [
        { provider: 'blk', enabled: 'blocked', disabledWindows: [] },
        { provider: 'off', enabled: false, disabledWindows: [] },
        { provider: 'on', enabled: true, disabledWindows: [] },
      ],
      pools: { logic: [{ provider: 'blk', model: 'm1' }, { provider: 'on', model: 'm2' }], normal: [], multimodal: [] },
    });
    assert.equal(setRes.ok, true, `三态配置可保存：${setRes.errors?.join(';')}`);
    const got = store.get();
    assert.equal(got.apiSwitches[0].enabled, 'blocked', '左档落盘回载保真');
    const fresh = createModelPoolStore({ statePath, onDebug: null }).get();
    assert.equal(fresh.apiSwitches.find((s) => s.provider === 'blk').enabled, 'blocked', '新 store 实例回载同样保真（持久化而非仅内存）');
    assert.equal(isSwitchActive({ enabled: 'blocked', disabledWindows: [] }, 600), false, '左档 inactive');
    assert.equal(isSwitchActive({ enabled: true, disabledWindows: [] }, 600), true, '右档 active（不变）');
    const cand = computeCandidates({ apiSwitches: [
      { provider: 'blk', enabled: 'blocked', disabledWindows: [] },
      { provider: 'off', enabled: false, disabledWindows: [] },
      { provider: 'on', enabled: true, disabledWindows: ['12:00-13:00'] },
    ], pools: { logic: [{ provider: 'blk', model: 'm1' }, { provider: 'off', model: 'm2' }, { provider: 'on', model: 'm3' }], normal: [], multimodal: [] } }, { nowMinute: 600 });
    assert.deepEqual(cand.logic.excluded, [
      { provider: 'blk', reason: 'hard-disabled' },
      { provider: 'off', reason: 'disabled' },
    ], '左档 excluded reason=hard-disabled；中档 disabled 口径零漂移');
    assert.deepEqual(cand.logic.rows, [{ provider: 'on', model: 'm3' }], '右档照常入行（原始条目原样透传）');
  } finally {
    nodeFs.rmSync(dir, { recursive: true, force: true });
  }
});