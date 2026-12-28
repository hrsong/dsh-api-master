import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ===== api-master 池消费面单测（进程内 store 直读，不再经跨仓文件契约） =====
// 环境隔离（必须全部在 import 前设置，hook-core 的状态件路径是模块加载期求值）：
//   DSH_PROFILE 假 profile（允许清单 fixture）＋ API_MASTER_STATE_FILE/REGISTRY_FILE/LIMITS_FILE。
// 池数据不再经文件：用真实 createPoolStore / createModelPoolStore / createPresetTaskMapStore 建内存 store，
// 经 createHookAdapter().getPoolReader() 注入核心（setPoolReader）——测的是真实接线而非 mock。
// 语义依据见 lib/adapter/api-pool.mjs 头注。
//
// 家目录重定向：core.intercept 入口的 emergencyStopReason() 曾实时探测 os.homedir() 下的停用标志
// （~/.dsh/api-master.disabled ＋旧标志）；若开发机真实家目录恰有旧标志，钩子会全程透传 next，
// 手选 429 用例在 next 返回普通对象（非 async iterable）时直接抛「res is not async iterable」，
// 而 next mock 恰返回 async iter 的用例则「假绿」。现 emergencyStopReason 已不探测家目录、旧位置回落已删；
// 本重定向保留用于其余家目录缺省路径。隔离＝USERPROFILE/HOME 指向 os.tmpdir()
// 全新目录（Windows 的 os.homedir() 认 USERPROFILE、POSIX 认 HOME，两个都设）；PROFILE_DIR 亦随 os.homedir() 落
// 隔离家目录（fixture 跟随，「清理」用例一并删）。停用 env 同步清空，测试态必须干净。
const ISOL_HOME = fs.mkdtempSync(path.join(os.tmpdir(), `api-pool-home-${process.pid}-`));
process.env.USERPROFILE = ISOL_HOME;
process.env.HOME = ISOL_HOME;
delete process.env.API_MASTER_DISABLE;
delete process.env.LLM_PRE_SEND_DISABLE;
const PROFILE_NAME = 'llmpresend-apipool-test';
const PROFILE_DIR = path.join(os.homedir(), '.dsh', 'profiles', PROFILE_NAME);
// 合并注：getAllowedApis 已合一到 lib/model-pool.mjs resolveProfileYml（认 DSH_HOME，面板同口径）。本套件 fixture 按 os.homedir() 构造，
// 故须清掉宿主 shell 继承的 DSH_HOME，否则路径解析到 <DSH_HOME>/.dsh/... 与 fixture 分叉（隔离失效）。
if (process.env.DSH_HOME) delete process.env.DSH_HOME;
process.env.DSH_PROFILE = PROFILE_NAME;
fs.mkdirSync(PROFILE_DIR, { recursive: true });
const TMP_BASE = fs.mkdtempSync(path.join(os.tmpdir(), `api-pool-test-${process.pid}-`));
process.env.API_MASTER_STATE_FILE = path.join(TMP_BASE, 'state.json');
process.env.API_MASTER_REGISTRY_FILE = path.join(TMP_BASE, 'registry.json');
process.env.API_MASTER_LIMITS_FILE = path.join(TMP_BASE, 'limits.json');
fs.writeFileSync(path.join(PROFILE_DIR, 'cordis.patch.yml'), [
  '- id: agent-default-model',
  '  config:',
  '    provider: zai-coding-cn',
  '    model: glm-5.3',
  '- id: subagent-model-selection-settings',
  '  name: "@deepseek-ai/dsh-tool-subagent/model-selection-settings"',
  '  config:',
  '    enabled: true',
  '    allowedModels:',
  ...[
    { provider: 'alpha', model: 'm1' },
    { provider: 'beta', model: 'm2' },
  ].flatMap((p) => [`      - provider: ${p.provider}`, `        model: ${p.model}`]),
  '',
].join('\n'), 'utf8');

const api = await import('../../lib/adapter/api-pool.mjs');
const h = await import('../../lib/adapter/hook-core.mjs');
const { createPoolStore } = await import('../../lib/pool.mjs');
const { createModelPoolStore, createPresetTaskMapStore } = await import('../../lib/model-pool.mjs');
const { createHookAdapter } = await import('../../lib/adapter/plugin-shell.mjs');

/** 三个真实 store（内存态；落盘指向临时目录）。 */
const poolStore = createPoolStore({ statePath: path.join(TMP_BASE, 'pools.json'), onDebug: null });
const modelPoolStore = createModelPoolStore({ statePath: path.join(TMP_BASE, 'model-pool.json'), onDebug: null });
const presetTaskMapStore = createPresetTaskMapStore({ statePath: path.join(TMP_BASE, 'preset-map.json') });
/** 时钟注入（时段窗用例可控）。 */
let fixedMinute = null;
const adapter = createHookAdapter({ poolStore, modelPoolStore, presetTaskMapStore, nowMinute: () => fixedMinute });

/** 写会话池（等价面板 pool.set；同步落地）。 */
async function writePool(pools) {
  for (const [sid, pool] of Object.entries(pools)) {
    const r = await poolStore.set(sid, { ...pool, updatedAt: Date.now() });
    assert.equal(r.ok, true, `writePool ${sid}: ${r.errors?.join(';')}`);
  }
}
/** 写模型池（等价面板 modelPool.set）。 */
async function writeModelPool(mp) {
  const r = await modelPoolStore.set(mp);
  assert.equal(r.ok, true, `writeModelPool: ${r.errors?.join(';')}`);
}
/** 标准 slot fixture。 */
const slotOf = (over = {}) => ({
  useSystem: false, configureTeam: false, configureTask: false,
  apis: [
    { name: 'alpha', main: 'alpha', team: '', task: '' },
    { name: 'beta', main: '', team: 'beta', task: 'beta' },
  ],
  ...over,
});
/** 标准模型池 fixture：总开关 alpha/beta/gamma 全开；任务池 logic=[gamma], normal=[alpha,beta], multimodal=[gamma]。 */
const modelPoolOf = (over = {}) => ({
  apiSwitches: [
    { provider: 'alpha', enabled: true, window: null },
    { provider: 'beta', enabled: true, window: null },
    { provider: 'gamma', enabled: true, window: null },
  ],
  pools: { logic: [{ provider: 'gamma', model: 'g1' }], normal: [{ provider: 'alpha', model: 'm1' }, { provider: 'beta', model: 'm2' }], multimodal: [{ provider: 'gamma', model: 'g1' }] },
  ...over,
});

test('角色映射 poolColumnOf: lead→main 列（修订：作兜底候选集源）、teammate→team、subagent→task、未知身份→main 回落', () => {
  assert.equal(api.poolColumnOf('lead'), 'main', '约定「主对话手动选择的模型优先，不可用时使用为主对话设置的api池」——lead 回 main 列，作手选失败后的兜底候选集（不再豁免）；手选 provider 本身不过池由 hook-core leader 分支保证');
  assert.equal(api.poolColumnOf('teammate'), 'team');
  assert.equal(api.poolColumnOf('subagent'), 'task');
  for (const k of ['unknown', 'cron', 'auto-review', undefined, 'whatever']) {
    assert.equal(api.poolColumnOf(k), 'main', `未知身份 ${k} 回落 main 列`);
  }
});

test('槽缺失 → null（不限制，fail-open）', async () => {
  await writePool({ 'other-session': slotOf() });
  assert.equal(api.resolvePoolAllowSet('absent-session', 'subagent'), null, '会话无槽位＝未配置＝不限制');
});

test('useSystem=true → null（不限制）；false 正常取集', async () => {
  await writePool({ s1: slotOf({ useSystem: true }) });
  assert.equal(api.resolvePoolAllowSet('s1', 'subagent'), null, 'useSystem＝系统默认，池不生效');
  await writePool({ s1: slotOf() });
  assert.deepEqual([...api.resolvePoolAllowSet('s1', 'subagent')], ['alpha'], 'useSystem=false 正常取集（configureTask 默认 false → subagent 镜像 main 列）');
});

test('三列取集: main 列 alpha、team 列 beta、task 列 beta（configure*=true 独立列）', async () => {
  await writePool({ s1: slotOf({ configureTeam: true, configureTask: true }) });
  assert.deepEqual([...api.resolvePoolAllowSet('s1', 'lead')], ['alpha'], 'lead 回 main 列（修订：作兜底候选集，useSystem=false 时非 null）');
  assert.deepEqual([...api.resolvePoolAllowSet('s1', 'teammate')], ['beta'], 'team 独立列');
  assert.deepEqual([...api.resolvePoolAllowSet('s1', 'subagent')], ['beta'], 'task 独立列');
  assert.deepEqual([...api.resolvePoolAllowSet('s1', 'unknown')], ['alpha'], '未知身份回落 main 列（fail-open 链第一层）');
});

test('继承镜像: configureTeam=false → teammate 取 main 列（alpha），非 team 列', async () => {
  await writePool({ s1: slotOf({ configureTeam: false }) });
  assert.deepEqual([...api.resolvePoolAllowSet('s1', 'teammate')], ['alpha'], '未单独配置团队席→镜像主对话列');
});

test('继承镜像（task 同构）: configureTask=false → subagent 取 main 列；true 取 task 列', async () => {
  await writePool({ s1: slotOf({ configureTask: false }) });
  assert.deepEqual([...api.resolvePoolAllowSet('s1', 'subagent')], ['alpha'], '任务席未单独配置→镜像 main 列');
  await writePool({ s1: slotOf({ configureTask: true }) });
  assert.deepEqual([...api.resolvePoolAllowSet('s1', 'subagent')], ['beta'], '单独配置→task 列独立值');
});

test('列全不勾 / apis 空数组 → null（1.0.23 存量保护：空候选槽位＝未配置口径 fail-open，不判显式全禁）', async () => {
  await writePool({ s1: slotOf({ configureTask: true, apis: [
    { name: 'alpha', main: 'alpha', team: '', task: '' },
    { name: 'beta', main: '', team: '', task: '' },
  ] }) });
  const set = api.resolvePoolAllowSet('s1', 'subagent');
  assert.equal(set, null, '有效列收集不到行值 → null：面板「全不勾」错误继承被照实保存后不得把会话打成零候选死会话');
  await writePool({ s1: slotOf({ configureTask: true, apis: [] }) });
  assert.equal(api.resolvePoolAllowSet('s1', 'subagent'), null, '空 apis 数组 → null（同口径）');
});

test('坏档/reader 缺席 → null（fail-open，不抛错）——合并后口径：store 槽位非法时 load 期即被丢弃，钩子读到 null', async () => {
  // createPoolStore.load 对非法槽位 validatePool 不过即不入内存 map（pool.mjs 既有行为）→ 钩子侧读到 null
  const badStore = createPoolStore({ statePath: path.join(TMP_BASE, 'bad-pools.json'), onDebug: null });
  const prev = api.getPoolReader();
  api.setPoolReader({ sessionAllowSet: (sid, kind) => api.sessionAllowSetOf(badStore.get(sid), kind) });
  try {
    assert.equal(api.resolvePoolAllowSet('s1', 'subagent'), null, '槽缺失→不限制');
    assert.equal(api.sessionAllowSetOf(null, 'subagent'), null, 'pool=null → null');
    assert.equal(api.sessionAllowSetOf([], 'subagent'), null, 'pool 非对象 → null');
    assert.equal(api.sessionAllowSetOf({ useSystem: 'yes' }, 'subagent'), null, 'useSystem 非 true 按配置处理；无 apis 行值 → 空候选槽位归 null（fail-open）');
  } finally {
    api.setPoolReader(prev);
  }
  // reader 完全缺席 → null
  api.setPoolReader(null);
  try { assert.equal(api.resolvePoolAllowSet('s1', 'subagent'), null, '无 reader＝fail-open'); }
  finally { api.setPoolReader(adapter.getPoolReader()); }
});

test('poolAllowsCandidate: null 集恒放行；leader-slot/request-payload 豁免；allowlist 三自动来源按集判定', () => {
  const set = new Set(['alpha']);
  assert.equal(api.poolAllowsCandidate(null, { provider: 'any' }, 'allowlist'), true, 'null＝不限制');
  assert.equal(api.poolAllowsCandidate(set, { provider: 'beta' }, 'request-payload'), true, '本请求自带＝豁免面');
  assert.equal(api.poolAllowsCandidate(set, { provider: 'beta' }, 'leader-slot'), true, 'leader 分槽＝豁免面');
  assert.equal(api.poolAllowsCandidate(set, { provider: 'beta' }, 'allowlist'), false, '允许清单＝自动候选，不在集剔除');
  assert.equal(api.poolAllowsCandidate(set, { provider: 'beta' }, 'model-current'), false, 'model-current＝自动候选');
  assert.equal(api.poolAllowsCandidate(set, { provider: 'beta' }, 'legacy-state'), false, 'legacy-state＝自动候选');
  assert.equal(api.poolAllowsCandidate(set, { provider: 'alpha' }, 'allowlist'), true, '在集放行');
  assert.equal(api.isPoolAutoSource('request-payload'), false);
  assert.equal(api.isPoolAutoSource('allowlist'), true);
});

// —— 会话池粒度改 API（约定「可以基于 provider 分类，但是粒度必须是 api」） ——

test('sessionPoolAllows/会话池 API 粒度：精确 API 键命中；同 provider 不同 model 不命中；旧裸 provider 值命中全部 model；null 恒放行', () => {
  const set = new Set(['p1::m1', 'p-legacy']); // 新键一行 ＋ 旧 provider 级一行（normalize 原样保留）
  assert.equal(api.sessionPoolAllows(null, 'p1', 'm1'), true, 'null＝不限制');
  assert.equal(api.sessionPoolAllows(set, 'p1', 'm1'), true, 'provider::model 精确命中');
  assert.equal(api.sessionPoolAllows(set, 'p1', 'm2'), false, '同 provider 不同 model 不命中（粒度=API，约定）');
  assert.equal(api.sessionPoolAllows(set, 'p-legacy', 'any'), true, '旧裸 provider 值命中该 provider 任意 model');
  assert.equal(api.sessionPoolAllows(set, 'p-legacy', ''), true, '旧裸 provider 值命中无 model 候选');
  assert.equal(api.sessionPoolAllows(set, 'p2', 'm1'), false, '其他 provider 不命中');
  assert.equal(api.poolAllowsCandidate(set, { provider: 'p1', model: 'm1' }, 'allowlist'), true, 'poolAllowsCandidate 走同一规则');
  assert.equal(api.poolAllowsCandidate(set, { provider: 'p1', model: 'm2' }, 'allowlist'), false, 'poolAllowsCandidate：同 provider 不同 model 剔除');
  assert.equal(api.poolAllowsCandidate(set, { provider: 'p-legacy', model: 'whatever' }, 'legacy-state'), true, 'poolAllowsCandidate：旧 provider 级行命中全部 model');
  assert.equal(api.poolAllowsCandidate(set, { provider: 'p9' }, 'model-current'), false);
});

test('sessionAllowSetOf 行值原样：新键行收 provider::model、旧行收裸 provider；混合槽位同集共存', () => {
  const pool = { useSystem: false, configureTeam: true, configureTask: true, apis: [
    { name: 'P One · m1', main: 'p1::m1', team: 'p1::m1', task: 'p1::m1' },
    { name: 'p-legacy', main: 'p-legacy', team: '', task: 'p-legacy' },
  ] };
  const main = api.sessionAllowSetOf(pool, 'lead');
  const task = api.sessionAllowSetOf(pool, 'subagent');
  assert.deepEqual([...main].sort(), ['p-legacy', 'p1::m1'], '主对话列：新键行值原样＋旧行值原样（不再取 name）');
  assert.deepEqual([...task].sort(), ['p-legacy', 'p1::m1'], '任务席列同规则（configureTask 独立列）');
  // 新键行只命中精确 API、旧行命中全部 model——与 P9c 判定闭合
  assert.equal(api.poolAllowsCandidate(main, { provider: 'p1', model: 'm2' }, 'allowlist'), false, '新键行不外溢到同 provider 其他 model');
  assert.equal(api.poolAllowsCandidate(main, { provider: 'p-legacy', model: 'm9' }, 'allowlist'), true, '旧行命中该 provider 全部 model');
});

test('planCandidates 会话池 API 粒度：excludedBySessionPool 按 provider::model 精确剔除；旧行值剔除该 provider 全部 model', () => {
  const mp = { apiSwitches: [
    { provider: 'p1', enabled: true, disabledWindows: [] },
    { provider: 'p2', enabled: true, disabledWindows: [] },
    { provider: 'p-legacy', enabled: true, disabledWindows: [] },
  ], pools: { normal: [
    { provider: 'p1', model: 'm1', enabled: true },
    { provider: 'p1', model: 'm2', enabled: true },
    { provider: 'p2', model: 'm2', enabled: true },
    { provider: 'p-legacy', model: 'lg1', enabled: true },
  ] } };
  // 精确键池：只放 p1::m1 → p1::m2、p2::m2 被剔除；p-legacy 行是旧 provider 级 → 命中全部 model
  const r = api.planCandidates({ taskKind: 'normal', modelPool: mp, poolSet: new Set(['p1::m1', 'p-legacy']), switchTable: api.switchTableOf(mp), nowMinute: 12 * 60, fallbackRequests: [] });
  const available = r.poolAll.filter((it) => it.available).map((it) => `${it.api.provider}::${it.api.model}`);
  assert.deepEqual(available, ['p1::m1', 'p-legacy::lg1'], '精确键＋旧 provider 级命中；同 provider 其他 model 剔除');
  assert.deepEqual(r.excludedBySessionPool.map((e) => `${e.provider}::${e.model}`).sort(), ['p1::m2', 'p2::m2'], 'excludedBySessionPool 标记按 provider::model 精确记录');
  // 空键池：全禁（显式空 Set 语义不变）
  const r2 = api.planCandidates({ taskKind: 'normal', modelPool: mp, poolSet: new Set(), switchTable: api.switchTableOf(mp), nowMinute: 12 * 60, fallbackRequests: [] });
  assert.equal(r2.poolAll.every((it) => !it.available), true, '空 Set＝显式全禁（语义不变）');
  assert.equal(r2.excludedBySessionPool.length, 4, '全量行记入 excludedBySessionPool');
});

test('继承链路由级（路由级继承修复，约定）：任务席未单独配置 → 取团队席有效列，不再直接跳 main', () => {
  // 判别性池：configureTeam=true（团队席独立且≠主对话）、configureTask=false
  const pool = { useSystem: false, configureTeam: true, configureTask: false, apis: [
    { name: 'zai', main: 'zai', team: '', task: '' },
    { name: 'ustc', main: 'ustc', team: '', task: '' },
    { name: 'ustc-ping', main: '', team: 'ustc-ping', task: '' },
  ] };
  const main = api.sessionAllowSetOf(pool, 'lead');
  const team = api.sessionAllowSetOf(pool, 'teammate');
  const task = api.sessionAllowSetOf(pool, 'subagent');
  assert.deepEqual([...main].sort(), ['ustc', 'zai'], '主对话列＝main');
  assert.deepEqual([...team].sort(), ['ustc-ping'], '团队席独立＝team 列');
  assert.deepEqual([...task].sort(), ['ustc-ping'], '任务席未单独配置 → 继承团队席有效列（修复前为跳到 main 得 [ustc,zai]）');
  // 与 lib/pool.mjs resolveEffectiveApis 同口径
  assert.deepEqual([...task].sort(), ['ustc-ping']);
  // 团队席也未单独配置 → 任务席继承到 main
  const allInherit = { ...pool, configureTeam: false };
  assert.deepEqual([...api.sessionAllowSetOf(allInherit, 'subagent')].sort(), ['ustc', 'zai'], '团队席也未配置 → 任务席一路继承到 main');
  // useSystem=true → null（不限制，由全局池兜底＝继承全局普通池）
  assert.equal(api.sessionAllowSetOf({ ...pool, useSystem: true }, 'subagent'), null, 'useSystem=true → null（继承全局普通池，不限制）');
});

test('store set 后下一请求生效（原 mtime 缓存失效用例改写为 store 断言）：pool.set 改写 → 下次 resolvePoolAllowSet 读到新值', async () => {
  await writePool({ s1: slotOf({ configureTask: true }) }); // task 列＝beta
  assert.deepEqual([...api.resolvePoolAllowSet('s1', 'subagent')], ['beta']);
  await writePool({ s1: slotOf({ configureTask: true, apis: [
    { name: 'gamma', main: 'gamma', team: '', task: 'gamma' },
    { name: 'beta', main: '', team: 'beta', task: 'beta' },
  ] }) });
  assert.deepEqual([...api.resolvePoolAllowSet('s1', 'subagent')], ['gamma', 'beta'], 'store.set 后内存即新值（零缓存失效逻辑）');
  assert.deepEqual([...api.resolvePoolAllowSet('s1', 'subagent')], ['gamma', 'beta'], '再读同值');
});

// —— 集成：经 hook-core.queuePlanOf 验证建队 ——

test('集成·subagent 建队: 池槽键＝leader 链根（面板给主对话配池约束其子代理），allowlist 项不在池集被剔除、本请求 payload 豁免保留', async () => {
  await writePool({ lead1: slotOf({ configureTask: true }) }); // 槽键＝leader 链根 lead1（sub1 经 parentSession 链解析）
  h.writeState({ mainApis: { lead1: { provider: 'lead-api', model: 'lm', source: 'test', updatedAt: 1, writerSessionId: 'lead1' } } });
  h.saveRegistry([]);
  const rt = { ctx: { get: (n) => (n === 'sessions' ? { list: () => [
    { id: 'lead1', header: { id: 'lead1', isSeeded: false } },
    { id: 'sub1', header: { id: 'sub1', origin: 'subagent', delegationDepth: 1, parentSession: 'lead1' } },
  ] } : undefined) } };
  const plan = h.queuePlanOf({ identity: { kind: 'subagent', sessionId: 'sub1' }, isMainDialogue: false,
    requestApi: { provider: 'zai-coding-cn', model: 'glm-5.3' }, rt });
  const providers = plan.items.map((it) => it.api.provider);
  assert.ok(providers.includes('lead-api'), 'leader 分槽（豁免面）仍在队');
  assert.ok(providers.includes('zai-coding-cn'), '本请求自带 payload（豁免面，保证可发可打断）仍在队');
  assert.ok(providers.includes('beta'), 'allowlist 项 beta 在池集（task 列勾选）保留');
  assert.ok(!providers.includes('alpha'), 'allowlist 项 alpha 不在池集（task 列未勾）被剔除');
  assert.deepEqual(plan.items.filter((it) => it.source === 'allowlist').map((it) => it.api.provider), ['beta']);
});

test('集成·teammate 建队: configureTeam=true → allowlist 按团队列过滤（槽键＝teammate 的 leader 链根）', async () => {
  await writePool({ 'lead-t1': slotOf({ configureTeam: true }) });
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const rt = { ctx: { get: (n) => (n === 'sessions' ? { list: () => [
    { id: 'lead-t1', header: { id: 'lead-t1', isSeeded: false } },
    { id: 'team1', header: { id: 'team1', parentSession: 'lead-t1' } },
  ] } : undefined) } };
  const plan = h.queuePlanOf({ identity: { kind: 'teammate', sessionId: 'team1' }, isMainDialogue: false,
    requestApi: { provider: 'zai-coding-cn', model: 'glm-5.3' }, rt });
  const allow = plan.items.filter((it) => it.source === 'allowlist').map((it) => it.api.provider);
  assert.deepEqual(allow, ['beta'], '团队席：允许清单按 team 列过滤（alpha 不在团队列被剔除）');
});

test('集成·leader 手选优先＋任务池兜底（约定「主对话手动选择的模型优先，不可用时使用为主对话设置的api池」）: 手选 provider 恒在候选首位，任务池 ∩ 会话池 main 列 ∩ 开关作兜底候选；手选 provider 本身不过池不过开关', async () => {
  await writePool({ lead1: slotOf() }); // 会话池 main 列＝{alpha}
  await writeModelPool(modelPoolOf({ pools: { logic: [], normal: [{ provider: 'alpha', model: 'mp-alpha' }, { provider: 'beta', model: 'mp-beta' }, { provider: 'gamma', model: 'g1' }], multimodal: [] } }));
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const rt = { ctx: { get: () => undefined } };
  const plan = h.queuePlanOf({ identity: { kind: 'lead', sessionId: 'lead1' }, isMainDialogue: true,
    requestApi: { provider: 'hand-picked', model: 'hp1' }, rt });
  assert.deepEqual(plan.items.map((it) => it.api.provider), ['hand-picked', 'alpha'], 'leader 队列＝手选首位＋任务池∩会话池兜底（alpha 同时在 normal 池与会话池 main 列；beta 在池但不在会话池；gamma 在池但不在会话池）');
  assert.equal(plan.items[0].source, 'request-payload', '手选（mainAPI）来源标注保留');
  const fb = plan.items.find((it) => it.api.provider === 'alpha');
  assert.equal(fb.source, 'model-pool', '任务池兜底候选来源＝model-pool（替代旧 pool-fallback）');
  assert.equal(fb.api.model, 'mp-alpha', 'model 直接取任务池条目（不再推断）');
  assert.equal(plan.taskKind, 'normal', '无 image、无 preset 映射 → normal');
});

test('集成·手选 provider 恰在池内时不重复入列（按 provider+model 键去重）', async () => {
  await writePool({ lead1: slotOf({ apis: [
    { name: 'hand-picked', main: 'hand-picked', team: '', task: '' },
    { name: 'alpha', main: 'alpha', team: '', task: '' },
  ] }) });
  await writeModelPool(modelPoolOf({ pools: { logic: [], normal: [{ provider: 'hand-picked', model: 'hp1' }, { provider: 'alpha', model: 'm1' }], multimodal: [] } }));
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const rt = { ctx: { get: () => undefined } };
  const plan = h.queuePlanOf({ identity: { kind: 'lead', sessionId: 'lead1' }, isMainDialogue: true,
    requestApi: { provider: 'hand-picked', model: 'hp1' }, rt });
  assert.deepEqual(plan.items.map((it) => it.api.provider), ['hand-picked', 'alpha'], '手选不重复，池内其余条目按序在后');
});

