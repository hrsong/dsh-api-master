/**
 * tests/plugin-shell.test.mjs — 插件壳（src/plugin.mjs）单元测试（v4.24.0-dev，feat/killswitch-wiring）
 *
 * 对象：壳层五职责——①llm/stream waterfall → 核心 intercept 的 next 语义桥接（makeNextAdapter）；
 * ②核心模块 mtime 热加载；③purpose 防重入；④session/event 事件订阅（原 model-switch-signal 十例并入，
 * 见文件后半「事件订阅」节）；⑤钩子总闸（v4.24.0：ctx.get('hooksKillswitch') 查询，见 ②b/②c）。核心
 * hook-core.mjs 本体不在本套件测（主套件 91 例已覆盖）。
 * 依据：docs/design/PLUGIN_REROUTE_FEASIBILITY.md（waterfall 语义/冻结边界/purpose 先例）＋壳头注
 * F1-F3 三事实＋docs/design/MODEL_SWITCH_SIGNAL.md（写侧规则/宿主广播事实）。
 *
 * 隔离：三个状态文件 env 指向 os.tmpdir() 临时目录（核心模块加载时求值，须在 import 前设，口径同
 * 主套件注释 :13-22）；DSH_PROFILE 指向不存在的 profile（getAllowedApis 读不到 → 允许清单空，
 * leader 队列本就不读允许清单，双保险）；台账走 apply 的 config.ledgerPath / signalLedgerPath 注入
 * 临时文件（口径同主套件 :58「禁止写生产 plugin/state/evidence/llm-pre-send.jsonl」）。
 *
 * mock 基件（对照宿主真实形态，见壳头注 F1-F3）：
 *   - ctx.on 按事件类型分槽捕获 handler（llm/stream 与 session/event 互不覆盖）；ctx.get 按名给 sessions/agents；
 *   - ctx.llm.stream 模拟宿主「再进 waterfall」：自调请求重进捕获的 handler（purpose 命中直通）；
 *   - makeNext 模拟 cordis 真 next：无参语义 + 第二次调用抛 "next() called multiple times"；
 *   - 事件订阅节另备 sigCtx/sigRoot：root.on 捕获 session/event，ctx.effect 收集清理函数（照搬原套件）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// —— 环境隔离（必须在 import 核心链路之前；plugin.mjs 顶层不加载核心，apply/loadCore 才动态 import，
//    但主 src 副本与临时目录副本共享本进程 env，故顶部一次设齐）——
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-shell-test-'));
process.env.DSH_PROFILE = 'plugin-shell-test'; // 不存在的 profile → 允许清单空
process.env.LLM_PRE_SEND_STATE_FILE = path.join(TMP, 'state.json');
process.env.LLM_PRE_SEND_REGISTRY_FILE = path.join(TMP, 'registry.json');
process.env.LLM_PRE_SEND_LIMITS_FILE = path.join(TMP, 'limits.json');
delete process.env.LLM_PRE_SEND_DISABLE; // 紧急停用开关测试态必须干净
delete process.env.LLM_PRE_SEND_DEV;

const { name, inject, apply, loadCore, makeNextAdapter, RETRY_PURPOSE } = await import('../../lib/adapter/plugin-shell.mjs');

// —— 基件 ——
const okChunk = { type: 'token', text: 'hi' };
const stopChunk = { type: 'finish', reason: { kind: 'stop' } };
const errChunk = { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'x' } } };
const iterOf = (chunks) => (async function* g() { yield* chunks; })();
const collect = async (stream) => { const out = []; for await (const c of stream) out.push(c); return out; };

let logs = [];
test.beforeEach(() => { logs = []; console.log = (...a) => logs.push(a.join(' ')); });
test.afterEach(() => { console.log = console.log; });

/** mock 插件 ctx：on 按事件类型分槽捕获（v4.23.0 起壳同时注册 llm/stream 与 session/event，二者不得互相
 *  覆盖）；llm.stream 模拟宿主 waterfall 再入（llmImpl 可递归调 invoke）；killswitch 参数用于 v4.24.0 总闸用例
 *  （传 { isDisabled } 模拟已装总闸插件，缺省 undefined 即「未安装」）。 */
function makeCtx({ sessions, agents, llmImpl, killswitch } = {}) {
  const calls = { llmStreams: [], handlerCalls: 0, registered: [] };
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
      return undefined;
    },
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

// ———— ① 无重定向：handler 恰调真 next 一次，返回其流 ————
test('① 无重定向（身份 unknown 直通）：handler 调真 next 恰一次、返回其流、不自调 llm.stream', async () => {
  const { ctx, calls, invoke } = makeCtx({ sessions: { list: () => [] } }); // 空会话表 → 身份 unknown → 核心 passNative 直通
  apply(ctx, { ledgerPath: LEDGER_OF() });
  await loadCore();
  const options = { provider: 'p1', model: 'm1', sessionId: 's1', messages: [{ role: 'user', content: 'q' }] };
  const next = makeNext();
  const result = invoke(options, next);
  assert.equal(typeof result[Symbol.asyncIterator], 'function', 'handler 返回 async iterable（bridgedStream 包装）');
  const chunks = await collect(result);
  assert.deepEqual(chunks, [okChunk, stopChunk], '消费到的正是真 next 返回的流内容');
  assert.equal(next.calls, 1, '真 next 恰调用一次');
  assert.equal(calls.llmStreams.length, 0, '无重定向时零自调 llm.stream');
  assert.equal(options.provider, 'p1', '原 options 未被壳改写');
});

