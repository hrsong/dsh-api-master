import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

// ===== dev 副本（2026-11-22，<修订号> 开发/部署分离）：本文件以现役 tests/adapter/hook-core.test.mjs 为底本，
// 改「实现模块去哪找」一处；v4.21（feat/read-chain-live）在其后追加读链实时用例 X1-X5（R1-R5 判据），
// 既有 83 例不改。现役 implementation 与现役测试一律只读，禁止用本文件跑现役。
//
// 用法（PowerShell；三个状态变量必须指向临时文件，切勿指回 ~ 下的生产状态）：
//   $env:API_MASTER_IMPL='<repo>\dev\llm-pre-send\index.mjs'    # 可选：指向别的实现副本
//   $env:API_MASTER_STATE_FILE='C:\...\.tmp-ar\dev-verify\<时间戳>\state.json'
//   $env:API_MASTER_REGISTRY_FILE='C:\...\.tmp-ar\dev-verify\<时间戳>\registry.json'
//   $env:API_MASTER_LIMITS_FILE='C:\...\.tmp-ar\dev-verify\<时间戳>\limits.json'
//   node tests\adapter\hook-core.test.mjs
// 说明：API_MASTER_IMPL 未设时默认导入同目录上一级的 dev 副本 ../index.mjs；设了则导入它
// （可用绝对路径或 file: URL）。三个状态变量未设时，实现会回落 ~ 下生产路径——此时禁止运行。
// 必须每次运行用「全新目录 + 全新空文件」：自学习上限表会跨运行残留，复用同一份 limits.json 会让
// L1 上限、L3 处理过程、C 模拟对话流程 3 个用例失败（实测见 .tmp-ar/dev-verify/<时间戳> 取证）。

// —— 环境隔离：假 profile + 三个持久件备份还原（须在 import 前设置）——
// 家目录重定向（2026-11-30 补，与 api-pool 套件同因；2026-12-08 更新理由）：core.intercept 入口第一判
// emergencyStopReason() 已不探测家目录（旧位置回落已删，判据只有 env 与 setDisableMarkerPath 注入路径），
// 重定向保留用于其余家目录缺省路径。重定向后：
// ① 其余家目录缺省路径落在空隔离目录；② 下方 HOME_FILES 备份还原与 PROFILE_DIR fixture
// 全部落隔离家目录，不再读写真实 ~（原「未设状态 env 时写生产路径、靠备份还原」的兜底一并消除）。
// Windows 的 os.homedir() 认 USERPROFILE、POSIX 认 HOME，两个都设；停用 env 同步清空。
const ISOL_HOME = fs.mkdtempSync(path.join(os.tmpdir(), `hook-core-home-${process.pid}-`));
process.env.USERPROFILE = ISOL_HOME;
process.env.HOME = ISOL_HOME;
delete process.env.API_MASTER_DISABLE;
delete process.env.LLM_PRE_SEND_DISABLE;
const PROFILE_NAME = 'llmpresend-test';
const PROFILE_DIR = path.join(os.homedir(), '.dsh', 'profiles', PROFILE_NAME);
// 合并注：getAllowedApis 已合一到 lib/model-pool.mjs resolveProfileYml（认 DSH_HOME，面板同口径）。本套件 fixture 按 os.homedir() 构造，
// 故须清掉宿主 shell 继承的 DSH_HOME，否则路径解析到 <DSH_HOME>/.dsh/... 与 fixture 分叉（隔离失效）。
if (process.env.DSH_HOME) delete process.env.DSH_HOME;
process.env.DSH_PROFILE = PROFILE_NAME;
fs.mkdirSync(PROFILE_DIR, { recursive: true });
const writeFixture = (providers) => fs.writeFileSync(path.join(PROFILE_DIR, 'cordis.patch.yml'), [
  '- id: agent-default-model',
  '  config:',
  '    provider: zai-coding-cn',
  '    model: glm-5.3',
  '- id: subagent-model-selection-settings',
  '  name: "@deepseek-ai/dsh-tool-subagent/model-selection-settings"',
  '  config:',
  '    enabled: true',
  '    allowedModels:',
  ...providers.flatMap((p) => [`      - provider: ${p.provider}`, `        model: ${p.model}`]),
  '',
].join('\n'), 'utf8');
writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);

const HOME_FILES = ['.dsh_rule_hook_state.json', '.dsh_api_master_registry.json', '.dsh_api_master_limits.json'];
const backups = new Map(HOME_FILES.map((f) => {
  const p = path.join(os.homedir(), f);
  return [p, fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null];
}));

// ===== dev 副本改造③：实现模块动态导入（默认 dev 副本 ../index.mjs；API_MASTER_IMPL 存在则导入它）=====
const IMPL_ENV = process.env.API_MASTER_IMPL;
const IMPL_SPECIFIER = (typeof IMPL_ENV === 'string' && IMPL_ENV.trim() !== '')
  ? (IMPL_ENV.trim().startsWith('file:') ? IMPL_ENV.trim() : pathToFileURL(path.resolve(IMPL_ENV.trim())).href)
  : new URL('../../lib/adapter/hook-core.mjs', import.meta.url).href; // 本仓库默认实现副本 src/hook-core.mjs
const h = await import(IMPL_SPECIFIER);


// 注意：所有用例必须注入临时 ledgerFile（opts.ledgerFile = LEDGER_TMP），禁止写生产 state/evidence/api-master.jsonl。
const LEDGER_TMP = path.join(os.tmpdir(), `api-master-test-ledger-${process.pid}.jsonl`);
fs.rmSync(LEDGER_TMP, { force: true });

const okChunk = { type: 'token' };
const stopChunk = { type: 'finish', reason: { kind: 'stop' } };
const iterOf = (chunks) => (async function* g() { yield* chunks; })();
let logs = [];
test.beforeEach(() => { logs = []; console.log = (...a) => logs.push(a.join(' ')); });
test.afterEach(() => { console.log = console.log; });
const rtSub = (sid) => ({ ctx: { get: (n) => (n === 'sessions' ? { list: () => [{ id: sid, header: { origin: 'subagent', delegationDepth: 1 } }] } : undefined) } });

test('L1 注册表: registerApi 无则增（available 默认 false）、有则不动；登记持久化', () => {
  h.saveRegistry([]);
  const apis = h.loadRegistry();
  assert.equal(h.registerApi(apis, { provider: 'x', model: 'y' }), true);
  assert.deepEqual(apis, [{ provider: 'x', model: 'y', available: false }]);
  assert.equal(h.registerApi(apis, { provider: 'x', model: 'y' }), false, '重复不增不动');
  assert.equal(apis.length, 1);
  h.saveRegistry(apis);
  assert.deepEqual(h.loadRegistry(), [{ provider: 'x', model: 'y', available: false }], '持久化');
});

test('L1 维护四步: 全置 false → 主对话 API 置 true → 设置允许项置 true → 返回队列', () => {
  h.writeState({ mainApi: { provider: 'fake-beta', model: 'm2' } });
  h.saveRegistry([{ provider: 'fake-alpha', model: 'm1', available: true }, { provider: 'stale', model: 'old', available: true }, { provider: 'fake-beta', model: 'm2', available: false }]);
  const q = h.maintainQueue();
  const byKey = Object.fromEntries(q.map((e) => [h.keyOf(e), e.available]));
  assert.equal(byKey['stale::old'], false, '一步：历史项全部置 false');
  assert.equal(byKey['fake-beta::m2'], true, '二步：主对话 API 置 true');
  assert.equal(byKey['fake-alpha::m1'], true, '三步：设置允许项置 true');
  assert.equal(q.length, 3, '四步：返回全量注册表');
});

test('L1 流经观察: registerObserved 登记（不判可用性），越策 API 恒 false 被队列跳过', () => {
  h.saveRegistry([]);
  h.registerObserved({ provider: 'stranger', model: 's1' });
  const q = h.maintainQueue(); // 无主对话、允许清单为 fake-alpha/beta
  const stranger = q.find((e) => h.keyOf(e) === 'stranger::s1');
  assert.ok(stranger, '已登记进注册表');
  assert.equal(stranger.available, false, '不判可用性恒 false');
  h.registerObserved({ provider: 'stranger', model: 's1' });
  assert.equal(h.loadRegistry().filter((e) => h.keyOf(e) === 'stranger::s1').length, 1, '重复观察不重复登记');
});

test('L1 上限: STATIC_LIMITS 种子 + learnFromError 三形态学习与持久化、无数字学不到', () => {
  h.saveRegistry([]);
  assert.deepEqual(h.limitOf({ provider: 'zai-coding-cn', model: 'glm-5.3' }), { maxTokens: 131072 }, '静态种子');
  assert.equal(h.limitOf({ provider: 'fake-alpha', model: 'm1' }), null);
  // 文档化形态（v2 注释口径）
  assert.equal(h.learnFromError({ provider: 'fake-alpha', model: 'm1' }, new Error('429 max_tokens 限制[1,131072]')), true, '形态②中文区间');
  assert.deepEqual(h.limitOf({ provider: 'fake-alpha', model: 'm1' }), { maxTokens: 131072 }, '学习并持久化');
  assert.equal(h.learnFromError({ provider: 'fake-alpha', model: 'm1' }, new Error('max_tokens must be <= 65536')), true, '形态①');
  assert.equal(h.learnFromError({ provider: 'fake-alpha', model: 'm1' }, new Error('limit [1, 999999]')), true, '形态③英文区间');
  assert.equal(h.learnFromError({ provider: 'fake-alpha', model: 'm1' }, new Error('boom 无数字')), false, '抠不出数字学不到');
  // 真机 zai 实测文案（architect 事故样本）：v4 正则命中并学到 131072
  assert.equal(h.learnFromError({ provider: 'shape-probe', model: 'p' }, new Error('400: {"code":"1210","message":"max_tokens参数非法：限制数值范围[1,131072]"}')), true, '真机文案形态 v4 可学');
  assert.deepEqual(h.limitOf({ provider: 'shape-probe', model: 'p' }), { maxTokens: 131072 }, '真机文案学得 131072');
  assert.equal(h.getLimits()['zai-coding-cn::glm-5.3'].maxTokens, 131072, '种子仍在');
});

test('L1 adaptForApi: 切换 provider/model + maxTokens 按上限收敛（种子/自学习/无上限各态）', () => {
  h.saveRegistry([]);
  const p1 = h.adaptForApi({ provider: 'out', model: 'x', maxTokens: 256000, sessionId: 's' }, { provider: 'zai-coding-cn', model: 'glm-5.3' });
  assert.equal(p1.provider, 'zai-coding-cn');
  assert.equal(p1.model, 'glm-5.3');
  assert.equal(p1.maxTokens, 131072, '静态种子收敛');
  assert.equal(p1.sessionId, 's', '其余字段保留');
  const p2 = h.adaptForApi({ provider: 'out', model: 'x', maxTokens: 1000 }, { provider: 'zai-coding-cn', model: 'glm-5.3' });
  assert.equal(p2.maxTokens, 1000, '低于上限不动');
  const p3 = h.adaptForApi({ provider: 'out', model: 'x' }, { provider: 'zai-coding-cn', model: 'glm-5.3' });
  assert.equal(p3.maxTokens, undefined, '无 maxTokens 不造值');
});

test('L1b reasoningEffort 收敛（设计决定（2026-11-20））: bedrock 目标删除字段、zai 保留、原 payload 不变、缓存其他条目不受影响', () => {
  h.saveRegistry([]);
  const bedrock = { provider: 'amazon-bedrock', model: 'amazon.nova-2-lite-v1:0' };
  const zai = { provider: 'zai-coding-cn', model: 'glm-5.3' };
  const origin = { provider: 'out', model: 'x', reasoningEffort: 'max', sessionId: 's' };
  const sent = h.adaptForApi(origin, bedrock);
  assert.equal(sent.reasoningEffort, undefined, 'bedrock 不支持任何档位 → 发送拷贝无该字段');
  assert.equal(sent.provider, 'amazon-bedrock');
  assert.equal(origin.reasoningEffort, 'max', '原 payload 不被改');
  const kept = h.adaptForApi(origin, zai);
  assert.equal(kept.reasoningEffort, 'max', 'zai 不在表内 → 字段保留');
  // 缓存语义确认：content 缓存每 API 一份 adaptForApi 返回的独立拷贝，bedrock 拷贝删除字段不影响 zai 拷贝
  assert.notEqual(sent, kept);
  assert.equal(kept.reasoningEffort, 'max', '缓存内其他 API 条目不受 bedrock 处理影响');
  const noEffort = h.adaptForApi({ provider: 'out', model: 'x' }, bedrock);
  assert.equal(noEffort.reasoningEffort, undefined, '本就无字段时无操作');
});

test('L2 confirmSend: 成功档回放不丢块；空流/首块超时/next 抛错失败；无流降级直通', async () => {
  const seen = [];
  const next = async (p) => { seen.push(p.provider); return iterOf([okChunk, { type: 'x' }, stopChunk]); };
  const r = await h.confirmSend({ provider: 't' }, next, 1000);
  assert.equal(r.ok, true);
  assert.deepEqual(seen, ['t'], '发送的即传入的已适配载荷');
  const out = [];
  for await (const c of r.result) out.push(c);
  assert.deepEqual(out, [okChunk, { type: 'x' }, stopChunk]);
  const empty = await h.confirmSend({}, async () => iterOf([]), 1000);
  assert.equal(empty.ok, false);
  assert.equal(empty.err.code, 'EMPTY_RESPONSE');
  assert.equal(empty.err.message, 'empty-stream');
  const neverFirst = { [Symbol.asyncIterator]() { return { next: () => new Promise(() => {}) }; } };
  const timeout = await h.confirmSend({}, async () => neverFirst, 20, { ledgerFile: LEDGER_TMP, streamRetries: 0 });
  assert.equal(timeout.ok, false);
  assert.equal(timeout.err.code, 'TIMEOUT');
  assert.match(timeout.err.message, /没有任何块到达/);
  const thrown = await h.confirmSend({}, async () => { throw new Error('no such provider'); }, 1000);
  assert.equal(thrown.ok, false);
  const plain = await h.confirmSend({}, async () => ({ any: 'value' }), 1000);
  assert.equal(plain.ok, true, '无流降级直通');
  assert.deepEqual(plain.result, { any: 'value' });
});

test('L3 intercept: 队内（available 命中）直透原样 payload，零打印', async () => {
  h.saveRegistry([]);
  h.writeState({ mainApi: { provider: 'fake-alpha', model: 'm1' } });
  const seen = [];
  const next = async (p) => { seen.push(p); return iterOf([okChunk, stopChunk]); };
  const res = await h.intercept({ provider: 'fake-alpha', model: 'm1', sessionId: 'sub-1' }, next, rtSub('sub-1'));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].provider, 'fake-alpha', '未改写');
  const out = [];
  for await (const c of res) out.push(c);
  assert.equal(out[out.length - 1].reason.kind, 'stop');
  assert.equal(logs.length, 0);
});

test('L3 按队轮询（v4.15 改直调口径）: handleDisallowed 按队轮询 available 项，adaptForApi 改写、切换打印、false 项跳过不生成', async () => {
  h.saveRegistry([{ provider: 'dead-one', model: 'd1', available: false }]); // 恒 false 项应被跳过
  h.writeState({ mainApi: null });
  const sent = [];
  const next = async (p) => {
    sent.push(p.provider);
    if (p.provider === 'fake-beta') return iterOf([okChunk, stopChunk]);
    throw new Error('no such provider');
  };
  // v4.15：intercept 层请求 provider 恒为建队首选正源（恒入列），原「队外」场景改为 handleDisallowed
  // 直调（reqCtx 缺省 → 两级正源无请求在场 → state 空 → 队列＝允许清单），保留「按队轮询」判据本体。
  const res = await h.handleDisallowed({ provider: 'ghost-out', model: 'x', sessionId: 'sub-1', maxTokens: 999999 }, next, null, null, { sleepMs: 5, firstChunkTimeoutMs: 500, ledgerFile: LEDGER_TMP });
  assert.deepEqual(sent, ['fake-alpha', 'fake-beta'], '只试 available 项且按队序；dead-one 未被生成发送');
  const out = [];
  for await (const c of res) out.push(c);
  assert.equal(out[out.length - 1].reason.kind, 'stop');
  assert.ok(logs.some((l) => l.includes('已切换 API → fake-beta / m2') && l.includes('原 ghost-out / x')), '切换打印');
});

test('L3 处理过程: 内容缓存复用（同 API 二轮不重适配）＋学得新上限清缓存重生成＋每轮状态打印', async () => {
  h.saveRegistry([]);
  h.writeState({ mainApi: { provider: 'fake-alpha', model: 'm1' } });
  let adaptCalls = 0;
  const origAdapt = h.adaptForApi;
  // 通过行为观察缓存：fake-alpha 第一轮以 maxTokens 未收敛形态发送失败并学到上限 → 缓存清 → 第二轮重适配收敛后成功
  const sent = [];
  const next = async (p) => {
    sent.push(`${p.provider}:${p.maxTokens}`);
    if (p.provider === 'fake-alpha' && p.maxTokens === 131072) return iterOf([okChunk, stopChunk]); // 收敛后成功
    throw new Error('429 max_tokens 限制[1,131072]'); // 文档化形态（可学习）
  };
  void adaptCalls; void origAdapt;
  const res = await h.handleDisallowed({ provider: 'out', model: 'x', sessionId: 'sub-1', maxTokens: 256000 }, next, null, null, { sleepMs: 5, firstChunkTimeoutMs: 500, ledgerFile: LEDGER_TMP });
  const out = [];
  for await (const c of res) out.push(c);
  assert.equal(out[out.length - 1].reason.kind, 'stop');
  assert.deepEqual(sent, ['fake-alpha:256000', 'fake-beta:256000', 'fake-alpha:131072'], '首轮未收敛失败→学上限清缓存→次轮同 API 以收敛值重生成成功');
  assert.ok(h.limitOf({ provider: 'fake-alpha', model: 'm1' }), '上限已学习持久化');
  assert.ok(logs.some((l) => l.includes('所有 API 路径均不可用')&&l.includes('可用 2 项（mainAPI＋允许清单）/ 共 2 项（历史登记）')), '每轮状态打印（v4.16 ③：直调无 reqCtx→子代理侧口径）');
  assert.ok(logs.some((l) => l.includes('已切换 API → fake-alpha / m1')), '成功切换打印');
});

test('C 模拟对话流程: 首轮假队全失败（学上限清缓存）→ 次轮维护注入真实 API 成功，false 项跳过', async () => {
  writeFixture([{ provider: 'c-alpha', model: 'm1' }, { provider: 'c-beta', model: 'm2' }]);
  h.saveRegistry([{ provider: 'dead-one', model: 'd1', available: false }]);
  h.writeState({ mainApi: { provider: 'c-alpha', model: 'm1' } });
  const calls = [];
  const limitErr = () => new Error('400: {"code":"1210","message":"max_tokens参数非法：限制数值范围[1,131072]"}');
  const next = async (p) => {
    calls.push(`${p.provider}:${p.maxTokens}`);
    if (p.provider === 'opencode-go') return iterOf([okChunk, stopChunk]);
    if (p.provider === 'c-beta') { // 首轮最后一个假项失败时改写「下一轮维护输入」：真 API 入队
      writeFixture([
        { provider: 'c-alpha', model: 'm1' }, { provider: 'c-beta', model: 'm2' },
        { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
      ]);
    }
    throw limitErr();
  };
  const ledger = path.join(os.tmpdir(), `api-master-c-${process.pid}-${Date.now()}.jsonl`);
  fs.rmSync(ledger, { force: true });
  const res = await h.handleDisallowed({ provider: 'out', model: 'x', sessionId: 'sub-1', maxTokens: 256000 }, next, null, null, { sleepMs: 5, firstChunkTimeoutMs: 500, ledgerFile: ledger });
  const out = [];
  for await (const c of res) out.push(c);
  assert.deepEqual(out, [okChunk, stopChunk], 'C4 回放流首块不丢不重');
  assert.deepEqual(calls, ['c-alpha:256000', 'c-beta:256000', 'c-alpha:131072', 'c-beta:131072', 'opencode-go:256000'], 'C1/C2/C3/C6 尝试序列与总次数');
  assert.deepEqual(h.limitOf({ provider: 'c-alpha', model: 'm1' }), { maxTokens: 131072 }, 'C2 真机文案学得上限');
  assert.ok(logs.some((l) => l.includes('已切换 API → opencode-go / deepseek-v4.1-flash')), 'C3 切换打印');
  assert.ok(!logs.some((l) => l.includes('dead-one')), 'C3 false 项跳过不生成');
  assert.ok(!fs.existsSync(ledger) || !fs.readFileSync(ledger, 'utf8').includes('"event":"give-up"'), '成功路径不落放弃台账');
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
});

test('L4 无限循环: 不设轮数上限，连续多轮不抛错，abort 受控收尾并落 aborted 台账', async () => {
  writeFixture([{ provider: 'ghost-a', model: 'g1' }, { provider: 'ghost-b', model: 'g2' }]);
  h.saveRegistry([]);
  h.writeState({ mainApi: null });
  const ledger = path.join(os.tmpdir(), `api-master-loop-${process.pid}-${Date.now()}.jsonl`);
  fs.rmSync(ledger, { force: true });
  const seen = [];
  const next = async (p) => { seen.push(p.provider); throw new Error(`no such provider ${p.provider}`); };
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 40);
  let settled = null;
  await h.handleDisallowed({ provider: 'real-req', model: 'r', sessionId: 'sub-1' }, next, null, ac.signal, { sleepMs: 5, firstChunkTimeoutMs: 100, ledgerFile: ledger })
    .then(() => { settled = 'resolved'; }, (e) => { settled = `rejected:${e.message}`; });
  assert.equal(settled, 'resolved', 'v4.17：abort 放行不再抛——本例 next 对原 payload 抛错 → abortExit 回落 undefined＝钩子放弃（宿主注入点自然回落原生派发），循环照常终止');
  assert.ok(seen.length >= 4, `连续多轮不抛错（实际尝试 ${seen.length} 次）`);
  const loopSeen = seen.slice(0, -1);
  assert.ok(loopSeen.every((p) => p === 'ghost-a' || p === 'ghost-b'), '重试尝试全部发给假队列成员');
  assert.equal(seen[seen.length - 1], 'real-req', 'v4.17：末次调用＝原请求 payload 的原生放行（abortExit→next(payload)；该调用抛错→回落 undefined＝钩子放弃）');
  assert.ok(!logs.some((l) => l.includes('已切换')), '从未成功，无切换打印');
  const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.event === 'aborted');
  assert.equal(rows.length, 1, 'abort 台账恰一行');
  assert.equal(rows[0].event, 'aborted');
  assert.ok(rows[0].rounds >= 2, '轮次入账');
  assert.ok(!rows.some((r) => r.event === 'give-up'), '不再有 give-up 行');
  fs.rmSync(ledger, { force: true });
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
});

test('B1 dev 开关: DEV=1 时 sleep 走 10 秒档，生产走 5 分钟档，显式注入优先', () => {
  const prev = process.env.API_MASTER_DEV;
  try {
    process.env.API_MASTER_DEV = '1';
    assert.equal(h.isDev(), true);
    assert.equal(h.sleepMsOf({}), 10000, 'dev 10 秒档');
    assert.equal(h.sleepMsOf({ sleepMs: 7 }), 7, '显式注入优先（捕获参数断言）');
    delete process.env.API_MASTER_DEV;
    assert.equal(h.isDev(), false);
    assert.equal(h.sleepMsOf({}), 300000, '生产 5 分钟档（用户亲定 2026-11-21：LOOP_WAIT_MS，任何测试不得改默认值）');
  } finally {
    if (prev === undefined) delete process.env.API_MASTER_DEV; else process.env.API_MASTER_DEV = prev;
  }
});

test('B2 dev 逐条打印: 六类埋点齐全（入口/登记/维护四步/每项处理/每项结果/本轮完毕）', async () => {
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
  h.saveRegistry([{ provider: 'dead-one', model: 'd1', available: true }]);
  h.writeState({ mainApi: { provider: 'fake-alpha', model: 'm1' } });
  const prev = process.env.API_MASTER_DEV;
  process.env.API_MASTER_DEV = '1';
  let alphaCalls = 0;
  const next = async (p) => {
    if (p.provider === 'fake-alpha') { alphaCalls += 1; if (alphaCalls === 1) throw new Error('boom round1'); return iterOf([okChunk, stopChunk]); }
    throw new Error('boom beta');
  };
  let res;
  try {
    res = await h.intercept({ provider: 'ghost-out', model: 'x', sessionId: 'sub-1' }, next, rtSub('sub-1'), null, { sleepMs: 5, firstChunkTimeoutMs: 200, ledgerFile: LEDGER_TMP, preLoopDelayMs: 0 });
  } finally {
    if (prev === undefined) delete process.env.API_MASTER_DEV; else process.env.API_MASTER_DEV = prev;
  }
  const out = [];
  for await (const c of res) out.push(c);
  assert.ok(out.length > 0, '成功回放有块');
  const has = (s) => logs.some((l) => l.includes(s));
  assert.ok(has('入口 当前请求 API：ghost-out / x'), '入口：当前请求 API');
  assert.ok(has('登记'), '登记：注册表写入');
  assert.ok(has('维护① 全部置 false'), '维护① 全部置 false 数量');
  assert.ok(has('维护② mainAPI 置 true：ghost-out::x'), '维护② mainAPI 置 true 的键（v4.15：首选＝请求 payload，即 ghost-out）');
  assert.ok(has('维护③ 设置允许项置 true：fake-alpha::m1、fake-beta::m2'), '维护③ 设置置 true 的项');
  assert.ok(has('维护④ 返回队列 可用 3 / 共 4 项'), '维护④ 返回时可用/总数（dead-one+ghost-out+fake-alpha+fake-beta 共 4 项；v4.15 ghost-out 首选入列可用 3）');
  assert.ok(has('每项处理 跳过 dead-one::d1：available=false'), '每项处理：false 跳过');
  assert.ok(has('每项处理 尝试 fake-alpha::m1：离线生成'), '每项处理：首次离线生成');
  assert.ok(has('每项处理 尝试 fake-alpha::m1：缓存命中'), '每项处理：次轮缓存命中');
  assert.ok(has('每项结果 fake-alpha::m1：失败 boom round1'), '每项结果：错误摘要');
  assert.ok(has('每项结果 fake-alpha::m1：成功'), '每项结果：成功');
  assert.ok(has('本轮完毕 第 1 轮：可用 3 / 共 4 项'), '本轮完毕：可用/总数（v4.15：ghost-out 入列可用 3）');
});