test('集成·自动兜底候选被滤: 请求不在场时 model-current/legacy-state 不在池集 → 剔除（槽键＝leader 链根）', async () => {
  await writePool({ lead2: slotOf({ configureTask: true }) });
  h.writeState({ mainApi: { provider: 'delta', model: 'm4' } });
  h.saveRegistry([]);
  const rt = { ctx: { get: (n) => {
    if (n === 'sessions') return { list: () => [
      { id: 'lead2', header: { id: 'lead2', isSeeded: false } },
      { id: 'sub2', header: { id: 'sub2', origin: 'subagent', delegationDepth: 1, parentSession: 'lead2' } },
    ] };
    if (n === 'agents') return { get: () => ({ model: { current: () => ({ provider: 'gamma', model: 'm3' }) } }) };
    return undefined;
  } } };
  const plan = h.queuePlanOf({ identity: { kind: 'subagent', sessionId: 'sub2' }, isMainDialogue: false, rt });
  const providers = plan.items.map((it) => it.api.provider);
  assert.ok(!providers.includes('delta'), 'legacy-state 旧单键不在池集被剔除');
  assert.ok(!providers.includes('gamma'), 'gamma（model-current）不在 task 集 → 剔除');
  assert.deepEqual(providers, ['beta'], '请求不在场时自动兜底全部过池（任务池 gamma 不在会话池 task 列亦剔除）（实际 ' + JSON.stringify(providers) + '）');
});

test('集成·未知身份直调口径: allowlist 按 main 列回落过滤（槽键＝unknown 会话的链根）；mainAPI 链（豁免面）不滤', async () => {
  // 约定「全局池决定可用与顺序」后：池内候选非空时允许清单不再入队，本例要观察的「unknown→main 列回落」
  // 只在池空走兜底时可见，故显式写空模型池（原先依赖前序用例残留的池，旧口径下允许清单无条件入队所以不冲突）。
  await writePool({ 'unk-lead': slotOf() });
  await writeModelPool(modelPoolOf({ pools: { logic: [], normal: [], multimodal: [] } })); // 该类型池为空 → 子代理/直调走兜底
  h.writeState({ mainApi: { provider: 'delta', model: 'm4' } });
  h.saveRegistry([]);
  const rt = { ctx: { get: (n) => (n === 'sessions' ? { list: () => [
    { id: 'unk-lead', header: { id: 'unk-lead', isSeeded: false } },
    { id: 'unk1', header: { id: 'unk1', parentSession: 'unk-lead' } },
  ] } : undefined) } };
  const plan = h.queuePlanOf({ identity: { kind: 'unknown', sessionId: 'unk1' }, isMainDialogue: false, rt });
  const allow = plan.items.filter((it) => it.source === 'allowlist').map((it) => it.api.provider);
  assert.deepEqual(allow, ['alpha'], '未知身份回落 main 列：池空走兜底，beta 不在 main 集被剔除');
  assert.ok(plan.items.some((it) => it.api.provider === 'delta'), 'mainAPI 链产物（legacy-state 标注）属豁免面不滤');
  assert.deepEqual(plan.excludedByPool, [], '池空走兜底时不记 not-in-task-pool');
});

test('集成·池 set 后下一次建队即生效（池内候选随会话池列翻转；槽键＝leader 链根）', async () => {
  // 约定「全局池决定可用与顺序」后：池内候选非空时允许清单不入队，本例改为观察 model-pool 来源随 pool.set 翻转。
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const rt = { ctx: { get: (n) => (n === 'sessions' ? { list: () => [
    { id: 'lead3', header: { id: 'lead3', isSeeded: false } },
    { id: 'sub3', header: { id: 'sub3', origin: 'subagent', delegationDepth: 1, parentSession: 'lead3' } },
  ] } : undefined) } };
  const subCtx = () => ({ identity: { kind: 'subagent', sessionId: 'sub3' }, isMainDialogue: false,
    requestApi: { provider: 'zai-coding-cn', model: 'glm-5.3' }, rt });
  await writeModelPool(modelPoolOf({ pools: { logic: [], normal: [{ provider: 'alpha', model: 'm1' }, { provider: 'beta', model: 'm2' }], multimodal: [] } })); // 全局池 normal=[alpha,beta]
  await writePool({ lead3: slotOf({ configureTask: true, apis: [
    { name: 'alpha', main: 'alpha', team: '', task: 'alpha' },
    { name: 'beta', main: '', team: 'beta', task: '' },
  ] }) }); // task 集＝{alpha}
  let plan = h.queuePlanOf(subCtx());
  assert.deepEqual(plan.items.filter((it) => it.source === 'model-pool').map((it) => it.api.provider), ['alpha'], '池内候选＝全局池 ∩ task 集 {alpha}');
  assert.deepEqual(plan.items.filter((it) => it.source === 'allowlist'), [], '池内非空：允许清单不入队');
  await writePool({ lead3: slotOf({ configureTask: true, apis: [
    { name: 'alpha', main: 'alpha', team: '', task: '' },
    { name: 'beta', main: '', team: 'beta', task: 'beta' },
  ] }) }); // pool.set 翻转：task 集改＝{beta}
  plan = h.queuePlanOf(subCtx());
  assert.deepEqual(plan.items.filter((it) => it.source === 'model-pool').map((it) => it.api.provider), ['beta'], '下一请求（重建队）即用新池值');
});

// ===== 兜底：子代理/团队席的预设名在系统注册表查无 → 逻辑型（其他插件没正确注册 agent 类型） =====
// 真实走 h.intercept（异步入口算 presetUnregistered → 路由兜底），不是直调纯函数。
// 夹具：logic 池=[gamma]（请求 gamma 才成功），normal 池=[alpha,beta]；两个池都有候选，靠「落点 provider」区分走了哪个池。
// 会话池用 useSystem:true（不限制）——否则 slotOf() 的空 task 列会把两个池的候选都滤掉，测的就不是兜底而是会话池了。
const fbOk = { type: 'token' };
const fbStop = { type: 'finish', reason: { kind: 'stop' } };
const fbIter = () => (async function* g() { yield fbOk; yield fbStop; })();
const fbSessions = (leadId, subId, subHeader = {}) => ({ ctx: { get: (n) => {
  if (n === 'sessions') return { list: () => [
    { id: leadId, header: { id: leadId, isSeeded: false } },
    { id: subId, header: { id: subId, origin: 'subagent', delegationDepth: 1, parentSession: leadId, ...subHeader } },
  ] };
  return undefined;
} } });
/** 跑一条子代理请求，next 只对 expectProvider 成功、其余 429；返回实际落点序列。 */
async function runFallbackSent(payload, rt, expectProvider, opts = {}) {
  const sent = [];
  const next = (p) => { sent.push(p.provider); return p.provider === expectProvider ? fbIter() : { failure: { code: 'RATE_LIMIT', message: 'rl', status: 429 } }; };
  const res = await h.intercept(payload, async (p) => next(p), rt, null, { preLoopAttempts: 2, sleepMs: 5, firstChunkTimeoutMs: 300, ledgerFile: LEDGER_TMP, preLoopDelayMs: 0, ...opts });
  const out = [];
  for await (const c of res) out.push(c);
  return { sent, out };
}

test('兜底·子代理预设名在系统注册表查无 → 走逻辑型池（intercept 行为级：候选来自 logic 池 gamma，不碰 normal 池 alpha/beta）', async () => {
  await writeModelPool(modelPoolOf()); // logic=[gamma], normal=[alpha,beta]
  await writePool({ 'fb-lead-1': slotOf({ useSystem: true }) }); // 会话池不限
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const rt = fbSessions('fb-lead-1', 'fb-sub-1', { agentPreset: 'ghost-preset' });
  rt.ctx.get = ((orig) => (n) => (n === 'agentPresets' ? { list: async () => [{ id: 'standard' }, { id: 'ptc' }] } : orig(n)))(rt.ctx.get); // 注册表里没有 ghost-preset
  const { sent } = await runFallbackSent({ provider: 'ghost-api', model: 'x', sessionId: 'fb-sub-1' }, rt, 'gamma');
  assert.equal(sent[0], 'ghost-api', '请求自带 API 先试（不变）');
  assert.ok(sent.includes('gamma'), `兜底候选来自逻辑型池 gamma（实际 ${JSON.stringify(sent)}）`);
  assert.ok(!sent.includes('alpha') && !sent.includes('beta'), `普通池 alpha/beta 不参与（实际 ${JSON.stringify(sent)}）`);
  const obs = h.getIdentityObservation('fb-sub-1');
  assert.equal(obs.taskKind, 'logic', '类型观测记逻辑型');
  assert.equal(obs.taskKindSource, 'unknown-fallback', '来源标 unknown-fallback（面板/台账可辨这是异常兜底）');
});

test('兜底·预设名在系统里正常存在、只是没设映射 → 仍走普通池（不误伤：新用户/没配过映射的正常子代理）', async () => {
  await writeModelPool(modelPoolOf());
  await writePool({ 'fb-lead-2': slotOf({ useSystem: true }) }); // 会话池不限
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const rt = fbSessions('fb-lead-2', 'fb-sub-2', { agentPreset: 'ptc' });
  rt.ctx.get = ((orig) => (n) => (n === 'agentPresets' ? { list: async () => [{ id: 'standard' }, { id: 'ptc' }] } : orig(n)))(rt.ctx.get); // 注册表里有 ptc
  const { sent } = await runFallbackSent({ provider: 'ghost-api', model: 'x', sessionId: 'fb-sub-2' }, rt, 'alpha');
  assert.equal(sent[0], 'ghost-api');
  assert.equal(sent.includes('gamma'), false, `逻辑型池不参与（实际 ${JSON.stringify(sent)}）`);
  assert.ok(sent.includes('alpha'), `走普通池（实际 ${JSON.stringify(sent)}）`);
  assert.equal(h.getIdentityObservation('fb-sub-2').taskKindSource, 'default', '来源 default，不是 unknown-fallback');
});

test('兜底·子代理没带预设名（老会话头/老宿主常态）→ 不兜底，走普通池', async () => {
  await writeModelPool(modelPoolOf());
  await writePool({ 'fb-lead-3': slotOf({ useSystem: true }) }); // 会话池不限
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const rt = fbSessions('fb-lead-3', 'fb-sub-3'); // 会话头无 agentPreset
  rt.ctx.get = ((orig) => (n) => (n === 'agentPresets' ? { list: async () => [{ id: 'standard' }] } : orig(n)))(rt.ctx.get);
  const { sent } = await runFallbackSent({ provider: 'ghost-api', model: 'x', sessionId: 'fb-sub-3' }, rt, 'alpha');
  assert.equal(sent.includes('gamma'), false, `不兜底（实际 ${JSON.stringify(sent)}）`);
  assert.ok(sent.includes('alpha'));
});

test('兜底·注册表缺席/旧宿主无 list/查询抛错 → 查不了就不当异常，走普通池，请求不出错', async () => {
  await writeModelPool(modelPoolOf());
  await writePool({ 'fb-lead-4': slotOf({ useSystem: true }) }); // 会话池不限
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  for (const [label, svc] of [
    ['缺席', undefined],
    ['旧宿主无 list', { resolve: () => ({}) }],
    ['list 抛错', { list: async () => { throw new Error('registry down'); } }],
    ['list 返回非数组', { list: async () => 'nope' }],
  ]) {
    const subId = `fb-sub-4-${Math.random().toString(36).slice(2, 7)}`;
    const rt = fbSessions('fb-lead-4', subId, { agentPreset: 'ghost-preset' });
    rt.ctx.get = ((orig) => (n) => (n === 'agentPresets' ? svc : orig(n)))(rt.ctx.get);
    const { sent, out } = await runFallbackSent({ provider: 'ghost-api', model: 'x', sessionId: subId }, rt, 'alpha');
    assert.ok(sent.includes('alpha'), `${label}：仍走普通池（实际 ${JSON.stringify(sent)}）`);
    assert.equal(sent.includes('gamma'), false, `${label}：不兜底`);
    assert.ok(out.length > 0 && out[out.length - 1]?.type === 'finish', `${label}：请求正常完成、不报错`);
  }
});

test('兜底·主对话带了查无的预设名 → 不兜底（主对话本就没角色名，不走异常兜底），走普通池', async () => {
  await writeModelPool(modelPoolOf());
  await writePool({ 'fb-lead-5': slotOf({ useSystem: true }) }); // 会话池不限
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const rt = { ctx: { get: (n) => {
    if (n === 'sessions') return { list: () => [{ id: 'fb-lead-5', header: { id: 'fb-lead-5', isSeeded: false, agentPreset: 'ghost-preset' } }] };
    if (n === 'agentPresets') return { list: async () => [{ id: 'standard' }] };
    return undefined;
  } } };
  const { sent } = await runFallbackSent({ provider: 'fb-main-req', model: 'x', sessionId: 'fb-lead-5' }, rt, 'alpha', { isMainDialogue: true });
  assert.equal(sent.includes('gamma'), false, `主对话不兜底（实际 ${JSON.stringify(sent)}）`);
});

test('兜底·用户手选类型优先于兜底：查无预设但用户在席位面板设了「普通」→ 按用户设的走普通池', async () => {
  await writeModelPool(modelPoolOf());
  await writePool({ 'fb-lead-6': slotOf({ useSystem: true }) }); // 会话池不限
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const r = await poolStore.setSeatRole('fb-sub-6', 'task', 'normal'); // 真实 store 路径（等价面板 seatRole.set）
  assert.equal(r.ok !== false, true, 'setSeatRole 写入成功');
  const rt = fbSessions('fb-lead-6', 'fb-sub-6', { agentPreset: 'ghost-preset' });
  rt.ctx.get = ((orig) => (n) => (n === 'agentPresets' ? { list: async () => [{ id: 'standard' }] } : orig(n)))(rt.ctx.get);
  const plan = h.queuePlanOf({ identity: { kind: 'subagent', sessionId: 'fb-sub-6', agentPreset: 'ghost-preset' }, isMainDialogue: false, rt, presetUnregistered: true, requestApi: { provider: 'ghost-api', model: 'x' }, payload: { provider: 'ghost-api', model: 'x', sessionId: 'fb-sub-6', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } });
  assert.equal(plan.taskKind, 'normal', '手选 normal 压过兜底');
  assert.ok(plan.items.some((it) => it.api.provider === 'alpha' && it.available !== false), `候选来自普通池 alpha（实际 ${JSON.stringify(plan.items.map((i) => i.api.provider))}）`);
  assert.equal(plan.items.some((it) => it.api.provider === 'gamma'), false, '逻辑型池不参与');
  const obs = h.getIdentityObservation('fb-sub-6');
  assert.equal(obs.taskKind, 'normal', '观测行：类型＝普通');
  assert.equal(obs.taskKindSource, 'canonical', '观测行：来源＝canonical（手选规范类型词；不是 unknown-fallback）');
  assert.equal(obs.override, true, '观测行：标手选');
  await poolStore.setSeatRole('fb-sub-6', 'task', ''); // 清理
});

test('兜底·带图请求越过兜底：查无预设 + 请求含 image → 多模态池（请求级事实优先）', () => {
  assert.deepEqual(
    api.resolveTaskKindOf({ payload: { messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] }] }, identityKey: 'ghost-preset', identityKind: 'subagent', presetTaskMap: {}, presetUnregistered: true }),
    { taskKind: 'multimodal', taskKindSource: 'image' },
  );
});

test('兜底·resolveTaskKindOf 判定表（纯函数）：映射命中 / 规范词 / 未命中 / 查无预设 / 主对话查无 / 无标识 各归其位', () => {
  const T = api.resolveTaskKindOf;
  const map = { ptc: 'logic', minimal: 'normal' };
  assert.deepEqual(T({ identityKey: 'ptc', presetTaskMap: map }), { taskKind: 'logic', taskKindSource: 'map' }, '映射命中');
  assert.deepEqual(T({ identityKey: 'minimal', presetTaskMap: map }), { taskKind: 'normal', taskKindSource: 'map' });
  assert.deepEqual(T({ identityKey: 'logic', presetTaskMap: {} }), { taskKind: 'logic', taskKindSource: 'canonical' }, '规范类型词直选');
  assert.deepEqual(T({ identityKey: 'standard', presetTaskMap: {} }), { taskKind: 'normal', taskKindSource: 'default' }, '未设映射 → 普通（常态）');
  assert.deepEqual(T({ identityKey: null, identityKind: 'subagent', presetTaskMap: {} }), { taskKind: 'normal', taskKindSource: 'default' }, '无标识、未声明查无 → 普通');
  assert.deepEqual(T({ identityKey: 'ghost', identityKind: 'subagent', presetTaskMap: {}, presetUnregistered: true }), { taskKind: 'logic', taskKindSource: 'unknown-fallback' }, '子代理查无 → 逻辑型兜底');
  assert.deepEqual(T({ identityKey: 'ghost', identityKind: 'teammate', presetTaskMap: {}, presetUnregistered: true }), { taskKind: 'logic', taskKindSource: 'unknown-fallback' }, '团队席查无 → 逻辑型兜底');
  assert.deepEqual(T({ identityKey: 'ghost', identityKind: 'lead', presetTaskMap: {}, presetUnregistered: true }), { taskKind: 'normal', taskKindSource: 'default' }, '主对话查无 → 不兜底');
  assert.deepEqual(T({ identityKey: 'ghost', identityKind: 'unknown', presetTaskMap: {}, presetUnregistered: true }), { taskKind: 'normal', taskKindSource: 'default' }, '未知身份查无 → 不兜底');
  assert.deepEqual(T({ identityKey: 'ghost', identityKind: 'subagent', presetTaskMap: { ghost: 'multimodal' }, presetUnregistered: true }), { taskKind: 'multimodal', taskKindSource: 'map' }, '查无但用户设了映射 → 按用户映射（映射优先于兜底）');
  assert.equal(api.UNKNOWN_TASK_KIND, 'logic');
});

test('自动默认·resolveTaskKindOf/taskKindOf：查表顺序＝用户数据 > 现算默认 > normal；带图仍压过默认；手选命中默认即以此为准；身份键口径与兜底不变', () => {
  const T = api.resolveTaskKindOf;
  const text = { messages: [{ role: 'user', content: 'text' }] };
  const image = { messages: [{ role: 'user', content: [{ type: 'image' }] }] };
  const defaults = { reviewer: 'logic', 'vision-reader': 'multimodal', writer: 'normal' }; // presetDefaultsOf 只含非普通项，这里故意多放一个 normal 验防御
  assert.deepEqual(T({ identityKey: 'reviewer', presetTaskMap: {}, presetDefaults: defaults }), { taskKind: 'logic', taskKindSource: 'preset-default' }, '在册预设、用户没改 → 现算默认（逻辑型）');
  assert.deepEqual(T({ identityKey: 'vision-reader', presetTaskMap: {}, presetDefaults: defaults }), { taskKind: 'multimodal', taskKindSource: 'preset-default' }, '现算默认（多模态）');
  assert.deepEqual(T({ identityKey: 'writer', presetTaskMap: {}, presetDefaults: defaults }), { taskKind: 'normal', taskKindSource: 'default' }, '默认表里的 normal 不算「命中」（来源仍是 default）');
  assert.deepEqual(T({ identityKey: 'prompt-manager', presetTaskMap: {}, presetDefaults: defaults }), { taskKind: 'normal', taskKindSource: 'default' }, '不在默认表（认不出）→ 普通');
  // 用户数据压过默认
  assert.deepEqual(T({ identityKey: 'reviewer', presetTaskMap: { reviewer: 'normal' }, presetDefaults: defaults }), { taskKind: 'normal', taskKindSource: 'map' }, '用户改成普通 → 按用户');
  assert.deepEqual(T({ identityKey: 'vision-reader', presetTaskMap: { 'vision-reader': 'logic' }, presetDefaults: defaults }), { taskKind: 'logic', taskKindSource: 'map' }, '用户改成逻辑型 → 按用户');
  // 带图：非手选时压过默认与映射
  assert.deepEqual(T({ payload: image, identityKey: 'reviewer', presetTaskMap: {}, presetDefaults: defaults }), { taskKind: 'multimodal', taskKindSource: 'image' }, '带图压过现算默认');
  assert.deepEqual(T({ payload: image, identityKey: 'writer', presetTaskMap: {}, presetDefaults: defaults }), { taskKind: 'multimodal', taskKindSource: 'image' }, '带图照常多模态');
  // 手选（席位定位到某在册预设）：命中默认即以此为准，带图不越过（与命中映射/类型词同口径）
  assert.deepEqual(T({ payload: image, identityKey: 'reviewer', presetTaskMap: {}, presetDefaults: defaults, manual: true }), { taskKind: 'logic', taskKindSource: 'preset-default' }, '手选＋现算默认＋带图 → 按默认');
  assert.deepEqual(T({ payload: image, identityKey: 'reviewer', presetTaskMap: { reviewer: 'normal' }, presetDefaults: defaults, manual: true }), { taskKind: 'normal', taskKindSource: 'map' }, '手选时用户映射优先于默认');
  assert.deepEqual(T({ payload: image, identityKey: 'nobody', presetTaskMap: {}, presetDefaults: defaults, manual: true }), { taskKind: 'multimodal', taskKindSource: 'image' }, '手选了但映射/类型词/默认都不命中 → 仍按带图');
  // 规范类型词优先于默认表
  assert.deepEqual(T({ identityKey: 'logic', presetTaskMap: {}, presetDefaults: { logic: 'multimodal' } }), { taskKind: 'logic', taskKindSource: 'canonical' }, '类型词自身即类型');
  // 身份键口径不变：规范词、未登记兜底都不受默认表影响
  assert.deepEqual(T({ identityKey: 'ghost', identityKind: 'subagent', presetTaskMap: {}, presetDefaults: defaults, presetUnregistered: true }), { taskKind: 'logic', taskKindSource: 'unknown-fallback' }, '查无预设 → 仍走 unknown-fallback（查无的预设不会在默认表里）');
  assert.deepEqual(T({ identityKey: 'ghost', identityKind: 'lead', presetTaskMap: {}, presetDefaults: defaults, presetUnregistered: true }), { taskKind: 'normal', taskKindSource: 'default' }, '主对话查无 → 仍不兜底');
  assert.deepEqual(T({ identityKey: null, identityKind: 'subagent', presetTaskMap: {}, presetDefaults: defaults }), { taskKind: 'normal', taskKindSource: 'default' }, '无标识 → 普通');
  // 登记表读不到（presetDefaults=null/缺席）→ 行为与改动前逐项相同
  assert.deepEqual(T({ identityKey: 'reviewer', presetTaskMap: {}, presetDefaults: null }), { taskKind: 'normal', taskKindSource: 'default' }, '无默认表 → 普通（旧宿主形态）');
  assert.deepEqual(T({ identityKey: 'reviewer', presetTaskMap: {} }), { taskKind: 'normal', taskKindSource: 'default' }, '不传 presetDefaults → 普通');
  assert.deepEqual(T({ payload: image, identityKey: 'reviewer', presetTaskMap: {}, presetDefaults: defaults, manual: true, presetUnregistered: false }), { taskKind: 'logic', taskKindSource: 'preset-default' });
  // taskKindOf 同口径
  assert.equal(api.taskKindOf({ payload: text, identityKey: 'reviewer', presetTaskMap: {}, presetDefaults: defaults }), 'logic');
  assert.equal(api.taskKindOf({ payload: image, identityKey: 'reviewer', presetTaskMap: {}, presetDefaults: defaults }), 'multimodal');
  assert.equal(api.taskKindOf({ payload: text, identityKey: 'reviewer', presetTaskMap: {}, presetDefaults: { reviewer: 'bogus' } }), 'normal', '默认表里的非法值按未命中');
  assert.equal(api.taskKindOf({ payload: text, identityKey: 'reviewer', presetTaskMap: {}, presetDefaults: { reviewer: 'normal' } }), 'normal');
});

test('自动默认·presetRegistryFacts：查宿主注册表一次，同时给出「查无」与「在册默认表」；注册表缺席/抛错/非数组 → 不兜底、无默认表；isPresetUnregistered 口径不变', async () => {
  const roster = [{ id: 'reviewer', name: '审查员' }, { id: 'vision-reader', name: '识图' }, { id: 'writer' }, 'plain'];
  const ctx = { get: (name) => (name === 'agentPresets' ? { list: async () => roster } : undefined) };
  assert.deepEqual(await api.presetRegistryFacts({ agentPreset: 'reviewer' }, ctx), { unregistered: false, defaults: { reviewer: 'logic', 'vision-reader': 'multimodal' } }, '在册 → 默认表＝presetDefaultsOf(登记表)，只含非普通项');
  assert.deepEqual(await api.presetRegistryFacts({ agentPreset: 'ghost' }, ctx), { unregistered: true, defaults: { reviewer: 'logic', 'vision-reader': 'multimodal' } }, '查无 → unregistered，默认表照给');
  assert.deepEqual(await api.presetRegistryFacts({ agentPreset: '  ' }, ctx), { unregistered: false, defaults: null }, '预设名为空 → 不查');
  assert.deepEqual(await api.presetRegistryFacts({ agentPreset: 'x' }, null), { unregistered: false, defaults: null }, '无 ctx → 不查');
  assert.deepEqual(await api.presetRegistryFacts({ agentPreset: 'x' }, { get: () => undefined }), { unregistered: false, defaults: null }, '服务缺席');
  assert.deepEqual(await api.presetRegistryFacts({ agentPreset: 'x' }, { get: () => ({}) }), { unregistered: false, defaults: null }, '无 list');
  assert.deepEqual(await api.presetRegistryFacts({ agentPreset: 'x' }, { get: () => ({ list: async () => { throw new Error('boom'); } }) }), { unregistered: false, defaults: null }, '查询抛错');
  assert.deepEqual(await api.presetRegistryFacts({ agentPreset: 'x' }, { get: () => ({ list: async () => 'nope' }) }), { unregistered: false, defaults: null }, '非数组');
  assert.deepEqual(await api.presetRegistryFacts({ agentPreset: 'x' }, { get: () => { throw new Error('denied'); } }), { unregistered: false, defaults: null }, 'ctx.get 抛错');
  // isPresetUnregistered 仍是同一判定的薄封装
  assert.equal(await api.isPresetUnregistered({ agentPreset: 'reviewer' }, ctx), false);
  assert.equal(await api.isPresetUnregistered({ agentPreset: 'ghost' }, ctx), true);
  assert.equal(await api.isPresetUnregistered({ agentPreset: 'plain' }, ctx), false, '字符串行也算在册');
});