// ———— ② 自家 purpose 直通：不进核心 ————
test('② purpose=llm-pre-send-retry：handler 直通 next()，不进核心（devlog 零输出实证）', async () => {
  const { ctx, invoke } = makeCtx({ sessions: { list: () => [] } });
  apply(ctx, { ledgerPath: LEDGER_OF() });
  await loadCore();
  const sentinel = iterOf([okChunk, stopChunk]);
  const next = makeNext(() => sentinel);
  process.env.LLM_PRE_SEND_DEV = '1'; // 核心任一路径都会打 devlog；若进了核心必留痕
  let result;
  try {
    result = invoke({ purpose: RETRY_PURPOSE, provider: 'p-bypass', model: 'm1', sessionId: 's2', messages: [] }, next);
  } finally {
    delete process.env.LLM_PRE_SEND_DEV;
  }
  assert.equal(result, sentinel, '直通分支原样返回 next() 的流（不经 bridgedStream 包装）');
  assert.equal(next.calls, 1, '真 next 恰一次');
  const devTraces = logs.filter((l) => l.includes('[llm-pre-send:dev]'));
  assert.equal(devTraces.length, 0, '核心零执行（purpose 分支在 loadCore/currentCore 之前）');
});

// ———— ②b/②c 钩子总闸（v4.24.0，feat/killswitch-wiring）————
// 对象：ctx.get('hooksKillswitch').isDisabled('llm-pre-send') 这一个查询在 llm/stream 与 session/event 两处入口
// 的第一行——命中即直通、零核心加载、零状态写；服务缺席（返回 undefined）即 fail-open、行为与 v4.23 基线一致。
// 观测手段：临时目录副本 plugin.mjs ＋ 探针核心（模块求值计数 loads／intercept 调用计数 intercepts）。
// 为什么必须用副本：核心「有没有被加载／有没有被执行」只能由核心模块自身的副作用观测，直接 import src 版核心
// 无法插桩（且主套件 import 时核心可能已被其它用例加载）。副本同进程共享 env，故每例独立目录、独立计数槽。
function gateRig(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `plugin-shell-gate-${tag}-`));
  fs.copyFileSync(path.resolve('lib/adapter/plugin-shell.mjs'), path.join(dir, 'plugin.mjs'));
  const corePath = path.join(dir, 'hook-core.mjs');
  const slotKey = `__LPS_GATE_${tag}`;
  fs.writeFileSync(corePath, `
globalThis[${JSON.stringify(slotKey)}] ??= { loads: 0, intercepts: 0 };
const __slot = globalThis[${JSON.stringify(slotKey)}];
__slot.loads += 1; // 模块求值一次＝核心被 import 一次（loadCore 的真实计数点）
export const intercept = async (payload, next) => { __slot.intercepts += 1; return next(payload); };
`, 'utf8');
  globalThis[slotKey] = { loads: 0, intercepts: 0 }; // 本用例自己的计数起点（不继承同进程其它用例）
  return {
    dir,
    corePath,
    ledger: path.join(dir, 'ledger.jsonl'),
    state: path.join(dir, 'state.json'),
    slot: () => globalThis[slotKey],
  };
}

test('②b 钩子总闸命中：handler 首行直通 next() 恰一次、核心零加载零调用、状态文件未写（含事件监听器同样直通）', async () => {
  const rig = gateRig('hit');
  const plugin = await import(pathToFileURL(path.join(rig.dir, 'plugin.mjs')).href);
  // 负面控制：给足「不进总闸就会改路由」的条件（leader 会话 ＋ model.current 与 payload 路由不同）
  const { ctx, calls, invoke, handlers } = makeCtx({
    sessions: { list: () => [{ id: 'gk1', header: { id: 'gk1', delegationDepth: 0 } }] },
    agents: { get: () => ({ model: { current: () => ({ provider: 'pz', model: 'mz' }) } }) },
    killswitch: { isDisabled: () => true },
  });
  const prevState = process.env.LLM_PRE_SEND_STATE_FILE;
  process.env.LLM_PRE_SEND_STATE_FILE = rig.state; // 独立状态文件：命中路径必须零写
  try {
    plugin.apply(ctx, { corePath: rig.corePath, ledgerPath: rig.ledger });
    const sentinel = iterOf([okChunk, stopChunk]);
    const next = makeNext(() => sentinel);
    const slot = rig.slot();
    const result = invoke({ provider: 'p1', model: 'm1', sessionId: 'gk1', messages: [] }, next); // 同步进入 handler
    assert.equal(slot.loads, 0, '请求路径零 loadCore：核心模块求值计数为 0（此刻 apply 预加载的 import 尚未落地）');
    assert.equal(result, sentinel, '命中即把真 next 的流原样交回（不经 bridgedStream 包装）');
    assert.equal(next.calls, 1, '真 next 恰一次');
    assert.deepEqual(next.payloads, [undefined], '直通调用不带参（路由原样，与基线同形）');
    assert.equal(calls.llmStreams.length, 0, '零自调：核心根本未被调用，谈不上改路由');
    await new Promise((r) => setTimeout(r, 50)); // 让 apply 的预加载落地
    assert.equal(slot.loads, 1, '预加载最终落地（核心确已就位——排除「没得加载」的假绿）');
    assert.equal(slot.intercepts, 0, '核心 intercept 零调用：当次请求从未进核心');

    // 事件订阅侧同一查询：命中即 return，不写状态文件、不写台账（lead 会话的 model/selection 也不落盘）
    const listener = handlers.get('session/event');
    assert.equal(typeof listener, 'function', '壳注册了 session/event 监听器');
    assert.doesNotThrow(() => listener({ id: 'gk1', header: { delegationDepth: 0 }, append: () => { throw new Error('must-not-append'); } },
      { type: 'model/selection', data: { provider: 'pn', model: 'mn' } }));
    assert.equal(fs.existsSync(rig.state), false, '状态文件零写入（llm/stream 与 session/event 两条入口都未写）');
    assert.equal(fs.existsSync(rig.ledger), false, '台账零写入');
  } finally {
    if (prevState === undefined) delete process.env.LLM_PRE_SEND_STATE_FILE;
    else process.env.LLM_PRE_SEND_STATE_FILE = prevState;
  }
});

