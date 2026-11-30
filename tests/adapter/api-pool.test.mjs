import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ===== api-master 池接线单测（api-master 两步直连·第二步，≥10 例） =====
// 环境隔离（必须全部在 import 前设置，hook-core 的状态件路径是模块加载期求值）：
//   DSH_PROFILE 假 profile（允许清单 fixture）＋ LLM_PRE_SEND_STATE_FILE/REGISTRY_FILE/LIMITS_FILE
//   ＋ API_MASTER_POOLS_FILE（池文件，api-pool.mjs 惰性求值，测试内可随时改写文件）。
// 语义依据 reports/AGENT_ROLE_MAP_DESIGN.md（第一步定稿）。
const PROFILE_NAME = 'llmpresend-apipool-test';
const PROFILE_DIR = path.join(os.homedir(), '.dsh', 'profiles', PROFILE_NAME);
process.env.DSH_PROFILE = PROFILE_NAME;
fs.mkdirSync(PROFILE_DIR, { recursive: true });
const TMP_BASE = fs.mkdtempSync(path.join(os.tmpdir(), `api-pool-test-${process.pid}-`));
const POOLS_FILE = path.join(TMP_BASE, 'pools.json');
process.env.LLM_PRE_SEND_STATE_FILE = path.join(TMP_BASE, 'state.json');
process.env.LLM_PRE_SEND_REGISTRY_FILE = path.join(TMP_BASE, 'registry.json');
process.env.LLM_PRE_SEND_LIMITS_FILE = path.join(TMP_BASE, 'limits.json');
process.env.API_MASTER_POOLS_FILE = POOLS_FILE;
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

/** 写池文件（dsh-api-master/lib/pool.mjs persist 同构形状）。 */
function writePool(pools) {
  fs.writeFileSync(POOLS_FILE, `${JSON.stringify({ version: 1, pools }, null, 2)}\n`, 'utf8');
  api.__resetPoolCacheForTest(); // 单测直改文件后强制下次重读（等价 mtime/size 变化的自然失效）
}
/** 标准槽 fixture。 */
const slotOf = (over = {}) => ({
  useSystem: false, configureTeam: false, configureTask: false,
  apis: [
    { name: 'alpha', main: 'alpha', team: '', task: '' },
    { name: 'beta', main: '', team: 'beta', task: 'beta' },
  ],
  updatedAt: 1,
  ...over,
});

test('P1 角色映射 poolColumnOf: lead→main 列（2026-11-30 修订：作兜底候选集源）、teammate→team、subagent→task、未知身份→main 回落', () => {
  assert.equal(api.poolColumnOf('lead'), 'main', '2026-11-30 用户原话「主对话手动选择的模型优先，不可用时使用为主对话设置的api池」——lead 回 main 列，作手选失败后的兜底候选集（不再豁免）；手选 provider 本身不过池由 hook-core leader 分支保证');
  assert.equal(api.poolColumnOf('teammate'), 'team');
  assert.equal(api.poolColumnOf('subagent'), 'task');
  for (const k of ['unknown', 'cron', 'auto-review', undefined, 'whatever']) {
    assert.equal(api.poolColumnOf(k), 'main', `未知身份 ${k} 回落 main 列（设计档 §4）`);
  }
});

test('P2 槽缺失 → null（不限制，fail-open）', () => {
  writePool({ 'other-session': slotOf() });
  assert.equal(api.resolvePoolAllowSet('absent-session', 'subagent'), null, '会话无槽位＝未配置＝不限制');
});

test('P3 useSystem=true → null（不限制）；false 正常取集', () => {
  writePool({ s1: slotOf({ useSystem: true }) });
  assert.equal(api.resolvePoolAllowSet('s1', 'subagent'), null, 'useSystem＝系统默认，池不生效');
  writePool({ s1: slotOf() });
  assert.deepEqual([...api.resolvePoolAllowSet('s1', 'subagent')], ['alpha'], 'useSystem=false 正常取集（configureTask 默认 false → subagent 镜像 main 列）');
});