test('B3 生产模式零 devlog: 未设 DEV 时无 [api-master:dev] 行，生产打印照常', async () => {
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
  h.saveRegistry([]);
  h.writeState({ mainApi: { provider: 'fake-alpha', model: 'm1' } });
  const prev = process.env.API_MASTER_DEV;
  delete process.env.API_MASTER_DEV;
  const next = async (p) => {
    if (p.provider === 'fake-beta') return iterOf([okChunk, stopChunk]);
    throw new Error('boom');
  };
  let res;
  try {
    res = await h.intercept({ provider: 'ghost-out', model: 'x', sessionId: 'sub-1' }, next, rtSub('sub-1'), null, { sleepMs: 5, firstChunkTimeoutMs: 200, ledgerFile: LEDGER_TMP, preLoopDelayMs: 0 });
  } finally {
    if (prev !== undefined) process.env.API_MASTER_DEV = prev;
  }
  const out = [];
  for await (const c of res) out.push(c);
  assert.ok(out.length > 0, '成功回放有块');
  assert.equal(logs.some((l) => l.includes('[api-master:dev]')), false, '生产零 devlog 输出');
  assert.ok(logs.some((l) => l.includes('已切换 API → fake-beta / m2')), '生产切换打印照常');
});

test('D1 身份解析五路: 主对话/队友/子代理/auto-review/注册表不可用', () => {
  const rtLead = { ctx: { get: (n) => (n === 'sessions' ? { list: () => [{ id: 's-main', header: { id: 's-main', isSeeded: false } }] } : undefined) } };
  assert.deepEqual(h.resolveIdentity({ sessionId: 's-main' }, rtLead), { kind: 'lead', name: '', sessionId: 's-main', depth: 0, agentPreset: null, source: 'sessions' }, '主对话（合并新增字段 agentPreset：会话头无 preset 时为 null）');

  const rtTeammate = { ctx: { get: (n) => {
    if (n === 'agents') return { get: (id) => ({ id }) };
    if (n === 'agentTeams') return { tryMembership: () => ({ role: 'teammate', name: 'architect' }) };
    if (n === 'sessions') return { list: () => [{ id: 's-sub', header: { id: 's-sub', origin: 'subagent', delegationDepth: 1 } }] };
    return undefined;
  } } };
  assert.deepEqual(h.resolveIdentity({ sessionId: 's-sub' }, rtTeammate), { kind: 'teammate', name: 'architect', sessionId: 's-sub', depth: 1, agentPreset: null, source: 'sessions' }, '队友（席位名来自 tryMembership）');

  const rtSub = { ctx: { get: (n) => (n === 'sessions' ? { list: () => [{ id: 's-sub2', header: { id: 's-sub2', origin: 'subagent', delegationDepth: 2 } }] } : undefined) } };
  assert.deepEqual(h.resolveIdentity({ sessionId: 's-sub2' }, rtSub), { kind: 'subagent', name: '', sessionId: 's-sub2', depth: 2, agentPreset: null, source: 'sessions' }, '子代理');
  // 合并新增（设计决定 2）：会话头带 agentPreset 时读入 identity.agentPreset（任务类型映射输入）
  const rtPreset = { ctx: { get: (n) => (n === 'sessions' ? { list: () => [{ id: 's-p', header: { id: 's-p', agentPreset: 'reviewer' } }] } : undefined) } };
  assert.equal(h.resolveIdentity({ sessionId: 's-p' }, rtPreset).agentPreset, 'reviewer', 'agentPreset 从 session.header 读入');

  assert.deepEqual(h.resolveIdentity({ sessionId: 's-a', purpose: 'auto-review' }, null), { kind: 'auto-review', name: '', sessionId: 's-a', depth: 0, source: 'payload' }, 'auto-review（不依赖注册表）');

  assert.deepEqual(h.resolveIdentity({ sessionId: 's-u' }, {}), { kind: 'unknown', name: '', sessionId: 's-u', depth: 0, source: 'fallback' }, '注册表不可用 → unknown');
  assert.deepEqual(h.resolveIdentity({}, null), { kind: 'unknown', name: '', sessionId: '', depth: 0, source: 'fallback' }, '无可读身份 → unknown');
  const rtBoom = { ctx: { get: () => { throw new Error('boom'); } } };
  assert.equal(h.resolveIdentity({ sessionId: 's-b' }, rtBoom).kind, 'unknown', '注册表抛错也不抛');
  // v4.19 ⑥（依据 REQUEST_IDENTITY_AVAILABILITY §4.2 实测退化）：无 sessionId / 会话查无 不得判 lead
  assert.deepEqual(h.resolveIdentity({}, rtLead), { kind: 'unknown', name: '', sessionId: '', depth: 0, source: 'fallback' }, '无 sessionId → unknown（v4.19 ⑥：不得判 lead）');
  assert.deepEqual(h.resolveIdentity({ sessionId: 's-ghost' }, rtLead), { kind: 'unknown', name: '', sessionId: 's-ghost', depth: 0, source: 'fallback' }, '会话查无 → unknown（v4.19 ⑥：不得判 lead）');
  assert.equal(h.isMainDialogueRequest({ sessionId: 's-main' }, rtLead), true, 'leader 会话 → 主对话');
  assert.equal(h.isMainDialogueRequest({ sessionId: 's-ghost' }, rtLead), false, '会话查无 → 非主对话（v4.19 ⑥）');
  assert.equal(h.isMainDialogueRequest({}, rtLead), false, '无 sessionId → 非主对话（v4.19 ⑥）');
  assert.equal(h.isMainDialogueRequest({ sessionId: 's-main', purpose: 'compaction' }, rtLead), false, '辅助/后台请求 → 非主对话（v4.19 ②）');
});

test('D2 身份只解析一次: 队外多轮循环内不重复解析（tryMembership 计数桩）', async () => {
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
  h.saveRegistry([]);
  h.writeState({ mainApi: { provider: 'fake-alpha', model: 'm1' } });
  let calls = 0;
  const rt = { ctx: { get: (n) => {
    if (n === 'agents') return { get: (id) => ({ id }) };
    if (n === 'agentTeams') return { tryMembership: () => { calls += 1; return { role: 'teammate', name: 'counter' }; } };
    if (n === 'sessions') return { list: () => [{ id: 'ghost-out', header: { id: 'ghost-out', origin: 'subagent', delegationDepth: 1 } }] };
    return undefined;
  } } };
  let betaCalls = 0;
  const next = async (p) => {
    if (p.provider === 'fake-beta') { betaCalls += 1; if (betaCalls === 1) throw new Error('boom round1'); return iterOf([okChunk, stopChunk]); }
    throw new Error('boom alpha');
  };
  const res = await h.intercept({ provider: 'ghost-out', model: 'x', sessionId: 'ghost-out' }, next, rt, null, { sleepMs: 5, firstChunkTimeoutMs: 200, ledgerFile: LEDGER_TMP, preLoopDelayMs: 0 });
  const out = [];
  for await (const c of res) out.push(c);
  assert.ok(out.length > 0, '最终成功');
  // v4.20（设计决定（2026-11-22） A）：子代理建队要实时读 leader 分槽，故每请求多一次「leader 会话 id 解析」——
  // ①resolveIdentity 判 teammate 身份（第 1 次 tryMembership）；②resolveLeaderSessionId 解析 leader root
  // （第 2 次 tryMembership，结果缓存在 reqCtx.leaderId）。v3.2「身份只解析一次」的口径不变：结果仍不随
  // 轮次/分段等待增长，两轮循环后总数仍是 2（若每轮重解析会是 4 次以上）。
  assert.equal(calls, 2, `身份解析 1 次＋leader 解析 1 次（实际 ${calls} 次；两轮循环未重复解析）`);
});

test('E1 队内失败进循环后成功: 任何失败都不直接抛，也不落放弃台账', async () => {
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
  h.saveRegistry([]);
  h.writeState({ mainApi: { provider: 'fake-alpha', model: 'm1' } });
  const ledger = path.join(os.tmpdir(), `api-master-e1-${process.pid}-${Date.now()}.jsonl`);
  fs.rmSync(ledger, { force: true });
  let alphaCalls = 0;
  const next = async (p) => {
    if (p.provider === 'fake-alpha') { alphaCalls += 1; if (alphaCalls === 1) throw new Error('429 已达到 5 小时的使用上限，限额将在 2099-11-20 22:15:12 重置'); return iterOf([okChunk, stopChunk]); }
    throw new Error('no such provider');
  };
  const res = await h.intercept({ provider: 'fake-alpha', model: 'm1', sessionId: 's1' }, next, rtSub('s1'), null, { sleepMs: 5, firstChunkTimeoutMs: 200, ledgerFile: ledger, preLoopDelayMs: 0 });
  const out = [];
  for await (const c of res) out.push(c);
  assert.deepEqual(out, [okChunk, stopChunk], '重试后返回回放流');
  assert.equal(alphaCalls, 2, '队内首发 1 次 + 五次机会内重试 1 次');
  assert.equal(fs.existsSync(ledger), false, '成功不落放弃台账');
  assert.ok(!logs.some((l) => l.startsWith('[api-master] 请求失败，进入重试：')), '五次机会内成功，未进循环');
});

test('E2 轮次打印递增: 每轮一行且 K 逐一累加（abort 收尾）', async () => {
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
  h.saveRegistry([]);
  h.writeState({ mainApi: { provider: 'fake-alpha', model: 'm1' } });
  const next = async () => { throw new Error('no such provider'); };
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 30);
  await h.handleDisallowed({ provider: 'fake-alpha', model: 'm1', sessionId: 's1' }, next, null, ac.signal, { sleepMs: 5, firstChunkTimeoutMs: 100, ledgerFile: LEDGER_TMP }).catch(() => {});
  const roundLines = logs.filter((l) => l.includes('所有 API 路径均不可用'));
  assert.ok(roundLines.length >= 2, `多轮都有打印（实际 ${roundLines.length} 行）`);
  const ks = roundLines.map((l) => Number((l.match(/第 (\d+) 轮/) || [])[1]));
  assert.ok(ks.every((k) => Number.isInteger(k)), '每行都带轮次号');
  for (let i = 1; i < ks.length; i += 1) assert.equal(ks[i], ks[i - 1] + 1, '轮次逐一递增');
  assert.equal(ks[0], 1, '从第 1 轮起');
  assert.ok(roundLines[0].includes('等待') && roundLines[0].includes('可用 2 项（mainAPI＋允许清单）/ 共 2 项（历史登记）'), '文案含等待与可用/总数（v4.16 ③口径）');
});

test('E3 进循环前打印: 队内与队外各恰一行原始失败', async () => {
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
  h.saveRegistry([]);
  h.writeState({ mainApi: { provider: 'fake-alpha', model: 'm1' } });
  const next = async () => { throw new Error('no such provider'); };
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 250); // v4.14：abort 只作终止手段；放宽到五次机会（约 50ms）跑完之后，不短路「进循环前打印」断言
  await h.intercept({ provider: 'fake-alpha', model: 'm1', sessionId: 's1' }, next, rtSub('s1'), ac.signal, { sleepMs: 5, ledgerFile: LEDGER_TMP, preLoopDelayMs: 0 }).catch(() => {});
  const enters = logs.filter((l) => l.startsWith('[api-master] 请求失败，进入重试：'));
  assert.equal(enters.length, 1, '队内：进循环前恰一行');
  assert.ok(enters[0].includes('fake-alpha / m1') && enters[0].includes('no such provider'), '队内：原始失败信息');
  logs.length = 0;
  const ac2 = new AbortController();
  setTimeout(() => ac2.abort(), 250);
  await h.intercept({ provider: 'ghost-out', model: 'x', sessionId: 's1' }, next, rtSub('s1'), ac2.signal, { sleepMs: 5, ledgerFile: LEDGER_TMP, preLoopDelayMs: 0 }).catch(() => {});
  const enters2 = logs.filter((l) => l.startsWith('[api-master] 请求失败，进入重试：'));
  assert.equal(enters2.length, 1, '非 state-main 请求（v4.15 改判据）：进循环前恰一行');
  assert.ok(enters2[0].includes('ghost-out / x') && enters2[0].includes('no such provider'), '打印原始失败信息');
  assert.ok(!enters2[0].includes('队外'), 'v4.15 起请求 provider 为建队首选正源恒入列，不再有「队外」形态');
});

test('E4 parseResetAt: 中文全日期 / resetAt ISO / 中文时分秒 三形态', () => {
  const target = new Date(Date.now() + 2 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  const dateStr = `${target.getFullYear()}-${p(target.getMonth() + 1)}-${p(target.getDate())}`;
  const timeStr = `${p(target.getHours())}:${p(target.getMinutes())}:${p(target.getSeconds())}`;
  assert.equal(h.parseResetAt(new Error(`限额将在 ${dateStr} ${timeStr} 重置`)), new Date(`${dateStr}T${timeStr}`).getTime(), '形态①中文全日期');
  const iso = target.toISOString();
  assert.equal(h.parseResetAt(new Error(`{"resetAt":"${iso}"}`)), Date.parse(iso), '形态②resetAt ISO');
  const got = h.parseResetAt(new Error(`限额将在 ${timeStr} 重置`));
  const d = new Date(got);
  assert.equal(`${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`, timeStr, '形态③中文时分秒');
  assert.ok(got > Date.now(), '无日期时取未来钟点');
  assert.equal(h.parseResetAt(new Error('boom 无时间')), null, '抠不出返回 null');
});

test('F1 首块为 finish+error: 判失败并进五次机会，重试后成功', async () => {
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
  h.saveRegistry([]);
  h.writeState({ mainApi: { provider: 'fake-alpha', model: 'm1' } });
  let calls = 0;
  const rateFailure = { code: 'RATE_LIMIT', status: 429, providerRetryAfterMs: 600000, message: 'rate limited' };
  const next = async () => {
    calls += 1;
    if (calls === 1) return iterOf([{ type: 'finish', reason: { kind: 'error', failure: rateFailure } }]);
    return iterOf([{ type: 'block-start', index: 0, blockType: 'text' }, okChunk, stopChunk]);
  };
  const res = await h.intercept({ provider: 'fake-alpha', model: 'm1', sessionId: 's1' }, next, rtSub('s1'), null, { sleepMs: 5, firstChunkTimeoutMs: 200, ledgerFile: LEDGER_TMP, preLoopDelayMs: 0 });
  const out = [];
  for await (const c of res) out.push(c);
  assert.equal(calls, 2, '首块 finish+error 后在同 API 上重试一次即成功');
  assert.equal(out[out.length - 1].reason.kind, 'stop', '最终拿到正常流');
  assert.ok(!logs.some((l) => l.startsWith('[api-master] 请求失败，进入重试：')), '五次机会内已成功，未进循环');
});

test('F2 首块为 finish+stop 或 block-start: 判成功', async () => {
  let calls = 0;
  const next = async () => { calls += 1; return iterOf([{ type: 'finish', reason: { kind: 'stop' } }]); };
  const r0 = await h.confirmSend({ provider: 'p', model: 'm' }, next, 200, { api: { provider: 'p', model: 'm' }, rounds: 1, ledgerFile: LEDGER_TMP });
  assert.equal(r0.ok, true, 'finish+stop 不是失败');
  let calls2 = 0;
  const next2 = async () => { calls2 += 1; return iterOf([{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'text', text: 'hello' }, stopChunk]); };
  const r1 = await h.confirmSend({ provider: 'p', model: 'm' }, next2, 200, { api: { provider: 'p', model: 'm' }, rounds: 1, ledgerFile: LEDGER_TMP });
  assert.equal(r1.ok, true, 'block-start 首块成功');
  assert.equal(calls, 1);
  assert.equal(calls2, 1);
  const out = [];
  for await (const c of r1.result) out.push(c);
  assert.equal(out[1].text, 'hello');
});

test('F3 首块 block-start 后 finish+error（未提交，网络类）: 内部重发，调用方零错误（B-1 设计决定：仅网络类流内重发）', async () => {
  let calls = 0;
  const failure = { code: 'ECONNRESET', message: 'socket hang up' };
  const next = async () => {
    calls += 1;
    if (calls === 1) return iterOf([{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'finish', reason: { kind: 'error', failure } }]);
    return iterOf([{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text: 'ok' }, stopChunk]);
  };
  const r = await h.confirmSend({ provider: 'p', model: 'm' }, next, 200, { api: { provider: 'fake-a', model: 'm1' }, rounds: 1, ledgerFile: LEDGER_TMP, available: 2, total: 2 });
  assert.equal(r.ok, true);
  const out = [];
  for await (const c of r.result) out.push(c);
  assert.equal(calls, 2, '提交前失败 → 内部重发一次');
  assert.deepEqual(out.map((c) => c.type), ['block-start', 'text-delta', 'finish'], '只看到新流的块，零错误');
  assert.ok(!logs.some((l) => l.startsWith('[api-master] 流内失败：')), '未吐错给调用方');
});

test('F4 text-delta 后 finish+error（未提交，网络类）: 内部重发接续，调用方零错误（B-1 设计决定：仅网络类流内重发）', async () => {
  let calls = 0;
  const failure = { code: 'ECONNRESET', message: 'boom' };
  const next = async () => {
    calls += 1;
    if (calls === 1) return iterOf([{ type: 'text-delta', index: 0, text: 'a' }, { type: 'finish', reason: { kind: 'error', failure } }]);
    return iterOf([{ type: 'text-delta', index: 0, text: 'ok' }, stopChunk]);
  };
  const r = await h.confirmSend({ provider: 'p', model: 'm' }, next, 200, { api: { provider: 'p', model: 'm' }, rounds: 2, ledgerFile: LEDGER_TMP, available: 2, total: 2 });
  assert.equal(r.ok, true);
  const out = [];
  for await (const c of r.result) out.push(c);
  assert.equal(calls, 2, 'v4.4：增量不提交 → 失败仍在提交点前 → 内部重发一次');
  assert.deepEqual(out.map((c) => c.type), ['text-delta', 'finish'], '只看到新流的块，零错误');
  assert.ok(!fs.readFileSync(LEDGER_TMP, 'utf8').includes('"event":"stream-error"'), 'stream-error 不再逐条落台账');
});

test('F5 同源判据: dshVerdict 只认 finish.reason.kind', () => {
  assert.equal(h.dshVerdict({ type: 'token', text: '错误码 429 与 1308，限额将在 22:15:12 重置（回复正文）' }).failed, false, '正文含关键字不判错');
  assert.equal(h.dshVerdict({ type: 'text', text: 'usage 429' }).failed, false, 'usage 文本不判错');
  assert.equal(h.dshVerdict({ type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, message: 'x' } } }).failed, true, 'finish+error 判错');
  assert.equal(h.dshVerdict({ type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'x' } } }).failed, true, 'finish+aborted 判错');
  assert.equal(h.dshVerdict({ type: 'finish', reason: { kind: 'stop' } }).failed, false, 'finish+stop 不判错');
  assert.equal(h.dshVerdict({ type: 'error', error: { code: 1308 } }).failed, false, '非 finish 块一律不判错');
});

test('F6 providerRetryAfterMs 生效: nextAttemptAt ≈ now + 该值', () => {
  const failure = { code: 'RATE_LIMIT', status: 429, providerRetryAfterMs: 600000, message: 'rate limited' };
  assert.equal(h.parseResetAt(failure, 1000), 601000, '毫秒数直接用作等待');
  assert.equal(h.isRateLimit(failure), true, '限流标注读 code/status');
  assert.equal(h.isRateLimit({ code: 'AUTH', status: 401 }), false, '非 429 不标注');
  assert.equal(h.parseResetAt({ code: 'SERVER', status: 500, message: 'boom 无时间' }, 1000), null, '无时间文案返回 null');
});

test('G1 首次尝试五次机会: 前四次失败第五次成功，不换 API、不进循环', async () => {
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
  h.saveRegistry([]);
  h.writeState({ mainApi: { provider: 'fake-alpha', model: 'm1' } });
  let calls = 0;
  const seen = [];
  const next = async (p) => { calls += 1; seen.push(p.provider); if (calls < 5) throw new Error(`boom${calls}`); return iterOf([okChunk, stopChunk]); };
  const res = await h.intercept({ provider: 'fake-alpha', model: 'm1', sessionId: 's1' }, next, rtSub('s1'), null, { sleepMs: 5, firstChunkTimeoutMs: 200, ledgerFile: LEDGER_TMP, preLoopDelayMs: 0 });
  const out = [];
  for await (const c of res) out.push(c);
  assert.equal(calls, 5, '同一 API 恰被调 5 次');
  assert.ok(seen.every((p) => p === 'fake-alpha'), '未换 API');
  assert.ok(!logs.some((l) => l.startsWith('[api-master] 请求失败，进入重试：')), '未进循环');
  assert.equal(out[out.length - 1].reason.kind, 'stop', '返回回放流');
});

test('G2 五次全失败: 首次尝试恰 5 次、只打印一行且是最后一次错误，随后按队列重试', async () => {
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
  h.saveRegistry([]);
  h.writeState({ mainApi: { provider: 'fake-alpha', model: 'm1' } });
  let calls = 0;
  const next = async () => { calls += 1; throw new Error(`err${calls}`); };
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 250); // v4.14：abort 只作终止手段；放宽到五次机会烧完之后，不把 lastErr 换成 ABORTED（断言对象是 err5）
  await h.intercept({ provider: 'fake-alpha', model: 'm1', sessionId: 's1' }, next, rtSub('s1'), ac.signal, { sleepMs: 5, firstChunkTimeoutMs: 100, ledgerFile: LEDGER_TMP, preLoopDelayMs: 0 }).catch(() => {});
  const enters = logs.filter((l) => l.startsWith('[api-master] 请求失败，进入重试：'));
  assert.equal(enters.length, 1, '只打印一行');
  assert.ok(enters[0].includes('err5'), '打印最后一次错误');
  assert.ok(!enters[0].includes('err1'), '不含中间错误');
  assert.ok(calls >= 6, `五次首次尝试 + 循环（实际 ${calls} 次）`);
  assert.equal(h.PRE_LOOP_ATTEMPTS, 5, '常量默认 5');
});

test('G3 preLoopDelayMs=0: 五次尝试不产生真实等待', async () => {
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
  h.saveRegistry([]);
  h.writeState({ mainApi: { provider: 'fake-alpha', model: 'm1' } });
  let calls = 0;
  const next = async () => { calls += 1; throw new Error('boom'); };
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 250); // v4.14：abort 只作终止手段；放宽到五次机会烧完之后（断言对象是「吃满五次且无真实等待」）
  const t0 = Date.now();
  await h.intercept({ provider: 'fake-alpha', model: 'm1', sessionId: 's1' }, next, rtSub('s1'), ac.signal, { sleepMs: 5, firstChunkTimeoutMs: 100, ledgerFile: LEDGER_TMP, preLoopDelayMs: 0 }).catch(() => {});
  assert.ok(Date.now() - t0 < 500, '未发生 1+2+3+4 秒真实等待');
  assert.ok(calls >= 5, `至少吃满五次（实际 ${calls}）`);
});

test('G4 请求 provider 恒入列（v4.15 改判据）: 原队外场景现走队内五次机会，只打一行原始失败原因', async () => {
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
  h.saveRegistry([]);
  h.writeState({ mainApi: { provider: 'fake-alpha', model: 'm1' } });
  let calls = 0;
  const next = async () => { calls += 1; throw new Error('boom'); };
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 250); // v4.15：ghost-out 已首选入列（队内），放宽到五次机会烧完之后
  await h.intercept({ provider: 'ghost-out', model: 'x', sessionId: 's1' }, next, rtSub('s1'), ac.signal, { sleepMs: 5, firstChunkTimeoutMs: 100, ledgerFile: LEDGER_TMP, preLoopDelayMs: 0 }).catch(() => {});
  const enters = logs.filter((l) => l.startsWith('[api-master] 请求失败，进入重试：'));
  assert.equal(enters.length, 1, '只打印一行');
  assert.ok(!enters[0].includes('队外'), '请求 provider 首选入列（v4.15 两级正源），无队外形态');
  assert.ok(enters[0].includes('ghost-out / x') && enters[0].includes('boom'), '打印五次机会最后一次原始错误');
  assert.equal(logs.filter((l) => l.includes('首次尝试')).length, 0, '生产模式无五次机会 devlog');
  assert.ok(calls >= 5, `先吃满队内五次机会再进循环（实际 ${calls} 次）`);
});

test('F7 reasoning-delta 若干后 finish+error（未提交，网络类）: 重发成功（B-1 设计决定：仅网络类流内重发）', async () => {
  let calls = 0;
  const failure = { code: 'ETIMEDOUT', message: 'later' };
  const next = async () => {
    calls += 1;
    if (calls === 1) return iterOf([{ type: 'reasoning-delta', index: 0, text: 'think1' }, { type: 'reasoning-delta', index: 0, text: 'think2' }, { type: 'finish', reason: { kind: 'error', failure } }]);
    return iterOf([{ type: 'text-delta', index: 0, text: 'ok' }, stopChunk]);
  };
  const r = await h.confirmSend({ provider: 'p', model: 'm' }, next, 200, { api: { provider: 'p', model: 'm' }, rounds: 1, ledgerFile: LEDGER_TMP });
  assert.equal(r.ok, true);
  const out = [];
  for await (const c of r.result) out.push(c);
  assert.equal(calls, 2, '未提交 → 内部重发一次');
  assert.deepEqual(out.map((c) => c.type), ['text-delta', 'finish'], '旧流 buffer 整条丢弃');
});