test('②c 总闸服务缺席（fail-open）：ctx.get 返回 undefined → 行为与 v4.23 基线一致，核心照常接管', async () => {
  const rig = gateRig('free');
  const plugin = await import(pathToFileURL(path.join(rig.dir, 'plugin.mjs')).href);
  const { ctx, calls, invoke } = makeCtx({ sessions: { list: () => [] } }); // 不传 killswitch＝未安装总闸
  assert.equal(ctx.get('hooksKillswitch'), undefined, 'mock 如实复现「总闸插件未安装」：ctx.get 返回 undefined');
  plugin.apply(ctx, { corePath: rig.corePath, ledgerPath: rig.ledger });
  await plugin.loadCore(); // 消除首请求空窗（同 ①/② 用例口径）
  const slot = rig.slot();
  assert.equal(slot.loads, 1, '核心在场（基线前提）');
  const next = makeNext(); // 身份 unknown → 核心 passNative 直通
  const chunks = await collect(invoke({ provider: 'p2', model: 'm2', sessionId: 'gf1', messages: [] }, next));
  assert.deepEqual(chunks, [okChunk, stopChunk], '消费到真 next 的流内容（与 ① 基线逐项一致）');
  assert.equal(next.calls, 1, '真 next 恰一次（同基线）');
  assert.equal(calls.llmStreams.length, 0, '无重定向零自调（同基线）');
  assert.equal(slot.intercepts, 1, '核心照常接管：缺总闸不影响钩子工作＝fail-open');
});

// ———— ③ 核心改路由返回替换流：handler 原样返回（宿主消费它）————
test('③ 改路由（R1 model.current 覆盖→队外首候选）：替换流经 llm.stream 自调、真 next 零调用、宿主消费到替换流', async () => {
  const { ctx, calls, invoke } = makeCtx({
    sessions: { list: () => [{ id: 's3', header: { id: 's3', delegationDepth: 0 } }] }, // depth 0 无 origin → lead
    agents: { get: () => ({ model: { current: () => ({ provider: 'p9', model: 'm9' }) } }) }, // R1 比对源：与 payload 路由不同
  });
  apply(ctx, { ledgerPath: LEDGER_OF() });
  await loadCore();
  const options = { provider: 'p1', model: 'm1', sessionId: 's3', messages: [{ role: 'user', content: 'q' }] };
  Object.freeze(options); // 模拟宿主深度冻结入口对象（浅冻结即可验证「展开新对象」不原地改）
  const next = makeNext();
  const chunks = await collect(invoke(options, next));
  assert.deepEqual(chunks, [okChunk, stopChunk], '宿主消费到核心的替换流（confirmSend 提交点后的 replayable）');
  assert.equal(next.calls, 0, '改路由发送全走 llm.stream，真 next 零调用（waterfall 一次性资源留给直通路径）');
  assert.equal(calls.llmStreams.length, 1, '恰一次自调');
  const sent = calls.llmStreams[0];
  assert.equal(sent.purpose, RETRY_PURPOSE, '自调带防重入标记');
  assert.equal(sent.provider, 'p9', '发送的是核心改写后的路由（adaptForApi→makeNextAdapter 桥接）');
  assert.equal(sent.model, 'm9', 'model 同步改写');
  assert.equal(sent.sessionId, 's3', '其余字段随展开保留');
  assert.notEqual(sent, options, '展开成新对象，不动冻结原对象');
  assert.equal(options.provider, 'p1', '原 options 路由未被原地改');
});

// ———— ④ 第 2 次起 next 适配为 llm.stream＋防递归实证 ————
test('④ 队内直透首发失败重发：第 2 次 next 适配为 ctx.llm.stream（带标记），自调再入 handler 因 purpose 直通——无递归', async () => {
  const innerNext = makeNext(); // 自调再入 waterfall 时的内层 next（purpose 直通消费它）
  const { ctx, calls, invoke } = makeCtx({
    sessions: { list: () => [{ id: 's4', header: { id: 's4', delegationDepth: 0 } }] }, // lead
    agents: { get: () => undefined }, // 无 model 服务 → mainAPI=payload 自身 → 队内命中直透五发
    llmImpl: (o, run) => {
      // 模拟宿主：ctx.llm.stream 再进 waterfall（＝重进捕获的 handler）；带标记请求被 purpose 分支直通
      if (o.purpose === RETRY_PURPOSE) return run(o, innerNext);
      return iterOf([okChunk, stopChunk]);
    },
  });
  apply(ctx, { ledgerPath: LEDGER_OF() });
  await loadCore();
  const options = { provider: 'p4', model: 'm4', sessionId: 's4', messages: [] };
  const outerNext = makeNext(() => iterOf([errChunk])); // 真首发：首块即 error finish → confirmSend 内部重发
  const chunks = await collect(invoke(options, outerNext));
  assert.deepEqual(chunks, [okChunk, stopChunk], '重发成功后宿主消费到提交流');
  assert.equal(outerNext.calls, 1, '真 next 恰一次（第 1 发）');
  assert.equal(innerNext.calls, 1, '自调再入的内层 next 恰一次（purpose 直通消费）');
  assert.equal(calls.handlerCalls, 2, 'handler 恰被进两次：原请求一次＋自调再入一次（多了即递归失控）');
  assert.equal(calls.llmStreams.length, 1, '恰一次自调（无限递归会爆炸此计数）');
  const sent = calls.llmStreams[0];
  assert.equal(sent.purpose, RETRY_PURPOSE, '第 2 次起的 next 调用带防重入标记');
  assert.equal(sent.provider, 'p4', '同路由重发保留原路由（confirmSend 内部重发不改路由）');
  assert.equal(options.purpose, undefined, '原 options 不被原地加标记');
});