test('P4 三列取集: main 列 alpha、team 列 beta、task 列 beta（configure*=true 独立列）', () => {
  writePool({ s1: slotOf({ configureTeam: true, configureTask: true }) });
  assert.deepEqual([...api.resolvePoolAllowSet('s1', 'lead')], ['alpha'], 'lead 回 main 列（2026-11-30 修订：作兜底候选集，useSystem=false 时非 null）');
  assert.deepEqual([...api.resolvePoolAllowSet('s1', 'teammate')], ['beta'], 'team 独立列');
  assert.deepEqual([...api.resolvePoolAllowSet('s1', 'subagent')], ['beta'], 'task 独立列');
  assert.deepEqual([...api.resolvePoolAllowSet('s1', 'unknown')], ['alpha'], '未知身份回落 main 列（fail-open 链第一层）');
});

test('P5 继承镜像: configureTeam=false → teammate 取 main 列（alpha），非 team 列', () => {
  writePool({ s1: slotOf({ configureTeam: false }) });
  assert.deepEqual([...api.resolvePoolAllowSet('s1', 'teammate')], ['alpha'], '未单独配置团队席→镜像主对话列');
});

test('P6 继承镜像（task 同构）: configureTask=false → subagent 取 main 列；true 取 task 列', () => {
  writePool({ s1: slotOf({ configureTask: false }) });
  assert.deepEqual([...api.resolvePoolAllowSet('s1', 'subagent')], ['alpha'], '任务席未单独配置→镜像 main 列');
  writePool({ s1: slotOf({ configureTask: true }) });
  assert.deepEqual([...api.resolvePoolAllowSet('s1', 'subagent')], ['beta'], '单独配置→task 列独立值');
});

test('P7 列全不勾 → 空 Set（限制语义：自动候选全剔除，设计档 §4 修正口径）', () => {
  writePool({ s1: slotOf({ configureTask: true, apis: [
    { name: 'alpha', main: 'alpha', team: '', task: '' },
    { name: 'beta', main: '', team: '', task: '' },
  ] }) });
  const set = api.resolvePoolAllowSet('s1', 'subagent');
  assert.ok(set instanceof Set && set.size === 0, '空 Set≠null：全不勾＝明确配置全关（可依用户批语反转）');
});

test('P8 坏档/文件缺失 → null（fail-open，不抛错）', () => {
  fs.writeFileSync(POOLS_FILE, '{ 这不是 JSON', 'utf8');
  api.__resetPoolCacheForTest();
  assert.equal(api.resolvePoolAllowSet('s1', 'subagent'), null, '坏档→不限制');
  fs.rmSync(POOLS_FILE, { force: true });
  api.__resetPoolCacheForTest();
  assert.equal(api.resolvePoolAllowSet('s1', 'subagent'), null, '文件不存在→不限制');
  fs.writeFileSync(POOLS_FILE, '{"version":1,"no-pools-key":{}}', 'utf8');
  api.__resetPoolCacheForTest();
  assert.equal(api.resolvePoolAllowSet('s1', 'subagent'), null, '缺 pools 键→不限制');
});

test('P9 poolAllowsCandidate: null 集恒放行；leader-slot/request-payload 豁免；allowlist 三自动来源按集判定', () => {
  const set = new Set(['alpha']);
  assert.equal(api.poolAllowsCandidate(null, { provider: 'any' }, 'allowlist'), true, 'null＝不限制');
  assert.equal(api.poolAllowsCandidate(set, { provider: 'beta' }, 'request-payload'), true, '本请求自带＝豁免面');
  assert.equal(api.poolAllowsCandidate(set, { provider: 'beta' }, 'leader-slot'), true, 'leader 分槽＝豁免面（v4.15）');
  assert.equal(api.poolAllowsCandidate(set, { provider: 'beta' }, 'allowlist'), false, '允许清单＝自动候选，不在集剔除');
  assert.equal(api.poolAllowsCandidate(set, { provider: 'beta' }, 'model-current'), false, 'model-current＝自动候选');
  assert.equal(api.poolAllowsCandidate(set, { provider: 'beta' }, 'legacy-state'), false, 'legacy-state＝自动候选');
  assert.equal(api.poolAllowsCandidate(set, { provider: 'alpha' }, 'allowlist'), true, '在集放行');
  assert.equal(api.isPoolAutoSource('request-payload'), false);
  assert.equal(api.isPoolAutoSource('allowlist'), true);
});