// ===== leader 手选优先＋池兜底——集成换挡行为 =====
const okChunkP = { type: 'token' };
const stopChunkP = { type: 'finish', reason: { kind: 'stop' } };
const iterOfP = (chunks) => (async function* g() { yield* chunks; })();
const LEDGER_TMP = path.join(TMP_BASE, 'ledger.jsonl');
const rtLeadP = (sid) => ({ ctx: { get: (n) => (n === 'sessions' ? { list: () => [{ id: sid, header: { id: sid, isSeeded: false } }] } : undefined) } });
const rateLimit429 = { failure: { code: 'RATE_LIMIT', message: 'rate limited (mock 429)', status: 429 } };
const interceptOpts = { preLoopAttempts: 2, sleepMs: 5, firstChunkTimeoutMs: 500, ledgerFile: LEDGER_TMP, preLoopDelayMs: 0 };
/** 跑一条 leader 请求并收全程落点（next 按 provider 分流）。返回 { sent, out }。 */
async function runLeaderSent(payload, next, sid) {
  const sent = [];
  const wrapped = async (p) => { sent.push(p.provider); return next(p); };
  const res = await h.intercept(payload, wrapped, rtLeadP(sid), null, interceptOpts);
  const out = [];
  for await (const c of res) out.push(c);
  return { sent, out };
}

test('集成·手选 provider 可用时池内其他 provider 不进候选首位（直通路径零池参与）: 队内命中后只试手选，池内 alpha 一次都不碰', async () => {
  await writePool({ 's-p23': slotOf() });
  await writeModelPool(modelPoolOf());
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const next = (p) => (p.provider === 'hand-picked' ? iterOfP([okChunkP, stopChunkP]) : rateLimit429);
  const { sent, out } = await runLeaderSent({ provider: 'hand-picked', model: 'hp1', sessionId: 's-p23' }, next, 's-p23');
  assert.deepEqual(sent, ['hand-picked'], `手选可用：直通只发手选（实际 ${JSON.stringify(sent)}），池内 alpha 不参与`);
  assert.equal(out[out.length - 1].reason.kind, 'stop', '内容流照常返回');
});

test('集成·手选 429 后兜底候选＝任务池∩会话池 main 列: 先落手选、429 后换到 alpha；池外 beta 不作为兜底候选', async () => {
  await writePool({ 's-p24': slotOf() }); // 会话池 main 列＝{alpha}
  await writeModelPool(modelPoolOf());    // normal=[alpha,beta]
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const next = (p) => (p.provider === 'alpha' ? iterOfP([okChunkP, stopChunkP]) : rateLimit429);
  const { sent, out } = await runLeaderSent({ provider: 'hand-picked', model: 'hp1', sessionId: 's-p24' }, next, 's-p24');
  assert.equal(sent[0], 'hand-picked', '先落手选 provider（手动优先不变）');
  assert.ok(sent.includes('alpha'), `429 后兜底落到池 main 列 alpha（实际 ${JSON.stringify(sent)}）`);
  assert.equal(sent[sent.length - 1], 'alpha', '最终胜出＝池内兜底候选');
  assert.ok(!sent.includes('beta'), `池外 beta 不作为兜底候选（实际 ${JSON.stringify(sent)}）`);
  assert.equal(out[out.length - 1].reason.kind, 'stop', '换挡成功后内容流照常返回');
});

test('集成·池含 provider Y 而手选 X 失败→换到 Y: 池 main 只含 beta，手选 hand-picked 429 → 兜底换成 beta', async () => {
  await writePool({ 's-p25': { useSystem: false, configureTeam: false, configureTask: false, apis: [
    { name: 'beta', main: 'beta', team: '', task: '' },
  ] } }); // 会话池 main 列＝{beta}
  await writeModelPool(modelPoolOf());
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const next = (p) => (p.provider === 'beta' ? iterOfP([okChunkP, stopChunkP]) : rateLimit429);
  const { sent, out } = await runLeaderSent({ provider: 'hand-picked', model: 'hp1', sessionId: 's-p25' }, next, 's-p25');
  assert.equal(sent[0], 'hand-picked', '先试手选 X');
  assert.ok(sent.includes('beta'), `X 失败后换到池内 Y=beta（实际 ${JSON.stringify(sent)}）`);
  assert.equal(sent[sent.length - 1], 'beta', '胜出＝Y');
  assert.ok(!sent.includes('alpha'), `alpha 不在会话池 main 列，不作为兜底候选（实际 ${JSON.stringify(sent)}）`);
  assert.equal(out[out.length - 1].reason.kind, 'stop', '换挡成功');
});

test('useSystem:true 时不限制（走原有 leader 逻辑）: poolSet=null → 池内候选不受会话池约束但仍有候选；总开关表为空则全放行', async () => {
  // 约定「全局池决定可用」（表外 provider 按不可用处理）：旧 fixture 用 apiSwitches:[] 模拟「无开关全放行」
  // 已不成立（空表＝全部未登记＝全不可用），改为登记全开；「空表全不可用」单独断言在末尾。
  await writePool({ 's-p26': slotOf({ useSystem: true }) }); // useSystem=true → 不限制
  await writeModelPool(modelPoolOf());                         // 总开关 alpha/beta/gamma 全开 → 池内候选 = normal 全量
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const rt = { ctx: { get: () => undefined } };
  const ctx = () => ({ identity: { kind: 'lead', sessionId: 's-p26' }, isMainDialogue: true,
    requestApi: { provider: 'hand-picked', model: 'hp1' }, rt });
  const plan = h.queuePlanOf(ctx());
  assert.deepEqual(plan.items.map((it) => it.api.provider), ['hand-picked', 'alpha', 'beta'], 'useSystem：会话池不限制，任务池 normal 全量作兜底（按任务池顺序）');
  assert.ok(!plan.items.some((it) => it.source === 'pool-fallback'), '旧来源 pool-fallback 不再生成');
  const q = h.maintainQueue({ identity: { kind: 'lead', sessionId: 's-p26' }, isMainDialogue: true, requestApi: { provider: 'hand-picked', model: 'hp1' }, rt });
  assert.deepEqual(q.filter((e) => e.available).map((e) => h.keyOf(e)), ['hand-picked::hp1', 'alpha::m1', 'beta::m2'], '队列可用项按任务池顺序');
  // 空开关表（面板从未登记任何 provider）→ 全放行：池内 alpha/beta 入队，主对话队列含池内候选
  await writeModelPool(modelPoolOf({ apiSwitches: [] }));
  const empty = h.queuePlanOf(ctx());
  assert.deepEqual(empty.items.map((it) => it.api.provider), ['hand-picked', 'alpha', 'beta'], '空开关表：全放行，任务池候选入队');
  assert.deepEqual(empty.excludedBySwitch, [], '空开关表：excludedBySwitch 为空');
  const eq = h.maintainQueue({ identity: { kind: 'lead', sessionId: 's-p26' }, isMainDialogue: true, requestApi: { provider: 'hand-picked', model: 'hp1' }, rt });
  assert.deepEqual(eq.filter((e) => e.available).map((e) => h.keyOf(e)), ['hand-picked::hp1', 'alpha::m1', 'beta::m2'], '空开关表：主对话队列含池内候选');
});

test('池空不崩溃: apis 为空数组 / main 列全不勾（空候选槽位）→ null，leader 建队不抛、会话池不限制（1.0.23 存量保护口径）', async () => {
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const rt = { ctx: { get: () => undefined } };
  await writeModelPool(modelPoolOf()); // 任务池有候选；会话池空槽位归 null → 不限制
  // 形态①：apis 空数组
  await writePool({ 's-p27': { useSystem: false, configureTeam: false, configureTask: false, apis: [] } });
  let set = api.resolvePoolAllowSet('s-p27', 'lead');
  assert.equal(set, null, '空数组→null（未配置口径，fail-open）');
  let plan = h.queuePlanOf({ identity: { kind: 'lead', sessionId: 's-p27' }, isMainDialogue: true,
    requestApi: { provider: 'hand-picked', model: 'hp1' }, rt });
  assert.deepEqual(plan.items.map((it) => it.api.provider), ['hand-picked', 'alpha', 'beta'], '不崩溃；会话池不限制 → 任务池候选照常入队');
  // 形态②：main 列全不勾（旧行全空记录）
  await writePool({ 's-p27': { useSystem: false, configureTeam: false, configureTask: false, apis: [
    { name: 'alpha', main: '', team: '', task: '' },
    { name: 'beta', main: '', team: '', task: '' },
  ] } });
  set = api.resolvePoolAllowSet('s-p27', 'lead');
  assert.equal(set, null, '全不勾→null（空候选槽位＝未配置口径）');
  plan = h.queuePlanOf({ identity: { kind: 'lead', sessionId: 's-p27' }, isMainDialogue: true,
    requestApi: { provider: 'hand-picked', model: 'hp1' }, rt });
  assert.deepEqual(plan.items.map((it) => it.api.provider), ['hand-picked', 'alpha', 'beta'], '同口径不崩溃且不误禁');
});

// ===== 池路径契约 → 改写为 store 直读契约（用例保留） =====
// 背景：原 poolsPathOf 四级解析（config poolsPath → env API_MASTER_POOLS_FILE → state 目录 → ~）随跨仓文件契约
// 整体废除；钩子与面板同一进程同一 store。本组钉死：reader 注入链、横幅行、fail-open、旧 env 兼容 WARN。

test('（改写）reader 注入链: createHookAdapter 把 poolStore 包成 poolReader；未注入 → null；setPoolReader(null) 清除', () => {
  assert.equal(typeof adapter.getPoolReader().sessionAllowSet, 'function', '适配器产出 reader');
  // 工厂创建即注入（createHookAdapter 创建时调用 setPoolReader）
  assert.equal(api.getPoolReader(), adapter.getPoolReader(), '核心消费面拿到的是同一 reader');
  assert.equal('poolsPathOf' in api, false, '四级路径函数已删除');
  assert.equal('configurePoolsPath' in api, false, 'config 路径注入已删除');
  assert.equal('DEFAULT_POOLS_PATH' in api, false, '默认池文件路径常量已删除');
  assert.equal('POOLS_FILE_ENV' in api, false, 'env API_MASTER_POOLS_FILE 常量已删除');
});

test('（改写）空白/非法输入穿透: sessionAllowSetOf 对 null/数组/缺字段 pool 均归 null（含空候选槽位），不抛错', () => {
  assert.equal(api.sessionAllowSetOf(null, 'subagent'), null);
  assert.equal(api.sessionAllowSetOf(undefined, 'subagent'), null);
  assert.equal(api.sessionAllowSetOf([], 'subagent'), null);
  assert.equal(api.sessionAllowSetOf({ useSystem: true }, 'lead'), null);
  assert.equal(api.sessionAllowSetOf({ useSystem: false, apis: 'not-array' }, 'subagent'), null, 'apis 非数组按空处理 → 空候选槽位归 null');
  assert.equal(api.sessionAllowSetOf({ useSystem: false, apis: [null, 42, { name: '', main: 'x' }, { name: 'ok', main: '' }] }, 'subagent'), null, '非法行跳过；勾选为空串不算勾 → 收集不到行值归 null');
});

test('（改写）面板写的池经 store 被钩子读到（原缺陷「面板写的文件从未被钩子读到」的回归锁——现在是同一 store）', async () => {
  // 面板 pool.set 落盘 + 内存；钩子 resolvePoolAllowSet 读同一 store
  const r = await poolStore.set('sA', { ...slotOf({ configureTask: true }), updatedAt: 1 });
  assert.equal(r.ok, true);
  assert.deepEqual([...api.resolvePoolAllowSet('sA', 'subagent')], ['beta'], '钩子经 store 读到面板写的池（task 列勾 beta）');
  await poolStore.clear('sA');
  assert.equal(api.resolvePoolAllowSet('sA', 'subagent'), null, 'clear 后钩子读到 null（fail-open）');
});

test('（改写）启动横幅: 行格式 `[api-pool] sessions=<n> modelPool=<configured|empty>`；有槽时无 WARN', async () => {
  const logged = [];
  const warned = [];
  await writePool({ 's-banner': slotOf() });
  const r = api.logPoolsBanner({ sessionCount: 1, modelPoolConfigured: true, log: (m) => logged.push(m), warn: (m) => warned.push(m) });
  assert.equal(logged.length, 1);
  assert.equal(logged[0], '[api-pool] sessions=1 modelPool=configured', '横幅行逐字格式');
  assert.equal(warned.length, 0, '有槽不打 WARN');
  assert.deepEqual(r.lines, logged, '返回 lines 供测试断言');
});

test('（改写）启动横幅 fail-open: 会话池为空 → sessions=0 且 WARN 明示「会话池未配置，过滤 fail-open」', () => {
  const logged = [];
  const warned = [];
  api.logPoolsBanner({ sessionCount: 0, modelPoolConfigured: false, log: (m) => logged.push(m), warn: (m) => warned.push(m) });
  assert.equal(logged[0], '[api-pool] sessions=0 modelPool=empty');
  assert.equal(warned.length, 1, '空池恰一条 WARN');
  assert.match(warned[0], /会话池未配置，过滤 fail-open/, 'WARN 文案明示 fail-open');
});

test('（改写）fail-open 行为: 横幅 WARN 后过滤面恒放行（null 集），且不抛错；面板随后保存即生效', async () => {
  api.logPoolsBanner({ sessionCount: 0, modelPoolConfigured: false, log: () => {}, warn: () => {} });
  assert.equal(api.resolvePoolAllowSet('sB', 'subagent'), null, '槽缺失→不限制（fail-open）');
  assert.equal(api.poolAllowsCandidate(api.resolvePoolAllowSet('sB', 'subagent'), { provider: 'anything' }, 'allowlist'), true, '候选恒放行');
  await writePool({ sB: slotOf({ configureTask: true }) });
  assert.deepEqual([...api.resolvePoolAllowSet('sB', 'subagent')], ['beta'], '面板保存后读到池');
});

// ===== 合并新增：任务类型判定 / 三交集 / apiSwitches / 手选优先（四项约定） =====

test('contentHasImage: type===image 块命中（顶层/嵌套数组/子 content）；text 块与字符串不命中', () => {
  assert.equal(api.contentHasImage([{ type: 'text', text: 'hi' }]), false);
  assert.equal(api.contentHasImage([{ type: 'image', source: { type: 'base64' } }]), true, '顶层 image 块');
  assert.equal(api.contentHasImage([[{ type: 'image' }]]), true, '嵌套数组');
  assert.equal(api.contentHasImage([{ type: 'tool_result', content: [{ type: 'image' }] }]), true, '子 content 内 image');
  assert.equal(api.contentHasImage('plain string'), false);
  assert.equal(api.contentHasImage(null), false);
  assert.equal(api.contentHasImage([{ type: 'image_url' }]), false, '非精确 type 不误判');
});

test('payloadHasImage: messages[].content 含 image 命中；无 messages 时看顶层 content', () => {
  assert.equal(api.payloadHasImage({ messages: [{ role: 'user', content: [{ type: 'text', text: 'q' }] }] }), false);
  assert.equal(api.payloadHasImage({ messages: [{ role: 'user', content: [{ type: 'image' }] }] }), true);
  assert.equal(api.payloadHasImage({ messages: [{ role: 'user', content: 'q' }, { role: 'user', content: [[{ type: 'image' }]] }] }), true);
  assert.equal(api.payloadHasImage({ content: [{ type: 'image' }] }), true, '顶层 content 兜底');
  assert.equal(api.payloadHasImage(null), false);
});

test('taskKindOf: 请求含 image → multimodal（请求级优先于标识映射）；标识命中 → 映射值；未命中 → normal', () => {
  // 约定「system 身份标识绑定全局 API 池」：入参 agentPreset 改为 identityKey（payload 标记优先，回落 identity 的角色名/preset 名）；
  // 判定规则不变：带图走多模态（身份优先、带图改走多模态），否则查 presetTaskMap[identityKey]，未命中 normal。旧断言按新签名改写。
  const map = { reviewer: 'logic', vision: 'multimodal', worker: 'normal' };
  assert.equal(api.taskKindOf({ payload: { messages: [{ content: [{ type: 'image' }] }] }, identityKey: 'reviewer', presetTaskMap: map }), 'multimodal', 'image 优先于 标识=logic');
  assert.equal(api.taskKindOf({ payload: { messages: [{ content: 'text' }] }, identityKey: 'reviewer', presetTaskMap: map }), 'logic', '标识命中 logic');
  assert.equal(api.taskKindOf({ payload: { messages: [{ content: 'text' }] }, identityKey: 'vision', presetTaskMap: map }), 'multimodal', '标识命中 multimodal');
  assert.equal(api.taskKindOf({ payload: { messages: [{ content: 'text' }] }, identityKey: 'worker', presetTaskMap: map }), 'normal', '标识命中 normal');
  assert.equal(api.taskKindOf({ payload: { messages: [{ content: 'text' }] }, identityKey: 'unknown-preset', presetTaskMap: map }), 'normal', '未命中 → normal');
  assert.equal(api.taskKindOf({ payload: { messages: [{ content: 'text' }] }, identityKey: null, presetTaskMap: map }), 'normal', '无标识 → normal');
  assert.equal(api.taskKindOf({}), 'normal', '全空 → normal');
  assert.equal(api.taskKindOf({ identityKey: 'x', presetTaskMap: { x: 'bogus' } }), 'normal', '非法映射值按未命中');
  assert.equal(api.taskKindOf({ agentPreset: 'reviewer', presetTaskMap: map }), 'normal', '旧入参 agentPreset 已废（不再参与判定）→ normal');
});

test('taskKindOf 规范类型词（修复「类型选择与模型池中的类型完全不一致」）：identityKey 本身是 logic/normal/multimodal → 直接作为类型，不再要求映射表同名条目', () => {
  // 用户路径：席位类型面板「直接指定类型」存的就是类型词。旧口径 identityKey='logic' 查映射表未命中 → normal，
  // 选了「逻辑型」却落普通池——两套词表完全对不上。新口径：类型词即类型。
  const emptyMap = {};
  assert.equal(api.taskKindOf({ payload: { messages: [{ content: 'text' }] }, identityKey: 'logic', presetTaskMap: emptyMap }), 'logic', 'identityKey=logic → logic（无需映射条目）');
  assert.equal(api.taskKindOf({ payload: { messages: [{ content: 'text' }] }, identityKey: 'normal', presetTaskMap: emptyMap }), 'normal', 'identityKey=normal → normal');
  assert.equal(api.taskKindOf({ payload: { messages: [{ content: 'text' }] }, identityKey: 'multimodal', presetTaskMap: emptyMap }), 'multimodal', 'identityKey=multimodal → multimodal');
  assert.equal(api.taskKindOf({ identityKey: 'logic' }), 'logic', '连映射表都不传（null）→ 类型词仍生效（席位覆盖值不依赖映射表）');
  // 带图优先级不变：非手选时 image 压过类型词（身份优先、带图改走多模态）
  const image = { messages: [{ content: [{ type: 'image' }] }] };
  assert.equal(api.taskKindOf({ payload: image, identityKey: 'logic', presetTaskMap: emptyMap }), 'multimodal', '非手选：带图压过类型词 → multimodal');
  // 手选优先级不变：manual（席位覆盖）＋类型词 → 手选即判定依据，带图不越过（与 manual&&mapped 同一支）
  assert.equal(api.taskKindOf({ payload: image, identityKey: 'logic', presetTaskMap: emptyMap, manual: true }), 'logic', '手选＋类型词＋带图 → 按手选 logic');
  // 映射表同名条目优先于类型词自身（显式配置压过默认语义；两值都是合法类型，不产生不可判状态）
  assert.equal(api.taskKindOf({ payload: { messages: [{ content: 'text' }] }, identityKey: 'logic', presetTaskMap: { logic: 'normal' } }), 'normal', '映射表里有 logic 条目 → 用条目值');
  // 角色名语义不变：非类型词未命中仍 normal
  assert.equal(api.taskKindOf({ payload: { messages: [{ content: 'text' }] }, identityKey: 'reviewer', presetTaskMap: emptyMap }), 'normal', '非类型词未命中 → normal（角色名语义不变）');
});

test('switchVerdictOf/switchAllowsCandidate: 表内关闭 → disabled；时段窗外 → outside-window；表外未登记 → 自动可用（reason=unregistered-auto-on）；空表/无表放行（unmanaged）；手选来源恒放行', () => {
  // 约定「所有勾选直接反映状态」取代 「表非空时表外不可用」：表外 provider 视为
  // enabled:true 且无禁用段 → 放行 reason='unregistered-auto-on'（新 reason 仅日志/展示用）；仅表内 enabled:false / 禁用段内 才不可用。
  // 空表（size 0）与无表（switchTable 为 null，开关面缺席）仍都放行（reason='unmanaged'，约定）。
  const table = api.switchTableOf({ apiSwitches: [
    { provider: 'off', enabled: false, window: null },
    { provider: 'night', enabled: true, window: '22:00-08:00' },
    { provider: 'always', enabled: true, window: null },
  ] });
  assert.deepEqual(api.switchVerdictOf(table, 'off', 12 * 60), { allowed: false, reason: 'disabled' });
  assert.deepEqual(api.switchVerdictOf(table, 'night', 12 * 60), { allowed: false, reason: 'outside-window' });
  assert.deepEqual(api.switchVerdictOf(table, 'night', 23 * 60), { allowed: true, reason: 'on' }, '跨零点时段 23:00 在窗内');
  assert.deepEqual(api.switchVerdictOf(table, 'night', 3 * 60), { allowed: true, reason: 'on' }, '跨零点时段 03:00 在窗内');
  assert.deepEqual(api.switchVerdictOf(table, 'always', 12 * 60), { allowed: true, reason: 'on' });
  assert.deepEqual(api.switchVerdictOf(table, 'unmanaged', 12 * 60), { allowed: true, reason: 'unregistered-auto-on' }, '表外未登记 → 自动可用（约定，reason=unregistered-auto-on）');
  assert.deepEqual(api.switchVerdictOf(api.switchTableOf({ apiSwitches: [] }), 'alpha', 12 * 60), { allowed: true, reason: 'unmanaged' }, '空表＝全放行（约定，reason=unmanaged）');
  assert.deepEqual(api.switchVerdictOf(null, 'off', 12 * 60), { allowed: true, reason: 'unmanaged' }, '无表（开关面缺席）放行，fail-open 不动（reason=unmanaged）');
  // 手选来源恒放行
  assert.equal(api.switchAllowsCandidate(table, { provider: 'off' }, 'leader-slot', 12 * 60), true, 'leader-slot 豁免开关');
  assert.equal(api.switchAllowsCandidate(table, { provider: 'off' }, 'request-payload', 12 * 60), true, 'request-payload 豁免开关');
  assert.equal(api.switchAllowsCandidate(table, { provider: 'off' }, 'allowlist', 12 * 60), false, '自动候选受开关约束');
  assert.equal(api.switchAllowsCandidate(table, { provider: 'off' }, 'model-pool', 12 * 60), false, '任务池候选受开关约束');
  assert.equal(api.switchAllowsCandidate(api.switchTableOf({ apiSwitches: [] }), { provider: 'who' }, 'allowlist', 12 * 60), true, '空表＝全放行，自动候选可用');
  assert.equal(api.isManualSource('leader-slot'), true);
  assert.equal(api.isManualSource('allowlist'), false);
});

test('switchVerdictOf（disabledWindows 口径，约定 多禁用段）: 落在任一禁用段 → outside-window；跨零点段两侧禁用；24:00 终点；非法段 → invalid-window；与旧 window 数据同口径', () => {
  const table = api.switchTableOf({ apiSwitches: [
    { provider: 'night', enabled: true, disabledWindows: ['22:00-06:00'] },
    { provider: 'lunch', enabled: true, disabledWindows: ['12:00-13:00', '18:00-19:00'] },
    { provider: 'till', enabled: true, disabledWindows: ['22:00-24:00'] },
    { provider: 'none', enabled: true, disabledWindows: [] },
    { provider: 'legacy', enabled: true, window: '09:00-17:00' },
    { provider: 'broken', enabled: true, disabledWindows: ['02:00-02:00'] },
  ] });
  const m = (h, mm = 0) => h * 60 + mm;
  assert.deepEqual(api.switchVerdictOf(table, 'night', m(12)), { allowed: true, reason: 'on' }, 'night 12:00 段外可用');
  assert.deepEqual(api.switchVerdictOf(table, 'night', m(23)), { allowed: false, reason: 'outside-window' }, 'night 23:00 跨零点段禁用');
  assert.deepEqual(api.switchVerdictOf(table, 'night', m(3)), { allowed: false, reason: 'outside-window' }, 'night 03:00 次日段禁用');
  assert.deepEqual(api.switchVerdictOf(table, 'lunch', m(12, 30)), { allowed: false, reason: 'outside-window' }, '多段：午段禁用');
  assert.deepEqual(api.switchVerdictOf(table, 'lunch', m(18, 30)), { allowed: false, reason: 'outside-window' }, '多段：晚段禁用');
  assert.deepEqual(api.switchVerdictOf(table, 'lunch', m(15)), { allowed: true, reason: 'on' }, '多段：段间可用');
  assert.deepEqual(api.switchVerdictOf(table, 'till', m(23, 30)), { allowed: false, reason: 'outside-window' }, '22:00-24:00：23:30 禁用');
  assert.deepEqual(api.switchVerdictOf(table, 'till', m(12)), { allowed: true, reason: 'on' }, '22:00-24:00：12:00 可用');
  assert.deepEqual(api.switchVerdictOf(table, 'none', m(12)), { allowed: true, reason: 'on' }, '空数组＝全天可用');
  assert.deepEqual(api.switchVerdictOf(table, 'legacy', m(10)), { allowed: true, reason: 'on' }, '旧 window 09-17：10:00 窗内');
  assert.deepEqual(api.switchVerdictOf(table, 'legacy', m(18)), { allowed: false, reason: 'outside-window' }, '旧 window 09-17：18:00 窗外（补集段 17:00-09:00 命中）');
  assert.deepEqual(api.switchVerdictOf(table, 'broken', m(12)), { allowed: false, reason: 'invalid-window' }, '零长段非法 → invalid-window（不可用，不放行）');
  assert.deepEqual(api.switchVerdictOf(table, 'off-missing', m(12)), { allowed: true, reason: 'unregistered-auto-on' }, '表外未登记 → 自动可用（约定，reason=unregistered-auto-on）');
});

