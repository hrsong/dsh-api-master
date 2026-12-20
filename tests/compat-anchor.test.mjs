/**
 * tests/compat-anchor.test.mjs — 1.0.8 兼容性与正则回归锁
 *
 * 覆盖两处核心修复：
 *   1. resolveAnchor(ctx) 三级探测（cordis 4.2.0 符号键 → cordis 4.1.0 .root 属性 → ctx 本体），
 *      以及在 0.3.0 Proxy（读 .root 抛 without inject）下 attach() 正常挂上 session/event 订阅；
 *   2. learnFromError 上限学习正则：区间形态优先取上界，非区间形态回落首数字逻辑。
 *
 * 全部使用独立临时目录，不触真实 ~/.dsh、不启宿主。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-master-compat-anchor-'));
const limitsFile = path.join(tmpDir, 'limits.json');
const stateFile = path.join(tmpDir, 'state.json');
process.env.DSH_HOME = tmpDir;
process.env.API_MASTER_LIMITS_FILE = limitsFile;
process.env.API_MASTER_STATE_FILE = stateFile;

const { resolveAnchor, createHookAdapter } = await import('../lib/adapter/plugin-shell.mjs');
const { learnFromError, limitOf } = await import('../lib/adapter/hook-core.mjs');

const CORDIS_ROOT = Symbol.for('cordis.root');

/* ---------- ① resolveAnchor 三级探测 ---------- */

test('resolveAnchor①：mock ctx 带 Symbol.for(cordis.root) 无 .root → 返回符号键的值（0.3.0 形态）', () => {
  const symRoot = { tag: 'root-030', on() { return () => {}; } };
  let rootPropRead = 0;
  const ctx = new Proxy({ [CORDIS_ROOT]: symRoot }, {
    get(target, prop, receiver) {
      if (prop === 'root') {
        rootPropRead += 1;
        throw new Error('cannot get property "root" without inject');
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.equal(resolveAnchor(ctx), symRoot, '命中 Symbol.for(cordis.root) 直接返回符号根');
  assert.equal(rootPropRead, 0, '符号命中时不触碰 .root 属性');
});

test('resolveAnchor②：mock ctx 带 .root 无符号键 → 返回 .root（0.2.2 形态）', () => {
  const propRoot = { tag: 'root-022', on() { return () => {}; } };
  const ctx = { root: propRoot };
  assert.equal(resolveAnchor(ctx), propRoot, '无符号键时回落读取 .root 属性');
});

test('resolveAnchor③：mock ctx 读 .root 抛错且无符号键 → 返回 ctx 本体不抛', () => {
  const ctx = {
    get root() {
      throw new Error('cannot get property "root" without inject');
    },
  };
  assert.equal(resolveAnchor(ctx), ctx, '.root 抛错被吞并回落返回 ctx 本体');
});

test('resolveAnchor④：空对象无符号键无 .root → 返回 ctx 本体', () => {
  const ctx = {};
  assert.equal(resolveAnchor(ctx), ctx, '空对象无锚点属性时回落返回 ctx 本体');
});

test('attach 集成（cordis 4.2.0 Proxy 形态）：.root 抛 without inject 时经符号键成功挂上 session/event 并落切换台账；预设变更监听同样挂上并工作', async () => {
  const rootListeners = [];
  const symRoot = {
    on(ev, fn) {
      rootListeners.push({ ev, fn });
      return () => {
        const i = rootListeners.findIndex((x) => x.fn === fn);
        if (i >= 0) rootListeners.splice(i, 1);
      };
    },
  };
  const ctxBase = {
    [CORDIS_ROOT]: symRoot,
    on() { return () => {}; },
    effect(fn) { return fn(); },
    get() { return undefined; },
  };
  const ctx = new Proxy(ctxBase, {
    get(target, prop, receiver) {
      if (prop === 'root') throw new Error('cannot get property "root" without inject');
      return Reflect.get(target, prop, receiver);
    },
  });
  const signalLedger = path.join(tmpDir, 'model-switch-signal.jsonl');
  const adapter = createHookAdapter({ poolStore: null, modelPoolStore: null });
  const att = adapter.attach(ctx, { signalLedgerPath: signalLedger });
  try {
    const sessRegs = rootListeners.filter((x) => x.ev === 'session/event');
    assert.equal(sessRegs.length, 3, '信号、工具台账、预设变更三个 session/event 监听均挂在符号根上');
    // 预设变更监听在新宿主形态下也工作：广播 agent-preset/selected → 类型观测即时重算
    const hc = await import('../lib/adapter/hook-core.mjs'); // 动态 import：与套件内其它用例共用同一模块实例
    hc.clearIdentityObservations();
    hc.queuePlanOf({ identity: { kind: 'lead', name: '', sessionId: 'lead-030', agentPreset: 'standard' }, payload: { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }, requestApi: { provider: 'p', model: 'm' }, rt: { ctx: { get: () => undefined } } });
    assert.equal(hc.getIdentityObservation('lead-030').taskKind, 'normal', '前置：standard → normal');
    for (const { fn } of [...sessRegs]) {
      fn({ id: 'lead-030', header: {} }, { type: 'agent-preset/selected', seq: 2, time: new Date().toISOString(), data: { agentPreset: 'ptc' } });
    }
    assert.equal(hc.getIdentityObservation('lead-030').agentPreset, 'ptc', '预设变更经符号根上的监听器到达核心（观测 agentPreset 更新）');
    hc.clearIdentityObservations();
    for (const { fn } of [...sessRegs]) {
      fn({ id: 'lead-030', header: {} }, {
        type: 'model/selection',
        seq: 1,
        time: new Date().toISOString(),
        data: { provider: 'mock-hub', model: 'mock-model-M' },
      });
    }
    assert.equal(fs.existsSync(signalLedger), true, '切换信号台账已落盘');
    const lines = fs.readFileSync(signalLedger, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].provider, 'mock-hub');
    assert.equal(lines[0].model, 'mock-model-M');
    assert.equal(lines[0].source, 'model-selection-event');
  } finally {
    att.dispose();
  }
  assert.equal(rootListeners.length, 0, 'dispose 拆除全部符号根上的 session/event 监听');
});

/* ---------- ② learnFromError 正则 ---------- */

test('learnFromError①：区间报错 max_tokens (256000) exceeds limit [1, 4096] → 学得上界 4096（不误学请求值 256000）', () => {
  const api = { provider: 'mock-provider', model: 'bracket-model' };
  const ok = learnFromError(api, new Error('max_tokens (256000) exceeds limit [1, 4096]'));
  assert.equal(ok, true, '区间报错命中学习');
  assert.deepEqual(limitOf(api), { maxTokens: 4096 }, '必须取区间上界 4096，而非请求值 256000');
});

test('learnFromError②：非区间报错 max_tokens must be no greater than 4096 → 回落首数字逻辑学得 4096', () => {
  const api = { provider: 'mock-provider', model: 'plain-model' };
  const ok = learnFromError(api, new Error('max_tokens must be no greater than 4096'));
  assert.equal(ok, true, '非区间句式回落首数字逻辑命中');
  assert.deepEqual(limitOf(api), { maxTokens: 4096 }, '回落逻辑正确学得 4096');
});

test('清理：删除临时目录', () => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  assert.equal(fs.existsSync(tmpDir), false);
});
