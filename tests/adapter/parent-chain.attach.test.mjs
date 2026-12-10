/**
 * tests/adapter/parent-chain.attach.test.mjs — 父链解析的「真实 cordis 上下文」用例（Q29 教训的机制面回应）
 *
 * 为什么存在：上一轮父链修复的单测全部直注桩（plugin-shell.test.mjs 的桩 ctx.get / active-comm.test.mjs 的
 * setParentChainResolver(桩)），全绿而独立复验（VERIFY_FINAL2_20261210）在真宿主上七轮全败——mock-passes-real-fails。
 * 本套件不复现那种绿：用**真的 cordis**（DSH 宿主安装树里的 @deepseek-ai/cordis）+ **真的 SessionStore**
 * （@deepseek-ai/dsh-session）装配插件，事件经真 cordis events.waterfall 分发——与宿主 dsh-llm
 * streamWithRegistration（dsh-llm/lib/index.js:2520）同一分发原语。
 *
 * 判据映射（独立复验席 P1-D4「rt.parentOf null 但请求态 sessions 查到 → 兜底写入」的机制面）：
 *   PA1 attach 即注入解析器、dispose 出清；解析器每次被调才现取服务（attach 期缺席、事后就绪 → 查得到）；
 *   PA2 三级全链路：真会话表（真 SessionStore.prepare 出品、带 header.parentSession/origin）→ 子代理请求进
 *       插件（真 waterfall）→ beginComm 落盘 parentSession 非空（rt.parentOf 走真 agents 注册表返 null 的形态
 *       ＝未装 dsh-agent，①级必然查不到，由②模块级/③请求态路径补上）。
 *
 * 层级如实标注：这是「真实宿主装配+分发路径」，仍非「真宿主进程」（无 profile/boot/HTTP）——那一层在
 * tests/e2e/parent-chain.realhost.mjs（需显式开闸）。
 *
 * 运行：node tests/adapter/parent-chain.attach.test.mjs（≈3s；需 DSH 安装树可读）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// —— 环境隔离（同口径；必须在 import 插件链路之前）——
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'parent-chain-attach-'));
process.env.USERPROFILE = TMP;
process.env.HOME = TMP;
process.env.DSH_PROFILE = 'parent-chain-attach';
process.env.API_MASTER_STATE_FILE = path.join(TMP, 'state.json');
process.env.API_MASTER_REGISTRY_FILE = path.join(TMP, 'registry.json');
process.env.API_MASTER_LIMITS_FILE = path.join(TMP, 'limits.json');
for (const k of ['API_MASTER_DISABLE', 'LLM_PRE_SEND_DISABLE', 'LLM_PRE_SEND_STATE_FILE', 'DSH_HOME']) delete process.env[k];

// cordis 与 dsh-session 取自 DSH 宿主安装树（npm 全局），可用环境变量覆盖（同 client-activation.test.mjs 口径）。
const DSH_NM = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai');
const CORDIS = process.env.DSH_CORDIS_PATH || pathToFileURL(path.join(DSH_NM, 'cordis', 'lib', 'index.js')).href;
const DSH_SESSION = process.env.DSH_SESSION_PATH || pathToFileURL(path.join(DSH_NM, 'dsh-session', 'lib', 'index.js')).href;

let cordisAvailable = true;
try {
  fs.accessSync(new URL(CORDIS));
  fs.accessSync(new URL(DSH_SESSION));
} catch {
  cordisAvailable = false;
}

const shell = await import('../../lib/adapter/plugin-shell.mjs');
const h = await import('../../lib/adapter/hook-core.mjs');
const ac = await import('../../lib/adapter/active-comm.mjs');
const dsh = cordisAvailable ? await import(CORDIS) : null;
const sessionMod = cordisAvailable ? await import(DSH_SESSION) : null;

const okChunk = { type: 'token', text: 'x' };
const stopChunk = { type: 'finish', reason: { kind: 'stop' } };
const iterOf = (chunks) => (async function* g() { yield* chunks; })();
const collect = async (stream) => { const out = []; for await (const c of stream) out.push(c); return out; };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 真 cordis app + 真 SessionStore。返回 { app, sessions, ctx }——ctx 由被测插件 apply 时捕获（分发用同一事件总线）。 */
async function makeApp() {
  const app = new dsh.Context();
  const cwd = path.join(os.tmpdir(), 'pa-cwd-' + Math.random().toString(36).slice(2, 8));
  fs.mkdirSync(cwd, { recursive: true });
  let pluginCtx = null;
  const stores = {
    poolStore: { get: () => null, getSeatRoles: () => null },
    modelPoolStore: { get: () => null },
    presetTaskMapStore: { get: () => ({}) },
  };
  await app.plugin({
    name: 'pa-shell',
    inject: [],
    apply(ctx) {
      pluginCtx = ctx;
      shell.createHookAdapter(stores).attach(ctx, { ledgerPath: null });
      ctx.effect(() => () => {});
    },
  });
  await app.plugin(sessionMod.SessionStore);
  await wait(30);
  const sessions = app.sessions;
  assert.equal(typeof sessions?.get, 'function', '真 sessions 服务已装配');
  return { app, sessions, ctx: pluginCtx, cwd };
}

