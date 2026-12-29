/**
 * tests/adapter/plugin-shell.test.mjs — 钩子适配层（lib/adapter/plugin-shell.mjs）单元测试
 *
 * 原 dsh-llm-pre-send 插件壳现为 api-master 内的适配器工厂 createHookAdapter。
 * 对象：①llm/stream waterfall → 核心 intercept 的 next 语义桥接（makeNextAdapter）；②purpose 防重入；
 * ③session/event 事件订阅（原 model-switch-signal 十例并入）；④钩子总闸（主键 'api-master'＋旧键兼容）；
 * ⑤attach/detach 生命周期（硬约束：插件禁用即钩子零生效）；⑥池 reader 注入链。
 * 已废：热加载（原 ⑤⑥ 两例删除）；跨仓池路径（原 ⑦b 改写为 store 注入断言）。
 * 依据：适配层契约（waterfall 语义/冻结边界/purpose 优先）。
 *
 * 隔离：三个状态文件 env 指向 os.tmpdir() 临时目录（核心模块加载时求值，须在 import 前设）；
 * DSH_PROFILE 指向不存在的 profile（允许清单空）；台账走 attach 的 config.ledgerPath / signalLedgerPath。
 *
 * mock 基件（对照宿主真实形态）：ctx.on 按事件类型分槽捕获 handler；ctx.get 按名给 sessions/agents/llm/
 * hooksKillswitch；ctx.effect 收集清理函数；ctx.llm.stream 模拟宿主「再进 waterfall」。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// —— 环境隔离（必须在 import 核心链路之前）——
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-shell-test-'));
// 家目录重定向（补；更新理由）：壳层 marker 走 attach 传入的临时路径；core.intercept 入口的
// emergencyStopReason() 已不探测家目录（旧位置回落已删，判据只有 env 与 setDisableMarkerPath 注入路径）——
// 本套件仍重定向，是为了其余家目录缺省路径落隔离目录，Windows 的 os.homedir() 认 USERPROFILE、POSIX 认 HOME，两个都设。
process.env.USERPROFILE = TMP;
process.env.HOME = TMP;
process.env.DSH_PROFILE = 'plugin-shell-test'; // 不存在的 profile → 允许清单空
process.env.API_MASTER_STATE_FILE = path.join(TMP, 'state.json');
process.env.API_MASTER_REGISTRY_FILE = path.join(TMP, 'registry.json');
process.env.API_MASTER_LIMITS_FILE = path.join(TMP, 'limits.json');
delete process.env.API_MASTER_DISABLE; // 紧急停用开关测试态必须干净
delete process.env.LLM_PRE_SEND_DISABLE;
delete process.env.API_MASTER_DEV;
delete process.env.LLM_PRE_SEND_DEV;
if (process.env.DSH_HOME) delete process.env.DSH_HOME;

const { createHookAdapter, makeNextAdapter, RETRY_PURPOSE, KILLSWITCH_KEY, KILLSWITCH_LEGACY_KEY, isHookDisabled, stateFilePath, core } = await import('../../lib/adapter/plugin-shell.mjs');
const api = await import('../../lib/adapter/api-pool.mjs');
const { createPoolStore } = await import('../../lib/pool.mjs');
const { createModelPoolStore, createPresetTaskMapStore, DEFAULT_PRESET_TASK_MAP, BUILTIN_PRESET_TASK_MAP } = await import('../../lib/model-pool.mjs');
const { apply: applyPlugin, name: pluginName, inject: pluginInject } = await import('../../lib/index.js');

// —— 基件 ——
const okChunk = { type: 'token', text: 'hi' };
const stopChunk = { type: 'finish', reason: { kind: 'stop' } };
const errChunk = { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'x' } } };
const iterOf = (chunks) => (async function* g() { yield* chunks; })();
const collect = async (stream) => { const out = []; for await (const c of stream) out.push(c); return out; };

let logs = [];
test.beforeEach(() => { logs = []; console.log = (...a) => logs.push(a.join(' ')); });
test.afterEach(() => { console.log = console.log; });

/** 建一套独立 store（每例独立，避免跨例串台）。 */
function makeStores(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `plugin-shell-store-${tag}-`));
  return {
    dir,
    poolStore: createPoolStore({ statePath: path.join(dir, 'pools.json'), onDebug: null }),
    modelPoolStore: createModelPoolStore({ statePath: path.join(dir, 'mp.json'), onDebug: null }),
    presetTaskMapStore: createPresetTaskMapStore({ statePath: path.join(dir, 'ptm.json') }),
  };
}
/** 建适配器（工厂即 setPoolReader 注入）。 */
function makeAdapter(tag) {
  const stores = makeStores(tag);
  const adapter = createHookAdapter(stores);
  return { adapter, ...stores };
}

/** mock 插件 ctx：on 按事件类型分槽捕获；llm.stream 模拟宿主 waterfall 再入；effect 收集清理。 */
function makeCtx({ sessions, agents, llmImpl, killswitch, llm = 'present', effect = true } = {}) {
  const calls = { llmStreams: [], handlerCalls: 0, registered: [], effects: [] };
  let rawHandler = null;
  const byType = new Map();
  const ctx = {
    on(type, fn) {
      calls.registered.push(type);
      byType.set(type, fn);
      if (type === 'llm/stream') rawHandler = fn;
      return () => { byType.delete(type); if (type === 'llm/stream') rawHandler = null; };
    },
    get(n) {
      if (n === 'sessions') return sessions;
      if (n === 'agents') return agents;
      if (n === 'hooksKillswitch') return killswitch; // 未安装总闸插件 → undefined（fail-open 的真实形态）
      if (n === 'llm') return llm === 'present' ? ctx.llm : undefined; // cordis get 口径：未提供返回 undefined
      return undefined;
    },
    ...(effect ? { effect: (execute) => { const d = execute(); calls.effects.push(d); return d; } } : {}),
    llm: {
      stream(o) { calls.llmStreams.push(o); return llmImpl ? llmImpl(o, run) : iterOf([okChunk, stopChunk]); },
    },
  };
  const run = (options, next) => { calls.handlerCalls += 1; return rawHandler(options, next); };
  return { ctx, calls, invoke: run, handlers: byType };
}

/** mock cordis 真 next：无参闭包语义 + 第二次调用抛错（对照 cordis/lib/index.js:910-914）。 */
function makeNext(impl) {
  const fn = function next(payload) {
    fn.payloads.push(payload);
    if (fn.calls >= 1) throw new Error('next() called multiple times');
    fn.calls += 1;
    return impl ? impl(payload) : iterOf([okChunk, stopChunk]);
  };
  fn.calls = 0;
  fn.payloads = [];
  return fn;
}

const LEDGER_OF = () => path.join(TMP, `ledger-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.jsonl`);

// ———— ⓪ 导出形态 ————
test('⓪ 适配器导出形态：RETRY_PURPOSE=api-master-retry；总闸主键 api-master、旧键 llm-pre-send；core 为静态命名空间', () => {
  assert.equal(RETRY_PURPOSE, 'api-master-retry', 'purpose 标记迁移（旧 llm-pre-send-retry 已废）');
  assert.equal(KILLSWITCH_KEY, 'api-master');
  assert.equal(KILLSWITCH_LEGACY_KEY, 'llm-pre-send');
  assert.equal(typeof core.intercept, 'function', '核心静态 import（不再 loadCore/热加载）');
  assert.equal(typeof createHookAdapter, 'function');
});

// ———— ① 无重定向：handler 恰调真 next 一次，返回其流 ————
test('① 无重定向（身份 unknown 直通）：handler 调真 next 恰一次、返回其流、不自调 llm.stream', async () => {
  const { adapter } = makeAdapter('a1');
  const { ctx, calls, invoke } = makeCtx({ sessions: { list: () => [] } }); // 空会话表 → 身份 unknown → 核心 passNative 直通
  const att = adapter.attach(ctx, { ledgerPath: LEDGER_OF() });
  try {
    const options = { provider: 'p1', model: 'm1', sessionId: 's1', messages: [{ role: 'user', content: 'q' }] };
    const next = makeNext();
    const result = invoke(options, next);
    assert.equal(typeof result[Symbol.asyncIterator], 'function', 'handler 返回 async iterable（bridgedStream 包装）');
    const chunks = await collect(result);
    assert.deepEqual(chunks, [okChunk, stopChunk], '消费到的正是真 next 返回的流内容');
    assert.equal(next.calls, 1, '真 next 恰调用一次');
    assert.equal(calls.llmStreams.length, 0, '无重定向时零自调 llm.stream');
    assert.equal(options.provider, 'p1', '原 options 未被壳改写');
  } finally { att.dispose(); }
});

// ———— ② 自家 purpose 直通：不进核心 ————
test('② purpose=api-master-retry：handler 直通 next()，不进核心（devlog 零输出）', async () => {
  const { adapter } = makeAdapter('a2');
  const { ctx, invoke } = makeCtx({ sessions: { list: () => [] } });
  const att = adapter.attach(ctx, { ledgerPath: LEDGER_OF() });
  try {
    const sentinel = iterOf([okChunk, stopChunk]);
    const next = makeNext(() => sentinel);
    process.env.API_MASTER_DEV = '1'; // 核心任一路径都会打 devlog；若进了核心必留痕
    let result;
    try {
      result = invoke({ purpose: RETRY_PURPOSE, provider: 'p-bypass', model: 'm1', sessionId: 's2', messages: [] }, next);
    } finally {
      delete process.env.API_MASTER_DEV;
    }
    assert.equal(result, sentinel, '直通分支原样返回 next() 的流（不经 bridgedStream 包装）');
    assert.equal(next.calls, 1, '真 next 恰一次');
    const devTraces = logs.filter((l) => l.includes('[api-master:dev]'));
    assert.equal(devTraces.length, 0, '核心零执行（purpose 分支在核心 intercept 之前）');
  } finally { att.dispose(); }
});