// ———— ⑤ 核心文件 mtime 变化 → 热加载新模块 ————
test('⑤ 热加载：副本核心 mtime 变化后，loadCore 完成即换新模块；请求触发重载的当次仍用旧模块（同步约束）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-shell-hot-'));
  fs.copyFileSync(path.resolve('lib/adapter/plugin-shell.mjs'), path.join(dir, 'plugin.mjs'));
  fs.copyFileSync(path.resolve('lib/adapter/api-pool.mjs'), path.join(dir, 'api-pool.mjs')); // 第二步新增：核心相对依赖，副本必须同带（否则核心 import 解析失败）
  const coreSrc = fs.readFileSync(path.resolve('lib/adapter/hook-core.mjs'), 'utf8');
  // 注入两件探针：__LPS_CORE_TAG＝该版本模块是否已被加载（import 时写）；__LPS_REQ_TAG＝当次请求
  // 实际执行的是哪个版本（包装 intercept，调用时写）——二者分离才能证明「触发重载的当次请求仍用旧模块」
  // （后台 import 可能抢在当次请求消费完成前就把 CORE_TAG 写成新版，见本用例失败史）。
  const probe = (tag) => `
globalThis.__LPS_CORE_TAG = ${JSON.stringify(tag)};
if (!globalThis.__LPS_REQ_TAG) globalThis.__LPS_REQ_TAG = { current: null };
{
  const __orig = intercept; // export function 声明提升：顶部即可引用；本地绑定可重赋值（ESM 语义）
  intercept = async (...args) => { globalThis.__LPS_REQ_TAG.current = ${JSON.stringify(tag)}; return __orig(...args); };
}
`;
  const writeCore = (tag, atMs) => {
    fs.writeFileSync(path.join(dir, 'hook-core.mjs'), `${probe(tag)}\n${coreSrc}`, 'utf8');
    const at = new Date(atMs);
    fs.utimesSync(path.join(dir, 'hook-core.mjs'), at, at); // 显式拉开 mtime，确保 ?v= query 变化
  };
  globalThis.__LPS_REQ_TAG = { current: null };
  const T1 = Date.now() - 300_000;
  const T2 = T1 + 60_000;
  const T3 = T2 + 60_000;
  writeCore('A', T1);
  const plugin = await import(`${pathToFileURL(path.join(dir, 'plugin.mjs')).href}`);
  const { ctx, invoke } = makeCtx(); // 不给 sessions → 身份 unknown → 核心直通路径（每请求真 next 恰一次）
  plugin.apply(ctx, { ledgerPath: LEDGER_OF() });
  await plugin.loadCore();
  assert.equal(globalThis.__LPS_CORE_TAG, 'A', '预加载拉起副本核心 A');

  const opt = { provider: 'p5', model: 'm5', sessionId: 's5', messages: [] };
  let next = makeNext();
  await collect(invoke(opt, next));
  assert.equal(next.calls, 1, 'A 版本：直通真 next 恰一次');

  // 路径一（确定性）：mtime 变 → await loadCore() → 下一次请求即用新模块
  writeCore('B', T2);
  await plugin.loadCore();
  assert.equal(globalThis.__LPS_CORE_TAG, 'B', 'loadCore 完成即换新模块（?v=mtime URL 绕过 ESM 缓存）');
  next = makeNext();
  await collect(invoke(opt, next));
  assert.equal(next.calls, 1, 'B 版本：直通真 next 恰一次');

  // 路径二（生产时序）：请求入口 stat 触发后台重载——触发当次仍用旧模块（handler 必须同步返回流），
  // 重载完成后的下一次请求用新模块
  writeCore('C', T3);
  next = makeNext();
  globalThis.__LPS_REQ_TAG.current = null;
  await collect(invoke(opt, next)); // 触发重载；本次请求同步取到的仍是 B 模块
  assert.equal(globalThis.__LPS_REQ_TAG.current, 'B', '触发重载的当次请求实际执行的仍是旧模块（同步约束，壳头注声明的设计语义）');
  await plugin.loadCore(); // 等待后台重载落地（loadCore 幂等按 mtime）
  assert.equal(globalThis.__LPS_CORE_TAG, 'C', '重载完成后新模块就位');
  next = makeNext();
  globalThis.__LPS_REQ_TAG.current = null;
  await collect(invoke(opt, next));
  assert.equal(globalThis.__LPS_REQ_TAG.current, 'C', '其后的请求用新模块');
  assert.equal(next.calls, 1, 'C 版本：直通真 next 恰一次');
});