test('F8 重发用尽（网络类）: ok=false 携带最后一次 failure 并落台账', async () => {
  let calls = 0;
  const next = async () => {
    calls += 1;
    return iterOf([{ type: 'finish', reason: { kind: 'error', failure: { code: 'ECONNRESET', message: `m${calls}` } } }]);
  };
  const r = await h.confirmSend({ provider: 'p', model: 'm' }, next, 200, { api: { provider: 'p', model: 'm' }, rounds: 1, ledgerFile: LEDGER_TMP, streamRetries: 3 });
  assert.equal(r.ok, false, '重发用尽交给外层');
  assert.equal(r.err.code, 'ECONNRESET');
  assert.equal(r.err.message, 'm4', '最后一次 failure');
  assert.equal(calls, 4, '首发 1 次 + 重发 3 次（网络类保留 Infinity/上限内重发）');
  assert.ok(!fs.readFileSync(LEDGER_TMP, 'utf8').includes('"event":"stream-error"'), 'stream-error 不再逐条落台账');
});

test('F8b 确定性/限流类不流内重发（B-1 设计决定（））: RATE_LIMIT 同一 API 只试 1 次即返回失败交外层换 API', async () => {
  let calls = 0;
  const next = async () => {
    calls += 1;
    return iterOf([{ type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, message: `m${calls}` } } }]);
  };
  const r = await h.confirmSend({ provider: 'p', model: 'm' }, next, 200, { api: { provider: 'p', model: 'm' }, rounds: 1, ledgerFile: LEDGER_TMP, streamRetries: 99 });
  assert.equal(r.ok, false, '限流类立即返回失败（不流内热重发）');
  assert.equal(r.err.code, 'RATE_LIMIT');
  assert.equal(calls, 1, '同一 API 只试 1 次（即使 streamRetries 很大也不重发）');
  assert.equal(r.err.message, 'm1', '携带首次失败');
});

test('F9 正常 stop 流: buffer 全部按序吐出、无丢失', async () => {
  const next = async () => iterOf([
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'reasoning-delta', index: 0, text: 'r' },
    { type: 'text-delta', index: 0, text: 'body' },
    stopChunk,
  ]);
  const r = await h.confirmSend({ provider: 'p', model: 'm' }, next, 200, { api: { provider: 'p', model: 'm' }, rounds: 1, ledgerFile: LEDGER_TMP });
  assert.equal(r.ok, true);
  const out = [];
  for await (const c of r.result) out.push(c);
  assert.deepEqual(out.map((c) => c.type), ['block-start', 'reasoning-delta', 'text-delta', 'finish'], '顺序与数量都不丢');
  assert.equal(out[2].text, 'body');
});

test('F10 buffer 超限强制提交后遇错: 走已提交路径抛错', async () => {
  const failure = { code: 'RATE_LIMIT', status: 429, message: 'boom' };
  const next = async () => iterOf([
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
    { type: 'usage', usage: { inputTokens: 2, outputTokens: 2 } },
    { type: 'usage', usage: { inputTokens: 3, outputTokens: 3 } },
    { type: 'finish', reason: { kind: 'error', failure } },
  ]);
  const r = await h.confirmSend({ provider: 'p', model: 'm' }, next, 200, { api: { provider: 'p', model: 'm' }, rounds: 1, ledgerFile: LEDGER_TMP, bufferBlocks: 2 });
  assert.equal(r.ok, true, '超限强制提交，不因未提交而重发');
  const out = [];
  await (async () => { for await (const c of r.result) out.push(c); })(); // v4.17：已提交后失败不再 throw
  assert.equal(out.length, 5, '强制提交 3 块 + 后续 usage 1 块 + 原生形状 error finish 分片');
  assert.deepEqual(out[out.length - 1], { type: 'finish', reason: { kind: 'error', failure } }, 'v4.17：流内产出原生形状 finish 分片收尾（不伪造内容、不 throw）');
  assert.ok(logs.some((l) => l.includes('流内失败')), '流内失败打印保留（可见性不变）');
});

test('H1 长推理流: 每块单独计时，不被总时限误判', async () => {
  const next = async () => (async function* g() {
    for (let i = 0; i < 40; i += 1) { await sleep(5); yield { type: 'reasoning-delta', index: 0, text: `r${i}` }; }
    yield { type: 'text-delta', index: 0, text: 'body' };
    yield stopChunk;
  })();
  const r = await h.confirmSend({ provider: 'p', model: 'm' }, next, 30, { api: { provider: 'p', model: 'm' }, rounds: 1, ledgerFile: LEDGER_TMP });
  assert.equal(r.ok, true, '长推理不算超时');
  const out = [];
  for await (const c of r.result) out.push(c);
  assert.equal(out.length, 42, '40 条推理 + 正文 + finish 全部交付');
  assert.ok(!logs.some((l) => l.includes('流内失败')), '无误判打印');
});

test('H2 真超时: 连续无块判超时并重发；全部挂死返回 TIMEOUT', async () => {
  const hang = () => ({ [Symbol.asyncIterator]() { return { next: () => new Promise(() => {}) }; } });
  let calls = 0;
  const next = async () => { calls += 1; if (calls === 1) return hang(); return iterOf([{ type: 'text-delta', index: 0, text: 'ok' }, stopChunk]); };
  const r = await h.confirmSend({ provider: 'p', model: 'm' }, next, 30, { api: { provider: 'p', model: 'm' }, rounds: 1, ledgerFile: LEDGER_TMP });
  assert.equal(r.ok, true, '超时后内部重发成功');
  assert.equal(calls, 2, '首发挂死 + 重发成功');
  const r2 = await h.confirmSend({ provider: 'p', model: 'm' }, async () => hang(), 20, { api: { provider: 'p', model: 'm' }, rounds: 1, ledgerFile: LEDGER_TMP, streamRetries: 0 });
  assert.equal(r2.ok, false);
  assert.equal(r2.err.code, 'TIMEOUT');
});

test('H3 总时长护栏已删除（v4.19 ①，用户选择「删总时长上限 30 分钟」）: 持续有块未提交不再被注入值/环境变量打断', async () => {
  assert.equal(h.DEFAULT_MAX_TOTAL_MS, undefined, 'DEFAULT_MAX_TOTAL_MS 常量已删除');
  assert.equal(h.maxTotalMsOf, undefined, 'maxTotalMsOf 取值链（meta/env）已删除');
  let blocks = 0;
  const next = async () => (async function* g() {
    for (let i = 0; i < 20; i += 1) { await sleep(5); blocks += 1; yield { type: 'usage', usage: { inputTokens: i, outputTokens: i } }; }
    yield { type: 'text-delta', index: 0, text: 'body' };
    yield stopChunk;
  })();
  const prev = process.env.API_MASTER_MAX_TOTAL_MS;
  process.env.API_MASTER_MAX_TOTAL_MS = '1'; // 若仍有读取点，1ms 即判 MAX_TOTAL_MS
  let r;
  try {
    r = await h.confirmSend({ provider: 'p', model: 'm' }, next, 100, { api: { provider: 'p', model: 'm' }, rounds: 1, ledgerFile: LEDGER_TMP, maxTotalMs: 1 });
  } finally {
    if (prev === undefined) delete process.env.API_MASTER_MAX_TOTAL_MS; else process.env.API_MASTER_MAX_TOTAL_MS = prev;
  }
  assert.equal(r.ok, true, '持续有块（未提交）不再被判总时长超限');
  assert.equal(blocks, 20, `20 块全部读到（实际 ${blocks}）`);
  assert.ok(!logs.some((l) => l.includes('MAX_TOTAL_MS') || l.includes('总时长')), '无 MAX_TOTAL_MS 判失败与打印');
  const out = [];
  for await (const c of r.result) out.push(c);
  assert.equal(out[out.length - 1].reason.kind, 'stop', '正常提交收尾');
});

test('H4 非流式整包: 不做缓冲与首块超时，按 dsh 判据判成败', async () => {
  const r1 = await h.confirmSend({ provider: 'p', model: 'm' }, async () => ({ failure: { code: 'RATE_LIMIT', status: 429, message: 'x' } }), 10, { api: { provider: 'p', model: 'm' }, ledgerFile: LEDGER_TMP });
  assert.equal(r1.ok, false, '整包带 failure 判失败');
  assert.equal(r1.err.code, 'RATE_LIMIT');
  const r2 = await h.confirmSend({ provider: 'p', model: 'm' }, async () => ({ value: 1 }), 10, { api: { provider: 'p', model: 'm' }, ledgerFile: LEDGER_TMP });
  assert.equal(r2.ok, true, '普通整包直通');
  const r3 = await h.confirmSend({ provider: 'p', model: 'm' }, async () => ({ type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', status: 500, message: 'y' } } }), 10, { api: { provider: 'p', model: 'm' }, ledgerFile: LEDGER_TMP });
  assert.equal(r3.ok, false, '整包是 finish+error 也判失败');
  assert.equal(r3.err.code, 'SERVER');
});

test('M1 过程提示新通道与去重: 一次提示=一对 command/run+command/done，同会话同文案窗口内不再 append', async () => {
  const mkSession = () => { const arr = []; return { arr, s: { append(type, data) { arr.push({ type, data }); return { type, data }; }, snapshotEvents: () => [] } }; };
  // v4.11 新通道结构：每条提示严格先 command/run 后 command/done，同对 commandId 一致，正文落 done.text
  const assertPair = (arr, offset, text) => {
    const run = arr[offset];
    const done = arr[offset + 1];
    assert.equal(run.type, 'command/run', '每对第一条是 command/run');
    assert.equal(done.type, 'command/done', '每对第二条是 command/done');
    assert.equal(run.data.commandId, done.data.commandId, '同对 commandId 一致');
    assert.deepEqual(run.data.source, { kind: 'user' }, 'source 取宿主唯一变体 user');
    assert.equal(done.data.text, text, 'done.text 为该条提示正文');
  };
  const a = mkSession();
  const base = { session: a.s, sessionId: 'sess-A', delayMs: 50, failure: { message: 'x', code: 'X' } };
  h.emitNotice('同文案T', { ...base });
  assert.equal(a.arr.length, 2, '一次提示 = 两条 append（run + done）');
  assertPair(a.arr, 0, '同文案T');
  h.emitNotice('同文案T', { ...base });
  assert.equal(a.arr.length, 2, '同会话同文案第二次提示被去重后不再 append，计数仍为 2');
  h.emitNotice('不同文案', { ...base });
  assert.equal(a.arr.length, 4, '不同文案不去重：再来一对，计数 4');
  assertPair(a.arr, 2, '不同文案');
  const b = mkSession();
  h.emitNotice('同文案T', { session: b.s, sessionId: 'sess-B', delayMs: 50, failure: { message: 'x', code: 'X' } });
  assert.equal(b.arr.length, 2, '不同会话同文案各发各的：b 收到一对');
  assertPair(b.arr, 0, '同文案T');
  await sleep(700); // 越过 until = now + 50 + 500
  h.emitNotice('同文案T', { ...base });
  assert.equal(a.arr.length, 6, 'until 过期后同文案再次 append 一对，计数 6');
  assertPair(a.arr, 4, '同文案T');
});

// —— v4.12：身份分流建队（A）／mainAPI 服务化（B）／换档写回（C）——
const rtLead = (sid) => ({ ctx: { get: (n) => (n === 'sessions' ? { list: () => [{ id: sid, header: { id: sid, isSeeded: false } }] } : undefined) } }); // 主对话会话头：无 origin/delegationDepth

test('A1 leader 建队: 队列 available=true 只有 mainAPI 一项，允许清单整体跳过（不解析不登记）', () => {
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
  h.writeState({ mainApi: { provider: 'lead-main', model: 'lm1' } });
  h.saveRegistry([]);
  const q = h.maintainQueue({ isMainDialogue: true });
  const avail = q.filter((e) => e.available);
  assert.equal(avail.length, 1, `leader 队列可用项只有 1（实际 ${avail.length}）`);
  assert.equal(h.keyOf(avail[0]), 'lead-main::lm1', '唯一可用项是 mainAPI');
  assert.equal(q.find((e) => h.keyOf(e) === 'fake-alpha::m1'), undefined, '允许清单项未被解析进 leader 队列');
  assert.equal(q.find((e) => h.keyOf(e) === 'fake-beta::m2'), undefined, '允许清单项未被登记进注册表');
});

test('A2 leader 循环内重建同口径: 多轮重试全部只发 mainAPI，允许清单零混入（覆盖循环内重建点）', async () => {
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
  h.writeState({ mainApi: { provider: 'lead-main', model: 'lm1' } });
  h.saveRegistry([]);
  const sent = [];
  let mainCalls = 0;
  const next = async (p) => {
    sent.push(p.provider);
    if (p.provider !== 'lead-main') return iterOf([okChunk, stopChunk]); // 允许清单一旦混入即会成功，断言即失败
    mainCalls += 1;
    if (mainCalls <= 7) throw new Error('boom'); // 队内 5 次＋循环第 1、2 轮各 1 次失败，第 3 轮成功
    return iterOf([okChunk, stopChunk]);
  };
  const res = await h.intercept({ provider: 'lead-main', model: 'lm1', sessionId: 's-lead-a2' }, next, rtLead('s-lead-a2'), null, { sleepMs: 5, firstChunkTimeoutMs: 500, ledgerFile: LEDGER_TMP, preLoopDelayMs: 0 });
  const out = [];
  for await (const c of res) out.push(c);
  assert.equal(out[out.length - 1].reason.kind, 'stop', '最终在 mainAPI 上成功');
  assert.ok(sent.length >= 8 && sent.every((p) => p === 'lead-main'), `各轮尝试全部只发 mainAPI（实际 ${JSON.stringify(sent)}）——循环重建未把允许清单放回`);
});

test('B1 mainAPI 首选正源（v4.15）: 请求在场 payload.provider 优先于 state 文件值；agentDefaultModel 已移出解析链', () => {
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
  h.writeState({ mainApi: { provider: 'file-main', model: 'fm' } });
  h.saveRegistry([{ provider: 'file-main', model: 'fm', available: false }]);
  let svcGets = 0;
  const rtSvc = { ctx: { get: (n) => { if (n === 'agentDefaultModel') { svcGets += 1; return { currentSelection: () => ({ provider: 'svc-main', model: 'sm', reasoningEffort: 'high' }) }; } return undefined; } } };
  const q = h.maintainQueue({ isMainDialogue: true, requestApi: { provider: 'req-p', model: 'rm' }, rt: rtSvc });
  const avail = q.filter((e) => e.available);
  assert.equal(avail.length, 1, 'leader 队列可用唯一');
  assert.equal(h.keyOf(avail[0]), 'req-p::rm', '首选＝请求 payload（主对话即 leader 实际 API，v4.12 服务值 svc-main 不再压制）');
  assert.equal(q.find((e) => h.keyOf(e) === 'file-main::fm').available, false, 'state 文件值不再置 true（非 main 且不在允许清单）');
  assert.equal(q.find((e) => h.keyOf(e) === 'svc-main::sm'), undefined, '全局默认不入列（currentSelection 路径已移除）');
  assert.equal(svcGets, 0, '解析链全程未查询 agentDefaultModel 服务（v4.15 废弃实证）');
});

test('B2 mainAPI 回落链（v4.15）: 两级正源不可达（无请求／agents 缺失／model.current 无值/抛错）→ 回落 state 文件值', () => {
  h.writeState({ mainApi: { provider: 'file-main', model: 'fm' } });
  h.saveRegistry([]);
  const q1 = h.maintainQueue({ isMainDialogue: false, rt: { ctx: { get: () => undefined } } });
  assert.equal(q1.find((e) => h.keyOf(e) === 'file-main::fm').available, true, '无请求且 agents 不可达：回落 state 文件值');
  const q2 = h.maintainQueue({ isMainDialogue: false, rt: { ctx: { get: () => { throw new Error('svc boom'); } } } });
  assert.equal(q2.find((e) => h.keyOf(e) === 'file-main::fm').available, true, 'ctx.get 抛错：同样回落 state 文件值');
  const q3 = h.maintainQueue({ isMainDialogue: false, rt: { ctx: { get: (n) => (n === 'agents' ? { get: () => ({ model: { current: () => null } }) } : undefined) } } });
  assert.equal(q3.find((e) => h.keyOf(e) === 'file-main::fm').available, true, 'model.current() 返回 null：回落 state 文件值');
});

test('C1 换档写回（子代理侧）: 成功后 model.select 恰一次、参数 {provider,model} 无 reasoningEffort，先过 resolveCallConfig', async () => {
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
  h.writeState({ mainApi: { provider: 'fake-alpha', model: 'm1' } });
  h.saveRegistry([]);
  const selects = [];
  const resolved = [];
  const rtC = { ctx: { get: (n) => {
    if (n === 'sessions') return { list: () => [{ id: 'sub-c1', header: { origin: 'subagent', delegationDepth: 1 } }] };
    if (n === 'agents') return { get: (sid) => ({ id: sid, model: { current: () => ({ provider: 'old-p', model: 'old-m', reasoningEffort: 'high' }), select: (arg) => selects.push(arg) } }) };
    if (n === 'llm') return { resolveCallConfig: async (cfg) => { resolved.push({ ...cfg }); return { ...cfg }; } };
    return undefined;
  } } };
  const next = async (p) => { if (p.provider === 'fake-beta') return iterOf([okChunk, stopChunk]); throw new Error('boom'); };
  const res = await h.intercept({ provider: 'ghost-out', model: 'x', sessionId: 'sub-c1' }, next, rtC, null, { sleepMs: 5, firstChunkTimeoutMs: 500, ledgerFile: LEDGER_TMP, preLoopDelayMs: 0 });
  const out = [];
  for await (const c of res) out.push(c);
  assert.equal(out[out.length - 1].reason.kind, 'stop', '内容流照常返回');
  assert.deepEqual(selects, [{ provider: 'fake-beta', model: 'm2' }], 'model.select 恰一次且只带 provider/model');
  assert.deepEqual(resolved, [{ provider: 'fake-beta', model: 'm2' }], '写回前过了 llm.resolveCallConfig 校验');
});

test('C2 写回幂等: 会话当前路由 provider+model 与目标相同（即使带 effort）则 model.select 零调用', async () => {
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
  h.writeState({ mainApi: { provider: 'fake-alpha', model: 'm1' } });
  h.saveRegistry([]);
  const selects = [];
  const rtC = { ctx: { get: (n) => {
    if (n === 'sessions') return { list: () => [{ id: 'sub-c2', header: { origin: 'subagent', delegationDepth: 1 } }] };
    if (n === 'agents') return { get: (sid) => ({ id: sid, model: { current: () => ({ provider: 'fake-beta', model: 'm2', reasoningEffort: 'high' }), select: (arg) => selects.push(arg) } }) };
    return undefined;
  } } };
  const next = async (p) => { if (p.provider === 'fake-beta') return iterOf([okChunk, stopChunk]); throw new Error('boom'); };
  const res = await h.intercept({ provider: 'ghost-out', model: 'x', sessionId: 'sub-c2' }, next, rtC, null, { sleepMs: 5, firstChunkTimeoutMs: 500, ledgerFile: LEDGER_TMP, preLoopDelayMs: 0 });
  const out = [];
  for await (const c of res) out.push(c);
  assert.equal(out[out.length - 1].reason.kind, 'stop', '内容流照常返回');
  assert.deepEqual(selects, [], '路由相同即跳过写回，不追加会话日志（插件侧幂等，不依赖宿主 effort 三同去重）');
});

test('C3 leader 不写回: 主对话在大循环换档成功后 model.select 零调用', async () => {
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
  h.writeState({ mainApi: { provider: 'lead-main', model: 'lm1' } });
  h.saveRegistry([]);
  const selects = [];
  const rtL = { ctx: { get: (n) => {
    if (n === 'sessions') return { list: () => [{ id: 's-lead-c3', header: { id: 's-lead-c3', isSeeded: false } }] };
    if (n === 'agents') return { get: (sid) => ({ id: sid, model: { current: () => ({ provider: 'other-p', model: 'other-m' }), select: (arg) => selects.push(arg) } }) };
    return undefined;
  } } };
  let calls = 0;
  const next = async () => { calls += 1; if (calls <= 6) throw new Error('boom'); return iterOf([okChunk, stopChunk]); };
  const res = await h.intercept({ provider: 'lead-main', model: 'lm1', sessionId: 's-lead-c3' }, next, rtL, null, { sleepMs: 5, firstChunkTimeoutMs: 500, ledgerFile: LEDGER_TMP, preLoopDelayMs: 0 });
  const out = [];
  for await (const c of res) out.push(c);
  assert.equal(out[out.length - 1].reason.kind, 'stop', 'leader 在大循环换档成功');
  assert.ok(calls >= 7, `确实经过大循环换档路径（实际尝试 ${calls} 次）`);
  assert.deepEqual(selects, [], 'leader 请求一律不写回（设计决定「改默认这个对leader无效哈」）');
});

test('C4 写回失败不阻断: model.select 抛错时内容流照常返回且只打一行失败', async () => {
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
  h.writeState({ mainApi: { provider: 'fake-alpha', model: 'm1' } });
  h.saveRegistry([]);
  const rtC = { ctx: { get: (n) => {
    if (n === 'sessions') return { list: () => [{ id: 'sub-c4', header: { origin: 'subagent', delegationDepth: 1 } }] };
    if (n === 'agents') return { get: (sid) => ({ id: sid, model: { current: () => ({ provider: 'old-p', model: 'old-m' }), select: () => { throw new Error('select boom'); } } }) };
    return undefined;
  } } };
  const next = async (p) => { if (p.provider === 'fake-beta') return iterOf([okChunk, stopChunk]); throw new Error('boom'); };
  const res = await h.intercept({ provider: 'ghost-out', model: 'x', sessionId: 'sub-c4' }, next, rtC, null, { sleepMs: 5, firstChunkTimeoutMs: 500, ledgerFile: LEDGER_TMP, preLoopDelayMs: 0 });
  const out = [];
  for await (const c of res) out.push(c);
  assert.equal(out[out.length - 1].reason.kind, 'stop', '写回抛错不影响内容流返回');
  assert.ok(logs.some((l) => l.includes('写回失败（不影响内容返回）')), '失败只落一行 stdout');
});

// —— v4.14：三缺陷治本的最小复现判据（修复前＝不合格形态，修复后＝合格；成对见各断言消息） ——

test('P1 同会话同文案去重（缺陷①）: 窗口内 stdout 与 append 一并压（同一事件单次打印）；不同会话互不影响；过期后再发不吞；无会话句柄 stdout 全量', async () => {
  // 口径注（v4.14 现行实现）：缺陷①的「同一事件单次打印」在 GUI/command 通道与 stdout 通道一并由多槽去重达成；
  // 无 session 句柄时（无处查表）stdout 照常全量。本例四段分别机检。
  const mk = () => { const arr = []; return { arr, s: { append(type, data) { arr.push({ type, data }); return { type, data }; } } }; };
  const a = mk();
  h.emitNotice('同文案X', { session: a.s, sessionId: 'p1-a', delayMs: 50 });
  h.emitNotice('同文案X', { session: a.s, sessionId: 'p1-a', delayMs: 50 });
  assert.equal(a.arr.length, 2, 'GUI 通道同一事件单次：窗口内第二次同文案不再 append（一对 run+done 不变）');
  assert.equal(logs.filter((l) => l.includes('同文案X')).length, 1, 'stdout 同一事件单次：窗口内第二次同文案不再打印（v4.13 修复前打 2 次）');
  const b = mk();
  h.emitNotice('同文案X', { session: b.s, sessionId: 'p1-b', delayMs: 50 });
  assert.equal(b.arr.length, 2, '不同会话互不影响：b 会话 append 一对');
  assert.equal(logs.filter((l) => l.includes('同文案X')).length, 2, '不同会话照常打印');
  h.emitNotice('同文案X', { sessionId: 'p1-a', delayMs: 50 }); // 无 session 句柄：窗口内也照打（无处查表）
  assert.equal(logs.filter((l) => l.includes('同文案X')).length, 3, '无会话句柄时 stdout 全量保留');
  await sleep(700); // 越过窗口 until = now + 50 + 500（kind=notice 不在六类地板表内）
  h.emitNotice('同文案X', { session: a.s, sessionId: 'p1-a', delayMs: 50 });
  assert.equal(a.arr.length, 4, '窗口过期后同文案再次 append（去重不吞真实新事件）');
  assert.equal(logs.filter((l) => l.includes('同文案X')).length, 4, '窗口过期后 stdout 再次打印');
});

test('P2 主对话队内直透（缺陷②）: 会话路由≠服务默认时不再打「队外」，原样直发本请求 API', async () => {
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
  h.writeState({ mainApi: { provider: 'stale-main', model: 'old' } });
  h.saveRegistry([]);
  const rtMixed = { ctx: { get: (n) => {
    if (n === 'sessions') return { list: () => [{ id: 's-lead-p2', header: { id: 's-lead-p2', isSeeded: false } }] }; // 主对话会话头
    if (n === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'svc-default', model: 'sm' }) };      // 全局默认 ≠ 会话路由
    return undefined;
  } } };
  const sent = [];
  const next = async (p) => { sent.push(p.provider); return iterOf([okChunk, stopChunk]); };
  const res = await h.intercept({ provider: 'zai-coding-cn', model: 'glm-5.3', sessionId: 's-lead-p2' }, next, rtMixed, null, { ledgerFile: LEDGER_TMP });
  const out = [];
  for await (const c of res) out.push(c);
  assert.deepEqual(sent, ['zai-coding-cn'], '主对话 API 命中队内直透、原样直发（v4.13 修复前：服务值 svc-default 压制 → 队外进循环）');
  assert.ok(!logs.some((l) => l.includes('队外')), '不再打「当前 API 不在可用队列（队外请求）」');
  assert.ok(!logs.some((l) => l.startsWith('[api-master] 请求失败，进入重试：')), '未进重试循环');
  const q = h.maintainQueue({ isMainDialogue: true, requestApi: { provider: 'zai-coding-cn', model: 'glm-5.3' }, rt: rtMixed }); // v4.14 现行口径：reqCtx.requestApi＝请求自带路由（intercept 组装同源）
  const avail = q.filter((e) => e.available);
  assert.equal(avail.length, 1, 'leader 建队可用项唯一');
  assert.equal(h.keyOf(avail[0]), 'zai-coding-cn::glm-5.3', 'leader 建队 main＝本请求路由（服务值不再压制）');
});

test('P3 sleep 可中断（缺陷③）: 轮间等待中 abort 立即受控退出并落 aborted 台账，不等满 waitMs', async () => {
  writeFixture([{ provider: 'ghost-a', model: 'g1' }]);
  h.writeState({ mainApi: null });
  h.saveRegistry([]);
  const next = async () => { throw new Error('no such provider'); };
  const ac = new AbortController();
  const ledger = path.join(os.tmpdir(), `api-master-p3s-${process.pid}-${Date.now()}.jsonl`);
  fs.rmSync(ledger, { force: true });
  const t0 = Date.now();
  setTimeout(() => ac.abort(), 30);
  let settled = null;
  await h.handleDisallowed({ provider: 'x', model: 'y', sessionId: 's1' }, next, null, ac.signal, { loopWaitMs: 60000, firstChunkTimeoutMs: 100, ledgerFile: ledger })
    .then(() => { settled = 'resolved'; }, (e) => { settled = `rejected:${e.message}`; });
  assert.equal(settled, 'resolved', 'v4.17：abort 放行（本例 next 抛错形态→回落 undefined＝钩子放弃，宿主原生派发），不再受控抛出');
  assert.ok(Date.now() - t0 < 5000, `abort 后快速退出（实际 ${Date.now() - t0}ms；v4.13 修复前 sleep 不带 signal，须等满注入值 60000ms／真机 5 分钟）`);
  const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.event === 'aborted');
  assert.equal(rows.length, 1, 'aborted 台账恰一行');
  fs.rmSync(ledger, { force: true });
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
});