// ———— ②b/②c 钩子总闸 ————
test('②b 钩子总闸命中（主键 api-master）：handler 首行直通 next() 恰一次、核心零执行、状态文件未写（含事件监听器同样直通）', async () => {
  const { adapter } = makeAdapter('gk');
  const state = path.join(TMP, `gk-state-${Date.now()}.json`);
  const prevState = process.env.API_MASTER_STATE_FILE;
  process.env.API_MASTER_STATE_FILE = state;
  try {
    const { ctx, calls, invoke, handlers } = makeCtx({
      sessions: { list: () => [{ id: 'gk1', header: { id: 'gk1', delegationDepth: 0 } }] },
      agents: { get: () => ({ model: { current: () => ({ provider: 'pz', model: 'mz' }) } }) },
      killswitch: { isDisabled: () => true },
    });
    const ledger = path.join(TMP, `gk-ledger-${Date.now()}.jsonl`);
    const att = adapter.attach(ctx, { ledgerPath: ledger });
    process.env.API_MASTER_DEV = '1';
    const sentinel = iterOf([okChunk, stopChunk]);
    const next = makeNext(() => sentinel);
    let result;
    try { result = invoke({ provider: 'p1', model: 'm1', sessionId: 'gk1', messages: [] }, next); }
    finally { delete process.env.API_MASTER_DEV; }
    assert.equal(result, sentinel, '命中即把真 next 的流原样交回（不经 bridgedStream 包装）');
    assert.equal(next.calls, 1, '真 next 恰一次');
    assert.deepEqual(next.payloads, [undefined], '直通调用不带参（路由原样）');
    assert.equal(calls.llmStreams.length, 0, '零自调');
    assert.equal(logs.filter((l) => l.includes('[api-master:dev]')).length, 0, '核心零执行（dev 模式下无任何 devlog）');
    // 事件订阅侧同一查询：命中即 return，不写状态文件、不写台账
    const listener = handlers.get('session/event');
    assert.equal(typeof listener, 'function', '壳注册了 session/event 监听器');
    assert.doesNotThrow(() => listener({ id: 'gk1', header: { delegationDepth: 0 }, append: () => { throw new Error('must-not-append'); } },
      { type: 'model/selection', data: { provider: 'pn', model: 'mn' } }));
    assert.equal(fs.existsSync(state), false, '状态文件零写入（llm/stream 与 session/event 两条入口都未写）');
    assert.equal(fs.existsSync(ledger), false, '台账零写入');
    att.dispose();
  } finally {
    if (prevState === undefined) delete process.env.API_MASTER_STATE_FILE; else process.env.API_MASTER_STATE_FILE = prevState;
  }
});

test('②b-legacy 旧总闸键 llm-pre-send 命中：同样停用＋打一行 WARN 提示改用新键', async () => {
  const { adapter } = makeAdapter('gkl');
  const asked = [];
  const killswitch = { isDisabled: (k) => { asked.push(k); return k === KILLSWITCH_LEGACY_KEY; } };
  const { ctx, invoke } = makeCtx({ sessions: { list: () => [] }, killswitch });
  const att = adapter.attach(ctx, { ledgerPath: LEDGER_OF() });
  try {
    const warns = [];
    const origWarn = console.warn;
    console.warn = (...a) => warns.push(a.join(' '));
    try {
      const next = makeNext();
      await collect(invoke({ provider: 'p1', model: 'm1', sessionId: 'gl1', messages: [] }, next));
      assert.equal(next.calls, 1, '直通');
      assert.deepEqual(asked.slice(0, 2), ['api-master', 'llm-pre-send'], '先问主键再问旧键');
      assert.equal(warns.filter((w) => w.includes('旧键') && w.includes('llm-pre-send')).length >= 1, true, '旧键命中打 WARN');
      assert.equal(logs.filter((l) => l.includes('[api-master:dev]')).length, 0, '核心零执行');
    } finally { console.warn = origWarn; }
  } finally { att.dispose(); }
});

test('②c 总闸服务缺席（fail-open）：ctx.get 返回 undefined → 核心照常接管', async () => {
  const { adapter } = makeAdapter('gkf');
  const { ctx, calls, invoke } = makeCtx({ sessions: { list: () => [] } }); // 不传 killswitch＝未安装总闸
  assert.equal(ctx.get('hooksKillswitch'), undefined, 'mock 如实复现「总闸插件未安装」');
  const att = adapter.attach(ctx, { ledgerPath: LEDGER_OF() });
  try {
    process.env.API_MASTER_DEV = '1';
    const next = makeNext();
    let chunks;
    try { chunks = await collect(invoke({ provider: 'p2', model: 'm2', sessionId: 'gf1', messages: [] }, next)); }
    finally { delete process.env.API_MASTER_DEV; }
    assert.deepEqual(chunks, [okChunk, stopChunk], '消费到真 next 的流内容');
    assert.equal(next.calls, 1, '真 next 恰一次');
    assert.equal(calls.llmStreams.length, 0, '无重定向零自调');
    assert.ok(logs.some((l) => l.includes('[api-master:dev]') && l.includes('身份 unknown')), '核心照常接管（fail-open）：devlog 可见入口路径');
  } finally { att.dispose(); }
});

test('②d isHookDisabled 直测：判定器抛错 → fail-open false；主键 true → true 不问旧键', () => {
  assert.equal(isHookDisabled({ get: () => { throw new Error('boom'); } }), false);
  assert.equal(isHookDisabled(undefined), false);
  assert.equal(isHookDisabled({ get: () => undefined }), false);
  const asked = [];
  assert.equal(isHookDisabled({ get: () => ({ isDisabled: (k) => { asked.push(k); return k === 'api-master'; } }) }), true);
  assert.deepEqual(asked, ['api-master'], '主键命中不再问旧键');
});

// ———— ③ 核心改路由返回替换流 ————
test('③ 主代理默认 API＝手选，失败记忆不参与（约定「每一次判断独立」）：payload 手选 p1/m1 仍直通原路由；首发带 per-attempt signal 走 llm.stream', async () => {
  const { adapter } = makeAdapter('a3');
  const { ctx, calls, invoke } = makeCtx({
    sessions: { list: () => [{ id: 's3', header: { id: 's3', delegationDepth: 0 } }] },
    agents: { get: () => ({ model: { current: () => ({ provider: 'p9', model: 'm9' }) } }) },
  });
  const att = adapter.attach(ctx, { ledgerPath: LEDGER_OF() });
  try {
    // 旧语义（旧逻辑「有失败记忆→队外改路由」）已按 约定「主对话判断独立、不受历史影响」拆除：
    // payload 手选 p1/m1 是当下意图，直接作默认 API 直通；失败记忆不参与路由判定。
    core.recordApiFailure({ provider: 'p1', model: 'm1' }, { code: 'rate_limit', brief: 'seed-429' });
    const options = { provider: 'p1', model: 'm1', sessionId: 's3', messages: [{ role: 'user', content: 'q' }] };
    Object.freeze(options);
    const next = makeNext();
    const chunks = await collect(invoke(options, next));
    assert.deepEqual(chunks, [okChunk, stopChunk], '宿主消费到核心流');
    // 新语义（2026-12-29 尾段挂起修复）：首发也带 per-attempt AbortSignal 走 llm.stream（可中止旧请求），不再经真 next 透传。
    assert.equal(next.calls, 0, '真 next 零次（首发已改走 llm.stream 携带可中止 signal）');
    assert.equal(calls.llmStreams.length, 1, '首发即自调一次（带新 signal 的克隆）');
    const sent = calls.llmStreams[0];
    assert.equal(sent.provider, 'p1', '手选 provider 仍为 p1（失败记忆不改路由）');
    assert.equal(sent.model, 'm1', '手选 model 仍为 m1');
    assert.equal(sent.purpose, RETRY_PURPOSE, '自调带防重入 purpose');
    assert.ok(sent.signal instanceof AbortSignal, '克隆携带 per-attempt AbortSignal');
    assert.equal(sent.signal.aborted, false, '首发 signal 未中止');
    assert.equal(options.signal, undefined, '原冻结 options 未被加 signal');
    assert.equal(next.payloads.length, 0, '真 next 未被调用');
  } finally { att.dispose(); core.recordApiSuccess({ provider: 'p1', model: 'm1' }); }
});
// ———— ③b 手选强制直通（最高优先级约定，手选-5 同源效果） ————
test('③b 手选强制可用（实时选择覆盖但 payload 无近期失败记忆）：payload 手选仍直发 p1/m1；首发带 per-attempt signal 走 llm.stream', async () => {
  const { adapter } = makeAdapter('a3b');
  const { ctx, calls, invoke } = makeCtx({
    sessions: { list: () => [{ id: 's3b', header: { id: 's3b', delegationDepth: 0 } }] },
    agents: { get: () => ({ model: { current: () => ({ provider: 'p9', model: 'm9' }) } }) },
  });
  const att = adapter.attach(ctx, { ledgerPath: LEDGER_OF() });
  try {
    // 与 ③ 唯一差异＝无失败记忆：payload p1/m1 是手选 → 强制直发，宿主 current 不得劫持
    const options = { provider: 'p1', model: 'm1', sessionId: 's3b', messages: [{ role: 'user', content: 'q' }] };
    const next = makeNext();
    const chunks = await collect(invoke(options, next));
    assert.deepEqual(chunks, [okChunk, stopChunk], '手选直发正常完成');
    // 新语义：带新 signal 的克隆不再命中 sameRoute 原生 next，改走 llm.stream({...p,purpose})；路由仍是手选 p1/m1。
    assert.equal(next.calls, 0, '真 next 零次');
    assert.equal(calls.llmStreams.length, 1, '首发自调恰一次');
    const sent = calls.llmStreams[0];
    assert.equal(sent.provider, 'p1', '手选 provider 不被宿主 current p9 劫持');
    assert.equal(sent.model, 'm1', '手选 model 不被宿主 current m9 劫持');
    assert.equal(sent.purpose, RETRY_PURPOSE, '自调带防重入 purpose');
    assert.ok(sent.signal instanceof AbortSignal, '克隆携带 per-attempt AbortSignal');
    assert.equal(sent.signal.aborted, false, '首发 signal 未中止');
    assert.equal(next.payloads.length, 0, '真 next 未被调用');
  } finally { att.dispose(); }
});