test('P10 mtime 缓存失效: 池文件内容变化（size 变）→ 下次解析读到新值（pool.set 后下一请求生效）', () => {
  writePool({ s1: slotOf({ configureTask: true }) }); // task 列＝beta
  assert.deepEqual([...api.resolvePoolAllowSet('s1', 'subagent')], ['beta']);
  // 模拟 pool.set 改写（不经 __reset，靠 size/mtime 变化自然失效；再补一次强制失效路径）
  const next = { version: 1, pools: { s1: slotOf({ configureTask: true, apis: [
    { name: 'gamma', main: 'gamma', team: '', task: 'gamma' },
    { name: 'beta', main: '', team: 'beta', task: 'beta' },
  ] }) } };
  fs.writeFileSync(POOLS_FILE, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  assert.deepEqual([...api.resolvePoolAllowSet('s1', 'subagent')], ['gamma', 'beta'], '写盘后（stat 变化）缓存失效、读到新集合');
  assert.deepEqual([...api.resolvePoolAllowSet('s1', 'subagent')], ['gamma', 'beta'], '未再写盘→读缓存同值');
});

test('P11 集成·subagent 建队: 池槽键＝leader 链根（面板给主对话配池约束其子代理），allowlist 项不在池集被剔除、本请求 payload 豁免保留', () => {
  writePool({ lead1: slotOf({ configureTask: true }) }); // 槽键＝leader 链根 lead1（sub1 经 parentSession 链解析）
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

test('P12 集成·teammate 建队: configureTeam=true → allowlist 按团队列过滤（槽键＝teammate 的 leader 链根）', () => {
  writePool({ 'lead-t1': slotOf({ configureTeam: true }) }); // 槽键＝team1 经 parentSession 链解析出的 lead-t1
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

test('P13 集成·leader 手选优先＋池 main 列兜底（2026-11-30 用户原话「主对话手动选择的模型优先，不可用时使用为主对话设置的api池」）: 手选 provider 恒在候选首位，池 main 列 provider 作为失败后的兜底候选；手选 provider 本身不过池', () => {
  writePool({ lead1: slotOf() }); // 池配置了 main 列＝{alpha}（useSystem:false）
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const rt = { ctx: { get: () => undefined } };
  const plan = h.queuePlanOf({ identity: { kind: 'lead', sessionId: 'lead1' }, isMainDialogue: true,
    requestApi: { provider: 'hand-picked', model: 'hp1' }, rt });
  const providers = plan.items.map((it) => it.api.provider);
  assert.deepEqual(providers, ['hand-picked', 'alpha'], 'leader 队列＝手选首位＋池 main 列兜底候选（alpha 来自池，非 allowlist 全量——beta 不在 main 列不出现）');
  assert.equal(plan.items[0].source, 'request-payload', '手选（mainAPI）来源标注保留');
  const fb = plan.items.find((it) => it.api.provider === 'alpha');
  assert.equal(fb.source, 'pool-fallback', '池兜底候选来源＝pool-fallback');
  assert.equal(fb.api.model, 'm1', 'model 优先取既有登记/允许清单同 provider 项（alpha::m1 来自 fixture allowlist）');
});

test('P13b 集成·手选 provider 恰在池内时不重复入列（按 provider 去重）: 池 main 同时含手选与池外项', () => {
  writePool({ lead1: slotOf({ apis: [
    { name: 'hand-picked', main: 'hand-picked', team: '', task: '' },
    { name: 'alpha', main: 'alpha', team: '', task: '' },
    { name: 'beta', main: 'beta', team: '', task: '' },
  ] }) }); // main 集＝{hand-picked, alpha, beta}
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const rt = { ctx: { get: () => undefined } };
  const plan = h.queuePlanOf({ identity: { kind: 'lead', sessionId: 'lead1' }, isMainDialogue: true,
    requestApi: { provider: 'hand-picked', model: 'hp1' }, rt });
  assert.deepEqual(plan.items.map((it) => it.api.provider), ['hand-picked', 'alpha', 'beta'], '手选不重复，池内其余 provider 按序在后');
});

test('P14 集成·自动兜底候选被滤: 请求不在场时 model-current/legacy-state 不在池集 → 剔除（槽键＝leader 链根）', () => {
  writePool({ lead2: slotOf({ configureTask: true }) }); // 槽键＝sub2 经 parentSession 链解析出的 lead2
  h.writeState({ mainApi: { provider: 'delta', model: 'm4' } }); // 旧单键 → legacy-state 来源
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
  // gamma（model-current）同样不在 task 集 → 剔除；只留 beta
  assert.deepEqual(providers, ['beta'], '请求不在场时自动兜底全部过池（实际 ' + JSON.stringify(providers) + '）');
});

test('P15 集成·未知身份直调口径: allowlist 按 main 列回落过滤（槽键＝unknown 会话的链根）；mainAPI 链（豁免面）不滤', () => {
  writePool({ 'unk-lead': slotOf() }); // 槽键＝unk1 经 parentSession 链解析出的 unk-lead；main 集＝{alpha}
  h.writeState({ mainApi: { provider: 'delta', model: 'm4' } });
  h.saveRegistry([]);
  const rt = { ctx: { get: (n) => (n === 'sessions' ? { list: () => [
    { id: 'unk-lead', header: { id: 'unk-lead', isSeeded: false } },
    { id: 'unk1', header: { id: 'unk1', parentSession: 'unk-lead' } },
  ] } : undefined) } };
  const plan = h.queuePlanOf({ identity: { kind: 'unknown', sessionId: 'unk1' }, isMainDialogue: false, rt });
  const allow = plan.items.filter((it) => it.source === 'allowlist').map((it) => it.api.provider);
  assert.deepEqual(allow, ['alpha'], '未知身份回落 main 列：beta 不在 main 集被剔除');
  assert.ok(plan.items.some((it) => it.api.provider === 'delta'), 'v4.15 mainAPI 链产物（legacy-state 标注）属豁免面不滤');
});

test('P16 集成·池 set 后下一次建队即生效（缓存失效→allowlist 剔除翻转；槽键＝leader 链根）', () => {
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const rt = { ctx: { get: (n) => (n === 'sessions' ? { list: () => [
    { id: 'lead3', header: { id: 'lead3', isSeeded: false } },
    { id: 'sub3', header: { id: 'sub3', origin: 'subagent', delegationDepth: 1, parentSession: 'lead3' } },
  ] } : undefined) } };
  const subCtx = () => ({ identity: { kind: 'subagent', sessionId: 'sub3' }, isMainDialogue: false,
    requestApi: { provider: 'zai-coding-cn', model: 'glm-5.3' }, rt });
  writePool({ lead3: slotOf({ configureTask: true, apis: [
    { name: 'alpha', main: 'alpha', team: '', task: 'alpha' },
    { name: 'beta', main: '', team: 'beta', task: '' },
  ] }) }); // task 集＝{alpha}
  let plan = h.queuePlanOf(subCtx());
  assert.deepEqual(plan.items.filter((it) => it.source === 'allowlist').map((it) => it.api.provider), ['alpha']);
  writePool({ lead3: slotOf({ configureTask: true, apis: [
    { name: 'alpha', main: 'alpha', team: '', task: '' },
    { name: 'beta', main: '', team: 'beta', task: 'beta' },
  ] }) }); // pool.set 翻转：task 集改＝{beta}
  plan = h.queuePlanOf(subCtx());
  assert.deepEqual(plan.items.filter((it) => it.source === 'allowlist').map((it) => it.api.provider), ['beta'], '下一请求（重建队）即用新池值');
});

// ===== P23–P27 leader 手选优先＋池 main 列兜底（2026-11-30 用户原话「主对话手动选择的模型优先，不可用时
// 使用为主对话设置的api池」）——集成换挡行为 =====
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

test('P23 集成·手选 provider 可用时池内其他 provider 不进候选首位（直通路径零池参与）: 队内命中后只试手选，池内 alpha 一次都不碰', async () => {
  writePool({ 's-p23': slotOf() }); // main 列＝{alpha}
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const next = (p) => (p.provider === 'hand-picked' ? iterOfP([okChunkP, stopChunkP]) : rateLimit429);
  const { sent, out } = await runLeaderSent({ provider: 'hand-picked', model: 'hp1', sessionId: 's-p23' }, next, 's-p23');
  assert.deepEqual(sent, ['hand-picked'], `手选可用：直通只发手选（实际 ${JSON.stringify(sent)}），池内 alpha 不参与`);
  assert.equal(out[out.length - 1].reason.kind, 'stop', '内容流照常返回');
});

test('P24 集成·手选 429 后兜底候选＝本对话池 main 列: 先落手选、429 后换到池 main 列 alpha；池外 beta（allowlist 有但不在池）不作为兜底候选', async () => {
  writePool({ 's-p24': slotOf() }); // main 列＝{alpha}；beta 只在 allowlist/team/task 列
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

test('P25 集成·池含 provider Y 而手选 X 失败→换到 Y: 池 main 只含 beta，手选 hand-picked 429 → 兜底换成 beta', async () => {
  writePool({ 's-p25': { useSystem: false, configureTeam: false, configureTask: false, updatedAt: 1, apis: [
    { name: 'beta', main: 'beta', team: '', task: '' },
  ] } }); // main 列＝{beta}（Y）；alpha 不在 main 列（X 的池外项不作为候选）
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const next = (p) => (p.provider === 'beta' ? iterOfP([okChunkP, stopChunkP]) : rateLimit429);
  const { sent, out } = await runLeaderSent({ provider: 'hand-picked', model: 'hp1', sessionId: 's-p25' }, next, 's-p25');
  assert.equal(sent[0], 'hand-picked', '先试手选 X');
  assert.ok(sent.includes('beta'), `X 失败后换到池内 Y=beta（实际 ${JSON.stringify(sent)}）`);
  assert.equal(sent[sent.length - 1], 'beta', '胜出＝Y');
  assert.ok(!sent.includes('alpha'), `alpha 不在池 main 列，不作为兜底候选（实际 ${JSON.stringify(sent)}）`);
  assert.equal(out[out.length - 1].reason.kind, 'stop', '换挡成功');
});

test('P26 useSystem:true 时不限制（走原有 leader 逻辑）: poolSet=null → 无池兜底候选，队列仍只有手选 mainAPI', () => {
  writePool({ 's-p26': slotOf({ useSystem: true }) }); // useSystem=true → 不限制
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const rt = { ctx: { get: () => undefined } };
  const plan = h.queuePlanOf({ identity: { kind: 'lead', sessionId: 's-p26' }, isMainDialogue: true,
    requestApi: { provider: 'hand-picked', model: 'hp1' }, rt });
  assert.deepEqual(plan.items.map((it) => it.api.provider), ['hand-picked'], 'useSystem：无池兜底候选（fail-open，原 leader 队列口径）');
  assert.ok(!plan.items.some((it) => it.source === 'pool-fallback'), '不生成 pool-fallback 来源项');
  // 队列侧同步：可用项仍只手选一项
  const q = h.maintainQueue({ identity: { kind: 'lead', sessionId: 's-p26' }, isMainDialogue: true, requestApi: { provider: 'hand-picked', model: 'hp1' }, rt });
  assert.deepEqual(q.filter((e) => e.available).map((e) => h.keyOf(e)), ['hand-picked::hp1']);
});

test('P27 池空不崩溃: apis 为空数组 / main 列全不勾（显式全禁）→ 空 Set，leader 建队不抛、无池兜底候选', () => {
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  const rt = { ctx: { get: () => undefined } };
  // 形态①：apis 空数组
  writePool({ 's-p27': { useSystem: false, configureTeam: false, configureTask: false, updatedAt: 1, apis: [] } });
  let set = api.resolvePoolAllowSet('s-p27', 'lead');
  assert.ok(set instanceof Set && set.size === 0, '空数组→空 Set（不限制≠空集语义：显式全禁）');
  let plan = h.queuePlanOf({ identity: { kind: 'lead', sessionId: 's-p27' }, isMainDialogue: true,
    requestApi: { provider: 'hand-picked', model: 'hp1' }, rt });
  assert.deepEqual(plan.items.map((it) => it.api.provider), ['hand-picked'], '不崩溃、无兜底候选');
  // 形态②：main 列全不勾
  writePool({ 's-p27': { useSystem: false, configureTeam: false, configureTask: false, updatedAt: 1, apis: [
    { name: 'alpha', main: '', team: '', task: '' },
    { name: 'beta', main: '', team: '', task: '' },
  ] } });
  set = api.resolvePoolAllowSet('s-p27', 'lead');
  assert.ok(set instanceof Set && set.size === 0, '全不勾→空 Set');
  plan = h.queuePlanOf({ identity: { kind: 'lead', sessionId: 's-p27' }, isMainDialogue: true,
    requestApi: { provider: 'hand-picked', model: 'hp1' }, rt });
  assert.deepEqual(plan.items.map((it) => it.api.provider), ['hand-picked'], '空集同口径不崩溃');
});

// （清理用例已移至文件末尾——P19/P20/P22 仍需 TMP_BASE 落盘）

// ===== P17–P22 池文件路径契约（2026-11-30 修正：钩子与面板必须读同一文件） =====
// 背景：原 poolsPathOf 只认 env API_MASTER_POOLS_FILE，否则回落 ~——面板写的文件从未被钩子读到，
// e2e 全落 /default。本组钉死四级解析顺序、启动横幅行与不存在时的 fail-open。

/** 本组用例统一复位：清 config 注入、清 env、清缓存。 */
function resetPathState({ env = undefined } = {}) {
  api.__resetPoolsPathConfigForTest();
  if (env === undefined) delete process.env.API_MASTER_POOLS_FILE;
  else process.env.API_MASTER_POOLS_FILE = env;
  api.__resetPoolCacheForTest();
}

test('P17 路径解析优先级: ①config poolsPath > ②env > ③api-master state 目录 > ④默认 ~', () => {
  const cfgPath = path.join(TMP_BASE, 'by-config.json');
  const envPath = path.join(TMP_BASE, 'by-env.json');
  const stateDir = path.join(TMP_BASE, 'apimaster-state');
  // 全部四级同时配置 → ①胜
  resetPathState({ env: envPath });
  api.configurePoolsPath({ poolsPath: cfgPath, stateDir });
  assert.equal(api.poolsPathOf(), cfgPath, '①config 显式路径最高优先');
  // 去① → ②胜
  api.configurePoolsPath({ poolsPath: null });
  assert.equal(api.poolsPathOf(), envPath, '②env 次之');
  // 去①② → ③胜（<stateDir>/api_master_pools.json）
  resetPathState();
  api.configurePoolsPath({ stateDir });
  assert.equal(api.poolsPathOf(), path.join(stateDir, 'api_master_pools.json'), '③api-master 同目录兜底拼默认文件名');
  // 全空 → ④默认
  resetPathState();
  assert.equal(api.poolsPathOf(), api.DEFAULT_POOLS_PATH, '④回落默认 ~ 路径');
  assert.equal(api.DEFAULT_POOLS_PATH, path.join(os.homedir(), '.dsh_rule_api_master_pools.json'), '默认值与 api-master DEFAULT_STATE_PATH 逐字一致');
  resetPathState();
});

test('P18 空白值逐级穿透: config 空白 / env 空白 均视同未设，继续向下一级', () => {
  const envPath = path.join(TMP_BASE, 'by-env2.json');
  // config 空白 → 落到 env
  resetPathState({ env: envPath });
  api.configurePoolsPath({ poolsPath: '   ' });
  assert.equal(api.poolsPathOf(), envPath, 'config 空白视同未配→env');
  // env 空白 → 落到默认（无 state 目录）
  resetPathState({ env: '  ' });
  assert.equal(api.poolsPathOf(), api.DEFAULT_POOLS_PATH, 'env 空白视同未设→默认');
  // config 非字符串 → 视同未配
  resetPathState({ env: envPath });
  api.configurePoolsPath({ poolsPath: 12345 });
  assert.equal(api.poolsPathOf(), envPath, 'config 非字符串视同未配');
  resetPathState();
});

test('P19 config poolsPath 端到端: 面板写的文件经 config 路径被钩子读到（原缺陷的回归锁）', () => {
  const panelFile = path.join(TMP_BASE, 'panel-written-pools.json'); // 模拟 api-master statePath 落盘位置
  fs.writeFileSync(panelFile, JSON.stringify({ version: 1, pools: { sA: slotOf({ configureTask: true }) } }), 'utf8');
  resetPathState(); // 无 env、无 state 目录——原实现在此必回落 ~、读不到 panelFile
  api.configurePoolsPath({ poolsPath: panelFile });
  assert.equal(api.poolsPathOf(), panelFile);
  assert.deepEqual([...api.resolvePoolAllowSet('sA', 'subagent')], ['beta'], '钩子经 config 路径读到面板写的池（task 列勾 beta）');
  api.__resetPoolCacheForTest();
  fs.unlinkSync(panelFile);
  resetPathState();
});

test('P20 启动横幅: 行格式 `[api-pool] pools=<path> exists=<bool>`；文件存在时无 WARN', () => {
  const logged = [];
  const warned = [];
  const existing = path.join(TMP_BASE, 'banner-exists.json');
  fs.writeFileSync(existing, '{"version":1,"pools":{}}', 'utf8');
  resetPathState({ env: existing });
  const r = api.logPoolsPathBanner({ log: (m) => logged.push(m), warn: (m) => warned.push(m) });
  assert.equal(r.path, existing);
  assert.equal(r.exists, true);
  assert.equal(logged.length, 1);
  assert.equal(logged[0], `[api-pool] pools=${existing} exists=true`, '横幅行逐字格式');
  assert.equal(warned.length, 0, '文件存在不打 WARN');
  fs.unlinkSync(existing);
  resetPathState();
});

test('P21 启动横幅 fail-open: 文件不存在 → exists=false 且 WARN 明示「池文件不存在，过滤 fail-open」', () => {
  const logged = [];
  const warned = [];
  const missing = path.join(TMP_BASE, 'not-here', 'missing-pools.json');
  resetPathState({ env: missing });
  const r = api.logPoolsPathBanner({ log: (m) => logged.push(m), warn: (m) => warned.push(m) });
  assert.equal(r.exists, false);
  assert.equal(logged[0], `[api-pool] pools=${missing} exists=false`);
  assert.equal(warned.length, 1, '不存在恰一条 WARN');
  assert.match(warned[0], /池文件不存在，过滤 fail-open/, 'WARN 文案明示 fail-open');
  assert.ok(warned[0].includes(missing), 'WARN 携带路径，便于两侧对账');
  resetPathState();
});

test('P22 fail-open 行为: 横幅 WARN 后过滤面恒放行（null 集），且不抛错；文件随后出现即生效', () => {
  const lateFile = path.join(TMP_BASE, 'late-pools.json');
  resetPathState({ env: lateFile });
  api.logPoolsPathBanner({ log: () => {}, warn: () => {} });
  assert.equal(api.resolvePoolAllowSet('sB', 'subagent'), null, '文件不存在→不限制（fail-open）');
  assert.equal(api.poolAllowsCandidate(api.resolvePoolAllowSet('sB', 'subagent'), { provider: 'anything' }, 'allowlist'), true, '候选恒放行');
  // 面板随后保存 → 文件出现 → 下一请求生效（缓存因 stat 变化失效）
  fs.writeFileSync(lateFile, JSON.stringify({ version: 1, pools: { sB: slotOf({ configureTask: true }) } }), 'utf8');
  assert.deepEqual([...api.resolvePoolAllowSet('sB', 'subagent')], ['beta'], '文件出现后读到池');
  api.__resetPoolCacheForTest();
  fs.unlinkSync(lateFile);
  resetPathState();
});

test('清理: 删除临时目录', () => {
  fs.rmSync(TMP_BASE, { recursive: true, force: true });
  fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
});