// ———— ⑥（补）核心损坏：退回原生流＋warn 一次按 mtime 节流，修好自动恢复 ————
test('⑥ 核心损坏：handler 退回原生（next 直通）、console.warn 一次节流、修复后自动恢复', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-shell-broken-'));
  fs.copyFileSync(path.resolve('lib/adapter/plugin-shell.mjs'), path.join(dir, 'plugin.mjs'));
  const corePath = path.join(dir, 'hook-core.mjs');
  const writeCore = (body, atMs) => {
    fs.writeFileSync(corePath, body, 'utf8');
    const at = new Date(atMs);
    fs.utimesSync(corePath, at, at);
  };
  writeCore('export const broken = ;', Date.now() - 300_000); // 语法错误
  const plugin = await import(`${pathToFileURL(path.join(dir, 'plugin.mjs')).href}`);
  const { ctx, invoke } = makeCtx();
  plugin.apply(ctx, { ledgerPath: LEDGER_OF() });

  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => warns.push(a.join(' '));
  try {
    await plugin.loadCore();
    assert.equal(warns.length, 1, '加载失败 warn 一次');
    assert.ok(warns[0].includes('核心模块加载失败'), 'warn 内容指向核心加载失败');
    let next = makeNext();
    const chunks = await collect(invoke({ provider: 'p6', model: 'm6', sessionId: 's6', messages: [] }, next));
    assert.deepEqual(chunks, [okChunk, stopChunk], '钩子缺失：退回原生流，宿主照常消费');
    assert.equal(next.calls, 1, '退回原生＝真 next 直通恰一次');
    next = makeNext();
    await collect(invoke({ provider: 'p6', model: 'm6', sessionId: 's6b', messages: [] }, next));
    assert.equal(warns.length, 1, '同 mtime 不再重复 warn（节流）');
    // 修复（mtime 必变）→ 自动恢复
    writeCore('export const intercept = async (payload, next) => next(payload);\n', Date.now() - 100_000);
    await plugin.loadCore();
    assert.equal(warns.length, 1, '恢复加载成功，不新增 warn');
    next = makeNext();
    await collect(invoke({ provider: 'p6', model: 'm6', sessionId: 's6c', messages: [] }, next));
    assert.equal(next.calls, 1, '恢复后核心接管：直通 next 恰一次');
  } finally {
    console.warn = origWarn;
  }
});

// ———— 事件订阅（v4.23.0：原 tests/model-switch-signal.test.mjs 十例并入；mock 照搬，import 改指本壳）————
// 对象：apply 内第二处监听 ctx.root.on('session/event') → leader 的 model/selection 镜像进状态文件
// mainApis 分槽（source='model-selection-event'），台账默认 <repo>/state/evidence/model-switch-signal.jsonl、
// 测试经 config.signalLedgerPath 注入临时文件。红线不变量：只读会话事件、只写状态文件与自家台账——
// 每个用例的会话对象都带 append 探针，结束时断言零调用。

function sigEnv() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-shell-signal-'));
  const state = path.join(tmp, 'state.json');
  process.env.LLM_PRE_SEND_STATE_FILE = state; // 路径注入与核心同环境变量（stateFilePath 同口径）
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
    effect: (execute) => { const dispose = execute(); cleanups.push(dispose); return dispose; }, // cordis effect(execute)：立即执行、返回清理函数
  };
  return { ctx, ctxListeners, cleanups };
}

function sigEmit(listeners, session, event) {
  for (const { fn } of [...listeners]) fn(session, event); // 任一 handler 抛错都会让本函数抛→测试失败
}

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

function ledgerLines(f) {
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l));
}

test('事件订阅（原①）导出形态与无 config apply 不抛：壳三件套不变、root 上恰挂一个 session/event', () => {
  assert.equal(name, 'llm-pre-send');
  assert.deepEqual(inject, ['llm']);
  const { root, listeners } = sigRoot();
  const { ctx } = sigCtx(root);
  assert.doesNotThrow(() => apply(ctx));
  assert.equal(listeners.filter((x) => x.ev === 'session/event').length, 1);
});

test('事件订阅（原①）leader 会话的 model/selection 写入对应槽：source/updater/writer 正确，他槽与旧单键保留，不 append 会话', () => {
  const { state, ledger } = sigEnv();
  fs.writeFileSync(
    state,
    JSON.stringify(
      {
        mainApis: { 'other-lead': { provider: 'op', model: 'om', source: 'payload', updatedAt: '2026-01-01T00:00:00.000Z', writerSessionId: 'other-lead' } },
        mainApi: { provider: 'legacy-p', model: 'legacy-m' },
      },
      null,
      2,
    ),
    'utf8',
  );
  const { root, listeners } = sigRoot();
  const { ctx } = sigCtx(root);
  apply(ctx, { signalLedgerPath: ledger });
  const appends = [];
  sigEmit(listeners, sigSession('lead-1', {}, appends), sigModelSel('zai-coding-cn', 'glm-5.3', { reasoningEffort: 'high' }));

  const st = readJson(state);
  const slot = st.mainApis['lead-1'];
  assert.equal(slot.provider, 'zai-coding-cn');
  assert.equal(slot.model, 'glm-5.3');
  assert.equal(slot.source, 'model-selection-event');
  assert.equal(slot.writerSessionId, 'lead-1');
  assert.ok(Number.isFinite(Date.parse(slot.updatedAt)));
  assert.ok(!('reasoningEffort' in slot), 'reasoningEffort 必须剥离（mainAPI 只关心路由）');
  assert.equal(st.mainApis['other-lead'].provider, 'op', '核心维护的其它分槽必须保留');
  assert.equal(st.mainApi.provider, 'legacy-p', '旧单键 mainApi（只读 fallback）必须保留');

  const lines = ledgerLines(ledger);
  assert.equal(lines.length, 1);
  assert.deepEqual(Object.keys(lines[0]).sort(), ['at', 'model', 'provider', 'sessionId', 'source']);
  assert.deepEqual(
    { sessionId: lines[0].sessionId, provider: lines[0].provider, model: lines[0].model, source: lines[0].source },
    { sessionId: 'lead-1', provider: 'zai-coding-cn', model: 'glm-5.3', source: 'model-selection-event' },
  );
  assert.ok(Number.isFinite(Date.parse(lines[0].at)));
  assert.deepEqual(appends, [], '红线：不得向会话日志 append 任何事件');
});