// ———— ③c 钩子层注入（约定「手动发消息 low，队列排队时送不到」）————
test('③c 钩子层注入：重启后有本会话残留 → 恢复提示注入首条消息 content 并随请求发出；残留删；辅助请求不注入；目标续轮触发', async () => {
  const ac = await import('../../lib/adapter/active-comm.mjs');
  const { adapter } = makeAdapter('a3c');
  const { ctx, calls, invoke } = makeCtx({
    sessions: { list: () => [{ id: 's3c', header: { id: 's3c', delegationDepth: 0 } }] },
    agents: { get: () => ({ model: { current: () => ({ provider: 'p1', model: 'm1' }) } }) },
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-inject-'));
  ac.setActiveLedgerPath(dir);
  fs.mkdirSync(ac.activeDir(), { recursive: true });
  // 残留：本会话 LLM 流中断（pid 已死）+ 子代理残留（parentSession=本会话）
  const dead = 999_999;
  fs.writeFileSync(path.join(ac.activeDir(), 'r-1.json'), JSON.stringify({ id: 'r-1', pid: dead, at: new Date().toISOString(), sessionId: 's3c', api: { provider: 'px', model: 'mx' }, kind: 'llm', payload: {} }));
  fs.writeFileSync(path.join(ac.activeDir(), 'r-2.json'), JSON.stringify({ id: 'r-2', pid: dead, at: new Date().toISOString(), sessionId: 'sub-x', parentSession: 's3c', api: { provider: 'px', model: 'mx' }, kind: 'llm', payload: { messages: [{ role: 'assistant', content: [{ type: 'tool-call', name: 'write', arguments: { file_path: 'C:/a.txt' } }] }] } }));
  let resumeCalls = 0;
  core.setResumeGoalForInjection(async () => { resumeCalls++; return { resumed: true, id: 'g1' }; });
  const att = adapter.attach(ctx, { ledgerPath: LEDGER_OF() });
  try {
    const options = { provider: 'p1', model: 'm1', sessionId: 's3c', messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'q' }] };
    Object.freeze(options); // 宿主 deepFreeze 入口
    const next = makeNext();
    const chunks = await collect(invoke(options, next));
    assert.deepEqual(chunks, [okChunk, stopChunk], '请求正常完成');
    // 注入改写了 payload（浅拷贝）→ 核心 confirmSend 有参调 adaptedNext → 走 ctx.get(llm).stream 自调（适配层契约：无参=透传原请求，有参=按改写 payload 发）
    assert.equal(calls.llmStreams.length, 1, '注入后按改写 payload 自调一次');
    const sent = calls.llmStreams[0];
    assert.equal(sent.provider, 'p1', 'provider 不变（主对话手选＝payload）');
    const first = sent.messages[0];
    const texts = Array.isArray(first.content) ? first.content.filter((b) => b.type === 'text').map((b) => b.text) : [];
    assert.ok(texts.some((t) => t.includes('sys')), '原 system 内容保留');
    assert.ok(texts.some((t) => t.includes('[api-master 恢复]') && t.includes('px/mx')), '本会话 LLM 流中断提示注入首条 content');
    assert.ok(texts.some((t) => t.includes('[api-master 恢复·子代理]') && t.includes('sub-x')), '子代理 checkpoint 提示注入首条 content');
    assert.equal(sent.messages.length, 2, '不新增 message');
    assert.equal(options.messages[0].content, 'sys', '原冻结对象未被改写');
    assert.equal(fs.existsSync(path.join(ac.activeDir(), 'r-1.json')), false, '本会话残留取走即删');
    assert.equal(fs.existsSync(path.join(ac.activeDir(), 'r-2.json')), false, '子代理残留取走即删');
    assert.equal(resumeCalls, 1, '有 self 残留 → 目标续轮调一次');
    // 第二次请求：残留已清，不再续轮
    const next2 = makeNext();
    await collect(invoke({ provider: 'p1', model: 'm1', sessionId: 's3c', messages: [{ role: 'user', content: 'q2' }] }, next2));
    assert.equal(resumeCalls, 1, '残留已清 → 不再续轮');
    // 辅助请求（purpose 非空）：有残留也不注入
    fs.writeFileSync(path.join(ac.activeDir(), 'r-3.json'), JSON.stringify({ id: 'r-3', pid: dead, at: new Date().toISOString(), sessionId: 's3c', api: null, payload: {} }));
    const next3 = makeNext();
    await collect(invoke({ provider: 'p1', model: 'm1', sessionId: 's3c', purpose: 'compaction', messages: [{ role: 'user', content: 'c' }] }, next3));
    assert.equal(fs.existsSync(path.join(ac.activeDir(), 'r-3.json')), true, '辅助请求不取残留（留给主请求）');
    assert.equal(resumeCalls, 1, '辅助请求不续轮');
  } finally { att.dispose(); core.setResumeGoalForInjection(null); ac.setActiveLedgerPath(''); fs.rmSync(dir, { recursive: true, force: true }); }
});

// ———— ④ 首发即走 llm.stream（带 per-attempt signal）＋防递归验证 ————
test('④ 队内直透首发：带 per-attempt signal 的克隆走 ctx.get(llm).stream（带标记），自调再入 handler 因 purpose 直通——无递归（旧「首发经真 next」契约作废）', async () => {
  const { adapter } = makeAdapter('a4');
  const innerNext = makeNext();
  const { ctx, calls, invoke } = makeCtx({
    sessions: { list: () => [{ id: 's4', header: { id: 's4', delegationDepth: 0 } }] },
    agents: { get: () => undefined },
    llmImpl: (o, run) => {
      if (o.purpose === RETRY_PURPOSE) return run(o, innerNext);
      return iterOf([okChunk, stopChunk]);
    },
  });
  const att = adapter.attach(ctx, { ledgerPath: LEDGER_OF() });
  try {
    const options = { provider: 'p4', model: 'm4', sessionId: 's4', messages: [] };
    const outerNext = makeNext(() => iterOf([errChunk]));
    const chunks = await collect(invoke(options, outerNext));
    assert.deepEqual(chunks, [okChunk, stopChunk], '合规流经自调再入后正常交付宿主');
    // 新语义（2026-12-29 批准）：首发克隆带 per-attempt AbortSignal → sameRoute 不命中 → 首发即改走 llm.stream；
    // 旧断言「首发经真 next 一次」作废（outerNext 返回的 errChunk 不再被消费）。
    assert.equal(outerNext.calls, 0, '真 next 零次（首发不走原生 next）');
    assert.equal(outerNext.payloads.length, 0, '真 next 未收到任何 payload');
    assert.equal(calls.llmStreams.length, 1, '首发自调恰一次');
    const sent = calls.llmStreams[0];
    assert.equal(sent.purpose, RETRY_PURPOSE);
    assert.equal(sent.provider, 'p4');
    assert.ok(sent.signal instanceof AbortSignal, '自调 payload 携带 per-attempt AbortSignal');
    assert.equal(sent.signal.aborted, false, '首发 signal 未中止');
    assert.equal(innerNext.calls, 1, '自调再入的内层 next 恰一次（purpose 直通）');
    assert.equal(calls.handlerCalls, 2, 'handler 恰被进两次（原调＋purpose 再入直通）');
    assert.equal(options.purpose, undefined, '原 options 不被原地加标记');
    assert.equal(options.signal, undefined, '原 options 不被加 signal');
    assert.equal(sent.messages, options.messages, '消息数组仍为同一引用（路由/上下文未改）');
  } finally { att.dispose(); }
});

// ———— ④b llm 服务缺席：改路由发送回落、不挂起 ————
test('④b llm 服务缺席（ctx.get(llm) 返回 undefined）：同路由直通照常；改路由发送回落真 next 或抛错被核心按失败处理，不挂起', async () => {
  const { adapter } = makeAdapter('a4b');
  // 形态①：同路由直通（身份 unknown）
  const a = makeCtx({ sessions: { list: () => [] }, llm: 'absent' });
  const att1 = adapter.attach(a.ctx, { ledgerPath: LEDGER_OF() });
  const next1 = makeNext();
  assert.deepEqual(await collect(a.invoke({ provider: 'p1', model: 'm1', sessionId: 'u1', messages: [] }, next1)), [okChunk, stopChunk], '直通不依赖 llm 服务');
  att1.dispose();
  // 形态②：makeNextAdapter 直测——改路由且真 next 未用 → 回落真 next；真 next 已用 → 抛错（不挂起）
  const ctxAbsent = { get: () => undefined };
  const options = Object.freeze({ provider: 'pa', model: 'ma', messages: [] });
  const next2 = makeNext();
  const send = makeNextAdapter(ctxAbsent, options, next2);
  const s1 = send({ ...options, provider: 'pb' });
  assert.equal(next2.calls, 1, 'llm 缺席：改路由回落真 next');
  await collect(s1);
  assert.throws(() => send({ ...options, provider: 'pc' }), /llm service unavailable/, '真 next 已用且 llm 缺席：同步抛错（核心 confirmSend 捕获为失败）');
});