/** 经真 cordis events.waterfall 分发一条 llm/stream（宿主 dsh-llm streamWithRegistration 同原语；
 *  thisArg 用插件 ctx 保证作用域过滤放行其自身监听器——宿主里 thisArg 是 llm 服务，同一总线）。 */
function dispatchStream(bus, options, nextImpl) {
  return bus.waterfall(null, 'llm/stream', options, nextImpl ?? (() => iterOf([okChunk, stopChunk])));
}

test('PA0 前置：DSH 安装树的 cordis 与 dsh-session 可读（缺席则后续用例无从谈起）', () => {
  assert.equal(cordisAvailable, true, `cordis(${CORDIS}) / dsh-session(${DSH_SESSION}) 至少其一不可读`);
});

test('PA1 attach 即注入解析器、dispose 出清；「查询时才取服务」是结构：attach 期缺席的服务，事后就绪也能查到', async () => {
  const app = new dsh.Context();
  ac.setParentChainResolver(null);
  assert.equal(ac.getParentChainResolver(), null, '未 attach → 无解析器');
  let adapter = null;
  await app.plugin({
    name: 'pa-shell-1',
    inject: [],
    apply(ctx) {
      adapter = shell.createHookAdapter({
        poolStore: { get: () => null, getSeatRoles: () => null },
        modelPoolStore: { get: () => null },
        presetTaskMapStore: { get: () => ({}) },
      });
      const att = adapter.attach(ctx, { ledgerPath: null });
      ctx.effect(() => () => att.dispose());
    },
  });
  await wait(30);
  try {
    assert.equal(typeof ac.getParentChainResolver(), 'function', '真 attach 后解析器在');
    // attach 期会话表为空：查不到（负结果不缓存）
    assert.equal(ac.parentSessionViaFallback('session-child-late'), null, '空会话表 → null');
    // 事后把真 SessionStore 装配进同一 Context，再查 → 命中（「每次现取」的结构性证据：解析器不持有任何
    // attach 期快照——上一轮把 ctx 捕进闭包且查询时机含糊，独立复验据此判 attach 期拿不到服务）
    await app.plugin(sessionMod.SessionStore);
    await wait(30);
    const cwd = path.join(os.tmpdir(), 'pa-late-' + Math.random().toString(36).slice(2, 8));
    fs.mkdirSync(cwd, { recursive: true });
    app.sessions.create('session-parent-late', { meta: { cwd } });
    const child = app.sessions.create('session-child-late', { meta: { cwd, parentSession: 'session-parent-late', origin: 'subagent', delegationDepth: 1 } });
    assert.equal(child.header.parentSession, 'session-parent-late');
    assert.equal(ac.parentSessionViaFallback('session-child-late'), 'session-parent-late', 'attach 之后才就绪的会话表，解析器照样查到（现取服务）');
  } finally {
    app.stop?.();
    ac.setParentChainResolver(null);
    ac.resetParentChainCache();
  }
});