test('停用时段（「停用按钮」回归用例）：enabled:false 的时段当不存在——落在停用段内不判 outside-window；生效段仍禁制；删掉 enabled 判定（把停用段当生效段）此用例即红', () => {
  const table = api.switchTableOf({ apiSwitches: [
    // 只有停用段 ＝ 全天可用（效果与删除一致，数据保留）
    { provider: 'stopped-only', enabled: true, disabledWindows: [{ start: '12:00', end: '13:00', enabled: false }] },
    // 混合：生效段 02:00-06:00 ＋ 停用段 12:00-13:00
    { provider: 'mixed', enabled: true, disabledWindows: ['02:00-06:00', { start: '12:00', end: '13:00', enabled: false }] },
    // API 级独立覆盖的停用段（inherit=false）同样当不存在
    { provider: 'base', enabled: true, disabledWindows: [], apis: [
      { model: 'own-stopped', inherit: false, enabled: true, disabledWindows: [{ start: '20:00', end: '21:00', enabled: false }] },
    ] },
  ] });
  const m = (h, mm = 0) => h * 60 + mm;
  assert.deepEqual(api.switchVerdictOf(table, 'stopped-only', m(12, 30)), { allowed: true, reason: 'on' }, '12:30 落停用段 → 可用（当不存在）');
  assert.deepEqual(api.switchVerdictOf(table, 'mixed', m(12, 30)), { allowed: true, reason: 'on' }, '停用段不参与判定');
  assert.deepEqual(api.switchVerdictOf(table, 'mixed', m(3)), { allowed: false, reason: 'outside-window' }, '03:00 落生效段 → 仍禁用');
  assert.deepEqual(api.switchVerdictOf(table, 'mixed', m(15)), { allowed: true, reason: 'on' }, '15:00 段外可用');
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'base', model: 'own-stopped' }, m(20, 30)), { allowed: true, reason: 'on' }, 'API 级停用段同样当不存在');
  // 手选路径同口径：停用段不构成不可用
  assert.deepEqual(api.manualPickAvailability(table, { provider: 'mixed', model: 'x' }, m(12, 30)), { available: true, reason: 'on' }, '手选落停用段 → 可用');
  // 非法对象形态（enabled 非布尔 / 时刻非法）→ invalid-window 不可用（不猜）
  const bad = api.switchTableOf({ apiSwitches: [{ provider: 'bad', enabled: true, disabledWindows: [{ start: '12:00', end: '13:00', enabled: 'yes' }] }] });
  assert.deepEqual(api.switchVerdictOf(bad, 'bad', m(12)), { allowed: false, reason: 'invalid-window' }, 'enabled 非布尔 → invalid-window');
});

test('apiSwitchVerdictOf（约定「provider 分块两层」）: provider 总闸关 → 其下所有 API 全不可用（即使独立设为可用）；provider 开＋inherit/无覆盖 → 跟 provider 时段；provider 开＋独立 → 自己的 enabled/时段；provider 时段内但 API 独立时段外 → 不可用', () => {
  const table = api.switchTableOf({ apiSwitches: [
    { provider: 'main-off', enabled: false, disabledWindows: [], apis: [{ model: 'm1', inherit: false, enabled: true, disabledWindows: [] }] },
    { provider: 'ghost', enabled: true, disabledWindows: ['12:00-13:00'], apis: [] },
    { provider: 'base', enabled: true, disabledWindows: ['12:00-13:00'], apis: [
      { model: 'inherit-m', inherit: true },
      { model: 'own-off', inherit: false, enabled: false, disabledWindows: [] },
      { model: 'own-window', inherit: false, enabled: true, disabledWindows: ['20:00-21:00'] },
      { model: 'own-all', inherit: false, enabled: true, disabledWindows: [] },
    ] },
  ] });
  const m = (h, mm = 0) => h * 60 + mm;
  // ① provider 总闸关 → 全不可用，即使该 API 独立设为可用（独立不能 override 总闸）
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'main-off', model: 'm1' }, m(10)), { allowed: false, reason: 'disabled' }, 'provider 关 + 独立勾着 → 仍不可用（总闸）');
  // ② 无 apis（缺省/空数组）→ 全继承 provider
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'ghost', model: 'x1' }, m(12, 30)), { allowed: false, reason: 'outside-window' }, 'provider 12:30 禁用段内 → 继承不可用');
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'ghost', model: 'x1' }, m(10)), { allowed: true, reason: 'on' }, 'provider 时段外 → 继承可用');
  // ③ inherit:true → 跟 provider
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'base', model: 'inherit-m' }, m(12, 30)), { allowed: false, reason: 'outside-window' }, 'inherit 跟 provider 禁用段');
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'base', model: 'inherit-m' }, m(10)), { allowed: true, reason: 'on' }, 'inherit 跟 provider 可用');
  // ④ 独立：自己的 enabled/时段
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'base', model: 'own-off' }, m(10)), { allowed: false, reason: 'disabled' }, '独立 own-off → 自己 enabled=false 不可用');
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'base', model: 'own-window' }, m(20, 30)), { allowed: false, reason: 'outside-window' }, '独立 own-window：provider 时段内外都不救 20:30 在 API 自己禁用段 → 不可用');
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'base', model: 'own-window' }, m(12, 30)), { allowed: false, reason: 'outside-window' }, 'own-window 12:30：provider 禁用段内 → 仍不可用');
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'base', model: 'own-window' }, m(10)), { allowed: true, reason: 'on' }, 'own-window 10:00：provider 段外且 API 无自己禁用 → 可用');
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'base', model: 'own-all' }, m(12, 30)), { allowed: false, reason: 'outside-window' }, 'own-all 12:30：独立无自己禁用段但仍受 provider 禁用段约束 → 不可用（不能 override 总闸时段？——provider 时段也适用独立行）');
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'base', model: 'own-all' }, m(10)), { allowed: true, reason: 'on' }, 'own-all 10:00 可用');
  // ⑤ 无 model 的 api（model 空/null）→ 只按 provider 判
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'base' }, m(10)), { allowed: true, reason: 'on' }, '无 model → 按 provider');
  // ⑥ 手选可用性经 apiSwitchVerdictOf：独立 own-off 被手选 → manual-override:disabled 可用；own-window 20:30 → 不可用（手选不 override 时段）
  assert.deepEqual(api.manualPickAvailability(table, { provider: 'base', model: 'own-off' }, m(10)), { available: true, reason: 'manual-override:disabled' }, '独立取消勾选 → 手选 override 可用');
  assert.deepEqual(api.manualPickAvailability(table, { provider: 'base', model: 'own-window' }, m(20, 30)), { available: false, reason: 'outside-window' }, '独立自己在禁用段 → 手选不 override，不可用');
});

test('时段继承（语义解耦：可用性 ⊥ 时段来源）：inherit=false 且 disabledWindows 字段缺省 → 时段跟 provider（沿用 provider 判定，防偷跑不判全天）；字段存在含空数组 → 自己的时段（provider 总闸时段仍先挡）；可用性独立 enabled 与时段来源互不牵动；存量 [] 条目判定零漂移', () => {
  const table = api.switchTableOf({ apiSwitches: [
    { provider: 'win', enabled: true, disabledWindows: ['12:00-13:00'], apis: [
      { model: 'inherit-win', inherit: false, enabled: true }, // 字段缺省 → 时段继承 provider（新形态）
      { model: 'own-empty', inherit: false, enabled: true, disabledWindows: [] }, // 字段存在空数组 → 独立且无自有时段（存量形态）
      { model: 'own-off', inherit: false, enabled: false }, // 可用性独立关（时段继承）
    ] },
    { provider: 'open', enabled: true, disabledWindows: [], apis: [
      { model: 'inherit-anytime', inherit: false, enabled: true }, // provider 无时段 + 时段继承 → 任意时刻可用
    ] },
  ] });
  const m = (h, mm = 0) => h * 60 + mm;
  // ① 字段缺省 → 时段继承 provider（防偷跑约束：删掉 apiSwitchVerdictOf 的 windowsInherited 分支改判「全天」本用例即红）
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'win', model: 'inherit-win' }, m(12, 30)), { allowed: false, reason: 'outside-window' }, '字段缺省 12:30：provider 禁用段内 → 不可用（继承 provider 时段，不判全天）');
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'win', model: 'inherit-win' }, m(10)), { allowed: true, reason: 'on' }, '字段缺省 10:00：provider 段外 → 可用');
  // ② 字段存在（含空数组）→ 自己的时段；provider 总闸时段仍由 pv 先挡（同口径，存量 [] 条目零漂移）
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'win', model: 'own-empty' }, m(12, 30)), { allowed: false, reason: 'outside-window' }, '空数组 12:30：provider 禁用段内 → 仍不可用');
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'win', model: 'own-empty' }, m(10)), { allowed: true, reason: 'on' }, '空数组 10:00：可用');
  // ③ 可用性独立与时段来源互不牵动
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'win', model: 'own-off' }, m(10)), { allowed: false, reason: 'disabled' }, '可用性独立关 → disabled（时段继承不影响该判定）');
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'open', model: 'inherit-anytime' }, m(23)), { allowed: true, reason: 'on' }, 'provider 无时段 + 时段继承 → 任意时刻可用');
  // ④ 手选路径同口径：手选不 override 继承来的 provider 时段
  assert.deepEqual(api.manualPickAvailability(table, { provider: 'win', model: 'inherit-win' }, m(12, 30)), { available: false, reason: 'outside-window' }, '手选落继承的 provider 禁用段 → 不可用');
});

test('manualPickAvailability 三态（约定「手选模型可以 override 手动取消勾选，但不能 override 禁用时段」）: on → 可用；disabled → 可用（manual-override:disabled）；表外 unregistered-auto-on → 自动可用（约定，不再需要 override）；outside-window / invalid-window → 不可用', () => {
  const table = api.switchTableOf({ apiSwitches: [
    { provider: 'always', enabled: true, disabledWindows: [] },
    { provider: 'off', enabled: false, disabledWindows: [] },
    { provider: 'night', enabled: true, disabledWindows: ['17:00-09:00'] },
    { provider: 'broken', enabled: true, disabledWindows: ['02:00-02:00'] },
  ] });
  const m = (h, mm = 0) => h * 60 + mm;
  // ① on：登记、启用、不在禁用段 → 可用，reason 透传 switchVerdictOf
  assert.deepEqual(api.manualPickAvailability(table, { provider: 'always', model: 'x' }, m(12)), { available: true, reason: 'on' }, 'on → 可用');
  // ② disabled：手动取消勾选 → 手选 override，可用，原因带 manual-override 前缀
  assert.deepEqual(api.manualPickAvailability(table, { provider: 'off', model: 'x' }, m(12)), { available: true, reason: 'manual-override:disabled' }, 'disabled → 手选 override 可用');
  // ③ unregistered-auto-on：表外未登记 → 自动可用（旧「手选 override 才可用」已废）
  assert.deepEqual(api.manualPickAvailability(table, { provider: 'ghost', model: 'x' }, m(12)), { available: true, reason: 'unregistered-auto-on' }, '表外未登记 → 自动可用（reason=unregistered-auto-on）');
  // ④ outside-window：落在禁用段 → 手选不 override，不可用；段外即恢复
  assert.deepEqual(api.manualPickAvailability(table, { provider: 'night', model: 'x' }, m(18)), { available: false, reason: 'outside-window' }, '18:00 在禁用段 17:00-09:00 内 → 不可用');
  assert.deepEqual(api.manualPickAvailability(table, { provider: 'night', model: 'x' }, m(3)), { available: false, reason: 'outside-window' }, '03:00 次日段仍禁用 → 不可用');
  assert.deepEqual(api.manualPickAvailability(table, { provider: 'night', model: 'x' }, m(12)), { available: true, reason: 'on' }, '12:00 段外 → 可用（禁用段过了即恢复）');
  // ⑤ invalid-window：时段字段非法 → 不可用，不放行
  assert.deepEqual(api.manualPickAvailability(table, { provider: 'broken', model: 'x' }, m(12)), { available: false, reason: 'invalid-window' }, '非法段 → 不可用');
  // ⑥ 空表/无表（开关面缺席）→ 走 switchVerdictOf 的放行路径，reason=unmanaged（与池内候选同口径）
  assert.deepEqual(api.manualPickAvailability(api.switchTableOf({ apiSwitches: [] }), { provider: 'who' }, m(12)), { available: true, reason: 'unmanaged' }, '空表＝全放行（约定）');
  assert.deepEqual(api.manualPickAvailability(null, { provider: 'who' }, m(12)), { available: true, reason: 'unmanaged' }, '无表＝fail-open 放行');
  // ⑦ api 缺席：表非空 → 视为表外 → 自动可用（纯函数不抛；入队侧 add 另有 !api?.provider 守卫，不会真入队）
  assert.deepEqual(api.manualPickAvailability(table, null, m(12)), { available: true, reason: 'unregistered-auto-on' }, 'api=null 不抛错，表外自动可用（reason=unregistered-auto-on）');
});

test('taskPoolCandidates: 按任务池顺序输出、过 apiSwitches；关闭/窗外/未登记进 excluded 并带 reason；非法行跳过', () => {
  const mp = modelPoolOf({ apiSwitches: [
    { provider: 'alpha', enabled: true, window: null },
    { provider: 'beta', enabled: false, window: null },
    { provider: 'gamma', enabled: true, window: '22:00-08:00' },
  ], pools: { logic: [], normal: [{ provider: 'gamma', model: 'g1' }, { provider: 'beta', model: 'm2' }, { provider: 'alpha', model: 'm1' }], multimodal: [] } });
  const noon = 12 * 60;
  const r = api.taskPoolCandidates(mp, 'normal', noon);
  assert.deepEqual(r.rows, [{ provider: 'alpha', model: 'm1' }], 'gamma 窗外、beta 关闭，只剩 alpha');
  assert.deepEqual(r.excluded, [{ provider: 'gamma', model: 'g1', source: 'model-pool', reason: 'outside-window' }, { provider: 'beta', model: 'm2', source: 'model-pool', reason: 'disabled' }], 'excluded 带原因（阶段 2：附 model 与 source=model-pool，可直接并入 plan.excludedBySwitch）');
  const night = api.taskPoolCandidates(mp, 'normal', 23 * 60);
  assert.deepEqual(night.rows.map((e) => e.provider), ['gamma', 'alpha'], '顺序＝任务池顺序（gamma 在前）');
  assert.deepEqual(api.taskPoolCandidates(null, 'normal', noon), { rows: [], excluded: [] }, '无模型池 → 空');
  assert.deepEqual(api.taskPoolCandidates(mp, 'logic', noon).rows, [], 'logic 池为空');
  // 新口径：无 apiSwitches 字段的模型池＝空表＝全放行 → alpha 入 rows（旧断言「alpha 不可用」已废）；
  // 非法行（null / 空 provider）仍由 taskPoolEntries 跳过。
  const empty = api.taskPoolCandidates({ pools: { normal: [null, { provider: '', model: 'x' }, { provider: 'alpha' }] } }, 'normal', noon);
  assert.deepEqual(empty.rows, [{ provider: 'alpha', model: '' }], '空表全放行：非法行跳过、alpha 保留');
  assert.deepEqual(empty.excluded, [], '空表全放行：excluded 为空');
  // 表非空但未登记 alpha → 自动可用（旧口径「未登记不可用」已废）
  const registered = api.taskPoolCandidates({ apiSwitches: [{ provider: 'gamma', enabled: true, window: null }], pools: { normal: [null, { provider: 'alpha' }] } }, 'normal', noon);
  assert.deepEqual(registered.rows, [{ provider: 'alpha', model: '' }], '表非空：表外 alpha 自动可用');
  assert.deepEqual(registered.excluded, [], '表外 alpha 不再记 unmanaged');
});

test('三交集与顺序（leader）: 任务池顺序决定优先级 ∩ 会话池 main 列 ∩ 开关；池外与关闭项剔除', async () => {
  // 任务池 normal=[gamma, beta, alpha, delta]；会话池 main={beta, alpha, delta}；开关 delta 关闭
  await writePool({ 'm6': slotOf({ apis: [
    { name: 'beta', main: 'beta', team: '', task: '' },
    { name: 'alpha', main: 'alpha', team: '', task: '' },
    { name: 'delta', main: 'delta', team: '', task: '' },
  ] }) });
  await writeModelPool(modelPoolOf({ apiSwitches: [
    { provider: 'alpha', enabled: true, window: null },
    { provider: 'beta', enabled: true, window: null },
    { provider: 'gamma', enabled: true, window: null },
    { provider: 'delta', enabled: false, window: null },
  ], pools: { logic: [], normal: [{ provider: 'gamma', model: 'g1' }, { provider: 'beta', model: 'm2' }, { provider: 'alpha', model: 'm1' }, { provider: 'delta', model: 'd1' }], multimodal: [] } }));
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const plan = h.queuePlanOf({ identity: { kind: 'lead', sessionId: 'm6' }, isMainDialogue: true, requestApi: { provider: 'hand', model: 'hp' }, rt: { ctx: { get: () => undefined } } });
  const poolItems = plan.items.filter((it) => it.source === 'model-pool');
  assert.deepEqual(poolItems.map((it) => it.api.provider), ['beta', 'alpha'], 'gamma 不在会话池、delta 开关关闭 → 按任务池顺序剩 beta, alpha');
  assert.deepEqual(poolItems.map((it) => it.api.model), ['m2', 'm1'], 'model 取任务池条目');
});

test('会话池收窄（subagent）: 池内候选须同时在会话池 task 列；池内非空时允许清单不入队（新口径）', async () => {
  // 会话池 configureTask=true，task 列只勾 alpha
  await writePool({ 'm7-lead': slotOf({ configureTask: true, apis: [
    { name: 'alpha', main: 'alpha', team: '', task: 'alpha' },
    { name: 'beta', main: '', team: 'beta', task: '' },
  ] }) });
  await writeModelPool(modelPoolOf({ pools: { logic: [], normal: [{ provider: 'beta', model: 'm2' }, { provider: 'alpha', model: 'm1' }], multimodal: [] } }));
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const rt = { ctx: { get: (n) => (n === 'sessions' ? { list: () => [
    { id: 'm7-lead', header: { id: 'm7-lead', isSeeded: false } },
    { id: 'm7-sub', header: { id: 'm7-sub', origin: 'subagent', delegationDepth: 1, parentSession: 'm7-lead' } },
  ] } : undefined) } };
  const plan = h.queuePlanOf({ identity: { kind: 'subagent', sessionId: 'm7-sub' }, isMainDialogue: false, requestApi: { provider: 'zai-coding-cn', model: 'glm-5.3' }, rt });
  const poolItems = plan.items.filter((it) => it.source === 'model-pool');
  // 约定「全局池决定可用与顺序，其他首选兜底」：alpha 以 model-pool 来源入队（旧断言「allowlist 首来源保留、model-pool 为空」已废）
  assert.deepEqual(poolItems.map((it) => `${it.api.provider}::${it.api.model}`), ['alpha::m1'], 'beta 不在会话池 task 列被收窄掉；alpha 以池内候选身份入队');
  assert.deepEqual(plan.items.filter((it) => it.source === 'allowlist'), [], '池内候选非空 → 允许清单不入队');
  assert.deepEqual(plan.excludedByPool, [], 'alpha::m1 本在全局池内（同键由 model-pool 承载），不算被全局池排除；beta 不在允许清单');
  assert.ok(plan.items.some((it) => it.source === 'request-payload'), '本请求 payload 豁免保留');
});

test('总开关关闭后自动候选不落、手选仍落: alpha 关闭 → allowlist/任务池中的 alpha 全剔除；手选 alpha 的 leader 请求仍以 alpha 首发', async () => {
  await writeModelPool(modelPoolOf({ apiSwitches: [
    { provider: 'alpha', enabled: false, window: null },
    { provider: 'beta', enabled: true, window: null },
  ] }));
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const rt = { ctx: { get: (n) => (n === 'sessions' ? { list: () => [
    { id: 'm8-lead', header: { id: 'm8-lead', isSeeded: false } },
    { id: 'm8-sub', header: { id: 'm8-sub', origin: 'subagent', delegationDepth: 1, parentSession: 'm8-lead' } },
  ] } : undefined) } };
  // 子代理：allowlist 含 alpha（fixture），但 alpha 关闭 → 剔除
  const subPlan = h.queuePlanOf({ identity: { kind: 'subagent', sessionId: 'm8-sub' }, isMainDialogue: false, requestApi: { provider: 'zai-coding-cn', model: 'glm-5.3' }, rt });
  assert.ok(!subPlan.items.some((it) => it.api.provider === 'alpha' && it.source !== 'request-payload'), 'alpha 关闭：自动候选不落');
  assert.ok(!subPlan.items.some((it) => it.source === 'model-pool' && it.api.provider === 'alpha'), '任务池中的 alpha 同样不落');
  // leader：手选 alpha（request-payload）仍首位
  const leadPlan = h.queuePlanOf({ identity: { kind: 'lead', sessionId: 'm8-lead' }, isMainDialogue: true, requestApi: { provider: 'alpha', model: 'm1' }, rt });
  assert.equal(leadPlan.items[0].api.provider, 'alpha', '手选 alpha 仍在首位（豁免开关）');
  assert.equal(leadPlan.items[0].source, 'request-payload');
  // 行为级：手选 alpha 的请求真实发出
  const next = (p) => (p.provider === 'alpha' ? iterOfP([okChunkP, stopChunkP]) : rateLimit429);
  const { sent } = await runLeaderSent({ provider: 'alpha', model: 'm1', sessionId: 'm8-lead' }, next, 'm8-lead');
  assert.deepEqual(sent, ['alpha'], `手选 alpha 可用 → 只发 alpha（实际 ${JSON.stringify(sent)}）`);
});

test('时段窗外排除（跨零点 22:00-08:00）: 12:00 时 night 候选不落，23:00 时落；nowMinute 由适配器注入', async () => {
  await writeModelPool(modelPoolOf({ apiSwitches: [
    { provider: 'alpha', enabled: true, window: '22:00-08:00' },
  ], pools: { logic: [], normal: [{ provider: 'alpha', model: 'm1' }], multimodal: [] } }));
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const ctx = (sid) => ({ identity: { kind: 'lead', sessionId: sid }, isMainDialogue: true, requestApi: { provider: 'hand', model: 'hp' }, rt: { ctx: { get: () => undefined } } });
  try {
    fixedMinute = 12 * 60;
    let plan = h.queuePlanOf(ctx('m9-noon'));
    assert.deepEqual(plan.items.map((it) => it.api.provider), ['hand'], '12:00 窗外：alpha 不作兜底');
    fixedMinute = 23 * 60;
    plan = h.queuePlanOf(ctx('m9-night'));
    assert.deepEqual(plan.items.map((it) => it.api.provider), ['hand', 'alpha'], '23:00 窗内：alpha 作兜底');
    fixedMinute = 3 * 60;
    plan = h.queuePlanOf(ctx('m9-dawn'));
    assert.deepEqual(plan.items.map((it) => it.api.provider), ['hand', 'alpha'], '03:00 窗内（次日段）：alpha 作兜底');
    fixedMinute = 8 * 60;
    plan = h.queuePlanOf(ctx('m9-8am'));
    assert.deepEqual(plan.items.map((it) => it.api.provider), ['hand'], '08:00 终点不含：窗外');
  } finally { fixedMinute = null; }
});

test('preset 映射命中 → 任务类型池切换: agentPreset=reviewer 映射 logic → 用 logic 池候选；未映射 preset → normal 池', async () => {
  await writeModelPool(modelPoolOf()); // logic=[gamma], normal=[alpha,beta]
  assert.equal((await presetTaskMapStore.set({ reviewer: 'logic' })).ok, true);
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const mk = (sid, preset) => ({ identity: { kind: 'lead', sessionId: sid, agentPreset: preset }, isMainDialogue: true, requestApi: { provider: 'hand', model: 'hp' }, rt: { ctx: { get: () => undefined } } });
  let plan = h.queuePlanOf(mk('m10a', 'reviewer'));
  assert.equal(plan.taskKind, 'logic');
  assert.deepEqual(plan.items.filter((it) => it.source === 'model-pool').map((it) => it.api.provider), ['gamma'], 'logic 池候选 gamma');
  plan = h.queuePlanOf(mk('m10b', 'nobody'));
  assert.equal(plan.taskKind, 'normal', '未命中 → normal');
  assert.deepEqual(plan.items.filter((it) => it.source === 'model-pool').map((it) => it.api.provider), ['alpha', 'beta'], 'normal 池候选');
  plan = h.queuePlanOf(mk('m10c', null));
  assert.equal(plan.taskKind, 'normal', '无 preset → normal');
  assert.equal((await presetTaskMapStore.set({})).ok, true, '清理映射');
});

test('含 image 的请求优先走多模态池（覆盖 preset 映射）: preset=reviewer(logic) 但 payload 含 image → multimodal 池', async () => {
  // 表外 provider 不可用：vision-pro 须在总开关登记并开启才能从多模态池出候选（旧 fixture 未登记，旧口径放行）
  await writeModelPool(modelPoolOf({ apiSwitches: [...modelPoolOf().apiSwitches, { provider: 'vision-pro', enabled: true, window: null }],
    pools: { logic: [{ provider: 'gamma', model: 'g1' }], normal: [{ provider: 'alpha', model: 'm1' }], multimodal: [{ provider: 'vision-pro', model: 'v1' }] } }));
  assert.equal((await presetTaskMapStore.set({ reviewer: 'logic' })).ok, true);
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const plan = h.queuePlanOf({ identity: { kind: 'lead', sessionId: 'm11', agentPreset: 'reviewer' }, isMainDialogue: true,
    requestApi: { provider: 'hand', model: 'hp' }, payload: { provider: 'hand', model: 'hp', messages: [{ role: 'user', content: [{ type: 'image' }] }] }, rt: { ctx: { get: () => undefined } } });
  assert.equal(plan.taskKind, 'multimodal', 'image 优先于 preset 映射');
  assert.deepEqual(plan.items.filter((it) => it.source === 'model-pool').map((it) => it.api.provider), ['vision-pro'], '走多模态池');
  assert.equal((await presetTaskMapStore.set({})).ok, true);
});