test('事件订阅（原①b）幂等：同 provider/model 重复事件不落盘不记账（updatedAt 不变）', () => {
  const { state, ledger } = sigEnv();
  const { root, listeners } = sigRoot();
  const { ctx } = sigCtx(root);
  apply(ctx, { signalLedgerPath: ledger });
  const appends = [];
  sigEmit(listeners, sigSession('lead-1', {}, appends), sigModelSel('p1', 'm1'));
  const first = readJson(state).mainApis['lead-1'];
  const wait = Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); // 保证若重写，ISO 时间必然不同
  assert.equal(wait, 'timed-out');
  sigEmit(listeners, sigSession('lead-1', {}, appends), sigModelSel('p1', 'm1'));
  const second = readJson(state).mainApis['lead-1'];
  assert.equal(second.updatedAt, first.updatedAt, '三同（provider/model/source）不落盘');
  assert.equal(ledgerLines(ledger).length, 1, '无实际写入则不记台账');
  assert.deepEqual(appends, []);
});

test('事件订阅（原②）subagent / delegationDepth>0 的 model/selection 不写（含无 header 会话）', () => {
  const { state, ledger } = sigEnv();
  const { root, listeners } = sigRoot();
  const { ctx } = sigCtx(root);
  apply(ctx, { signalLedgerPath: ledger });
  const appends = [];
  sigEmit(listeners, sigSession('sub-1', { delegationDepth: 0, origin: 'subagent' }, appends), sigModelSel('p', 'm'));
  sigEmit(listeners, sigSession('sub-2', { delegationDepth: 2 }, appends), sigModelSel('p', 'm'));
  sigEmit(listeners, sigSession('sub-3', { delegationDepth: 1, origin: 'subagent' }, appends), sigModelSel('p', 'm'));
  sigEmit(listeners, sigSession('sub-4', undefined, appends), sigModelSel('p', 'm')); // header 缺失：按非 leader 保守跳过
  assert.equal(fs.existsSync(state), false, '子代理事件不得写 leader 分槽');
  assert.equal(fs.existsSync(ledger), false);
  assert.deepEqual(appends, []);
});

test('事件订阅（原③）非 model/selection 事件与不完整数据不写', () => {
  const { state, ledger } = sigEnv();
  const { root, listeners } = sigRoot();
  const { ctx } = sigCtx(root);
  apply(ctx, { signalLedgerPath: ledger });
  const appends = [];
  const lead = sigSession('lead-9', {}, appends);
  sigEmit(listeners, lead, { type: 'request/header', data: { provider: 'x', model: 'y' } });
  sigEmit(listeners, lead, { type: 'user/message', data: {} });
  sigEmit(listeners, lead, { data: { provider: 'x', model: 'y' } }); // 无 type
  sigEmit(listeners, lead, sigModelSel('', 'm')); // provider 空
  sigEmit(listeners, lead, { type: 'model/selection', data: {} }); // data 无 provider
  sigEmit(listeners, lead, null); // 事件本身缺失
  assert.equal(fs.existsSync(state), false);
  assert.equal(fs.existsSync(ledger), false);
  assert.deepEqual(appends, []);
});

test('事件订阅（原④）监听器内部抛错被吞掉，不影响后续事件（宿主记 warn 后吞的同型保障）', () => {
  const { state, ledger } = sigEnv();
  const { root, listeners } = sigRoot();
  const { ctx } = sigCtx(root);
  apply(ctx, { signalLedgerPath: ledger });
  const appends = [];
  const evil = {
    id: 'evil',
    get header() { throw new Error('boom'); },
    append: (...args) => appends.push(args),
  };
  assert.doesNotThrow(() => sigEmit(listeners, evil, sigModelSel('p', 'm')));
  sigEmit(listeners, sigSession('lead-ok', {}, appends), sigModelSel('p2', 'm2')); // 后续事件照常写入
  const slot = readJson(state).mainApis['lead-ok'];
  assert.equal(slot.provider, 'p2');
  assert.equal(ledgerLines(ledger).length, 1);
  assert.deepEqual(appends, []);
});

test('事件订阅（原⑤）与核心写通道并发交错：JSON 结构全程可解析、最新事件生效、无 tmp/lock 残留', async () => {
  const { state, ledger } = sigEnv();
  fs.writeFileSync(
    state,
    JSON.stringify({ mainApis: {}, mainApi: { provider: 'legacy-p', model: 'legacy-m' } }, null, 2),
    'utf8',
  );
  const { root, listeners } = sigRoot();
  const { ctx } = sigCtx(root);
  apply(ctx, { signalLedgerPath: ledger });
  const appends = [];

  // 模拟核心写通道：读→让出事件循环→整文件 writeFileSync（非原子、不抢锁）
  const coreWrite = async (key, provider, model) => {
    let st;
    try { st = readJson(state); } catch { st = {}; }
    await new Promise((r) => setImmediate(r)); // 读与写之间的天然间隙（陈旧快照窗口）
    st.mainApis ??= {};
    st.mainApis[key] = { provider, model, source: 'payload', updatedAt: new Date().toISOString(), writerSessionId: key };
    fs.writeFileSync(state, JSON.stringify(st, null, 2), 'utf8');
  };

  const rounds = 12;
  for (let i = 0; i < rounds; i += 1) {
    const pending = coreWrite(`hook-${i}`, `hp-${i}`, `hm-${i}`);
    // 核心通道挂在其「读后写前」的间隙里，事件订阅同步完成两次 leader 切换写入（锁＋tmp+rename）
    sigEmit(listeners, sigSession('lead-a', {}, appends), sigModelSel(`p-a-${i}`, `m-a-${i}`));
    sigEmit(listeners, sigSession('lead-b', {}, appends), sigModelSel(`p-b-${i}`, `m-b-${i}`));
    const mid = readJson(state); // 核心通道仍在间隙中：订阅写入即时可见且整档可解析
    assert.equal(mid.mainApis['lead-b'].provider, `p-b-${i}`);
    await pending;
    const after = readJson(state); // 核心通道按陈旧快照整文件写回后，结构仍完整（其覆盖 lead 槽属跨通道 last-writer-wins，与现状同级）
    assert.ok(after.mainApis[`hook-${i}`]);
  }
  sigEmit(listeners, sigSession('lead-b', {}, appends), sigModelSel('p-final', 'm-final')); // 最后一笔订阅写入不被覆盖
  const final = readJson(state);
  assert.equal(final.mainApis['lead-b'].provider, 'p-final');
  assert.ok(final.mainApis['hook-0'] && final.mainApis[`hook-${rounds - 1}`]);
  assert.equal(final.mainApi.provider, 'legacy-p', '旧单键在交错全程被保留');

  const lines = ledgerLines(ledger);
  assert.equal(lines.length, rounds * 2 + 1, '每次实际落盘一行：12×2 交错＋1 收尾');
  for (const line of lines) assert.deepEqual(Object.keys(line).sort(), ['at', 'model', 'provider', 'sessionId', 'source']);
  const leftovers = fs.readdirSync(path.dirname(state)).filter((f) => f.endsWith('.tmp') || f.endsWith('.lock'));
  assert.deepEqual(leftovers, [], '锁与交换文件必须即用即清');
  assert.deepEqual(appends, [], '红线：并发全程不 append 会话');
});