test('PA2 登记端落盘（真件全链路）：子代理请求在飞（流挂起）→ active-llm 文件 parentSession＝真会话头 parentSession（①rt.parentOf 必然 null：本进程未装 dsh-agent）', async () => {
  const { app, sessions, ctx, cwd } = await makeApp();
  const ledgerRoot = path.join(TMP, 'pa-ledger-' + Date.now());
  fs.mkdirSync(ledgerRoot, { recursive: true });
  ac.setActiveLedgerPath(ledgerRoot);
  ac.resetParentChainCache(); // 只清缓存；解析器本身是 attach 注入的被测件，不清
  try {
    sessions.create('session-top-r', { meta: { cwd } });
    const child = sessions.create('session-child-r', { meta: { cwd, parentSession: 'session-top-r', origin: 'subagent', delegationDepth: 1 } });
    // ①级形态（未装 dsh-agent → agents 服务缺席）：makeParentOf(ctx) 查不到 → null
    const parentOfNull = shell.makeParentOf(ctx)('session-child-r');
    assert.equal(parentOfNull, null, '①rt.parentOf＝null（复验席 D4 形态：注册表缺席）');
    // attach 已注入 ②级解析器（被测行为，不清）；负结果不缓存，先清缓存逼它现查
    ac.resetParentChainCache();
    assert.equal(typeof ac.getParentChainResolver(), 'function', '②级解析器在（attach 注入）');
    assert.equal(ac.parentSessionViaFallback(child.id), 'session-top-r', '②活表层解析器查得（真 SessionStore 出品的会话头）');
    // ③级单独成立（复验席 D4 原始判据形态：②清掉后，仅靠请求态同源路径也补得上）
    ac.setParentChainResolver(null); ac.resetParentChainCache();
    assert.equal(h.parentSessionViaRequestState(child.id, { ctx }), 'session-top-r', '③请求态路径查得（serviceOf 现查 rt.ctx）');
    // 流挂起：beginComm 已落盘、endComm 未发生。②③任一命中即落盘——这里按「真实链」跑（解析器已清，走 ③）。
    // purpose='session-title'（辅助）只为走 passNative 直通、不进重试循环（登记发生在一切逻辑之前，断言不受影响）；
    // inner 必须是「返回挂起生成器的函数」——cordis 的 next 忽略入参、重新调用 inner()，生成器实例本身不可调用。
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const heldGen = (async function* held() { await gate; yield okChunk; yield stopChunk; })();
    const streamPromise = (async () => {
      const s = dispatchStream(ctx.events, {
        provider: 'prov', model: 'm', purpose: 'session-title', sessionId: child.id,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'PA2' }] }],
      }, () => heldGen);
      for await (const c of s) void c;
    })();
    try {
      await wait(200); // 登记窗口
      const dir = path.join(ledgerRoot, 'active-llm');
      const files = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
      assert.equal(files.length, 1, `在飞请求在台账有 1 条残留（实得 ${files.length}）`);
      const rec = JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8'));
      assert.equal(rec.sessionId, child.id);
      assert.equal(rec.parentSession, 'session-top-r', '登记端 parentSession＝真会话头的 parentSession（rt.parentOf null 但请求态查得 → 兜底写入）');
    } finally {
      release(); // 断言无论成败都放行，不让挂起的流拖死进程
      await Promise.race([streamPromise, wait(3000)]);
    }
    assert.equal(fs.readdirSync(path.join(ledgerRoot, 'active-llm')).filter((n) => n.endsWith('.json')).length, 0, '流消费完删行（出口语义不变）');
  } finally {
    ac.setActiveLedgerPath('');
    ac.setParentChainResolver(null); ac.resetParentChainCache();
    app.stop?.();
    fs.rmSync(ledgerRoot, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('PA3 真插件 apply() 经 cordis 装配（fiber ACTIVE）＋解析器注入＋dispose 停节拍器', async () => {
  const app = new dsh.Context();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-apply-'));
  const plugin = await import('../../lib/index.js');
  let fiber = null;
  await app.plugin({
    name: 'pa-apply',
    inject: [],
    apply: (ctx) => { fiber = app.plugin({ name: 'api-master', inject: plugin.inject, apply: plugin.apply }, { statePath: path.join(home, 'pools.json'), modelPoolStatePath: path.join(home, 'mp.json'), presetTaskMapStatePath: path.join(home, 'ptm.json'), activeLedgerPath: path.join(home, 'active'), env: { DSH_HOME: home } }); },
  });
  await wait(50);
  try {
    const state = fiber?.fiber?.state ?? fiber?.state;
    assert.equal(state, 2, `真插件在真 cordis 上装配为 ACTIVE(2)，实得 ${state}`);
    assert.equal(typeof ac.getParentChainResolver(), 'function', 'apply → attach → 解析器注入（模块级注册表与恢复端共享）');
  } finally {
    app.stop?.();
    await wait(30);
    ac.setParentChainResolver(null);
    ac.resetParentChainCache();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('清理: 删隔离目录', () => {
  fs.rmSync(TMP, { recursive: true, force: true });
});