test('agentPreset 经 resolveIdentity 从 session.header 读入并驱动映射（端到端：会话头 → identity → taskKind → 池）', async () => {
  await writeModelPool(modelPoolOf());
  assert.equal((await presetTaskMapStore.set({ reviewer: 'logic' })).ok, true);
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const rt = { ctx: { get: (n) => (n === 'sessions' ? { list: () => [{ id: 'm12', header: { id: 'm12', agentPreset: 'reviewer' } }] } : undefined) } };
  const identity = h.resolveIdentity({ sessionId: 'm12' }, rt);
  assert.equal(identity.agentPreset, 'reviewer');
  const plan = h.queuePlanOf({ identity, isMainDialogue: true, requestApi: { provider: 'hand', model: 'hp' }, rt });
  assert.equal(plan.taskKind, 'logic');
  assert.deepEqual(plan.items.filter((it) => it.source === 'model-pool').map((it) => it.api.provider), ['gamma']);
  assert.equal((await presetTaskMapStore.set({})).ok, true);
});

// ———— I 系列：system 身份标识绑定全局 API 池 ＋ 去请求级缓存（约定） ————
// 约定：「每个agent都应该有一个身份标识，可以放在system，身份标识与全局API策略绑定，这也就知道应该读取哪个池的顺序了。
// ……决定顺序的池是变化的了，不再是固定的，需要在每次队列维护时重新读取生成」。标识取值：preset 名为主，团队角色名覆盖；
// 带图：身份优先，带图改走多模态。
/** 宿主同款深度冻结（dsh-llm 对请求 payload 做 deepFreeze；此处复刻以验证 appendIdentityMark 不改原对象）。 */
const deepFreeze = (o) => {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v); }
  return o;
};
const sysMsg = (text) => ({ role: 'system', content: [{ type: 'text', text }] });
const poolItemsOf = (plan) => plan.items.filter((it) => it.source === 'model-pool').map((it) => it.api.provider);

test('identityKeyOf: 团队角色名覆盖 preset 名；无角色名回落 preset 名；都没有 → null', () => {
  assert.equal(api.identityKeyOf({ kind: 'teammate', name: 'architect', agentPreset: 'review' }), 'architect', '角色名覆盖');
  assert.equal(api.identityKeyOf({ kind: 'lead', name: '', agentPreset: 'review' }), 'review', '无角色名 → preset 名为主');
  assert.equal(api.identityKeyOf({ kind: 'lead', name: '   ', agentPreset: 'review' }), 'review', '纯空白角色名视为无');
  assert.equal(api.identityKeyOf({ kind: 'lead', name: '', agentPreset: null }), null, '都没有 → null');
  assert.equal(api.identityKeyOf({ kind: 'lead' }), null, '字段缺失 → null');
  assert.equal(api.identityKeyOf(null), null, 'null → null');
  assert.equal(api.identityKeyOf({ name: 123, agentPreset: 'review' }), 'review', '非字符串 name 忽略');
});

test('identityKeyFromPayload: 读回标记 key；多个标记取最后；多行文本里的标记行；非整行/无标记/字符串 content/无 messages → null', () => {
  const base = { messages: [sysMsg('sys'), { role: 'user', content: 'q' }] };
  assert.equal(api.identityKeyFromPayload(api.appendIdentityMark(base, 'review')), 'review', '读回 appendIdentityMark 写入的 key');
  assert.equal(api.identityKeyFromPayload(base), null, '原 payload 无标记 → null');
  const twice = api.appendIdentityMark(api.appendIdentityMark(base, 'review'), 'writer');
  assert.equal(api.identityKeyFromPayload(twice), 'writer', '多个标记取最后');
  assert.equal(api.identityKeyFromPayload({ messages: [{ role: 'system', content: [{ type: 'text', text: 'a\n[api-master:identity guard-directory]\nb' }] }] }), 'guard-directory', '多行文本里的标记行');
  assert.equal(api.identityKeyFromPayload({ messages: [{ role: 'system', content: [{ type: 'text', text: 'x [api-master:identity review] y' }] }] }), null, '非整行不匹配');
  assert.equal(api.identityKeyFromPayload({ messages: [{ role: 'system', content: [{ type: 'text', text: '[api-master:identity ]' }] }] }), null, '空 key 不匹配');
  assert.equal(api.identityKeyFromPayload({ messages: [{ role: 'system', content: 'plain' }] }), null, '字符串 content 无标记 → null');
  assert.equal(api.identityKeyFromPayload({ messages: [{ role: 'system', content: '[api-master:identity review]' }] }), 'review', '字符串 content 的标记行也认');
  assert.equal(api.identityKeyFromPayload({ messages: [] }), null, '无消息 → null');
  assert.equal(api.identityKeyFromPayload({}), null);
  assert.equal(api.identityKeyFromPayload(null), null);
});

test('appendIdentityMark 不改原对象: deepFreeze 的 payload 不抛且内容不变；其余消息与首条其余字段保持引用；只在首条 content 末尾追加新块', () => {
  const textBlock = { type: 'text', text: 'sys' };
  const first = { role: 'system', content: [textBlock], source: { kind: 'system-prompt' } };
  const user = { role: 'user', content: [{ type: 'text', text: 'q' }] };
  const payload = deepFreeze({ provider: 'p', model: 'm', maxTokens: 10, messages: [first, user] });
  const marked = api.appendIdentityMark(payload, 'review');
  assert.notEqual(marked, payload, '返回新对象');
  assert.equal(marked.messages.length, 2, '消息数不变');
  assert.equal(payload.messages.length, 2, '原 messages 长度不变');
  assert.equal(first.content.length, 1, '原首条 content 长度不变');
  assert.equal(first.content[0], textBlock, '原文本块引用不变');
  assert.notEqual(marked.messages[0], first, '首条为拷贝（非同一对象）');
  assert.equal(marked.messages[1], user, '其余消息保持引用');
  assert.equal(marked.messages[0].source, first.source, '首条其余字段保持引用');
  assert.equal(marked.messages[0].role, 'system');
  assert.equal(marked.messages[0].content[0], textBlock, '拷贝里原文本块保持引用');
  assert.deepEqual(marked.messages[0].content[1], { type: 'text', text: '[api-master:identity review]' }, '末尾追加一个新文本块');
  assert.equal(marked.provider, 'p');
  assert.equal(marked.model, 'm');
  assert.equal(marked.maxTokens, 10, '其余字段照抄');
  assert.equal(api.identityKeyFromPayload(marked), 'review');
});

test('appendIdentityMark 边界: key 为 null/空 原样返回；同 key 幂等不重复追加；换 key 追加在后；无 messages 原样返回；裸字符串 content 转块数组', () => {
  const base = { messages: [sysMsg('sys')] };
  assert.equal(api.appendIdentityMark(base, null), base, 'null → 原样');
  assert.equal(api.appendIdentityMark(base, ''), base, '空串 → 原样');
  const once = api.appendIdentityMark(base, 'review');
  assert.equal(api.appendIdentityMark(once, 'review'), once, '同 key → 同对象（幂等）');
  assert.equal(once.messages[0].content.length, 2, '不重复追加');
  assert.equal(api.identityKeyFromPayload(api.appendIdentityMark(once, 'writer')), 'writer', '换 key 追加在后、读最后');
  const noMsg = { provider: 'p' };
  assert.equal(api.appendIdentityMark(noMsg, 'review'), noMsg, '无 messages → 原样');
  const str = api.appendIdentityMark({ messages: [{ role: 'system', content: 'sys' }] }, 'review');
  assert.deepEqual(str.messages[0].content, [{ type: 'text', text: 'sys' }, { type: 'text', text: '[api-master:identity review]' }], '裸字符串 content → [原文本块, 标记块]');
  assert.equal(api.identityMarkOf('x'), '[api-master:identity x]');
  assert.equal(api.identityMarkOf(''), null);
});

test('adaptForApi 写入 system 标记: 有 identity → 发送拷贝首条末尾带标记（角色名覆盖 preset 名）、原 payload 不动；无 identity → 不追加', () => {
  const base = deepFreeze({ provider: 'out', model: 'x', maxTokens: 100, messages: [sysMsg('sys')] });
  const api1 = { provider: 'alpha', model: 'm1' };
  const byName = h.adaptForApi(base, api1, { identity: { kind: 'teammate', name: 'architect', agentPreset: 'review' } });
  assert.equal(api.identityKeyFromPayload(byName), 'architect', '角色名覆盖 preset 名');
  assert.equal(byName.provider, 'alpha');
  assert.equal(byName.model, 'm1');
  assert.equal(byName.maxTokens, 100);
  assert.equal(base.messages[0].content.length, 1, '原 payload 不动');
  const byPreset = h.adaptForApi(base, api1, { identity: { kind: 'lead', name: '', agentPreset: 'review' } });
  assert.equal(api.identityKeyFromPayload(byPreset), 'review', '无角色名 → preset 名');
  const none = h.adaptForApi(base, api1);
  assert.equal(none.messages, base.messages, '无 reqCtx → messages 引用不变（不追加）');
  assert.equal(h.adaptForApi(base, api1, { identity: { kind: 'lead', name: '', agentPreset: null } }).messages, base.messages, 'identity 无标识 → 不追加');
});

test('taskKindOf 新签名全链（identityKeyFromPayload ?? identityKeyOf → taskKindOf）: payload 标记优先于 identity；按标识查映射；带图走多模态；未命中 normal', () => {
  const map = { review: 'logic', reader: 'normal', vision: 'multimodal' };
  const identity = { kind: 'lead', name: '', agentPreset: 'review' };
  const keyOf = (p, id) => api.identityKeyFromPayload(p) ?? api.identityKeyOf(id);
  const marked = { messages: api.appendIdentityMark({ messages: [sysMsg('s')] }, 'vision').messages }; // 发送拷贝形态的 payload
  assert.equal(keyOf(marked, identity), 'vision', 'payload 标记优先于 identity 的 preset');
  assert.equal(api.taskKindOf({ payload: marked, identityKey: keyOf(marked, identity), presetTaskMap: map }), 'multimodal', '按标记查映射 → multimodal');
  assert.equal(api.taskKindOf({ payload: {}, identityKey: keyOf({}, identity), presetTaskMap: map }), 'logic', '无标记回落 preset → logic');
  assert.equal(api.taskKindOf({ payload: {}, identityKey: keyOf({}, { name: 'reader', agentPreset: 'review' }), presetTaskMap: map }), 'normal', '回落角色名 → normal');
  assert.equal(api.taskKindOf({ payload: { messages: [{ role: 'user', content: [{ type: 'image' }] }] }, identityKey: 'review', presetTaskMap: map }), 'multimodal', '带图覆盖 logic 标识（身份优先，带图改走多模态）');
  assert.equal(api.taskKindOf({ payload: {}, identityKey: 'nobody', presetTaskMap: map }), 'normal', '未命中 → normal');
  assert.equal(api.taskKindOf({ payload: {}, identityKey: keyOf({}, { kind: 'lead', name: '', agentPreset: null }), presetTaskMap: map }), 'normal', '都拿不到 → normal');
});

test('queuePlanOf 身份标识优先级: payload 标记 > identity.name > identity.agentPreset > normal（映射表经真实 store 注入）', async () => {
  await writeModelPool(modelPoolOf()); // logic=[gamma], normal=[alpha,beta], multimodal=[gamma]
  assert.equal((await presetTaskMapStore.set({ review: 'logic', architect: 'multimodal', writer: 'normal' })).ok, true);
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  try {
    const rt = { ctx: { get: () => undefined } };
    const mk = (identity, payload) => ({ identity, isMainDialogue: true, requestApi: { provider: 'hand', model: 'hp' }, payload, rt });
    const handPayload = { provider: 'hand', model: 'hp' };
    // ① payload 标记覆盖 identity（identity.agentPreset=review→logic，标记 writer→normal）
    const p1 = h.queuePlanOf(mk({ kind: 'lead', sessionId: 'i7', name: '', agentPreset: 'review' }, { ...handPayload, messages: api.appendIdentityMark({ messages: [sysMsg('s')] }, 'writer').messages }));
    assert.equal(p1.taskKind, 'normal', 'payload 标记 writer → normal（覆盖 identity.agentPreset=review）');
    assert.deepEqual(poolItemsOf(p1), ['alpha', 'beta']);
    // ② 无标记：角色名覆盖 preset
    const p2 = h.queuePlanOf(mk({ kind: 'lead', sessionId: 'i7', name: 'architect', agentPreset: 'review' }, { ...handPayload, messages: [sysMsg('s')] }));
    assert.equal(p2.taskKind, 'multimodal', 'identity.name=architect → multimodal（角色名覆盖 preset=review）');
    assert.deepEqual(poolItemsOf(p2), ['gamma'], '走多模态池');
    // ③ 无角色名 → preset
    const p3 = h.queuePlanOf(mk({ kind: 'lead', sessionId: 'i7', name: '', agentPreset: 'review' }, { ...handPayload, messages: [sysMsg('s')] }));
    assert.equal(p3.taskKind, 'logic', '回落 identity.agentPreset=review → logic');
    assert.deepEqual(poolItemsOf(p3), ['gamma'], '走 logic 池');
    // ④ 都没有 → normal
    const p4 = h.queuePlanOf(mk({ kind: 'lead', sessionId: 'i7', name: '', agentPreset: null }, { ...handPayload, messages: [sysMsg('s')] }));
    assert.equal(p4.taskKind, 'normal', '都拿不到 → normal');
  } finally { assert.equal((await presetTaskMapStore.set({})).ok, true, '清理映射'); }
});

test('去缓存·映射表: 同一在跑 reqCtx，首次建队后改映射表，第二次 queuePlanOf 的 taskKind 与候选池随之变化', async () => {
  await writeModelPool(modelPoolOf());
  assert.equal((await presetTaskMapStore.set({ review: 'logic' })).ok, true);
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  try {
    const reqCtx = { identity: { kind: 'lead', sessionId: 'i8', name: '', agentPreset: 'review' }, isMainDialogue: true, requestApi: { provider: 'hand', model: 'hp' }, payload: { provider: 'hand', model: 'hp', messages: [sysMsg('s')] }, rt: { ctx: { get: () => undefined } } };
    const p1 = h.queuePlanOf(reqCtx);
    assert.equal(p1.taskKind, 'logic', '首次建队：review→logic');
    assert.deepEqual(poolItemsOf(p1), ['gamma'], 'logic 池');
    assert.equal((await presetTaskMapStore.set({ review: 'multimodal' })).ok, true); // 用户在面板改映射
    const p2 = h.queuePlanOf(reqCtx);
    assert.equal(p2.taskKind, 'multimodal', '同一 reqCtx 二次维护读到新映射');
    assert.equal((await presetTaskMapStore.set({ review: 'normal' })).ok, true);
    const p3 = h.queuePlanOf(reqCtx);
    assert.equal(p3.taskKind, 'normal', '再改再变');
    assert.deepEqual(poolItemsOf(p3), ['alpha', 'beta'], 'normal 池');
  } finally { assert.equal((await presetTaskMapStore.set({})).ok, true, '清理映射'); }
});

test('去缓存·池顺序: 同一 reqCtx，面板调换 normal 池顺序后第二次 queuePlanOf 的候选顺序随之变化（保持全局池顺序）', async () => {
  await writeModelPool(modelPoolOf()); // normal=[alpha,beta]
  assert.equal((await presetTaskMapStore.set({})).ok, true);
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const reqCtx = { identity: { kind: 'lead', sessionId: 'i9' }, isMainDialogue: true, requestApi: { provider: 'hand', model: 'hp' }, rt: { ctx: { get: () => undefined } } };
  assert.deepEqual(poolItemsOf(h.queuePlanOf(reqCtx)), ['alpha', 'beta'], '首次：按全局池顺序 alpha, beta');
  await writeModelPool(modelPoolOf({ pools: { logic: [], normal: [{ provider: 'beta', model: 'm2' }, { provider: 'alpha', model: 'm1' }], multimodal: [] } })); // 面板调序
  assert.deepEqual(poolItemsOf(h.queuePlanOf(reqCtx)), ['beta', 'alpha'], '同一 reqCtx 二次维护按新顺序 beta, alpha');
});

test('去缓存·总开关: 同一 reqCtx，关闭 alpha 后第二次 queuePlanOf 剔除 alpha（reason disabled），改回后恢复', async () => {
  await writeModelPool(modelPoolOf());
  assert.equal((await presetTaskMapStore.set({})).ok, true);
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const reqCtx = { identity: { kind: 'lead', sessionId: 'i10' }, isMainDialogue: true, requestApi: { provider: 'hand', model: 'hp' }, rt: { ctx: { get: () => undefined } } };
  assert.deepEqual(poolItemsOf(h.queuePlanOf(reqCtx)), ['alpha', 'beta'], '首次：全开');
  await writeModelPool(modelPoolOf({ apiSwitches: [{ provider: 'alpha', enabled: false, window: null }, { provider: 'beta', enabled: true, window: null }, { provider: 'gamma', enabled: true, window: null }] }));
  const p2 = h.queuePlanOf(reqCtx);
  assert.deepEqual(poolItemsOf(p2), ['beta'], '同一 reqCtx 二次维护：alpha 被开关剔除');
  assert.deepEqual(p2.excludedBySwitch, [{ provider: 'alpha', model: 'm1', source: 'model-pool', reason: 'disabled' }], '剔除项进可观测表');
  await writeModelPool(modelPoolOf());
  assert.deepEqual(poolItemsOf(h.queuePlanOf(reqCtx)), ['alpha', 'beta'], '改回后第三次维护恢复');
});

test('switchTableOf 不做缓存: 同一 modelPool 两次调用返回不同 Map，开关变化立刻反映（hook-core 的 Cached 别名已取消）', () => {
  const mp = modelPoolOf();
  const t1 = api.switchTableOf(mp);
  const t2 = api.switchTableOf(mp);
  assert.notEqual(t1, t2, '每次新建 Map（无模块级缓存）');
  assert.equal(api.switchVerdictOf(t1, 'alpha', 12 * 60).allowed, true);
  const off = modelPoolOf({ apiSwitches: [{ provider: 'alpha', enabled: false, window: null }] });
  assert.equal(api.switchVerdictOf(api.switchTableOf(off), 'alpha', 12 * 60).reason, 'disabled', '改开关后新表立刻反映');
});

test('等待段生效: maintainQueue 建队后改池，waitForQueueChange 首段维护即读到新池并返回 changed（去缓存前 reqCtx 缓存让在跑请求永远看不到变化）', async () => {
  await writeModelPool(modelPoolOf());
  assert.equal((await presetTaskMapStore.set({})).ok, true);
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const reqCtx = { identity: { kind: 'lead', sessionId: 'i12' }, isMainDialogue: true, requestApi: { provider: 'hand', model: 'hp' }, rt: { ctx: { get: () => undefined } } };
  const q1 = h.maintainQueue(reqCtx);
  assert.deepEqual(q1.filter((e) => e.available).map((e) => e.provider), ['hand', 'alpha', 'beta'], '首次建队');
  await writeModelPool(modelPoolOf({ pools: { logic: [], normal: [{ provider: 'beta', model: 'm2' }], multimodal: [] } })); // 面板删掉 alpha
  const r = await h.waitForQueueChange(200, null, reqCtx, q1, { loopWaitSegmentMs: 5 });
  assert.equal(r.aborted, false);
  assert.equal(r.changed, true, '首段维护即读到新池 → 提前结束等待');
  assert.deepEqual(r.queue.filter((e) => e.available).map((e) => e.provider), ['hand', 'beta'], '新队列不含 alpha');
});

test('台账 sources 含 model-pool 新枚举: maintainQueue 挂的 sources Map 反映 model-pool 来源；旧 pool-fallback 不出现', async () => {
  await writePool({ 'm13': slotOf() });
  await writeModelPool(modelPoolOf());
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const q = h.maintainQueue({ identity: { kind: 'lead', sessionId: 'm13' }, isMainDialogue: true, requestApi: { provider: 'hand', model: 'hp' }, rt: { ctx: { get: () => undefined } } });
  const sources = h.queueSourcesOf(q);
  assert.equal(sources['hand::hp'], 'request-payload');
  assert.equal(sources['alpha::m1'], 'model-pool', '任务池候选来源标注');
  assert.ok(!Object.values(sources).includes('pool-fallback'), '旧枚举不出现');
});

test('无请求级缓存（约定「决定顺序的池是变化的，需要在每次队列维护时重新读取生成」）: 同一 reqCtx 二次 queuePlanOf 读到新会话池，且 reqCtx 上不落缓存字段', async () => {
  // 旧断言「同 reqCtx 复用 poolSet/modelPool/switchTable，pool.set 对在跑请求不生效」已废（依据上述口径）；改为每次现算。
  await writePool({ 'm14': slotOf() });
  await writeModelPool(modelPoolOf());
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const reqCtx = { identity: { kind: 'lead', sessionId: 'm14' }, isMainDialogue: true, requestApi: { provider: 'hand', model: 'hp' }, rt: { ctx: { get: () => undefined } } };
  const p1 = h.queuePlanOf(reqCtx);
  assert.deepEqual(p1.items.filter((it) => it.source === 'model-pool').map((it) => it.api.provider), ['alpha']);
  await writePool({ 'm14': slotOf({ useSystem: true }) }); // 面板改为 useSystem
  const p2 = h.queuePlanOf(reqCtx);
  assert.deepEqual(p2.items.filter((it) => it.source === 'model-pool').map((it) => it.api.provider), ['alpha', 'beta'], '同 reqCtx 二次维护即读到新值（useSystem 不限制 → 任务池全量；无缓存）');
  for (const k of ['poolSet', 'taskKind', 'modelPool', 'switchTable', 'taskPool']) assert.equal(k in reqCtx, false, `reqCtx.${k} 不再落缓存字段`);
});

test('reader 缺席时钩子 fail-open：setPoolReader(null) → 无池过滤、无任务池候选、无开关约束', async () => {
  await writePool({ 'm15': slotOf() });
  await writeModelPool(modelPoolOf({ apiSwitches: [{ provider: 'alpha', enabled: false, window: null }] }));
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const prev = api.getPoolReader();
  api.setPoolReader(null);
  try {
    const plan = h.queuePlanOf({ identity: { kind: 'subagent', sessionId: 'm15-sub' }, isMainDialogue: false, requestApi: { provider: 'zai-coding-cn', model: 'glm-5.3' }, rt: { ctx: { get: (n) => (n === 'sessions' ? { list: () => [
      { id: 'm15', header: { id: 'm15' } }, { id: 'm15-sub', header: { id: 'm15-sub', origin: 'subagent', delegationDepth: 1, parentSession: 'm15' } },
    ] } : undefined) } } });
    assert.deepEqual(plan.items.filter((it) => it.source === 'allowlist').map((it) => it.api.provider), ['alpha', 'beta'], '无 reader：会话池与开关均不约束（fail-open）');
    assert.ok(!plan.items.some((it) => it.source === 'model-pool'), '无 reader：无任务池候选');
    assert.equal(plan.taskKind, 'normal');
  } finally { api.setPoolReader(prev); }
});

test('旧 env API_MASTER_POOLS_FILE 兼容: 设置后核心不读该文件（store 为准），不抛错', async () => {
  // 废 env API_MASTER_POOLS_FILE。兼容面＝「读到旧 env 打一行 WARN 并按新名处理」——对池文件而言
  // 新名就是 store，故仅打 WARN、不读文件。WARN 由适配器 attach 时对 config 旧键打（见 plugin-shell 测试）；
  // 本例锁「env 存在也不影响 store 直读」。
  const legacyFile = path.join(TMP_BASE, 'legacy-pools.json');
  fs.writeFileSync(legacyFile, JSON.stringify({ version: 1, pools: { 'm16': slotOf({ configureTask: true, apis: [{ name: 'zzz', main: '', team: '', task: 'zzz' }] }) } }), 'utf8');
  const prev = process.env.API_MASTER_POOLS_FILE;
  process.env.API_MASTER_POOLS_FILE = legacyFile;
  try {
    await writePool({ 'm16': slotOf({ configureTask: true }) }); // store 里 task 列＝beta
    assert.deepEqual([...api.resolvePoolAllowSet('m16', 'subagent')], ['beta'], '读到的是 store，不是旧 env 指向的文件（zzz 不出现）');
  } finally {
    if (prev === undefined) delete process.env.API_MASTER_POOLS_FILE; else process.env.API_MASTER_POOLS_FILE = prev;
    fs.unlinkSync(legacyFile);
  }
});

// ===== 阶段 2 第一项：总开关接入候选计算 + excludedBySwitch 可观测性（约定；修订表外不可用） =====
// 口径：总开关约束自动候选（allowlist/model-current/legacy-state/model-pool）与池内候选；
// 手选来源（leader-slot/request-payload）豁免；**未登记 provider 不可用 reason=unmanaged**（lib/model-pool.mjs computeCandidates 同口径）。
// 旧来源 pool-fallback 已被 model-pool（全局池候选）替代（hook-core.mjs queuePlanOf 头注），此处按 model-pool 测。

const rtOfSessions = (sessions) => ({ ctx: { get: (n) => (n === 'sessions' ? { list: () => sessions.map((id) => ({ id, header: { id, isSeeded: false } })) } : undefined) } });
const subCtxOf = (sid, leader, requestApi = { provider: 'zai-coding-cn', model: 'glm-5.3' }) => ({
  identity: { kind: 'subagent', sessionId: sid }, isMainDialogue: false, requestApi,
  rt: { ctx: { get: (n) => (n === 'sessions' ? { list: () => [
    { id: leader, header: { id: leader, isSeeded: false } },
    { id: sid, header: { id: sid, origin: 'subagent', delegationDepth: 1, parentSession: leader } },
  ] } : undefined) } },
});