// ———— ⑤ attach/detach 生命周期：插件禁用即钩子零生效（硬约束） ————
test('⑤ dispose 后监听器全部注销：llm/stream 与 session/event 监听器拆除、重试定时器停止、再触发事件零写入', async () => {
  const { adapter } = makeAdapter('a5');
  const state = path.join(TMP, `a5-state-${Date.now()}.json`);
  const prevState = process.env.API_MASTER_STATE_FILE;
  process.env.API_MASTER_STATE_FILE = state;
  try {
    const listeners = [];
    const root = { on: (ev, fn) => { listeners.push({ ev, fn }); return () => { const i = listeners.findIndex((x) => x.fn === fn); if (i >= 0) listeners.splice(i, 1); }; } };
    const { ctx, calls, handlers } = makeCtx({ sessions: { list: () => [] } });
    ctx.root = root;
    const att = adapter.attach(ctx, { ledgerPath: LEDGER_OF() });
    assert.equal(handlers.size, 1, 'attach 注册 llm/stream');
    assert.equal(listeners.filter((x) => x.ev === 'session/event').length, 3, 'attach 注册 session/event 到 root（信号 listener + 工具台账 listener + 预设变更 listener）');
    att.dispose();
    assert.equal(handlers.size, 0, 'dispose：llm/stream 监听器已拆');
    assert.equal(listeners.length, 0, 'dispose：session/event 监听器已拆');
    att.dispose(); // 幂等
    // 拆后 rawHandler 为 null：再 invoke 不应再进核心
    process.env.API_MASTER_DEV = '1';
    const next = makeNext();
    try {
      // handlers 已空，invoke 走 rawHandler=null → 此处直接验证 handlers 中无 llm/stream
      assert.equal(handlers.has('llm/stream'), false, '无残留 handler');
    } finally { delete process.env.API_MASTER_DEV; }
    assert.equal(calls.effects.length, 1, 'attach 经 ctx.effect 恰登记一个 dispose');
    assert.equal(fs.existsSync(state), false, '全程未写状态文件');
  } finally {
    if (prevState === undefined) delete process.env.API_MASTER_STATE_FILE; else process.env.API_MASTER_STATE_FILE = prevState;
  }
});

test('⑤b 宿主触发 ctx.effect 清理函数（等价插件禁用）：等价 dispose', async () => {
  const { adapter } = makeAdapter('a5b');
  const { ctx, calls, handlers } = makeCtx({ sessions: { list: () => [] } });
  adapter.attach(ctx, { ledgerPath: LEDGER_OF() });
  assert.equal(handlers.size, 2, '无 root：llm/stream 与 session/event 都挂 ctx 自身（原⑦ 回落语义；Map 按事件名去重，三个 session/event listener 同键）');
  assert.equal(calls.effects.length, 1);
  calls.effects[0](); // 宿主禁用插件 → 调 effect 返回的清理
  assert.equal(handlers.size, 0, 'effect 清理后两处监听器全拆');
});

test('⑤c 重复 attach 抛错；detach 未 attach 无操作', () => {
  const { adapter } = makeAdapter('a5c');
  const a = makeCtx({ sessions: { list: () => [] } });
  const b = makeCtx({ sessions: { list: () => [] } });
  const att = adapter.attach(a.ctx, { ledgerPath: LEDGER_OF() });
  assert.throws(() => adapter.attach(b.ctx, {}), /already attached/);
  att.dispose();
  const att2 = adapter.attach(b.ctx, { ledgerPath: LEDGER_OF() });
  att2.dispose();
  adapter.detach();
});

test('⑤d 无 ctx.effect 时回落 ctx.on(dispose)：清理仍登记', () => {
  const { adapter } = makeAdapter('a5d');
  const { ctx, handlers } = makeCtx({ sessions: { list: () => [] }, effect: false });
  const att = adapter.attach(ctx, { ledgerPath: LEDGER_OF() });
  assert.equal(handlers.has('dispose'), true, '无 effect 面时经 on(dispose) 兜底');
  handlers.get('dispose')();
  assert.equal(handlers.has('llm/stream'), false);
  att.dispose();
});

// ———— ⑥ 池 reader 注入链与横幅 ————
test('⑥ createHookAdapter 把三个 store 包成 poolReader 注入核心；横幅按 store 状态打；旧 config 键打 WARN', async () => {
  const { adapter, poolStore, modelPoolStore } = makeAdapter('a6');
  assert.equal(api.getPoolReader(), adapter.getPoolReader(), '工厂即注入核心消费面');
  const reader = adapter.getPoolReader();
  await poolStore.set('s6', { useSystem: false, configureTeam: false, configureTask: true, apis: [{ name: 'p1', main: 'p1', team: '', task: 'p1' }, { name: 'p2', main: 'p2', team: '', task: '' }], updatedAt: 1 });
  assert.deepEqual([...reader.sessionAllowSet('s6', 'subagent')], ['p1'], 'reader.sessionAllowSet 读 poolStore');
  assert.equal(reader.sessionAllowSet('nope', 'lead'), null);
  assert.equal(reader.modelPool(), null, '模型池未配置 → null');
  await modelPoolStore.set({ apiSwitches: [], pools: { logic: [], normal: [{ provider: 'x', model: 'y' }], multimodal: [] } });
  assert.equal(reader.modelPool().pools.normal[0].provider, 'x', 'reader.modelPool 读 modelPoolStore');
  // 约定「身份标识与全局 API 策略绑定」：store 文件不存在时的初始值由 {} 改为预填 DEFAULT_PRESET_TASK_MAP（旧断言「未配置 → {}」已废）
  assert.deepEqual(reader.presetTaskMap(), { ...DEFAULT_PRESET_TASK_MAP, ...BUILTIN_PRESET_TASK_MAP }, 'presetTaskMap 文件不存在 → reader 读到 BUILTIN∪预填默认映射（缺省补齐）');
  // 席位定位覆盖：reader.seatRole 直读 poolStore 的 seatRoles；无覆盖 → null
  await poolStore.setSeatRole('s6', 'task', 'ptc');
  assert.deepEqual(reader.seatRole('s6'), { task: 'ptc' }, 'reader.seatRole 读 poolStore.getSeatRoles');
  assert.equal(reader.seatRole('nope'), null, '无覆盖会话 → null（自动判定）');
  // 横幅：有槽无 WARN
  const { ctx } = makeCtx({ sessions: { list: () => [] } });
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => warns.push(a.join(' '));
  let att;
  try {
    att = adapter.attach(ctx, { ledgerPath: LEDGER_OF(), corePath: 'C:/x/hook-core.mjs', poolsPath: 'C:/x/pools.json', apiMasterStateDir: 'C:/x' });
  } finally { console.warn = origWarn; }
  try {
    assert.ok(logs.some((l) => l === '[api-pool] sessions=1 modelPool=configured'), '横幅改读 store：sessions=1 modelPool=configured');
    assert.equal(warns.filter((w) => w.includes('已随 pre-send 合并废除')).length, 3, '三个旧 config 键各打一行 WARN');
    assert.deepEqual(att.legacyWarn, ['corePath', 'poolsPath', 'apiMasterStateDir']);
  } finally { att.dispose(); }
});

test('⑥b 横幅 fail-open：store 空时打 WARN 明示', () => {
  const { adapter } = makeAdapter('a6b');
  const { ctx } = makeCtx({ sessions: { list: () => [] } });
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => warns.push(a.join(' '));
  let att;
  try { att = adapter.attach(ctx, { ledgerPath: LEDGER_OF() }); } finally { console.warn = origWarn; }
  try {
    assert.ok(logs.some((l) => l === '[api-pool] sessions=0 modelPool=empty'));
    assert.equal(warns.filter((w) => w.includes('会话池未配置，过滤 fail-open')).length, 1);
  } finally { att.dispose(); }
});

// ———— ⑦ makeNextAdapter 契约直测 ————
test('⑦ makeNextAdapter 契约直测：同路由首发→真 next；改路由首发→llm.stream；第 2 次起→llm.stream；全带 api-master-retry', async () => {
  const { ctx, calls } = makeCtx();
  const options = Object.freeze({ provider: 'pa', model: 'ma', messages: [] });
  const next = makeNext();
  const send = makeNextAdapter(ctx, options, next);
  const s1 = send(options);
  assert.equal(next.calls, 1, '同路由首发用真 next');
  const s2 = send({ ...options, provider: 'pb' });
  assert.equal(next.calls, 1, '改路由不碰真 next');
  assert.equal(calls.llmStreams.length, 1);
  assert.equal(calls.llmStreams[0].purpose, 'api-master-retry');
  const s3 = send(options);
  assert.equal(calls.llmStreams.length, 2, '第 2 次起一律 llm.stream');
  assert.equal(calls.llmStreams[1].purpose, 'api-master-retry');
  await collect(s1); await collect(s2); await collect(s3);
});

