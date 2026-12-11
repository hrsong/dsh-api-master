/**
 * tests/client-activation.test.mjs — client.js 激活防回归单测（照 dsh-super-manager 同款）
 *
 * 判据：加载本模块导出面（apply＋inject=["slots","locale"]，经 window.__ModuleLoader__ 截获 factory）后，
 * 在已 provide slots 与 locale 的宿主上下文中 fiber.state === 2（ACTIVE）；对照：同导出面去掉 inject →
 * fiber FAILED(3) 且抛「without inject」（TESTPLUGIN_CLIENT_FIX_20261123 的教训形态）。
 *
 * 2026-12-11 多语言：inject 多了服务名 locale（宿主语言服务——字典注册与槽位 t 标准席的前提）。另两条：
 * T4 字典必须经 ctx.effect 注册（卸载即注销，重载再注册不触发宿主的重复注册报错）；
 * T5 对照：把包名写进 inject（如 '@deepseek-ai/dsh-client-locale'）不是服务名，fiber 永远等不到——包名清单只属于
 *    package.json 的 dsh.client.inject（官方 88 个客户端插件的 inject 数组无一含包名）。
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

/** 假的宿主语言服务：照 dsh-client-locale 的 register 语义——同 (ns, locale) 重复注册抛错，返回注销函数。 */
function makeLocaleRuntime() {
  const live = new Map();
  const bound = new Set();
  return {
    live,
    bound,
    register(ns, dicts) {
      for (const id of Object.keys(dicts)) {
        const key = `${ns}/${id}`;
        if (live.has(key)) throw new Error(`locale namespace "${ns}" already has locale "${id}"`);
        live.set(key, dicts[id]);
      }
      return () => { for (const id of Object.keys(dicts)) live.delete(`${ns}/${id}`); };
    },
    bind(ns) { bound.add(ns); return (key) => key; },
  };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('T1 导出面含 inject=["slots","locale"] 与 apply（super-manager 修好形态＋宿主语言服务）', async () => {
  const def = await loadClientDefinition();
  const exported = def.factory(makeRequireStub());
  assert.equal(typeof exported.apply, 'function', 'exports.apply 缺失');
  assert.deepEqual(exported.inject, ['slots', 'locale'], 'exports.inject 缺失或不为 ["slots","locale"]（服务名：slots＝槽位登记，locale＝宿主语言服务）');
  for (const name of exported.inject) assert.equal(name.includes('/'), false, `inject 里出现了包名 ${name}：包名不是 cordis 服务名，应写在 package.json 的 dsh.client.inject`);
});

test('T2 加载本模块导出面 → fiber.state === 2（ACTIVE）', async () => {
  const cordis = await import(CORDIS);
  const def = await loadClientDefinition();
  const exported = def.factory(makeRequireStub());
  const app = new cordis.Context();
  const localeRuntime = makeLocaleRuntime();
  app.plugin({ name: 'slots-provider', apply(ctx) { ctx.provide('slots'); ctx.set('slots', { inject() {}, register() { return {}; } }); } });
  app.plugin({ name: 'locale-provider', apply(ctx) { ctx.provide('locale'); ctx.set('locale', localeRuntime); } });
  await wait(20);
  const fiber = await app.plugin({ name: 'api-master-client', inject: exported.inject, apply: exported.apply });
  await wait(20);
  const state = fiber?.fiber?.state ?? fiber?.state;
  app.stop?.();
  assert.equal(state, 2, `期望 ACTIVE(2)，实得 ${state}（3=FAILED 即缺 inject 的旧形态）`);
});

test('T3 对照：同导出面去掉 inject → fiber FAILED(3) 且抛「without inject」', async () => {
  const cordis = await import(CORDIS);
  const def = await loadClientDefinition();
  const exported = def.factory(makeRequireStub());
  const app = new cordis.Context();
  app.plugin({ name: 'slots-provider', apply(ctx) { ctx.provide('slots'); ctx.set('slots', { inject() {}, register() { return {}; } }); } });
  app.plugin({ name: 'locale-provider', apply(ctx) { ctx.provide('locale'); ctx.set('locale', makeLocaleRuntime()); } });
  await wait(20);
  const pending = app.plugin({ name: 'api-master-client-noinject', apply: exported.apply });
  let thrown = null;
  try { await pending; } catch (e) { thrown = e; }
  await wait(20);
  const state = pending?.fiber?.state ?? pending?.state;
  app.stop?.();
  assert.ok(thrown, '缺 inject 时应抛错（cordis 拒绝在无 inject 时取 slots）');
  assert.match(String(thrown?.message ?? thrown), /without inject/, `错误消息应为「cannot get property "slots" without inject」，实得：${thrown?.message}`);
  assert.equal(state, 3, `期望 FAILED(3)，实得 ${state}`);
});

test('T4 字典经 ctx.effect 注册：apply 后 zh/en 两个语言在册；插件卸载即注销；再次 apply 不触发宿主「already has locale」', async () => {
  const cordis = await import(CORDIS);
  const def = await loadClientDefinition();
  const exported = def.factory(makeRequireStub());
  const app = new cordis.Context();
  const localeRuntime = makeLocaleRuntime();
  app.plugin({ name: 'slots-provider', apply(ctx) { ctx.provide('slots'); ctx.set('slots', { inject() {}, register() { return {}; } }); } });
  app.plugin({ name: 'locale-provider', apply(ctx) { ctx.provide('locale'); ctx.set('locale', localeRuntime); } });
  await wait(20);
  const first = await app.plugin({ name: 'api-master-client', inject: exported.inject, apply: exported.apply });
  await wait(20);
  assert.equal((first?.fiber?.state ?? first?.state), 2, '首次加载应 ACTIVE');
  assert.deepEqual([...localeRuntime.live.keys()].sort(), ['api-master/en', 'api-master/zh'], '字典以命名空间 api-master 注册 zh 与 en');
  assert.deepEqual([exported.NS, Object.keys(exported.zh).length > 0, Object.keys(exported.en).length > 0], ['api-master', true, true], '导出面带 NS/zh/en 供核对');
  assert.ok(localeRuntime.bound.has('api-master'), '槽位外的代码经 ctx.locale.bind(NS) 取翻译');
  // 卸载插件：ctx.effect 的注销函数随之执行 → 宿主表清空；再加载不重复
  assert.equal(typeof first.dispose, 'function', 'cordis fiber 应可 dispose');
  first.dispose();
  await wait(20);
  assert.equal(localeRuntime.live.size, 0, '卸载后 zh/en 都已注销（不注销则重载必然撞宿主的重复注册检查）');
  const second = await app.plugin({ name: 'api-master-client-again', inject: exported.inject, apply: exported.apply });
  await wait(20);
  assert.equal((second?.fiber?.state ?? second?.state), 2, '再次加载应 ACTIVE（不抛 locale namespace … already has locale）');
  assert.equal(localeRuntime.live.size, 2, '重载后 zh/en 重新在册');
  app.stop?.();
});

test('T5 对照：假语言服务同 (ns, locale) 重复注册会抛错——不挂 ctx.effect 的注册形态在重载时必然撞上', async () => {
  const localeRuntime = makeLocaleRuntime();
  const dicts = { zh: { a: '甲' }, en: { a: 'A' } };
  const dispose = localeRuntime.register('demo', dicts);
  assert.throws(() => localeRuntime.register('demo', dicts), /already has locale/, '宿主语义：重复注册直接抛错');
  dispose();
  assert.doesNotThrow(() => localeRuntime.register('demo', dicts), '注销后再注册合法——这就是字典注册必须挂 ctx.effect 的原因');
});

test('T6 对照：inject 里写包名（@deepseek-ai/dsh-client-locale）不是服务名 → fiber 拿不到它，插件一直不激活', async () => {
  const cordis = await import(CORDIS);
  const def = await loadClientDefinition();
  const exported = def.factory(makeRequireStub());
  const app = new cordis.Context();
  const localeRuntime = makeLocaleRuntime();
  app.plugin({ name: 'slots-provider', apply(ctx) { ctx.provide('slots'); ctx.set('slots', { inject() {}, register() { return {}; } }); } });
  app.plugin({ name: 'locale-provider', apply(ctx) { ctx.provide('locale'); ctx.set('locale', localeRuntime); } });
  await wait(20);
  const pending = await app.plugin({ name: 'api-master-client-pkgname', inject: [...exported.inject, '@deepseek-ai/dsh-client-locale'], apply: exported.apply });
  await wait(60);
  const state = pending?.fiber?.state ?? pending?.state;
  app.stop?.();
  assert.notEqual(state, 2, `包名不是服务：期望不 ACTIVE，实得 ${state}——所以包名只写进 package.json 的 dsh.client.inject，不写进 exports.inject`);
  assert.equal(localeRuntime.live.size, 0, 'apply 根本没跑（字典未注册）');
});