test('总开关关闭的 provider 从自动候选剔除并进 excludedBySwitch: alpha 关闭 → allowlist 的 alpha 剔除，表内记 {provider:alpha, source:allowlist, reason:disabled}', async () => {
  await writePool({ 's1-lead': { useSystem: true, configureTeam: false, configureTask: false, apis: [] } }); // useSystem → 会话池不限制，只看开关
  await writeModelPool(modelPoolOf({ apiSwitches: [{ provider: 'alpha', enabled: false, window: null }, { provider: 'beta', enabled: true, window: null }], pools: { logic: [], normal: [], multimodal: [] } }));
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const plan = h.queuePlanOf(subCtxOf('s1-sub', 's1-lead'));
  assert.ok(!plan.items.some((it) => it.source === 'allowlist' && it.api.provider === 'alpha'), 'alpha 关闭：自动候选不落');
  assert.deepEqual(plan.items.filter((it) => it.source === 'allowlist').map((it) => it.api.provider), ['beta'], 'beta 开着照常保留');
  assert.deepEqual(plan.excludedBySwitch, [{ provider: 'alpha', model: 'm1', source: 'allowlist', reason: 'disabled' }], '被剔除项逐条入表（provider/model/source/reason）');
});

test('同一 provider 作手选来源时保留（手选优先）: alpha 关闭，但 leader 手选 alpha 与子代理本请求 payload=alpha 都豁免，且不进 excludedBySwitch', async () => {
  // 表外 provider 不可用：beta 须登记开启，否则 beta 的 unmanaged 记录会混进本例只关心 alpha 的断言
  await writePool({ 's2-lead': slotOf({ useSystem: true }) });
  await writeModelPool(modelPoolOf({ apiSwitches: [{ provider: 'alpha', enabled: false, window: null }, { provider: 'beta', enabled: true, window: null }], pools: { logic: [], normal: [], multimodal: [] } }));
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  // leader：手选 alpha（request-payload）仍在首位
  const leadPlan = h.queuePlanOf({ identity: { kind: 'lead', sessionId: 's2-lead' }, isMainDialogue: true, requestApi: { provider: 'alpha', model: 'm1' }, rt: rtOfSessions(['s2-lead']) });
  assert.equal(leadPlan.items[0]?.api.provider, 'alpha', 'leader 手选 alpha 保留在首位');
  assert.equal(leadPlan.items[0]?.source, 'request-payload');
  assert.ok(!leadPlan.excludedBySwitch.some((e) => e.source === 'request-payload'), '手选来源不进 excludedBySwitch');
  // 子代理：本请求 payload=alpha（request-payload）豁免；allowlist 的 alpha 被剔除并记录。
  // 注意：上面 leader 建队已把 alpha 写入分槽 mainApis['s2-lead']（writeLeaderMainApi 副作用），子代理会以 leader-slot
  // 先承接同键 alpha::m1（add 去重按 key），故此处先清槽，单独验证 request-payload 豁免面。
  h.writeState({ mainApis: {} });
  const subPlan = h.queuePlanOf(subCtxOf('s2-sub', 's2-lead', { provider: 'alpha', model: 'm1' }));
  const rp = subPlan.items.filter((it) => it.source === 'request-payload');
  assert.deepEqual(rp.map((it) => it.api.provider), ['alpha'], '子代理本请求 payload=alpha 豁免保留');
  assert.deepEqual(subPlan.excludedBySwitch, [{ provider: 'alpha', model: 'm1', source: 'allowlist', reason: 'disabled' }], '同 provider 仅自动来源被记');
  // 子代理：leader 分槽 alpha（leader-slot）豁免开关。约定：非主对话手选放队尾（最低优先级）
  h.writeState({ mainApis: { 's2-lead': { provider: 'alpha', model: 'm1', source: 'test', updatedAt: 1, writerSessionId: 's2-lead' } } });
  const slotPlan = h.queuePlanOf(subCtxOf('s2-sub', 's2-lead'));
  const slotIdx = slotPlan.items.findIndex((it) => it.source === 'leader-slot');
  const lastPoolIdx = slotPlan.items.reduce((acc, it, i) => (it.source === 'model-pool' ? i : acc), -1);
  assert.ok(slotIdx >= 0, 'leader-slot 入队');
  assert.ok(slotIdx > lastPoolIdx, '子代理手选（leader-slot）排在池内候选之后（约定：非主对话手选最低优先级）');
  assert.equal(slotPlan.items[slotIdx]?.api.provider, 'alpha', 'leader 分槽 alpha（leader-slot）豁免开关');
  assert.ok(!slotPlan.excludedBySwitch.some((e) => e.source === 'leader-slot'), 'leader-slot 不进 excludedBySwitch');
});

test('窗外剔除（reason=outside-window）: alpha 时段 09:00-17:00，now=12:00 在窗内落；now=18:00 窗外剔除并记 outside-window', async () => {
  // 表外 provider 不可用：beta 登记（旧口径「beta 未纳管放行」已废）
  await writePool({ 's3-lead': slotOf({ useSystem: true }) });
  await writeModelPool(modelPoolOf({ apiSwitches: [{ provider: 'alpha', enabled: true, window: '09:00-17:00' }, { provider: 'beta', enabled: true, window: null }], pools: { logic: [], normal: [], multimodal: [] } }));
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const ctx = () => subCtxOf('s3-sub', 's3-lead');
  try {
    fixedMinute = 12 * 60;
    let plan = h.queuePlanOf(ctx());
    assert.deepEqual(plan.items.filter((it) => it.source === 'allowlist').map((it) => it.api.provider), ['alpha', 'beta'], '12:00 窗内：alpha 落（beta 已登记开启，照常落）');
    assert.deepEqual(plan.excludedBySwitch, [], '窗内无剔除记录');
    fixedMinute = 18 * 60;
    plan = h.queuePlanOf(ctx());
    assert.ok(!plan.items.some((it) => it.source === 'allowlist' && it.api.provider === 'alpha'), '18:00 窗外：alpha 剔除');
    assert.deepEqual(plan.excludedBySwitch, [{ provider: 'alpha', model: 'm1', source: 'allowlist', reason: 'outside-window' }], 'reason=outside-window');
  } finally { fixedMinute = null; }
});

test('跨零点时段（固定 now）: alpha 22:00-08:00，23:30 与 03:00 在窗内落；12:00 窗外剔除；边界 22:00 落、08:00 不落', async () => {
  // 表外 provider 不可用：beta 登记（旧口径「beta 未纳管放行」已废）
  await writePool({ 's4-lead': slotOf({ useSystem: true }) });
  await writeModelPool(modelPoolOf({ apiSwitches: [{ provider: 'alpha', enabled: true, window: '22:00-08:00' }, { provider: 'beta', enabled: true, window: null }], pools: { logic: [], normal: [], multimodal: [] } }));
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const ctx = () => subCtxOf('s4-sub', 's4-lead');
  const alphaIn = (plan) => plan.items.some((it) => it.source === 'allowlist' && it.api.provider === 'alpha');
  try {
    for (const [minute, expectIn, label] of [[23 * 60 + 30, true, '23:30 次日前段'], [3 * 60, true, '03:00 次日段'], [22 * 60, true, '22:00 起点含'], [8 * 60, false, '08:00 终点不含'], [12 * 60, false, '12:00 窗外']]) {
      fixedMinute = minute;
      const plan = h.queuePlanOf(ctx());
      assert.equal(alphaIn(plan), expectIn, `${label}（now=${minute}）`);
      if (!expectIn) assert.deepEqual(plan.excludedBySwitch, [{ provider: 'alpha', model: 'm1', source: 'allowlist', reason: 'outside-window' }], `${label}：记录 outside-window`);
    }
  } finally { fixedMinute = null; }
});

test('表外 provider 自动可用（computeCandidates 同口径，约定取代）: 开关表无 delta，delta 作任务池候选直接可用；仅表内关闭的 alpha 剔除并记 reason=disabled', async () => {
  // 约定「所有勾选直接反映状态」：未登记 provider 自动可用（视为 enabled:true 且无禁用段），
  // 不再记 reason=unmanaged（旧「表外不可用」已废，出处 lib/model-pool.mjs computeCandidates 与
  // lib/adapter/api-pool.mjs switchVerdictOf）。
  await writePool({ 's5-lead': slotOf({ useSystem: true }) });
  await writeModelPool({ apiSwitches: [{ provider: 'alpha', enabled: false, window: null }], pools: { logic: [], normal: [{ provider: 'delta', model: 'd1' }, { provider: 'alpha', model: 'm1' }], multimodal: [] } });
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const plan = h.queuePlanOf({ identity: { kind: 'lead', sessionId: 's5-lead' }, isMainDialogue: true, requestApi: { provider: 'hand', model: 'hp' }, rt: rtOfSessions(['s5-lead']) });
  assert.deepEqual(plan.items.map((it) => it.api.provider), ['hand', 'delta'], '主对话＝手选＋表外 delta（自动可用）；表内关闭的 alpha 不作候选');
  assert.deepEqual(plan.excludedBySwitch, [
    { provider: 'alpha', model: 'm1', source: 'model-pool', reason: 'disabled' },
  ], '仅表内关闭 alpha 记 disabled；表外 delta 无 unmanaged 记录');
  // 子代理：任务池候选非空（delta 可用）→ 不走 allowlist 兜底，allowlist 不触发、无 unmanaged 剔除记录
  const subPlan = h.queuePlanOf(subCtxOf('s5-sub', 's5-lead'));
  assert.ok(subPlan.items.some((it) => it.source === 'model-pool' && it.api.provider === 'delta'), '子代理同样拿到表外 delta');
  assert.equal(subPlan.excludedBySwitch.some((e) => e.reason === 'unmanaged'), false, '表外 provider 不再以 unmanaged 进剔除表');
});

test('任务池兜底候选（model-pool，替代旧 pool-fallback）同样被总开关过滤: 任务池 normal=[gamma,beta,alpha]，gamma 窗外、beta 关闭 → 只剩 alpha；剔除项以 source=model-pool 入表', async () => {
  await writePool({ 's6-lead': slotOf({ useSystem: true }) });
  await writeModelPool(modelPoolOf({ apiSwitches: [
    { provider: 'alpha', enabled: true, window: null },
    { provider: 'beta', enabled: false, window: null },
    { provider: 'gamma', enabled: true, window: '22:00-08:00' },
  ], pools: { logic: [], normal: [{ provider: 'gamma', model: 'g1' }, { provider: 'beta', model: 'm2' }, { provider: 'alpha', model: 'm1' }], multimodal: [] } }));
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  try {
    fixedMinute = 12 * 60;
    const plan = h.queuePlanOf({ identity: { kind: 'lead', sessionId: 's6-lead' }, isMainDialogue: true, requestApi: { provider: 'hand', model: 'hp' }, rt: rtOfSessions(['s6-lead']) });
    assert.deepEqual(plan.items.map((it) => it.api.provider), ['hand', 'alpha'], 'gamma 窗外、beta 关闭 → 兜底只剩 alpha');
    assert.deepEqual(plan.items.filter((it) => it.source === 'model-pool').map((it) => it.api.provider), ['alpha']);
    assert.deepEqual(plan.excludedBySwitch, [
      { provider: 'gamma', model: 'g1', source: 'model-pool', reason: 'outside-window' },
      { provider: 'beta', model: 'm2', source: 'model-pool', reason: 'disabled' },
    ], '任务池内被开关剔除的项按池顺序入表，带 model');
    // 行为级：队列可用项只剩手选与 alpha
    const q = h.maintainQueue({ identity: { kind: 'lead', sessionId: 's6-lead' }, isMainDialogue: true, requestApi: { provider: 'hand', model: 'hp' }, rt: rtOfSessions(['s6-lead']) });
    assert.deepEqual(q.filter((e) => e.available).map((e) => h.keyOf(e)), ['hand::hp', 'alpha::m1'], '队列可用项与计划一致');
    // 23:00 时 gamma 回到窗内 → 入列
    fixedMinute = 23 * 60;
    const night = h.queuePlanOf({ identity: { kind: 'lead', sessionId: 's6-lead' }, isMainDialogue: true, requestApi: { provider: 'hand', model: 'hp' }, rt: rtOfSessions(['s6-lead']) });
    assert.deepEqual(night.items.filter((it) => it.source === 'model-pool').map((it) => it.api.provider), ['gamma', 'alpha'], '23:00 gamma 回窗内');
    assert.deepEqual(night.excludedBySwitch, [{ provider: 'beta', model: 'm2', source: 'model-pool', reason: 'disabled' }], '只剩 beta 被记');
  } finally { fixedMinute = null; }
});

test('非法时段串 → reason=invalid-window（不可用，不放行）: 开关 enabled 但 window="25:00-99:00" 的 epsilon 自动候选剔除并记 invalid-window', async () => {
  await writePool({ 's7-lead': slotOf({ useSystem: true }) });
  // 绕过 store 校验直接经 reader 注入非法时段（存储层 set 会拒绝，故用注入通道模拟「校验被绕过」形态）
  const prev = api.getPoolReader();
  api.setPoolReader({ ...prev, modelPool: () => ({ apiSwitches: [{ provider: 'alpha', enabled: true, window: '25:00-99:00' }], pools: { logic: [], normal: [{ provider: 'alpha', model: 'm1' }], multimodal: [] } }) });
  try {
    h.writeState({ mainApis: {} });
    h.saveRegistry([]);
    const plan = h.queuePlanOf(subCtxOf('s7-sub', 's7-lead'));
    assert.ok(!plan.items.some((it) => it.source === 'allowlist' && it.api.provider === 'alpha'), '非法时段：alpha 自动候选剔除');
    assert.ok(!plan.items.some((it) => it.source === 'model-pool'), '非法时段：任务池 alpha 亦剔除');
    assert.deepEqual(plan.excludedBySwitch.filter((e) => e.reason === 'invalid-window').map((e) => e.source), ['model-pool', 'allowlist'], '两路自动候选均记 invalid-window');
    assert.equal(api.switchVerdictOf(api.switchTableOf({ apiSwitches: [{ provider: 'alpha', enabled: true, window: '25:00-99:00' }] }), 'alpha', 12 * 60).reason, 'invalid-window', 'switchVerdictOf 直接判 invalid-window');
  } finally { api.setPoolReader(prev); }
});

test('excludedBySwitch 同键去重与来源不串: 同一 alpha/m1 同时在任务池与 allowlist 被关闭 → 两来源各记一条（来源不同），同来源不重复；手选项不入表', async () => {
  await writePool({ 's8-lead': slotOf({ useSystem: true }) });
  await writeModelPool({ apiSwitches: [{ provider: 'alpha', enabled: false, window: null }], pools: { logic: [], normal: [{ provider: 'alpha', model: 'm1' }], multimodal: [] } });
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const plan = h.queuePlanOf(subCtxOf('s8-sub', 's8-lead'));
  const alphaEntries = plan.excludedBySwitch.filter((e) => e.provider === 'alpha');
  assert.deepEqual(alphaEntries.map((e) => e.source).sort(), ['allowlist', 'model-pool'], '任务池与 allowlist 两来源各一条');
  assert.equal(alphaEntries.length, 2, '同 provider+model+source 不重复');
  assert.ok(!plan.items.some((it) => it.api.provider === 'alpha'), 'alpha 自动候选全剔除');
  // 手选 leader 分槽 alpha 不入表（上面用例已覆盖，此处只断言表内无手选来源）
  assert.ok(plan.excludedBySwitch.every((e) => e.source !== 'request-payload' && e.source !== 'leader-slot'), 'excludedBySwitch 不含手选来源');
});

test('excludedBySwitch 始终为数组（三个 scope 分支都带该字段）: leader / subagent / direct 口径返回均含数组，无剔除时为空', async () => {
  await writePool({ 's9-lead': slotOf({ useSystem: true }) });
  await writeModelPool(modelPoolOf()); // 全开、无时段
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const lead = h.queuePlanOf({ identity: { kind: 'lead', sessionId: 's9-lead' }, isMainDialogue: true, requestApi: { provider: 'hand', model: 'hp' }, rt: rtOfSessions(['s9-lead']) });
  const sub = h.queuePlanOf(subCtxOf('s9-sub', 's9-lead'));
  const direct = h.queuePlanOf({ identity: { kind: 'unknown', sessionId: 's9-unk' }, isMainDialogue: false, rt: rtOfSessions(['s9-unk']) });
  assert.equal(lead.scope, 'leader');
  assert.equal(sub.scope, 'subagent');
  assert.equal(direct.scope, 'direct');
  for (const [name, plan] of [['leader', lead], ['subagent', sub], ['direct', direct]]) {
    assert.ok(Array.isArray(plan.excludedBySwitch), `${name} 分支 excludedBySwitch 为数组`);
    assert.deepEqual(plan.excludedBySwitch, [], `${name}：全开无剔除 → 空数组`);
  }
  // maintainQueue 消费 plan 不受新字段影响（可用项照旧）
  const q = h.maintainQueue({ identity: { kind: 'lead', sessionId: 's9-lead' }, isMainDialogue: true, requestApi: { provider: 'hand', model: 'hp' }, rt: rtOfSessions(['s9-lead']) });
  assert.deepEqual(q.filter((e) => e.available).map((e) => h.keyOf(e)), ['hand::hp', 'alpha::m1', 'beta::m2'], '新字段不破坏建队');
});

// ===== 约定：「全局池决定的是顺序和可用，对话池决定的是可用，主对话手选优先，其他首选兜底」 =====
// "其他首选兜底"＝首选池，池全不可用才兜底。全局池（modelPool.pools[taskKind]）决定可用与顺序；对话池在全局池范围内进一步剔除；
// 主对话＝手选＋池内候选；团队席/任务席＝leader-slot＋池内候选＋（仅池内为空时）允许清单/本请求 payload/model-current/旧状态兜底。
// 总开关表外（未登记）provider 不可用（reason unmanaged）。纯函数 planCandidates 直测＋queuePlanOf 集成。
// 全局池 fixture 顺序故意与允许清单 fixture（[alpha,beta]）不同，以区分「全局池顺序」与「允许清单顺序」。

const POOL_ORDER_MP = () => modelPoolOf({ pools: { logic: [], normal: [{ provider: 'gamma', model: 'g1' }, { provider: 'alpha', model: 'm1' }, { provider: 'beta', model: 'm2' }], multimodal: [] } });
/** 取有效项的路由键（plan.items 只含有效项；全量见 plan.all）。 */
const keysOf = (items) => items.map((it) => `${it.api.provider}::${it.api.model}`);
/** 取全量项的路由键（含 invalid，用于断言"队列是全的"）。 */
const allKeysOf = (items) => items.map((it) => `${it.api.provider}::${it.api.model}`);
const slotMainOf = (names) => ({ useSystem: false, configureTeam: false, configureTask: false, apis: names.map((n) => ({ name: n, main: n, team: '', task: '' })) });
const leaderCtxOf = (sid, requestApi = { provider: 'hand', model: 'hp' }) => ({ identity: { kind: 'lead', sessionId: sid }, isMainDialogue: true, requestApi, rt: rtOfSessions([sid]) });
const resetState = () => { h.writeState({ mainApis: {} }); h.saveRegistry([]); };

test('池内候选顺序＝全局池顺序（非允许清单顺序）: 全局池 normal=[gamma,alpha,beta]，允许清单=[alpha,beta] → 队列按 gamma,alpha,beta', async () => {
  await writePool({ 'n1-lead': slotOf({ useSystem: true }) });
  await writeModelPool(POOL_ORDER_MP());
  resetState();
  const plan = h.queuePlanOf(subCtxOf('n1-sub', 'n1-lead'));
  assert.deepEqual(keysOf(plan.items.filter((it) => it.source === 'model-pool')), ['gamma::g1', 'alpha::m1', 'beta::m2'], '按全局池顺序，不按允许清单顺序');
  assert.deepEqual(plan.items.filter((it) => it.source === 'allowlist'), [], '池内非空：允许清单不入队');
  assert.deepEqual(plan.items.map((it) => it.source), ['model-pool', 'model-pool', 'model-pool', 'request-payload'], '队列为池内候选 ＋ 本请求 payload（无分槽时无 leader-slot）');
});

test('允许清单里有、全局池里没有的 API，池内非空时不出现在队列: allowlist=[alpha,beta]，全局池 normal=[alpha,delta] → beta 不入队并记 excludedByPool', async () => {
  await writePool({ 'n2-lead': slotOf({ useSystem: true }) });
  await writeModelPool(modelPoolOf({ apiSwitches: [...modelPoolOf().apiSwitches, { provider: 'delta', enabled: true, window: null }],
    pools: { logic: [], normal: [{ provider: 'alpha', model: 'm1' }, { provider: 'delta', model: 'd1' }], multimodal: [] } }));
  resetState();
  const plan = h.queuePlanOf(subCtxOf('n2-sub', 'n2-lead'));
  assert.ok(!plan.items.some((it) => it.api.provider === 'beta'), 'beta 在允许清单但不在全局池 → 不入队');
  assert.ok(!plan.items.some((it) => it.source === 'allowlist'), 'alpha::m1 虽同在允许清单，但以 model-pool 来源承载，allowlist 来源为空');
  assert.deepEqual(keysOf(plan.items.filter((it) => it.source === 'model-pool')), ['alpha::m1', 'delta::d1'], '池内候选含不在允许清单的 delta（全局池决定可用）');
  assert.deepEqual(plan.excludedByPool, [{ provider: 'beta', model: 'm2', source: 'allowlist', reason: 'not-in-task-pool' }], '被全局池排除的允许清单项记 not-in-task-pool');
});

test('同一个 API 在池内为空时作为兜底出现: 全局池 normal=[] → 允许清单 alpha/beta 以 allowlist 来源入队', async () => {
  await writePool({ 'n3-lead': slotOf({ useSystem: true }) });
  await writeModelPool(modelPoolOf({ pools: { logic: [], normal: [], multimodal: [] } }));
  resetState();
  const plan = h.queuePlanOf(subCtxOf('n3-sub', 'n3-lead'));
  assert.deepEqual(keysOf(plan.items.filter((it) => it.source === 'allowlist')), ['alpha::m1', 'beta::m2'], '池空 → 兜底不受全局池约束，允许清单入队');
  assert.deepEqual(plan.excludedByPool, [], '池空走兜底不记 not-in-task-pool');
  // 对照：同一个 alpha 在 N2（池非空且 alpha 在池内）以 model-pool 承载；此处以 allowlist 兜底承载
  assert.equal(plan.items.find((it) => it.api.provider === 'alpha')?.source, 'allowlist');
});

test('池内候选非空时 fallbackItems 为空（纯函数直测）: planCandidates 返回 poolItems 非空 → fallbackItems=[]，与传入多少兜底素材无关', () => {
  const mp = POOL_ORDER_MP();
  const fallbackRequests = [{ api: { provider: 'alpha', model: 'm1' }, source: 'allowlist' }, { api: { provider: 'beta', model: 'm2' }, source: 'allowlist' }, { api: { provider: 'cur', model: 'c1' }, source: 'model-current' }];
  const r = api.planCandidates({ taskKind: 'normal', modelPool: mp, poolSet: null, switchTable: api.switchTableOf(mp), nowMinute: 12 * 60, fallbackRequests });
  assert.deepEqual(r.poolAll.map((it) => it.api), [{ provider: 'gamma', model: 'g1' }, { provider: 'alpha', model: 'm1' }, { provider: 'beta', model: 'm2' }], 'poolAll 保全局池顺序');
  assert.equal(r.hasAvailable, true, '有有效项');
  assert.deepEqual(r.fallbackItems, [], '池内有有效项 → fallbackItems 恒为空数组');
  assert.deepEqual(r.excludedByPool, [{ provider: 'cur', model: 'c1', source: 'model-current', reason: 'not-in-task-pool' }], 'alpha/beta 在全局池内不记；cur 不在池内记 not-in-task-pool');
  // 池空 → 同一份兜底素材进入 fallbackItems（cur 须登记开关：表外 provider 不可用，否则会被 unmanaged 剔除）
  const emptyMp = { apiSwitches: [...modelPoolOf().apiSwitches, { provider: 'cur', enabled: true, window: null }], pools: { logic: [], normal: [], multimodal: [] } };
  const empty = api.planCandidates({ taskKind: 'normal', modelPool: emptyMp, poolSet: null, switchTable: api.switchTableOf(emptyMp), nowMinute: 12 * 60, fallbackRequests });
  assert.deepEqual(empty.poolAll, []);
  assert.equal(empty.hasAvailable, false, '无有效项');
  assert.deepEqual(empty.fallbackItems.map((it) => `${it.source}:${it.api.provider}`), ['allowlist:alpha', 'allowlist:beta', 'model-current:cur'], '池空 → 兜底按素材顺序入队，带来源');
  assert.deepEqual(empty.excludedByPool, []);
});

test('对话池从池内候选里剔除某 provider: 会话池 task 列只勾 alpha → 池内候选只剩 alpha（gamma/beta 被对话池剔除）', async () => {
  await writePool({ 'n5-lead': slotOf({ configureTask: true, apis: [
    { name: 'alpha', main: 'alpha', team: '', task: 'alpha' },
    { name: 'beta', main: '', team: 'beta', task: '' },
    { name: 'gamma', main: '', team: '', task: '' },
  ] }) });
  await writeModelPool(POOL_ORDER_MP());
  resetState();
  const plan = h.queuePlanOf(subCtxOf('n5-sub', 'n5-lead'));
  assert.deepEqual(keysOf(plan.items.filter((it) => it.source === 'model-pool')), ['alpha::m1'], '对话池在全局池范围内进一步剔除：只剩 alpha');
  // 纯函数层：被对话池剔除的行进 excludedBySessionPool（仅供排障日志）
  const r = api.planCandidates({ taskKind: 'normal', modelPool: POOL_ORDER_MP(), poolSet: new Set(['alpha']), switchTable: api.switchTableOf(POOL_ORDER_MP()), nowMinute: 12 * 60, fallbackRequests: [] });
  assert.deepEqual(r.excludedBySessionPool.map((e) => e.provider), ['gamma', 'beta'], '按池顺序记录被对话池剔除的行');
});