test('事件订阅（原⑥）挂载形态：监听器注册在 ctx.root 而非 ctx；闩防叠挂；清理各拆各的且清闩', () => {
  const { ledger } = sigEnv();
  const { root, listeners } = sigRoot();
  const a = sigCtx(root);
  const b = sigCtx(root);
  apply(a.ctx, { signalLedgerPath: ledger });
  apply(b.ctx, { signalLedgerPath: ledger });
  assert.equal(listeners.length, 1, '闩：第二实例不得叠挂');
  assert.equal(listeners[0].ev, 'session/event');
  const sessRegsOf = (m) => m.ctxListeners.filter((x) => x.ev === 'session/event');
  assert.equal(sessRegsOf(a).length, 0, '挂在 root 上，session/event 不挂插件自身 ctx');
  assert.equal(sessRegsOf(b).length, 0);

  b.cleanups[0](); // b 未注册监听器，其清理不得拆掉 a 的
  assert.equal(listeners.length, 1);
  a.cleanups[0](); // a 拆自己的
  assert.equal(listeners.length, 0);

  const c = sigCtx(root); // 闩已清：可重新挂载
  apply(c.ctx, { signalLedgerPath: ledger });
  assert.equal(listeners.length, 1);
});

test('事件订阅（原⑦）root 不可用时回落插件自身 ctx 注册（base 层 ctx 同样未打 scope 标签）', () => {
  const { state, ledger } = sigEnv();
  const { ctx, ctxListeners } = sigCtx(undefined); // 无 root
  apply(ctx, { signalLedgerPath: ledger });
  const sessRegs = ctxListeners.filter((x) => x.ev === 'session/event');
  assert.equal(sessRegs.length, 1);
  const appends = [];
  sessRegs[0].fn(sigSession('lead-f', {}, appends), sigModelSel('fp', 'fm'));
  assert.equal(readJson(state).mainApis['lead-f'].provider, 'fp');
  assert.deepEqual(appends, []);
});

test('事件订阅（原⑧）挂载失败节流重试成功；cleanup 后停止重试', async () => {
  // 相位一：session/event 的 on 持续抛错 → 节流重试；换成可用 on 后由重试装上
  const env1 = sigEnv();
  const ctx1 = {
    root: undefined,
    on: (ev) => { if (ev === 'session/event') throw new Error('INACTIVE_EFFECT'); return () => {}; }, // llm/stream 照常
    effect: (f) => f(),
  };
  apply(ctx1, { retryMs: 5, signalLedgerPath: env1.ledger });
  await new Promise((r) => setTimeout(r, 20));
  const registered = [];
  ctx1.on = (ev, fn) => { if (ev === 'session/event') registered.push({ ev, fn }); return () => {}; };
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(registered.length, 1, '重试应把监听器装上（而非每请求重试的形态）');
  const appends = [];
  registered[0].fn(sigSession('lead-r', {}, appends), sigModelSel('rp', 'rm'));
  assert.equal(readJson(env1.state).mainApis['lead-r'].provider, 'rp');

  // 相位二：cleanup 后即使 on 变得可用也不再重试
  const env2 = sigEnv();
  const { ctx: ctx2, cleanups } = sigCtx(undefined);
  let attempts = 0;
  ctx2.on = (ev) => { if (ev === 'session/event') { attempts += 1; throw new Error('INACTIVE_EFFECT'); } return () => {}; };
  apply(ctx2, { retryMs: 5, signalLedgerPath: env2.ledger });
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(attempts > 0, '挂载失败应已尝试');
  cleanups[0](); // 触发插件清理
  let afterCleanup = 0;
  ctx2.on = () => { afterCleanup += 1; throw new Error('must-not-register'); };
  await new Promise((r) => setTimeout(r, 40));
  const before = afterCleanup;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(afterCleanup, before, 'cleanup 后不再有重试尝试');
});