test('P4 轮内 abort（缺陷③）: abort 后流内重发立即停、队列不烧下一项，受控退出', async () => {
  writeFixture([{ provider: 'hang-a', model: 'h1' }, { provider: 'hang-b', model: 'h2' }]);
  h.writeState({ mainApi: null });
  h.saveRegistry([]);
  const ac = new AbortController();
  const sentTo = [];
  const next = async (p) => {
    sentTo.push(p.provider);
    if (ac.signal.aborted) return iterOf([{ type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted by caller' } } }]);
    await sleep(150); // 模拟在途流，abort 后宿主立即以 aborted finish 收尾（adapterFailureChunk 同型）
    return iterOf([{ type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted by caller' } } }]);
  };
  const ledger = path.join(os.tmpdir(), `api-master-p4-${process.pid}-${Date.now()}.jsonl`);
  fs.rmSync(ledger, { force: true });
  const t0 = Date.now();
  setTimeout(() => ac.abort(), 40);
  let settled = null;
  let passthru = null;
  await h.handleDisallowed({ provider: 'x', model: 'y', sessionId: 's1' }, next, null, ac.signal, { loopWaitMs: 5, firstChunkTimeoutMs: 3000, ledgerFile: ledger })
    .then((r) => { settled = 'resolved'; passthru = r; }, (e) => { settled = `rejected:${e.message}`; });
  assert.equal(settled, 'resolved', 'v4.17：abort 放行原生流，不再 throw');
  const out = [];
  for await (const c of passthru) out.push(c);
  assert.equal(out.length, 1, '放行流＝单分片');
  assert.equal(out[0].reason.kind, 'aborted', 'signal 已中止 → 原生 aborted finish 分片');
  assert.ok(Date.now() - t0 < 5000, '快速退出');
  const loopCalls = sentTo.filter((p) => p !== 'x');
  assert.ok(loopCalls.length >= 1 && loopCalls.length <= 3, `abort 后流内重发立即停（实际重试调用 ${loopCalls.length} 次；v4.13 修复前 streamRetries=Infinity 对 aborted finish 无限重发、永不退出）`);
  assert.ok(loopCalls.every((p) => p === 'hang-a'), '队列第二项 hang-b 未被烧（轮内检查点生效）');
  assert.equal(sentTo[sentTo.length - 1], 'x', 'v4.17：末次调用＝原请求 payload 的原生放行（abortExit→next(payload)）');
  const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.event === 'aborted');
  assert.equal(rows.length, 1, 'aborted 台账恰一行');
  fs.rmSync(ledger, { force: true });
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
});

// —— v4.14 新增：主对话自愈入列（bug2）／等待可中止（bug3）／多槽去重（bug1）——

test('N1 主对话自愈入列: mainAPI 解析空或与请求不一致时，请求自带 provider 无条件入列，直透不进队外', async () => {
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
  h.saveRegistry([]);
  h.writeState({ mainApi: null }); // state 空：v4.12 两级回落链全空
  const rtLeadSvc = { ctx: { get: (n) => {
    if (n === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'svc-other', model: 'sm' }) }; // 全局默认与请求不一致（bug2 真机形态）
    if (n === 'sessions') return { list: () => [{ id: 's-n1', header: { id: 's-n1', isSeeded: false } }] };
    return undefined;
  } } };
  const sent = [];
  const next = async (p) => { sent.push(p.provider); return iterOf([okChunk, stopChunk]); };
  const res = await h.intercept({ provider: 'zai-coding-cn', model: 'glm-5.3', sessionId: 's-n1' }, next, rtLeadSvc, null, { ledgerFile: LEDGER_TMP });
  const out = [];
  for await (const c of res) out.push(c);
  assert.equal(out[out.length - 1].reason.kind, 'stop', '队内直透成功');
  assert.deepEqual(sent, ['zai-coding-cn'], '发给请求自带 provider（不是服务的 svc-other，也不进队外轮询）');
  assert.ok(!logs.some((l) => l.includes('当前 API 不在可用队列')), '无队外 enter——绝不进大循环死锁');
  const stN1 = h.readState();
  assert.deepEqual(stN1.mainApis?.['s-n1'] && { provider: stN1.mainApis['s-n1'].provider, model: stN1.mainApis['s-n1'].model }, { provider: 'zai-coding-cn', model: 'glm-5.3' }, 'v4.19 ⑤：leader 请求写分槽 mainApis[s-n1]');
  assert.equal(stN1.mainApis['s-n1'].writerSessionId, 's-n1', '分槽记录写入方 leader 会话 id');
  assert.equal(stN1.mainApis['s-n1'].source, 'payload', '分槽来源标注＝payload');
  assert.equal(stN1.mainApi, null, '旧单键 mainApi 不被覆写（v4.19 ⑤：只读 fallback）');
  const q = h.maintainQueue({ isMainDialogue: true, requestApi: { provider: 'zai-coding-cn', model: 'glm-5.3' }, rt: rtLeadSvc });
  const avail = q.filter((e) => e.available);
  assert.equal(avail.length, 1, 'leader 队列可用项仍只 1 项（v4.12 ①语义不破）');
  assert.equal(h.keyOf(avail[0]), 'zai-coding-cn::glm-5.3', '唯一可用项＝请求自带 provider');
  assert.equal(q.find((e) => h.keyOf(e) === 'svc-other::sm'), undefined, '服务值与请求不一致时不另入列');
});

test('N2 等待可中止: signal 中止后大循环秒级退出并落 aborted 台账（不睡满注入的轮间等待）', async () => {
  writeFixture([{ provider: 'ghost-a', model: 'g1' }]);
  h.saveRegistry([]);
  h.writeState({ mainApi: null });
  const ledger = path.join(os.tmpdir(), `api-master-n2-${process.pid}-${Date.now()}.jsonl`);
  fs.rmSync(ledger, { force: true });
  const next = async () => { throw new Error('boom'); };
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 150);
  const t0 = Date.now();
  let settled = null;
  await h.handleDisallowed({ provider: 'r', model: 'x', sessionId: 's-n2' }, next, null, ac.signal, { loopWaitMs: 8000, firstChunkTimeoutMs: 100, ledgerFile: ledger })
    .then(() => { settled = 'resolved'; }, (e) => { settled = `rejected:${e.message}`; });
  const elapsed = Date.now() - t0;
  assert.equal(settled, 'resolved', 'v4.17：abort 放行（next 抛错形态→回落 undefined＝钩子放弃），不再受控抛出');
  assert.ok(elapsed < 3000, `中止后秒级退出（实际 ${elapsed}ms，注入等待 8000ms 未睡满）`);
  const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.event === 'aborted');
  assert.equal(rows.length, 1, 'aborted 台账恰一行');
  assert.equal(rows[0].rounds, 1, '中止发生在第 1 轮等待内');
  fs.rmSync(ledger, { force: true });
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
});

test('N3 入口即中止: signal 已 aborted 时零尝试零等待直接受控退出', async () => {
  writeFixture([{ provider: 'ghost-a', model: 'g1' }]);
  h.saveRegistry([]);
  h.writeState({ mainApi: null });
  const ledger = path.join(os.tmpdir(), `api-master-n3-${process.pid}-${Date.now()}.jsonl`);
  fs.rmSync(ledger, { force: true });
  let calls = 0;
  const next = async () => { calls += 1; throw new Error('boom'); };
  const ac = new AbortController();
  ac.abort();
  const t0 = Date.now();
  let r = 'unset';
  let rejectedMsg = null;
  await h.handleDisallowed({ provider: 'r', model: 'x', sessionId: 's-n3' }, next, null, ac.signal, { loopWaitMs: 8000, firstChunkTimeoutMs: 100, ledgerFile: ledger })
    .then((v) => { r = v; }, (e) => { rejectedMsg = e.message; });
  assert.equal(rejectedMsg, null, 'v4.17：不再 throw');
  assert.equal(r, undefined, 'next 抛错形态→回落 undefined＝钩子放弃（宿主注入点自然回落原生派发）');
  assert.ok(Date.now() - t0 < 500, `未发生任何真实等待（实际 ${Date.now() - t0}ms）`);
  assert.equal(calls, 1, '零重试尝试；唯一一次 next 调用＝abort 放行的原生派发');
  assert.ok(!logs.some((l) => l.includes('开始寻找解决方案')), '中止入口不输出循环提示');
  const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.event === 'aborted');
  assert.equal(rows.length, 1, 'aborted 台账恰一行');
  fs.rmSync(ledger, { force: true });
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
});

test('N4 多槽去重: 隔位重放被拦（v4.5 单槽拦不住的形态），带轮次号新文案永不被压', async () => {
  const mkSession = () => { const arr = []; return { arr, s: { append(type, data) { arr.push({ type, data }); return { type, data }; }, snapshotEvents: () => [] } }; };
  const a = mkSession();
  const base = { session: a.s, sessionId: 'sess-N4', delayMs: 0, failure: { message: 'x', code: 'X' } };
  h.emitNotice('文案X（第 1 轮，可用 1 项 / 共 2 项）', { ...base, kind: 'wait' });
  h.emitNotice('文案Y（第 1 轮，可用 1 项 / 共 2 项）', { ...base, kind: 'wait' });
  h.emitNotice('文案X（第 1 轮，可用 1 项 / 共 2 项）', { ...base, kind: 'wait' }); // 隔位重放＝整块重复打印的最小形态
  assert.equal(a.arr.length, 4, '互异文案各一对；隔位重放的第三对被多槽去重拦下（v4.5 单槽只比最近一条，拦不住）');
  await sleep(600); // 已过 delayMs(0)+500 基础窗口，仍在 v4.19 的 5000ms 去重窗口内
  h.emitNotice('文案X（第 1 轮，可用 1 项 / 共 2 项）', { ...base, kind: 'wait' });
  assert.equal(a.arr.length, 4, 'v4.19 5000ms 窗口内的同文案重放仍被拦');
  h.emitNotice('文案X（第 2 轮，可用 1 项 / 共 2 项）', { ...base, kind: 'wait' });
  assert.equal(a.arr.length, 6, '带新轮次号的文案天然互异、永不被压——「全信息可见」不回退');
  h.emitNotice('普通提示Z', { ...base }); // 非重试六类：不吃地板，走 v4.5 原窗口公式
  assert.equal(a.arr.length, 8, '非重试类文案窗口公式不变');
});

// —— v4.15：mainAPI 两级正源（设计决定：mainAPI＝leader 会话实际采用的 API；所有 agent 任何情况下
//    必须拿到可用 mainAPI，取不到不可接受）——Q1-Q6 六组故障注入（次级正源 model.current() 三故障形态
//    × leader/子代理身份）＋Q7 死锁回归（payload 与全局默认分叉）＋Q8 次级正源正路径与来源标注 ——
const rtAgentFault = (sid, currentImpl, header) => ({ ctx: { get: (n) => {
  if (n === 'agents') return { get: (id) => (id === sid ? { id, model: { current: currentImpl } } : undefined) };
  if (n === 'sessions') return { list: () => [{ id: sid, header }] };
  return undefined;
} } });
const qFault = async (name, isLead, currentImpl, faultDesc) => test(name, async () => {
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
  h.saveRegistry([]);
  h.writeState({ mainApi: null });
  const sid = isLead ? 's-q-lead' : 's-q-sub';
  const header = isLead ? { id: sid, isSeeded: false } : { id: sid, origin: 'subagent', delegationDepth: 1 };
  const rt = rtAgentFault(sid, currentImpl, header);
  // ①故障分支直测：sessionModelCurrentOf 对该故障形态归一 null，不抛错、不挂起
  assert.equal(h.sessionModelCurrentOf({ identity: { sessionId: sid }, rt }), null, `次级正源故障形态（${faultDesc}）归一为 null`);
  // ②建队断言：队列非空且含 mainAPI（首选＝请求 payload）
  const reqCtx = { isMainDialogue: isLead, requestApi: { provider: 'req-p', model: 'rm' }, identity: { sessionId: sid }, rt };
  const q = h.maintainQueue(reqCtx);
  const avail = q.filter((e) => e.available);
  assert.ok(avail.length >= 1, `队列可用项非空（实际 ${avail.length}）`);
  assert.ok(avail.some((e) => h.keyOf(e) === 'req-p::rm'), '队列含 mainAPI（首选＝请求 payload）');
  if (isLead) assert.equal(avail.length, 1, 'leader 队列可用项唯一（v4.12 A 不破）');
  // ③请求不进队外路径：intercept 直透本请求 API
  const sent = [];
  const next = async (p) => { sent.push(p.provider); return iterOf([okChunk, stopChunk]); };
  const res = await h.intercept({ provider: 'req-p', model: 'rm', sessionId: sid }, next, rt, null, { ledgerFile: LEDGER_TMP });
  const out = [];
  for await (const c of res) out.push(c);
  assert.equal(out[out.length - 1].reason.kind, 'stop', '内容流正常返回');
  assert.deepEqual(sent, ['req-p'], '队内直透本请求 API，不试任何其他 API');
  assert.ok(!logs.some((l) => l.includes('当前 API 不在可用队列')), '不进队外路径（无队外 enter）');
  assert.ok(!logs.some((l) => l.startsWith('[api-master] 请求失败，进入重试：')), '未进重试循环');
});
await qFault('Q1 故障注入 leader×model.current 返回 null: 队列含 mainAPI、请求不进队外', true, () => null, '返回 null');
await qFault('Q2 故障注入 leader×model.current 抛异常: 队列含 mainAPI、请求不进队外', true, () => { throw new Error('current boom'); }, '抛异常');
await qFault('Q3 故障注入 leader×model.current 挂起（超时形态）: 队列含 mainAPI、请求不进队外', true, () => new Promise(() => {}), '返回挂起 thenable');
await qFault('Q4 故障注入 子代理×model.current 返回 null: 队列含 mainAPI、请求不进队外', false, () => null, '返回 null');
await qFault('Q5 故障注入 子代理×model.current 抛异常: 队列含 mainAPI、请求不进队外', false, () => { throw new Error('current boom'); }, '抛异常');
await qFault('Q6 故障注入 子代理×model.current 挂起（超时形态）: 队列含 mainAPI、请求不进队外', false, () => new Promise(() => {}), '返回挂起 thenable');

test('Q7 死锁回归（今晚事故复现）: payload.provider 与全局默认不一致时以 payload 为准，直透不进队外', async () => {
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
  h.saveRegistry([]);
  h.writeState({ mainApi: null });
  let svcGets = 0;
  const rt = { ctx: { get: (n) => {
    if (n === 'agentDefaultModel') { svcGets += 1; return { currentSelection: () => ({ provider: 'svc-default', model: 'sm' }) }; } // 全局默认≠请求（v4.14 队外死锁诱因）
    if (n === 'sessions') return { list: () => [{ id: 's-q7', header: { id: 's-q7', isSeeded: false } }] }; // 主对话（leader）会话头
    if (n === 'agents') return { get: () => undefined }; // 次级正源也不可达：只剩首选 payload 兜底
    return undefined;
  } } };
  const sent = [];
  const next = async (p) => { sent.push(p.provider); return iterOf([okChunk, stopChunk]); };
  const res = await h.intercept({ provider: 'zai-coding-cn', model: 'glm-5.3', sessionId: 's-q7' }, next, rt, null, { ledgerFile: LEDGER_TMP });
  const out = [];
  for await (const c of res) out.push(c);
  assert.equal(out[out.length - 1].reason.kind, 'stop', '内容流正常返回');
  assert.deepEqual(sent, ['zai-coding-cn'], '直透请求 provider（＝leader 实际 API），不试任何服务默认（v4.12-v4.14 修复前：svc-default 压制→队外→300 秒死锁）');
  assert.ok(!logs.some((l) => l.includes('队外')), '无队外路径');
  assert.equal(svcGets, 0, '解析链全程未查 agentDefaultModel（v4.15 移除）');
  const stQ7 = h.readState();
  assert.deepEqual(stQ7.mainApis?.['s-q7'] && { provider: stQ7.mainApis['s-q7'].provider, model: stQ7.mainApis['s-q7'].model }, { provider: 'zai-coding-cn', model: 'glm-5.3' }, 'v4.19 ⑤：观察写回进 leader 分槽 mainApis[s-q7]');
  assert.equal(stQ7.mainApis['s-q7'].source, 'payload', '来源标注＝payload（分槽字段）');
  assert.equal(stQ7.mainApi, null, '旧单键 mainApi 不被覆写');
  const q = h.maintainQueue({ isMainDialogue: true, requestApi: { provider: 'zai-coding-cn', model: 'glm-5.3' }, rt });
  const avail = q.filter((e) => e.available);
  assert.equal(avail.length, 1, 'leader 队列可用项唯一');
  assert.equal(h.keyOf(avail[0]), 'zai-coding-cn::glm-5.3', '唯一可用项＝请求 payload');
});

test('Q8 次级正源正路径（请求不在场的维护时机）: model.current() 会话级选择成为 mainAPI 并写回 state（source=model-current）', () => {
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
  h.saveRegistry([]);
  h.writeState({ mainApi: null });
  const rt = rtAgentFault('s-q8', () => ({ provider: 'sess-p', model: 'spm', reasoningEffort: 'high' }), { id: 's-q8', isSeeded: false });
  assert.deepEqual(h.sessionModelCurrentOf({ identity: { sessionId: 's-q8' }, rt }), { provider: 'sess-p', model: 'spm' }, '宿主返回形状归一：reasoningEffort 剥离、provider/model 保留');
  const q = h.maintainQueue({ isMainDialogue: true, identity: { kind: 'lead', sessionId: 's-q8' }, rt }); // 无 requestApi：请求不在场的维护时机
  const avail = q.filter((e) => e.available);
  assert.equal(avail.length, 1, 'leader 队列可用项唯一');
  assert.equal(h.keyOf(avail[0]), 'sess-p::spm', 'mainAPI＝会话级选择（镜像宿主 preStep 的 model.current()）');
  const stQ8 = h.readState();
  assert.deepEqual(stQ8.mainApis?.['s-q8'] && { provider: stQ8.mainApis['s-q8'].provider, model: stQ8.mainApis['s-q8'].model }, { provider: 'sess-p', model: 'spm' }, 'v4.19 ⑤：维护时机同样写 leader 分槽');
  assert.equal(stQ8.mainApis['s-q8'].source, 'model-current', '来源标注＝model-current（分槽字段）');
  assert.equal(stQ8.mainApi, null, '旧单键 mainApi 不被覆写');
  assert.ok(!q.some((e) => h.keyOf(e) === 'fake-alpha::m1' && e.available), 'leader 不读允许清单（v4.12 A 不变）');
});

// —— v4.19 ⑤（设计决定（），依据 QUEUE_MAINAPI_STALE.md＋REQUEST_IDENTITY_AVAILABILITY.md）：
//    mainAPI 按 leader 会话分槽，禁止跨工作区/跨子代理覆写；旧单键只读 fallback ——
test('M5 mainAPI 分槽（v4.19 ⑤）: 两个 leader 各自一槽互不覆写；子代理/未知身份不写槽；旧单键只读 fallback；子代理按 parentSession 链根读 leader 槽', async () => {
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
  h.saveRegistry([]);
  h.writeState({ mainApi: { provider: 'legacy-main', model: 'lg' } }); // 迁移前旧档形态
  const rt = { ctx: { get: (n) => {
    if (n !== 'sessions') return undefined;
    return { list: () => [
      { id: 'lead-A', header: { id: 'lead-A', isSeeded: false } },
      { id: 'lead-B', header: { id: 'lead-B', isSeeded: false } },
      { id: 'sub-A1', header: { id: 'sub-A1', origin: 'subagent', delegationDepth: 1, parentSession: 'lead-A' } },
    ] };
  } } };
  const okNext = async () => iterOf([okChunk, stopChunk]);
  const drain = async (r) => { const out = []; for await (const c of r) out.push(c); return out; };
  await drain(await h.intercept({ provider: 'api-A', model: 'a', sessionId: 'lead-A' }, okNext, rt, null, { ledgerFile: LEDGER_TMP }));
  await drain(await h.intercept({ provider: 'api-B', model: 'b', sessionId: 'lead-B' }, okNext, rt, null, { ledgerFile: LEDGER_TMP }));
  let st = h.readState();
  assert.deepEqual(Object.keys(st.mainApis || {}).sort(), ['lead-A', 'lead-B'], `两 leader 各一槽（实际 ${Object.keys(st.mainApis || {}).join('、')}）`);
  assert.deepEqual({ provider: st.mainApis['lead-A'].provider, model: st.mainApis['lead-A'].model }, { provider: 'api-A', model: 'a' }, 'A 槽保持 api-A（B 请求跨工作区不覆写）');
  assert.deepEqual({ provider: st.mainApis['lead-B'].provider, model: st.mainApis['lead-B'].model }, { provider: 'api-B', model: 'b' }, 'B 槽为 api-B');
  assert.equal(st.mainApis['lead-A'].writerSessionId, 'lead-A', '分槽记录写入方 leader 会话 id');
  assert.equal(st.mainApis['lead-A'].source, 'payload', '分槽来源＝payload');
  assert.equal(typeof st.mainApis['lead-A'].updatedAt, 'string', '分槽带 updatedAt');
  assert.deepEqual(st.mainApi, { provider: 'legacy-main', model: 'lg' }, '旧单键未被改写（只读 fallback，不参与分槽写入）');
  // 子代理请求：不写自己的槽、不覆写其 leader 槽
  await drain(await h.intercept({ provider: 'sub-api', model: 'sa', sessionId: 'sub-A1' }, okNext, rt, null, { ledgerFile: LEDGER_TMP }));
  st = h.readState();
  assert.equal(st.mainApis['sub-A1'], undefined, '子代理请求不写分槽');
  assert.equal(st.mainApis['lead-A'].provider, 'api-A', '子代理请求不覆写 leader 槽');
  // 读取顺序：无请求在场时，子代理按 parentSession 链根读 leader-A 槽
  const reqCtxSub = { identity: { kind: 'subagent', sessionId: 'sub-A1' }, isMainDialogue: false, rt };
  assert.equal(h.resolveLeaderSessionId(reqCtxSub), 'lead-A', 'parentSession 链根解析为 leader-A');
  const q = h.maintainQueue(reqCtxSub);
  assert.equal(q.find((e) => h.keyOf(e) === 'api-A::a').available, true, '子代理建队按 mainApis[lead-A] 命中 mainAPI');
  // 旧单键 fallback：新档缺失时仍可读（迁移口径：不删除、只作 fallback）
  h.writeState({ mainApi: { provider: 'legacy-main', model: 'lg' } });
  assert.equal(h.keyOf(h.resolveMainApiForQueue({ identity: { kind: 'unknown', sessionId: '' } })), 'legacy-main::lg', '旧单键只读 fallback 仍生效');
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
});

// —— v4.16：②尝试前历史标注＋③计数口径（用户批准 2026-11-21，两项均纯展示：不改行为、不改 available 判定、
//    不剔除任何 API）——模块级 lastFailureByApi 跨用例共享，两组用例先 clear 隔离 ——

test('T1 历史标注（②）: 从未试过无标注；失败后再尝试同 API 带 code 简述；成功后清除；超长截断；UNAVAILABLE 显示名', async () => {
  writeFixture([{ provider: 'mark-a', model: 'ma1' }, { provider: 'mark-b', model: 'mb1' }]);
  h.saveRegistry([]);
  h.writeState({ mainApi: null });
  h.lastFailureByApi.clear();
  let aCalls = 0;
  const next = async (p) => {
    if (p.provider === 'mark-a') { aCalls += 1; if (aCalls === 1) throw new Error('429 限流了'); return iterOf([okChunk, stopChunk]); }
    throw new Error('no such provider');
  };
  // 直调 handleDisallowed（reqCtx 缺省）：队列＝允许清单 mark-a、mark-b；round1 两项全失败，round2 mark-a 成功
  const res = await h.handleDisallowed({ provider: 'mark-req', model: 'mr', sessionId: 's-t1' }, next, null, null, { sleepMs: 5, firstChunkTimeoutMs: 500, ledgerFile: LEDGER_TMP });
  const out = [];
  for await (const c of res) out.push(c);
  assert.equal(out[out.length - 1].reason.kind, 'stop', 'mark-a 第二轮成功收尾');
  const tryA = logs.filter((l) => l.includes('正在尝试 mark-a / ma1'));
  assert.equal(tryA.length, 2, `mark-a 两轮各一条尝试提示（实际 ${tryA.length} 条）`);
  assert.ok(!tryA[0].includes('上次失败'), `从未试过：首轮无标注（实际：${tryA[0]}）`);
  assert.ok(tryA[1].includes('上次失败：UNKNOWN 429 限流了'), `失败后再尝试带 code＋摘要标注（实际：${tryA[1]}）`);
  assert.ok(!logs.some((l) => l.includes('mark-b') && l.includes('上次失败')), '首轮从未试过的 mark-b 全程无标注');
  assert.ok(h.lastFailureByApi.has('mark-b::mb1'), '仍失败的 mark-b 保留最近失败记录');
  assert.ok(!h.lastFailureByApi.has('mark-a::ma1'), '成功后清除（下次尝试不再标注）');
  // 定长摘要（超长截断）与 UNAVAILABLE 显示名（纯函数直测）
  h.recordApiFailure({ provider: 't1-long', model: 'L' }, { code: 'PI_AI_ERROR', message: 'x'.repeat(200) });
  const longNote = h.lastFailureNoteOf({ provider: 't1-long', model: 'L' });
  assert.ok(/^（上次失败：PI_AI_ERROR x{60}…）$/.test(longNote), `超长摘要截断为 60 字＋省略号（实际长度 ${longNote.length}：${longNote.slice(0, 24)}…）`);
  assert.equal(longNote.length, '（上次失败：'.length + 'PI_AI_ERROR '.length + h.FAILURE_BRIEF_MAX + 2, `简述定长（前缀+code 空格+60 字+省略号+右括号）`);
  h.recordApiFailure({ provider: 't1-un', model: 'U' }, { code: 'UNAVAILABLE', message: 'whatever' });
  assert.equal(h.lastFailureNoteOf({ provider: 't1-un', model: 'U' }), '（上次失败：未配置）', 'UNAVAILABLE 显示名＝未配置（用户例文案）');
  assert.equal(h.lastFailureNoteOf({ provider: 'never-tried', model: 'n1' }), '', '从未试过无标注（直测）');
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
});