test('子代理手选（leader-slot）排队尾且不受全局池约束: 分槽 not-in-pool::x 不在全局池，仍补进队列末尾', async () => {
  await writePool({ 'n6-lead': slotOf({ useSystem: true }) });
  await writeModelPool(modelPoolOf({ pools: { logic: [], normal: [{ provider: 'gamma', model: 'g1' }], multimodal: [] } }));
  h.writeState({ mainApis: { 'n6-lead': { provider: 'not-in-pool', model: 'x', source: 'test', updatedAt: 1, writerSessionId: 'n6-lead' } } });
  h.saveRegistry([]);
  const plan = h.queuePlanOf(subCtxOf('n6-sub', 'n6-lead'));
  const slotIdx = plan.items.findIndex((it) => it.source === 'leader-slot');
  const lastPoolIdx = plan.items.reduce((acc, it, i) => (it.source === 'model-pool' ? i : acc), -1);
  assert.ok(slotIdx >= 0, '子代理手选入队');
  assert.ok(slotIdx > lastPoolIdx, '子代理手选排在池内候选之后（约定：非主对话手选最低优先级）');
  assert.equal(plan.items[slotIdx]?.api.provider, 'not-in-pool', '承载主对话手选结果的分槽仍入队，不受全局池约束');
  assert.deepEqual(keysOf(plan.items.filter((it) => it.source === 'model-pool')), ['gamma::g1'], '池内候选在前');
  assert.ok(!plan.excludedByPool.some((e) => e.source === 'leader-slot'), 'leader-slot 不进 excludedByPool');
});

test('主对话手选不在全局池里仍排第一: 手选 hand::hp，全局池 normal=[alpha] → [hand, alpha]', async () => {
  await writePool({ 'n7': slotOf({ useSystem: true }) });
  await writeModelPool(modelPoolOf({ pools: { logic: [], normal: [{ provider: 'alpha', model: 'm1' }], multimodal: [] } }));
  resetState();
  const plan = h.queuePlanOf(leaderCtxOf('n7'));
  assert.deepEqual(keysOf(plan.items), ['hand::hp', 'alpha::m1'], '手选首位（不在全局池亦然）＋池内候选');
  assert.equal(plan.items[0].source, 'request-payload');
  assert.ok(!plan.excludedBySwitch.some((e) => e.source === 'request-payload') && !plan.excludedByPool.some((e) => e.source === 'request-payload'), '手选不进任何剔除表');
});

test('主对话兜底只有池内候选: 允许清单 [alpha,beta] 与旧 state 均不入 leader 队列', async () => {
  await writePool({ 'n8': slotOf({ useSystem: true }) });
  await writeModelPool(modelPoolOf({ pools: { logic: [], normal: [{ provider: 'alpha', model: 'm1' }], multimodal: [] } }));
  h.writeState({ mainApis: {}, mainApi: { provider: 'legacy-p', model: 'old' } }); // 旧单键 state：对主对话不是兜底来源
  h.saveRegistry([]);
  const plan = h.queuePlanOf(leaderCtxOf('n8'));
  assert.deepEqual(keysOf(plan.items), ['hand::hp', 'alpha::m1'], '主对话＝手选＋池内候选，仅此');
  assert.deepEqual(plan.items.map((it) => it.source), ['request-payload', 'model-pool'], '无 allowlist/legacy-state 来源');
  assert.equal(plan.includeAllowlist, false);
});

test('总开关表外 provider 自动可用（纯函数层，约定取代 「未登记剔除」）: 未登记的 ghost 直接进入池内候选与自动兜底，不再记 reason=unmanaged', () => {
  const mp = { apiSwitches: [{ provider: 'alpha', enabled: true, window: null }], pools: { logic: [], normal: [{ provider: 'alpha', model: 'm1' }, { provider: 'ghost', model: 'g9' }], multimodal: [] } };
  const table = api.switchTableOf(mp);
  const r = api.planCandidates({ taskKind: 'normal', modelPool: mp, poolSet: null, switchTable: table, nowMinute: 12 * 60, fallbackRequests: [] });
  assert.deepEqual(r.poolAll.map((it) => `${it.api.provider}:${it.available}`), ['alpha:true', 'ghost:true'], '表外 ghost 自动可用（队列全量仍在）');
  assert.deepEqual(r.excludedBySwitch, [], '表外 ghost 无 unmanaged 记录');
  // 自动候选侧：池空走兜底时，未登记的允许清单项同样自动可用
  const empty = { apiSwitches: [{ provider: 'alpha', enabled: true, window: null }], pools: { logic: [], normal: [], multimodal: [] } };
  const r2 = api.planCandidates({ taskKind: 'normal', modelPool: empty, poolSet: null, switchTable: api.switchTableOf(empty), nowMinute: 12 * 60,
    fallbackRequests: [{ api: { provider: 'alpha', model: 'm1' }, source: 'allowlist' }, { api: { provider: 'ghost', model: 'g9' }, source: 'model-current' }] });
  assert.deepEqual(r2.fallbackItems.map((it) => it.api.provider), ['alpha', 'ghost'], '未登记 ghost 自动兜底可用');
  assert.deepEqual(r2.excludedBySwitch, [], '无 unmanaged 记录');
});

test('总开关未登记但作为手选来源时保留: 手选 leader 的 request-payload 与子代理的 leader-slot/request-payload 均不入剔除表', async () => {
  await writePool({ 'n10-lead': slotOf({ useSystem: true }) });
  await writeModelPool(modelPoolOf({ apiSwitches: [{ provider: 'alpha', enabled: true, window: null }], pools: { logic: [], normal: [{ provider: 'alpha', model: 'm1' }], multimodal: [] } }));
  // leader 手选未登记的 ghost → 首位（并写分槽）
  const lead = h.queuePlanOf(leaderCtxOf('n10-lead', { provider: 'ghost', model: 'g9' }));
  assert.equal(lead.items[0]?.api.provider, 'ghost', '主对话手选未登记 provider 仍排第一');
  assert.ok(!lead.excludedBySwitch.some((e) => e.source === 'request-payload'), '手选不进 excludedBySwitch');
  // 子代理：leader-slot（ghost，上面 leader 建队已写槽）与本请求 payload（另一未登记 provider mystery）都豁免，
  // 均排在池内候选之后（约定：非主对话手选最低优先级）
  const sub = h.queuePlanOf(subCtxOf('n10-sub', 'n10-lead', { provider: 'mystery', model: 'm0' }));
  const subSources = sub.items.map((it) => it.source);
  assert.equal(subSources[subSources.length - 2], 'leader-slot', 'leader-slot 排在队尾区（倒数第二）');
  assert.equal(sub.items[sub.items.length - 2]?.api.provider, 'ghost', 'leader-slot 未登记仍入队');
  assert.equal(subSources[subSources.length - 1], 'request-payload', '本请求 payload 恒在末位');
  assert.ok(sub.items.some((it) => it.source === 'request-payload' && it.api.provider === 'mystery'), '本请求 payload 未登记仍入队（手选豁免面）');
  assert.ok(!sub.excludedBySwitch.some((e) => e.source === 'leader-slot' || e.source === 'request-payload'), '手选来源永不进 excludedBySwitch');
  assert.deepEqual(keysOf(sub.items.filter((it) => it.source === 'model-pool')), ['alpha::m1'], '池内候选照常在前');
});

test('该任务类型池为空时：子代理队列＝兜底在前、手选在后；主对话队列只有手选', async () => {
  await writePool({ 'n11-lead': slotOf({ useSystem: true }) });
  // cur-p/legacy-p 须登记开关（表外 provider 不可用，否则下文「请求不在场」段的兜底会被 unmanaged 剔除）
  await writeModelPool(modelPoolOf({ apiSwitches: [...modelPoolOf().apiSwitches, { provider: 'cur-p', enabled: true, window: null }, { provider: 'legacy-p', enabled: true, window: null }],
    pools: { logic: [{ provider: 'gamma', model: 'g1' }], normal: [], multimodal: [] } })); // normal 池空
  h.writeState({ mainApis: { 'n11-lead': { provider: 'lead-pick', model: 'lp', source: 'test', updatedAt: 1, writerSessionId: 'n11-lead' } } });
  h.saveRegistry([]);
  const sub = h.queuePlanOf(subCtxOf('n11-sub', 'n11-lead'));
  assert.deepEqual(sub.items.map((it) => it.source), ['allowlist', 'allowlist', 'leader-slot', 'request-payload'], '子代理＝允许清单兜底在前、手选（leader-slot＋本请求 payload）在后；无 model-pool');
  assert.deepEqual(keysOf(sub.items.filter((it) => it.source === 'allowlist')), ['alpha::m1', 'beta::m2'], '兜底不受全局池约束（normal 池空时允许清单照常）');
  assert.deepEqual(sub.excludedByPool, []);
  h.writeState({ mainApis: {} });
  const lead = h.queuePlanOf(leaderCtxOf('n11-lead'));
  assert.deepEqual(keysOf(lead.items), ['hand::hp'], '主对话池空 → 只有手选');
  // 请求不在场（维护时机）：model-current/legacy-state 也作兜底
  const rtNoReq = { ctx: { get: (n) => {
    if (n === 'sessions') return { list: () => [
      { id: 'n11-lead', header: { id: 'n11-lead', isSeeded: false } },
      { id: 'n11-sub2', header: { id: 'n11-sub2', origin: 'subagent', delegationDepth: 1, parentSession: 'n11-lead' } },
    ] };
    if (n === 'agents') return { get: () => ({ model: { current: () => ({ provider: 'cur-p', model: 'c1' }) } }) };
    return undefined;
  } } };
  h.writeState({ mainApis: {}, mainApi: { provider: 'legacy-p', model: 'old' } }); // 清分槽（上面 leader 建队可能已写槽），只留旧单键
  const noReq = h.queuePlanOf({ identity: { kind: 'subagent', sessionId: 'n11-sub2' }, isMainDialogue: false, rt: rtNoReq });
  assert.deepEqual(noReq.items.map((it) => `${it.source}:${it.api.provider}`), ['allowlist:alpha', 'allowlist:beta', 'model-current:cur-p', 'legacy-state:legacy-p'], '请求不在场：model-current 与旧 state 作兜底入队（池空）');
});

test('三分支的 excludedByPool 恒为数组: leader / subagent / direct 均返回该字段；无排除时为空数组', async () => {
  await writePool({ 'n12-lead': slotOf({ useSystem: true }) });
  await writeModelPool(POOL_ORDER_MP());
  resetState();
  const lead = h.queuePlanOf(leaderCtxOf('n12-lead'));
  const sub = h.queuePlanOf(subCtxOf('n12-sub', 'n12-lead'));
  const direct = h.queuePlanOf({ identity: { kind: 'unknown', sessionId: 'n12-unk' }, isMainDialogue: false, rt: rtOfSessions(['n12-unk']) });
  assert.equal(lead.scope, 'leader'); assert.equal(sub.scope, 'subagent'); assert.equal(direct.scope, 'direct');
  for (const [name, plan] of [['leader', lead], ['subagent', sub], ['direct', direct]]) {
    assert.ok(Array.isArray(plan.excludedByPool), `${name} 分支 excludedByPool 为数组`);
    assert.ok(Array.isArray(plan.excludedBySwitch), `${name} 分支 excludedBySwitch 仍为数组`);
  }
  // alpha/beta 都在全局池内 → 无 not-in-task-pool
  assert.deepEqual(sub.excludedByPool, []);
  assert.deepEqual(direct.excludedByPool, []);
});

test('去重（provider::model 键）: 池内同键两条只留一条；兜底素材同键两条只留一条；excludedByPool 同键同来源只记一次', () => {
  const dup = { apiSwitches: [{ provider: 'alpha', enabled: true, window: null }], pools: { logic: [], normal: [{ provider: 'alpha', model: 'm1' }, { provider: 'alpha', model: 'm1' }], multimodal: [] } };
  const r = api.planCandidates({ taskKind: 'normal', modelPool: dup, poolSet: null, switchTable: api.switchTableOf(dup), nowMinute: 12 * 60, fallbackRequests: [] });
  assert.deepEqual(r.poolAll.map((it) => it.api), [{ provider: 'alpha', model: 'm1' }], '池内同键去重');
  const empty = { apiSwitches: [{ provider: 'alpha', enabled: true, window: null }], pools: { logic: [], normal: [], multimodal: [] } };
  const r2 = api.planCandidates({ taskKind: 'normal', modelPool: empty, poolSet: null, switchTable: api.switchTableOf(empty), nowMinute: 12 * 60,
    fallbackRequests: [{ api: { provider: 'alpha', model: 'm1' }, source: 'allowlist' }, { api: { provider: 'alpha', model: 'm1' }, source: 'model-current' }] });
  assert.deepEqual(r2.fallbackItems.map((it) => it.source), ['allowlist'], '兜底同键去重，保留首个来源');
  const r3 = api.planCandidates({ taskKind: 'normal', modelPool: dup, poolSet: null, switchTable: api.switchTableOf(dup), nowMinute: 12 * 60,
    fallbackRequests: [{ api: { provider: 'beta', model: 'm2' }, source: 'allowlist' }, { api: { provider: 'beta', model: 'm2' }, source: 'allowlist' }] });
  assert.deepEqual(r3.excludedByPool, [{ provider: 'beta', model: 'm2', source: 'allowlist', reason: 'not-in-task-pool' }], '同键同来源只记一次');
});

test('池内候选全被对话池剔除时视为「池内为空」走兜底: 全局池 normal=[gamma]，会话池 task 列只勾 alpha → 允许清单 alpha 兜底入队', async () => {
  await writePool({ 'n14-lead': slotOf({ configureTask: true, apis: [
    { name: 'alpha', main: 'alpha', team: '', task: 'alpha' },
    { name: 'gamma', main: '', team: '', task: '' },
  ] }) });
  await writeModelPool(modelPoolOf({ pools: { logic: [], normal: [{ provider: 'gamma', model: 'g1' }], multimodal: [] } }));
  resetState();
  const plan = h.queuePlanOf(subCtxOf('n14-sub', 'n14-lead'));
  assert.deepEqual(plan.items.filter((it) => it.source === 'model-pool'), [], 'gamma 被对话池剔除 → 池内候选为空');
  assert.deepEqual(keysOf(plan.items.filter((it) => it.source === 'allowlist')), ['alpha::m1'], '池内为空 → 允许清单兜底（过对话池 task 列：只剩 alpha）');
  assert.deepEqual(plan.excludedByPool, [], '池内为空不记 not-in-task-pool');
});

test('direct 口径与 subagent 同构（unknown 身份，池列回落 main）: 池内非空 → mainAPI 链产物＋池内候选，允许清单不入队', async () => {
  await writePool({ 'n15-lead': slotMainOf(['alpha']) }); // main 列＝{alpha}
  await writeModelPool(POOL_ORDER_MP());
  h.writeState({ mainApi: { provider: 'legacy-p', model: 'old' } });
  h.saveRegistry([]);
  const rt = { ctx: { get: (n) => (n === 'sessions' ? { list: () => [
    { id: 'n15-lead', header: { id: 'n15-lead', isSeeded: false } },
    { id: 'n15-unk', header: { id: 'n15-unk', parentSession: 'n15-lead' } },
  ] } : undefined) } };
  const plan = h.queuePlanOf({ identity: { kind: 'unknown', sessionId: 'n15-unk' }, isMainDialogue: false, rt });
  assert.deepEqual(plan.items.map((it) => `${it.source}:${it.api.provider}`), ['model-pool:alpha', 'legacy-state:legacy-p'], '直调口径：池内候选在前、mainAPI 链产物（手选豁免面）排末位（user ）');
  assert.deepEqual(plan.items.filter((it) => it.source === 'allowlist'), [], '池内非空：允许清单不入队');
  assert.deepEqual(plan.excludedByPool, [], 'alpha/beta 都在全局池内（beta 只是不在 main 列，由对话池剔除）→ 不记 not-in-task-pool；只有不在全局池的才记');
});

test('teammate 口径同构: configureTeam=true、team 列只勾 alpha，全局池 normal=[alpha,gamma] → 池内候选 [alpha]，允许清单不入队', async () => {
  await writePool({ 'n16-lead': slotOf({ configureTeam: true, apis: [
    { name: 'alpha', main: '', team: 'alpha', task: '' },
    { name: 'beta', main: '', team: '', task: 'beta' },
  ] }) });
  await writeModelPool(modelPoolOf({ pools: { logic: [], normal: [{ provider: 'alpha', model: 'm1' }, { provider: 'gamma', model: 'g1' }], multimodal: [] } }));
  resetState();
  const rt = { ctx: { get: (n) => (n === 'sessions' ? { list: () => [
    { id: 'n16-lead', header: { id: 'n16-lead', isSeeded: false } },
    { id: 'n16-team', header: { id: 'n16-team', parentSession: 'n16-lead' } },
  ] } : undefined) } };
  const plan = h.queuePlanOf({ identity: { kind: 'teammate', sessionId: 'n16-team' }, isMainDialogue: false, requestApi: { provider: 'zai-coding-cn', model: 'glm-5.3' }, rt });
  assert.deepEqual(keysOf(plan.items.filter((it) => it.source === 'model-pool')), ['alpha::m1'], 'gamma 不在 team 列被对话池剔除');
  assert.deepEqual(plan.items.filter((it) => it.source === 'allowlist'), [], '池内非空：允许清单不入队');
});

test('本请求自带 API（request-payload）恒入队且位于池内候选之后: 池 normal=[alpha]，请求 zzz::z1 → [model-pool alpha, request-payload zzz]', async () => {
  await writePool({ 'n17-lead': slotOf({ useSystem: true }) });
  await writeModelPool(modelPoolOf({ pools: { logic: [], normal: [{ provider: 'alpha', model: 'm1' }], multimodal: [] } }));
  resetState();
  const plan = h.queuePlanOf(subCtxOf('n17-sub', 'n17-lead', { provider: 'zzz', model: 'z1' }));
  assert.deepEqual(plan.items.map((it) => it.source), ['model-pool', 'request-payload'], '池内候选在前，本请求 payload 紧随（保证可发可打断，手选豁免面）');
  assert.equal(plan.items[1].api.provider, 'zzz');
  assert.ok(!plan.excludedByPool.some((e) => e.source === 'request-payload'), 'request-payload 不进 excludedByPool');
});

test('行为级·maintainQueue 队列顺序反映全局池顺序: 全局池 normal=[beta,alpha]，手选 hand → 可用项 [hand, beta::m2, alpha::m1]', async () => {
  await writePool({ 'n18': slotOf({ useSystem: true }) });
  await writeModelPool(modelPoolOf({ pools: { logic: [], normal: [{ provider: 'beta', model: 'm2' }, { provider: 'alpha', model: 'm1' }], multimodal: [] } }));
  resetState();
  const q = h.maintainQueue(leaderCtxOf('n18'));
  assert.deepEqual(q.filter((e) => e.available).map((e) => h.keyOf(e)), ['hand::hp', 'beta::m2', 'alpha::m1'], '队列可用项顺序＝手选＋全局池顺序（beta 在 alpha 前）');
  const sources = h.queueSourcesOf(q);
  assert.equal(sources['beta::m2'], 'model-pool'); assert.equal(sources['alpha::m1'], 'model-pool');
});

// ===== 约定：「如果手选模型因为进入禁用时段导致的不可用，则手选模型从 api 池中顺位切换下一个。
// 也就是说，手选模型可以 override 手动取消勾选，但不能 override 禁用时段」 =====
// 口径：手选项（主对话 request-payload／子代理 leader-slot 与 request-payload／直调）可用性按 manualPickAvailability——
// disabled、unmanaged → 手选 override，可用；outside-window、invalid-window → 不可用：仍占 all 原位（主对话恒 all[0]）但
// available=false、reason 可读，不进 items，items 首位自动顺位到池内下一个有效项；手选来源永不进 excludedBySwitch。

/** 本组夹具：总开关 hand 夜间禁用（17:00-09:00），alpha/beta 全天；全局池 normal=[alpha,beta]（手选 hand 默认不在池内）。 */
const WINDOW_MP = (over = {}) => modelPoolOf({ apiSwitches: [
  { provider: 'hand', enabled: true, disabledWindows: ['17:00-09:00'] },
  { provider: 'alpha', enabled: true, disabledWindows: [] },
  { provider: 'beta', enabled: true, disabledWindows: [] },
], ...over });
/** 开关表：alpha 与 zai-coding-cn 夜间禁用、beta 全天。 */
const SWITCH_WINDOWS = (alpha) => [
  { provider: 'alpha', ...alpha },
  { provider: 'beta', enabled: true, disabledWindows: [] },
  { provider: 'zai-coding-cn', enabled: true, disabledWindows: ['17:00-09:00'] },
];

test('queuePlanOf 主对话·手选进禁用段 → all[0] 仍为手选但 available=false、reason=outside-window；items[0] 顺位为池内下一个有效项 alpha；手选不进 excludedBySwitch', async () => {
  await writePool({ 'w1': slotOf({ useSystem: true }) });
  await writeModelPool(WINDOW_MP());
  resetState();
  try {
    fixedMinute = 18 * 60; // 18:00 落在 hand 的禁用段
    const plan = h.queuePlanOf(leaderCtxOf('w1', { provider: 'hand', model: 'hp' }));
    assert.deepEqual(plan.all[0], { api: { provider: 'hand', model: 'hp' }, source: 'request-payload', available: false, reason: 'outside-window' }, '手选仍占 all[0]（主对话恒首位），但 available=false 且带原因');
    assert.deepEqual(plan.items[0], { api: { provider: 'alpha', model: 'm1' }, source: 'model-pool' }, 'items[0]＝池内下一个有效项（顺位切换下一个）');
    assert.deepEqual(keysOf(plan.items), ['alpha::m1', 'beta::m2'], '可用项只剩池内候选（按全局池顺序）');
    assert.deepEqual(plan.excludedBySwitch, [], '手选不在池内 → 不进 excludedBySwitch（手选进禁用段是「暂时不可用」不是「剔除」）');
    // 对照：手选 provider 同时也在池内（同键）→ 先入的手选项不被池内同键行覆盖，也不会被 add(..., false) 升回 true；去重后仍一条
    await writeModelPool(WINDOW_MP({ pools: { logic: [], normal: [{ provider: 'hand', model: 'hp' }, { provider: 'alpha', model: 'm1' }, { provider: 'beta', model: 'm2' }], multimodal: [] } }));
    const dup = h.queuePlanOf(leaderCtxOf('w1', { provider: 'hand', model: 'hp' }));
    assert.equal(dup.all.length, 3, '同键去重：hand 只占一条');
    assert.deepEqual(dup.all[0], { api: { provider: 'hand', model: 'hp' }, source: 'request-payload', available: false, reason: 'outside-window' }, '池内同键行（model-pool, false）不覆盖手选项的来源与原因');
    assert.deepEqual(keysOf(dup.items), ['alpha::m1', 'beta::m2'], 'items 首位仍是池内下一个有效项');
    assert.deepEqual(dup.excludedBySwitch, [{ provider: 'hand', model: 'hp', source: 'model-pool', reason: 'outside-window' }], '池内那一行按 model-pool 来源记入剔除表；手选来源（request-payload）不在表内');
    assert.deepEqual(dup.all.slice(1).map((it) => it.reason), [null, null], '有效池内项 reason=null（UI/台账可读：null＝有效无覆盖）');
  } finally { fixedMinute = null; }
});

test('queuePlanOf 主对话·手选 provider 被手动取消勾选（disabled）→ 手选 override：items[0] 仍是手选，all[0].reason=manual-override:disabled；表外未登记（unmanaged）→ 自动可用（约定）', async () => {
  await writePool({ 'w2': slotOf({ useSystem: true }) });
  await writeModelPool(WINDOW_MP({ apiSwitches: [
    { provider: 'hand', enabled: false, disabledWindows: [] },
    { provider: 'alpha', enabled: true, disabledWindows: [] },
    { provider: 'beta', enabled: true, disabledWindows: [] },
  ], pools: { logic: [], normal: [{ provider: 'hand', model: 'hp' }, { provider: 'alpha', model: 'm1' }, { provider: 'beta', model: 'm2' }], multimodal: [] } }));
  resetState();
  fixedMinute = 12 * 60;
  try {
    const plan = h.queuePlanOf(leaderCtxOf('w2', { provider: 'hand', model: 'hp' }));
    assert.deepEqual(plan.all[0], { api: { provider: 'hand', model: 'hp' }, source: 'request-payload', available: true, reason: 'manual-override:disabled' }, '取消勾选 → 手选 override，可用，原因可读');
    assert.deepEqual(plan.items[0], { api: { provider: 'hand', model: 'hp' }, source: 'request-payload' }, 'items[0] 仍是手选');
    assert.deepEqual(keysOf(plan.items), ['hand::hp', 'alpha::m1', 'beta::m2'], '手选首位＋池内候选');
    // 表外未登记（起自动可用，无需 override）：手选 ghost 不在开关表 → 首位可用，reason 归一为 null
    await writeModelPool(WINDOW_MP());
    const unmanaged = h.queuePlanOf(leaderCtxOf('w2', { provider: 'ghost', model: 'g9' }));
    assert.deepEqual(unmanaged.all[0], { api: { provider: 'ghost', model: 'g9' }, source: 'request-payload', available: true, reason: null }, '表外未登记 → 自动可用（约定），reason 清空');
    assert.equal(unmanaged.items[0].api.provider, 'ghost', '未登记手选仍首位');
    assert.ok(!unmanaged.excludedBySwitch.some((e) => e.source === 'request-payload'), '手选来源不进 excludedBySwitch');
  } finally { fixedMinute = null; }
});