// —— 三件套与适配器直测 ————
test('⑦ 三件套元数据与 makeNextAdapter 契约直测', async () => {
  assert.equal(name, 'llm-pre-send');
  assert.deepEqual(inject, ['llm'], '按依赖声明 llm 服务（任务书口径）');
  assert.equal(RETRY_PURPOSE, 'llm-pre-send-retry');

  // makeNextAdapter 契约：同路由首发→真 next；改路由首发→llm.stream；第 2 次起→llm.stream
  const { ctx, calls } = makeCtx();
  const options = Object.freeze({ provider: 'pa', model: 'ma', messages: [] });
  const next = makeNext();
  const send = makeNextAdapter(ctx, options, next);
  const s1 = send(options); // 同对象首发
  assert.equal(next.calls, 1, '同路由首发用真 next');
  const s2 = send({ ...options, provider: 'pb' }); // 改路由（真 next 已用）
  assert.equal(next.calls, 1, '改路由不碰真 next');
  assert.equal(calls.llmStreams.length, 1, '改路由走 llm.stream');
  assert.equal(calls.llmStreams[0].purpose, RETRY_PURPOSE);
  const s3 = send(options); // 同路由但真 next 已用
  assert.equal(calls.llmStreams.length, 2, '第 2 次起一律 llm.stream');
  assert.equal(calls.llmStreams[1].purpose, RETRY_PURPOSE);
  await collect(s1); await collect(s2); await collect(s3); // 消费掉三个流（iterOf mock，无句柄）
});

test('⑦b 池路径注入经 apply 落地：config.poolsPath 注入 api-pool 实例、横幅行打出、核心热加载副本读到同一注入值', async () => {
  const api = await import('../../lib/adapter/api-pool.mjs'); // 与 plugin.mjs 动态 import 同一模块 URL → 同一实例
  const poolsFile = path.join(TMP, `pools-${Date.now()}.json`);
  fs.writeFileSync(poolsFile, '{"version":1,"pools":{}}', 'utf8');
  const prevEnv = process.env.API_MASTER_POOLS_FILE;
  delete process.env.API_MASTER_POOLS_FILE;
  try {
    const { ctx } = makeCtx();
    const warned = [];
    const origWarn = console.warn;
    console.warn = (...a) => warned.push(a.join(' '));
    const banner = apply(ctx, { ledgerPath: LEDGER_OF(), poolsPath: poolsFile, apiMasterStateDir: 'C:/nowhere-state' });
    console.warn = origWarn;
    const r = await poolsBannerReadyOf(banner);
    assert.equal(r?.path, poolsFile, '横幅解析到的路径＝config.poolsPath（第①级）');
    assert.equal(r?.exists, true, '文件存在');
    assert.equal(warned.length, 0, '存在时不打 WARN');
    assert.ok(logs.some((l) => l === `[api-pool] pools=${poolsFile} exists=true`), '横幅行经 console.log 打出且格式逐字');
    assert.equal(api.poolsPathOf(), poolsFile, '注入落到 api-pool 实例：poolsPathOf 返回 config 路径（①胜过③的 state 目录）');
    // 核心副本（hook-core 静态 import 的 api-pool）与本实例同一：经 queuePlanOf 间接验证过滤面读同一池文件
    fs.writeFileSync(poolsFile, JSON.stringify({ version: 1, pools: { 'ps-lead': { useSystem: false, configureTeam: false, configureTask: true,
      apis: [{ name: 'p1', main: 'p1', team: '', task: 'p1' }, { name: 'p2', main: 'p2', team: '', task: '' }], updatedAt: 1 } } }), 'utf8');
    api.__resetPoolCacheForTest();
    const core = await loadCore();
    const plan = core.queuePlanOf({ identity: { kind: 'subagent', sessionId: 'ps-sub' }, isMainDialogue: false,
      requestApi: null, rt: { ctx: { get: (n) => {
        if (n === 'sessions') return { list: () => [
          { id: 'ps-lead', header: { id: 'ps-lead', isSeeded: false } },
          { id: 'ps-sub', header: { id: 'ps-sub', origin: 'subagent', delegationDepth: 1, parentSession: 'ps-lead' } },
        ] };
        if (n === 'agents') return { get: () => ({ model: { current: () => ({ provider: 'p1', model: 'm1' }) } }) };
        return undefined;
      } } } });
    assert.ok(plan.items.some((it) => it.source === 'model-current' && it.api.provider === 'p1'), '核心副本经同一注入路径读池：model.current=p1 在 task 列被放行入队');
    assert.ok(!plan.items.some((it) => it.api.provider === 'p2'), '核心副本经同一注入路径读池：p2 不在 task 列被剔除');
  } finally {
    if (prevEnv === undefined) delete process.env.API_MASTER_POOLS_FILE; else process.env.API_MASTER_POOLS_FILE = prevEnv;
    api.__resetPoolsPathConfigForTest();
    api.__resetPoolCacheForTest();
    fs.rmSync(poolsFile, { force: true });
  }
});

/** 兼容取横幅：优先用模块导出的 poolsBannerReady（apply 后重赋值）；若未导出则回退 null。 */
async function poolsBannerReadyOf() {
  const mod = await import('../../lib/adapter/plugin-shell.mjs');
  return mod.poolsBannerReady;
}

test('⑧ 完成标志：套件收尾（plugin-shell 全部用例执行完毕）', () => {
  assert.ok(true);
});

// exit 钩子：test-isolated.ps1 靠「完成标志 + 无 ✖」判绿（TAP 的 not ok 不含 ✖ 字符，此处兜底）
process.on('exit', (code) => {
  console.log = console.log; // 恢复原生（beforeEach 可能替换过）
  if (code === 0) process.stdout.write('\nplugin-shell: ALL DONE（完成标志 PLUGIN-SHELL-ALL-DONE）\n');
  else process.stdout.write(`\n✖ plugin-shell: FAILED（exit ${code}）\n`);
});