test('T2 计数口径（③）: leader「可用 X 项（mainAPI）/ 共 Y 项（历史登记）」；子代理侧「（mainAPI＋允许清单）」；尝试前 commandText 同口径', async () => {
  // leader 侧：reqCtx.isMainDialogue=true＋requestApi 恒入列 → 队列可用恰 1 项（mainAPI）；GUI 走伪 session 捕获
  h.saveRegistry([]);
  h.writeState({ mainApi: null });
  h.lastFailureByApi.clear();
  const gui = [];
  const fakeSession = { append: (type, data) => { gui.push({ type, data }); } };
  const acL = new AbortController();
  setTimeout(() => acL.abort(), 60);
  await h.handleDisallowed(
    { provider: 'cnt-lead', model: 'cm', sessionId: 's-t2-lead' },
    async () => { throw new Error('boom'); }, null, acL.signal,
    { sleepMs: 5, firstChunkTimeoutMs: 100, ledgerFile: LEDGER_TMP },
    { isMainDialogue: true, requestApi: { provider: 'cnt-lead', model: 'cm' }, session: fakeSession, sessionId: 's-t2-lead', notified: new Set() },
  ).catch(() => {});
  const leadWait = logs.find((l) => l.includes('所有 API 路径均不可用'));
  assert.ok(leadWait && leadWait.includes('可用 1 项（mainAPI）/ 共 1 项（历史登记）'), `leader 等待提示口径（实际：${leadWait}）`);
  const leadTrying = gui.filter((g) => g.type === 'command/done').map((g) => g.data.text).find((t) => typeof t === 'string' && t.includes('正在尝试 cnt-lead'));
  assert.ok(leadTrying && leadTrying.includes('（第 1 轮，可用 1 项（mainAPI）/ 共 1 项（历史登记））'), `leader 尝试前 commandText 口径（实际：${leadTrying}）`);
  assert.ok(gui[0] && gui[0].type === 'command/run' && gui[1] && gui[1].type === 'command/done' && gui[0].data.commandId === gui[1].data.commandId, '伪 session 捕获到 command 事件对（通道未变）');
  logs.length = 0;
  // 子代理侧：直调无 reqCtx（→允许清单分支）→ 可用＝mainAPI＋允许清单（两项假清单成员）
  writeFixture([{ provider: 'cnt-sub-a', model: 'sa' }, { provider: 'cnt-sub-b', model: 'sb' }]);
  h.saveRegistry([]);
  h.writeState({ mainApi: null });
  const acS = new AbortController();
  setTimeout(() => acS.abort(), 60);
  await h.handleDisallowed({ provider: 'cnt-sub-a', model: 'sa', sessionId: 's-t2-sub' }, async () => { throw new Error('boom'); }, null, acS.signal, { sleepMs: 5, firstChunkTimeoutMs: 100, ledgerFile: LEDGER_TMP }).catch(() => {});
  const subWait = logs.find((l) => l.includes('所有 API 路径均不可用'));
  assert.ok(subWait && subWait.includes('可用 2 项（mainAPI＋允许清单）/ 共 2 项（历史登记）'), `子代理侧等待提示口径（实际：${subWait}）`);
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
});

// —— v4.17：中断收尾放行 DSH 原生流程自然闭环（设计决定（2026-11-21），规格 <内部档案> §5.1）——

test('V1 循环中 abort 放行原生流（①）: intercept 返回 next(payload) 的那条原生流，零自定义错误串，aborted 台账照落', async () => {
  writeFixture([{ provider: 'ghost-a', model: 'g1' }]);
  h.saveRegistry([]);
  h.writeState({ mainApi: null });
  const ledger = path.join(os.tmpdir(), `api-master-v1-${process.pid}-${Date.now()}.jsonl`);
  fs.rmSync(ledger, { force: true });
  const nativeAbortedChunk = { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted by caller' } } };
  const ORIG = 'abort-passthru';
  const origStreams = []; // 每次 next(原样 payload) 调用返回的流（abortExit 的放行调用也是其中之一）
  const ac = new AbortController();
  const next = async (p) => {
    if (ac.signal.aborted) { const s = iterOf([nativeAbortedChunk]); if (p.provider === ORIG) origStreams.push(s); return s; }
    throw new Error('boom');
  };
  setTimeout(() => ac.abort(), 100);
  let rejectedMsg = null;
  const res = await h.intercept({ provider: ORIG, model: 'am', sessionId: 's-v1' }, next, rtSub('s-v1'), ac.signal, { sleepMs: 5, firstChunkTimeoutMs: 200, ledgerFile: ledger, preLoopDelayMs: 0 }).catch((e) => { rejectedMsg = e.message; return null; });
  assert.equal(rejectedMsg, null, '不再以 throw 逃出 intercept');
  assert.ok(res && typeof res[Symbol.asyncIterator] === 'function', '返回的是流');
  assert.ok(origStreams.length >= 1, `abort 后发生过原样 payload 的原生放行调用（实际 ${origStreams.length} 次）`);
  assert.equal(res, origStreams[origStreams.length - 1], 'intercept 返回的就是 next(原样 payload) 最后返回的那条原生流（abortExit→return next(payload)）');
  const out = [];
  for await (const c of res) out.push(c);
  assert.deepEqual(out, [nativeAbortedChunk], '消费得原生 aborted finish 分片（宿主 adapterFailureChunk 同型）');
  assert.ok(!logs.some((l) => l.includes('llm-pre-send-aborted') || l.includes('api-master-aborted')), '零自定义错误串（新旧名均不得出现）');
  const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.event === 'aborted');
  assert.equal(rows.length, 1, 'aborted 台账恰一行');
  fs.rmSync(ledger, { force: true });
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
});

test('V2 replayable 已提交后失败（②）: 三形态均产出原生形状 finish 分片收尾，不 throw，源迭代器被关闭', async () => {
  // 形态 a：强制提交后源续读 finish{error} → 追加原生形状 error finish 分片（failure 透传源 failure）
  const failureA = { code: 'RATE_LIMIT', status: 429, message: 'later' };
  let returnsA = 0;
  const mkSrcA = () => ({ [Symbol.asyncIterator]() {
    const chunks = [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
      { type: 'usage', usage: { inputTokens: 2, outputTokens: 2 } },
      { type: 'usage', usage: { inputTokens: 3, outputTokens: 3 } },
      { type: 'finish', reason: { kind: 'error', failure: failureA } },
    ];
    let i = 0;
    return {
      next: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true, value: undefined }),
      return: () => { returnsA += 1; return Promise.resolve({ done: true, value: undefined }); },
    };
  } });
  const ra = await h.confirmSend({ provider: 'v2a', model: 'm' }, async () => mkSrcA(), 200, { ledgerFile: LEDGER_TMP, bufferBlocks: 2 });
  assert.equal(ra.ok, true, '超限强制提交');
  const outA = [];
  await (async () => { for await (const c of ra.result) outA.push(c); })(); // 不再 rejects
  assert.equal(outA.length, 5, '提交 3 块 + 后续 usage 1 块 + 原生形状分片');
  assert.deepEqual(outA[outA.length - 1], { type: 'finish', reason: { kind: 'error', failure: failureA } }, '原生形状 error finish 分片（failure 透传，不自造字段）');
  assert.equal(returnsA, 1, '源迭代器被关闭（closeIter→iter.return）');
  assert.ok(logs.some((l) => l.includes('流内失败')), '流内失败打印保留');
  // 形态 b：提交后源 next() 抛错 → 归一为原生形状 error finish 分片（裸 Error → code UNKNOWN）
  let returnsB = 0;
  const mkSrcB = () => ({ [Symbol.asyncIterator]() {
    let phase = 0;
    return {
      next: async () => {
        phase += 1;
        if (phase === 1) return { done: false, value: { type: 'block-start', index: 0, blockType: 'text' } };
        if (phase === 2) return { done: false, value: { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } } };
        if (phase === 3) return { done: false, value: { type: 'usage', usage: { inputTokens: 2, outputTokens: 2 } } };
        throw new Error('network cut');
      },
      return: () => { returnsB += 1; return Promise.resolve({ done: true, value: undefined }); },
    };
  } });
  const rb = await h.confirmSend({ provider: 'v2b', model: 'm' }, async () => mkSrcB(), 200, { ledgerFile: LEDGER_TMP, bufferBlocks: 2 });
  assert.equal(rb.ok, true, '超限强制提交');
  const outB = [];
  await (async () => { for await (const c of rb.result) outB.push(c); })(); // 不再 rejects
  assert.deepEqual(outB[outB.length - 1], { type: 'finish', reason: { kind: 'error', failure: { code: 'UNKNOWN', message: 'network cut' } } }, '裸 Error 归一 UNKNOWN（对照宿主 harnessErrorCode），不 throw');
  assert.equal(returnsB, 1, '源迭代器被关闭');
  // 形态 c：提交后 signal 中止 → kind 'aborted'
  const failureC = { code: 'RATE_LIMIT', status: 429, message: 'x' };
  const ac = new AbortController();
  const mkSrcC = () => ({ [Symbol.asyncIterator]() {
    const chunks = [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
      { type: 'usage', usage: { inputTokens: 2, outputTokens: 2 } },
      { type: 'finish', reason: { kind: 'error', failure: failureC } },
    ];
    let i = 0;
    return { next: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true, value: undefined }) };
  } });
  const rc = await h.confirmSend({ provider: 'v2c', model: 'm' }, async () => mkSrcC(), 200, { ledgerFile: LEDGER_TMP, bufferBlocks: 2, signal: ac.signal });
  assert.equal(rc.ok, true, 'confirmSend 期间未中止，正常提交');
  ac.abort(); // 提交后用户打断（meta.signal 同引用，replayable 读到的是实时状态）
  const outC = [];
  await (async () => { for await (const c of rc.result) outC.push(c); })();
  assert.deepEqual(outC[outC.length - 1], { type: 'finish', reason: { kind: 'aborted', failure: failureC } }, 'signal 已中止 → kind=aborted（源错误身份无关，对照宿主 :2423 判据）');
});

test('V3 观察流丢弃即关闭（③）: abort 弃置在观察的流时 iter.return 被调（对齐宿主 :2392-2397 惯例）', async () => {
  // 形态一：读挂死＋超时重发→中止——重发换流与中止弃置两处都关（fire-and-forget return 计数）
  let returns1 = 0;
  const next1 = async () => ({ [Symbol.asyncIterator]() { return {
    next: () => new Promise(() => {}), // 挂死读：靠 withTimeout 的真实定时器推进（macrotask，不饿死 abort 定时器）
    return: () => { returns1 += 1; return Promise.resolve({ done: true, value: undefined }); },
  }; } });
  const ac1 = new AbortController();
  setTimeout(() => ac1.abort(), 30);
  const r1 = await h.confirmSend({ provider: 'v3a', model: 'm' }, next1, 20, { signal: ac1.signal, streamRetries: Infinity, ledgerFile: LEDGER_TMP });
  assert.equal(r1.ok, false, '中止后失败返回');
  assert.equal(r1.err.code, 'ABORTED');
  assert.equal(returns1, 2, `换流一次＋中止弃置一次，iter.return 恰被调 2 次（实际 ${returns1}）`);
  // 形态二：aborted finish 分片到达且 signal 已中止（:933 弃置点）——确定性触发，不依赖定时器
  let returns2 = 0;
  const ac2 = new AbortController();
  let reads2 = 0;
  const next2 = async () => ({ [Symbol.asyncIterator]() { return {
    next: async () => {
      reads2 += 1;
      if (reads2 === 1) return { done: false, value: { type: 'reasoning-delta', index: 0, text: 'x' } };
      ac2.abort(); // 第二次读前中止：finish{aborted} 到达时 sig?.aborted 已真
      return { done: false, value: { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted by caller' } } } };
    },
    return: () => { returns2 += 1; return Promise.resolve({ done: true, value: undefined }); },
  }; } });
  const r2 = await h.confirmSend({ provider: 'v3b', model: 'm' }, next2, 5000, { signal: ac2.signal, streamRetries: Infinity, ledgerFile: LEDGER_TMP });
  assert.equal(r2.ok, false);
  assert.equal(r2.err.code, 'ABORTED');
  assert.equal(returns2, 1, 'aborted finish 弃置路径同样先关闭在观察流');
});

test('V4 give-up 出口原语（④）: errorFinishStream 返回单分片原生形状 error finish 流，不 throw', async () => {
  const lastFailure = { code: 'RATE_LIMIT', status: 429, providerRetryAfterMs: 600000, message: 'rate limited' };
  const out1 = [];
  await (async () => { for await (const c of h.errorFinishStream(lastFailure)) out1.push(c); })();
  assert.deepEqual(out1, [{ type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, providerRetryAfterMs: 600000, message: 'rate limited' } } }], '单分片、原生形状、failure 字段白名单逐字段透传（形状同 adapterFailureChunk）');
  // 裸 Error 归一 UNKNOWN；已中止 signal → kind 'aborted'（对照宿主 adapterFailureChunk :2423 判据）
  const ac = new AbortController();
  ac.abort();
  const out2 = [];
  await (async () => { for await (const c of h.errorFinishStream(new Error('boom'), ac.signal)) out2.push(c); })();
  assert.deepEqual(out2, [{ type: 'finish', reason: { kind: 'aborted', failure: { code: 'UNKNOWN', message: 'boom' } } }], 'Error 归一 UNKNOWN＋signal 已中止判 aborted');
  const a = h.errorFinishStream(lastFailure);
  const b = h.errorFinishStream(lastFailure);
  assert.notEqual(a, b, '每次调用返回独立的新流（出口原语可复用）');
});

// —— v4.18：同会话单飞门（用户批准 2026-11-21）／辅助请求分流／等待提示时间戳／无限循环复核 ——
// 判据来源：用户三条定案（逐字见 plugin/llm-pre-send/CHANGE_LOG.md v4.18 节）＋ reports/ABORT_LINGER_ANALYSIS.md
// §5（失效的不是中止机制，而是「signal 永不触发」的无主循环：未闭合 turn 的主请求与无 signal 所有者的
// GUI 辅助请求各起一条循环，全进程堆到 18 条）。S1-S5 的 leader 循环统一用「第 1 轮全失败、第 2 轮
// fake-beta 成功」的队列构造，保证「只起一个循环」与「胜出 API」两件事都可机检。

test('S1 单飞门①: 同 sessionId 并发两请求只起一个循环；后来者等胜出 API 后重发一次并返回自己的流', async () => {
  assert.equal(h.runningLoops.size, 0, '进入用例前登记表为空（前序用例无泄漏）');
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
  h.saveRegistry([]);
  h.writeState({ mainApi: null });
  const sid = 's-sf1';
  const ledger = path.join(os.tmpdir(), `api-master-s1-${process.pid}-${Date.now()}.jsonl`);
  fs.rmSync(ledger, { force: true });
  const leaderSent = [];
  const followerSent = [];
  let leaderRounds = 0;
  let followerRounds = 0;
  let betaCalls = 0;
  let signalLoopStarted;
  const loopStarted = new Promise((r) => { signalLoopStarted = r; });
  const leaderNext = async (p) => {
    leaderSent.push(p.provider);
    if (p.provider === 'fake-alpha') signalLoopStarted(); // 循环内首项（五次机会只发请求自带 API）：此刻单飞门必已开
    if (p.provider === 'fake-beta') { betaCalls += 1; if (betaCalls === 1) throw new Error('boom round1'); return iterOf([okChunk, stopChunk]); }
    throw new Error('boom');
  };
  const followerNext = async (p) => {
    followerSent.push(`${p.provider}/${p.model}/${p.mark ?? ''}`);
    return iterOf([{ type: 'text', text: 'follower-body' }, stopChunk]);
  };
  const leaderP = h.intercept({ provider: 'sf-lead', model: 'lm', sessionId: sid }, leaderNext, rtSub(sid), null, { sleepMs: 20, firstChunkTimeoutMs: 500, ledgerFile: ledger, preLoopDelayMs: 0, onRound: () => { leaderRounds += 1; } });
  await loopStarted;
  assert.ok(h.runningLoops.has(sid), 'leader 已登记单飞门');
  assert.equal(h.runningLoops.size, 1, '登记表恰一条（同会话唯一在跑循环）');
  const followerP = h.intercept({ provider: 'sf-follow', model: 'fm', sessionId: sid, mark: 'follow' }, followerNext, rtSub(sid), null, { sleepMs: 20, firstChunkTimeoutMs: 500, ledgerFile: ledger, preLoopDelayMs: 0, onRound: () => { followerRounds += 1; } });
  const [leaderRes, followerRes] = await Promise.all([leaderP, followerP]);
  const leaderOut = [];
  for await (const c of leaderRes) leaderOut.push(c);
  const followerOut = [];
  for await (const c of followerRes) followerOut.push(c);
  assert.equal(leaderOut[leaderOut.length - 1].reason.kind, 'stop', 'leader 循环成功收尾');
  assert.equal(logs.filter((l) => l.includes('开始寻找解决方案')).length, 1, `只起一个循环（实际 ${logs.filter((l) => l.includes('开始寻找解决方案')).length} 条进循环公告）`);
  assert.ok(leaderRounds >= 2, `leader 轮次 ≥2（实际 ${leaderRounds}）`);
  assert.equal(followerRounds, 0, '后来者从未进循环（onRound 零调用）');
  assert.deepEqual(followerSent, ['fake-beta/m2/follow'], '后来者按胜出 API 重发恰一次，且保留自己的 payload 其余字段');
  assert.equal(followerOut[0].text, 'follower-body', '返回的是后来者自己的流，不是 leader 的');
  assert.equal(followerOut[followerOut.length - 1].reason.kind, 'stop');
  assert.ok(leaderSent.includes('sf-lead') && leaderSent.includes('fake-beta'), 'leader 走过自己的队列与胜出 API');
  assert.equal(h.runningLoops.size, 0, '两请求结束后登记表清空（禁止泄漏）');
  fs.rmSync(ledger, { force: true });
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
});

test('S2 单飞门②: 后来者按胜出 API 重发失败 → errorFinishStream 收尾（不 throw、不另起循环）', async () => {
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
  h.saveRegistry([]);
  h.writeState({ mainApi: null });
  const sid = 's-sf2';
  const ledger = path.join(os.tmpdir(), `api-master-s2-${process.pid}-${Date.now()}.jsonl`);
  fs.rmSync(ledger, { force: true });
  let betaCalls = 0;
  let signalLoopStarted;
  const loopStarted = new Promise((r) => { signalLoopStarted = r; });
  const leaderNext = async (p) => {
    if (p.provider === 'fake-alpha') signalLoopStarted();
    if (p.provider === 'fake-beta') { betaCalls += 1; if (betaCalls === 1) throw new Error('boom round1'); return iterOf([okChunk, stopChunk]); }
    throw new Error('boom');
  };
  let followerCalls = 0;
  const followerNext = async () => { followerCalls += 1; throw new Error('follower resend failed'); };
  const leaderP = h.intercept({ provider: 'sf-lead2', model: 'lm', sessionId: sid }, leaderNext, rtSub(sid), null, { sleepMs: 20, firstChunkTimeoutMs: 500, ledgerFile: ledger, preLoopDelayMs: 0 });
  await loopStarted;
  assert.ok(h.runningLoops.has(sid), 'leader 在跑');
  const followerP = h.intercept({ provider: 'sf-follow2', model: 'fm', sessionId: sid }, followerNext, rtSub(sid), null, { sleepMs: 20, firstChunkTimeoutMs: 500, ledgerFile: ledger, preLoopDelayMs: 0 });
  const [, followerRes] = await Promise.all([leaderP, followerP]);
  const out = [];
  await (async () => { for await (const c of followerRes) out.push(c); })(); // 不 throw
  assert.equal(followerCalls, 1, '后来者只重发一次（confirmSend 单次调用）');
  assert.equal(out.length, 1, '单分片流');
  assert.equal(out[0].type, 'finish');
  assert.equal(out[0].reason.kind, 'error', '重发失败 → 原生形状 error finish 分片（v4.17 give-up 原语）');
  assert.equal(out[0].reason.failure.message, 'follower resend failed', 'failure 透传真实错误');
  assert.ok(!logs.some((l) => l.includes('开始寻找解决方案') && l.includes('sf-follow2')), '后来者未自起循环');
  assert.equal(h.runningLoops.size, 0, '登记表清空');
  fs.rmSync(ledger, { force: true });
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
});

test('S3 单飞门③: 在跑循环 abort → 后来者走 abortExit 口径放行原生流（不 throw、返回 next 返回值，台账 rounds=0）', async () => {
  writeFixture([{ provider: 'ghost-a', model: 'g1' }]);
  h.saveRegistry([]);
  h.writeState({ mainApi: null });
  const sid = 's-sf3';
  const ledger = path.join(os.tmpdir(), `api-master-s3-${process.pid}-${Date.now()}.jsonl`);
  fs.rmSync(ledger, { force: true });
  const nativeChunk = { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted by caller' } } };
  const followerStream = iterOf([nativeChunk]);
  const followerSent = [];
  let signalLoopStarted;
  const loopStarted = new Promise((r) => { signalLoopStarted = r; });
  const leaderNext = async (p) => { if (p.provider !== 'sf-lead3') signalLoopStarted(); throw new Error('boom'); };
  const followerNext = async (p) => { followerSent.push(p.provider); return followerStream; };
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 200);
  const leaderP = h.intercept({ provider: 'sf-lead3', model: 'lm', sessionId: sid }, leaderNext, rtSub(sid), ac.signal, { sleepMs: 20, firstChunkTimeoutMs: 100, ledgerFile: ledger, preLoopDelayMs: 0 });
  await loopStarted; // 循环内首项（ghost-a）：单飞门必已开
  assert.ok(h.runningLoops.has(sid), 'leader 在跑');
  const followerP = h.intercept({ provider: 'sf-follow3', model: 'fm', sessionId: sid }, followerNext, rtSub(sid), null, { sleepMs: 20, firstChunkTimeoutMs: 100, ledgerFile: ledger, preLoopDelayMs: 0 });
  const [leaderRes, followerRes] = await Promise.all([leaderP, followerP]);
  assert.equal(leaderRes, undefined, 'leader 的 abortExit 在 next 抛错形态下回落 undefined＝钩子放弃');
  assert.equal(followerRes, followerStream, '后来者返回的就是 next(原样 payload) 的返回值（放行原生流）');
  assert.deepEqual(followerSent, ['sf-follow3'], '放行的是原样 payload，不是胜出 API 适配版');
  const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.event === 'aborted');
  assert.equal(rows.length, 2, '台账两行：循环中止（leader）＋非循环放行（后来者）');
  assert.ok(rows.some((r) => r.rounds >= 1), 'leader 行 rounds ≥1（循环中止）');
  assert.ok(rows.some((r) => r.rounds === 0), '后来者行 rounds=0（非循环放行，不新增字段即与循环行可区分）');
  assert.equal(h.runningLoops.size, 0, '登记表清空');
  fs.rmSync(ledger, { force: true });
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
});

test('S4 身份 unknown 不开循环（v4.19 ⑥）: 无 sessionId / 会话查无 → 直接放行原生流，零循环零登记零分槽写入', async () => {
  writeFixture([{ provider: 'ghost-a', model: 'g1' }]);
  h.saveRegistry([]);
  h.writeState({ mainApi: null });
  const streams = [];
  const sent = [];
  const next = async (p) => { sent.push(p.provider); const s = iterOf([okChunk, stopChunk]); streams.push(s); return s; };
  const a = await h.intercept({ provider: 'no-sid-a', model: 'a' }, next, rtSub('s-sf4'));
  assert.equal(a, streams[streams.length - 1], '无 sessionId：返回 next(payload) 原生流');
  const b = await h.intercept({ provider: 'ghost-sid-b', model: 'b', sessionId: 's-ghost-missing' }, next, rtSub('s-sf4'));
  assert.equal(b, streams[streams.length - 1], '会话查无：同样直接放行原生流');
  assert.deepEqual(sent, ['no-sid-a', 'ghost-sid-b'], '原样 payload 各一次；无队列尝试、无重试');
  assert.equal(logs.filter((l) => l.includes('开始寻找解决方案')).length, 0, '零循环公告');
  assert.equal(h.runningLoops.size, 0, '身份 unknown 不登记单飞门');
  assert.equal(h.readState().mainApis, undefined, '身份 unknown 不写 mainAPI 分槽');
  assert.equal(h.resolveIdentity({ sessionId: 's-ghost-missing' }, rtSub('s-sf4')).kind, 'unknown', '查无会话判 unknown（v4.19 ⑥）');
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
});