// ———— ⑧ 与 api-master apply 同注册（单插件形态） ————
test('⑧ api-master apply 内挂钩子：apply 后 ctx 上有 llm/stream 与 session/event 监听器；dispose 返回函数拆之；inject=[]', async () => {
  assert.equal(pluginName, 'api-master');
  assert.deepEqual(pluginInject, [], 'inject 保持空数组（不前置等待 llm）');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-shell-apply-'));
  const rootListeners = [];
  const root = { on: (ev, fn) => { rootListeners.push({ ev, fn }); return () => { const i = rootListeners.findIndex((x) => x.fn === fn); if (i >= 0) rootListeners.splice(i, 1); }; } };
  const effects = [];
  const handlers = new Map();
  const ctx = {
    root,
    on(type, fn) { handlers.set(type, fn); return () => handlers.delete(type); },
    get() { return undefined; }, // 无 connection → 路由走延迟注入分支；无 llm → 钩子直通
    inject() { /* 无 connection 服务：延迟注入永不触发 */ },
    effect(execute) { const d = execute(); effects.push(d); return d; },
  };
  const plugin = applyPlugin(ctx, { statePath: path.join(dir, 'pools.json'), modelPoolStatePath: path.join(dir, 'mp.json'), presetTaskMapStatePath: path.join(dir, 'ptm.json'), disableMarkerPath: path.join(dir, 'none.marker'), profileYmlPath: path.join(dir, 'nope.yml') });
  try {
    assert.equal(typeof plugin.hook?.attach, 'function', 'apply 返回 hook 适配器');
    assert.equal(handlers.has('llm/stream'), true, 'apply 内已注册 llm/stream');
    assert.equal(rootListeners.filter((x) => x.ev === 'session/event').length, 3, 'apply 内已注册 session/event（信号 + 工具台账 + 预设变更）');
    assert.equal(pluginInject.length, 0);
    // 行为级：经 apply 挂的 handler 对身份 unknown 请求直通
    const next = makeNext();
    const out = await collect(handlers.get('llm/stream')({ provider: 'p', model: 'm', sessionId: 'nobody', messages: [] }, next));
    assert.deepEqual(out, [okChunk, stopChunk], 'apply 内钩子接管请求');
    assert.equal(next.calls, 1);
    // dispose：拆两处监听
    plugin.dispose();
    assert.equal(handlers.has('llm/stream'), false, 'dispose 拆 llm/stream');
    assert.equal(rootListeners.length, 0, 'dispose 拆 session/event');
  } finally {
    plugin.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ———— ⑨ 静默重试提示（全局池开关 silentNotices；约定「默认开启」：缺省＝静默）————
test('⑨ 静默重试提示：createHookAdapter 装配的 reader 直读 modelPool.silentNotices——缺省/未配置/true 时 core.emitNotice 整体静默（零 append 零 stdout）；显式 false 照常播报；静默期不占去重窗口', async () => {
  const { adapter, modelPoolStore, dir } = makeAdapter('silent');
  try {
    // reader 在场但模型池未配置（get()=null）→ 缺省 true＝静默（约定「默认开启」，零 append 零 stdout 即回归用例）
    const sink0 = [];
    const logsBefore0 = logs.length;
    core.emitNotice('正在尝试 p / m…', { session: { append: (t, d) => { sink0.push([t, d]); } }, sessionId: 's-silent0', kind: 'trying:p::m', delayMs: 1 });
    assert.equal(sink0.length, 0, '模型池未配置 → 静默（缺省 true＝默认开启；删 emitNotice 静默判断即本段红）');
    assert.equal(logs.length, logsBefore0, '模型池未配置 → stdout 同样不发');
    // 经真实 store 显式 false（取消勾选，落盘持久）→ 播报恢复
    await modelPoolStore.set({ apiSwitches: [], pools: { logic: [], normal: [], multimodal: [] }, silentNotices: false });
    const sink = [];
    core.emitNotice('正在尝试 p / m…', { session: { append: (t, d) => { sink.push([t, d]); } }, sessionId: 's-silent1', kind: 'trying:p::m', delayMs: 1 });
    assert.equal(sink.length, 2, '显式 false：一对 command/run+done（先 run 后 done）');
    assert.equal(sink[0][0], 'command/run', '先 run');
    assert.equal(sink[1][0], 'command/done', '后 done');
    assert.equal(sink[1][1].text, '正在尝试 p / m…', '摘要＝提示正文');
    assert.equal(logs.length > logsBefore0, true, '显式 false：stdout 照常');
    // 切回静默（显式 true，键不落盘＝缺省开）→ 静默且不占去重窗口
    await modelPoolStore.set({ apiSwitches: [], pools: { logic: [], normal: [], multimodal: [] }, silentNotices: true });
    const sink2 = [];
    let logsMark = logs.length;
    core.emitNotice('正在尝试 p2 / m2…', { session: { append: (t, d) => { sink2.push([t, d]); } }, sessionId: 's-silent1', kind: 'trying:p2::m2', delayMs: 1 });
    assert.equal(sink2.length, 0, '显式 true → 静默（键缺席＝缺省开）');
    assert.equal(logs.length, logsMark, '显式 true → stdout 不发');
    // 静默期不占去重窗口：静默中发过 textB（窗口未写），切回显式 false 后同会话同文案立即可发（若静默期写了窗口，5 秒内此处会被压即红）
    await modelPoolStore.set({ apiSwitches: [], pools: { logic: [], normal: [], multimodal: [] }, silentNotices: false });
    core.emitNotice('正在尝试 p2 / m2…', { session: { append: (t, d) => { sink2.push([t, d]); } }, sessionId: 's-silent1', kind: 'trying:p2::m2', delayMs: 1 });
    assert.equal(sink2.length, 2, '切回播报态：同会话同文案立即可发（静默期未写去重窗口）');
    // 粘滞面：不带键的覆盖写（池保存/池清洗形态）不抹掉显式 false——重新落显式 false 后缺省写保留
    await modelPoolStore.set({ apiSwitches: [], pools: { logic: [], normal: [], multimodal: [] }, silentNotices: false });
    await modelPoolStore.set({ apiSwitches: [], pools: { logic: [], normal: [], multimodal: [] } });
    assert.equal(modelPoolStore.get().silentNotices, false, '不带键的 store.set 粘滞保留显式 false（回归防抹回缺省开）');
  } finally {
    adapter.detach();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ———— 事件订阅（原 tests/model-switch-signal.test.mjs 十例并入；mock 照搬，import 改指适配器）————
// 对象：attach 内第二处监听 ctx.root.on('session/event') → leader 的 model/selection 镜像进状态文件
// mainApis 分槽（source='model-selection-event'），台账经 config.signalLedgerPath 注入临时文件。
// 不变量：只读会话事件、只写状态文件与自家台账——每个用例的会话对象都带 append 探针，结束时断言零调用。

function sigEnv() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-shell-signal-'));
  const state = path.join(tmp, 'state.json');
  process.env.API_MASTER_STATE_FILE = state; // 路径注入与核心同环境变量（stateFilePath 同口径）
  return { tmp, state, ledger: path.join(tmp, 'ledger.jsonl') };
}

function sigSession(id, header, sink) {
  return { id, header, append: (...args) => sink.push([id, ...args]) };
}

function sigModelSel(provider, model, extra = {}) {
  return { type: 'model/selection', seq: 1, time: new Date().toISOString(), data: { provider, model, ...extra } };
}

function sigRoot() {
  const listeners = [];
  const root = {
    on: (ev, fn) => {
      listeners.push({ ev, fn });
      return () => {
        const i = listeners.findIndex((x) => x.fn === fn);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
  };
  return { root, listeners };
}

function sigCtx(root) {
  const ctxListeners = [];
  const cleanups = [];
  const ctx = {
    root,
    on: (ev, fn) => { ctxListeners.push({ ev, fn }); return () => {}; },
    effect: (execute) => { const dispose = execute(); cleanups.push(dispose); return dispose; },
  };
  return { ctx, ctxListeners, cleanups };
}

function sigEmit(listeners, session, event) {
  for (const { fn } of [...listeners]) fn(session, event);
}

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

function ledgerLines(f) {
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l));
}

const attachSig = (adapter, ctx, cfg) => adapter.attach(ctx, cfg);

test('事件订阅（原①）attach 不抛：root 上恰挂一个 session/event；plugin 自身 ctx 不挂 session/event', () => {
  const { adapter } = makeAdapter('s1');
  const { root, listeners } = sigRoot();
  const { ctx, ctxListeners } = sigCtx(root);
  const att = attachSig(adapter, ctx, {});
  try {
    assert.doesNotThrow(() => {});
    assert.equal(listeners.filter((x) => x.ev === 'session/event').length, 3, '信号 + 工具台账 + 预设变更三 listener');
    assert.equal(ctxListeners.filter((x) => x.ev === 'session/event').length, 0);
  } finally { att.dispose(); }
});

test('工具执行台账：session/event 广播 tool/call → 台账登记 kind=tool；tool/result → 按 callId 退出删文件', async () => {
  const ac = await import('../../lib/adapter/active-comm.mjs');
  const { adapter } = makeAdapter('s-tool');
  const { root, listeners } = sigRoot();
  const { ctx } = sigCtx(root);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-tool-ledger-'));
  ac.setActiveLedgerPath(dir);
  const att = attachSig(adapter, ctx, {});
  try {
    const toolListeners = listeners.filter((x) => x.ev === 'session/event').map((x) => x.fn);
    assert.ok(toolListeners.length >= 2, `信号 listener + 工具 listener 都挂 root（实际 ${toolListeners.length}）`);
    const active = () => ac.activeDir();
    const sess = { id: 'sess-tool-1', header: {} };
    const callEv = { type: 'tool/call', data: { turn: 1, step: 1, callId: 'call_T1', name: 'write', arguments: { file_path: 'C:/a.txt', content: 'x' } } };
    for (const fn of toolListeners) fn(sess, callEv);
    const files = fs.readdirSync(active()).filter((n) => n.endsWith('.json'));
    assert.equal(files.length, 1, 'tool/call → 台账 1 文件');
    const rec = JSON.parse(fs.readFileSync(path.join(active(), files[0]), 'utf8'));
    assert.equal(rec.kind, 'tool');
    assert.equal(rec.tool.callId, 'call_T1');
    assert.equal(rec.sessionId, 'sess-tool-1', 'sessionId 来自 session.id');
    assert.deepEqual(rec.payload, { file_path: 'C:/a.txt', content: 'x' }, 'arguments 落盘');
    const resEv = { type: 'tool/result', data: { turn: 1, step: 1, message: { role: 'tool', source: { kind: 'tool', callId: 'call_T1' }, isError: false } } };
    for (const fn of toolListeners) fn(sess, resEv);
    assert.equal(fs.readdirSync(active()).filter((n) => n.endsWith('.json')).length, 0, 'tool/result → 文件删');
    // isError 结果
    for (const fn of toolListeners) fn(sess, { type: 'tool/call', data: { callId: 'call_T2', name: 'read', arguments: {} } });
    for (const fn of toolListeners) fn(sess, { type: 'tool/result', data: { message: { source: { callId: 'call_T2' }, isError: true } } });
    assert.equal(ac.activeComms.size, 0, 'isError 结果也正常退出');
    // 无 callId / 非工具事件：不登记
    for (const fn of toolListeners) fn(sess, { type: 'tool/call', data: { name: 'x' } });
    for (const fn of toolListeners) fn(sess, { type: 'assistant/message', data: {} });
    assert.equal(ac.activeComms.size, 0, '无 callId 的 tool/call 与非工具事件不登记');
  } finally { att.dispose(); ac.setActiveLedgerPath(''); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('预设变更：session/event 广播 agent-preset/selected → 该会话的类型观测即时按新预设重算（映射经 reader 现取）；无观测会话不造行；监听器不抛', async () => {
  const hc = await import('../../lib/adapter/hook-core.mjs');
  const { adapter } = makeAdapter('s-preset');
  const { root, listeners } = sigRoot();
  const { ctx } = sigCtx(root);
  hc.clearIdentityObservations();
  const att = attachSig(adapter, ctx, {});
  try {
    const fns = listeners.filter((x) => x.ev === 'session/event').map((x) => x.fn);
    assert.equal(fns.length, 3, '三个 session/event listener 都在（信号 + 工具台账 + 预设变更）');
    // 预置观测：该会话已按 standard 预设发过请求（reader 无映射 → normal）
    adapter.getPoolReader().presetTaskMap = () => ({ ptc: 'logic' });
    hc.queuePlanOf({ identity: { kind: 'lead', name: '', sessionId: 'sess-preset-1', agentPreset: 'standard' }, payload: { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }, requestApi: { provider: 'p', model: 'm' }, rt: { ctx: { get: () => undefined } } });
    assert.equal(hc.getIdentityObservation('sess-preset-1').taskKind, 'normal', '前置：standard → normal');
    const sess = { id: 'sess-preset-1', header: {} };
    // 广播：切到 ptc（任一 listener 收到都安全，照宿主逐个分派）
    for (const fn of fns) fn(sess, { type: 'agent-preset/selected', data: { agentPreset: 'ptc' } });
    const row = hc.getIdentityObservation('sess-preset-1');
    assert.equal(row.taskKind, 'logic', '观测即时按新预设重算为 logic（未经 LLM 请求）');
    assert.equal(row.agentPreset, 'ptc');
    assert.equal(row.identityKey, 'ptc');
    // 无观测会话：不造行
    for (const fn of fns) fn({ id: 'sess-never', header: {} }, { type: 'agent-preset/selected', data: { agentPreset: 'ptc' } });
    assert.equal(hc.getIdentityObservation('sess-never'), null, '无观测不造行');
    // 坏事件不抛：无 data / 非 selected 类型 / 空 session
    assert.doesNotThrow(() => {
      for (const fn of fns) fn(sess, { type: 'agent-preset/selected' });
      for (const fn of fns) fn(sess, { type: 'assistant/message', data: { agentPreset: 'ptc' } });
      for (const fn of fns) fn(null, { type: 'agent-preset/selected', data: { agentPreset: 'ptc' } });
    });
    assert.equal(hc.getIdentityObservation('sess-preset-1').agentPreset, 'ptc', '坏事件不改观测');
  } finally { att.dispose(); hc.clearIdentityObservations(); }
});

test('子代理 checkpoint 登记记父：makeParentOf 经 ctx.get(agents) 查 header.parentSession；子代理→父 sid，主会话/未知→null，agents 缺席/抛错→null 不抛；beginComm 透传 parentSession 落盘', async () => {
  const ac = await import('../../lib/adapter/active-comm.mjs');
  const { makeParentOf } = await import('../../lib/adapter/plugin-shell.mjs');
  assert.equal(typeof makeParentOf, 'function', '导出 makeParentOf');
  const registry = new Map([
    ['837517f0-2af3-4709-bb64-969ace3c7dd5', { session: { header: { id: '837517f0-2af3-4709-bb64-969ace3c7dd5', parentSession: 'session-parent-xyz', origin: 'subagent' } } }],
    ['session-main-abc', { session: { header: { id: 'session-main-abc', origin: null } } }],
  ]);
  const ctxGood = { get: (n) => n === 'agents' ? { get: (sid) => registry.get(sid) ?? null } : undefined };
  const parentOf = makeParentOf(ctxGood);
  assert.equal(parentOf('837517f0-2af3-4709-bb64-969ace3c7dd5'), 'session-parent-xyz', '子代理 → 父 sid');
  assert.equal(parentOf('session-main-abc'), null, '主会话 → null');
  assert.equal(parentOf('unknown'), null, '未知 → null');
  assert.equal(parentOf(''), null, '空串 → null');
  assert.equal(parentOf(null), null, 'null → null');
  assert.equal(makeParentOf({ get: () => undefined })('x'), null, 'agents 缺席 → null');
  assert.equal(makeParentOf({ get: () => { throw new Error('no inject'); } })('x'), null, 'agents 查询抛错 → null 不抛');
  assert.equal(makeParentOf(null)('x'), null, 'ctx 空 → null');
  // beginComm 透传
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-parentof-'));
  ac.setActiveLedgerPath(dir);
  try {
    const comm = ac.beginComm({ sessionId: 'sub-1', parentSession: parentOf('837517f0-2af3-4709-bb64-969ace3c7dd5'), payload: {} });
    assert.equal(JSON.parse(fs.readFileSync(comm.file, 'utf8')).parentSession, 'session-parent-xyz', '记录落盘含 parentSession');
    ac.endComm(comm, {});
    const comm2 = ac.beginComm({ sessionId: 'main-1', parentSession: parentOf('session-main-abc'), payload: {} });
    assert.equal(JSON.parse(fs.readFileSync(comm2.file, 'utf8')).parentSession, null, '主会话 parentSession=null');
    ac.endComm(comm2, {});
  } finally { ac.setActiveLedgerPath(''); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('事件订阅（原①）leader 会话的 model/selection 写入对应槽：source/writer 正确，槽值带 reasoningEffort，他槽与旧单键保留，不 append 会话', () => {
  const { adapter } = makeAdapter('s1b');
  const { state, ledger } = sigEnv();
  fs.writeFileSync(state, JSON.stringify({
    mainApis: { 'other-lead': { provider: 'op', model: 'om', source: 'payload', updatedAt: '1970-01-01T00:00:00.000Z', writerSessionId: 'other-lead' } },
    mainApi: { provider: 'legacy-p', model: 'legacy-m' },
  }, null, 2), 'utf8');
  const { root, listeners } = sigRoot();
  const { ctx } = sigCtx(root);
  const att = attachSig(adapter, ctx, { signalLedgerPath: ledger });
  try {
    const appends = [];
    sigEmit(listeners, sigSession('lead-1', {}, appends), sigModelSel('zai-coding-cn', 'glm-5.3', { reasoningEffort: 'high' }));
    const st = readJson(state);
    const slot = st.mainApis['lead-1'];
    assert.equal(slot.provider, 'zai-coding-cn');
    assert.equal(slot.model, 'glm-5.3');
    assert.equal(slot.source, 'model-selection-event');
    assert.equal(slot.writerSessionId, 'lead-1');
    assert.equal(slot.reasoningEffort, 'high', '槽值带 reasoningEffort（手动改强度同样要触发 mainAPI 更新）');
    assert.equal(st.mainApis['other-lead'].provider, 'op');
    assert.equal(st.mainApi.provider, 'legacy-p');
    const lines = ledgerLines(ledger);
    assert.equal(lines.length, 1);
    assert.deepEqual(Object.keys(lines[0]).sort(), ['at', 'model', 'provider', 'reasoningEffort', 'sessionId', 'source']);
    assert.equal(lines[0].reasoningEffort, 'high', '台账行带 effort');
    assert.deepEqual(appends, [], '约束：不得向会话日志 append 任何事件');
  } finally { att.dispose(); }
});

test('事件订阅（原①b）幂等：同 provider/model 重复事件不落盘不记账', () => {
  const { adapter } = makeAdapter('s1c');
  const { state, ledger } = sigEnv();
  const { root, listeners } = sigRoot();
  const { ctx } = sigCtx(root);
  const att = attachSig(adapter, ctx, { signalLedgerPath: ledger });
  try {
    const appends = [];
    sigEmit(listeners, sigSession('lead-1', {}, appends), sigModelSel('p1', 'm1'));
    const first = readJson(state).mainApis['lead-1'];
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    sigEmit(listeners, sigSession('lead-1', {}, appends), sigModelSel('p1', 'm1'));
    assert.equal(readJson(state).mainApis['lead-1'].updatedAt, first.updatedAt, '三同不落盘');
    assert.equal(ledgerLines(ledger).length, 1);
    assert.deepEqual(appends, []);
  } finally { att.dispose(); }
});

test('事件订阅（原②）subagent / delegationDepth>0 的 model/selection 不写（含无 header 会话）', () => {
  const { adapter } = makeAdapter('s2');
  const { state, ledger } = sigEnv();
  const { root, listeners } = sigRoot();
  const { ctx } = sigCtx(root);
  const att = attachSig(adapter, ctx, { signalLedgerPath: ledger });
  try {
    const appends = [];
    sigEmit(listeners, sigSession('sub-1', { delegationDepth: 0, origin: 'subagent' }, appends), sigModelSel('p', 'm'));
    sigEmit(listeners, sigSession('sub-2', { delegationDepth: 2 }, appends), sigModelSel('p', 'm'));
    sigEmit(listeners, sigSession('sub-3', { delegationDepth: 1, origin: 'subagent' }, appends), sigModelSel('p', 'm'));
    sigEmit(listeners, sigSession('sub-4', undefined, appends), sigModelSel('p', 'm'));
    assert.equal(fs.existsSync(state), false);
    assert.equal(fs.existsSync(ledger), false);
    assert.deepEqual(appends, []);
  } finally { att.dispose(); }
});

test('事件订阅（原③）非 model/selection 事件与不完整数据不写', () => {
  const { adapter } = makeAdapter('s3');
  const { state, ledger } = sigEnv();
  const { root, listeners } = sigRoot();
  const { ctx } = sigCtx(root);
  const att = attachSig(adapter, ctx, { signalLedgerPath: ledger });
  try {
    const appends = [];
    const lead = sigSession('lead-9', {}, appends);
    sigEmit(listeners, lead, { type: 'request/header', data: { provider: 'x', model: 'y' } });
    sigEmit(listeners, lead, { type: 'user/message', data: {} });
    sigEmit(listeners, lead, { data: { provider: 'x', model: 'y' } });
    sigEmit(listeners, lead, sigModelSel('', 'm'));
    sigEmit(listeners, lead, { type: 'model/selection', data: {} });
    sigEmit(listeners, lead, null);
    assert.equal(fs.existsSync(state), false);
    assert.equal(fs.existsSync(ledger), false);
    assert.deepEqual(appends, []);
  } finally { att.dispose(); }
});

test('事件订阅（原④）监听器抛错被吞掉，不影响后续事件', () => {
  const { adapter } = makeAdapter('s4');
  const { state, ledger } = sigEnv();
  const { root, listeners } = sigRoot();
  const { ctx } = sigCtx(root);
  const att = attachSig(adapter, ctx, { signalLedgerPath: ledger });
  try {
    const appends = [];
    const evil = { id: 'evil', get header() { throw new Error('boom'); }, append: (...args) => appends.push(args) };
    assert.doesNotThrow(() => sigEmit(listeners, evil, sigModelSel('p', 'm')));
    sigEmit(listeners, sigSession('lead-ok', {}, appends), sigModelSel('p2', 'm2'));
    assert.equal(readJson(state).mainApis['lead-ok'].provider, 'p2');
    assert.equal(ledgerLines(ledger).length, 1);
    assert.deepEqual(appends, []);
  } finally { att.dispose(); }
});

test('事件订阅（原⑤）与核心写通道并发交错：JSON 结构全程可解析、最新事件生效、无 tmp/lock 残留', async () => {
  const { adapter } = makeAdapter('s5');
  const { state, ledger } = sigEnv();
  fs.writeFileSync(state, JSON.stringify({ mainApis: {}, mainApi: { provider: 'legacy-p', model: 'legacy-m' } }, null, 2), 'utf8');
  const { root, listeners } = sigRoot();
  const { ctx } = sigCtx(root);
  const att = attachSig(adapter, ctx, { signalLedgerPath: ledger });
  try {
    const appends = [];
    const coreWrite = async (key, provider, model) => {
      let st;
      try { st = readJson(state); } catch { st = {}; }
      await new Promise((r) => setImmediate(r));
      st.mainApis ??= {};
      st.mainApis[key] = { provider, model, source: 'payload', updatedAt: new Date().toISOString(), writerSessionId: key };
      fs.writeFileSync(state, JSON.stringify(st, null, 2), 'utf8');
    };
    const rounds = 12;
    for (let i = 0; i < rounds; i += 1) {
      const pending = coreWrite(`hook-${i}`, `hp-${i}`, `hm-${i}`);
      sigEmit(listeners, sigSession('lead-a', {}, appends), sigModelSel(`p-a-${i}`, `m-a-${i}`));
      sigEmit(listeners, sigSession('lead-b', {}, appends), sigModelSel(`p-b-${i}`, `m-b-${i}`));
      const mid = readJson(state);
      assert.equal(mid.mainApis['lead-b'].provider, `p-b-${i}`);
      await pending;
      const after = readJson(state);
      assert.ok(after.mainApis[`hook-${i}`]);
    }
    sigEmit(listeners, sigSession('lead-b', {}, appends), sigModelSel('p-final', 'm-final'));
    const final = readJson(state);
    assert.equal(final.mainApis['lead-b'].provider, 'p-final');
    assert.ok(final.mainApis['hook-0'] && final.mainApis[`hook-${rounds - 1}`]);
    assert.equal(final.mainApi.provider, 'legacy-p');
    const lines = ledgerLines(ledger);
    assert.equal(lines.length, rounds * 2 + 1);
    for (const line of lines) assert.deepEqual(Object.keys(line).sort(), ['at', 'model', 'provider', 'sessionId', 'source']);
    const leftovers = fs.readdirSync(path.dirname(state)).filter((f) => f.endsWith('.tmp') || f.endsWith('.lock'));
    assert.deepEqual(leftovers, []);
    assert.deepEqual(appends, []);
  } finally { att.dispose(); }
});

test('事件订阅（原⑥）挂载形态：监听器注册在 ctx.root 而非 ctx；闩防叠挂；清理各拆各的且清闩', () => {
  const { adapter: a } = makeAdapter('s6a');
  const { adapter: b } = makeAdapter('s6b');
  const { root, listeners } = sigRoot();
  const ca = sigCtx(root);
  const cb = sigCtx(root);
  const attA = attachSig(a, ca.ctx, { signalLedgerPath: LEDGER_OF() });
  const attB = attachSig(b, cb.ctx, { signalLedgerPath: LEDGER_OF() });
  try {
    assert.equal(listeners.length, 3, '闩：第二实例不得叠挂（信号 + 工具台账 + 预设变更各一）');
    assert.ok(listeners.every((x) => x.ev === 'session/event'));
    const sessRegsOf = (m) => m.ctxListeners.filter((x) => x.ev === 'session/event');
    assert.equal(sessRegsOf(ca).length, 0);
    assert.equal(sessRegsOf(cb).length, 0);
    cb.cleanups[0]();
    assert.equal(listeners.length, 3, 'b 未注册监听器，其清理不得拆掉 a 的');
    attB.dispose();
    for (const c of ca.cleanups) c();
    assert.equal(listeners.length, 0, 'a 拆自己的三个');
    attA.dispose();
    const c = sigCtx(root);
    const attC = attachSig(a, c.ctx, { signalLedgerPath: LEDGER_OF() });
    assert.equal(listeners.length, 3, '闩已清：可重新挂载（三个）');
    attC.dispose();
  } finally { attA.dispose(); attB.dispose(); }
});

test('事件订阅（原⑦）root 不可用时回落插件自身 ctx 注册', () => {
  const { adapter } = makeAdapter('s7');
  const { state, ledger } = sigEnv();
  const { ctx, ctxListeners } = sigCtx(undefined);
  const att = attachSig(adapter, ctx, { signalLedgerPath: ledger });
  try {
    const sessRegs = ctxListeners.filter((x) => x.ev === 'session/event');
    assert.equal(sessRegs.length, 3, '信号 + 工具台账 + 预设变更都回落到 ctx');
    const appends = [];
    sessRegs[0].fn(sigSession('lead-f', {}, appends), sigModelSel('fp', 'fm'));
    assert.equal(readJson(state).mainApis['lead-f'].provider, 'fp');
    assert.deepEqual(appends, []);
  } finally { att.dispose(); }
});

test('事件订阅（原⑧）挂载失败节流重试成功；cleanup 后停止重试', async () => {
  const { adapter: ad1 } = makeAdapter('s8a');
  const env1 = sigEnv();
  const ctx1 = {
    root: undefined,
    on: (ev) => { if (ev === 'session/event') throw new Error('INACTIVE_EFFECT'); return () => {}; },
    effect: (f) => f(),
  };
  const att1 = attachSig(ad1, ctx1, { retryMs: 5, signalLedgerPath: env1.ledger });
  await new Promise((r) => setTimeout(r, 20));
  const registered = [];
  ctx1.on = (ev, fn) => { if (ev === 'session/event') registered.push({ ev, fn }); return () => {}; };
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(registered.length, 3, '重试应把三个监听器都装上');
  const appends = [];
  registered[0].fn(sigSession('lead-r', {}, appends), sigModelSel('rp', 'rm'));
  assert.equal(readJson(env1.state).mainApis['lead-r'].provider, 'rp');
  att1.dispose();

  const { adapter: ad2 } = makeAdapter('s8b');
  const env2 = sigEnv();
  const { ctx: ctx2, cleanups } = sigCtx(undefined);
  let attempts = 0;
  ctx2.on = (ev) => { if (ev === 'session/event') { attempts += 1; throw new Error('INACTIVE_EFFECT'); } return () => {}; };
  const att2 = attachSig(ad2, ctx2, { retryMs: 5, signalLedgerPath: env2.ledger });
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(attempts > 0, '挂载失败应已尝试');
  cleanups[0]();
  let afterCleanup = 0;
  ctx2.on = () => { afterCleanup += 1; throw new Error('must-not-register'); };
  await new Promise((r) => setTimeout(r, 40));
  const before = afterCleanup;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(afterCleanup, before, 'cleanup 后不再有重试尝试');
  att2.dispose();
});

test('⑨ stateFilePath：API_MASTER_STATE_FILE 优先；旧名 LLM_PRE_SEND_STATE_FILE 兼容＋WARN；都无 → ~/.dsh_rule_hook_state.json', () => {
  const prevNew = process.env.API_MASTER_STATE_FILE;
  const prevOld = process.env.LLM_PRE_SEND_STATE_FILE;
  try {
    process.env.API_MASTER_STATE_FILE = 'C:/new/state.json';
    process.env.LLM_PRE_SEND_STATE_FILE = 'C:/old/state.json';
    assert.equal(stateFilePath(), 'C:/new/state.json', '新名优先');
    delete process.env.API_MASTER_STATE_FILE;
    const warns = [];
    const origWarn = console.warn;
    console.warn = (...a) => warns.push(a.join(' '));
    try {
      assert.equal(stateFilePath(), 'C:/old/state.json', '旧名兼容生效');
      assert.equal(warns.filter((w) => w.includes('LLM_PRE_SEND_STATE_FILE') && w.includes('弃用')).length, 1, '旧名命中打 WARN');
    } finally { console.warn = origWarn; }
    delete process.env.LLM_PRE_SEND_STATE_FILE;
    // 缺省路径随 DSH_HOME（原缺省写真实用户主目录，导致独立实例越界）。
    // 设了 DSH_HOME → 落在 <DSH_HOME>/data/plugins/api-master/；未设 → 落在 ~/.dsh/data/plugins/api-master/。
    const prevHome = process.env.DSH_HOME;
    try {
      process.env.DSH_HOME = 'C:/tmp/dsh-home';
      assert.equal(stateFilePath(), path.resolve('C:/tmp/dsh-home', 'data', 'plugins', 'api-master', '.dsh_rule_hook_state.json'), '设了 DSH_HOME 时随它');
      delete process.env.DSH_HOME;
      assert.equal(stateFilePath(), path.resolve(os.homedir(), '.dsh', 'data', 'plugins', 'api-master', '.dsh_rule_hook_state.json'), '未设 DSH_HOME 时落 ~/.dsh 下（不再写用户主目录根）');
    } finally {
      if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome;
    }
  } finally {
    if (prevNew === undefined) delete process.env.API_MASTER_STATE_FILE; else process.env.API_MASTER_STATE_FILE = prevNew;
    if (prevOld === undefined) delete process.env.LLM_PRE_SEND_STATE_FILE; else process.env.LLM_PRE_SEND_STATE_FILE = prevOld;
  }
});

// ———— 父链断裂修复：兜底链②③的实现件与注入件 ————
// 【层级标注】以下三条是**纯函数面**：桩 ctx 直注，钉的是分支逻辑，不能替代真实装配路径的验证——桩注入面全绿
// 不代表真宿主路径成立（真宿主路径需经 cordis 上下文验证）。经真实 cordis 上下文装配
// + 真 SessionStore + 真 waterfall 分发的行为级覆盖在 tests/adapter/parent-chain.attach.test.mjs（PA1/PA2/PA3）。

test('父链修复·【纯函数面】工具执行台账记父链：tool/call 事件自带 session.header.parentSession → 直记落盘；事件缺 → 兜底解析器；解析器抛错 → null 照常登记（不抛不阻塞）', async () => {
  const ac = await import('../../lib/adapter/active-comm.mjs');
  const { adapter } = makeAdapter('s-toolparent');
  const { root, listeners } = sigRoot();
  const { ctx } = sigCtx(root);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-tool-parent-'));
  ac.setActiveLedgerPath(dir);
  const att = attachSig(adapter, ctx, {}); // attach 先注入真实兜底（ctx 无 services → null）；桩随后覆盖
  ac.setParentChainResolver((sid) => (sid === 'sess-tool-2' ? 'session-parent-D' : null));
  try {
    const toolListeners = listeners.filter((x) => x.ev === 'session/event').map((x) => x.fn);
    assert.ok(toolListeners.length >= 2, '信号 + 工具台账两 listener 都挂 root');
    const active = () => ac.activeDir();
    // ① 事件自带父链（事件源已有完整 session 对象）
    const sess1 = { id: 'sess-tool-1', header: { parentSession: 'session-parent-C' } };
    for (const fn of toolListeners) fn(sess1, { type: 'tool/call', data: { callId: 'call_P1', name: 'Write', arguments: {} } });
    let files = fs.readdirSync(active()).filter((n) => n.endsWith('.json'));
    assert.equal(files.length, 1, 'tool/call → 1 残留');
    let rec = JSON.parse(fs.readFileSync(path.join(active(), files[0]), 'utf8'));
    assert.equal(rec.kind, 'tool');
    assert.equal(rec.parentSession, 'session-parent-C', '事件源 header.parentSession 直记落盘（修复前恒 null）');
    for (const fn of toolListeners) fn(sess1, { type: 'tool/result', data: { message: { source: { callId: 'call_P1' }, isError: false } } });
    // ② 事件缺父链 → 兜底解析器
    const sess2 = { id: 'sess-tool-2', header: {} };
    for (const fn of toolListeners) fn(sess2, { type: 'tool/call', data: { callId: 'call_P2', name: 'Read', arguments: {} } });
    files = fs.readdirSync(active()).filter((n) => n.endsWith('.json'));
    rec = JSON.parse(fs.readFileSync(path.join(active(), files[0]), 'utf8'));
    assert.equal(rec.parentSession, 'session-parent-D', '事件缺父 → 兜底解析器补');
    for (const fn of toolListeners) fn(sess2, { type: 'tool/result', data: { message: { source: { callId: 'call_P2' }, isError: false } } });
    // ③ 解析器抛错 → null 照常登记（主路径不受影响）
    ac.setParentChainResolver(() => { throw new Error('兜底炸了'); });
    const sess3 = { id: 'sess-tool-3', header: {} };
    for (const fn of toolListeners) fn(sess3, { type: 'tool/call', data: { callId: 'call_P3', name: 'List', arguments: {} } });
    files = fs.readdirSync(active()).filter((n) => n.endsWith('.json'));
    assert.equal(files.length, 1, '解析器抛错也照常登记（工具主路径不受影响）');
    rec = JSON.parse(fs.readFileSync(path.join(active(), files[0]), 'utf8'));
    assert.equal(rec.parentSession, null, '兜底抛错 → parentSession=null');
    for (const fn of toolListeners) fn(sess3, { type: 'tool/result', data: { message: { source: { callId: 'call_P3' }, isError: false } } });
    assert.equal(fs.readdirSync(active()).filter((n) => n.endsWith('.json')).length, 0, '收尾干净');
  } finally {
    att.dispose();
    ac.setParentChainResolver(null);
    ac.resetParentChainCache();
    ac.setActiveLedgerPath('');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('父链修复·【纯函数面】makeParentChainFallback 兜底链：②sessions.get/list 查 header.parentSession（x.id 与 x.header.id 双形态）→ ③agentTeams.tryMembership（root.session.id / root.id）；各级抛错回落、父=自身/空拒收、ctx 空不抛；lazyServiceGetter 每次现取', async () => {
  const { makeParentChainFallback } = await import('../../lib/adapter/plugin-shell.mjs');
  const sessEntry = (id, parent) => ({ id, header: { id, ...(parent ? { parentSession: parent } : {}) } });
  // ② sessions.get 命中
  const ctxGet = { get: (n) => n === 'sessions' ? { get: (sid) => (sid === 'c1' ? sessEntry('c1', 'session-parent-1') : null) } : undefined };
  assert.equal(makeParentChainFallback(ctxGet)('c1'), 'session-parent-1', 'sessions.get → header.parentSession');
  // ② sessions.list 命中（x.header.id 形态——resolveIdentity 同款查找）
  const ctxList = { get: (n) => n === 'sessions' ? { list: () => [sessEntry('other', null), { header: { id: 'c2', parentSession: 'session-parent-2' } }] } : undefined };
  assert.equal(makeParentChainFallback(ctxList)('c2'), 'session-parent-2', 'sessions.list 按 x.header.id 命中');
  // ③ tryMembership（sessions 查不到 → 团队成员关系 root.session.id）
  const ctxTeam = {
    get: (n) => {
      if (n === 'sessions') return { list: () => [] };
      if (n === 'agents') return { get: (sid) => (sid === 'c3' ? { id: 'c3' } : null) };
      if (n === 'agentTeams') return { tryMembership: () => ({ root: { session: { id: 'session-team-root' } }, id: 'c3', role: 'teammate', name: 'arch' }) };
      return undefined;
    },
  };
  assert.equal(makeParentChainFallback(ctxTeam)('c3'), 'session-team-root', '③ tryMembership root.session.id');
  // ③b root.id 形态
  const ctxTeamRootId = {
    get: (n) => {
      if (n === 'sessions') return { list: () => [] };
      if (n === 'agents') return { get: () => ({ id: 'c4' }) };
      if (n === 'agentTeams') return { tryMembership: () => ({ root: { id: 'session-team-root-2' } }) };
      return undefined;
    },
  };
  assert.equal(makeParentChainFallback(ctxTeamRootId)('c4'), 'session-team-root-2', '③b tryMembership root.id 兼容形态');
  // 各级抛错回落
  const ctxBoom = {
    get: (n) => {
      if (n === 'sessions') return { list: () => { throw new Error('sessions 炸了'); } };
      if (n === 'agents') return { get: () => { throw new Error('agents 炸了'); } };
      if (n === 'agentTeams') return { tryMembership: () => { throw new Error('teams 炸了'); } };
      return undefined;
    },
  };
  assert.equal(makeParentChainFallback(ctxBoom)('c5'), null, '②③全抛错 → null 不抛');
  // 父=自身 / 空 / 缺 → null
  const ctxSelf = { get: (n) => n === 'sessions' ? { list: () => [sessEntry('c6', 'c6')] } : undefined };
  assert.equal(makeParentChainFallback(ctxSelf)('c6'), null, '父=自身 sid → 拒收（防自环）');
  const ctxEmpty = { get: (n) => n === 'sessions' ? { list: () => [sessEntry('c7', null)] } : undefined };
  assert.equal(makeParentChainFallback(ctxEmpty)('c7'), null, 'header 无 parentSession → null');
  // ctx 形态防御
  assert.equal(makeParentChainFallback({ get: () => undefined })('c8'), null, '服务全缺席 → null');
  assert.equal(makeParentChainFallback(null)('c9'), null, 'ctx=null → null 不抛');
  assert.equal(makeParentChainFallback(undefined)('c10'), null, 'ctx=undefined → null 不抛');
  assert.equal(makeParentChainFallback(ctxGet)(''), null, '空 sid → null');
});

test('父链修复·【纯函数面】attach 注入兜底解析器、dispose 出清（模块级注册表与 kick 恢复端共享；桩 ctx 面）', async () => {
  const ac = await import('../../lib/adapter/active-comm.mjs');
  const { adapter } = makeAdapter('s-resolver');
  const { root } = sigRoot();
  const { ctx } = sigCtx(root);
  ac.setParentChainResolver(null); // 先清（防他例残留）
  assert.equal(ac.getParentChainResolver(), null, '未 attach → 无解析器');
  const att = attachSig(adapter, ctx, {});
  try {
    assert.equal(typeof ac.getParentChainResolver(), 'function', 'attach 即注入（恢复端 kickRecoveredSessions 同进程共享）');
  } finally { att.dispose(); }
  assert.equal(ac.getParentChainResolver(), null, 'dispose 出清（ctx 已死不留死引用）');
});

test('⑩ 完成标志：套件收尾', () => {
  assert.ok(true);
});

// exit 钩子：隔离脚本靠「完成标志 + 无 ✖」判绿
process.on('exit', (code) => {
  console.log = console.log;
  if (code === 0) process.stdout.write('\nplugin-shell: ALL DONE（完成标志 PLUGIN-SHELL-ALL-DONE）\n');
  else process.stdout.write(`\n✖ plugin-shell: FAILED（exit ${code}）\n`);
});