test('queuePlanOf 子代理·leader-slot 与 request-payload 进禁用段 → 两者皆不可用、不进 items；池内下一个有效项在前；不进 excludedBySwitch；取消勾选仍 override', async () => {
  await writePool({ 'w3-lead': slotOf({ useSystem: true }) });
  // 分槽＝alpha（禁用段内）、本请求 payload＝zai-coding-cn（禁用段内）；池 normal=[beta]（两者都不在池内，各自独立验证）
  await writeModelPool(WINDOW_MP({ apiSwitches: SWITCH_WINDOWS({ enabled: true, disabledWindows: ['17:00-09:00'] }), pools: { logic: [], normal: [{ provider: 'beta', model: 'm2' }], multimodal: [] } }));
  h.writeState({ mainApis: { 'w3-lead': { provider: 'alpha', model: 'm1', source: 'test', updatedAt: 1, writerSessionId: 'w3-lead' } } });
  h.saveRegistry([]);
  const subCtx = () => subCtxOf('w3-sub', 'w3-lead', { provider: 'zai-coding-cn', model: 'glm-5.3' });
  try {
    fixedMinute = 18 * 60;
    const plan = h.queuePlanOf(subCtx());
    assert.deepEqual(plan.all.find((it) => it.source === 'leader-slot'), { api: { provider: 'alpha', model: 'm1' }, source: 'leader-slot', available: false, reason: 'outside-window' }, 'leader-slot 进禁用段 → 不可用，仍在 all');
    assert.deepEqual(plan.all.find((it) => it.source === 'request-payload'), { api: { provider: 'zai-coding-cn', model: 'glm-5.3' }, source: 'request-payload', available: false, reason: 'outside-window' }, 'request-payload 进禁用段 → 不可用，仍在 all');
    assert.deepEqual(plan.items.map((it) => `${it.source}:${it.api.provider}`), ['model-pool:beta'], 'items 只剩池内有效项 beta；两项手选都不进 items');
    assert.deepEqual(plan.excludedBySwitch, [], '手选来源不进 excludedBySwitch');
    // 对照①：手选 leader-slot 的 provider 同时在池内（已被池标 outside-window）→ add(..., false) 不会把它升回 true，位置/来源不动
    const inPoolPools = { logic: [], normal: [{ provider: 'alpha', model: 'm1' }, { provider: 'beta', model: 'm2' }], multimodal: [] };
    await writeModelPool(WINDOW_MP({ apiSwitches: SWITCH_WINDOWS({ enabled: true, disabledWindows: ['17:00-09:00'] }), pools: inPoolPools }));
    const inPool = h.queuePlanOf(subCtx());
    assert.deepEqual(inPool.all[0], { api: { provider: 'alpha', model: 'm1' }, source: 'model-pool', available: false, reason: 'outside-window' }, '池内同键行保持原位原来源，手选 add(..., false) 不升回 true');
    assert.ok(!inPool.all.some((it) => it.source === 'leader-slot'), '同键去重：不另补 leader-slot 条目');
    assert.deepEqual(keysOf(inPool.items), ['beta::m2'], 'items 首位仍是池内下一个有效项');
    assert.deepEqual(inPool.excludedBySwitch, [{ provider: 'alpha', model: 'm1', source: 'model-pool', reason: 'outside-window' }], '只有池内那一行以 model-pool 来源入表');
    // 对照②：分槽 provider 被手动取消勾选（disabled）→ 手选 override，可用（池内同键行升为可用，来源改写为 leader-slot，位置不动）
    await writeModelPool(WINDOW_MP({ apiSwitches: SWITCH_WINDOWS({ enabled: false, disabledWindows: [] }), pools: inPoolPools }));
    const overridden = h.queuePlanOf(subCtx());
    assert.deepEqual(overridden.all.find((it) => it.source === 'leader-slot'), { api: { provider: 'alpha', model: 'm1' }, source: 'leader-slot', available: true, reason: 'manual-override:disabled' }, 'disabled → 手选 override：升为可用，来源改写为 leader-slot，位置不动');
    assert.deepEqual(overridden.all[0].source, 'leader-slot', '升级后位置仍在队首（原池内位置）');
    assert.deepEqual(overridden.items.map((it) => `${it.source}:${it.api.provider}`), ['leader-slot:alpha', 'model-pool:beta'], 'alpha 可用（override），request-payload 进禁用段不入 items');
  } finally { fixedMinute = null; }
});

test('禁用段过了之后（nowMinute 变化）→ 手选恢复可用：同一 reqCtx 18:00 顺位 alpha、12:00 手选重回首位；行为级 intercept 18:00 从不发 hand', async () => {
  await writePool({ 'w4': slotOf({ useSystem: true }) });
  await writeModelPool(WINDOW_MP());
  resetState();
  const ctx = leaderCtxOf('w4', { provider: 'hand', model: 'hp' });
  try {
    fixedMinute = 18 * 60;
    let plan = h.queuePlanOf(ctx);
    assert.deepEqual(keysOf(plan.items), ['alpha::m1', 'beta::m2'], '18:00：手选在禁用段，可用项从池内顺位');
    assert.equal(plan.all[0].available, false, '18:00：all[0] 手选 available=false');
    // maintainQueue 行为级：注册表打标——hand 不可用、不进来源表；队列可用顺序 alpha, beta
    const qNight = h.maintainQueue(ctx);
    assert.deepEqual(qNight.filter((e) => e.available).map((e) => h.keyOf(e)), ['alpha::m1', 'beta::m2'], 'maintainQueue 按 all 打标：手选不可用，池内候选顺位');
    assert.equal(h.queueSourcesOf(qNight)['hand::hp'], undefined, '手选不可用 → 不进来源表');
    // 禁用段过了：同一 reqCtx 重建即恢复（无缓存，nowMinute 每次现取）
    fixedMinute = 12 * 60;
    plan = h.queuePlanOf(ctx);
    assert.deepEqual(plan.all[0], { api: { provider: 'hand', model: 'hp' }, source: 'request-payload', available: true, reason: null }, '12:00：手选恢复可用，reason=null（无覆盖）');
    assert.deepEqual(keysOf(plan.items), ['hand::hp', 'alpha::m1', 'beta::m2'], '手选重回首位');
    const qDay = h.maintainQueue(ctx);
    assert.deepEqual(qDay.filter((e) => e.available).map((e) => h.keyOf(e)), ['hand::hp', 'alpha::m1', 'beta::m2'], 'maintainQueue 同步恢复：手选回到队首');
    // 行为级（真实 intercept 循环）：18:00 发手选 hand 的请求 → 一次都不试 hand，直接顺位 alpha 并成功
    fixedMinute = 18 * 60;
    h.writeState({ mainApis: {} });
    const next = (p) => (p.provider === 'alpha' ? iterOfP([okChunkP, stopChunkP]) : rateLimit429);
    const { sent, out } = await runLeaderSent({ provider: 'hand', model: 'hp', sessionId: 'w4' }, next, 'w4');
    assert.deepEqual(sent, ['alpha'], `手选在禁用段：直接顺位池内 alpha，hand 一次不发（实际 ${JSON.stringify(sent)}）`);
    assert.equal(out[out.length - 1].reason.kind, 'stop', '顺位后内容流照常返回');
    // 对照：12:00 同一手选可用 → 只发 hand（手选可用时池内一次都不碰）
    fixedMinute = 12 * 60;
    h.writeState({ mainApis: {} });
    const nextHand = (p) => (p.provider === 'hand' ? iterOfP([okChunkP, stopChunkP]) : rateLimit429);
    const day = await runLeaderSent({ provider: 'hand', model: 'hp', sessionId: 'w4' }, nextHand, 'w4');
    assert.deepEqual(day.sent, ['hand'], `12:00 手选可用：只发 hand（实际 ${JSON.stringify(day.sent)}）`);
  } finally { fixedMinute = null; }
});

// ===== 三档可用性：左档 enabled:'blocked'＝彻底禁用——自动候选与手选都排除；中档 false 现语义零回归 =====

test('switchVerdictOf/manualPickAvailability：左档 enabled:\'blocked\' → reason=hard-disabled；手选 available:false（不可 override，与 outside-window 同级）；中档 false 与右档 true 现语义不回归', () => {
  const table = api.switchTableOf({ apiSwitches: [
    { provider: 'blk', enabled: 'blocked', disabledWindows: [] },
    { provider: 'off', enabled: false, disabledWindows: [] },
    { provider: 'on', enabled: true, disabledWindows: [] },
  ] });
  assert.deepEqual(api.switchVerdictOf(table, 'blk', 600), { allowed: false, reason: 'hard-disabled' }, '左档 → hard-disabled（不可用，独立 reason 供队列/徽标区分）');
  assert.deepEqual(api.manualPickAvailability(table, { provider: 'blk', model: 'm1' }, 600), { available: false, reason: 'hard-disabled' }, '左档手选 → available:false（手选不可 override 彻底禁用）');
  assert.deepEqual(api.switchVerdictOf(table, 'off', 600), { allowed: false, reason: 'disabled' }, '中档（false）语义不变');
  assert.deepEqual(api.manualPickAvailability(table, { provider: 'off', model: 'm1' }, 600), { available: true, reason: 'manual-override:disabled' }, '中档手选 override 不回归（现有用例语义）');
  assert.deepEqual(api.switchVerdictOf(table, 'on', 600), { allowed: true, reason: 'on' }, '右档（true）不变');
});

test('apiSwitchVerdictOf 三层三档：provider 左档 → 其下所有 API（含独立 true/继承/独立左档）全 hard-disabled（总闸含手选）；API 独立左档 → hard-disabled；左档 ⊥ 时段（独立时段/继承时段/无时段组合各判一）', () => {
  const table = api.switchTableOf({ apiSwitches: [
    { provider: 'pblk', enabled: 'blocked', disabledWindows: ['01:00-03:00'], apis: [
      { model: 'inherit', inherit: true },
      { model: 'own-on', inherit: false, enabled: true, disabledWindows: [] },
      { model: 'own-blk', inherit: false, enabled: 'blocked', disabledWindows: [] },
    ] },
    { provider: 'pop', enabled: true, disabledWindows: [], apis: [
      { model: 'own-blk', inherit: false, enabled: 'blocked', disabledWindows: [] },
      { model: 'own-blk-win', inherit: false, enabled: 'blocked', disabledWindows: ['01:00-03:00'] },
    ] },
  ] });
  const m = (hh, mm = 0) => hh * 60 + mm;
  // ① provider 左档＝总闸升级：其下全部 API hard-disabled（独立 true 不能 override；与「总闸关全不可用」同构，reason 升级为 hard-disabled）
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'pblk', model: 'inherit' }, m(10)), { allowed: false, reason: 'hard-disabled' }, 'provider 左档 + 继承 → hard-disabled');
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'pblk', model: 'own-on' }, m(10)), { allowed: false, reason: 'hard-disabled' }, 'provider 左档 + 独立 true → 仍 hard-disabled（左档含手选，独立不能救）');
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'pblk', model: 'own-blk' }, m(10)), { allowed: false, reason: 'hard-disabled' }, 'provider 左档 + 独立左档 → hard-disabled');
  // ② provider 左档 ⊥ 时段：provider 禁用段内也判 hard-disabled（左档优先于时段；时段字段与左档并存合法）
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'pblk', model: 'own-on' }, m(2)), { allowed: false, reason: 'hard-disabled' }, 'provider 左档 + 落 provider 禁用段 → 仍 hard-disabled（不报 outside-window）');
  // ③ provider 开 + API 独立左档 → hard-disabled；时段正交：API 自有禁用段内外同判（可用性优先于时段）
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'pop', model: 'own-blk' }, m(10)), { allowed: false, reason: 'hard-disabled' }, 'API 独立左档 → hard-disabled');
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'pop', model: 'own-blk-win' }, m(2)), { allowed: false, reason: 'hard-disabled' }, '独立左档 + 落自己禁用段 → hard-disabled（可用性先于时段）');
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'pop', model: 'own-blk-win' }, m(10)), { allowed: false, reason: 'hard-disabled' }, '独立左档 + 时段外 → hard-disabled');
  // ④ 手选同口径：左档含手选（手选菜单仍可选，判定不可用）
  assert.deepEqual(api.manualPickAvailability(table, { provider: 'pop', model: 'own-blk' }, m(10)), { available: false, reason: 'hard-disabled' }, '手选独立左档 → available:false');
  assert.deepEqual(api.manualPickAvailability(table, { provider: 'pblk', model: 'own-on' }, m(10)), { available: false, reason: 'hard-disabled' }, '手选 provider 左档下独立 true → available:false（总闸不可 override）');
});

test('planCandidates（queuePlanOf 消费面）：左档 provider 的池行 → 不进 rows、excluded reason=hard-disabled；中档 disabled 口径不回归；池空兜底层左档同样排除', () => {
  const modelPool = { pools: { logic: [{ provider: 'blk', model: 'm1' }, { provider: 'on', model: 'm2' }], normal: [], multimodal: [] } };
  const switchTable = api.switchTableOf({ apiSwitches: [
    { provider: 'blk', enabled: 'blocked', disabledWindows: [] },
    { provider: 'on', enabled: true, disabledWindows: [] },
  ] });
  const plan = api.planCandidates({ taskKind: 'logic', modelPool, switchTable, nowMinute: 600, fallbackRequests: [{ api: { provider: 'blk', model: 'm1' }, source: 'allowlist' }] });
  assert.deepEqual(plan.poolAll.find((it) => it.api.provider === 'blk'), { api: { provider: 'blk', model: 'm1' }, available: false, reason: 'hard-disabled' }, '左档池行：占位但 available=false reason=hard-disabled');
  assert.deepEqual(plan.poolAll.find((it) => it.api.provider === 'on'), { api: { provider: 'on', model: 'm2' }, available: true, reason: null }, '右档池行照常可用');
  assert.ok(plan.excludedBySwitch.some((e) => e.provider === 'blk' && e.reason === 'hard-disabled'), 'excludedBySwitch 记 hard-disabled（可观测）');
  assert.deepEqual(plan.poolAll.filter((it) => it.available).map((it) => it.api), [{ provider: 'on', model: 'm2' }], '可用行只有右档（queuePlanOf 的 items 由 available 行构成）');
  // 池空兜底：全部池行都左档 → fallback 也不收左档（彻底禁用连兜底都不进）
  const poolEmpty = { pools: { logic: [], normal: [], multimodal: [] } };
  const plan2 = api.planCandidates({ taskKind: 'logic', modelPool: poolEmpty, switchTable, nowMinute: 600, fallbackRequests: [{ api: { provider: 'blk', model: 'm1' }, source: 'allowlist' }] });
  assert.deepEqual(plan2.fallbackItems, [], '池空兜底：左档候选被排除');
  assert.ok(plan2.excludedBySwitch.some((e) => e.provider === 'blk' && e.reason === 'hard-disabled'), '兜底层同样记 hard-disabled');
});

test('中档与时段判定序：中档 enabled:false 短路不得吞掉时段判定——中档+now 落禁用段内 → outside-window（手选不可救，约定「手选不能 override 禁用时段」）；段外 → disabled（手选可救 manual-override 不回归）；provider 级与 API 独立层各判一（时段来源沿用时段继承语义表）；左档先于时段短路不回归；右档正常时段判定不回归', () => {
  const m = (h, mm = 0) => h * 60 + mm;
  // ① 中档时段判定：provider 中档 + 禁用段 00:00-23:59（600 必在内）→ outside-window；手选不可救
  const midAllDay = api.switchTableOf({ apiSwitches: [{ provider: 'mid', enabled: false, disabledWindows: ['00:00-23:59'] }] });
  assert.deepEqual(api.switchVerdictOf(midAllDay, 'mid', 600), { allowed: false, reason: 'outside-window' }, 'provider 中档+段内 → outside-window（修复前 disabled=手选可救，即缺口）');
  assert.deepEqual(api.manualPickAvailability(midAllDay, { provider: 'mid', model: 'm1' }, 600), { available: false, reason: 'outside-window' }, '中档段内手选 available:false（手选不能 override 禁用时段）');
  // ② 中档+段外 → disabled（手选可救，不回归）
  const midLunch = api.switchTableOf({ apiSwitches: [{ provider: 'mid', enabled: false, disabledWindows: ['12:00-13:00'] }] });
  assert.deepEqual(api.switchVerdictOf(midLunch, 'mid', 600), { allowed: false, reason: 'disabled' }, '中档 10:00 段外 → disabled（维持手选可救）');
  assert.deepEqual(api.manualPickAvailability(midLunch, { provider: 'mid', model: 'm1' }, 600), { available: true, reason: 'manual-override:disabled' }, '中档段外手选 override 可用（口径不回归）');
  // ③ provider 级中档+provider 时段段内 → 同样 outside-window（API 无覆盖/继承跟 provider 判定）
  const midApis = api.switchTableOf({ apiSwitches: [{ provider: 'mid', enabled: false, disabledWindows: ['00:00-23:59'], apis: [{ model: 'own-true', inherit: false, enabled: true, disabledWindows: [] }] }] });
  assert.deepEqual(api.apiSwitchVerdictOf(midApis, { provider: 'mid', model: 'm1' }, 600), { allowed: false, reason: 'outside-window' }, '中档 provider（无覆盖行）+段内 → outside-window');
  assert.deepEqual(api.manualPickAvailability(midApis, { provider: 'mid', model: 'm1' }, 600), { available: false, reason: 'outside-window' }, '同上手选不可救');
  assert.deepEqual(api.apiSwitchVerdictOf(midApis, { provider: 'mid', model: 'own-true' }, 600), { allowed: false, reason: 'outside-window' }, '中档总闸时段对独立 true 行先挡（总闸口径不变，reason 升为 outside-window）');
  // ④ API 独立中档+自己禁用段内（provider 右档无时段）→ outside-window；手选不可救（修复前红：disabled 手选可救）
  const apiMidWin = api.switchTableOf({ apiSwitches: [{ provider: 'p', enabled: true, disabledWindows: [], apis: [
    { model: 'own-off-win', inherit: false, enabled: false, disabledWindows: ['00:00-23:59'] },
    { model: 'own-off-out', inherit: false, enabled: false, disabledWindows: ['12:00-13:00'] },
    { model: 'own-off-inherit', inherit: false, enabled: false }, // 字段缺省＝时段继承 provider（时段继承语义表）
  ] }] });
  assert.deepEqual(api.apiSwitchVerdictOf(apiMidWin, { provider: 'p', model: 'own-off-win' }, 600), { allowed: false, reason: 'outside-window' }, 'API 独立中档+自己段内 → outside-window');
  assert.deepEqual(api.manualPickAvailability(apiMidWin, { provider: 'p', model: 'own-off-win' }, 600), { available: false, reason: 'outside-window' }, '同上手选不可救');
  assert.deepEqual(api.apiSwitchVerdictOf(apiMidWin, { provider: 'p', model: 'own-off-out' }, 600), { allowed: false, reason: 'disabled' }, 'API 独立中档+自己段外 → disabled（手选可救不回归）');
  assert.deepEqual(api.manualPickAvailability(apiMidWin, { provider: 'p', model: 'own-off-out' }, 600), { available: true, reason: 'manual-override:disabled' }, '段外手选 override 不回归');
  // ⑤ API 独立中档+时段继承 provider：provider 时段由总闸先挡（段内→outside-window），段外→disabled（手选可救）
  assert.deepEqual(api.apiSwitchVerdictOf(apiMidWin, { provider: 'p', model: 'own-off-inherit' }, 600), { allowed: false, reason: 'disabled' }, '独立中档+时段继承：provider 此刻无段 → disabled（手选可救）');
  const apiMidWinP = api.switchTableOf({ apiSwitches: [{ provider: 'p', enabled: true, disabledWindows: ['12:00-13:00'], apis: [
    { model: 'own-off-inherit', inherit: false, enabled: false },
  ] }] });
  assert.deepEqual(api.apiSwitchVerdictOf(apiMidWinP, { provider: 'p', model: 'own-off-inherit' }, m(12, 30)), { allowed: false, reason: 'outside-window' }, '独立中档+时段继承：provider 段内 → 总闸先挡 outside-window（手选不可救）');
  assert.deepEqual(api.apiSwitchVerdictOf(apiMidWinP, { provider: 'p', model: 'own-off-inherit' }, 600), { allowed: false, reason: 'disabled' }, '独立中档+时段继承：provider 段外 → disabled（手选可救）');
  // ⑥ 中档+非法时段 → invalid-window（与右档同映射：时段非法不放行，手选不可救）
  const midBroken = api.switchTableOf({ apiSwitches: [{ provider: 'mid', enabled: false, disabledWindows: ['02:00-02:00'] }] });
  assert.deepEqual(api.switchVerdictOf(midBroken, 'mid', 600), { allowed: false, reason: 'invalid-window' }, '中档+非法段 → invalid-window（与右档 M4b 同口径）');
  assert.deepEqual(api.manualPickAvailability(midBroken, { provider: 'mid', model: 'm1' }, 600), { available: false, reason: 'invalid-window' }, '非法段手选不可救');
  // ⑦ 左档+时段 → 仍 hard-disabled（左档先于时段短路，不回归）
  const blkWin = api.switchTableOf({ apiSwitches: [{ provider: 'blk', enabled: 'blocked', disabledWindows: ['00:00-23:59'] }] });
  assert.deepEqual(api.switchVerdictOf(blkWin, 'blk', 600), { allowed: false, reason: 'hard-disabled' }, '左档+段内 → hard-disabled（不报 outside-window）');
  assert.deepEqual(api.manualPickAvailability(blkWin, { provider: 'blk', model: 'm1' }, 600), { available: false, reason: 'hard-disabled' }, '左档手选不可救（不回归）');
  // ⑧ 右档+时段段内 → outside-window（既有行为不回归）；段外 → on
  const onLunch = api.switchTableOf({ apiSwitches: [{ provider: 'on', enabled: true, disabledWindows: ['12:00-13:00'] }] });
  assert.deepEqual(api.switchVerdictOf(onLunch, 'on', m(12, 30)), { allowed: false, reason: 'outside-window' }, '右档段内 → outside-window（既有）');
  assert.deepEqual(api.switchVerdictOf(onLunch, 'on', 600), { allowed: true, reason: 'on' }, '右档段外 → on（既有）');
  // ⑨ 消费面：planCandidates 对中档 provider 的池行——段内排除 reason=outside-window，段外排除 reason=disabled（自动候选剔除不变，仅 reason 可观测值随判定精化）
  const planIn = api.planCandidates({ taskKind: 'normal', modelPool: { pools: { normal: [{ provider: 'mid', model: 'm1' }], logic: [], multimodal: [] } }, switchTable: midAllDay, nowMinute: 600 });
  assert.ok(planIn.excludedBySwitch.some((e) => e.provider === 'mid' && e.reason === 'outside-window'), '池行中档段内：excluded reason=outside-window');
  const planOut = api.planCandidates({ taskKind: 'normal', modelPool: { pools: { normal: [{ provider: 'mid', model: 'm1' }], logic: [], multimodal: [] } }, switchTable: midLunch, nowMinute: 600 });
  assert.ok(planOut.excludedBySwitch.some((e) => e.provider === 'mid' && e.reason === 'disabled'), '池行中档段外：excluded reason=disabled');
});

test('勾选态标记判定（1.0.13）：windowsInherited:true + 保留 disabledWindows → 时段继承 provider（保留段不生效）；availIndependent:false → 可用性跟随 provider（自有独立时段仍生效）；旧数据无标记零漂移', () => {
  const table = api.switchTableOf({ apiSwitches: [
    { provider: 'win', enabled: true, disabledWindows: ['12:00-13:00'], apis: [
      { model: 'retained', inherit: false, enabled: true, disabledWindows: ['02:00-06:00'], windowsInherited: true, availIndependent: false },
      { model: 'retained-avail-on', inherit: false, enabled: false, disabledWindows: ['02:00-06:00'], windowsInherited: true, availIndependent: true },
      { model: 'win-indep-avail-follow', inherit: false, enabled: false, disabledWindows: ['02:00-06:00'], windowsInherited: false, availIndependent: false },
    ] },
    { provider: 'mid', enabled: false, disabledWindows: [], apis: [
      { model: 'follow', inherit: false, enabled: true, windowsInherited: true, availIndependent: false },
    ] },
  ] });
  const m = (h, mm = 0) => h * 60 + mm;
  // ① 保留段不生效：02:30 不在 provider 禁用段（12-13）→ on；12:30 在 provider 段内 → outside-window
  //    （无标记的旧实现会把保留段当生效段：02:30 判 outside-window，本用例对旧语义红）
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'win', model: 'retained' }, m(2, 30)), { allowed: true, reason: 'on' }, '保留段不生效：02:30 不在 provider 段 → on');
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'win', model: 'retained' }, m(12, 30)), { allowed: false, reason: 'outside-window' }, '时段继承 provider：12:30 在 provider 段内 → outside-window');
  // ② availIndependent:true（未取消独立可用性）+ enabled:false → disabled（旧语义不变；windowsInherited:true 不挡可用性判定）
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'win', model: 'retained-avail-on' }, m(10)), { allowed: false, reason: 'disabled' }, '可用性独立中档 → disabled');
  // ③ availIndependent:false + 时段独立：provider 可用 → 自有独立段仍生效（段内 outside-window，段外跟 provider on）
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'win', model: 'win-indep-avail-follow' }, m(2, 30)), { allowed: false, reason: 'outside-window' }, '可用性跟随 provider + 独立时段段内 → outside-window');
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'win', model: 'win-indep-avail-follow' }, m(10)), { allowed: true, reason: 'on' }, '可用性跟随 provider + 独立时段段外 → on');
  // ④ availIndependent:false 跟 provider：provider 中档 → disabled（不理会自身 enabled:true）
  assert.deepEqual(api.apiSwitchVerdictOf(table, { provider: 'mid', model: 'follow' }, m(10)), { allowed: false, reason: 'disabled' }, '可用性跟随 provider：provider 中档 → disabled');
  // ⑤ apiEntryOf 带出两个标记
  const e = api.apiEntryOf(table, 'win', 'retained', m(10));
  assert.equal(e.windowsInherited, true, 'apiEntryOf 带出 windowsInherited:true');
  assert.equal(e.availIndependent, false, 'apiEntryOf 带出 availIndependent:false');
});

test('清理: 删除临时目录', () => {
  fs.rmSync(TMP_BASE, { recursive: true, force: true });
  fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
  fs.rmSync(ISOL_HOME, { recursive: true, force: true });
});