test('S5 辅助/后台请求不排队（v4.19 ②）: purpose 非空一律不进循环、不等门、不重试，直接放行原生流', async () => {
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
  h.saveRegistry([]);
  h.writeState({ mainApi: null });
  // A：无在跑循环 → 直接 next(payload)，不登记、不进循环
  const passthruStream = iterOf([okChunk, stopChunk]);
  const passthruSent = [];
  const resA = await h.intercept({ provider: 'aux-a', model: 'am', sessionId: 's-sf5a', purpose: 'session-title' }, async (p) => { passthruSent.push(p.provider); return passthruStream; }, rtSub('s-sf5a'));
  assert.equal(resA, passthruStream, '返回 next(payload) 的原生流');
  assert.deepEqual(passthruSent, ['aux-a'], '放行原样 payload（不换 API）');
  assert.equal(logs.filter((l) => l.includes('开始寻找解决方案')).length, 0, '辅助请求不进循环');
  assert.equal(h.runningLoops.size, 0, '辅助请求不登记单飞门');
  // B：有主循环在跑 → 仍立即放行（不附到其结局、不等待、不按胜出 API 重发）
  const sid = 's-sf5b';
  const ledger = path.join(os.tmpdir(), `api-master-s5-${process.pid}-${Date.now()}.jsonl`);
  fs.rmSync(ledger, { force: true });
  const ac = new AbortController();
  const leaderNext = async () => { throw new Error('boom'); };
  // v4.21（feat/read-chain-live，2026-11-22）：S5 是基线最脆的时序用例——「leader 五发失败进循环开门」须在
  // sleep(40) 内完成；本机高负载下 3/3 超时（改前基线全量跑同样失败，与本分支改动无关；单跑 ~10ms 通过，
  // 诊断副本实测 B1 处 runningLoops.size=0、看门狗证明循环其后才开门）。两项加固不改判据语义（门是否存在，
  // 不测竞速）：①下方等待窗 40→1000ms；②看门狗 abort——断言失败致手动 abort 未执行时，泄漏循环会挂死
  // 整个进程、失败详情永不打印（node:test 汇总在进程收尾才输出），3 秒强制收口（unref 不拖进程退出）。
  setTimeout(() => { if (h.runningLoops.size > 0) ac.abort(); }, 3000).unref();
  const leaderP = h.intercept({ provider: 'sf-lead5', model: 'lm', sessionId: sid }, leaderNext, rtSub(sid), ac.signal, { loopWaitMs: 500, firstChunkTimeoutMs: 100, ledgerFile: ledger, preLoopDelayMs: 0 });
  await sleep(1000); // 等 leader 五发失败并进入大循环等待（v4.21：40→1000ms，高负载下开门可超 40ms；判据＝门存在，非竞速）
  assert.ok(h.runningLoops.has(sid), 'leader 循环在跑');
  const auxSent = [];
  const auxStream = iterOf([{ type: 'text', text: 'title' }, stopChunk]);
  const auxNext = async (p) => { auxSent.push(`${p.provider}/${p.model}/${p.purpose}`); return auxStream; };
  const auxStart = Date.now();
  const auxRes = await h.intercept({ provider: 'aux-b', model: 'am', sessionId: sid, purpose: 'session-title' }, auxNext, rtSub(sid), null, { sleepMs: 20, firstChunkTimeoutMs: 500, ledgerFile: ledger, preLoopDelayMs: 0 });
  const auxElapsed = Date.now() - auxStart;
  assert.equal(auxRes, auxStream, '返回辅助请求自己的原生流');
  assert.deepEqual(auxSent, ['aux-b/am/session-title'], '原样 payload 放行一次；未被胜出 API 改写、未重发');
  assert.ok(auxElapsed < 2000, `不等门（实际 ${auxElapsed}ms；leader 仍在轮间等待中——若等门须待其结局，远超 2 秒；v4.21：100→2000ms 同因高负载放宽，语义不变）`);
  assert.equal(h.runningLoops.size, 1, '辅助请求不并入/不清空 leader 的单飞门');
  ac.abort();
  await leaderP.catch(() => {});
  assert.equal(h.runningLoops.size, 0, 'leader 中止后登记表清空');
  // C：放行失败不重试、不落台账：next 抛错 → 钩子放弃（undefined），仅一次调用
  let auxCalls = 0;
  const resC = await h.intercept({ provider: 'aux-c', model: 'am', sessionId: 's-sf5c', purpose: 'compaction' }, async () => { auxCalls += 1; throw new Error('aux boom'); }, rtSub('s-sf5c'));
  assert.equal(resC, undefined, 'next 抛错形态＝钩子放弃（宿主原生派发，失败由宿主报错）');
  assert.equal(auxCalls, 1, '不重试');
  assert.equal(h.readState().mainApis, undefined, '辅助请求不写 mainAPI 分槽');
  fs.rmSync(ledger, { force: true });
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
});

test('R1 无限循环复核（v4.18 ①）: 无轮数上限常量/环境变量生效点；signal 中止即退出、零 give-up 行', async () => {
  assert.equal(h.DEFAULT_MAX_ROUNDS, undefined, 'DEFAULT_MAX_ROUNDS 不存在');
  assert.equal(h.maxRoundsOf, undefined, 'maxRoundsOf 不存在');
  writeFixture([{ provider: 'ghost-a', model: 'g1' }]);
  h.saveRegistry([]);
  h.writeState({ mainApi: null });
  const ledger = path.join(os.tmpdir(), `api-master-r1-${process.pid}-${Date.now()}.jsonl`);
  fs.rmSync(ledger, { force: true });
  process.env.API_MASTER_MAX_ROUNDS = '1'; // 若仍存在读取点，round 会在 1 轮后 give-up
  let rounds = 0;
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 80);
  try {
    await h.handleDisallowed({ provider: 'r1-req', model: 'r1', sessionId: 's-r1' }, async () => { throw new Error('no such provider'); }, null, ac.signal, { loopWaitMs: 5, firstChunkTimeoutMs: 100, ledgerFile: ledger, onRound: () => { rounds += 1; } }).catch(() => {});
  } finally {
    delete process.env.API_MASTER_MAX_ROUNDS;
  }
  assert.ok(rounds >= 5, `设 API_MASTER_MAX_ROUNDS=1 仍继续多轮（实际 ${rounds} 轮）——无上限`);
  const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(!rows.some((r) => r.event === 'give-up'), '零 give-up 行（放弃台账构造不存在）');
  const aborted = rows.filter((r) => r.event === 'aborted');
  assert.equal(aborted.length, 1, 'abort 恰一行');
  assert.ok(aborted[0].rounds >= 2, `中止发生在循环内（rounds=${aborted[0].rounds}）`);
  fs.rmSync(ledger, { force: true });
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
});

test('W1 等待提示时间戳＋去重窗口（v4.18 ③／v4.19 ③）: stdout 与 commandText 句首各缀 [HH:mm:ss]；去重键剥离时间戳；同文案 5 秒内被压、5 秒后可显示', async () => {
  writeFixture([{ provider: 'ts-a', model: 'ta' }]);
  h.saveRegistry([]);
  h.writeState({ mainApi: null });
  const gui = [];
  const fakeSession = { append: (type, data) => { gui.push({ type, data }); } };
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 60);
  await h.handleDisallowed({ provider: 'ts-req', model: 'tr', sessionId: 's-w1' }, async () => { throw new Error('boom'); }, null, ac.signal, { sleepMs: 5, firstChunkTimeoutMs: 100, ledgerFile: LEDGER_TMP }, { session: fakeSession, sessionId: 's-w1', notified: new Set() }).catch(() => {});
  const waitLines = logs.filter((l) => l.includes('所有 API 路径均不可用'));
  assert.ok(waitLines.length >= 1, '等待提示照发');
  assert.match(waitLines[0], /^\[api-master\] \[\d{2}:\d{2}:\d{2}\] 所有 API 路径均不可用，等待 \d+ 秒后重试（第 1 轮，/, `stdout 句首时间戳（实际：${waitLines[0]}）`);
  const waitDone = gui.filter((g) => g.type === 'command/done').map((g) => g.data.text).find((t) => typeof t === 'string' && t.includes('所有 API 路径均不可用'));
  assert.ok(waitDone, 'GUI 通道有等待提示');
  assert.match(waitDone, /^\[\d{2}:\d{2}:\d{2}\] 所有 API 路径均不可用，等待 \d+ 秒后重试/, `commandText 句首时间戳（实际：${waitDone}）`);
  assert.equal(h.stripTimePrefix('[23:59:59] 所有 API 路径均不可用'), '所有 API 路径均不可用', '去重键剥离时间戳前缀');
  // v4.19 ③（用户选择「改成 5 秒」）：重试六类文案窗口＝5000ms（原 300.5 秒）——5 秒内仅时间戳不同仍被压，
  // 越过 5 秒后同文案可再次显示（原实现要静默 5 分半，NOTICE_DEDUP_ANALYSIS §5 的事实判定）。
  assert.equal(h.NOTICE_DEDUP_WINDOW_MS, 5000, '去重窗口常量＝5000ms（v4.19 ③）');
  const arr = [];
  const s2 = { append: (type, data) => { arr.push({ type, data }); } };
  const text = (ts) => `${ts} 所有 API 路径均不可用，等待 5 秒后重试（第 1 轮，可用 1 项（mainAPI）/ 共 1 项（历史登记））`;
  h.emitNotice(text('[10:00:00]'), { session: s2, sessionId: 's-w1-dedup', kind: 'wait', delayMs: 0 });
  h.emitNotice(text('[10:00:01]'), { session: s2, sessionId: 's-w1-dedup', kind: 'wait', delayMs: 0 });
  assert.equal(arr.length, 2, '5 秒窗口内仅时间戳不同的同文案仍被压（一对 command/run+done）');
  await sleep(5200); // 越过 v4.19 的 5000ms 窗口
  h.emitNotice(text('[10:00:10]'), { session: s2, sessionId: 's-w1-dedup', kind: 'wait', delayMs: 0 });
  assert.equal(arr.length, 4, '5 秒窗口过后同文案可再次显示（v4.19 ③：原 300.5 秒静默消除）');
  writeFixture([{ provider: 'fake-alpha', model: 'm1' }, { provider: 'fake-beta', model: 'm2' }]);
});

// —— v4.20（设计决定（2026-11-22），三项一单）——
// 设计决定：①「子代理必须能够实时获取其主对话leader的实时mainAPI，也就是说，如果leader切换了API，
// 那么该api以后会实时进入其旗下所有子代理的可用范围」；②「如果子代理的可用队列更新了，也应立即生效」；
// ③「大循环中每个api是否也应允许尝试3次，避免偶然网络抖动带来的误判」＋本轮选定「3 次，只对网络类错误」。
// 判据三条：A 身份编排（子代理队列＝leader 分槽＋允许清单＋本请求 payload，leader 分槽在前并随读随变）；
// B 等待分段（可用集合或 leader 分槽一变即提前醒，不等满 waitMs）；C 每 API 每轮 3 次只对网络类错误
// （确定性错误首次失败即换；每次尝试都进 tried，带 attempt／failureClass）。

test('U1 子代理队列身份编排（v4.20 A）: leader=deepseek、子代理自身=zai、允许清单为空 → 队列同时含两者且 leader 分槽在前', async () => {
  writeFixture([]); // 允许清单为空（派单指定场景）
  h.saveRegistry([]);
  h.writeState({ mainApi: null });
  const rtU1 = { ctx: { get: (n) => (n === 'sessions' ? { list: () => [
    { id: 'lead-u1', header: { id: 'lead-u1', isSeeded: false } },
    { id: 'sub-u1', header: { id: 'sub-u1', origin: 'subagent', delegationDepth: 1, parentSession: 'lead-u1' } },
  ] } : undefined) } };
  const okNext = async () => iterOf([okChunk, stopChunk]);
  const drain = async (r) => { const out = []; for await (const c of r) out.push(c); return out; };
  await drain(await h.intercept({ provider: 'deepseek-ai', model: 'deepseek-v4', sessionId: 'lead-u1' }, okNext, rtU1, null, { ledgerFile: LEDGER_TMP }));
  const slot = h.readState().mainApis?.['lead-u1'];
  assert.deepEqual({ provider: slot?.provider, model: slot?.model }, { provider: 'deepseek-ai', model: 'deepseek-v4' }, 'leader 请求把 mainAPI 写入分槽（v4.19 ⑤ 写入口不变）');
  const reqCtxSub = { identity: { kind: 'subagent', sessionId: 'sub-u1' }, isMainDialogue: false, requestApi: { provider: 'zai-coding-cn', model: 'glm-5.3' }, rt: rtU1 };
  const q = h.maintainQueue(reqCtxSub);
  const avail = q.filter((e) => e.available).map((e) => h.keyOf(e));
  assert.deepEqual(avail, ['deepseek-ai::deepseek-v4', 'zai-coding-cn::glm-5.3'], `子代理队列同时含 leader API 与本请求 API，且 leader 分槽在前（实际 ${JSON.stringify(avail)}）`);
  assert.deepEqual(h.queueSourcesOf(q), { 'deepseek-ai::deepseek-v4': 'leader-slot', 'zai-coding-cn::glm-5.3': 'request-payload' }, '每项来源标注：leader-slot／request-payload（修复前子代理自身 API 占住 mainAPI 位置，leader API 进不了队列）');
  const qLead = h.maintainQueue({ identity: { kind: 'lead', sessionId: 'lead-u1' }, isMainDialogue: true, requestApi: { provider: 'deepseek-ai', model: 'deepseek-v4' }, rt: rtU1 });
  assert.deepEqual(qLead.filter((e) => e.available).map((e) => h.keyOf(e)), ['deepseek-ai::deepseek-v4'], 'leader 队列仍只有 mainAPI（v4.12 设计决定不动）');
});

test('U2 leader 切第三个 API 后子代理队列随读随变（v4.20 A）: 每次建队实时读分槽，不是首请求快照', async () => {
  writeFixture([]);
  h.saveRegistry([]);
  h.writeState({ mainApi: null });
  const rtU2 = { ctx: { get: (n) => (n === 'sessions' ? { list: () => [
    { id: 'lead-u2', header: { id: 'lead-u2', isSeeded: false } },
    { id: 'sub-u2', header: { id: 'sub-u2', origin: 'subagent', delegationDepth: 1, parentSession: 'lead-u2' } },
  ] } : undefined) } };
  const okNext = async () => iterOf([okChunk, stopChunk]);
  const drain = async (r) => { const out = []; for await (const c of r) out.push(c); return out; };
  const subCtx = () => ({ identity: { kind: 'subagent', sessionId: 'sub-u2' }, isMainDialogue: false, requestApi: { provider: 'zai-coding-cn', model: 'glm-5.3' }, rt: rtU2 });
  await drain(await h.intercept({ provider: 'api-one', model: 'm1', sessionId: 'lead-u2' }, okNext, rtU2, null, { ledgerFile: LEDGER_TMP }));
  assert.deepEqual(h.maintainQueue(subCtx()).filter((e) => e.available).map((e) => h.keyOf(e)), ['api-one::m1', 'zai-coding-cn::glm-5.3'], '第一次建队：分槽 api-one 在前、本请求 API 在后');
  await drain(await h.intercept({ provider: 'api-two', model: 'm2', sessionId: 'lead-u2' }, okNext, rtU2, null, { ledgerFile: LEDGER_TMP }));
  await drain(await h.intercept({ provider: 'api-three', model: 'm3', sessionId: 'lead-u2' }, okNext, rtU2, null, { ledgerFile: LEDGER_TMP }));
  const avail3 = h.maintainQueue(subCtx()).filter((e) => e.available).map((e) => h.keyOf(e));
  assert.deepEqual(avail3, ['api-three::m3', 'zai-coding-cn::glm-5.3'], `leader 切到第三个 API 后子代理队列随读随变（实际 ${JSON.stringify(avail3)}）`);
  assert.ok(!avail3.includes('api-one::m1') && !avail3.includes('api-two::m2'), '旧 leader API 不再可用（若持首请求快照则仍是 api-one）');
});

test('U3 等待中变化提前醒（v4.20 B）: 可用集合变化／leader 分槽变化 → 不等满 waitMs 立即进下一轮', async () => {
  const ledger = path.join(os.tmpdir(), `api-master-u3-${process.pid}-${Date.now()}.jsonl`);
  fs.rmSync(ledger, { force: true });
  // 阶段一：允许清单在等待中新增 API → 可用集合变化即提前醒来，下一轮打到新 API 成功
  writeFixture([{ provider: 'w-a', model: 'wa' }]);
  h.saveRegistry([]);
  h.writeState({ mainApi: null });
  const sent1 = [];
  let calls1 = 0;
  const nextA = async (p) => {
    calls1 += 1;
    sent1.push(`${p.provider}/${p.model}`);
    if (p.provider === 'w-new') return iterOf([okChunk, stopChunk]);
    if (calls1 === 1) setTimeout(() => writeFixture([{ provider: 'w-a', model: 'wa' }, { provider: 'w-new', model: 'wn' }]), 10);
    throw new Error('boom');
  };
  const t0 = Date.now();
  const res1 = await h.handleDisallowed({ provider: 'w-req', model: 'wr', sessionId: 's-u3' }, nextA, null, null, { loopWaitMs: 60000, loopWaitSegmentMs: 40, firstChunkTimeoutMs: 100, ledgerFile: ledger });
  for await (const c of res1) { void c; }
  const elapsed1 = Date.now() - t0;
  assert.ok(elapsed1 < 5000, `可用集合变化后不等满 waitMs=60000ms（实际 ${elapsed1}ms；修复前必睡满 60 秒）`);
  assert.ok(sent1.includes('w-new/wn'), `醒来后下一轮尝试了新增 API（实际 ${JSON.stringify(sent1)}）`);
  const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.event === 'round');
  assert.ok(rows.length >= 2, `台账至少两轮（提前醒后立即重试；实际 ${rows.length} 行）`);
  assert.deepEqual(rows[0].sources, { 'w-a::wa': 'allowlist' }, '轮台账带来源标注（v4.20：allowlist）');
  // 阶段二：子代理侧 leader 分槽在等待中被写入 → 分槽键变化即提前醒来
  writeFixture([]); // 允许清单为空：队列里只有本请求 payload
  h.saveRegistry([]);
  h.writeState({ mainApi: null });
  const rtU3 = { ctx: { get: (n) => (n === 'sessions' ? { list: () => [
    { id: 'lead-u3', header: { id: 'lead-u3', isSeeded: false } },
    { id: 'sub-u3', header: { id: 'sub-u3', origin: 'subagent', delegationDepth: 1, parentSession: 'lead-u3' } },
  ] } : undefined) } };
  const reqCtxU3 = { identity: { kind: 'subagent', sessionId: 'sub-u3' }, isMainDialogue: false, requestApi: { provider: 'own-api', model: 'om' }, rt: rtU3 };
  const sent2 = [];
  let calls2 = 0;
  const nextB = async (p) => {
    calls2 += 1;
    sent2.push(`${p.provider}/${p.model}`);
    if (p.provider === 'slot-new') return iterOf([okChunk, stopChunk]);
    if (calls2 === 1) {
      setTimeout(() => { h.writeLeaderMainApi({ identity: { kind: 'lead', sessionId: 'lead-u3' }, rt: rtU3 }, { provider: 'slot-new', model: 'sn' }, 'payload'); }, 10);
    }
    throw new Error('boom');
  };
  const t1 = Date.now();
  const res2 = await h.handleDisallowed({ provider: 'own-api', model: 'om', sessionId: 'sub-u3' }, nextB, rtU3, null, { loopWaitMs: 60000, loopWaitSegmentMs: 40, firstChunkTimeoutMs: 100, ledgerFile: ledger }, reqCtxU3);
  for await (const c of res2) { void c; }
  const elapsed2 = Date.now() - t1;
  assert.ok(elapsed2 < 5000, `leader 分槽变化后不等满 waitMs=60000ms（实际 ${elapsed2}ms）`);
  assert.ok(sent2.includes('slot-new/sn'), `醒来后下一轮先试 leader 分槽 API（实际 ${JSON.stringify(sent2)}）`);
  fs.rmSync(ledger, { force: true });
});

test('U4 每 API 每轮 3 次（仅网络类）（v4.20 C）: 网络类 3 次才换、确定性 1 次即换；tried 逐次入账', async () => {
  assert.equal(h.LOOP_WAIT_MS, 300000, '用户亲定 5 分钟一行不动');
  assert.equal(h.API_ATTEMPT_MAX, 3, '用户选定「3 次」');
  assert.equal(h.LOOP_WAIT_SEGMENT_MS, 3000, '分段步长只决定检查频率（不是时长上限）');
  // 分类表逐条直测（网络类／确定性类）
  assert.equal(h.failureClassOf({ code: 'TIMEOUT', message: 'x' }), 'network', '单次读超时 → 网络类');
  assert.equal(h.failureClassOf({ code: 'EMPTY_RESPONSE', message: 'empty-stream' }), 'network', '空流 → 网络类');
  assert.equal(h.failureClassOf({ code: 'ECONNRESET', message: 'reset' }), 'network', 'ECONNRESET → 网络类');
  assert.equal(h.failureClassOf({ status: 503, message: 'bad gateway' }), 'network', '5xx → 网络类');
  assert.equal(h.failureClassOf({ message: 'socket hang up' }), 'network', '文本形态传输错误 → 网络类');
  assert.equal(h.failureClassOf({ code: 'RATE_LIMIT', status: 429, message: 'limit' }), 'deterministic', '限流 → 确定性');
  assert.equal(h.failureClassOf({ code: '1308', message: '限流' }), 'deterministic', '业务限流码 1308 → 确定性');
  assert.equal(h.failureClassOf({ status: 401, message: 'unauthorized' }), 'deterministic', '401 → 确定性');
  assert.equal(h.failureClassOf({ code: 'UNAVAILABLE', message: 'Provider is not configured' }), 'deterministic', '未配置 → 确定性');
  assert.equal(h.failureClassOf({ status: 400, message: 'max_tokens 非法' }), 'deterministic', '400 参数 → 确定性');
  assert.equal(h.failureClassOf({ code: 'PI_AI_ERROR', message: 'other' }), 'deterministic', '未知码不放宽 → 确定性');
  // 行为：五个 API 一轮全失败——三个网络类各试 3 次、两个确定性各试 1 次；第二轮 net-a 成功
  writeFixture([
    { provider: 'net-a', model: 'na' }, { provider: 'srv-a', model: 'sa' }, { provider: 'empty-a', model: 'ea' },
    { provider: 'limit-a', model: 'la' }, { provider: 'cfg-a', model: 'ca' },
  ]);
  h.saveRegistry([]);
  h.writeState({ mainApi: null });
  const ledger = path.join(os.tmpdir(), `api-master-u4-${process.pid}-${Date.now()}.jsonl`);
  fs.rmSync(ledger, { force: true });
  const counts = new Map();
  let phase = 1;
  const next = async (p) => {
    counts.set(p.provider, (counts.get(p.provider) ?? 0) + 1);
    if (p.provider === 'net-a' && phase === 2) return iterOf([okChunk, stopChunk]);
    if (p.provider === 'empty-a') return iterOf([]); // 空流
    if (p.provider === 'net-a') throw Object.assign(new Error('connection reset by peer'), { code: 'ECONNRESET' });
    if (p.provider === 'srv-a') throw Object.assign(new Error('bad gateway'), { status: 503 });
    if (p.provider === 'limit-a') throw Object.assign(new Error('rate limited'), { code: 'RATE_LIMIT', status: 429 });
    if (p.provider === 'cfg-a') throw new Error('Provider is not configured');
    throw new Error('boom');
  };
  const res = await h.handleDisallowed({ provider: 'u4-req', model: 'ur', sessionId: 's-u4' }, next, null, null, { loopWaitMs: 5, firstChunkTimeoutMs: 100, ledgerFile: ledger, onRound: (r) => { if (r >= 2) phase = 2; } });
  const out = [];
  for await (const c of res) out.push(c);
  assert.equal(out[out.length - 1].reason.kind, 'stop', '第二轮 net-a 成功收尾');
  assert.equal(counts.get('net-a'), 4, `网络类：首轮 3 次＋次轮成功 1 次（实际 ${counts.get('net-a')}）`);
  assert.equal(counts.get('srv-a'), 3, `5xx 同属网络类：3 次（实际 ${counts.get('srv-a')}）`);
  assert.equal(counts.get('empty-a'), 3, `空流同属网络类：3 次（实际 ${counts.get('empty-a')}）`);
  assert.equal(counts.get('limit-a'), 1, `限流（确定性）：首轮只 1 次即换（实际 ${counts.get('limit-a')}）`);
  assert.equal(counts.get('cfg-a'), 1, `未配置（确定性）：首轮只 1 次即换（实际 ${counts.get('cfg-a')}）`);
  const roundRows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.event === 'round');
  assert.ok(roundRows.length >= 2, `台账至少两轮（实际 ${roundRows.length}）`);
  assert.equal(roundRows[0].tried.length, 11, `首轮 tried 逐次入账：3+3+3+1+1=11（实际 ${roundRows[0].tried.length}）`);
  const tries = (key) => roundRows[0].tried.filter((t) => t.api === key).map((t) => [t.attempt, t.failureClass]);
  assert.deepEqual(tries('net-a::na'), [[1, 'network'], [2, 'network'], [3, 'network']], '网络类：同 API 3 次、每次带 attempt 与 failureClass');
  assert.deepEqual(tries('limit-a::la'), [[1, 'deterministic']], '确定性：1 次即换');
  assert.deepEqual(roundRows[0].sources, { 'net-a::na': 'allowlist', 'srv-a::sa': 'allowlist', 'empty-a::ea': 'allowlist', 'limit-a::la': 'allowlist', 'cfg-a::ca': 'allowlist' }, '轮台账来源标注齐全（直调口径：allowlist）');
  assert.ok(logs.some((l) => l.includes('网络类重试 2/3')), '重试提示可见（stdout：网络类重试 2/3）');
  assert.ok(logs.some((l) => l.includes('正在尝试 limit-a / la') && !l.includes('网络类重试')), '确定性 API 无重试提示（1 次即换）');
  fs.rmSync(ledger, { force: true });
});

