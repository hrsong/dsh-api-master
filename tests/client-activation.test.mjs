/**
 * tests/client-activation.test.mjs — client.js 激活防回归单测（照 dsh-super-manager 同款）
 *
 * 判据：加载本模块导出面（apply＋inject=["slots"]，经 window.__ModuleLoader__ 截获 factory）后，
 * 在已 provide slots 的宿主上下文中 fiber.state === 2（ACTIVE）；对照：同导出面去掉 inject →
 * fiber FAILED(3) 且抛「without inject」（TESTPLUGIN_CLIENT_FIX_20261123 的教训形态）。
 *
 * 运行：node tests/client-activation.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import os from 'node:os';

// cordis 取自 DSH 宿主安装树（npm 全局）；可用环境变量 DSH_CORDIS_PATH 覆盖
const CORDIS = process.env.DSH_CORDIS_PATH || pathToFileURL(path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'npm/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/cordis/lib/index.js')).href;
const CLIENT = new URL('../lib/client.js', import.meta.url).href;

/** 捕获 __ModuleLoader__.load 的注册定义。 */
async function loadClientDefinition() {
  let captured = null;
  globalThis.window = { __ModuleLoader__: { load: (def) => { captured = def; } } };
  // apply 结尾写 dataset 正面判据，故需最小 document stub
  globalThis.document = { documentElement: { dataset: {} } };
  await import(CLIENT + '?t=' + Date.now());
  assert.ok(captured, 'client.js 未调用 __ModuleLoader__.load');
  assert.equal(captured.id, 'dsh-api-master');
  assert.equal(typeof captured.factory, 'function');
  return captured;
}

/** 浏览器依赖 stub：react / jsx-runtime / UI primitives（本测只验导出面与 fiber 状态，不渲染）。 */
function makeRequireStub() {
  const react = {
    useState: (v) => [v, () => {}], useEffect: () => {}, useRef: () => ({ current: null }),
    useCallback: (f) => f, useMemo: (f) => f(), createElement: () => null, Fragment: 'Fragment',
  };
  const jsxRuntime = { jsx: () => null, jsxs: () => null, Fragment: 'Fragment' };
  const reactDom = { createPortal: () => null };
  const primitives = new Proxy({}, { get: () => () => null });
  return (spec) => {
    if (spec === 'react') return react;
    if (spec === 'react-dom') return reactDom;
    if (spec === 'react/jsx-runtime') return jsxRuntime;
    if (spec === '@deepseek-ai/dsh-client-ui-primitives') return primitives;
    throw new Error('unexpected require: ' + spec);
  };
}

/** 宿主：先 provide slots，再加载给定导出面，返回 fiber.state。 */
async function fiberStateWith({ Context }, exported) {
  const app = new Context();
  app.plugin({ name: 'slots-provider', apply(ctx) { ctx.provide('slots'); ctx.set('slots', { inject() {}, register() { return {}; } }); } });
  await new Promise((r) => setTimeout(r, 20));
  const fiber = await app.plugin(exported);
  await new Promise((r) => setTimeout(r, 20));
  const state = fiber?.fiber?.state ?? fiber?.state;
  app.stop?.();
  return state;
}

test('T1 导出面含 inject=["slots"] 与 apply（super-manager 修好形态）', async () => {
  const def = await loadClientDefinition();
  const exported = def.factory(makeRequireStub());
  assert.equal(typeof exported.apply, 'function', 'exports.apply 缺失');
  assert.deepEqual(exported.inject, ['slots'], 'exports.inject 缺失或不为 ["slots"]');
});

test('T2 加载本模块导出面 → fiber.state === 2（ACTIVE）', async () => {
  const cordis = await import(CORDIS);
  const def = await loadClientDefinition();
  const exported = def.factory(makeRequireStub());
  const state = await fiberStateWith(cordis, { name: 'api-master-client', inject: exported.inject, apply: exported.apply });
  assert.equal(state, 2, `期望 ACTIVE(2)，实得 ${state}（3=FAILED 即缺 inject 的旧形态）`);
});

test('T3 对照：同导出面去掉 inject → fiber FAILED(3) 且抛「without inject」', async () => {
  const cordis = await import(CORDIS);
  const def = await loadClientDefinition();
  const exported = def.factory(makeRequireStub());
  const app = new cordis.Context();
  app.plugin({ name: 'slots-provider', apply(ctx) { ctx.provide('slots'); ctx.set('slots', { inject() {}, register() { return {}; } }); } });
  await new Promise((r) => setTimeout(r, 20));
  const pending = app.plugin({ name: 'api-master-client-noinject', apply: exported.apply });
  let thrown = null;
  try { await pending; } catch (e) { thrown = e; }
  await new Promise((r) => setTimeout(r, 20));
  const state = pending?.fiber?.state ?? pending?.state;
  app.stop?.();
  assert.ok(thrown, '缺 inject 时应抛错（cordis 拒绝在无 inject 时取 slots）');
  assert.match(String(thrown?.message ?? thrown), /without inject/, `错误消息应为「cannot get property "slots" without inject」，实得：${thrown?.message}`);
  assert.equal(state, 3, `期望 FAILED(3)，实得 ${state}`);
});