// —— v4.21（设计决定（2026-11-21） 23:57「子代理必须能够实时获取其主对话leader的实时mainAPI，也就是说，如果
// leader切换了API，那么该api以后会实时进入其旗下所有子代理的可用范围」；缺陷取证
// reports/SWITCH_NOT_PROPAGATED.md §6/§9.3——07a2aaa0 实测：leader 请求 payload 命中即返回、永不查
// model.current()；leaderSlotKeyOf 对 leader 返回空串使等待期键签名恒等；reqCtx.requestApi 冻结使
// 可用键签名复用旧值）——读链五条判据：——
const rtLeadModel = (sid, currentImpl) => ({ ctx: { get: (n) => {
  if (n === 'agents') return { get: (id) => (id === sid ? { id, model: { current: currentImpl } } : undefined) };
  if (n === 'sessions') return { list: () => [{ id: sid, header: { id: sid, isSeeded: false } }] };
  return undefined;
} } });


test('X2 leaderSlotKeyOf 非空且随切换变化（v4.21 R2）: leader 返回本会话当前路由键（v4.20 恒空串→等待期判据③失效），切换后键变化；服务不可得回落 payload 键', () => {
  h.saveRegistry([]);
  h.writeState({ mainApi: null });
  let current = { provider: 'old-p', model: 'old-m' };
  const rt = rtLeadModel('s-x2', () => current);
  const reqCtx = { identity: { kind: 'lead', sessionId: 's-x2' }, isMainDialogue: true, payload: { provider: 'old-p', model: 'old-m', sessionId: 's-x2' }, rt };
  const k1 = h.leaderSlotKeyOf(reqCtx);
  assert.notEqual(k1, '', 'leader 返回非空键（v4.20 返回空串——SWITCH_NOT_PROPAGATED §6.4③ 等待期键签名恒等）');
  assert.equal(k1, 'old-p::old-m', '键＝本会话当前路由');
  current = { provider: 'new-p', model: 'new-m' };
  const k2 = h.leaderSlotKeyOf(reqCtx);
  assert.equal(k2, 'new-p::new-m', '切换后键变化（R4 惰性求值：同一 reqCtx 两次访问拿不同值）');
  const reqCtxNoSvc = { identity: { kind: 'lead', sessionId: 's-x2b' }, payload: { provider: 'pay-p', model: 'pm', sessionId: 's-x2b' }, rt: { ctx: { get: () => undefined } } };
  assert.equal(h.leaderSlotKeyOf(reqCtxNoSvc), 'pay-p::pm', '服务不可得：回落本请求 payload 键（仍非空）');
  assert.equal(h.leaderSlotKeyOf({ identity: { kind: 'subagent', sessionId: 's-x2c' } }), '', '子代理无分槽时仍空（现行为不回归）');
});

test('X3 等待段中 leader 切换 → 唤醒并跟随新 API（v4.21 R1+R2+R3 端到端）: 不等满 waitMs，下一轮即试新 API，旧 API 不再被烧', async () => {
  writeFixture([]);
  h.saveRegistry([]);
  h.writeState({ mainApi: null });
  const ledger = path.join(os.tmpdir(), `api-master-x3-${process.pid}-${Date.now()}.jsonl`);
  fs.rmSync(ledger, { force: true });
  let current = { provider: 'bedrock-x', model: 'old' };
  const rt = rtLeadModel('s-x3', () => current);
  const sent = [];
  const next = async (p) => {
    sent.push(`${p.provider}/${p.model}`);
    if (p.provider === 'oc-new') return iterOf([okChunk, stopChunk]);
    if (sent.length === 6) current = { provider: 'oc-new', model: 'flash' }; // 第 6 次＝循环第 1 轮尝试（循环已在跑）：此刻同步切换——07a2aaa0 场景「循环运行中切 API」
    throw new Error('Provider is not configured');
  };
  const t0 = Date.now();
  const res = await h.intercept({ provider: 'bedrock-x', model: 'old', sessionId: 's-x3' }, next, rt, null, { loopWaitMs: 60000, loopWaitSegmentMs: 40, firstChunkTimeoutMs: 200, ledgerFile: ledger, preLoopDelayMs: 0 });
  const out = [];
  for await (const c of res) out.push(c);
  const elapsed = Date.now() - t0;
  assert.equal(out[out.length - 1].reason.kind, 'stop', '最终在新 API 上成功');
  assert.ok(elapsed < 5000, `等待段检测到切换即唤醒（实际 ${elapsed}ms；修复前＝两条判据都看不见切换，睡满注入的 60000ms 后继续烧旧 API）`);
  assert.ok(sent.includes('oc-new/flash'), `醒来后下一轮试了新 API（实际 ${JSON.stringify(sent)}）`);
  const oldTries = sent.filter((s) => s === 'bedrock-x/old').length;
  assert.equal(oldTries, 6, `旧 API 恰好队内五发＋循环第 1 轮共 6 次后不再被烧（实际 ${oldTries} 次）`);
  assert.equal(sent[sent.length - 1], 'oc-new/flash', '末次尝试＝新 API');
  const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const sw = rows.filter((r) => r.event === 'switch-followed');
  assert.equal(sw.length, 1, 'switch-followed 台账恰一行（等待段多次重建不重复落）');
  assert.equal(sw[0].roundsSinceSwitch, 1, 'roundsSinceSwitch＝1（第 1 轮烧完后的等待段跟随）');
  assert.deepEqual(sw[0].from, { provider: 'bedrock-x', model: 'old' }, 'from＝被覆盖的旧值');
  assert.deepEqual(sw[0].to, { provider: 'oc-new', model: 'flash' }, 'to＝新值');
  assert.equal(sw[0].sessionId, 's-x3', 'sessionId＝leader 会话');
  const roundRows = rows.filter((r) => r.event === 'round');
  assert.ok(roundRows.length >= 2, `至少两轮（实际 ${roundRows.length}）`);
  assert.equal(roundRows[roundRows.length - 1].switchedTo, 'oc-new/flash', '胜出行 switchedTo＝新 API');
  assert.equal(roundRows[roundRows.length - 1].sources['oc-new::flash'], 'model-current', '胜出轮来源标注＝model-current');
  assert.equal(h.readState().mainApis?.['s-x3']?.source, 'model-current', '分槽最终值 source=model-current');
  fs.rmSync(ledger, { force: true });
});

test('X4 switch-followed 台账行（v4.21 R5）: 字段完整且同一切换只落一行；roundsSinceSwitch 随轮数入账；再切换再落一行且 from＝上一采纳值', () => {
  writeFixture([]);
  h.saveRegistry([]);
  h.writeState({ mainApi: null });
  const ledger = path.join(os.tmpdir(), `api-master-x4-${process.pid}-${Date.now()}.jsonl`);
  fs.rmSync(ledger, { force: true });
  let cur = { provider: 'new-q', model: 'nq' };
  const rt = rtLeadModel('s-x4', () => cur);
  const ctx = { identity: { kind: 'lead', sessionId: 's-x4' }, isMainDialogue: true, payload: { provider: 'old-q', model: 'oq', sessionId: 's-x4' }, rt, ledgerFile: ledger, loopRound: 3 };
  h.resolveMainApiForQueue(ctx); // 首个采纳点：落行
  h.resolveMainApiForQueue(ctx); // 键不变：不重复落
  h.resolveMainApiForQueue(ctx);
  const read = () => fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.event === 'switch-followed');
  let sw = read();
  assert.equal(sw.length, 1, '同一切换（键不变重建三次）只落一行');
  assert.equal(sw[0].event, 'switch-followed', 'event＝switch-followed');
  assert.equal(typeof sw[0].at, 'string');
  assert.ok(!Number.isNaN(Date.parse(sw[0].at)), 'at＝可解析 ISO 时间');
  assert.equal(sw[0].sessionId, 's-x4', 'sessionId＝leader 会话');
  assert.deepEqual(sw[0].from, { provider: 'old-q', model: 'oq' }, 'from＝被覆盖的 payload 旧值');
  assert.deepEqual(sw[0].to, { provider: 'new-q', model: 'nq' }, 'to＝覆盖后的新值');
  assert.equal(sw[0].roundsSinceSwitch, 3, 'roundsSinceSwitch＝跟随时已完成轮数（第 3 轮后才跟随）');
  cur = { provider: 'third-q', model: 'tq' }; // 再次切换
  h.resolveMainApiForQueue(ctx);
  sw = read();
  assert.equal(sw.length, 2, '再次切换再落一行');
  assert.deepEqual(sw[1].from, { provider: 'new-q', model: 'nq' }, 'from＝上一采纳值（不是永远 payload 旧值）');
  assert.deepEqual(sw[1].to, { provider: 'third-q', model: 'tq' }, 'to＝再次切换的新值');
  fs.rmSync(ledger, { force: true });
});

test('X5 reqCtx.requestApi 惰性求值（v4.21 R4）: leader 每次访问拿当下路由（切换后即新值，非冻结常量）；子代理拿本请求 payload；服务不可得回落 payload', () => {
  h.saveRegistry([]);
  h.writeState({ mainApi: null });
  let current = { provider: 'cur-p', model: 'cm' };
  const rt = rtLeadModel('s-x5', () => current);
  const lead = h.defineRequestApiGetter({ identity: { kind: 'lead', sessionId: 's-x5' }, payload: { provider: 'old-p', model: 'om', sessionId: 's-x5' }, rt });
  assert.deepEqual(lead.requestApi, { provider: 'cur-p', model: 'cm' }, 'leader：当下路由（model.current）');
  current = { provider: 'switched-p', model: 'sm' };
  assert.deepEqual(lead.requestApi, { provider: 'switched-p', model: 'sm' }, '切换后再次访问＝新值（v4.20 冻结常量则恒为 old-p——SWITCH_NOT_PROPAGATED §6.4①）');
  const sub = h.defineRequestApiGetter({ identity: { kind: 'subagent', sessionId: 's-x5b' }, payload: { provider: 'sub-p', model: 'spm', sessionId: 's-x5b' }, rt });
  assert.deepEqual(sub.requestApi, { provider: 'sub-p', model: 'spm' }, '子代理：本请求 payload（「可发、可打断」语义不变）');
  const noSvc = h.defineRequestApiGetter({ identity: { kind: 'lead', sessionId: 's-x5c' }, payload: { provider: 'pay-p', model: 'pm', sessionId: 's-x5c' }, rt: { ctx: { get: () => undefined } } });
  assert.deepEqual(noSvc.requestApi, { provider: 'pay-p', model: 'pm' }, 'leader 服务不可得：回落本请求 payload');
});

// —— v4.21（设计决定（2026-11-22）「切换即写槽」，依据 reports/SWITCH_NOT_PROPAGATED.md §9.2 W1-W3）——
// 设计决定：「不管是 leader 还是子代理，都需要能够收到信号，也就是说，需要一个插件，只要切换了api，
// 就必须触发mainAPI更新，而不是等到LLM调用，子代理api表也是同理」。
// 判据三条：W1 等待段实时比对写槽（切换 ≤ 一段即写槽+唤醒+循环跟随新路由，槽 source=model-current）；
// W2 单飞门前写槽（后来者进等待前槽已按其 payload 写入）；W3 门登记 requestUpdates（后来者路由不丢弃）。
// 「3 秒内」判据说明：段长＝LOOP_WAIT_SEGMENT_MS=3000（U4 已机检常量），本组用 loopWaitSegmentMs=40 注入
// （既有测试通道）压时间，唤醒上界＝一段——注入形态 elapsed 断言 <5000ms，默认段下即 ≤3 秒。
const rtSwitch = (sid, currentApiRef) => ({ ctx: { get: (n) => {
  if (n === 'agents') return { get: (id) => (id === sid ? { model: { current: () => currentApiRef.value } } : undefined) };
  if (n === 'sessions') return { list: () => [{ id: sid, header: { id: sid, isSeeded: false } }] }; // 主对话（leader）会话头
  return undefined;
} } });

test('SW1 等待段实时比对写槽（W1）: leader 切换（model.current 返回新值）→ 等待循环一段内唤醒、槽更新为 model-current、下轮即烧新路由', async () => {
  writeFixture([]); // 允许清单为空：leader 队列只有 mainAPI，无其它干扰项
  h.saveRegistry([]);
  h.writeState({ mainApi: null });
  const sid = 'lead-sw1';
  const currentApiRef = { value: { provider: 'old-p', model: 'old-m' } }; // 切换前：current == 请求 payload（宿主 preStep 同源）
  const rt = rtSwitch(sid, currentApiRef);
  const sent = [];
  let switched = false;
  const next = async (p) => {
    sent.push(`${p.provider}/${p.model}`);
    if (p.provider === 'new-p') return iterOf([okChunk, stopChunk]);
    if (!switched) { switched = true; setTimeout(() => { currentApiRef.value = { provider: 'new-p', model: 'new-m' }; }, 10); } // 首败后用户切换（不再有新请求经过 intercept——07a2aaa0 事件序）
    throw new Error('Provider is not configured'); // 确定性错误：同 API 一轮只试一次，轮次边界干净
  };
  const ledger = path.join(os.tmpdir(), `api-master-sw1-${process.pid}-${Date.now()}.jsonl`);
  fs.rmSync(ledger, { force: true });
  const reqCtx = { identity: { kind: 'lead', sessionId: sid, name: 'lead', depth: 0, source: 'sessions' }, isMainDialogue: true, requestApi: { provider: 'old-p', model: 'old-m' }, rt, notified: new Set() };
  const t0 = Date.now();
  const res = await h.handleDisallowed({ provider: 'old-p', model: 'old-m', sessionId: sid }, next, rt, null, { loopWaitMs: 60000, loopWaitSegmentMs: 40, firstChunkTimeoutMs: 100, ledgerFile: ledger }, reqCtx);
  for await (const c of res) { void c; }
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 5000, `切换后一段内唤醒（默认段 3000ms 即 ≤3 秒；注入 40ms 段，实际 ${elapsed}ms；修复前＝睡满 60 秒且五轮烧旧路由）`);
  const slot = h.readState().mainApis?.[sid];
  assert.deepEqual(slot && { provider: slot.provider, model: slot.model }, { provider: 'new-p', model: 'new-m' }, `分槽＝切换后的新路由（07a2aaa0 修复前：槽停在旧值 362 秒）`);
  assert.equal(slot.source, 'model-current', '分槽来源＝model-current（W1 写入口，不被每段幂等回写翻回 payload）');
  assert.equal(slot.writerSessionId, sid, '写入方＝leader 会话自身');
  assert.ok(sent.includes('new-p/new-m'), `唤醒后下一轮烧的是新路由（实际 ${JSON.stringify(sent)}）`);
  assert.ok(!sent.includes('old-p/old-m') || sent.indexOf('old-p/old-m') < sent.indexOf('new-p/new-m'), '旧路由只出现在切换前');
  fs.rmSync(ledger, { force: true });
});

test('SW2 单飞门前写槽（W2+W3 登记）: leader 循环在跑时，后来者进等待前分槽已按其 payload 写入、门登记 requestUpdates', async () => {
  writeFixture([]);
  h.saveRegistry([]);
  h.writeState({ mainApi: null });
  const sid = 'lead-sw2';
  const rt = { ctx: { get: (n) => (n === 'sessions' ? { list: () => [{ id: sid, header: { id: sid, isSeeded: false } }] } : undefined) } }; // 无 agents 服务：W1 轮询静默，纯看 W2/W3 写入
  const ac = new AbortController();
  const leaderP = h.intercept({ provider: 'loop-p', model: 'lp', sessionId: sid }, async () => { throw new Error('Provider is not configured'); }, rt, ac.signal, { loopWaitMs: 60000, loopWaitSegmentMs: 40, firstChunkTimeoutMs: 100, ledgerFile: LEDGER_TMP, preLoopDelayMs: 0 });
  let leaderGated = false;
  for (let i = 0; i < 200 && !leaderGated; i += 1) { if (h.runningLoops.has(sid)) leaderGated = true; else await sleep(10); }
  if (!leaderGated) { ac.abort(); await leaderP.catch(() => {}); }
  assert.ok(leaderGated, 'leader 循环在跑（单飞门已开，有界轮询 ≤2 秒）');
  let slot = h.readState().mainApis?.[sid];
  assert.deepEqual(slot && { provider: slot.provider, model: slot.model }, { provider: 'loop-p', model: 'lp' }, '进循环时槽＝首请求 payload（既有写入口）');
  // 后来者带新路由进等待：intercept 调用返回（未 settle）后立刻断言——W2 的写槽在进等待前同步完成
  const followerP = h.intercept({ provider: 'late-p', model: 'lm2', sessionId: sid }, async () => iterOf([okChunk, stopChunk]), rt, null, { loopWaitMs: 60, firstChunkTimeoutMs: 100, ledgerFile: LEDGER_TMP, preLoopDelayMs: 0 });
  slot = h.readState().mainApis?.[sid];
  assert.deepEqual(slot && { provider: slot.provider, model: slot.model }, { provider: 'late-p', model: 'lm2' }, 'W2：后来者进等待前，槽已按其 payload 写入（修复前该分支连槽都不写，路由被整段丢弃——SWITCH §6.5）');
  assert.equal(slot.source, 'payload', 'W2 来源＝payload（后来者请求在场）');
  const gate = h.runningLoops.get(sid);
  assert.deepEqual(gate?.requestUpdates?.api, { provider: 'late-p', model: 'lm2' }, 'W3：门登记 requestUpdates（在跑循环等待段可比对采纳）');
  ac.abort();
  await leaderP.catch(() => {});
  const followerRes = await followerP; // 在跑循环 abort → 后来者按 abort 口径放行原生流
  for await (const c of followerRes) { void c; }
  assert.equal(h.runningLoops.size, 0, '登记表清空（禁止泄漏）');
});

test('SW3 切换前后两轮台账来源（W1 落账）: 切换前轮 sources=request-payload、切换后轮 sources=model-current，分槽同步翻新', async () => {
  writeFixture([]);
  h.saveRegistry([]);
  h.writeState({ mainApi: null });
  const sid = 'lead-sw3';
  const currentApiRef = { value: { provider: 'old-p', model: 'old-m' } };
  const rt = rtSwitch(sid, currentApiRef);
  const sent = [];
  let switched = false;
  const next = async (p) => {
    sent.push(p.provider);
    if (p.provider === 'new-p') return iterOf([okChunk, stopChunk]);
    if (!switched) { switched = true; setTimeout(() => { currentApiRef.value = { provider: 'new-p', model: 'new-m' }; }, 10); }
    throw new Error('Provider is not configured');
  };
  const ledger = path.join(os.tmpdir(), `api-master-sw3-${process.pid}-${Date.now()}.jsonl`);
  fs.rmSync(ledger, { force: true });
  const reqCtx = { identity: { kind: 'lead', sessionId: sid, name: 'lead', depth: 0, source: 'sessions' }, isMainDialogue: true, requestApi: { provider: 'old-p', model: 'old-m' }, rt, notified: new Set() };
  const res = await h.handleDisallowed({ provider: 'old-p', model: 'old-m', sessionId: sid }, next, rt, null, { loopWaitMs: 60000, loopWaitSegmentMs: 40, firstChunkTimeoutMs: 100, ledgerFile: ledger }, reqCtx);
  for await (const c of res) { void c; }
  const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.event === 'round');
  assert.equal(rows.length, 2, `恰两轮：切换前一轮失败入等待、切换后一轮成功（实际 ${rows.length}）`);
  assert.equal(rows[0].action, 'retry', '切换前一轮：全失败入等待');
  assert.deepEqual(rows[0].sources, { 'old-p::old-m': 'request-payload' }, '切换前轮 sources＝request-payload（冻结 payload 口径，与 07a2aaa0 台账 L13530 同形）');
  assert.equal(rows[1].action, 'recovered', '切换后一轮：新路由成功');
  assert.deepEqual(rows[1].sources, { 'new-p::new-m': 'model-current' }, '切换后轮 sources＝model-current（W1 刷新贯通到台账）');
  assert.equal(rows[1].switchedTo, 'new-p/new-m', '胜出 API＝切换后的新路由');
  const slot = h.readState().mainApis?.[sid];
  assert.equal(slot.source, 'model-current', '分槽 source 同步＝model-current（槽与台账同口径）');
  fs.rmSync(ledger, { force: true });
});

/* ---------- 2026-12-02 设计决定「手选模型可以 override 手动取消勾选，但不能 override 禁用时段」（池 reader 注入面回归） ----------
 * 主线精细断言在 api-pool.test.mjs W1–W4／M4c；本例只在 hook-core 侧补一层池 reader 注入的端到端：主对话手选 hand 夜间禁用、
 * alpha 全天 → maintainQueue 可用队列＝[alpha, beta]，手选不进来源表（顺位切换下一个）；无 reader（fail-open）时手选恒可用。
 * 测前/测后必须把 api-pool 全局 reader 还原回缺席（null）——hook-core 其余 165 例都假设「无池配置＝fail-open」。 */
test('X6-2026-12-02 池 reader 注入面·手选进禁用段 → 顺位切换下一个（设计决定）; 无 reader fail-open 手选恒可用', async () => {
  const apiMod = await import('../../lib/adapter/api-pool.mjs');
  const rtLead = { ctx: { get: (n) => (n === 'sessions' ? { list: () => [{ id: 'x6-lead', header: { id: 'x6-lead', isSeeded: false } }] } : undefined) } };
  const ctx = () => ({ identity: { kind: 'lead', sessionId: 'x6-lead' }, isMainDialogue: true, requestApi: { provider: 'hand', model: 'hp' }, rt: rtLead });
  const makeReader = (fixedMinute) => ({
    sessionAllowSet: () => null,           // 会话池不限制（只看总开关）
    modelPool: () => modelPoolFixture(),   // apiSwitches：hand/alpha/beta 登记，hand 夜间禁用
    presetTaskMap: () => ({}),
    nowMinute: () => fixedMinute,
  });
  const modelPoolFixture = () => ({ apiSwitches: [
    { provider: 'hand', enabled: true, disabledWindows: ['17:00-09:00'] },
    { provider: 'alpha', enabled: true, disabledWindows: [] },
    { provider: 'beta', enabled: true, disabledWindows: [] },
  ], pools: { logic: [], normal: [{ provider: 'alpha', model: 'm1' }, { provider: 'beta', model: 'm2' }], multimodal: [] } });
  const prev = apiMod.getPoolReader();
  try {
    h.writeState({ mainApis: {} });
    h.saveRegistry([]);
    // ① 禁用段内：maintainQueue 可用队列＝[alpha, beta]，手选 hand 不可用、不进来源表
    apiMod.setPoolReader(makeReader(18 * 60));
    let q = h.maintainQueue(ctx());
    assert.deepEqual(q.filter((e) => e.available).map((e) => h.keyOf(e)), ['alpha::m1', 'beta::m2'], '手选在禁用段：可用项顺位为池内候选');
    assert.equal(h.queueSourcesOf(q)['hand::hp'], undefined, '手选不可用 → 不进来源表（尝试顺序不含手选）');
    // ② 禁用段过后：同一 reqCtx 重建，手选恢复可用并回到队首
    apiMod.setPoolReader(makeReader(12 * 60));
    q = h.maintainQueue(ctx());
    assert.deepEqual(q.filter((e) => e.available).map((e) => h.keyOf(e)), ['hand::hp', 'alpha::m1', 'beta::m2'], '时段过后：手选恢复可用、回到队首');
    assert.equal(h.queueSourcesOf(q)['hand::hp'], 'request-payload', '手选可用 → 进来源表');
    // ③ 无 reader（fail-open）：手选恒可用（旧行为不受影响）
    apiMod.setPoolReader(null);
    q = h.maintainQueue(ctx());
    assert.deepEqual(q.filter((e) => e.available).map((e) => h.keyOf(e)), ['hand::hp'], '无池配置：手选恒可用（fail-open）');
  } finally {
    apiMod.setPoolReader(prev);
    h.writeState({ mainApis: {} });
    h.saveRegistry([]);
  }
});

test('UDG-5b 回归（2026-12-07 队外根因）：last-winner 记忆在手选 current 相同时不得覆盖——current=glm-5.4（用户手选）且 last-winner=ustc-lgj → 首发必须是 glm-5.4 而非旧冠军', async () => {
  const apiMod = await import('../../lib/adapter/api-pool.mjs');
  const prevReader = apiMod.getPoolReader();
  apiMod.setPoolReader(null);
  fs.rmSync(LEDGER_TMP, { force: true });
  // 注册队列 fixture：修复后首发 glm-5.4（直通命中）；修复前 cur=ustc-lgj 也在队列→直通 ustc-lgj（反证首发差异）
  h.saveRegistry([
    { provider: 'zai-coding-cn', model: 'glm-5.4' },
    { provider: 'ustc-lgj', model: 'deepseek-v4-flash' },
  ]);
  try {
    const leadId = 'udg5b-lead';
    // 复刻生产 route-miss 状态：lastWinner=ustc-lgj(旧冠军)、currentKey=glm-5.4；宿主 current() 返回 glm-5.4
    h.writeState({
      lastWinners: { [leadId]: { provider: 'ustc-lgj', model: 'deepseek-v4-flash', at: Date.now(), currentKey: 'zai-coding-cn::glm-5.4' } },
    });
    const rt = { ctx: { get: (n) => {
      if (n === 'sessions') return { list: () => [{ id: leadId, header: { id: leadId } }] };
      if (n === 'agents') return { get: () => ({ model: { current: () => ({ provider: 'zai-coding-cn', model: 'glm-5.4' }) } }) };
      return undefined;
    } } };
    const sent = [];
    const next = async (p) => { sent.push(`${p.provider}::${p.model}`); return iterOf([okChunk, stopChunk]); };
    const res = await h.intercept({ provider: 'zai-coding-cn', model: 'glm-5.4', sessionId: leadId }, next, rt, null, { sleepMs: 5, firstChunkTimeoutMs: 200, ledgerFile: LEDGER_TMP, preLoopDelayMs: 0 });
    for await (const _ of res) {}
    assert.ok(sent.length >= 1, '请求已真实发出');
    assert.equal(sent[0], 'zai-coding-cn::glm-5.4', `修复后首发必须是手选 glm-5.4（实际 ${sent[0]}）——last-winner 旧冠军 ustc-lgj 不得覆盖用户手选 current`);
    const st = h.readState();
    assert.equal(st?.mainApis?.[leadId]?.provider, 'zai-coding-cn', '槽记手选 provider');
  } finally {
    apiMod.setPoolReader(prevReader);
    h.writeState({});
    h.saveRegistry([]);
  }
});

/* ---------- 缺陷1（高）左档 hard-disabled 手选直通修复回归（2026-12-10；复验席 result-behavior2 B9/B11/B12 实证） ----------
 * 用户裁决「×＝彻底不可用（包括手选也不可用）」：manualRowHit 例外表与 maintainQueue reasons 映射此前只认
 * outside-window/invalid-window，hard-disabled（enabled:'blocked'，api-pool.mjs switchVerdictOf 判）落进
 * 「手选可 override」分支 → intercept 直通被禁模型（mock 观测 /x/ 命中）。本组锁死三层：
 *   HB-1 叶子判定（plan 行自带 reason）；HB-2 队列维护（maintainQueue reasons Map 映射）；
 *   HB-3 路由级既定效果——断言「实际打到哪个 provider」而非判定函数返回值（Q29 教训）；
 *   HB-4 中档（enabled:false 段外）手选可 override 不回归（复验 B10）；HB-5 outside-window 手选不 override 路由级不回归。
 * 测前/测后把 api-pool 全局 reader 还原（其余用例假设无池配置 fail-open）。 */
test('HB-1 手选行 reason=hard-disabled（左档）→ manualRowHit 拦截（×＝彻底不可用，含手选）', () => {
  const queue = [{ api: { provider: 'glm-team', model: 'glm-5.4' }, source: 'request-payload', available: false, reason: 'hard-disabled' }];
  assert.equal(h.manualRowHit(queue, { provider: 'glm-team', model: 'glm-5.4' }), false, '左档与禁用时段同级：手选不可 override');
});
test('HB-2 队列级（缺陷1 根因②）：provider 左档手选 → maintainQueue reasons 映射含 hard-disabled、manualRowHit=false、可用项顺位', async () => {
  const apiMod = await import('../../lib/adapter/api-pool.mjs');
  const prev = apiMod.getPoolReader();
  const rtLead = { ctx: { get: (n) => (n === 'sessions' ? { list: () => [{ id: 'hb2-lead', header: { id: 'hb2-lead', isSeeded: false } }] } : undefined) } };
  const ctx = () => ({ identity: { kind: 'lead', sessionId: 'hb2-lead' }, isMainDialogue: true, requestApi: { provider: 'test-x', model: 'm' }, rt: rtLead });
  try {
    h.writeState({ mainApis: {} });
    h.saveRegistry([]);
    apiMod.setPoolReader({
      sessionAllowSet: () => null,
      modelPool: () => ({ apiSwitches: [
        { provider: 'test-x', enabled: 'blocked', disabledWindows: [] },
        { provider: 'test-y', enabled: true, disabledWindows: [] },
      ], pools: { logic: [], normal: [{ provider: 'test-x', model: 'm' }, { provider: 'test-y', model: 'm' }], multimodal: [] } }),
      presetTaskMap: () => ({}),
      nowMinute: () => 12 * 60,
    });
    const q = h.maintainQueue(ctx());
    const row = q.find((e) => h.keyOf(e) === 'test-x::m');
    assert.ok(row, '左档手选仍在队列里（占位稳定）');
    assert.equal(row.available, false, '左档行 available=false');
    assert.equal(h.queueSourcesOf(q)['test-x::m'], undefined, '左档行不进来源表（尝试顺序不含它）');
    assert.equal(q.reasons instanceof Map ? q.reasons.get('test-x::m') : undefined, 'hard-disabled', 'reasons 映射把左档判定传给入口（维护②层）');
    assert.equal(h.manualRowHit(q, { provider: 'test-x', model: 'm' }), false, '手选左档 → 队内但不直通（修复前此处=true＝直通被禁模型）');
    assert.deepEqual(q.filter((e) => e.available).map((e) => h.keyOf(e)), ['test-y::m'], '可用项顺位到下一个候选');
  } finally {
    apiMod.setPoolReader(prev);
    h.writeState({ mainApis: {} });
    h.saveRegistry([]);
  }
});
test('HB-3 路由级既定效果（缺陷1）：手选左档 test-x → 请求不得打到 test-x，顺位打到 test-y（断言实际 provider）', async () => {
  const apiMod = await import('../../lib/adapter/api-pool.mjs');
  const prevReader = apiMod.getPoolReader();
  fs.rmSync(LEDGER_TMP, { force: true });
  try {
    h.saveRegistry([]);
    h.writeState({ mainApis: {} });
    apiMod.setPoolReader({
      sessionAllowSet: () => null,
      modelPool: () => ({ apiSwitches: [
        { provider: 'test-x', enabled: 'blocked', disabledWindows: [] },
        { provider: 'test-y', enabled: true, disabledWindows: [] },
      ], pools: { logic: [], normal: [{ provider: 'test-x', model: 'm' }, { provider: 'test-y', model: 'm' }], multimodal: [] } }),
      presetTaskMap: () => ({}),
      nowMinute: () => 12 * 60,
    });
    const rt = { ctx: { get: (n) => {
      if (n === 'sessions') return { list: () => [{ id: 'hb3-lead', header: { id: 'hb3-lead' } }] };
      if (n === 'agents') return { get: () => ({ model: { current: () => ({ provider: 'test-x', model: 'm' }) } }) };
      return undefined;
    } } };
    const sent = [];
    const next = async (p) => { sent.push(`${p.provider}::${p.model}`); return iterOf([okChunk, stopChunk]); };
    const res = await h.intercept({ provider: 'test-x', model: 'm', sessionId: 'hb3-lead' }, next, rt, null, { sleepMs: 5, firstChunkTimeoutMs: 200, ledgerFile: LEDGER_TMP, preLoopDelayMs: 0 });
    const out = [];
    for await (const c of res) out.push(c);
    assert.deepEqual(out, [okChunk, stopChunk], '顺位后请求正常完成');
    assert.ok(sent.length >= 1, '请求已真实发出');
    assert.equal(sent[0], 'test-y::m', `既定效果：首发必须顺位到 test-y（实际 ${sent[0]}）——左档手选不得直通被禁模型`);
    assert.equal(sent.filter((s) => s.startsWith('test-x')).length, 0, '任何一次发送都不打到被禁的 test-x');
  } finally {
    apiMod.setPoolReader(prevReader);
    h.writeState({});
    h.saveRegistry([]);
  }
});
test('HB-4 路由级不回归（复验 B10）：中档（enabled:false 段外）手选可 override，请求真实打到 test-x', async () => {
  const apiMod = await import('../../lib/adapter/api-pool.mjs');
  const prevReader = apiMod.getPoolReader();
  fs.rmSync(LEDGER_TMP, { force: true });
  try {
    h.saveRegistry([]);
    h.writeState({ mainApis: {} });
    apiMod.setPoolReader({
      sessionAllowSet: () => null,
      modelPool: () => ({ apiSwitches: [
        { provider: 'test-x', enabled: false, disabledWindows: [] },
        { provider: 'test-y', enabled: true, disabledWindows: [] },
      ], pools: { logic: [], normal: [{ provider: 'test-x', model: 'm' }, { provider: 'test-y', model: 'm' }], multimodal: [] } }),
      presetTaskMap: () => ({}),
      nowMinute: () => 12 * 60,
    });
    const rt = { ctx: { get: (n) => {
      if (n === 'sessions') return { list: () => [{ id: 'hb4-lead', header: { id: 'hb4-lead' } }] };
      if (n === 'agents') return { get: () => ({ model: { current: () => ({ provider: 'test-x', model: 'm' }) } }) };
      return undefined;
    } } };
    const sent = [];
    const next = async (p) => { sent.push(`${p.provider}::${p.model}`); return iterOf([okChunk, stopChunk]); };
    const res = await h.intercept({ provider: 'test-x', model: 'm', sessionId: 'hb4-lead' }, next, rt, null, { sleepMs: 5, firstChunkTimeoutMs: 200, ledgerFile: LEDGER_TMP, preLoopDelayMs: 0 });
    for await (const _ of res) {}
    assert.ok(sent.length >= 1, '请求已真实发出');
    assert.equal(sent[0], 'test-x::m', `中档手选必须可 override 直通（实际 ${sent[0]}）——修左档不得误伤中档`);
  } finally {
    apiMod.setPoolReader(prevReader);
    h.writeState({});
    h.saveRegistry([]);
  }
});
test('HB-5 路由级不回归：outside-window 手选不 override，请求顺位到 test-y（UDG-3 的路由级既定效果）', async () => {
  const apiMod = await import('../../lib/adapter/api-pool.mjs');
  const prevReader = apiMod.getPoolReader();
  fs.rmSync(LEDGER_TMP, { force: true });
  try {
    h.saveRegistry([]);
    h.writeState({ mainApis: {} });
    apiMod.setPoolReader({
      sessionAllowSet: () => null,
      modelPool: () => ({ apiSwitches: [
        { provider: 'test-x', enabled: true, disabledWindows: ['17:00-09:00'] },
        { provider: 'test-y', enabled: true, disabledWindows: [] },
      ], pools: { logic: [], normal: [{ provider: 'test-x', model: 'm' }, { provider: 'test-y', model: 'm' }], multimodal: [] } }),
      presetTaskMap: () => ({}),
      nowMinute: () => 18 * 60,
    });
    const rt = { ctx: { get: (n) => {
      if (n === 'sessions') return { list: () => [{ id: 'hb5-lead', header: { id: 'hb5-lead' } }] };
      if (n === 'agents') return { get: () => ({ model: { current: () => ({ provider: 'test-x', model: 'm' }) } }) };
      return undefined;
    } } };
    const sent = [];
    const next = async (p) => { sent.push(`${p.provider}::${p.model}`); return iterOf([okChunk, stopChunk]); };
    const res = await h.intercept({ provider: 'test-x', model: 'm', sessionId: 'hb5-lead' }, next, rt, null, { sleepMs: 5, firstChunkTimeoutMs: 200, ledgerFile: LEDGER_TMP, preLoopDelayMs: 0 });
    for await (const _ of res) {}
    assert.ok(sent.length >= 1, '请求已真实发出');
    assert.equal(sent[0], 'test-y::m', `时段拦截须顺位（实际 ${sent[0]}）——outside-window 既有行为不得因本次修复回归`);
    assert.equal(sent.filter((s) => s.startsWith('test-x')).length, 0, '时段拦截下零直通 test-x');
  } finally {
    apiMod.setPoolReader(prevReader);
    h.writeState({});
    h.saveRegistry([]);
  }
});

test('清理: 还原持久件与假 profile', () => {
  for (const [p, b] of backups) {
    if (b === null) fs.rmSync(p, { force: true });
    else fs.writeFileSync(p, b, 'utf8');
  }
  fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
  assert.equal(fs.existsSync(PROFILE_DIR), false);
  fs.rmSync(ISOL_HOME, { recursive: true, force: true });
});

/* ---------- 图片超预算放回宿主（设计决定（），姿势 (c) errorFinishStream） ---------- */

test('IMG-OFFLOAD 图片超预算: confirmSend 返回 IMAGE_OFFLOAD_REQUIRED(带 offloadImages) → handleDisallowed 直接返回 error finish 放回宿主,不空转 5 分钟,offloadImages 透传', async () => {
  h.saveRegistry([{ provider: 'fake-alpha', model: 'm1', available: true }]);
  h.writeState({ mainApi: null });
  const err = { code: 'IMAGE_OFFLOAD_REQUIRED', message: 'pi-ai request images exceed the route image budget; must be offloaded', offloadImages: 3 };
  const next = async () => iterOf([{ type: 'finish', reason: { kind: 'error', failure: err } }]);
  const started = Date.now();
  const res = await h.handleDisallowed({ provider: 'ghost-out', model: 'x', sessionId: 'img-sub-1', maxTokens: 999999, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }, next, null, null, { sleepMs: 2, firstChunkTimeoutMs: 500, ledgerFile: LEDGER_TMP });
  const out = [];
  for await (const c of res) out.push(c);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 5000, '不空转死链：返回耗时 ' + elapsed + 'ms 应 <5000ms');
  const finish = out[out.length - 1];
  assert.equal(finish.type, 'finish');
  assert.equal(finish.reason.kind, 'error', '以 error finish 放回宿主（走 request-error → image-offload 剔图）');
  assert.equal(finish.reason.failure.code, 'IMAGE_OFFLOAD_REQUIRED');
  assert.equal(finish.reason.failure.offloadImages, 3, 'offloadImages 透传（插件 :142 判 offloadImages 存在才剔图）');
});

test('IMG-OFFLOAD abort 时不放回: 中断时同错误走 abort 收环而非 error finish', async () => {
  h.saveRegistry([{ provider: 'fake-alpha', model: 'm1', available: true }]);
  h.writeState({ mainApi: null });
  const err = { code: 'IMAGE_OFFLOAD_REQUIRED', message: 'image budget', offloadImages: 2 };
  const ac = new AbortController();
  ac.abort();
  let calls = 0;
  const next = async (p) => { calls += 1; return iterOf([{ type: 'finish', reason: { kind: 'error', failure: err } }]); };
  const res = await h.handleDisallowed({ provider: 'ghost-out', model: 'x', sessionId: 'img-sub-2', messages: [] }, next, null, ac.signal, { sleepMs: 2, firstChunkTimeoutMs: 500, ledgerFile: LEDGER_TMP });
  const out = [];
  for await (const c of res) out.push(c);
  assert.equal(calls <= 1, true, 'abort 下不重试');
});

/* ---------- 设计决定回归组（UDG·手选强制可用，2026-12-03 最高优先级设计决定） ----------
 * 实测：手选 ustc-ping 报「当前 API 不在可用队列（队外请求）」——手选行 available=false 时
 * 入口队内判定不放行，违反「手选必须可用（除非禁用时段）」。三例锁死 manualRowHit：
 *   UDG-1 池页未勾选（available=false, reason=pool-unchecked）→ 放行
 *   UDG-2 总开关 disabled（available=false, reason=disabled）→ 放行
 *   UDG-3 禁用时段（available=false, reason=outside-window）→ 拦截（进循环顺位）
 */
test('UDG-1 手选行 available=false(reason=pool-unchecked) → manualRowHit 放行（手选不因池勾选被拒）', () => {
  const queue = [{ api: { provider: 'ustc-ping', model: 'deepseek-v4-flash' }, source: 'request-payload', available: false, reason: 'pool-unchecked' }];
  assert.equal(h.manualRowHit(queue, { provider: 'ustc-ping', model: 'deepseek-v4-flash' }), true, '手选 override 池未勾选（最高优先级设计决定）');
});
test('UDG-2 手选行 reason=disabled（总开关关）→ 放行（手选 override 登记态）', () => {
  const queue = [{ api: { provider: 'glm-team', model: 'glm-5.4' }, source: 'request-payload', available: false, reason: 'disabled' }];
  assert.equal(h.manualRowHit(queue, { provider: 'glm-team', model: 'glm-5.4' }), true, '手选 override 总开关 disabled');
});
test('UDG-3 手选行 reason=outside-window（禁用时段）→ 拦截（手选不 override 禁用时段）', () => {
  const queue = [{ api: { provider: 'glm-team', model: 'glm-5.4' }, source: 'request-payload', available: false, reason: 'outside-window' }];
  assert.equal(h.manualRowHit(queue, { provider: 'glm-team', model: 'glm-5.4' }), false, '禁用时段是手选唯一例外');
});
test('UDG-4 手选不在队列 → false（队外请求，走处理循环）', () => {
  assert.equal(h.manualRowHit([{ api: { provider: 'other', model: 'x' }, available: true }], { provider: 'ustc-ping', model: 'deepseek-v4-flash' }), false, '队外判定不变');
});
/* ---------- UDG 既定效果组 v2（2026-12-03 设计决定「测试的目的是检验既定效果」） ----------
 * 与 UDG-1~4（叶子函数）的本质区别：本组从 h.intercept 真实入口驱动，断言用户可见行为——
 * 「手选 X → 请求发往 X」「刚失败旧 API → 不直通」「面板停用 → 钩子真停」。
 * 判据：实现完全重写但行为符合设计决定时仍须绿；断言一律对用户可观测结果（next 收到的 provider、
 * 标志文件存在性），不对内部函数形态。槽位写入断言仅用于证明 lead 路径真实走到（防假通过）。
 */
test('UDG-5 既定效果：手选 ustc-ping（宿主 current=glm-team 冲突）→ 首发必须是 ustc-ping', async () => {
  writeFixture([
    { provider: 'ustc-ping', model: 'deepseek-v4-flash' },
    { provider: 'glm-team', model: 'glm-5.3-flash' },
  ]);
  h.saveRegistry([]);
  const apiMod = await import('../../lib/adapter/api-pool.mjs');
  const prevReader = apiMod.getPoolReader();
  apiMod.setPoolReader(null); // 池缺席 fail-open：队列行来自登记 fixture，两家均可用
  fs.rmSync(LEDGER_TMP, { force: true });
  try {
    // 生产冲突形态复刻：宿主 model.current() 返回 glm-team（R1 次级正源），payload 手选 ustc-ping
    const rt = { ctx: { get: (n) => {
      if (n === 'sessions') return { list: () => [{ id: 'udg5-lead', header: { id: 'udg5-lead' } }] };
      if (n === 'agents') return { get: (id) => ({ model: { current: () => ({ provider: 'glm-team', model: 'glm-5.3-flash' }) } }) };
      return undefined;
    } } };
    const sent = [];
    const next = async (p) => { sent.push(`${p.provider}::${p.model}`); return iterOf([okChunk, stopChunk]); };
    const res = await h.intercept({ provider: 'ustc-ping', model: 'deepseek-v4-flash', sessionId: 'udg5-lead' }, next, rt, null, { sleepMs: 5, firstChunkTimeoutMs: 200, ledgerFile: LEDGER_TMP, preLoopDelayMs: 0 });
    const out = [];
    for await (const c of res) out.push(c);
    assert.deepEqual(out, [okChunk, stopChunk], '手选请求正常完成');
    // 钉子①：冲突必须真实发生（R1 采纳 current=glm-team 落 switch-followed 台账行）——防「无冲突假绿」
    const ledgerText = fs.existsSync(LEDGER_TMP) ? fs.readFileSync(LEDGER_TMP, 'utf8') : '';
    assert.ok(ledgerText.includes('switch-followed') && ledgerText.includes('glm-team'), '前置冲突真发生：R1 采纳 glm-team 已落 switch-followed 台账（无此行＝本测没测到冲突路径）');
    // 既定效果断言：首发＝手选
    assert.ok(sent.length >= 1, '请求已真实发出');
    assert.equal(sent[0], 'ustc-ping::deepseek-v4-flash', `既定效果：首发必须是手选 API（实际 ${sent[0]}）——宿主 current 不得劫持手选`);
    const st = h.readState();
    assert.equal(st?.lastWinners?.['udg5-lead']?.provider, 'ustc-ping', 'lead 路径佐证：胜出记忆记下手选 API（A-2 仅 lead 可写，防 teammate 假通过）');
  } finally {
    apiMod.setPoolReader(prevReader);
    h.writeState({});
  }
});
test('UDG-6 既定效果：payload 是刚失败的旧 API（有失败记忆）→ 不直通，循环切到宿主 current 可用 API', async () => {
  writeFixture([
    { provider: 'ustc-ping', model: 'deepseek-v4-flash' },
    { provider: 'glm-team', model: 'glm-5.3-flash' },
  ]);
  h.saveRegistry([]);
  const apiMod = await import('../../lib/adapter/api-pool.mjs');
  const prevReader = apiMod.getPoolReader();
  apiMod.setPoolReader(null);
  fs.rmSync(LEDGER_TMP, { force: true });
  try {
    const rt = { ctx: { get: (n) => {
      if (n === 'sessions') return { list: () => [{ id: 'udg6-lead', header: { id: 'udg6-lead' } }] };
      if (n === 'agents') return { get: (id) => ({ model: { current: () => ({ provider: 'glm-team', model: 'glm-5.3-flash' }) } }) };
      return undefined;
    } } };
    h.recordApiFailure({ provider: 'ustc-ping', model: 'deepseek-v4-flash' }, { code: 'rate_limit', brief: '429' }); // 刚失败记忆 → 陈旧 payload
    const sent = [];
    const next = async (p) => { sent.push(`${p.provider}::${p.model}`); return iterOf([okChunk, stopChunk]); };
    const res = await h.intercept({ provider: 'ustc-ping', model: 'deepseek-v4-flash', sessionId: 'udg6-lead' }, next, rt, null, { sleepMs: 5, firstChunkTimeoutMs: 200, ledgerFile: LEDGER_TMP, preLoopDelayMs: 0 });
    for await (const c of res) {} // 走完循环
    const ledgerText = fs.existsSync(LEDGER_TMP) ? fs.readFileSync(LEDGER_TMP, 'utf8') : '';
    assert.ok(ledgerText.includes('switch-followed'), '前置冲突真发生：R1 采纳已落台账');
    assert.ok(sent.length >= 1, '循环已发出请求');
    assert.equal(sent[0], 'glm-team::glm-5.3-flash', `既定效果：刚失败旧 API 不直通（首发 ${sent[0]}）——A-1 防烧死 API 语义保留`);
  } finally {
    apiMod.setPoolReader(prevReader);
    h.writeState({});
    h.recordApiSuccess({ provider: 'ustc-ping', model: 'deepseek-v4-flash' }); // 清失败记忆防泄漏到后续用例
  }
});
test('UDG-7 既定效果：面板写的停用标志（配置注入路径）→ 钩子真实停用；删除即恢复', () => {
  const tmp = path.join(os.tmpdir(), `api-master-udg7-${process.pid}.disabled`);
  fs.rmSync(tmp, { force: true });
  h.setDisableMarkerPath(tmp);
  try {
    assert.equal(h.emergencyStopReason(), '', '无标志 → 未停用');
    fs.writeFileSync(tmp, new Date().toISOString(), 'utf8');
    assert.equal(h.emergencyStopReason(), `flag:${tmp}`, '既定效果：面板写的同一标志文件 → 钩子停用（修双路径分裂）');
    fs.rmSync(tmp, { force: true });
    assert.equal(h.emergencyStopReason(), '', '删除标志 → 钩子恢复');
  } finally {
    fs.rmSync(tmp, { force: true });
    h.setDisableMarkerPath('');
  }
});

// —— 静默重试提示（2026-12-08，全局池开关 silentNotices → emitNotice 收口静默；设计决定「默认开启」：缺省＝静默）——
test('SN1 静默重试提示：emitNotice 缺省静默（未注入 reader/键缺席/true/读取异常）；显式 false 照常播报；静默期不占去重窗口', () => {
  const prevReader = h.getPoolReader();
  const mkSession = () => { const arr = []; return { arr, s: { append(type, data) { arr.push({ type, data }); return { type, data }; }, snapshotEvents: () => [] } }; };
  try {
    // 未注入 reader（headless/直调）→ 缺省 true＝静默（回归红线：删 emitNotice 静默判断即本段红）
    h.setPoolReader(null);
    const a0 = mkSession();
    let mark = logs.length;
    h.emitNotice('SN1 文案A', { session: a0.s, sessionId: 's-sn1-a0', delayMs: 1 });
    assert.equal(a0.arr.length, 0, '未注入 reader → 静默（零 append，不建 commandId 不发 command 对）');
    assert.equal(logs.length, mark, '未注入 reader → 零 stdout');
    // 注入 silentNotices:true → 静默
    h.setPoolReader({ modelPool: () => ({ silentNotices: true }) });
    const a1 = mkSession();
    mark = logs.length;
    h.emitNotice('SN1 文案A', { session: a1.s, sessionId: 's-sn1-a1', delayMs: 1 });
    assert.equal(a1.arr.length, 0, '显式 true → 静默（零 append）');
    assert.equal(logs.length, mark, '显式 true → 零 stdout');
    // 键缺席（模型池对象无此键，旧文件形态）→ 缺省开＝静默
    h.setPoolReader({ modelPool: () => ({}) });
    const a2 = mkSession();
    h.emitNotice('SN1 文案A', { session: a2.s, sessionId: 's-sn1-a2', delayMs: 1 });
    assert.equal(a2.arr.length, 0, '键缺席 → 静默（缺省开）');
    // 显式 false（用户取消勾选）→ 播报恢复（一对 command/run+done＋stdout）
    h.setPoolReader({ modelPool: () => ({ silentNotices: false }) });
    const a3 = mkSession();
    mark = logs.length;
    h.emitNotice('SN1 文案A', { session: a3.s, sessionId: 's-sn1-a3', delayMs: 1 });
    assert.equal(a3.arr.length, 2, '显式 false → 播报（一对 command/run+done）');
    assert.equal(logs.length, mark + 1, '显式 false → stdout 照常');
    // 显式 false ＋无 session 句柄路径：stdout 照发（播报态全量）
    mark = logs.length;
    h.emitNotice('SN1 文案B', { sessionId: 's-sn1-a3', delayMs: 1 });
    assert.equal(logs.length, mark + 1, '显式 false：无 session 句柄路径 stdout 照发');
    // 静默期不占去重窗口：静默中发过文案（窗口未写），切显式 false 后同会话同文案立即可发（若静默期写了窗口，5 秒内此处被压即红）
    h.setPoolReader({ modelPool: () => ({ silentNotices: true }) });
    h.emitNotice('SN1 文案C', { session: a3.s, sessionId: 's-sn1-a3', delayMs: 1 });
    h.setPoolReader({ modelPool: () => ({ silentNotices: false }) });
    const a4 = mkSession();
    h.emitNotice('SN1 文案C', { session: a4.s, sessionId: 's-sn1-a3', delayMs: 1 });
    assert.equal(a4.arr.length, 2, '静默期未写去重窗口：切回播报态同文案立即可发');
    // 开关读取异常（reader.modelPool 抛错）→ 按缺省静默（本开关只管 UI 播报，静默无数据面损害），不把错抛给请求链
    h.setPoolReader({ get modelPool() { throw new Error('boom'); } });
    const a5 = mkSession();
    mark = logs.length;
    h.emitNotice('SN1 文案D', { session: a5.s, sessionId: 's-sn1-a5', delayMs: 1 });
    assert.equal(a5.arr.length, 0, '开关读取异常 → 按缺省静默（零 append）');
    assert.equal(logs.length, mark, '开关读取异常 → 零 stdout');
  } finally {
    h.setPoolReader(prevReader);
  }
});
