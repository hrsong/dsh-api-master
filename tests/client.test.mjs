/**
 * tests/client.test.mjs — 面板客户端 lib/client.js 的加载／注册／渲染测试（node 直跑，不启宿主）
 *
 * 手法（照 dsh-super-manager/tests/client.test.mjs）：先捕获 window.__ModuleLoader__.load，
 * 再动态 import lib/client.js；假 require 提供最小 React 替身（useState/useEffect 共用 cursor 的
 * hook 舞台）、假 jsx-runtime 与假 primitives（Switch/Button/Checkbox/Modal），断言
 * 「加载样板＋两槽注册＋激活标记＋按钮/面板渲染＋继承列镜像＋保存体契约」。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import nodeFs from 'node:fs';
import { disabledWindowCacheKey } from '../lib/model-pool.mjs';
import { createApiHandler, createKillswitch, createModelPoolStore } from '../lib/index.js';
import { createPoolStore } from '../lib/pool.mjs';
import { resetConfigSignalForTest } from '../lib/config-signal.mjs';

/* ---------- 多语言：内联字典同步入口与回读 ----------
 * lib/client.js 里内联的字典块由 lib/locales/zh.mjs ＋ lib/locales/en.mjs 生成——宿主浏览器端模块表只认「平台种子词／
 * 已物化模块／已登记包工厂」三类同步 require，数据文件进不来（dsh-client-modules src/client/system.ts makeRequire）。
 * 改了字典后运行：  node tests/client.test.mjs --sync-locales    （只重写内联块、不跑测试；两边一致由 ⑬ 组用例守住） */
const INLINE_BEGIN_MARK = '/* locales:inline-begin';
const INLINE_END_MARK = '/* locales:inline-end */';
const INLINE_SOURCE_RE = /^[ \t]*\/\* locales:inline-begin[^\n]*\*\/\n([\s\S]*?)\n[ \t]*\/\* locales:inline-end \*\//m;
/** 非 ASCII 字符写成 \uXXXX（小写四位）——内联块保持纯 ASCII，源码里不出现第二份可读文案。 */
function asciiLiteral(text) {
	return JSON.stringify(text).replace(/[\u0080-\uffff]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
function renderInlineLocales(zhDict, enDict) {
	const dictLines = (name, dict) => [
		`\t\tconst ${name} = Object.freeze({`,
		...Object.entries(dict).map(([key, value]) => `\t\t\t${asciiLiteral(key)}: ${asciiLiteral(value)},`),
		'\t\t});'
	];
	return [
		`\t\t${INLINE_BEGIN_MARK} - generated from lib/locales/zh.mjs + lib/locales/en.mjs (ASCII-escaped); do not edit by hand; regenerate via the repo locale sync script */`,
		'\t\tconst NS = "api-master";',
		...dictLines('zh', zhDict),
		...dictLines('en', enDict),
		`\t\t${INLINE_END_MARK}`
	].join('\n');
}
function replaceInlineLocales(source, zhDict, enDict) {
	assert.ok(INLINE_SOURCE_RE.test(source), 'client.js 缺内联字典块标记（locales:inline-begin/end）');
	return source.replace(INLINE_SOURCE_RE, () => renderInlineLocales(zhDict, enDict));
}
/** 从 client.js 源码回读内联块，得到浏览器运行时实际拿到的 { NS, zh, en }。 */
function readInlineLocales(source) {
	const block = INLINE_SOURCE_RE.exec(source);
	assert.ok(block, 'client.js 缺内联字典块标记（locales:inline-begin/end）');
	return new Function(`${block[1]}\nreturn { NS, zh, en };`)();
}
if (process.argv.includes('--sync-locales')) {
	const target = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'client.js');
	const raw = nodeFs.readFileSync(target, 'utf8');
	const zhDict = (await import('../lib/locales/zh.mjs')).zh;
	const enDict = (await import('../lib/locales/en.mjs')).en;
	const next = replaceInlineLocales(raw.replace(/\r\n/g, '\n'), zhDict, enDict);
	nodeFs.writeFileSync(target, raw.includes('\r\n') ? next.replace(/\n/g, '\r\n') : next, 'utf8');
	console.log(`已把 lib/locales/zh.mjs ＋ en.mjs（${Object.keys(zhDict).length} 键）同步进 lib/client.js 的内联字典块`);
	process.exit(0);
}

/* ---------- 定时器隔离（新增轮询后） ----------
 * 模型池/会话池面板「打开期间每 30 秒重拉 providers.list」的轮询 effect 用 setInterval；node 测试若不替换会
 * 挂起真实 interval 句柄导致 runner 永不结束。替换为无真实句柄的 stub（jest fake timers 同形测试隔离法），
 * 轮询/刷新行为改由「手动刷新按钮」与纯函数（mergeRowsWithProviders 等）测试覆盖。setTimeout 保持真实
 * （既有 toast 定时器走 wait-7s 断言，不改动）。 */
const realGlobalSetInterval = globalThis.setInterval;
const realGlobalClearInterval = globalThis.clearInterval;
globalThis.setInterval = (fn, ms) => ({ __fakeInterval: true, fn, ms });
globalThis.clearInterval = () => {};
globalThis._realSetInterval = realGlobalSetInterval;
globalThis._realClearInterval = realGlobalClearInterval;

/* ---------- 最小 React 替身 ---------- */

function element(type, props) {
  const p = props ?? {};
  const kids = p.children === undefined ? [] : Array.isArray(p.children) ? p.children : [p.children];
  return { t: type, p, c: kids };
}
const jsx = (type, props) => element(type, props);
const jsxs = (type, props) => element(type, props);

function createHookHarness() {
  const cells = [];
  const effects = [];
  const setters = [];
  let cursor = 0;
  const useState = (init) => {
    const index = cursor++;
    if (!(index in cells)) cells[index] = { value: typeof init === 'function' ? init() : init };
    const cell = cells[index];
    const set = (next) => {
      cell.value = typeof next === 'function' ? next(cell.value) : next;
      setters.push(index);
    };
    return [cell.value, set];
  };
  const useEffect = (fn) => {
    const index = cursor++;
    effects[index] = fn;
  };
  const useRef = (init) => {
    const index = cursor++;
    // 与 React 同形：返回 { current }，并挂到 cells[index] 上以便测试预设 dialogRef.current
    if (!(index in cells)) cells[index] = { current: init };
    else if (!('current' in cells[index])) cells[index] = { current: cells[index].value };
    return cells[index];
  };
  return {
    cells,
    effects,
    setters,
    react: { createElement: element, useState, useEffect, useRef },
    beginRender() { cursor = 0; }
  };
}

let current = null;
const reactProxy = {
  createElement: element,
  useState: (...args) => current.react.useState(...args),
  useEffect: (...args) => current.react.useEffect(...args),
  useRef: (...args) => current.react.useRef(...args)
};

const primitives = {
  Switch: Object.assign((props) => element('Switch', props), { displayName: 'Switch' }),
  Button: Object.assign((props) => element('Button', props), { displayName: 'Button' }),
  Checkbox: Object.assign((props) => element('Checkbox', props), { displayName: 'Checkbox' }),
  Modal: Object.assign((props) => element('Modal', props), { displayName: 'Modal' })
};

const loads = [];
globalThis.window = { __ModuleLoader__: { load: (options) => { loads.push(options); } } };
globalThis.document = { documentElement: { dataset: {} } };

const requireStub = (name) => {
  if (name === 'react') return reactProxy;
  // portal 替身：不碰真实 DOM，只把 children 包成可断言的 Portal 元素
  if (name === 'react-dom') return { createPortal: (children) => element('Portal', { children }) };
  if (name === 'react/jsx-runtime') return { jsx, jsxs, Fragment: Symbol.for('react.fragment') };
  if (name === '@deepseek-ai/dsh-client-ui-primitives') return primitives;
  throw new Error(`测试替身没准备这个模块：${name}`);
};

const clientPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'client.js');
await import(pathToFileURL(clientPath).href);

const loaded = loads.at(-1);
const api = loaded.factory(requireStub);

/* ---------- 多语言：文案断言与按文案定位一律经字典取值，不在测试里写死中文 ----------
 * tz＝简体中文翻译器，te＝英文翻译器（都来自 lib/client.js 内联的字典副本；可读源＝lib/locales/zh.mjs ＋ lib/locales/en.mjs）。
 * esc＝把文案转义成正则源文字；has＝「包含」断言，替代原先的片段正则——片段只在字典里唯一对应一句时才升级成整句包含。
 * 保留中文字面量的三类：用例标题与断言说明文字、服务端返回的原文（服务端文案不在本单范围）、
 * 断言「过时文案不得再现」的负向锚（它们比对的不是现行文案，字典里没有对应键）。 */
const tz = api.t('zh');
const te = api.t('en');
const esc = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const has = (haystack, needle, message) => assert.ok(String(haystack).includes(needle), message);

/** 取元素的子树：children（c）＋ footer prop（Modal 底部按钮区）都递归（footer 是 React 树不在 children）。 */
function subTrees(node) {
  if (typeof node !== 'object' || node === null) return [];
  const out = [...(node.c ?? [])];
  if (node.p && typeof node.p.footer === 'object' && node.p.footer !== null) out.push(node.p.footer);
  return out;
}
function texts(node) {
  if (typeof node === 'string') return [node];
  if (typeof node === 'number') return [String(node)];
  if (!node || typeof node !== 'object') return [];
  return subTrees(node).flatMap(texts);
}
function typeName(type) {
  if (typeof type === 'function') return type.displayName ?? type.name ?? 'anonymous';
  return type;
}
function types(node, acc = []) {
  if (!node || typeof node !== 'object') return acc;
  acc.push(typeName(node.t));
  for (const child of subTrees(node)) types(child, acc);
  return acc;
}
function findNode(node, predicate) {
  if (!node || typeof node !== 'object') return undefined;
  if (predicate(node)) return node;
  for (const child of subTrees(node)) {
    const found = findNode(child, predicate);
    if (found) return found;
  }
  return undefined;
}
/** 直接父节点：children 中含命中节点的最近一层（1.0.24 三层堆叠结构断言用）。 */
function parentOf(root, predicate) {
  if (!root || typeof root !== 'object') return undefined;
  for (const child of subTrees(root)) {
    if (!child || typeof child !== 'object') continue; // children 数组里的 null 占位跳过
    if (predicate(child)) return root;
    const found = parentOf(child, predicate);
    if (found) return found;
  }
  return undefined;
}
function activeEffects(harness) {
  return harness.effects.filter((fn) => typeof fn === 'function');
}
function makeFetch(dataByMethod) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, init, method: body.method, params: body.params });
    const data = dataByMethod[body.method];
    return { json: async () => ({ ok: data === undefined ? false : true, data }) };
  };
  return { calls, fetchImpl };
}
const flush = async (rounds = 4) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

/* ---------- ① 加载样板与导出面 ---------- */

test('load 被调用一次，id 为 dsh-api-master 且 factory 是函数（发布化改名后与 yml Loader row 同名）', () => {
  assert.equal(loads.length, 1);
  assert.equal(loaded.id, 'dsh-api-master');
  assert.equal(typeof loaded.factory, 'function');
});

test('factory 产出 apply 与可复用的导出面；inject=["slots","locale"]（super-manager 修好形态＋宿主语言服务）', () => {
  assert.equal(typeof api.apply, 'function');
  assert.deepEqual(api.inject, ['slots', 'locale'], '服务名清单：slots＝槽位登记；locale＝宿主语言服务（字典注册与槽位 t 标准席的前提）');
  assert.equal(typeof api.buildRequest, 'function');
  assert.equal(typeof api.callApi, 'function');
  assert.equal(typeof api.ApiPoolButton, 'function');
  assert.equal(typeof api.ApiPoolDialog, 'function');
  assert.equal(typeof api.ModelPoolButton, 'function');
  assert.equal(typeof api.ModelPoolDialog, 'function');
  assert.equal(typeof api.initEditState, 'function');
  assert.equal(typeof api.initModelPoolState, 'function');
  assert.equal(typeof api.expandPoolList, 'function', '池数组全量展开（固定位置构建）');
  assert.equal(typeof api.poolViewRows, 'function');
  assert.equal(typeof api.presetMapRows, 'function', 'Preset 映射行集纯函数导出');
  assert.equal(typeof api.addPresetMapping, 'undefined', '「添加映射」纯函数随添加行移除');
  assert.equal(typeof api.buildPresetTaskMapPayload, 'function');
  assert.equal(api.API_PATH, '/api/api-master/api');
  assert.deepEqual(api.METHODS, ['pool.get', 'pool.set', 'providers.list', 'pool.clear', 'pool.list', 'modelPool.get', 'modelPool.set', 'modelPool.silentNotices.set', 'allowedModels.get', 'allowedModels.set', 'presetTaskMap.get', 'presetTaskMap.set', 'identity.current', 'presets.list', 'seatRole.get', 'seatRole.set', 'killswitch.get', 'killswitch.set', 'config.version', 'apiStatus.list']);
});

/* ---------- ② 三槽注册＋激活标记 ---------- */

test('apply 注册五处：input.right（入口）＋ input.overlay×2（API 池面板＋当前席位类型面板，独立 id）＋ sidebar.footer.action×2（模型池按钮＋面板挂载点）', () => {
  const injected = [];
  const registered = [];
  const ctx = {
    slots: {
      inject(slotName, callback) { injected.push(slotName); return callback(); },
      register(options, component) { registered.push({ options, component }); return { dispose() {} }; }
    }
  };
  api.apply(ctx);
  assert.deepEqual(injected.sort(), ['conversation.input.overlay', 'conversation.input.overlay', 'conversation.input.right', 'sidebar.footer.action', 'sidebar.footer.action']);
  assert.equal(registered.length, 5);
  const entry = registered.find((r) => r.options.id === 'api-pool-entry');
  const dialog = registered.find((r) => r.options.id === 'api-pool-dialog');
  const setting = registered.find((r) => r.options.id === 'model-pool-entry');
  const settingDialog = registered.find((r) => r.options.id === 'model-pool-dialog');
  const seatTypeDialog = registered.find((r) => r.options.id === 'api-seat-type-dialog');
  assert.ok(entry, '入口注册缺失');
  assert.ok(dialog, '面板注册缺失');
  assert.ok(setting, '模型池入口注册缺失');
  assert.ok(settingDialog, '模型池面板挂载点缺失（否则点按钮无面板可渲染）');
  assert.equal(entry.options.name, 'conversation.input.right');
  assert.equal(dialog.options.name, 'conversation.input.overlay');
  assert.equal(typeof entry.options.order, 'number');
  assert.equal(setting.options.name, 'sidebar.footer.action');
  assert.equal(setting.options.order, 20, '模型池按钮排在 cordis-panel 之后（order 20）');
  assert.equal(settingDialog.options.order, 21, '面板挂载点紧随按钮');

  // 多语言：五处槽位登记都带 locale: NS（宿主据此给组件合成 t 标准席，语言切换时出口重绘）
  assert.deepEqual(registered.map((r) => r.options.locale), ['api-master', 'api-master', 'api-master', 'api-master', 'api-master'], '五处槽位登记都带 locale: api-master');
  const labelText = typeof setting.options.label === 'function' ? setting.options.label() : String(setting.options.label);
  assert.match(labelText, new RegExp(esc(tz('settings.title'))));
  assert.equal(dialog.component, api.ApiPoolDialog);
  assert.equal(entry.component, api.ApiPoolButton);
  assert.equal(setting.component, api.ModelPoolButton);
  assert.equal(settingDialog.component, api.ModelPoolDialog);
  // 约定「两个面板还是分开」：类型面板与 API 池面板同槽（overlay 是列表槽）不同 id、各自组件
  assert.ok(seatTypeDialog, '当前席位类型面板注册缺失（类型标签点开无面板可渲染）');
  assert.equal(seatTypeDialog.options.name, 'conversation.input.overlay', '类型面板挂在 overlay 槽（独立浮层）');
  assert.notEqual(seatTypeDialog.options.id, dialog.options.id, '与 API 池面板是两个独立注册，不复用');
  assert.equal(seatTypeDialog.options.order, 4, '排在 API 池面板（order 3）之后');
  assert.equal(seatTypeDialog.component, api.SeatTypeDialog);
  assert.equal(typeof api.SeatTypeDialog, 'function');
});

test('apply 写激活标记 dataset.dshApiMaster="active"（照 super-manager 口径）', () => {
  globalThis.document = { documentElement: { dataset: {} } };
  const ctx = { slots: { inject: (n, cb) => cb(), register: () => ({ dispose() {} }) } };
  api.apply(ctx);
  assert.equal(globalThis.document.documentElement.dataset.dshApiMaster, 'active');
});

/* ---------- ③ 请求体契约 ---------- */

test('buildRequest 固定 URL/POST/JSON 体，params 缺省补空对象', () => {
  const request = api.buildRequest('pool.set', { sessionId: 's1' });
  assert.equal(request.url, '/api/api-master/api');
  assert.equal(request.init.method, 'POST');
  assert.deepEqual(request.init.headers, { 'content-type': 'application/json' });
  assert.equal(request.init.body, '{"method":"pool.set","params":{"sessionId":"s1"}}');
  const bare = api.buildRequest('providers.list');
  assert.equal(bare.init.body, '{"method":"providers.list","params":{}}');
});

test('callApi 把 {ok:false,error} 折成失败结果；ok:true 归一 data；传输异常不抛', async () => {
  const failing = async () => ({ json: async () => ({ ok: false, error: 'unknown method' }) });
  assert.deepEqual(await api.callApi('nope', {}, failing), { ok: false, error: 'unknown method' });
  const ok = await api.callApi('pool.get', {}, async () => ({ json: async () => ({ ok: true, data: null }) }));
  assert.deepEqual(ok, { ok: true, data: null });
  const thrown = await api.callApi('pool.get', {}, async () => { throw new Error('boom'); });
  assert.equal(thrown.ok, false);
  assert.match(thrown.error, /boom/);
});

/* ---------- ④ initEditState 纯函数（粒度改 API：行＝provider×model，键 name=`provider::model`） ---------- */

test('initEditState：null 槽位走全默认（useSystem 勾、席位不勾、行三列默认勾选——1.0.23 新增即默认选中）；providers.models 建全量 API 行；无 models 的 provider 退「（无模型）」行', () => {
  const state = api.initEditState(null, [
    { id: 'p1', name: 'P One', models: [{ id: 'm1' }, { id: 'm2' }] },
    { id: 'p2', name: 'P Two' },
  ]);
  assert.deepEqual(
    { useSystem: state.useSystem, configureTeam: state.configureTeam, configureTask: state.configureTask, groups: state.groups },
    { useSystem: true, configureTeam: false, configureTask: false, groups: [] }
  );
  assert.equal(state.rows.length, 3, 'p1 两个 model ＋ p2 无模型退一行');
  assert.deepEqual(state.rows[0], { name: 'p1::m1', label: 'P One · m1', provider: 'p1', providerLabel: 'P One', model: 'm1', main: true, team: true, task: true, stale: false }, '行键=provider::model、行名=显示标签、三列默认勾选（未配置行＝全选起点）');
  assert.equal(state.rows[2].noModel, true, '无模型 provider → noModel 行（不可勾、不落盘）');
});

test('initEditState：存储槽位覆盖勾选态；宿主清单外新键行与旧裸 provider 行都不建（宿主清单唯一依据，不标 stale）；旧裸 provider 级行归 groups（组头级，不落组内行）', () => {
  const stored = {
    useSystem: false, configureTeam: true, configureTask: false,
    apis: [
      { name: 'p1', main: 'p1', team: '', task: 'p1' },
      { name: 'p1::m2', main: '', team: 'p1::m2', task: '' },
      { name: 'gone::m9', main: 'gone::m9', team: '', task: '' },
      { name: 'gone-provider', main: 'gone-provider', team: '', task: '' }
    ]
  };
  const state = api.initEditState(stored, [{ id: 'p1', name: 'P One', models: [{ id: 'm1' }, { id: 'm2' }] }]);
  assert.equal(state.useSystem, false);
  assert.equal(state.configureTeam, true);
  assert.equal(state.rows.length, 2, '宿主清单里只有 p1 的 m1/m2 两行；gone::m9 宿主清单没有 → 不建行');
  const m1 = state.rows.find((r) => r.name === 'p1::m1');
  const m2 = state.rows.find((r) => r.name === 'p1::m2');
  assert.deepEqual({ main: m1.main, team: m1.team, task: m1.task }, { main: false, team: false, task: false }, '清单内新键行初值 false，由精确命中行覆盖');
  assert.deepEqual({ main: m2.main, team: m2.team, task: m2.task }, { main: false, team: true, task: false }, 'p1::m2 精确命中 → team 勾');
  assert.equal(state.rows.find((r) => r.name === 'gone::m9'), undefined, '宿主清单外新键行被剔除：约定「宿主清单里没有的模型不显示」，不再追加 stale 行');
  assert.deepEqual(state.groups, [{ provider: 'p1', main: true, team: false, task: true, touched: false, stale: false }], '旧裸 provider 级行：p1 在宿主清单 → 归组头；gone-provider 不在宿主清单 → 不建组（stale 组已废除）');
});

test('G-2 全空旧行建组：{name:"p1", main:"", team:"", task:""} → groups 出现 p1（touched=false 三列全不勾）；新格式全空行（name=显示标签）不误建组', () => {
  const stored = {
    useSystem: true, configureTeam: false, configureTask: false,
    apis: [
      { name: 'p1', main: '', team: '', task: '' },            // 旧 provider 级行三列全空（QA G-2 形态：name=provider id）
      { name: 'P One · m1', main: '', team: '', task: '' }     // 新格式全空行（name=显示标签，无 :: 但非 provider id）
    ]
  };
  const state = api.initEditState(stored, [{ id: 'p1', name: 'P One', models: [{ id: 'm1' }, { id: 'm2' }] }]);
  assert.deepEqual(state.groups, [{ provider: 'p1', main: false, team: false, task: false, touched: false, stale: false }], '全空旧行建组给 UI 入口（G-2）；新格式全空行不误建组');
  assert.equal(state.rows.length, 2, '清单两行正常建；全空旧行不落组内行');
});

/* ---------- ⑤ 入口按钮渲染与徽标 ---------- */

test('按钮渲染：外层并排容器＋「API 池」ghost Button＋「类型：…」独立 ghost Button（类型标签本身可点）；默认无徽标', () => {
  const harness = createHookHarness();
  current = harness;
  harness.beginRender();
  const tree = api.ApiPoolButton({ sessionId: 'session-abcd1234' });
  assert.equal(typeName(tree.t), 'span', '外层是并排容器（入口槽是列表槽，项内并排两个按钮）');
  assert.equal(tree.p.style.display, 'inline-flex');
  assert.equal(tree.p['data-dsh-api-master'], 'entry-wrap');
  const poolButton = findNode(tree, (n) => typeName(n.t) === 'Button' && findNode(n, (m) => m.p?.['data-dsh-api-master'] === 'entry') !== undefined);
  assert.ok(poolButton, '找不到「API 池」按钮');
  assert.equal(poolButton.p.variant, 'ghost');
  assert.equal(poolButton.p.size, 'sm');
  assert.equal(typeof poolButton.p.onClick, 'function');
  assert.match(texts(poolButton).join(' '), new RegExp(esc(tz('entry.apiPool'))));
  assert.equal(findNode(poolButton, (n) => n.p?.['data-dsh-api-master'] === 'identity-type'), undefined, '类型标签不在 API 池按钮里面（挪出来做兄弟按钮）');
  const typeButton = findNode(tree, (n) => n.p?.['data-dsh-api-master'] === 'identity-type-button');
  assert.ok(typeButton, '找不到可点的类型标签按钮');
  assert.equal(typeName(typeButton.t), 'Button');
  assert.equal(typeButton.p.variant, 'ghost');
  assert.equal(typeButton.p['aria-haspopup'], 'dialog');
  assert.equal(typeof typeButton.p.onClick, 'function');
  assert.equal(texts(findNode(typeButton, (n) => n.p?.['data-dsh-api-master'] === 'identity-type')).join(''), tz('entry.typeLabel', { label: tz('identity.unset') }), '会话在、未拉取时显示「点此设定」（不显示「未判定」）');
  const all = texts(tree).join(' ');
  assert.match(all, new RegExp(esc(tz('entry.apiPool'))));
  assert.equal(findNode(tree, (n) => n.p?.['data-dsh-api-master'] === 'badge'), undefined, '默认（未拉取）不显示徽标');
});

test('徽标：pool.get 返回 useSystem=false 的槽位 → 徽标出现；useSystem=true → 不出现', async () => {
  const harness = createHookHarness();
  current = harness;
  harness.beginRender();
  api.ApiPoolButton({ sessionId: 'session-abcd1234' });
  const effects = activeEffects(harness);
  assert.equal(effects.length, 3, 'useLife 清理＋订阅＋拉取三个 effect');

  const fetchBox = makeFetch({ 'pool.get': { useSystem: false, configureTeam: false, configureTask: false, apis: [], updatedAt: 1 } });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchBox.fetchImpl;
  try {
    effects[1](); // 订阅 effect：登记 open/badge listener
    effects[2](); // 拉取 effect：pool.get → surface.setBadge(true) → setBadge
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(fetchBox.calls.map((c) => c.method).join(','), 'pool.get,identity.current');
  current = harness;
  harness.beginRender();
  const withBadge = api.ApiPoolButton({ sessionId: 'session-abcd1234' });
  assert.ok(findNode(withBadge, (n) => n.p?.['data-dsh-api-master'] === 'badge'), '非系统默认 → 徽标显示');
  const style = findNode(withBadge, (n) => n.p?.['data-dsh-api-master'] === 'badge').p.style;
  assert.equal(style.width, '6px', '徽标为小圆点');

  // 对照：useSystem=true 的槽位 → 徽标不出现
  const harness2 = createHookHarness();
  current = harness2;
  harness2.beginRender();
  api.ApiPoolButton({ sessionId: 'session-abcd1234' });
  const effects2 = activeEffects(harness2);
  const fetchBox2 = makeFetch({ 'pool.get': { useSystem: true, configureTeam: false, configureTask: false, apis: [], updatedAt: 1 } });
  globalThis.fetch = fetchBox2.fetchImpl;
  try { effects2[1](); effects2[2](); await flush(); } finally { globalThis.fetch = originalFetch; }
  current = harness2;
  harness2.beginRender();
  const withoutBadge = api.ApiPoolButton({ sessionId: 'session-abcd1234' });
  assert.equal(findNode(withoutBadge, (n) => n.p?.['data-dsh-api-master'] === 'badge'), undefined, '系统默认 → 徽标不显示');
});

test('类型标签：identity.current 的 taskKind → 逻辑型/普通/多模态；unknown → 点此设定（约定「为什么类型变成了未判定」）；未拉取为点此设定；有角色名 →「角色名 · 归类」', async () => {
  const cases = [
	// 没有角色名（fallback：无席位名、无 preset）→ 只显示归类
	[{ taskKind: 'logic' }, tz('entry.typeLabel', { label: tz('kind.logic') })],
	[{ taskKind: 'normal' }, tz('entry.typeLabel', { label: tz('kind.normal') })],
	[{ taskKind: 'multimodal' }, tz('entry.typeLabel', { label: tz('kind.multimodal') })],
	// unknown＝会话刚建、还没发过请求：显示「点此设定」（标签可点，点开当前席位类型面板），不显示「未判定」
	[{ unknown: true }, tz('entry.typeLabel', { label: tz('identity.unset') })],
    // 「标签显示 agentPreset 角色名」：有角色名 →「角色名 · 归类」（角色名取原名不翻译）
    // ① 只有 agentPreset 字段、identityKey 缺席 → 用 agentPreset
    [{ agentPreset: 'expert-team-architect', taskKind: 'logic' }, tz('entry.typeLabel', { label: tz('identity.roleKind', { role: "expert-team-architect", kind: tz('kind.logic') }) })],
    // ② 宿主自定义预设（source=preset：无席位名，identityKey＝agentPreset）
    [{ unknown: false, identityKey: 'ptc', taskKind: 'logic', source: 'preset', agentPreset: 'ptc' }, tz('entry.typeLabel', { label: tz('identity.roleKind', { role: "ptc", kind: tz('kind.logic') }) })],
    // ③ 只有 identityKey（payload-mark 来源；agentPreset 为 null）→ 用 identityKey
    [{ unknown: false, identityKey: 'expert-team-reviewer', taskKind: 'logic', source: 'payload-mark', agentPreset: null }, tz('entry.typeLabel', { label: tz('identity.roleKind', { role: "expert-team-reviewer", kind: tz('kind.logic') }) })],
    [{ identityKey: 'expert-team-architect', taskKind: 'logic' }, tz('entry.typeLabel', { label: tz('identity.roleKind', { role: "expert-team-architect", kind: tz('kind.logic') }) })],
    // ④ 专家团席位（source=role-name）：席位名在 identityKey，会话头 agentPreset 是宿主 preset（standard）→ 显示席位名，不是 standard
    [{ unknown: false, identityKey: 'expert-team-backend', taskKind: 'normal', source: 'role-name', agentPreset: 'standard' }, tz('entry.typeLabel', { label: tz('identity.roleKind', { role: "expert-team-backend", kind: tz('kind.normal') }) })],
    // ⑤ 都没有（服务端完整形态：identityKey/agentPreset 均 null）→ 只显示归类
    [{ unknown: false, identityKey: null, taskKind: 'normal', source: 'fallback', agentPreset: null }, tz('entry.typeLabel', { label: tz('kind.normal') })],
	// ⑥ 未知 kind → 不猜，未判定；unknown → 即便带角色名也显示「点此设定」（没有结论就不冒充有）
	[{ unknown: false, identityKey: 'ptc', taskKind: 'nope', agentPreset: 'ptc' }, tz('entry.typeLabel', { label: tz('identity.unknown') })],
	[{ unknown: true, identityKey: 'ptc', taskKind: 'logic', agentPreset: 'ptc' }, tz('entry.typeLabel', { label: tz('identity.unset') })],
	// ⑦ 手选优先（约定「有手选角色时优先显示手选的」）：override=true 时角色名取 overrideRole
	[{ unknown: false, identityKind: 'lead', identityKey: 'standard', taskKind: 'logic', override: true, setting: 'manual', overrideRole: 'ptc' }, tz('entry.typeLabel', { label: tz('identity.roleKind', { role: tz('identity.roleKind', { role: "ptc", kind: tz('kind.logic') }), kind: tz('seatType.mode.manual') }) })],
  ];
  const originalFetch = globalThis.fetch;
  try {
    for (const [i, [data, expected]] of cases.entries()) {
      const sessionId = `session-type-${i}`;
      const harness = createHookHarness();
      current = harness;
      harness.beginRender();
      api.ApiPoolButton({ sessionId });
      const effects = activeEffects(harness);
      assert.equal(effects.length, 3, 'useLife 清理＋订阅＋拉取（新增标签不新增 effect）');
      const box = makeFetch({ 'pool.get': { useSystem: true, configureTeam: false, configureTask: false, apis: [], updatedAt: 1 }, 'identity.current': data });
      globalThis.fetch = box.fetchImpl;
      effects[1]();
      effects[2]();
      await flush();
      current = harness;
      harness.beginRender();
      const tree = api.ApiPoolButton({ sessionId });
      const node = findNode(tree, (n) => n.p?.['data-dsh-api-master'] === 'identity-type');
      assert.ok(node, '类型标签必须渲染在入口旁');
      assert.equal(texts(node).join(''), expected);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(typeof api.identityTypeLabel, 'function');
  assert.equal(api.identityTypeLabel({ unknown: true }), tz('identity.unset'));
});

test('类型标签：只有真拿不到 sessionId 才显示「未判定」（标签不可点、不发请求）；identity.current 调用失败 → 未判定', async () => {
  // ① 没有 sessionId：不发任何请求，标签「未判定」且不是按钮
  const harness = createHookHarness();
  current = harness;
  harness.beginRender();
  api.ApiPoolButton({ sessionId: undefined });
  const effects = activeEffects(harness);
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => { calls.push(JSON.parse(init.body).method); return { json: async () => ({ ok: true, data: {} }) }; };
  try { effects[1](); effects[2](); await flush(); } finally { globalThis.fetch = originalFetch; }
  assert.deepEqual(calls, [], '没有会话 id 不发请求');
  current = harness;
  harness.beginRender();
  const tree = api.ApiPoolButton({ sessionId: undefined });
  assert.equal(findNode(tree, (n) => n.p?.['data-dsh-api-master'] === 'identity-type-button'), undefined, '没有会话 → 标签不可点');
  assert.equal(texts(findNode(tree, (n) => n.p?.['data-dsh-api-master'] === 'identity-type')).join(''), tz('entry.typeLabel', { label: tz('identity.unknown') }), '真拿不到 sessionId → 未判定');
  // ② identity.current 调用失败（旧版服务端没有该方法／传输异常）＝真拿不到结论 → 未判定
  const harness2 = createHookHarness();
  current = harness2;
  harness2.beginRender();
  api.ApiPoolButton({ sessionId: 'session-type-nofail' });
  const effects2 = activeEffects(harness2);
  globalThis.fetch = async (url, init) => {
	const method = JSON.parse(init.body).method;
	return { json: async () => (method === 'identity.current' ? { ok: false, error: 'unknown method' } : { ok: true, data: { useSystem: true, configureTeam: false, configureTask: false, apis: [], updatedAt: 1 } }) };
  };
  try { effects2[1](); effects2[2](); await flush(); } finally { globalThis.fetch = originalFetch; }
  current = harness2;
  harness2.beginRender();
  const tree2 = api.ApiPoolButton({ sessionId: 'session-type-nofail' });
  assert.equal(texts(findNode(tree2, (n) => n.p?.['data-dsh-api-master'] === 'identity-type')).join(''), tz('entry.typeLabel', { label: tz('identity.unknown') }), '调用失败 → 未判定');
  assert.ok(findNode(tree2, (n) => n.p?.['data-dsh-api-master'] === 'identity-type-button'), '会话在 → 标签仍可点（点开面板会显示错误）');
});

test('类型标签（角色名）：identityTypeLabel 纯函数——角色名优先 identityKey、缺席回落 agentPreset；去首尾空白；空白/非字符串视为无；拿不到角色名只显示归类；unknown → 点此设定；缺 taskKind／未知 kind → 未判定', () => {
  const label = api.identityTypeLabel;
  assert.equal(typeof label, 'function');
  // 角色名优先 identityKey（路由查映射表用的同一身份标识），即使 agentPreset 同时在场且不同
  assert.equal(label({ unknown: false, identityKey: 'expert-team-backend', taskKind: 'normal', source: 'role-name', agentPreset: 'standard' }), tz('identity.roleKind', { role: "expert-team-backend", kind: tz('kind.normal') }));
  assert.equal(label({ unknown: false, identityKey: 'expert-team-architect', taskKind: 'logic', source: 'payload-mark', agentPreset: 'standard' }), tz('identity.roleKind', { role: "expert-team-architect", kind: tz('kind.logic') }));
  // identityKey 缺席/空白/非字符串 → 回落 agentPreset（去首尾空白）
  assert.equal(label({ taskKind: 'logic', agentPreset: 'expert-team-architect' }), tz('identity.roleKind', { role: "expert-team-architect", kind: tz('kind.logic') }));
  assert.equal(label({ taskKind: 'logic', identityKey: null, agentPreset: 'ptc' }), tz('identity.roleKind', { role: "ptc", kind: tz('kind.logic') }));
  assert.equal(label({ taskKind: 'logic', identityKey: '   ', agentPreset: ' ptc ' }), tz('identity.roleKind', { role: "ptc", kind: tz('kind.logic') }));
  assert.equal(label({ taskKind: 'multimodal', identityKey: 123, agentPreset: ' vision ' }), tz('identity.roleKind', { role: "vision", kind: tz('kind.multimodal') }));
  // 只有 identityKey
  assert.equal(label({ taskKind: 'logic', identityKey: 'expert-team-reviewer' }), tz('identity.roleKind', { role: "expert-team-reviewer", kind: tz('kind.logic') }));
  // 都没有 → 只显示归类（三类各自的原中文）
  assert.equal(label({ taskKind: 'logic' }), tz('kind.logic'));
  assert.equal(label({ taskKind: 'normal' }), tz('kind.normal'));
  assert.equal(label({ taskKind: 'multimodal' }), tz('kind.multimodal'));
  assert.equal(label({ taskKind: 'normal', identityKey: '', agentPreset: null }), tz('kind.normal'));
  assert.equal(label({ taskKind: 'normal', identityKey: 7, agentPreset: {} }), tz('kind.normal'));
  // unknown → 点此设定（邀请去设定）；不猜：缺 taskKind、未知 kind、原型上的键名 → 未判定（即便带角色名）
  assert.equal(label({ unknown: true, taskKind: 'logic', identityKey: 'ptc', agentPreset: 'ptc' }), tz('identity.unset'));
  assert.equal(label({ identityKey: 'ptc', agentPreset: 'ptc' }), tz('identity.unknown'));
  assert.equal(label({ taskKind: 'nope', identityKey: 'ptc' }), tz('identity.unknown'));
  assert.equal(label({ taskKind: 'constructor', identityKey: 'ptc' }), tz('identity.unknown'));
  assert.equal(label({ taskKind: 'toString' }), tz('identity.unknown'));
  assert.equal(label({ taskKind: '' }), tz('identity.unknown'));
  assert.equal(label({ taskKind: 123 }), tz('identity.unknown'));
  assert.equal(label({}), tz('identity.unknown'));
  assert.equal(label(null), tz('identity.unknown'));
  assert.equal(label(undefined), tz('identity.unknown'));
  assert.equal(label('logic'), tz('identity.unknown'));
  assert.equal(label([]), tz('identity.unknown'));
  // 角色名与归类之间＝一个空格＋中点（U+00B7）＋一个空格
  assert.equal(label({ taskKind: 'logic', agentPreset: 'ptc' }), `ptc${String.fromCharCode(0x20, 0xb7, 0x20)}${tz('kind.logic')}`);
});

test('类型标签与路由同源：映射由用户设（ptc→logic）经路由同一判定函数得 logic，按 identity.current 返回形状喂给标签 →「ptc · 逻辑型」；没设映射 → 普通；预设名缺失 → 普通且标签不出错；预设查无的兜底（unknown-fallback）→ 逻辑型，标签照常显示', async () => {
  const { taskKindOf, resolveTaskKindOf, UNKNOWN_TASK_KIND } = await import('../lib/adapter/api-pool.mjs');
  const { createPresetTaskMapStore } = await import('../lib/model-pool.mjs');
  // 插件不预设任何映射：测试自己写入（模拟用户在面板设过）
  const dir = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'api-master-client-ptc-'));
  try {
    const store = createPresetTaskMapStore({ statePath: path.join(dir, 'user-preset.json') });
    assert.deepEqual(store.get(), {}, '新装用户：映射为空（无内置表）');
    await store.set({ ptc: 'logic', minimal: 'normal' });
    const map = store.get();
    assert.equal(map.ptc, 'logic', '用户设过的 ptc→logic 从缓存读到');
    const plain = { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] };
    const dataOf = (preset, extra = {}) => {
      const { taskKind } = resolveTaskKindOf({ payload: plain, identityKey: preset, identityKind: 'subagent', presetTaskMap: map, ...extra });
      return { unknown: false, identityKey: preset, taskKind, source: 'preset', agentPreset: preset, taskKindSource: extra.presetUnregistered ? 'unknown-fallback' : 'default' };
    };
    assert.equal(dataOf('ptc').taskKind, 'logic', '路由对 ptc 会话判定的任务类型＝逻辑型');
    assert.equal(api.identityTypeLabel(dataOf('ptc')), tz('identity.roleKind', { role: "ptc", kind: tz('kind.logic') }));
    // ① 预设在、没设映射 → 普通（常态）
    assert.equal(dataOf('standard').taskKind, 'normal', '① 没设映射 → 普通');
    assert.equal(api.identityTypeLabel(dataOf('standard')), tz('identity.roleKind', { role: "standard", kind: tz('kind.normal') }));
    // ② 预设名缺失 → 普通；标签是合法非空串、不抛
    for (const emptyPreset of [null, undefined, '']) {
      const d = dataOf(emptyPreset);
      assert.equal(d.taskKind, 'normal', '② 预设名 ' + JSON.stringify(emptyPreset) + ' → 普通（不兜底）');
      const label = api.identityTypeLabel(d);
      assert.equal(typeof label, 'string', '标签是字符串');
      assert.ok(label.length > 0, '标签非空：' + label);
    }
    // ③ 预设在系统查无 → 逻辑型兜底；标签显示「逻辑型」（兜底对用户可见，不是静默）
    assert.equal(UNKNOWN_TASK_KIND, 'logic', '兜底常量');
    const fb = dataOf('ghost-preset', { presetUnregistered: true });
    assert.equal(fb.taskKind, 'logic', '③ 查无预设 → 逻辑型兜底');
    assert.equal(api.identityTypeLabel(fb), tz('identity.roleKind', { role: "ghost-preset", kind: tz('kind.logic') }), '③ 标签显示逻辑型');
    // 用户映射优先于兜底
    assert.equal(resolveTaskKindOf({ payload: plain, identityKey: 'ghost-preset', identityKind: 'subagent', presetTaskMap: { 'ghost-preset': 'normal' }, presetUnregistered: true }).taskKind, 'normal', '查无但用户设了映射 → 按用户映射');
    // 带图越过兜底
    const img = { messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] }] };
    assert.equal(resolveTaskKindOf({ payload: img, identityKey: 'ghost-preset', identityKind: 'subagent', presetTaskMap: map, presetUnregistered: true }).taskKind, 'multimodal', '带图请求不受兜底影响');
    // 旧签名 taskKindOf 不变：未命中 normal（路由之外的直接调用方行为不变）
    assert.equal(taskKindOf({ payload: plain, identityKey: 'standard', presetTaskMap: map }), 'normal');
  } finally { nodeFs.rmSync(dir, { recursive: true, force: true }); }
});

/* ---------- ⑥ 面板渲染与继承列 ---------- */

function renderDialogOnce(harness, sessionId = 'session-abcd1234', { open = true } = {}) {
  // open 是面板第 3 个 useState（索引 2）；默认渲染为打开态（open=false 时组件返回 null，不产生树）
  if (open === true) harness.cells[2] = { value: true };
  current = harness;
  harness.beginRender();
  return api.ApiPoolDialog({ sessionId });
}

/** 把面板 state 直接摆到「已解锁＋两行数据」形态（cells 索引见组件 hook 序）。
 *  粒度改 API：rows 行键 name=`provider::model`；尾部追加 groups(12)＝旧 provider 级行。
 *  QA B10/SG-a11y：尾部追加焦点设施 useRef dialogRef(15)/returnFocus(16)＋焦点管理 useEffect(17，
 *  依赖 [open])——新增 hook 一律追加在尾部以保既有索引。
 *  席位定位的尾部三 hook（presetCandidates/seatRoles/seatRolesDraft）已按约定移除——API 池面板恢复原样，hook 序尾部止于 catalogVersionRef(20)。 */
function dialogCells(harness) {
  return {
    life: 0, open: 2, loading: 3, error: 4, useSystem: 5, configureTeam: 6, configureTask: 7, rows: 8, busy: 9, toast: 10,
    globalNormal: 11, groups: 12,
    dialogRef: 15, returnFocus: 16, // 焦点管理（照 ModelPoolDialog 同形态）：useRef ×2，焦点 effect 为 effects[3]
    runtimeProviders: 19, // 刷新模型清单时重拉的 providers（保存滤 stale 键依据）；hook 序追加在组件末尾
	catalogVersionRef: 20 // 模型库跟随：上次见过的 config.version（useRef，尾部追加保索引）
  };
}

test('面板渲染：portal 到 body 的独立浮层（mask＋dialog）；标题含「本对话 API 权限」＋会话 id 尾 4 位；useSystem 开关默认勾选；灰显容器生效', () => {
  const harness = createHookHarness();
  const tree = renderDialogOnce(harness, 'session-abcd1234');
  assert.equal(typeName(tree.t), 'Portal', '面板必须经 createPortal 渲染为独立浮层');
  const mask = findNode(tree, (n) => n.p?.['data-dsh-api-master'] === 'mask');
  const dialog = findNode(tree, (n) => n.p?.['data-dsh-api-master'] === 'dialog');
  assert.ok(mask, '找不到半透明遮罩');
  assert.equal(mask.p.style.position, 'fixed', '遮罩 fixed 铺满视口');
  assert.ok(dialog, '找不到面板容器');
  has(dialog.p['aria-label'], tz('perm.title', { tail: "1234" }), '标题＝标题＋尾部 4 位');
  assert.equal(dialog.p.style.width, 'min(720px, 94vw)', '面板定宽（560px 上限）');
  assert.equal(dialog.p.style.minWidth, '560px', '面板最小宽度 560px（选项卡布局加宽）');
  const closeButton = findNode(tree, (n) => typeName(n.t) === 'button' && n.p?.['aria-label'] === tz('common.close'));
  assert.ok(closeButton, '缺少关闭按钮');
  assert.equal(typeof closeButton.p.onClick, 'function');
  const useSystemSwitch = findNode(tree, (n) => typeName(n.t) === 'Switch' && n.p.label === tz('perm.useSystem'));
  assert.ok(useSystemSwitch, '找不到使用系统值开关');
  assert.equal(useSystemSwitch.p.checked, true, '默认勾选');
  const body = findNode(tree, (n) => n.p?.['data-dsh-api-master'] === 'body');
  assert.ok(body, '找不到面板主体容器');
  assert.equal(body.p.style, undefined, '继承态（useSystem=true）下不再灰显整表：三列勾选可见为继承结果（约定）');  assert.equal(body.p.style?.pointerEvents, undefined, '继承态不禁用点击：改任一列即脱离继承');
});

test('面板副标题（缺陷 A）：生效口径按真实行为写「保存后对新请求生效」，不再写「只落存储、不改变实际请求路由（第一阶段）」', () => {
  // 事实来源：lib/adapter/hook-core.mjs 会话池段——每次队列维护现读会话池，候选＝任务池∩会话池∩开关（起 API 粒度）。
  // 回归捕捉点：副标题改回旧文案 → 下方 doesNotMatch 红；删掉生效口径句 → match 红。
  const harness = createHookHarness();
  const tree = renderDialogOnce(harness, 'session-abcd1234');
  const subtitle = findNode(tree, (n) => n.t === 'div' && texts(n).some((s) => s.startsWith(tz('perm.subtitle'))));
  assert.ok(subtitle, '找不到副标题（「控制本对话可用的 API…」）');
  const text = texts(subtitle).join('');
  has(text, tz('perm.subtitle'), '副标题写明保存即对新请求生效');
  assert.doesNotMatch(text, /只落存储|不改变实际请求路由|第一阶段|仅存储|后续迭代/, '副标题不含过时的「只存储不路由」提示');
});

test('面板渲染：两个选项行（团队席/任务席 单独配置，默认不勾）＋表头三列＋行高 32px', () => {
  const harness = createHookHarness();
  const tree = renderDialogOnce(harness);
  const teamOption = findNode(tree, (n) => typeName(n.t) === 'Checkbox' && n.p.label === tz('perm.configureTeam'));
  const taskOption = findNode(tree, (n) => typeName(n.t) === 'Checkbox' && n.p.label === tz('perm.configureTask'));
  assert.ok(teamOption, '找不到团队席选项行');
  assert.ok(taskOption, '找不到任务席选项行');
  assert.equal(teamOption.p.checked, false, '默认不勾');
  assert.equal(taskOption.p.checked, false);
  const allTexts = texts(tree).join(' ');
  for (const head of [tz('perm.colName'), tz('seat.main'), tz('seat.team'), tz('seat.task')]) {
    assert.match(allTexts, new RegExp(head), `表头应含 ${head}`);
  }
  const head = findNode(tree, (n) => n.p?.style?.height === '32px' && n.p?.style?.borderBottom?.includes('rgba(127,127,127,0.28)'));
  assert.ok(head, '表头行高 32px');
  const rowStyle = findNode(tree, (n) => n.p?.style?.height === '32px' && n.p?.style?.borderBottom?.includes('rgba(127,127,127,0.18)'));
  assert.ok(rowStyle || allTexts.includes(tz('perm.empty')), '数据行 32px（空态时显示凭据空态文案）');
});

test('继承列：席位不勾单独配置 → 对应列 Checkbox 灰显且镜像 main 勾选（只读）', () => {
  const harness = createHookHarness();
  const index = dialogCells(harness);
  harness.cells[index.useSystem] = { value: false }; // 解锁
  harness.cells[index.rows] = { value: [
    { name: 'p1::m1', label: 'P One · m1', provider: 'p1', providerLabel: 'P One', model: 'm1', main: true, team: false, task: false, stale: false },
    { name: 'p2::m2', label: 'P Two · m2', provider: 'p2', providerLabel: 'P Two', model: 'm2', main: false, team: false, task: false, stale: false }
  ] };
  const tree = renderDialogOnce(harness);
  // p1·m1 团队席列：镜像 main=true、disabled（configureTeam=false）
  const p1Team = findNode(tree, (n) => typeName(n.t) === 'Checkbox' && n.p.title === tz('identity.roleKind', { role: "P One", kind: tz('perm.colTitle', { name: "m1", seat: tz('seat.team') }) }));
  const p1Task = findNode(tree, (n) => typeName(n.t) === 'Checkbox' && n.p.title === tz('identity.roleKind', { role: "P One", kind: tz('perm.colTitle', { name: "m1", seat: tz('seat.task') }) }));
  assert.ok(p1Team, '找不到 p1·m1 团队席列');
  assert.equal(p1Team.p.label, '', '表格勾选框的 label 必须为空串（否则长文本撑破 72px 列）');
  assert.equal(p1Team.p.title, tz('identity.roleKind', { role: "P One", kind: tz('perm.colTitle', { name: "m1", seat: tz('seat.team') }) }), '语义放 title（悬停提示/可访问性兜底）');
  assert.equal(p1Team.p.checked, true, '镜像：main 勾 → 团队席显示勾');
  assert.equal(p1Team.p.disabled, true, '未单独配置 → 只读灰显');
  assert.equal(p1Task.p.checked, true);
  assert.equal(p1Task.p.disabled, true);
  // p2：main 不勾 → 镜像列也不勾
  const p2Team = findNode(tree, (n) => typeName(n.t) === 'Checkbox' && n.p.title === tz('identity.roleKind', { role: "P Two", kind: tz('perm.colTitle', { name: "m2", seat: tz('seat.team') }) }));
  assert.equal(p2Team.p.checked, false, '镜像：main 不勾 → 团队席不勾');
  // 灰显容器已解除（解锁态容器无 style 或不含灰显样式）
  const body = findNode(tree, (n) => n.p?.['data-dsh-api-master'] === 'body');
  assert.ok(!body.p.style || body.p.style.opacity !== '0.45', '解锁后不再灰显');
});

test('继承列：勾选「单独配置」后对应列可独立编辑（disabled=false，值不再镜像）', () => {
  const harness = createHookHarness();
  const index = dialogCells(harness);
  harness.cells[index.useSystem] = { value: false };
  harness.cells[index.configureTeam] = { value: true }; // 团队席单独配置
  harness.cells[index.rows] = { value: [
    { name: 'p1::m1', label: 'P One · m1', provider: 'p1', providerLabel: 'P One', model: 'm1', main: true, team: false, task: false, stale: false }
  ] };
  const tree = renderDialogOnce(harness);
  const p1Team = findNode(tree, (n) => typeName(n.t) === 'Checkbox' && n.p.title === tz('identity.roleKind', { role: "P One", kind: tz('perm.colTitle', { name: "m1", seat: tz('seat.team') }) }));
  assert.equal(p1Team.p.disabled, false, '勾选单独配置 → 可编辑');
  assert.equal(p1Team.p.checked, false, '独立值（team=false，不镜像 main=true）');
  const p1Task = findNode(tree, (n) => typeName(n.t) === 'Checkbox' && n.p.title === tz('identity.roleKind', { role: "P One", kind: tz('perm.colTitle', { name: "m1", seat: tz('seat.task') }) }));
  assert.equal(p1Task.p.disabled, true, '任务席仍未单独配置 → 灰显镜像');
});

/* ---------- ⑦ 打开面板拉数据（effect 链） ---------- */

test('打开面板：surface.setOpen(true) → portal 浮层出现；拉取 effect 发 pool.get＋providers.list 并初始化编辑态', async () => {
  const harness = createHookHarness();
  renderDialogOnce(harness, 'session-abcd1234', { open: false });
  const effects = activeEffects(harness);
  assert.equal(effects.length, 5, 'useLife＋订阅＋拉取＋焦点管理＋refresh 五个 effect');
  const surface = api.surfaceFor('session-abcd1234');
  const originalFetch = globalThis.fetch;
  const fetchBox = makeFetch({
    'pool.get': { useSystem: false, configureTeam: false, configureTask: false, apis: [{ name: 'P One · m1', main: 'p1::m1', team: '', task: '' }], updatedAt: 1 },
    'providers.list': [{ id: 'p1', name: 'P One', active: true, configurable: false, models: [{ id: 'm1' }] }]
  });
  globalThis.fetch = fetchBox.fetchImpl;
  try {
    effects[1](); // 订阅
    surface.setOpen(true); // open listener（订阅登记的 setOpen）置 open
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  const index = dialogCells(harness);
  assert.equal(harness.cells[index.open].value, true, 'open 状态翻 true');
  const opened = renderDialogOnce(harness, 'session-abcd1234');
  assert.ok(findNode(opened, (n) => n.p?.['data-dsh-api-master'] === 'dialog'), '打开态渲染独立浮层 dialog');

  // open=true 渲染登记的拉取 effect（第 3 个）再执行
  const effectsAfterOpen = activeEffects(harness);
  globalThis.fetch = fetchBox.fetchImpl;
  try {
    effectsAfterOpen[2]();
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(fetchBox.calls.map((c) => c.method), ['pool.get', 'providers.list', 'modelPool.get'], '面板打开拉三法（约定「api池恢复之前的设计」：席位类型相关拉取已移到类型面板）');
  assert.equal(fetchBox.calls[0].init.body, '{"method":"pool.get","params":{"sessionId":"session-abcd1234"}}');
  const loaded = renderDialogOnce(harness, 'session-abcd1234');
  const p1Main = findNode(loaded, (n) => typeName(n.t) === 'Checkbox' && n.p.title === tz('identity.roleKind', { role: "P One", kind: tz('perm.colTitle', { name: "m1", seat: tz('seat.main') }) }));
  assert.ok(p1Main, 'providers.models 的 API 行已建（行名＝provider · model）');
  assert.equal(p1Main.p.label, '', '表格勾选框的 label 为空串（长文本不外溢）');
  assert.equal(p1Main.p.checked, true, '存储槽位勾选态已初始化（main=p1::m1 非空，按行值命中行键）');
  const body = findNode(loaded, (n) => n.p?.['data-dsh-api-master'] === 'body');
  assert.ok(!body.p.style || body.p.style.opacity !== '0.45', '存储槽位 useSystem=false → 面板解锁');
});

/* ---------- ⑧ 保存体契约（勾=name、不勾=空串） ---------- */

test('保存：点「保存」→ pool.set body 的逐 API 行勾=provider::model 键、name=显示标签、不勾=空串；未触碰旧行原样保留；成功后 toast', async () => {
  const harness = createHookHarness();
  const index = dialogCells(harness);
  harness.cells[index.useSystem] = { value: false };
  harness.cells[index.configureTeam] = { value: true };
  harness.cells[index.rows] = { value: [
    { name: 'p1::m1', label: 'P One · m1', provider: 'p1', providerLabel: 'P One', model: 'm1', main: true, team: false, task: false, stale: false },
    { name: 'p2::m2', label: 'P Two · m2', provider: 'p2', providerLabel: 'P Two', model: 'm2', main: false, team: false, task: false, stale: false }
  ] };
  harness.cells[index.groups] = { value: [
    { provider: 'p-legacy', main: true, team: false, task: false, touched: false, stale: false }
  ] };
  const tree = renderDialogOnce(harness);
  const saveButton = findNode(tree, (n) => typeName(n.t) === 'Button' && texts(n).join('') === tz('common.save'));
  const resetButton = findNode(tree, (n) => typeName(n.t) === 'Button' && texts(n).join('') === tz('perm.reset'));
  const cancelButton = findNode(tree, (n) => typeName(n.t) === 'Button' && texts(n).join('') === tz('common.cancel'));
  assert.ok(saveButton && resetButton && cancelButton, '底部三键齐全');
  assert.equal(saveButton.p.variant, 'primary');

  const fetchBox = makeFetch({ 'pool.set': { saved: true, sessionId: 'session-abcd1234', updatedAt: 123 } });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchBox.fetchImpl;
  try {
    saveButton.p.onClick();
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(fetchBox.calls.length, 1);
  assert.equal(fetchBox.calls[0].url, '/api/api-master/api');
  const params = fetchBox.calls[0].params;
  assert.equal(params.sessionId, 'session-abcd1234');
  assert.deepEqual(params.pool.useSystem, false);
  assert.deepEqual(params.pool.configureTeam, true);
  assert.deepEqual(params.pool.apis, [
    { name: 'p-legacy', main: 'p-legacy', team: '', task: '' },
    { name: 'P One · m1', main: 'p1::m1', team: '', task: '' },
    { name: 'P Two · m2', main: '', team: '', task: '' }
  ], '逐 API 行勾=provider::model 键、name=显示标签、不勾=空串；未触碰旧 provider 级行原样保留');
  const afterSave = renderDialogOnce(harness);
  const toast = findNode(afterSave, (n) => n.p?.['data-dsh-api-master'] === 'toast');
  assert.ok(toast, '保存成功面板内 toast');
  assert.ok(texts(toast).join(' ').startsWith(tz('perm.save.done', { time: new Date(123).toLocaleTimeString() })), 'toast 以「已保存（时刻）」开头');
  // 缺陷 A：toast 不再写「当前仅存储，路由接入为后续迭代」（会话池自 起参与请求过滤，hook-core.mjs 会话池段）
  const toastText = texts(toast).join(' ');
  has(toastText, tz('perm.save.done', { time: new Date(123).toLocaleTimeString() }), 'toast 生效口径与真实行为一致');
  assert.doesNotMatch(toastText, /仅存储|路由接入|后续迭代|不改变实际/, 'toast 不含过时的「只存储不路由」提示');
  await new Promise((resolve) => setTimeout(resolve, 6100)); // 等 toast 定时器走完，避免悬挂 timer
});

test('重置为默认：调 pool.clear，成功后编辑态回默认且徽标熄灭', async () => {
  const harness = createHookHarness();
  const index = dialogCells(harness);
  harness.cells[index.useSystem] = { value: false };
  harness.cells[index.configureTeam] = { value: true };
  harness.cells[index.rows] = { value: [
    { name: 'p1', label: 'P One', main: true, team: false, task: false, stale: false }
  ] };
  const surface = api.surfaceFor('session-abcd1234');
  surface.setBadge(true);
  const tree = renderDialogOnce(harness);
  const resetButton = findNode(tree, (n) => typeName(n.t) === 'Button' && texts(n).join('') === tz('perm.reset'));
  const fetchBox = makeFetch({ 'pool.clear': { cleared: true, sessionId: 'session-abcd1234', existed: true } });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchBox.fetchImpl;
  try {
    resetButton.p.onClick();
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(fetchBox.calls.map((c) => c.method).join(','), 'pool.clear');
  const after = renderDialogOnce(harness);
  assert.equal(harness.cells[index.useSystem].value, true, '重置后回默认勾选系统值');
  const body = findNode(after, (n) => n.p?.['data-dsh-api-master'] === 'body');
  assert.equal(body.p.style, undefined, '重置后回继承态：不再灰显整表，三列勾选为继承结果（约定）');
  assert.equal(surface.badge, false, '徽标熄灭');
});

/* ---------- ⑥b 当前席位类型面板（约定：类型标签可点，点开独立面板，只管当前席位） ---------- */

/** 当前席位类型面板（SeatTypeDialog）的 cell 索引——组件 hook 序见 lib/client.js SeatTypeDialog 注释。
 *  测试替身里 useState/useRef 占 cell、useEffect 占同一条 cursor：life(0)｜open(2)｜loading(3)｜busy(4)｜error(5)｜toast(6)｜
 *  identity(7)｜candidates(8)｜draft(9)｜dialogRef(12)｜returnFocus(13)；effect：清理(1)｜订阅(10)｜拉取(11)｜焦点(14)。 */
function seatTypeCells() {
  return { life: 0, open: 2, loading: 3, busy: 4, error: 5, toast: 6, identity: 7, candidates: 8, draft: 9, dialogRef: 12, returnFocus: 13 };
}

/** 渲染类型面板一次（默认打开态：open 是第 2 个 cell）。 */
function renderSeatTypeOnce(harness, sessionId, { open = true } = {}) {
  if (open === true) harness.cells[2] = { value: true };
  current = harness;
  harness.beginRender();
  return api.SeatTypeDialog({ sessionId });
}

/** 模拟「点入口旁的类型标签 → 面板打开 → 拉取完成」：订阅 effect 收到 setSeatOpen(true)，打开态重渲染后跑拉取 effect。
 *  返回 { tree（拉取后的打开态树）, fetchBox, surface }。 */
async function openSeatType(harness, sessionId, dataByMethod) {
  renderSeatTypeOnce(harness, sessionId, { open: false });
  const surface = api.surfaceFor(sessionId);
  const fetchBox = makeFetch(dataByMethod);
  const originalFetch = globalThis.fetch;
  try {
    activeEffects(harness)[1](); // 订阅 effect
    surface.setSeatOpen(true); // 入口类型标签按钮点的就是它
    await flush();
    renderSeatTypeOnce(harness, sessionId); // 打开态重渲染：拉取 effect 以 open=true 重新登记
    globalThis.fetch = fetchBox.fetchImpl;
    activeEffects(harness)[2](); // 拉取 effect
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  return { tree: renderSeatTypeOnce(harness, sessionId), fetchBox, surface };
}
const buttonOf = (tree, label) => findNode(tree, (n) => typeName(n.t) === 'Button' && texts(n).join('') === label);
const seatTypePanel = (tree) => findNode(tree, (n) => n.p?.['data-dsh-api-master-panel'] === 'seat-type');
const seatTypeText = (tree) => texts(seatTypePanel(tree)).join(' ');

test('API 池面板恢复原样（约定「api池恢复之前的设计」）：面板里不再有「席位定位」卡片、打开只拉三法、保存只发 pool.set；initSeatRoleDraft 已删', async () => {
  const harness = createHookHarness();
  const tree = renderDialogOnce(harness, 'session-abcd1234');
  assert.equal(findNode(tree, (n) => n.p?.['data-dsh-api-master'] === 'seat-roles'), undefined, 'API 池面板里不再有席位定位卡片');
  assert.equal(findNode(tree, (n) => n.p?.['data-dsh-api-master'] === 'seat-role-input'), undefined, '不再有三席定位输入框');
  assert.doesNotMatch(texts(tree).join(' '), /席位定位/, 'API 池面板全文不含「席位定位」');
  assert.equal(api.initSeatRoleDraft, undefined, '三席草稿纯函数随卡片一起删除');
  // 回归约束：API 池面板的「保存」只发 pool.set，不再夹带 seatRole.set / identity.current
  const index = dialogCells(harness);
  harness.cells[index.useSystem] = { value: true };
  harness.cells[index.rows] = { value: [] };
  const saveButton = buttonOf(renderDialogOnce(harness, 'session-abcd1234'), tz('common.save'));
  const fetchBox = makeFetch({ 'pool.set': { saved: true, sessionId: 'session-abcd1234', updatedAt: 123 } });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchBox.fetchImpl;
  try { saveButton.p.onClick(); await flush(); } finally { globalThis.fetch = originalFetch; }
  assert.deepEqual(fetchBox.calls.map((c) => c.method), ['pool.set'], 'API 池面板保存链只发 pool.set');
  await new Promise((resolve) => setTimeout(resolve, 6100)); // 等 toast 定时器走完，避免悬挂 timer
});

test('类型标签可点：点类型标签按钮 → 只开类型面板（surface.setSeatOpen(true)），API 池面板的 open 不动；点「API 池」只开 API 池面板——两个面板 open 状态互不相干', () => {
  const harness = createHookHarness();
  const sessionId = 'session-seat-toggle';
  const surface = api.surfaceFor(sessionId);
  current = harness;
  harness.beginRender();
  const tree = api.ApiPoolButton({ sessionId });
  const poolButton = findNode(tree, (n) => typeName(n.t) === 'Button' && findNode(n, (m) => m.p?.['data-dsh-api-master'] === 'entry') !== undefined);
  const typeButton = findNode(tree, (n) => n.p?.['data-dsh-api-master'] === 'identity-type-button');
  assert.ok(poolButton && typeButton);
  typeButton.p.onClick();
  assert.equal(surface.seatOpen, true, '点类型标签 → 类型面板开');
  assert.equal(surface.open, false, 'API 池面板不随类型标签开（约定「两个面板还是分开」）');
  surface.setSeatOpen(false);
  poolButton.p.onClick();
  assert.equal(surface.open, true, '点「API 池」→ 只开 API 池面板');
  assert.equal(surface.seatOpen, false, '类型面板不随 API 池按钮开');
});

test('类型面板：打开拉 identity.current＋presets.list；主对话会话只显示当前席位（不出现团队席/任务席）；当前判定行标自动；输入框空、候选挂 datalist', async () => {
  const harness = createHookHarness();
  const { tree, fetchBox, surface } = await openSeatType(harness, 'session-seat-aaaa', {
    'identity.current': { unknown: false, identityKind: 'lead', identityKey: 'ptc', taskKind: 'logic', source: 'preset', agentPreset: 'ptc', override: false, setting: 'auto', overrideRole: null },
    'presets.list': { source: 'host', presets: ['standard', 'ptc', 'minimal'] }
  });
  assert.deepEqual(fetchBox.calls.map((c) => c.method).sort(), ['identity.current', 'presets.list'], '类型面板打开只拉这两法（不拉 seatRole.get——面板不列其它席位）');
  assert.equal(typeName(tree.t), 'Portal', '类型面板是独立浮层（独立注册的组件）');
  const panel = seatTypePanel(tree);
  assert.ok(panel, '找不到类型面板容器');
  has(panel.p['aria-label'], tz('seatType.title', { tail: "aaaa" }), '标题＝当前席位类型＋会话 id 尾 4 位');
  const all = seatTypeText(tree);
  has(all, tz('seatType.currentSeat', { seat: tz('seat.main') }), 'lead → 当前席位＝主对话');
  assert.doesNotMatch(all, new RegExp([tz('seat.team'), tz('seat.task')].map(esc).join('|')), '只管当前席位：面板不出现其它席位的字样');
  has(all, tz('seatType.currentVerdict', { verdict: tz('seatType.verdictLine', { core: tz('identity.roleKind', { role: "ptc", kind: tz('kind.logic') }), mode: tz('seatType.mode.auto') }) }), '顶部＝当前判定（角色名 · 归类），自动');
  assert.equal(findNode(panel, (n) => n.p?.['data-dsh-api-master'] === 'seat-type-verdict').p['data-manual'], 'false');
  assert.equal(findNode(panel, (n) => n.p?.['data-dsh-api-master'] === 'seat-type-seat').p['data-seat'], 'main');
  const input = findNode(panel, (n) => n.p?.['data-dsh-api-master'] === 'seat-type-input');
  assert.equal(input.p.value, '', '自动判定 → 输入框空（占位「自动」）');
  assert.equal(input.p.placeholder, tz('seatType.mode.auto'));
  assert.equal(input.p.disabled, false);
  assert.equal(input.p.list, 'dsh-api-master-seat-type-candidates', '候选可用时挂 datalist（可选可手输）');
  assert.deepEqual(findNode(panel, (n) => n.t === 'datalist').c.map((o) => o.p.value), ['standard', 'ptc', 'minimal'], '候选＝presets.list');
  assert.equal(texts(findNode(panel, (n) => n.p?.['data-dsh-api-master'] === 'seat-type-tag')).join(''), tz('seatType.mode.auto'));
  assert.ok(buttonOf(panel, tz('common.save')) && buttonOf(panel, tz('seatType.clear')) && buttonOf(panel, tz('common.close')), '保存／清空／关闭三键齐全');
  assert.equal(buttonOf(panel, tz('common.save')).p.disabled, true, '输入为空时「保存」不可点（空值走「清空」）');
  assert.equal(buttonOf(panel, tz('seatType.clear')).p.disabled, false);
  assert.equal(surface.identityType, tz('identity.roleKind', { role: "ptc", kind: tz('kind.logic') }), '打开面板用同一份数据刷新入口标签');
});

test('类型面板：当前席位已有手选类型时，输入框回填手选值并标「手动」，当前判定行标（手动）', async () => {
  const harness = createHookHarness();
  const { tree, surface } = await openSeatType(harness, 'session-seat-manual', {
    'identity.current': { unknown: false, identityKind: 'subagent', identityKey: 'ptc', taskKind: 'logic', source: 'seat-override', agentPreset: 'standard', override: true, setting: 'manual', overrideRole: 'ptc' },
    'presets.list': { source: 'unavailable', presets: [] }
  });
  const panel = seatTypePanel(tree);
  has(seatTypeText(tree), tz('seatType.currentSeat', { seat: tz('seat.task') }), 'subagent → 当前席位＝任务席');
  assert.match(seatTypeText(tree), new RegExp(esc(tz('seatType.currentVerdict', { verdict: tz('seatType.verdictLine', { core: tz('identity.roleKind', { role: "ptc", kind: tz('kind.logic') }), mode: tz('seatType.mode.manual') }) }))));
  assert.equal(findNode(panel, (n) => n.p?.['data-dsh-api-master'] === 'seat-type-verdict').p['data-manual'], 'true');
  assert.equal(findNode(panel, (n) => n.p?.['data-dsh-api-master'] === 'seat-type-input').p.value, 'ptc', '输入框回填手选类型');
  assert.equal(texts(findNode(panel, (n) => n.p?.['data-dsh-api-master'] === 'seat-type-tag')).join(''), tz('seatType.mode.manual'));
  assert.equal(findNode(panel, (n) => n.t === 'datalist'), undefined, '候选不可用时不挂 datalist（仍可自由输入）');
  assert.equal(surface.identityType, tz('identity.roleKind', { role: tz('identity.roleKind', { role: "ptc", kind: tz('kind.logic') }), kind: tz('seatType.mode.manual') }));
});

test('类型面板保存：seatRole.set({ sessionId, seat, role }) → 拉 identity.current 刷新 → 面板「当前判定」与入口标签立刻显示手选类型（手选优先）；清空发 role:"" → 恢复自动', async () => {
  const sessionId = 'session-seat-team1';
  const auto = { unknown: false, identityKind: 'teammate', identityKey: 'expert-team-backend', taskKind: 'normal', source: 'role-name', agentPreset: 'standard', override: false, setting: 'auto', overrideRole: null };
  // 手选后服务端返回：overrideRole 是用户设的类型；identityKey 仍给一个不同的值，用来证明标签取的是手选的（手选优先）
  const manual = { unknown: false, identityKind: 'teammate', identityKey: 'standard', taskKind: 'normal', source: 'seat-override', agentPreset: 'standard', override: true, setting: 'manual', overrideRole: 'my-role' };
  const presets = { source: 'unavailable', presets: [] };
  const harness = createHookHarness();
  const { tree, surface } = await openSeatType(harness, sessionId, { 'identity.current': auto, 'presets.list': presets });
  has(seatTypeText(tree), tz('seatType.currentSeat', { seat: tz('seat.team') }), 'teammate → 当前席位＝团队席');
  // 输入手选类型 → 标签翻「手动」→ 保存可点
  findNode(seatTypePanel(tree), (n) => n.p?.['data-dsh-api-master'] === 'seat-type-input').p.onChange({ target: { value: '  my-role  ' } });
  const typed = renderSeatTypeOnce(harness, sessionId);
  assert.equal(texts(findNode(seatTypePanel(typed), (n) => n.p?.['data-dsh-api-master'] === 'seat-type-tag')).join(''), tz('seatType.mode.manual'), '输入非空 → 手动');
  const saveButton = buttonOf(seatTypePanel(typed), tz('common.save'));
  assert.equal(saveButton.p.disabled, false);
  const fetchBox = makeFetch({ 'seatRole.set': { saved: true }, 'identity.current': manual, 'presets.list': presets });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchBox.fetchImpl;
  try { saveButton.p.onClick(); await flush(); } finally { globalThis.fetch = originalFetch; }
  assert.deepEqual(fetchBox.calls.map((c) => c.method), ['seatRole.set', 'identity.current'], '保存链：seatRole.set → identity.current 刷新');
  assert.deepEqual(fetchBox.calls[0].params, { sessionId, seat: 'team', role: 'my-role' }, 'seat＝当前席位（teammate→team）；role 去首尾空白');
  assert.equal(surface.identityType, tz('identity.roleKind', { role: tz('identity.roleKind', { role: "my-role", kind: tz('kind.normal') }), kind: tz('seatType.mode.manual') }), '入口标签立刻显示手选类型（取 overrideRole，不取 identityKey）');
  const saved = renderSeatTypeOnce(harness, sessionId);
  has(seatTypeText(saved), tz('seatType.currentVerdict', { verdict: tz('seatType.verdictLine', { core: tz('identity.roleKind', { role: "my-role", kind: tz('kind.normal') }), mode: tz('seatType.mode.manual') }) }), '面板当前判定同步');
  assert.equal(findNode(seatTypePanel(saved), (n) => n.p?.['data-dsh-api-master'] === 'seat-type-input').p.value, 'my-role');
  assert.match(texts(findNode(seatTypePanel(saved), (n) => n.p?.['data-dsh-api-master'] === 'toast')).join(''), new RegExp(esc(tz('seatType.saved', { kind: "my-role" }))));
  // 清空＝恢复自动
  const fetchBox2 = makeFetch({ 'seatRole.set': { saved: true }, 'identity.current': auto, 'presets.list': presets });
  globalThis.fetch = fetchBox2.fetchImpl;
  try { buttonOf(seatTypePanel(saved), tz('seatType.clear')).p.onClick(); await flush(); } finally { globalThis.fetch = originalFetch; }
  assert.deepEqual(fetchBox2.calls.map((c) => c.method), ['seatRole.set', 'identity.current']);
  assert.deepEqual(fetchBox2.calls[0].params, { sessionId, seat: 'team', role: '' }, '清空＝role 空串（服务端语义：清除覆盖回自动）');
  assert.equal(surface.identityType, tz('identity.roleKind', { role: "expert-team-backend", kind: tz('kind.normal') }), '清空后入口标签恢复自动（不带「手动」）');
  const cleared = renderSeatTypeOnce(harness, sessionId);
  assert.match(seatTypeText(cleared), new RegExp(esc(tz('seatType.currentVerdict', { verdict: tz('seatType.verdictLine', { core: tz('identity.roleKind', { role: "expert-team-backend", kind: tz('kind.normal') }), mode: tz('seatType.mode.auto') }) }))));
  assert.equal(findNode(seatTypePanel(cleared), (n) => n.p?.['data-dsh-api-master'] === 'seat-type-input').p.value, '', '输入框清空');
  await new Promise((resolve) => setTimeout(resolve, 6100)); // 等 toast 定时器走完，避免悬挂 timer
});

test('类型面板三类型直选（修复「类型选择与模型池中的类型完全不一致」）：三档按钮与模型池同名同义，点击即 seatRole.set 规范类型词；保存后输入框不回填类型词、按压态落按钮、标签与判定行显示中文类型', async () => {
  const sessionId = 'session-seat-kind1';
  const auto = { unknown: false, identityKind: 'teammate', identityKey: 'expert-team-backend', taskKind: 'normal', source: 'role-name', agentPreset: 'standard', override: false, setting: 'auto', overrideRole: null };
  const manualLogic = { unknown: false, identityKind: 'teammate', identityKey: 'logic', taskKind: 'logic', source: 'seat-override', agentPreset: 'standard', override: true, setting: 'manual', overrideRole: 'logic' };
  const presets = { source: 'unavailable', presets: [] };
  const harness = createHookHarness();
  const { tree, surface } = await openSeatType(harness, sessionId, { 'identity.current': auto, 'presets.list': presets });
  const panel = seatTypePanel(tree);
  const kindRow = findNode(panel, (n) => n.p?.['data-dsh-api-master'] === 'seat-kind-row');
  assert.ok(kindRow, '三类型直选行存在');
  const kindButtons = findAll(kindRow, (n) => n.p?.['data-dsh-api-master'] === 'seat-kind');
  assert.deepEqual(kindButtons.map((b) => b.p['data-kind']), ['logic', 'normal', 'multimodal'], '三档与服务端 POOL_KINDS 同序同名');
  assert.deepEqual(kindButtons.map((b) => texts(b).join('')), [tz('kind.logic'), tz('kind.normal'), tz('kind.multimodal')], '按钮文字＝模型池类型名（同名同义，不再两套词表）');
  assert.ok(kindButtons.every((b) => b.p['aria-pressed'] === 'false'), '自动判定 → 无按压态');
  assert.ok(kindButtons.every((b) => b.p.disabled === false), '席位已知 → 可点');
  // 点「逻辑型」→ 与角色定位同一保存链：seatRole.set role='logic' → identity.current 刷新
  const fetchBox = makeFetch({ 'seatRole.set': { saved: true }, 'identity.current': manualLogic, 'presets.list': presets });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchBox.fetchImpl;
  try { kindButtons[0].p.onClick(); await flush(); } finally { globalThis.fetch = originalFetch; }
  assert.deepEqual(fetchBox.calls.map((c) => c.method), ['seatRole.set', 'identity.current'], '直选链＝seatRole.set → identity.current');
  assert.deepEqual(fetchBox.calls[0].params, { sessionId, seat: 'team', role: 'logic' }, '存的是规范类型词（服务端 taskKindOf 直接按类型生效）');
  assert.equal(surface.identityType, tz('identity.roleKind', { role: tz('kind.logic'), kind: tz('seatType.mode.manual') }), '入口标签显示中文类型（不出现英文键）');
  const saved = renderSeatTypeOnce(harness, sessionId);
  has(seatTypeText(saved), tz('seatType.currentVerdict', { verdict: tz('seatType.verdictLine', { core: tz('kind.logic'), mode: tz('seatType.mode.manual') }) }), '判定行不叠写「逻辑型 · 逻辑型」');
  assert.equal(findNode(seatTypePanel(saved), (n) => n.p?.['data-dsh-api-master'] === 'seat-type-input').p.value, '', '角色输入框不回填类型词（角色框只承载按角色定位）');
  const savedKinds = findAll(seatTypePanel(saved), (n) => n.p?.['data-dsh-api-master'] === 'seat-kind');
  assert.equal(savedKinds[0].p['aria-pressed'], 'true', '逻辑型按钮按压态');
  assert.equal(savedKinds[1].p['aria-pressed'], 'false', '普通按钮无按压态');
  assert.equal(savedKinds[2].p['aria-pressed'], 'false', '多模态按钮无按压态');
  assert.match(texts(findNode(seatTypePanel(saved), (n) => n.p?.['data-dsh-api-master'] === 'toast')).join(''), new RegExp(esc(tz('seatType.saved', { kind: tz('kind.logic') }))));
  await new Promise((resolve) => setTimeout(resolve, 6100)); // 等 toast 定时器走完，避免悬挂 timer
});

test('seatTypeOf/identityTypeLabel：规范类型词覆盖 → role 保留原值、roleDisplay/标签显示中文（logic 与 逻辑型 不双词表叠写）；角色定位语义不变', () => {
  const data = { unknown: false, identityKind: 'lead', identityKey: 'logic', taskKind: 'logic', source: 'seat-override', agentPreset: 'standard', override: true, setting: 'manual', overrideRole: 'logic' };
  const st = api.seatTypeOf(data);
  assert.equal(st.role, 'logic', 'role 保持原值（类型词覆盖的判定依据）');
  assert.equal(st.roleDisplay, tz('kind.logic'), 'roleDisplay＝中文类型名');
  assert.equal(st.kindLabel, tz('kind.logic'));
  assert.equal(api.identityTypeLabel(data), tz('identity.roleKind', { role: tz('kind.logic'), kind: tz('seatType.mode.manual') }), '标签＝类型名 · 手动（不出现英文键、不叠写）');
  assert.equal(api.identityTypeLabel({ ...data, overrideRole: 'multimodal', identityKey: 'multimodal', taskKind: 'multimodal' }), tz('identity.roleKind', { role: tz('kind.multimodal'), kind: tz('seatType.mode.manual') }));
  // 角色定位语义不变：非类型词 override 仍按旧形态显示
  assert.equal(api.identityTypeLabel({ ...data, overrideRole: 'ptc', identityKey: 'ptc', taskKind: 'logic' }), tz('identity.roleKind', { role: tz('identity.roleKind', { role: "ptc", kind: tz('kind.logic') }), kind: tz('seatType.mode.manual') }));
});

test('类型面板：席位推不出（服务端没给 seat——旧服务端的会话刚建 unknown:true／已有观测但身份不在三类）→ 显示「当前席位未知」、输入框与保存/清空禁用；直接调 onClick 也不发 seatRole.set', async () => {
  const cases = [
    [{ unknown: true, sessionId: 'session-seat-unk0' }, tz('identity.unset'), tz('seatType.notYet')],
    [{ unknown: false, identityKind: 'unknown', identityKey: 'ptc', taskKind: 'logic', source: 'fallback', agentPreset: 'ptc', seat: null, seatSource: 'observation' }, tz('identity.roleKind', { role: "ptc", kind: tz('kind.logic') }), tz('seatType.verdictLine', { core: tz('identity.roleKind', { role: 'ptc', kind: tz('kind.logic') }), mode: tz('seatType.mode.auto') })]
  ];
  for (const [i, [data, expectedLabel, verdictPart]] of cases.entries()) {
    const harness = createHookHarness();
    const sessionId = `session-seat-unk${i}`;
    const { tree, surface } = await openSeatType(harness, sessionId, { 'identity.current': data, 'presets.list': { source: 'host', presets: ['ptc'] } });
    const panel = seatTypePanel(tree);
    has(seatTypeText(tree), tz('seatType.seatUnknown'), `用例 ${i}：拿不到 identityKind → 当前席位未知`);
    assert.ok(seatTypeText(tree).includes(verdictPart), `用例 ${i}：当前判定行＝${verdictPart}`);
    assert.equal(findNode(panel, (n) => n.p?.['data-dsh-api-master'] === 'seat-type-seat').p['data-seat'], '', '不猜席位');
    assert.equal(findNode(panel, (n) => n.p?.['data-dsh-api-master'] === 'seat-type-input').p.disabled, true, '席位未知时不允许输入');
    assert.equal(buttonOf(panel, tz('common.save')).p.disabled, true, '席位未知时禁止保存');
    assert.equal(buttonOf(panel, tz('seatType.clear')).p.disabled, true, '席位未知时禁止清空');
    const calls = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => { calls.push(JSON.parse(init.body).method); return { json: async () => ({ ok: true, data: {} }) }; };
    try { buttonOf(panel, tz('common.save')).p.onClick(); buttonOf(panel, tz('seatType.clear')).p.onClick(); await flush(); } finally { globalThis.fetch = originalFetch; }
    assert.deepEqual(calls, [], '禁用态下直接调 onClick 也不发请求（不猜席位）');
    assert.equal(surface.identityType, expectedLabel, `用例 ${i}：入口标签`);
    assert.equal(surface.seatKnown, false, `用例 ${i}：席位推不出——入口悬停提示据此如实说不能设定`);
  }
});

test('类型面板（修「新会话点『点此设定』点得开、设不了」）：会话还没发消息、服务端按会话推出席位（unknown:true + seat:"main"）→ 当前席位：主对话、三类型与输入框可点；点「逻辑型」→ seatRole.set({seat:"main",role:"logic"}) → 判定行与入口标签立刻显示「逻辑型 · 手动」', async () => {
  const sessionId = 'session-seat-fresh1';
  // 服务端新形态：没有请求观测（unknown:true），但席位按会话注册表推出（seat/seatSource）
  const fresh = { unknown: true, sessionId, seat: 'main', seatSource: 'session' };
  // 保存后服务端按路由同一判定现算的读值（没有请求观测：at=null）
  const manualLogic = { unknown: false, sessionId, identityKind: 'lead', identityKey: 'logic', taskKind: 'logic', source: 'seat-override', taskKindSource: 'default', agentPreset: 'standard', poolConfigured: false, override: true, setting: 'manual', overrideRole: 'logic', at: null, seat: 'main', seatSource: 'session' };
  const presets = { source: 'unavailable', presets: [] };
  const harness = createHookHarness();
  const { tree, surface } = await openSeatType(harness, sessionId, { 'identity.current': fresh, 'presets.list': presets });
  const panel = seatTypePanel(tree);
  has(seatTypeText(tree), tz('seatType.currentSeat', { seat: tz('seat.main') }), '新会话按会话推出席位＝主对话（不再显示「当前席位未知」）');
  has(seatTypeText(tree), tz('seatType.currentVerdict', { verdict: tz('seatType.notYet') }), '还没发请求：判定行如实说尚未判定');
  assert.equal(findNode(panel, (n) => n.p?.['data-dsh-api-master'] === 'seat-type-seat').p['data-seat'], 'main');
  const kindButtons = findAll(findNode(panel, (n) => n.p?.['data-dsh-api-master'] === 'seat-kind-row'), (n) => n.p?.['data-dsh-api-master'] === 'seat-kind');
  assert.equal(kindButtons.length, 3, '三类型直选行在');
  assert.ok(kindButtons.every((b) => b.p.disabled === false), '三类型直选可点（此前席位未知时全禁用）');
  assert.equal(findNode(panel, (n) => n.p?.['data-dsh-api-master'] === 'seat-type-input').p.disabled, false, '角色输入框可输入');
  assert.equal(buttonOf(panel, tz('seatType.clear')).p.disabled, false, '清空可点');
  assert.equal(buttonOf(panel, tz('common.save')).p.disabled, true, '角色框为空时「保存」仍不可点（空值走三类型直选或清空）');
  assert.equal(surface.identityType, tz('identity.unset'), '入口标签：还没有结论 → 点此设定');
  assert.equal(surface.seatKnown, true, '入口悬停提示的依据：席位已判定得出');
  // 点「逻辑型」→ 写给按会话推出的席位 → 拉 identity.current 刷新
  const fetchBox = makeFetch({ 'seatRole.set': { saved: true }, 'identity.current': manualLogic, 'presets.list': presets });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchBox.fetchImpl;
  try { kindButtons[0].p.onClick(); await flush(); } finally { globalThis.fetch = originalFetch; }
  assert.deepEqual(fetchBox.calls.map((c) => c.method), ['seatRole.set', 'identity.current'], '保存链：seatRole.set → identity.current 刷新');
  assert.deepEqual(fetchBox.calls[0].params, { sessionId, seat: 'main', role: 'logic' }, '写给按会话推出的席位（主对话），存规范类型词');
  assert.equal(surface.identityType, tz('identity.roleKind', { role: tz('kind.logic'), kind: tz('seatType.mode.manual') }), '保存后入口标签立刻显示手选类型（不再停在「点此设定」）');
  assert.equal(surface.seatKnown, true);
  const saved = renderSeatTypeOnce(harness, sessionId);
  has(seatTypeText(saved), tz('seatType.currentVerdict', { verdict: tz('seatType.verdictLine', { core: tz('kind.logic'), mode: tz('seatType.mode.manual') }) }), '面板判定行同步');
  assert.equal(findAll(seatTypePanel(saved), (n) => n.p?.['data-dsh-api-master'] === 'seat-kind')[0].p['aria-pressed'], 'true', '逻辑型按钮按压态');
  assert.match(texts(findNode(seatTypePanel(saved), (n) => n.p?.['data-dsh-api-master'] === 'toast')).join(''), new RegExp(esc(tz('seatType.saved', { kind: tz('kind.logic') }))));
  // 清空（无观测会话）：仍发给同一席位，服务端回「尚未判定＋席位」
  const fetchBox2 = makeFetch({ 'seatRole.set': { saved: true }, 'identity.current': fresh, 'presets.list': presets });
  globalThis.fetch = fetchBox2.fetchImpl;
  try { buttonOf(seatTypePanel(saved), tz('seatType.clear')).p.onClick(); await flush(); } finally { globalThis.fetch = originalFetch; }
  assert.deepEqual(fetchBox2.calls[0].params, { sessionId, seat: 'main', role: '' }, '清空＝role 空串，席位不变');
  assert.equal(surface.identityType, tz('identity.unset'), '清空后入口标签回「点此设定」');
  assert.match(seatTypeText(renderSeatTypeOnce(harness, sessionId)), new RegExp(esc(tz('seatType.currentVerdict', { verdict: tz('seatType.notYet') }))));
  await new Promise((resolve) => setTimeout(resolve, 6100)); // 等 toast 定时器走完，避免悬挂 timer
});

test('入口悬停提示（与面板行为同步）：席位判定得出（含新会话按会话推出）→ 邀请设定并说明新会话也能先设；席位推不出 → 如实说暂时不能设定；identity.current 调用失败 → 未判定＋不能设定', async () => {
  const hint = api.identityTypeHint;
  assert.equal(typeof hint, 'function');
  has(hint(null), tz('identity.hint.unset'), '未拉取：按可设定写（拉取完成即更新）');
  assert.equal(hint(true), hint(null), '席位判定得出：邀请设定');
  has(hint(false), tz('identity.hint.unknownSeat'), '席位推不出：如实说');
  assert.doesNotMatch(hint(false), new RegExp(esc(tz('identity.unset'))), '推不出席位时不发「点此设定」的空邀请（点开也设不了）');
  const originalFetch = globalThis.fetch;
  try {
    const pool = { useSystem: true, configureTeam: false, configureTask: false, apis: [], updatedAt: 1 };
    const cases = [
      // [sessionId, identity.current 返回, 期望的悬停提示, 期望标签]
      ['session-hint-fresh', { unknown: true, seat: 'main', seatSource: 'session' }, new RegExp(esc(tz('identity.hint.unset'))), tz('entry.typeLabel', { label: tz('identity.unset') })],
      ['session-hint-known', { unknown: false, identityKind: 'lead', identityKey: 'ptc', taskKind: 'logic', seat: 'main', seatSource: 'observation' }, new RegExp(esc(tz('identity.hint.unset'))), tz('entry.typeLabel', { label: tz('identity.roleKind', { role: "ptc", kind: tz('kind.logic') }) })],
      ['session-hint-none', { unknown: true }, new RegExp(esc(tz('identity.hint.unknownSeat'))), tz('entry.typeLabel', { label: tz('identity.unset') })],
      ['session-hint-badkind', { unknown: false, identityKind: 'unknown', identityKey: 'ptc', taskKind: 'logic', seat: null, seatSource: 'observation' }, new RegExp(esc(tz('identity.hint.unknownSeat'))), tz('entry.typeLabel', { label: tz('identity.roleKind', { role: "ptc", kind: tz('kind.logic') }) })],
    ];
    for (const [sessionId, data, expectedHint, expectedLabel] of cases) {
      const harness = createHookHarness();
      current = harness;
      harness.beginRender();
      const before = api.ApiPoolButton({ sessionId });
      has(findNode(before, (n) => n.p?.['data-dsh-api-master'] === 'identity-type-button').p.title, tz('identity.hint.unset'), `${sessionId}：未拉取时先按可设定写`);
      const box = makeFetch({ 'pool.get': pool, 'identity.current': data });
      globalThis.fetch = box.fetchImpl;
      activeEffects(harness)[1]();
      activeEffects(harness)[2]();
      await flush();
      current = harness;
      harness.beginRender();
      const tree = api.ApiPoolButton({ sessionId });
      const typeButton = findNode(tree, (n) => n.p?.['data-dsh-api-master'] === 'identity-type-button');
      assert.match(typeButton.p.title, expectedHint, `${sessionId}：悬停提示跟随席位是否判定得出`);
      assert.equal(texts(findNode(tree, (n) => n.p?.['data-dsh-api-master'] === 'identity-type')).join(''), expectedLabel, `${sessionId}：标签文字不受影响`);
    }
    // identity.current 调失败（旧服务端没有该方法／传输异常）→ 标签「未判定」，提示如实说不能设定
    const harness2 = createHookHarness();
    current = harness2;
    harness2.beginRender();
    api.ApiPoolButton({ sessionId: 'session-hint-fail' });
    globalThis.fetch = async (url, init) => {
      const method = JSON.parse(init.body).method;
      return { json: async () => (method === 'identity.current' ? { ok: false, error: 'unknown method' } : { ok: true, data: pool }) };
    };
    activeEffects(harness2)[1]();
    activeEffects(harness2)[2]();
    await flush();
    current = harness2;
    harness2.beginRender();
    const tree2 = api.ApiPoolButton({ sessionId: 'session-hint-fail' });
    has(findNode(tree2, (n) => n.p?.['data-dsh-api-master'] === 'identity-type-button').p.title, tz('identity.hint.unknownSeat'), '调用失败 → 提示如实说不能设定');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('类型面板保存失败：seatRole.set 报错 → 面板内显示错误、不发 identity.current、入口标签不刷新', async () => {
  const sessionId = 'session-seat-fail';
  const harness = createHookHarness();
  const { tree, surface } = await openSeatType(harness, sessionId, {
    'identity.current': { unknown: false, identityKind: 'subagent', identityKey: 'ptc', taskKind: 'logic', source: 'preset', agentPreset: 'ptc', override: false, setting: 'auto', overrideRole: null },
    'presets.list': { source: 'unavailable', presets: [] }
  });
  surface.setIdentityType(tz('identity.roleKind', { role: "ptc", kind: tz('kind.logic') })); // surface 跨用例共享：失败后必须仍是原值（不得被刷新）
  const longRole = 'bad-role-exceeds-sixty-four-characters-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  findNode(seatTypePanel(tree), (n) => n.p?.['data-dsh-api-master'] === 'seat-type-input').p.onChange({ target: { value: longRole } });
  const typed = renderSeatTypeOnce(harness, sessionId);
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ method: body.method, params: body.params });
    return { json: async () => ({ ok: false, error: 'invalid seat role: role must be a non-empty string (max 64 chars)' }) };
  };
  try { buttonOf(seatTypePanel(typed), tz('common.save')).p.onClick(); await flush(); } finally { globalThis.fetch = originalFetch; }
  assert.deepEqual(calls, [{ method: 'seatRole.set', params: { sessionId, seat: 'task', role: longRole } }], '失败即停：只发 seatRole.set（seat＝subagent→task），不发 identity.current');
  const after = renderSeatTypeOnce(harness, sessionId);
  const errorNode = findNode(after, (n) => n.p?.role === 'alert');
  assert.ok(errorNode, '失败显示面板内错误');
  assert.match(texts(errorNode).join(''), /max 64 chars/);
  assert.equal(surface.identityType, tz('identity.roleKind', { role: "ptc", kind: tz('kind.logic') }), '失败不刷新标签');
});

test('seatTypeOf：identityKind → 席位键（lead→main、teammate→team、subagent→task，与服务端 poolColumnOf 同映射）；identityKind 缺失/不在三类/unknown → seat=null（不猜）；手选优先 overrideRole', async () => {
  const { poolColumnOf } = await import('../lib/adapter/api-pool.mjs');
  assert.equal(typeof api.seatTypeOf, 'function');
  for (const kind of ['lead', 'teammate', 'subagent']) {
    assert.equal(api.seatTypeOf({ unknown: false, identityKind: kind }).seat, poolColumnOf(kind), `${kind} 的席位映射与服务端一致`);
  }
  assert.equal(api.seatTypeOf({ unknown: true }).seat, null, 'unknown 且服务端没给 seat（推不出／旧服务端）→ 席位未知');
  // 无观测兜底：会话还没发消息时服务端按会话注册表推出席位，unknown:true 也带 seat——席位以它为准（此时没有 identityKind）
  assert.equal(api.seatTypeOf({ unknown: true, seat: 'main' }).seat, 'main', '新会话（还没发消息）：席位取服务端 seat');
  assert.deepEqual(api.seatTypeOf({ unknown: true, seat: 'main' }), { seat: 'main', known: false, manual: false, role: '', roleDisplay: '', kindLabel: '' }, '席位已知，但还没有类型判定结论');
  assert.equal(api.seatTypeOf({ unknown: true, seat: 'task' }).seat, 'task');
  assert.equal(api.seatTypeOf({ unknown: true, seat: 'nope' }).seat, null, 'seat 不在三类 → 不认');
  assert.equal(api.seatTypeOf({ unknown: true, seat: 'constructor' }).seat, null, '原型上的键名不算');
  assert.equal(api.seatTypeOf({ unknown: false, identityKind: 'lead', seat: null }).seat, 'main', '服务端 seat 为 null → 回落 identityKind 映射');
  assert.equal(api.seatTypeOf({ unknown: false, identityKind: 'lead' }).seat, 'main', '旧服务端不带 seat → 回落 identityKind 映射');
  assert.equal(api.seatTypeOf({ unknown: false, identityKind: 'unknown' }).seat, null, '未知身份不回落 main（服务端 poolColumnOf 回落 main 是过滤口径；设类型是写动作，不猜）');
  assert.equal(api.seatTypeOf({ unknown: false, identityKind: 'cron' }).seat, null);
  assert.equal(api.seatTypeOf({ unknown: false }).seat, null, '缺 identityKind');
  assert.equal(api.seatTypeOf(null).seat, null);
  assert.equal(api.seatTypeOf({ unknown: false, identityKind: 'constructor' }).seat, null, '原型上的键名不算');
  assert.deepEqual(api.seatTypeOf({ unknown: true }), { seat: null, known: false, manual: false, role: '', roleDisplay: '', kindLabel: '' });
  // 手选优先：role 取 overrideRole；自动：role 取 identityKey
  assert.deepEqual(api.seatTypeOf({ unknown: false, identityKind: 'lead', identityKey: 'standard', override: true, overrideRole: 'ptc', taskKind: 'logic' }), { seat: 'main', known: true, manual: true, role: 'ptc', roleDisplay: 'ptc', kindLabel: tz('kind.logic') });
  assert.deepEqual(api.seatTypeOf({ unknown: false, identityKind: 'lead', identityKey: 'standard', override: false, overrideRole: 'ptc', taskKind: 'nope' }), { seat: 'main', known: true, manual: false, role: 'standard', roleDisplay: 'standard', kindLabel: '' }, 'override=false 不看 overrideRole');
  // 规范类型词覆盖（三类型直选）：role 原样保留、roleDisplay 翻中文
  assert.deepEqual(api.seatTypeOf({ unknown: false, identityKind: 'lead', identityKey: 'logic', override: true, overrideRole: 'logic', taskKind: 'logic' }), { seat: 'main', known: true, manual: true, role: 'logic', roleDisplay: tz('kind.logic'), kindLabel: tz('kind.logic') });
  // 回归捕捉点：删掉手选优先逻辑（改成恒取 identityKey）→ 上一条第一条红
});

test('identityTypeLabel（手动类型）：override=true → 「类型 · 归类 · 手动」；override 缺席/false → 不带后缀；手选优先 overrideRole（回归用例）；unknown → 点此设定', () => {
  const label = api.identityTypeLabel;
  assert.equal(typeof label, 'function');
  assert.equal(label({ unknown: false, identityKey: 'expert-team-architect', taskKind: 'logic', override: true, setting: 'manual' }), tz('identity.roleKind', { role: tz('identity.roleKind', { role: "expert-team-architect", kind: tz('kind.logic') }), kind: tz('seatType.mode.manual') }));
  assert.equal(label({ unknown: false, identityKey: 'ptc', taskKind: 'logic', override: true }), tz('identity.roleKind', { role: tz('identity.roleKind', { role: "ptc", kind: tz('kind.logic') }), kind: tz('seatType.mode.manual') }), 'override=true 即手动（setting 只作服务端冗余）');
  assert.equal(label({ unknown: false, identityKey: 'ptc', taskKind: 'logic', override: false, setting: 'auto' }), tz('identity.roleKind', { role: "ptc", kind: tz('kind.logic') }));
  assert.equal(label({ unknown: false, identityKey: 'expert-team-backend', taskKind: 'normal' }), tz('identity.roleKind', { role: "expert-team-backend", kind: tz('kind.normal') }), '无 override 字段 → 旧形态不带后缀');
  // 约定「当前席位有手选角色时，标签优先显示手选的」：overrideRole 胜过 identityKey / agentPreset
  // 回归捕捉点：删掉手选优先逻辑（角色名改回 identityKey 优先）→ 下面两条红
  assert.equal(label({ unknown: false, identityKey: 'standard', override: true, overrideRole: 'ptc', taskKind: 'logic' }), tz('identity.roleKind', { role: tz('identity.roleKind', { role: "ptc", kind: tz('kind.logic') }), kind: tz('seatType.mode.manual') }), '手选优先：overrideRole 胜过 identityKey');
  assert.equal(label({ unknown: false, agentPreset: 'standard', override: true, overrideRole: 'ptc', taskKind: 'logic' }), tz('identity.roleKind', { role: tz('identity.roleKind', { role: "ptc", kind: tz('kind.logic') }), kind: tz('seatType.mode.manual') }), '手选优先：overrideRole 胜过 agentPreset');
  assert.equal(label({ unknown: false, identityKey: 'standard', override: true, taskKind: 'logic' }), tz('identity.roleKind', { role: tz('identity.roleKind', { role: "standard", kind: tz('kind.logic') }), kind: tz('seatType.mode.manual') }), 'overrideRole 缺席才回落 identityKey');
  assert.equal(label({ unknown: false, identityKey: 'standard', override: false, overrideRole: 'ptc', taskKind: 'logic' }), tz('identity.roleKind', { role: "standard", kind: tz('kind.logic') }), 'override=false 不看 overrideRole');
  assert.equal(label({ unknown: true, identityKey: 'ptc', taskKind: 'logic', override: true }), tz('identity.unset'), 'unknown → 点此设定（邀请去设定，不显示未判定）');
});

/* ---------- ⑨ 模型池设置：纯函数（data 面） ---------- */

test('模型池：initModelPoolState——无存储无 allowed → 空默认；存储保留 apiSwitches/池（expandPoolList 全量展开）；allowed 真源覆盖普通池', () => {
  const empty = api.initModelPoolState(null, null, []);
  assert.deepEqual(empty.apiSwitches, []);
  assert.deepEqual(empty.pools, { logic: [], normal: [], multimodal: [] }, 'providers 空 → 无组合可追加，池保持空');
  assert.equal(empty.allowedSource, 'none');

  const stored = {
    apiSwitches: [{ provider: 'p1', enabled: false, window: '09:00-18:00' }, { provider: 'p3', enabled: true, disabledWindows: ['02:00-06:00', '05:00-07:00'] }],
    pools: { logic: [{ provider: 'p1', model: 'm1', enabled: false }], normal: [{ provider: 'p2', model: 'm2' }], multimodal: [] },
    updatedAt: 1,
  };
  // allowed source='settings'（真源优先）→ 普通池被 allowedModels 覆盖；providerRows 无 models 字段 → 无追加
  const settings = api.initModelPoolState(stored, { source: 'settings', enabled: true, allowedModels: [{ provider: 'pA', model: 'mA' }], revision: 7 }, [{ id: 'p1', name: 'P One' }]);
  assert.deepEqual(settings.pools.logic, [{ provider: 'p1', model: 'm1', enabled: false }], '存储条目保序保 enabled:false');
  assert.deepEqual(settings.pools.normal, [{ provider: 'pA', model: 'mA', enabled: true }], '普通池以宿主 allowedModels 为真源（缺省勾选）');
  assert.equal(settings.allowedRevision, 7);
  assert.match(settings.syncHint, new RegExp(esc(tz('sync.settings'))));
  assert.equal(settings.apiSwitches[0].stale, false, 'p1 在 providers 清单 → 非 stale');
  // 时段：旧字段 window（可用 09-18）→ 编辑态禁用段补集 18:00-09:00；新字段 disabledWindows 重叠段合并 02:00-07:00
  // （起编辑态段对象带 enabled 标志：启用 true／停用 false）
  assert.deepEqual(settings.apiSwitches[0].disabledWindows, [{ start: 1080, end: 540, enabled: true }], '旧 window 兼容读：补集一段（跨零点）');
  assert.deepEqual(settings.apiSwitches[1].disabledWindows, [{ start: 120, end: 420, enabled: true }], 'disabledWindows 归一：重叠合并');
  // allowed source='none'（宿主未登记）→ 用本地普通池
  const none = api.initModelPoolState(stored, { source: 'none', enabled: false, allowedModels: [] }, []);
  assert.deepEqual(none.pools.normal, [{ provider: 'p2', model: 'm2', enabled: true }]);
  // provider 清单外 → 标 stale（已配即保留）
  const stale = api.initModelPoolState(stored, null, [{ id: 'other', name: 'Other' }]);
  assert.equal(stale.apiSwitches[0].stale, true);
  // 全量展开：存储条目在前保序，缺失组合按 providers 序追加（enabled:false）
  const expanded = api.initModelPoolState(
    { apiSwitches: [], pools: { logic: [{ provider: 'pa', model: 'ma2' }], normal: [], multimodal: [] }, updatedAt: 1 },
    { source: 'none', enabled: false, allowedModels: [] },
    [{ id: 'pb', models: [{ id: 'mb1' }, { id: 'mb2' }] }, { id: 'pa', models: [{ id: 'ma1' }, { id: 'ma2' }] }],
  );
  assert.deepEqual(expanded.pools.logic, [
    { provider: 'pa', model: 'ma2', enabled: true },
    { provider: 'pb', model: 'mb1', enabled: true },
    { provider: 'pb', model: 'mb2', enabled: true },
    { provider: 'pa', model: 'ma1', enabled: true },
  ], '存储在前；缺失组合按 providers 序追加（pb 先于 pa），组内按 models 序——1.0.23 新增即默认选中：未入池组合默认勾选');
});

test('模型池：一打开就能用——从未保存过（stored=null）时三池的宿主目录组合默认全勾；已保存过的沿用存储 enabled（用户取消的不翻回）', () => {
  const providers = [{ id: 'ustc-llm', models: [{ id: 'deepseek-flash' }, { id: 'glm-5.3-flash' }] }, { id: 'zai', models: [{ id: 'glm-5.4' }] }];
  const allowedNone = { source: 'none', enabled: false, allowedModels: [] };
  // ① 从未保存：三池全部默认勾选
  const first = api.initModelPoolState(null, allowedNone, providers);
  for (const kind of ['logic', 'normal', 'multimodal']) {
    assert.deepEqual(first.pools[kind], [
      { provider: 'ustc-llm', model: 'deepseek-flash', enabled: true },
      { provider: 'ustc-llm', model: 'glm-5.3-flash', enabled: true },
      { provider: 'zai', model: 'glm-5.4', enabled: true },
    ], `${kind} 池首次打开默认全勾`);
  }
  // ② 宿主 allowedModels 可读时，普通池以宿主为主，宿主清单外的组合也默认勾上
  const withAllowed = api.initModelPoolState(null, { source: 'settings', enabled: true, allowedModels: [{ provider: 'zai', model: 'glm-5.4' }], revision: 1 }, providers);
  assert.deepEqual(withAllowed.pools.normal, [
    { provider: 'zai', model: 'glm-5.4', enabled: true },
    { provider: 'ustc-llm', model: 'deepseek-flash', enabled: true },
    { provider: 'ustc-llm', model: 'glm-5.3-flash', enabled: true },
  ], '普通池：宿主 allowedModels 在前，清单外组合追加且默认勾选');
  // ③ 已保存过：用户显式取消的行（enabled:false）不被翻回；存储没出现的新组合默认勾（1.0.23 新增即默认选中）
  const saved = api.initModelPoolState(
    { apiSwitches: [], pools: { logic: [{ provider: 'ustc-llm', model: 'deepseek-flash', enabled: false }], normal: [], multimodal: [] }, updatedAt: 1 },
    allowedNone, providers,
  );
  assert.deepEqual(saved.pools.logic, [
    { provider: 'ustc-llm', model: 'deepseek-flash', enabled: false },
    { provider: 'ustc-llm', model: 'glm-5.3-flash', enabled: true },
    { provider: 'zai', model: 'glm-5.4', enabled: true },
  ], '已保存的池：存储 enabled:false 原样保留（显式取消不复活），缺失组合默认 enabled:true');
  // ④ expandPoolList 缺省行为不变（旧调用方）
  assert.deepEqual(api.expandPoolList([], providers).map((e) => e.enabled), [false, false, false], 'expandPoolList 不传 opts → 追加项仍 enabled:false（向后兼容）');
  assert.deepEqual(api.expandPoolList([], providers, { defaultEnabled: true }).map((e) => e.enabled), [true, true, true], 'expandPoolList 传 defaultEnabled:true → 全勾');
  // ⑤ 服务端 modelPool.get 未保存时返回的是空默认对象（无 updatedAt），不是 null → 同样默认全勾
  const emptyServerDefault = { apiSwitches: [], pools: { logic: [], normal: [], multimodal: [] } };
  const fromEmpty = api.initModelPoolState(emptyServerDefault, allowedNone, providers);
  assert.deepEqual(fromEmpty.pools.logic.map((e) => e.enabled), [true, true, true], '服务端空默认对象（无 updatedAt）→ 默认全勾');
  // ⑥ 已保存过（有 updatedAt）但某池为空 → 该池追加项默认勾（1.0.23：新增组合默认可用；显式取消才排除）
  const savedWithStamp = { apiSwitches: [], pools: { logic: [], normal: [], multimodal: [] }, updatedAt: 123 };
  const fromSaved = api.initModelPoolState(savedWithStamp, allowedNone, providers);
  assert.deepEqual(fromSaved.pools.logic.map((e) => e.enabled), [true, true, true], '有 updatedAt 的空池 → 目录组合默认勾（新增即默认选中）');
  // ⑦ 场景 A2：未保存但服务端用宿主 allowedModels 补齐了普通池（无 updatedAt，带 defaults.normal）→ 仍属「首次打开」，三池全勾
  const serverFilled = { apiSwitches: [], pools: { logic: [], normal: [{ provider: 'ustc-llm', model: 'deepseek-flash' }], multimodal: [] }, defaults: { normal: 'allowedModels' } };
  const fromServerFilled = api.initModelPoolState(serverFilled, { source: 'settings', enabled: true, allowedModels: [{ provider: 'ustc-llm', model: 'deepseek-flash' }], revision: 1 }, providers);
  assert.deepEqual(fromServerFilled.pools.logic.map((e) => e.enabled), [true, true, true], 'A2：逻辑型首次打开全勾');
  assert.deepEqual(fromServerFilled.pools.multimodal.map((e) => e.enabled), [true, true, true], 'A2：多模态首次打开全勾');
  assert.deepEqual(fromServerFilled.pools.normal.map((e) => e.enabled), [true, true, true], 'A2：普通池全勾（含宿主 allowedModels 之外追加项）');
});

test('模型池：initModelPoolState 所有 provider 一视同仁自动登记（约定）——存储行原样保留（含 enabled:false），缺失 provider 追加 enabled:true 于末尾；「未登记」概念废除', () => {
  const providers = [{ id: 'anthropic' }, { id: 'openai' }, { id: 'ustc' }, { id: 'zhipu' }];
  const allowed = { source: 'none', enabled: false, allowedModels: [] };
  // 生产实爆的输入（ustc-lgj 线上样本）：存储 apiSwitches 只有 4 家、providers 5 家 → 新加的那家必须自动有勾选行
  const auto = api.initModelPoolState(null, allowed, providers);
  assert.deepEqual(auto.apiSwitches.map((s) => `${s.provider}:${s.enabled}`), ['anthropic:true', 'openai:true', 'ustc:true', 'zhipu:true'], '存储空 → 每个 provider 一条 enabled:true（按 providers 序）');
  // 存储只登记 ustc(false) → 该行原样保留（已取消的不翻回），其余三家追加 true 于末尾
  const one = api.initModelPoolState(
    { apiSwitches: [{ provider: 'ustc', enabled: false, disabledWindows: [] }], pools: { logic: [], normal: [], multimodal: [] } },
    allowed, providers,
  );
  assert.deepEqual(one.apiSwitches.map((s) => `${s.provider}:${s.enabled}`), ['ustc:false', 'anthropic:true', 'openai:true', 'zhipu:true'], '存储行原样在前；缺失 provider 追加 true；既有 false 不翻回');
  // providers 空 → 只反映存储（无东西可追加）
  assert.deepEqual(api.initModelPoolState(null, allowed, []).apiSwitches, [], 'providers 空 → 无条目');
  // providers 外已失效 stored 条目保留标 stale（不删，用户已配即保留——既有语义不动）
  const staleMixed = api.initModelPoolState(
    { apiSwitches: [{ provider: 'dead', enabled: true, disabledWindows: [] }], pools: { logic: [], normal: [], multimodal: [] } },
    allowed, [{ id: 'live' }],
  );
  assert.equal(staleMixed.apiSwitches[0].stale, true, 'providers 外既有条目保留标 stale');
  assert.equal(staleMixed.apiSwitches[1]?.provider, 'live', 'live 追加');
});

test('模型池：保存幂等＋只写用户改动的行（约定）——打开不动→保存集合与 enabled 稳定；既有 false 不翻回；勾选只改目标行', () => {
  const providers = [{ id: 'anthropic' }, { id: 'openai' }, { id: 'ustc' }, { id: 'zhipu' }];
  const allowed = { source: 'none', enabled: false, allowedModels: [] };
  const emptyPools = { logic: [], normal: [], multimodal: [] };
  const stored = { apiSwitches: [{ provider: 'ustc', enabled: false, disabledWindows: [] }], pools: emptyPools };
  const open = api.initModelPoolState(stored, allowed, providers);
  // ① 打开面板不动 → 保存：payload ＝存储行原样 ∪ 自动登记行（全部默认 true）——语义稳定，不写任何 false
  const untouched = api.buildModelPoolPayload(open, providers);
  assert.deepEqual(untouched.apiSwitches, [
    { provider: 'ustc', enabled: false, disabledWindows: [] },
    { provider: 'anthropic', enabled: true, disabledWindows: [] },
    { provider: 'openai', enabled: true, disabledWindows: [] },
    { provider: 'zhipu', enabled: true, disabledWindows: [] },
  ], '未动面板保存 → 存储行原样＋自动登记全 true（绝不出现渲染态写死的 false）');
  assert.equal(untouched.apiSwitches.filter((s) => s.enabled === false).length, 1, '唯一的 false 来自用户既有的 ustc（不是渲染污染）');
  // ② 用户取消 openai → 只翻转该行，其余不动
  const toggled = api.setApiSwitchChecked(open.apiSwitches, 'openai', false);
  const payload = api.buildModelPoolPayload({ apiSwitches: toggled, pools: open.pools }, providers);
  assert.deepEqual(payload.apiSwitches.map((s) => `${s.provider}:${s.enabled}`), ['ustc:false', 'anthropic:true', 'openai:false', 'zhipu:true'], '取消→只翻转目标行；既有行不动');
  // ③ 幂等：打开→保存→打开→保存多轮，集合与 enabled 值稳定无漂移（渲染态污染回归）
  const round = (sp) => api.buildModelPoolPayload(api.initModelPoolState(sp, allowed, providers), providers);
  const r1 = round(stored);
  const r2 = round({ apiSwitches: r1.apiSwitches, pools: emptyPools });
  const r3 = round({ apiSwitches: r2.apiSwitches, pools: emptyPools });
  assert.deepEqual(r2, r1, '不动面板：第 2 轮与第 1 轮一致');
  assert.deepEqual(r3, r1, '不动面板：第 3 轮与第 1 轮一致（无漂移）');
  const t1 = round({ apiSwitches: payload.apiSwitches, pools: emptyPools });
  const t2 = round({ apiSwitches: t1.apiSwitches, pools: emptyPools });
  assert.deepEqual(t1.apiSwitches, payload.apiSwitches, '取消写入后第 1 轮往返稳定');
  assert.deepEqual(t2.apiSwitches, payload.apiSwitches, '取消写入后第 2 轮往返稳定（无漂移）');
});

test('模型池：buildModelPoolPayload——disabledWindows 段对象归一后格式化成串（合并/排序）、剥离 stale、不再写 window；池只保留 provider/model', () => {
  const payload = api.buildModelPoolPayload({
    apiSwitches: [
      { provider: 'p1', enabled: false, disabledWindows: [{ start: 720, end: 780 }, { start: 780, end: 840 }, { start: 1320, end: 1440 }, { start: 0, end: 120 }], stale: true },
      { provider: 'p2', enabled: true, disabledWindows: [], stale: false },
      { provider: '', enabled: true, disabledWindows: [] },
    ],
    pools: {
      logic: [{ provider: 'p1', model: 'm1' }, { provider: '', model: 'x' }],
      normal: [{ provider: 'pN', model: 'mN', enabled: false }],
      multimodal: [{ provider: 'p3', model: 'm3' }],
    },
  });
  assert.deepEqual(payload.apiSwitches, [
    { provider: 'p1', enabled: false, disabledWindows: ['12:00-14:00', '22:00-02:00'] },
    { provider: 'p2', enabled: true, disabledWindows: [] },
  ], 'stale 字段剥离、空 provider 过滤；相邻段合并、跨零点接回一段、按起点排序');
  assert.deepEqual(Object.keys(payload.apiSwitches[0]).includes('window'), false, '不再写旧字段 window');
  assert.deepEqual(payload.pools.logic, [{ provider: 'p1', model: 'm1', enabled: true }], '空 provider 行剥离；新条目带 enabled 默认 true');
  assert.deepEqual(payload.pools.multimodal, [{ provider: 'p3', model: 'm3', enabled: true }]);
  assert.deepEqual(payload.pools.normal, [{ provider: 'pN', model: 'mN', enabled: false }], '保存 payload 写全量：enabled:false 条目保留（固定位置跨会话稳定）');
});

test('模型池：toggleApiSwitch/setDisabledWindows/setApiSwitchChecked/addApiSwitch——翻转、写段、不在表勾选即追加、取消不追加、provider 去重', () => {
  let rows = [{ provider: 'p1', enabled: true, disabledWindows: [] }, { provider: 'p2', enabled: false, disabledWindows: [{ start: 120, end: 360 }] }];
  rows = api.toggleApiSwitch(rows, 'p1', false);
  assert.equal(rows[0].enabled, false, '勾选翻转生效');
  rows = api.setDisabledWindows(rows, 'p2', [{ start: 1320, end: 480 }]);
  assert.deepEqual(rows[1].disabledWindows, [{ start: 1320, end: 480 }], '禁用段整组写入（编辑态不归一）');
  assert.equal(api.setDisabledWindows(rows, 'nope', []), rows, 'provider 不在表 → 原引用');
  // 总开关勾选：不在表 → 追加 {enabled:true, disabledWindows:[]}；在表 → 翻转；不在表且取消 → 原引用
  const added = api.setApiSwitchChecked(rows, 'p3', true);
  assert.deepEqual(added[2], { provider: 'p3', enabled: true, disabledWindows: [] }, '不在表勾选 → 追加默认启用、无禁用段');
  assert.equal(api.setApiSwitchChecked(rows, 'p3', false), rows, '不在表取消 → 原引用');
  const flipped = api.setApiSwitchChecked(rows, 'p2', true);
  assert.equal(flipped[1].enabled, true, '在表 → 翻转 enabled');
  assert.equal(flipped[1].disabledWindows, rows[1].disabledWindows, '翻转不动禁用段');
  assert.equal(api.addApiSwitch(rows, 'p1').length, 2, '已存在 provider 去重（唯一权威）');
  assert.equal(api.addApiSwitch(rows, '').length, 2, '空 provider 拒绝');
});

test('模型池：initSwitchApis——存储态 apis 数组 → 编辑态字典；inherit:false 带 enabled+windowsInherited+段对象（字段缺省＝时段继承）；inherit:true/缺省剥成继承态', () => {
  const map = api.initSwitchApis([
    { model: 'm1', inherit: false, enabled: false, disabledWindows: ['02:00-06:00'] },
    { model: 'm2', inherit: true, enabled: true, disabledWindows: ['12:00-14:00'] },
    { model: 'm3', inherit: false, enabled: true },
    { model: '', inherit: false },
    null,
  ]);
  assert.deepEqual(map.m1, { model: 'm1', inherit: false, enabled: false, windowsInherited: false, disabledWindows: [{ start: 120, end: 360, enabled: true }], weekendEnabled: false, weekendWindows: [], weekendAvailability: undefined, weekendInherit: undefined, availIndependent: true }, 'inherit:false 带字段 → windowsInherited:false + 段对象（disabledWindows 归一；段对象带 enabled 标志）');
  assert.deepEqual(map.m2, { model: 'm2', inherit: true, enabled: true, windowsInherited: true, disabledWindows: [], weekendEnabled: false, weekendWindows: [], weekendAvailability: undefined, weekendInherit: undefined, availIndependent: false }, 'inherit:true → inherit:true 剥 enabled/disabledWindows');
  assert.deepEqual(map.m3, { model: 'm3', inherit: false, enabled: true, windowsInherited: true, disabledWindows: [], weekendEnabled: false, weekendWindows: [], weekendAvailability: undefined, weekendInherit: undefined, availIndependent: true }, 'inherit:false 字段缺省 → windowsInherited:true（时段继承 provider，语义解耦）');
  assert.equal(map[''], undefined, '空 model 项跳过');
  assert.deepEqual(api.initSwitchApis(null), {}, 'null/非法输入 → {}');
});

test('模型池：apiOverridesOf——编辑态字典 → 存储态数组；inherit:true 只存 model+inherit，inherit:false 带 enabled+格式化时段；时段继承（windowsInherited:true 或未加过时段）不写 disabledWindows 字段，独立空数组保真写 []；码点序；跳过 stale', () => {
  const out = api.apiOverridesOf({
    m1: { model: 'm1', inherit: false, enabled: false, disabledWindows: [{ start: 120, end: 360 }, { start: 360, end: 720 }] },
    m2: { model: 'm2', inherit: true, enabled: true, disabledWindows: [] },
    m3: { model: 'm3', inherit: false, enabled: true, disabledWindows: [{ start: 1320, end: 60 }] },
    staleX: { model: 'staleX', inherit: false, enabled: true, disabledWindows: [], stale: true },
  });
  assert.deepEqual(out, [
    { model: 'm1', inherit: false, enabled: false, disabledWindows: ['02:00-12:00'] },
    { model: 'm2', inherit: true },
    { model: 'm3', inherit: false, enabled: true, disabledWindows: ['22:00-01:00'] },
  ], '码点序 m1<m2<m3；相邻段合并成一段；继承只存 model+inherit；跨零点格式化成 22:00-01:00；stale 项跳过');
  assert.deepEqual(api.apiOverridesOf({}), [], '空字典 → []');
  const decoupled = api.apiOverridesOf({
    a: { model: 'a', inherit: false, enabled: true, windowsInherited: true, disabledWindows: [], weekendAvailability: undefined, weekendInherit: undefined, availIndependent: true },
    b: { model: 'b', inherit: false, enabled: false, windowsInherited: false, disabledWindows: null, weekendAvailability: undefined, weekendInherit: undefined, availIndependent: true },
    c: { model: 'c', inherit: false, enabled: true, windowsInherited: false, disabledWindows: [], weekendAvailability: undefined, weekendInherit: undefined, availIndependent: true },
  });
  assert.deepEqual(decoupled, [
    { model: 'a', inherit: false, enabled: true, availIndependent: true, disabledWindows: [], windowsInherited: true },
    { model: 'b', inherit: false, enabled: false, availIndependent: true, windowsInherited: false },
    { model: 'c', inherit: false, enabled: true, availIndependent: true, disabledWindows: [], windowsInherited: false },
  ], '勾选标记原样带出（availIndependent / windowsInherited）；有数组（含 []＝独立无时段、或继承态保留段）→ 写 disabledWindows；null（从未有自有时段）→ 不写 disabledWindows 字段');
});

test('模型池：buildModelPoolPayload——apis 字典一并写入 payload（继承只存 model+inherit，独立存 enabled+时段）；无覆盖的 provider 不带 apis 字段', () => {
  const payload = api.buildModelPoolPayload({
    apiSwitches: [
      { provider: 'p1', enabled: true, disabledWindows: [], apis: { m1: { model: 'm1', inherit: false, enabled: true, disabledWindows: [{ start: 120, end: 360 }] }, m2: { model: 'm2', inherit: true, enabled: true, disabledWindows: [] } } },
      { provider: 'p2', enabled: false, disabledWindows: [], apis: {} },
    ],
    pools: { logic: [], normal: [], multimodal: [] },
  });
  assert.deepEqual(payload.apiSwitches, [
    { provider: 'p1', enabled: true, disabledWindows: [], apis: [{ model: 'm1', inherit: false, enabled: true, disabledWindows: ['02:00-06:00'] }, { model: 'm2', inherit: true }] },
    { provider: 'p2', enabled: false, disabledWindows: [] },
  ], 'apis 数组按码点序、独立带 enabled+格式化时段、继承只存 model+inherit；无覆盖 provider 不带 apis');
});

test('模型池：setApiOverrideEnabled/WindowsSource/Windows——可用性 ⊥ 时段来源两开关解耦：可用性可独立创建覆盖；切时段独立不写时段字段也不动可用性；时段写入不牵动可用性；切回时段继承保留可用性覆盖', () => {
  let rows = [{ provider: 'p1', enabled: true, disabledWindows: [], apis: {} }];
  // ① 可用性独立（无条目 → 创建覆盖；时段继承 provider，不写时段字段）
  rows = api.setApiOverrideEnabled(rows, 'p1', 'm1', false);
  assert.deepEqual(rows[0].apis.m1, { model: 'm1', inherit: false, enabled: false, windowsInherited: true, disabledWindows: null, weekendEnabled: false, weekendWindows: [], weekendAvailability: undefined, weekendInherit: undefined, availIndependent: true }, '可用性勾选创建覆盖：enabled:false + 时段继承（windowsInherited:true，disabledWindows:null＝从未有过自有时段）');
  assert.deepEqual(api.apiOverridesOf(rows[0].apis), [{ model: 'm1', inherit: false, enabled: false, availIndependent: true, windowsInherited: true }], '保存 payload：时段继承 → 不写 disabledWindows 字段，显式标记勾选态');
  // ② 切时段独立 → 可用性不动（回归用例「切时段独立不改变可用性」）
  rows = api.setApiOverrideWindowsSource(rows, 'p1', 'm1', true);
  assert.equal(rows[0].apis.m1.windowsInherited, false, '时段切独立');
  assert.equal(rows[0].apis.m1.enabled, false, '可用性保持 false（两开关互不牵动）');
  assert.deepEqual(api.apiOverridesOf(rows[0].apis), [{ model: 'm1', inherit: false, enabled: false, availIndependent: true, windowsInherited: false }], '切独立未加时段 → 不写 disabledWindows 字段（混天/诈骗）；windowsInherited:false 显式标记跨重载保留勾选');
  // ③ 独立时段写入（enabled 不牵动）
  rows = api.setApiOverrideWindows(rows, 'p1', 'm1', [{ start: 120, end: 360 }]);
  assert.deepEqual(rows[0].apis.m1.disabledWindows, [{ start: 120, end: 360 }], '独立态时段写入');
  assert.equal(rows[0].apis.m1.enabled, false, '时段写入不牵动可用性（回归用例「改可用性不牵动时段区」的反向对称面）');
  assert.deepEqual(api.apiOverridesOf(rows[0].apis), [{ model: 'm1', inherit: false, enabled: false, availIndependent: true, disabledWindows: ['02:00-06:00'], windowsInherited: false }], '有自有时段 → 写字段');
  // ④ 切回时段继承 → 保留可用性覆盖（脱钩）与已配段（仅保留不生效），windowsInherited:true 标记
  rows = api.setApiOverrideWindowsSource(rows, 'p1', 'm1', false);
  assert.equal(rows[0].apis.m1.windowsInherited, true, '时段切回继承');
  assert.equal(rows[0].apis.m1.enabled, false, '可用性覆盖保留（两开关独立）');
  assert.deepEqual(api.apiOverridesOf(rows[0].apis), [{ model: 'm1', inherit: false, enabled: false, availIndependent: true, disabledWindows: ['02:00-06:00'], windowsInherited: true }], '切回继承 → 段数据保留写字段、windowsInherited:true 标记不生效（重新勾上即恢复）');
  // ⑤ 幂等：时段已继承再切继承 → 原引用；时段已独立再切独立 → 原引用
  const snapshot = JSON.stringify(rows);
  assert.equal(JSON.stringify(api.setApiOverrideWindowsSource(rows, 'p1', 'm1', false)), snapshot, '时段已继承 → 原引用');
  const independent = api.setApiOverrideWindowsSource(rows, 'p1', 'm1', true);
  assert.equal(JSON.stringify(api.setApiOverrideWindowsSource(independent, 'p1', 'm1', true)), JSON.stringify(independent), '时段已独立 → 原引用');
  // ⑥ 可用性翻转只动 enabled，时段来源与时段数据不动
  const before = JSON.stringify(rows);
  rows = api.setApiOverrideEnabled(rows, 'p1', 'm1', true);
  assert.equal(rows[0].apis.m1.enabled, true, '可用性勾选翻转');
  assert.equal(rows[0].apis.m1.windowsInherited, true, '可用性翻转不动时段来源');
  assert.notEqual(JSON.stringify(rows), before, 'enabled 确有变化');
  // ⑦ 时段写入可对无条目行创建独立覆盖；非目标 provider → 原引用
  let rows2 = [{ provider: 'p2', enabled: true, disabledWindows: [], apis: {} }];
  rows2 = api.setApiOverrideWindows(rows2, 'p2', 'mx', [{ start: 0, end: 240 }]);
  assert.deepEqual(rows2[0].apis.mx, { model: 'mx', inherit: false, enabled: true, windowsInherited: false, disabledWindows: [{ start: 0, end: 240 }], weekendEnabled: false, weekendWindows: [], weekendAvailability: undefined, weekendInherit: undefined, availIndependent: false }, '时段写入创建独立覆盖条目');
  assert.equal(api.setApiOverrideWindowsSource(rows, 'pX', 'm9', true), rows, '非目标 provider → 原引用');
  assert.equal(api.setApiOverrideEnabled(rows, 'pX', 'm9', true), rows, '非目标 provider → 原引用');
  assert.equal(api.setApiOverrideWindows(rows, 'pX', 'm9', []), rows, '非目标 provider → 原引用');
});

test('模型池：isProviderExpanded——覆盖优先；未覆盖按勾选状态取默认（勾选展开、未勾折叠）；不在表按未勾折叠', () => {
  const rows = [{ provider: 'p1', enabled: true, disabledWindows: [] }, { provider: 'p2', enabled: false, disabledWindows: [] }];
  assert.equal(api.isProviderExpanded(rows, 'p1'), true, '勾选 → 默认展开');
  assert.equal(api.isProviderExpanded(rows, 'p2'), false, '取消勾选 → 默认折叠');
  assert.equal(api.isProviderExpanded(rows, 'p3'), false, '不在表 → 默认折叠');
  assert.equal(api.isProviderExpanded(rows, 'p2', { p2: true }), true, '用户覆盖展开优先于未勾默认');
  assert.equal(api.isProviderExpanded(rows, 'p1', { p1: false }), false, '用户覆盖折叠优先于勾选默认');
});


test('模型池：addPoolEntry——追加末尾（复合键重复拒绝、空字段拒绝）', () => {
  const base = { logic: [{ provider: 'a', model: 'm-a' }, { provider: 'b', model: 'm-b' }], normal: [], multimodal: [] };
  const added = api.addPoolEntry(base, 'logic', { provider: 'c', model: 'm-c' });
  assert.deepEqual(added.logic, [
    { provider: 'a', model: 'm-a' },
    { provider: 'b', model: 'm-b' },
    { provider: 'c', model: 'm-c', enabled: true },
  ], '追加到列表末尾（新行默认勾选）');
  assert.equal(api.addPoolEntry(base, 'logic', { provider: 'a', model: 'm-a' }), base, '复合键重复拒绝（宿主 assertAllowedModelRoutes 同口径）');
  assert.equal(api.addPoolEntry(base, 'logic', { provider: '', model: 'x' }), base, '空 provider 拒绝');
  assert.equal(api.addPoolEntry(base, 'logic', { provider: 'c', model: '' }), base, '空 model 拒绝');
  assert.equal(api.addPoolEntry(base, 'nope', { provider: 'c', model: 'm-c' }), base, '未知 kind 原引用');
});

test('模型池：poolViewRows——行序＝数组序（固定位置）；未注册组合防御性按 providers 序追加尾部；「无模型」行；宿主清单外条目直接剔除、不显示', () => {
  const providers = [
    { id: 'pb', name: 'PB', models: [{ id: 'mb2' }, { id: 'mb1' }] },
    { id: 'pa', name: 'PA', models: [{ id: 'ma1' }, { id: 'ma2' }] },
    { id: 'pe', name: 'PE', models: [] },          // 空 models、数组无条目 → 「无模型」行
    { id: 'pf', name: 'PF', models: [] },          // 空 models、数组有条目 → 宿主清单无此模型，条目剔除后补「无模型」行
  ];
  const pools = { logic: [
    { provider: 'pa', model: 'ma2' },             // checked, index 0（数组序首）
    { provider: 'pb', model: 'mb2', enabled: false }, // unchecked（在池、灰）, index 1——原位展示，不沉底
    { provider: 'pf', model: 'mf1' },             // 宿主清单里 pf 无模型 → 剔除（不保留 stale）
    { provider: 'pz', model: 'mz' },              // 宿主清单无该 provider → 剔除（不保留 stale）
  ], normal: [], multimodal: [] };
  const rows = api.poolViewRows(pools, 'logic', providers);
  assert.deepEqual(rows.map((r) => `${r.provider}·${r.model}:${r.checked ? 1 : 0}:${r.poolIndex}`), [
    'pa·ma2:1:0', 'pb·mb2:0:1',                               // 行序＝数组序（勾选态不参与排序）；宿主清单外条目已剔除
    'pb·mb1:0:-1', 'pa·ma1:0:-1',                             // 防御性兜底：不在数组的已注册组合按 providers 序追加（pb 先于 pa）
    'pe·:0:-1', 'pf·:0:-1',                                   // 无模型行在尾部
  ], '行序＝pools[kind] 数组序；勾选/取消不改变行位置');
  assert.equal(rows[4].noModel, true, 'pe 无模型且无条目 → noModel 行');
  assert.equal(rows[5].noModel, true, 'pf 的池条目（mf1）被剔除后无行 → 补「无模型」行');
  assert.equal(rows.find((r) => r.provider === 'pz'), undefined, '池内 provider 不在宿主清单 → 条目直接剔除，不再以 stale 行展示');
  assert.equal(rows.find((r) => r.provider === 'pf' && r.model === 'mf1'), undefined, 'provider 在宿主清单但宿主清单里没有该模型 → 组合剔除');
  assert.equal(rows.every((r) => r.stale === false), true, '宿主清单内行 stale 恒 false（stale 展示路径已废除）');
  assert.deepEqual(api.poolViewRows({ logic: [], normal: [], multimodal: [] }, 'logic', []), [], 'providers 空 → 无行（面板显示空态）');
  assert.deepEqual(api.poolViewRows(pools, 'normal', providers).map((r) => `${r.provider}·${r.model}:${r.checked ? 1 : 0}`), [
    'pb·mb2:0', 'pb·mb1:0', 'pa·ma1:0', 'pa·ma2:0', 'pe·:0', 'pf·:0',
  ], '池为空 → 已注册组合全未勾选，按 providers 序兜底（pb 先于 pa；组内 models 序 ma1<ma2）；pe/pf 均无模型行');
});

/* ---------- 宿主清单唯一依据（约定：「宿主清单里面打开没有模型，模型池里出现模型，这就是错。一切模型必须以宿主清单里为准！」） ----------
 * 语义：宿主 providers.list（宿主清单）是唯一权威。池里存了、但宿主清单里没有的条目一律不显示——不保留、不标 stale。
 * 以下用例专门守这条边界：把 lib/client.js 的「跳过」改回「push stale」，这些用例必红。 */

test('宿主清单唯一依据：poolViewRows——宿主清单为空时，池里的 zai-coding-cn 条目返回 0 行（实测复现场景）', () => {
  const pools = { normal: [{ provider: 'zai-coding-cn', model: 'glm-5.3', enabled: true }], logic: [], multimodal: [] };
  const rows = api.poolViewRows(pools, 'normal', []);
  assert.deepEqual(rows, [], '宿主清单（providers.list）为空 → 池里任何条目都不显示；不得保留 stale 行');
});

test('宿主清单唯一依据：poolViewRows——宿主清单只有 deepseek-official/deepseek-chat 时，池里的 zai 条目不出现在结果里', () => {
  const providers = [{ id: 'deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-chat' }] }];
  const pools = { normal: [
    { provider: 'zai-coding-cn', model: 'glm-5.3', enabled: true },
    { provider: 'deepseek-official', model: 'deepseek-chat', enabled: true },
  ], logic: [], multimodal: [] };
  const rows = api.poolViewRows(pools, 'normal', providers);
  assert.deepEqual(rows.map((r) => `${r.provider}·${r.model}`), ['deepseek-official·deepseek-chat'], '宿主清单内条目保留、宿主清单外 zai 条目剔除');
  assert.equal(rows.some((r) => r.provider === 'zai-coding-cn'), false, '结果不含任何 zai 条目');
});

test('宿主清单唯一依据：poolViewRows——provider 在宿主清单但宿主清单里没有该 model（模型下架）→ 该组合剔除', () => {
  const providers = [{ id: 'p1', name: 'P One', models: [{ id: 'm1' }] }];
  const pools = { logic: [
    { provider: 'p1', model: 'm1' },
    { provider: 'p1', model: 'm2' },   // 宿主清单里没有 m2 → 剔除
  ], normal: [], multimodal: [] };
  assert.deepEqual(
    api.poolViewRows(pools, 'logic', providers).map((r) => `${r.provider}·${r.model}`),
    ['p1·m1'],
    '模型级判定：宿主清单有 m1、无 m2 → 只显示 m1，m2 不留 stale 行'
  );
});

test('宿主清单唯一依据：initEditState——stored 里宿主清单没有的 zai 池数据（新键与旧裸 provider 两种形态）→ rows/groups 均为空（实测复现场景）', () => {
  const stored = {
    useSystem: false, configureTeam: true, configureTask: true,
    apis: [
      { name: 'zai-coding-cn::glm-5.3', main: 'zai-coding-cn::glm-5.3', team: '', task: '' },
      { name: 'zai-coding-cn', main: 'zai-coding-cn', team: 'zai-coding-cn', task: '' },
    ]
  };
  const state = api.initEditState(stored, []);
  assert.deepEqual(state.rows, [], '宿主清单为空 → 不建任何行；不得以 stale 行保留池数据');
  assert.deepEqual(state.groups, [], '宿主清单为空 → 不建任何旧 provider 组（stale 组已废除）');
});

test('宿主清单唯一依据：initEditState——provider 在宿主清单但 model 下架 → 该行不建，同 provider 宿主清单内 model 正常建行', () => {
  const stored = { useSystem: true, configureTeam: false, configureTask: false, apis: [
    { name: 'p1::m2', main: 'p1::m2', team: '', task: '' },
  ] };
  const state = api.initEditState(stored, [{ id: 'p1', name: 'P One', models: [{ id: 'm1' }] }]);
  assert.deepEqual(state.rows.map((r) => r.name), ['p1::m1'], '宿主清单只有 m1 → m2 行剔除，仅剩 m1');
  assert.equal(state.rows.find((r) => r.name === 'p1::m2'), undefined, '宿主清单里没有的模型不显示');
});

test('模型池：expandPoolList——存储条目在前保序保 enabled；缺失组合按 providers 序追加；去重与非法剥除；宿主已删模型自动移除（约定）', () => {
  const providers = [
    { id: 'pb', models: [{ id: 'mb2' }, { id: 'mb1' }] },
    { id: 'pa', models: [{ id: 'ma1' }, { id: 'ma2' }] },
    { id: 'pe', models: [] },                     // 无 models → 不追加
  ];
  const stored = [
    { provider: 'pa', model: 'ma2' },             // 存储条目保持在前（顺序不变）
    { provider: 'pb', model: 'mb2', enabled: false }, // enabled:false 保留
    { provider: '', model: 'x' },                 // 非法：空 provider → 剥除
    { provider: 'pa', model: 'ma2' },             // 重复复合键 → 去重（首个保留）
    { provider: 'pz', model: 'mz' },              // providers 外（目录不可得）→ 保留（防误删；宿主不可达时不能判已删）
    { provider: 'pa', model: 'ma-gone' },         // provider 在清单且 models 已知，但不含 ma-gone → 自动移除
  ];
  assert.deepEqual(api.expandPoolList(stored, providers), [
    { provider: 'pa', model: 'ma2', enabled: true },
    { provider: 'pb', model: 'mb2', enabled: false },
    { provider: 'pz', model: 'mz', enabled: true },
    { provider: 'pb', model: 'mb1', enabled: false },
    { provider: 'pa', model: 'ma1', enabled: false },
  ], '存储在前（保序保 enabled、非法剥除、重复去重）＋宿主目录已知且不含的 model 自动移除（ma-gone）＋清单外/目录不可得的保留（pz）＋缺失组合按 providers 序追加且标 enabled:false（pb 先于 pa）；已有组合不重复追加；空 models 的 pe 不追加');
  assert.deepEqual(api.expandPoolList([], providers).filter((e) => e.provider === 'pe'), [], '无 models 的 provider 不产生行');
  // providers 未知/空（宿主不可达、首开无数据）→ 保留全部存储条目，防误删用户配置
  assert.deepEqual(api.expandPoolList([{ provider: 'pz', model: 'mz' }, { provider: 'a', model: 'm1' }], []), [
    { provider: 'pz', model: 'mz', enabled: true }, { provider: 'a', model: 'm1', enabled: true },
  ], 'providers 空 → 不剔除（无依据判 stale，防误删）');
  // provider 在清单但未带 models 字段（宿主未返回该 provider 目录）→ 其存储条目保留，不误判已删
  assert.deepEqual(api.expandPoolList([{ provider: 'px', model: 'mx', enabled: false }], [{ id: 'px', name: 'PX' }]), [
    { provider: 'px', model: 'mx', enabled: false },
  ], 'provider 缺 models 字段 → 目录不可得，保留（防误删）');
  assert.deepEqual(api.expandPoolList([{ provider: 'a', model: 'm1' }, { provider: 'a', model: 'm1', enabled: false }], []), [
    { provider: 'a', model: 'm1', enabled: true },
  ], '存储内重复复合键去重（首个保留——服务端 normalize 同拒重复路由）');
  assert.deepEqual(api.expandPoolList(null, []), [], '非数组输入 → 空数组');
});

test('模型池：平铺行序——行序＝数组序（未勾行原位不沉底）；跨 provider 拖动改变数组序（「全局池不能按 provider 聚类分块，因为要能够给 api 排顺序」）', () => {
  const providers = [
    { id: 'pa', models: [{ id: 'ma1' }, { id: 'ma2' }] },
    { id: 'pb', models: [{ id: 'mb1' }] },
  ];
  // 人工含 enabled:false 的数组（存储保留未启用项）：验证 poolViewRows 未勾行原位展示不沉底
  const pools = { logic: [
    { provider: 'pa', model: 'ma1', enabled: true },
    { provider: 'pa', model: 'ma2', enabled: false },
    { provider: 'pb', model: 'mb1', enabled: false },
  ], normal: [], multimodal: [] };
  let rows = api.poolViewRows(pools, 'logic', providers);
  assert.deepEqual(rows.map((r) => `${r.provider}·${r.model}`), ['pa·ma1', 'pa·ma2', 'pb·mb1'], '平铺行序＝数组序：无组头概念，行按数组次序一线排开');
  assert.deepEqual(rows.map((r) => (r.checked ? 1 : 0)), [1, 0, 0], '已勾/未勾混排：未勾行原位展示、不沉底');
  // 跨 provider 拖动：把 pb·mb1（数组下标 2）拖到 pa·ma1（下标 0）之前 → 数组序真实改变，行跨 provider 交错
  const dragged = api.dropPoolEntry(pools, 'logic', 2, 0);
  assert.deepEqual(dragged.logic.map((e) => `${e.provider}·${e.model}:${e.enabled !== false ? 1 : 0}`), ['pb·mb1:0', 'pa·ma1:1', 'pa·ma2:0'], 'dropPoolEntry 产出跨 provider 新数组序：pb 行插到 pa 行之前（无块约束）');
  rows = api.poolViewRows(dragged, 'logic', providers);
  assert.deepEqual(rows.map((r) => `${r.provider}·${r.model}`), ['pb·mb1', 'pa·ma1', 'pa·ma2'], '平铺行序＝拖后数组序：pb 行真实排在 pa 行前（组头废除，不再按 provider 聚块）');
  // 再拖：pa·ma2（下标 2）到数组首 → 三行 pa-pb-pa 交错，未勾行在最前（勾选态与位置解耦）
  const interlaced = api.dropPoolEntry(dragged, 'logic', 2, 0);
  rows = api.poolViewRows(interlaced, 'logic', providers);
  assert.deepEqual(rows.map((r) => `${r.provider}·${r.model}:${r.checked ? 1 : 0}`), ['pa·ma2:0', 'pb·mb1:0', 'pa·ma1:1'], '三行跨 provider 完全交错（pa-pb-pa）；未勾行原位不沉底');
});

test('模型池：setPoolEntryChecked——在池原位翻转 enabled（其他行索引不变，勾选零移动）、全量数组勾选不追加、空字段拒绝', () => {
  const base = { logic: [{ provider: 'a', model: 'm-a' }, { provider: 'b', model: 'm-b' }], normal: [], multimodal: [] };
  const off = api.setPoolEntryChecked(base, 'logic', 'a', 'm-a', false);
  assert.deepEqual(off.logic, [{ provider: 'a', model: 'm-a', enabled: false }, { provider: 'b', model: 'm-b' }], '在池取消：enabled=false、顺序不变');
  const back = api.setPoolEntryChecked(off, 'logic', 'a', 'm-a', true);
  assert.deepEqual(back.logic, [{ provider: 'a', model: 'm-a', enabled: true }, { provider: 'b', model: 'm-b' }], '重新勾选回原位');
  assert.equal(api.setPoolEntryChecked(base, 'logic', 'a', 'm-a', true), base, '已勾选再勾 → 原引用');
  const appended = api.setPoolEntryChecked(base, 'logic', 'c', 'm-c', true);
  assert.deepEqual(appended.logic[2], { provider: 'c', model: 'm-c', enabled: true }, '不在池勾选（防御路径）→ 追加末尾');
  assert.equal(api.setPoolEntryChecked(base, 'logic', 'c', 'm-c', false), base, '不在池取消 → 原引用');
  assert.equal(api.setPoolEntryChecked(base, 'logic', '', 'm-c', true), base, '空 provider 拒绝');
  assert.equal(api.setPoolEntryChecked(base, 'logic', 'c', '', true), base, '空 model 拒绝');
  assert.equal(api.togglePoolEntry(base, 'logic', 9, false), base, 'togglePoolEntry 越界索引原引用');
  // 勾选零移动（固定位置）：勾选未勾行 → 该行原位 enabled=true，其余行原样
  const providers = [{ id: 'a', models: [{ id: 'm-a' }, { id: 'm-a2' }] }, { id: 'b', models: [{ id: 'm-b' }] }];
  // 人工含 enabled:false 项（存储保留未启用项）：full.logic = [a·m-a(true), a·m-a2(false), b·m-b(false)]
  const full = { logic: [
    { provider: 'a', model: 'm-a', enabled: true },
    { provider: 'a', model: 'm-a2', enabled: false },
    { provider: 'b', model: 'm-b', enabled: false },
  ], normal: [], multimodal: [] };
  const on = api.setPoolEntryChecked(full, 'logic', 'a', 'm-a2', true);
  assert.deepEqual(on.logic.map((e) => `${e.provider}:${e.model}:${e.enabled}`), ['a:m-a:true', 'a:m-a2:true', 'b:m-b:false'], '勾选第 2 行原位启用，首尾行索引与值不变');
  const offAgain = api.setPoolEntryChecked(on, 'logic', 'a', 'm-a2', false);
  assert.deepEqual(offAgain.logic.map((e) => `${e.provider}:${e.model}:${e.enabled}`), ['a:m-a:true', 'a:m-a2:false', 'b:m-b:false'], '取消同理：原位翻回 false，行不移动');
  const poolView = api.poolViewRows(on, 'logic', providers);
  assert.deepEqual(poolView.map((r) => `${r.provider}·${r.model}:${r.checked ? 1 : 0}`), ['a·m-a:1', 'a·m-a2:1', 'b·m-b:0'], 'poolViewRows 行序＝数组序：勾选前后展示位置零移动');
});

test('模型池拖动：arrayMove——后移（from<to）元素按目标位插入', () => {
  const base = ['a', 'b', 'c', 'd'];
  assert.deepEqual(api.arrayMove(base, 1, 3), ['a', 'c', 'd', 'b'], 'b 从 1 移到 3');
  assert.deepEqual(api.arrayMove(base, 0, 3), ['b', 'c', 'd', 'a'], '首行移到尾');
});

test('模型池拖动：arrayMove——前移（from>to）元素按目标位插入', () => {
  const base = ['a', 'b', 'c', 'd'];
  assert.deepEqual(api.arrayMove(base, 3, 1), ['a', 'd', 'b', 'c'], 'd 从 3 移到 1');
  assert.deepEqual(api.arrayMove(base, 3, 0), ['d', 'a', 'b', 'c'], '末行移到首');
});

test('模型池拖动：arrayMove——同位置原样（同引用返回）', () => {
  const base = ['a', 'b', 'c', 'd'];
  assert.equal(api.arrayMove(base, 2, 2), base, 'from===to 返回同引用');
});

test('模型池拖动：arrayMove——越界/非法参数不动作', () => {
  const base = ['a', 'b', 'c', 'd'];
  assert.equal(api.arrayMove(base, -1, 2), base, 'from 下界越界原样');
  assert.equal(api.arrayMove(base, 0, 4), base, 'to 上界越界原样');
  assert.equal(api.arrayMove(base, 0, 99), base, 'to 大越界原样');
  assert.equal(api.arrayMove(base, 1.5, 2), base, '非整数 from 原样');
  assert.equal(api.arrayMove(base, 0, 2.5), base, '非整数 to 原样');
  assert.deepEqual(api.arrayMove(['x'], 0, 0), ['x'], '单元素池不变且可断言');
  assert.deepEqual(api.arrayMove([], 0, 0), [], '空数组原样');
});

test('模型池拖动：dropPoolEntry——onDrop 处理器产出新数组顺序正确（arrayMove 各向）', () => {
  const pools = {
    logic: [{ provider: 'a', model: 'ma' }, { provider: 'b', model: 'mb' }, { provider: 'c', model: 'mc' }],
    normal: [{ provider: 'n1', model: 'mn1' }, { provider: 'n2', model: 'mn2' }, { provider: 'n3', model: 'mn3' }],
    multimodal: [{ provider: 'z', model: 'mz' }],
  };
  // onDrop 处理器等价路径：setPools(prev => dropPoolEntry(prev, kind, from, to))
  const dropDown = (prev) => api.dropPoolEntry(prev, 'logic', 0, 2);
  assert.deepEqual(dropDown(pools).logic.map((e) => e.model), ['mb', 'mc', 'ma'], '首行拖到末尾 → [b,c,a]');
  const dropUp = (prev) => api.dropPoolEntry(prev, 'normal', 2, 0);
  assert.deepEqual(dropUp(pools).normal.map((e) => e.model), ['mn3', 'mn1', 'mn2'], '末行拖到首 → [n3,n1,n2]');
});

test('模型池拖动：dropPoolEntry——三池独立互不影响', () => {
  const logic = [{ provider: 'a', model: 'ma' }, { provider: 'b', model: 'mb' }];
  const normal = [{ provider: 'n1', model: 'mn1' }, { provider: 'n2', model: 'mn2' }];
  const multimodal = [{ provider: 'z', model: 'mz' }];
  const pools = { logic, normal, multimodal };
  const out = api.dropPoolEntry(pools, 'logic', 0, 1);
  assert.deepEqual(out.logic, [{ provider: 'b', model: 'mb' }, { provider: 'a', model: 'ma' }], '逻辑池拖后顺序变');
  assert.equal(out.normal, normal, '普通池保持原引用，不受影响');
  assert.equal(out.multimodal, multimodal, '多模态池保持原引用，不受影响');
  assert.notEqual(out, pools, '返回新 pools 对象');
});

test('模型池拖动：dropPoolEntry——越界/同位置原样，且不产生新 pools', () => {
  const pools = {
    logic: [{ provider: 'a', model: 'ma' }, { provider: 'b', model: 'mb' }],
    normal: [], multimodal: [],
  };
  assert.equal(api.dropPoolEntry(pools, 'logic', -1, 0), pools, 'from 越界原样');
  assert.equal(api.dropPoolEntry(pools, 'logic', 0, 5), pools, 'to 越界原样');
  assert.equal(api.dropPoolEntry(pools, 'logic', 1, 1), pools, '同位置原样');
  assert.equal(api.dropPoolEntry(pools, 'normal', 0, 1), pools, '空池拖动原样');
});

test('模型池：exportAllowedModelsFromPool 导出普通池为 allowedModels（顺序保持、复合 provider/model、剥 enabled:false 未勾条目）', () => {
  const exported = api.exportAllowedModelsFromPool([
    { provider: 'zai-coding-cn', model: 'glm-5' },
    { provider: 'deepseek-official', model: 'deepseek-chat', enabled: false },
    { provider: '', model: 'x' },
    null,
  ]);
  assert.deepEqual(exported, [
    { provider: 'zai-coding-cn', model: 'glm-5' },
  ], '无效行与 enabled:false 未勾条目剥离（allowedModels＝宿主允许列表，未勾不写回）、顺序保持');
  assert.deepEqual(api.exportAllowedModelsFromPool([]), []);
});

test('模型池：apiSwitchState 只读徽标三态（on/off/window）——disabledWindows 口径；表外自动可用（约定）', () => {
  const rows = [
    { provider: 'on', enabled: true, disabledWindows: [] },
    { provider: 'off', enabled: false, disabledWindows: [] },
    { provider: 'win', enabled: true, disabledWindows: [{ start: 0, end: 1439 }] },
  ];
  const now = new Date(2026, 10, 30, 12, 0); // 12:00 落在 00:00-23:59 禁用段内
  assert.equal(api.apiSwitchState(rows, 'on', now), 'on');
  assert.equal(api.apiSwitchState(rows, 'off', now), 'off');
  assert.equal(api.apiSwitchState(rows, 'win', now), 'window', '落在禁用段 → 非时段');
  assert.equal(api.apiSwitchState([...rows, { provider: 'win2', enabled: true, disabledWindows: [{ start: 1080, end: 1200 }] }], 'win2', now), 'on', '18:00-20:00 禁用，12:00 可用');
  assert.equal(api.apiSwitchState([...rows, { provider: 'win3', enabled: true, disabledWindows: ['22:00-06:00'] }], 'win3', now), 'on', '字串形态也能判');
  assert.equal(api.apiSwitchState(rows, 'nope', now), 'on', '表外未登记→自动可用（旧 unmanaged 不可用已废）');
  // 空表＝全放行（与服务端 computeCandidates 同口径）：一个开关都没登记时所有 provider 视为可用。
  // 若不这样，预览页会显示「该类任务当前无可用 API」，而真实路由是全放行，两个结论相反。
  assert.equal(api.apiSwitchState([], 'anything', now), 'on', '空开关表→全部可用');
  assert.equal(api.apiSwitchState(null, 'anything', now), 'on', '开关表缺席→全部可用');
  assert.equal(api.apiSwitchState(undefined, 'anything', now), 'on', '开关表 undefined→全部可用');
});

/* ---------- 禁用段纯函数（客户端镜像；用例与 tests/model-pool.test.mjs 服务端用例同组对照） ---------- */
const minOf = (h, m = 0) => h * 60 + m;
const seg = (start, end) => ({ start, end });

test('禁用段镜像：parseTimeSegment/formatTimeSegment——合法段、跨零点、24:00 终点；零长/越界/非法 → null', () => {
  assert.deepEqual(api.parseTimeSegment('02:00-06:00'), seg(120, 360));
  assert.deepEqual(api.parseTimeSegment('22:00-06:00'), seg(1320, 360), '跨零点原样保留');
  assert.deepEqual(api.parseTimeSegment('22:00-24:00'), seg(1320, 1440), '24:00 终点');
  assert.deepEqual(api.parseTimeSegment('00:00-24:00'), seg(0, 1440), '全天禁用');
  assert.deepEqual(api.parseTimeSegment('2:00-6:00'), seg(120, 360), '单位数宽松');
  for (const bad of ['02:00-02:00', '24:00-06:00', '02:00-24:30', '02:00-25:00', '02:60-06:00', '2-6:00', '02-06', '', null, 42, ['02:00-06:00']]) {
    assert.equal(api.parseTimeSegment(bad), null, `应拒绝：${JSON.stringify(bad)}`);
  }
  assert.equal(api.formatTimeSegment(seg(1320, 1440)), '22:00-24:00', '1440 → 24:00');
  assert.equal(api.formatTimeSegment(api.parseTimeSegment('2:5-6:00')), '02:05-06:00', '补零');
});

test('禁用段镜像：mergeDisabledSegments——重叠/相邻合并、跨零点拆合、首尾接回、全天；isMinuteInSegments；availableSegmentsOf', () => {
  assert.deepEqual(api.mergeDisabledSegments([seg(720, 780), seg(780, 840)]), [seg(720, 840)], '相邻合并');
  assert.deepEqual(api.mergeDisabledSegments([seg(720, 840), seg(780, 900)]), [seg(720, 900)], '重叠合并');
  assert.deepEqual(api.mergeDisabledSegments([seg(1320, 120), seg(1380, 60)]), [seg(1320, 120)], '跨零点段合并');
  assert.deepEqual(api.mergeDisabledSegments([seg(1380, 1440), seg(0, 60)]), [seg(1380, 60)], '23:00-24:00 ∪ 00:00-01:00 → 23:00-01:00');
  assert.deepEqual(api.mergeDisabledSegments([seg(1320, 1440), seg(0, 360), seg(360, 390)]), [seg(1320, 390)], '22:00-24:00 ∪ 00:00-06:00 ∪ 06:00-06:30 → 22:00-06:30');
  assert.deepEqual(api.mergeDisabledSegments([seg(0, 720), seg(720, 1440)]), [seg(0, 1440)], '相接覆盖全天 → 一段');
  assert.deepEqual(api.mergeDisabledSegments([seg(0, 100), seg(200, 300), seg(1300, 1440)]), [seg(200, 300), seg(1300, 100)], '首尾接回跨零点，中间保持、按起点序');
  assert.deepEqual(api.mergeDisabledSegments([seg(300, 300), seg(120, 360)]), [seg(120, 360)], '零长忽略');
  assert.deepEqual(api.mergeDisabledSegments(['02:00-06:00', '05:00-07:00']), [seg(120, 420)], '字串输入也可（存储态）');
  assert.deepEqual(api.mergeDisabledSegments([]), []);
  assert.deepEqual(api.mergeDisabledSegments(null), []);
  const two = [seg(120, 360), seg(1320, 60)];
  assert.equal(api.isMinuteInSegments(two, 120), true); assert.equal(api.isMinuteInSegments(two, 359), true); assert.equal(api.isMinuteInSegments(two, 360), false);
  assert.equal(api.isMinuteInSegments(two, 1320), true); assert.equal(api.isMinuteInSegments(two, 30), true); assert.equal(api.isMinuteInSegments(two, 60), false);
  assert.equal(api.isMinuteInSegments(two, 720), false); assert.equal(api.isMinuteInSegments([], 720), false); assert.equal(api.isMinuteInSegments(two, NaN), false);
  assert.deepEqual(api.availableSegmentsOf([]), [seg(0, 1440)]);
  assert.deepEqual(api.availableSegmentsOf([seg(120, 360)]), [seg(0, 120), seg(360, 1440)], '02:00-06:00 禁用 → 可用 00:00-02:00, 06:00-24:00');
  assert.deepEqual(api.availableSegmentsOf([seg(1320, 480)]), [seg(480, 1320)], '22:00-08:00 禁用 → 可用 08:00-22:00');
  assert.deepEqual(api.availableSegmentsOf([seg(0, 1440)]), [], '全天禁用 → 无可用段');
});

test('禁用段镜像：legacyWindowToDisabled/disabledSegmentsOfSwitch/availableLabelOf——旧 window 取补集；新字段优先；aria 文案', () => {
  assert.deepEqual(api.legacyWindowToDisabled('09:00-18:00'), [seg(1080, 540)], '可用 09-18 → 禁用 18:00-09:00');
  assert.deepEqual(api.legacyWindowToDisabled('22:00-06:00'), [seg(360, 1320)], '可用 22-06 → 禁用 06:00-22:00');
  assert.deepEqual(api.legacyWindowToDisabled('09:00-09:00'), [], '旧口径全天 → 无禁用');
  assert.deepEqual(api.legacyWindowToDisabled(null), []); assert.deepEqual(api.legacyWindowToDisabled('25:00-99:00'), []);
  assert.deepEqual(api.disabledSegmentsOfSwitch({ window: '09:00-18:00' }), [seg(1080, 540)], '只有旧字段 → 补集');
  assert.deepEqual(api.disabledSegmentsOfSwitch({ disabledWindows: ['02:00-06:00'], window: '09:00-18:00' }), [seg(120, 360)], '新字段优先');
  assert.deepEqual(api.disabledSegmentsOfSwitch({}), []); assert.deepEqual(api.disabledSegmentsOfSwitch(null), []);
  assert.equal(api.availableLabelOf([]), tz('time.allDay'));
  assert.equal(api.availableLabelOf([seg(120, 360)]), '00:00-02:00, 06:00-24:00');
  assert.equal(api.availableLabelOf([seg(1320, 480)]), '08:00-22:00');
  assert.equal(api.availableLabelOf([seg(0, 1440)]), '', '全天禁用 → 无可用段文案为空');
});

test('禁用段镜像：pickDefaultDisabledSegment——无段 02:00-06:00；有段取重叠最少的 4 小时窗；setSegmentBound 钳位与相撞退步；比例映射', () => {
  assert.deepEqual(api.pickDefaultDisabledSegment([]), seg(120, 360), '默认 02:00-06:00');
  assert.deepEqual(api.pickDefaultDisabledSegment([seg(60, 600)]), seg(600, 840), '02:00-06:00 被占 → 从 10:00 起最空的 4 小时');
  assert.deepEqual(api.pickDefaultDisabledSegment([seg(120, 360)]), seg(360, 600), '02:00-06:00 被占 → 06:00-10:00 零重叠（并列取最早）');
  assert.deepEqual(api.pickDefaultDisabledSegment([seg(0, 1440)]), seg(0, 240), '全天被占 → 任何窗都满叠，取最早');
  assert.deepEqual(api.setSegmentBound([seg(120, 360)], 0, 'start', 180), [seg(180, 360)]);
  assert.deepEqual(api.setSegmentBound([seg(120, 360)], 0, 'start', 360), [seg(355, 360)], '同日段起点撞终点 → 退到终点前一步（不越过）');
  assert.deepEqual(api.setSegmentBound([seg(120, 360)], 0, 'start', 400), [seg(400, 360)], '起点越过终点 → 跨零点段（环形语义）');
  assert.deepEqual(api.setSegmentBound([seg(1320, 60)], 0, 'start', 60), [seg(65, 60)], '跨零点段起点撞终点 → 退到终点后一步（保持跨零点）');
  assert.deepEqual(api.setSegmentBound([seg(1320, 60)], 0, 'end', 1320), [seg(1320, 1315)], '跨零点段终点撞起点 → 退到起点前一步');
  assert.deepEqual(api.setSegmentBound([seg(120, 360)], 0, 'end', 120), [seg(120, 125)], '同日段终点撞起点 → 退到起点后一步');
  assert.deepEqual(api.setSegmentBound([seg(120, 360)], 0, 'start', -50), [seg(0, 360)], '起点下钳 0');
  assert.deepEqual(api.setSegmentBound([seg(120, 360)], 0, 'start', 2000), [seg(1439, 360)], '起点上钳 1439（越过终点即跨零点）');
  assert.deepEqual(api.setSegmentBound([seg(120, 360)], 0, 'end', 2000), [seg(120, 1440)], '终点上钳 1440');
  assert.deepEqual(api.setSegmentBound([seg(120, 360)], 0, 'end', -5), [seg(120, 5)], '终点下钳 5（越过起点即跨零点段 02:00→00:05，环形语义）');
  const single = [seg(120, 360)];
  assert.equal(api.setSegmentBound(single, 3, 'start', 180), single, 'index 越界原引用');
  assert.equal(api.ratioOfMinute(720), 0.5); assert.equal(api.ratioOfMinute(1440), 1); assert.equal(api.ratioOfMinute(-1), 0);
  assert.equal(api.minuteFromPointer(180, 0, 1440), 180, 'x/width → 分钟（5 分钟步进）');
  assert.equal(api.minuteFromPointer(183, 0, 1440), 185, '四舍五入到步进');
  assert.equal(api.minuteFromPointer(-10, 0, 1440), 0); assert.equal(api.minuteFromPointer(9999, 0, 1440), 1440);
  assert.equal(api.minuteFromPointer(9999, 0, 1440, 1439), 1439, 'maxMinute 钳位');
  assert.equal(api.minuteFromPointer(500, 0, 0), 0, 'width 0 不除零');
});

/** 模型池面板 hook cells 索引（ModelPoolDialog hook 顺序；useLife 先 useState@0 再 useEffect@1，
 *  故 open 在 index 2，与一阶段 ApiPoolDialog 的 dialogCells 同理）。
 *  重构：原 addKind/addProvider/addModel/switchProvider(12-15) 随「添加 API」表单删除而移除，后续索引前移 4；
 *  尾部新增 sliderDrag(29)/grabbed(30)/boundDrafts(31，禁用段起止手输编辑态)/expandedOverrides(32，总开关 provider 块折叠覆盖)。
 *  独立「agent 类型映射」页取消「添加映射」行后 presetAddName/presetAddKind/presetNotice 三 hook 移除，后续索引前移 3。 */
function modelDialogCells() {
  return {
    life: 0, open: 2, loading: 3, error: 4, toast: 5, apiSwitches: 6, pools: 7,
    allowedSource: 8, allowedRevision: 9, syncHint: 10, busy: 11, providers: 12,
    dragFrom: 13, dragOver: 14,
    presetMap: 15, presetLoaded: 16, presetDirty: 17, presetCandidates: 18,
    activeTab: 19, dirty: 20,
    // 焦点管理（B 席审查高危 #1/#2 修复）：useRef dialogRef(21)、useRef returnFocus(22)；keydown 监听依赖 [open, dirty] 每次重注册
    dialogRef: 21, returnFocus: 22,
    sessionPools: 23, previewSessionId: 24, previewSeat: 25,
    sliderDrag: 26, grabbed: 27, boundDrafts: 28,
    expandedOverrides: 29, // 总开关 provider 块折叠覆盖（手动展开/折叠偏好，追加的约定）
    killDisabled: 30, killBusy: 31, // 停用插件开关镜像＋set 在途（追加，尾部保索引）
    catalogVersionRef: 32, catalogStale: 33, // 模型库跟随：上次见过的 config.version（useRef）＋ dirty 暂缓提示（useState）
    // 载入 effect:34、轮询 effect:35、焦点 effect:36、拉取 effect:37（既有四个 useEffect，占位无名）；
    silentNotices: 38, silentBusy: 39, // 静默重试提示镜像＋set 在途（追加，组件全部 hook 之后＝真尾部保索引）
    disabledWindowCache: 40, // 禁用时段按序号缓存镜像（追加，真尾部保索引）
    apiStatus: 41, // API 最近调用状态红绿灯：apiStatus.list 镜像（键 provider::model → {lastOutcome, at, error?}；追加，真尾部保索引）
    apiSectionCollapsed: 43, // API 时段编辑区次级折叠（纯 UI 态，键 provider\0model；追加在 dayTab:42 之后＝真尾部保索引；dayTab 本身由周末回归用例以裸 cell 42 直填）
  };
}
function renderModelDialog(harness, { open = true } = {}) {
  if (open === true) harness.cells[2] = { value: true };
  current = harness;
  harness.beginRender();
  return api.ModelPoolDialog();
}
/** 收集全部 pool-row 的摘要（文档序）：provider·model | checked | draggable | handle aria-label。 */
function poolRowSummaries(tree) {
  return findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'pool-row').map((r) => ({
    key: `${r.p['data-provider']}·${r.p['data-model']}`,
    checked: r.p['data-checked'] === 'true',
    draggable: r.p.draggable === true,
    stale: r.p['data-stale'] === 'true',
    handle: findNode(r, (n) => n.p?.['data-dsh-model-pool'] === 'drag-handle')?.p?.['aria-label'] ?? null,
    handleOff: findNode(r, (n) => n.p?.['data-dsh-model-pool'] === 'drag-handle-off') !== undefined,
    checkbox: findNode(r, (n) => n.p?.['data-dsh-model-pool'] === 'pool-checkbox'),
    badge: texts(findNode(r, (n) => typeof n.p?.style?.borderRadius === 'string' && n.p.style.fontSize === '11px') ?? { c: [] }).join(''),
  }));
}

test('模型池面板渲染：portal 独立浮层（mask＋dialog）；六选项卡栏；逻辑型页平铺行序＝数组序（无组头，兜底行追加尾部）且无添加表单/▲▼；总开关页每 provider 一行带时间条', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.apiSwitches] = { value: [
    { provider: 'p1', enabled: true, disabledWindows: [] },
    { provider: 'p2', enabled: false, disabledWindows: [] },
  ] };
  harness.cells[index.pools] = { value: {
    logic: [{ provider: 'p1', model: 'm1' }],
    normal: [{ provider: 'p2', model: 'm2' }],
    multimodal: [],
  } };
  harness.cells[index.providers] = { value: [
    { id: 'p1', name: 'P One', models: [{ id: 'm1' }, { id: 'm1b' }] },
    { id: 'p2', name: 'P Two', models: [{ id: 'm2' }] },
  ] };
  const tree = renderModelDialog(harness);
  assert.equal(typeName(tree.t), 'Portal', '必须经 createPortal 渲染为独立浮层');
  const mask = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'mask');
  const dialog = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'dialog');
  assert.ok(mask, '找不到遮罩');
  assert.equal(mask.p.style.position, 'fixed');
  assert.ok(dialog, '找不到面板容器');
  assert.match(dialog.p['aria-label'], new RegExp(esc(tz('settings.title'))));
  assert.equal(dialog.p.style.width, 'min(720px, 94vw)', '面板定宽');
  const tabTexts = texts(findNode(tree, (n) => n.p?.role === 'tablist')).join(' ');
  for (const label of [tz('kind.logic'), tz('kind.normal'), tz('kind.multimodal'), tz('tab.mapping'), tz('switch.title'), tz('tab.preview')]) {
    assert.match(tabTexts, new RegExp(label), `选项卡栏应含 ${label}`);
  }
  // 默认逻辑型页：行序＝数组序＋兜底尾部（此 harness 直塞未展开数组）——p1·m1（数组内、可拖、手柄 aria 正确）在前，
  // p1·m1b / p2·m2 为防御性兜底行（poolIndex=-1，不可拖）；平铺无组头
  const logicTexts = texts(tree).join(' ');
  has(logicTexts, tz('pool.logic'), '默认页显示逻辑型池');
  has(logicTexts, tz('pool.count', { checked: 1, total: 3 }), '计数：已勾选 1 / 共 3');
  assert.doesNotMatch(logicTexts, /未勾选项灰显在下方/, '「未勾选项灰显在下方」旧分组文案已废除');
  const heads = findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'pool-group-head');
  assert.equal(heads.length, 0, '组头废除：平铺列表无「provider 名＋N 项（M 启用）」组头行');
  assert.doesNotMatch(logicTexts, /项（\d 启用）/, '组头计数文案「N 项（M 启用）」不再出现');
  const rows = poolRowSummaries(tree);
  assert.deepEqual(rows.map((r) => r.key), ['p1·m1', 'p1·m1b', 'p2·m2'], '三行＝平铺数组序（数组行在前，兜底行按 providers 序追加尾部）');
  assert.deepEqual(rows.map((r) => r.checked), [true, false, false]);
  assert.deepEqual(rows.map((r) => r.draggable), [true, false, false], '数组行可拖；兜底行（不在数组）不可拖');
  assert.equal(rows[0].handle, tz('identity.roleKind', { role: tz('pool.dragHandle', { name: "p1" }), kind: "m1" }), '手柄 aria-label＝「拖动排序 <provider> · <model>」');
  assert.equal(rows[0].handleOff, false);
  assert.deepEqual(rows.slice(1).map((r) => r.handleOff), [true, true], '兜底行手柄为占位（aria-hidden）');
  has(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'drag-handle').p.title, tz('pool.handleTitle'), '手柄 title');
  assert.equal(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'drag-handle').p.style.cursor, 'grab', '手柄 cursor: grab');
  has(rows[0].badge, tz('badge.on'), 'p1 勾选且总开关可用 → 徽标「可用」');
  has(rows[1].badge, tz('badge.poolUnchecked'), '未勾选 → 徽标「未勾选」');
  has(rows[2].badge, tz('badge.poolUnchecked'), '未勾选行即使总开关关闭也显示「未勾选」');
  // ▲▼ 与 × 删除、添加表单已移除
  assert.equal(findNode(tree, (n) => typeName(n.t) === 'button' && /^上移 /.test(String(n.p?.['aria-label'] ?? ''))), undefined, '无 ▲ 上移按钮');
  assert.equal(findNode(tree, (n) => typeName(n.t) === 'button' && /^下移 /.test(String(n.p?.['aria-label'] ?? ''))), undefined, '无 ▼ 下移按钮');
  assert.equal(findNode(tree, (n) => typeName(n.t) === 'button' && /^从.*删除/.test(String(n.p?.['aria-label'] ?? ''))), undefined, '无 × 删除按钮');
  assert.equal(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'add'), undefined, '无「添加 API」卡片');
  assert.equal(/添加 API|加入列表末尾/.test(logicTexts), false, '页面无添加表单文案');
  // 切到普通页：p2 在池且勾选，但总开关关闭 → 行尾徽标「已关闭」
  harness.cells[index.activeTab] = { value: 'normal' };
  const normalTree = renderModelDialog(harness);
  const normalRows = poolRowSummaries(normalTree);
  assert.equal(normalRows[0].key, 'p2·m2', '普通页显示 p2 · m2（已勾选在上）');
  has(normalRows[0].badge, tz('badge.off'), '总开关关闭的 provider 在池行显示「已关闭」徽标（只读展示）');
  assert.equal(normalRows.length, 3, '普通页同样全量 3 行');
  // 切到总开关页：每个已注册 provider 一行，带勾选＋时间条（无 time input、无添加开关下拉）
  harness.cells[index.activeTab] = { value: 'switches' };
  const switchTree = renderModelDialog(harness);
  const switchTexts = texts(switchTree).join(' ');
  assert.match(switchTexts, new RegExp(esc(tz('switch.title'))));
  const switchRows = findAll(switchTree, (n) => n.p?.['data-dsh-model-pool'] === 'switch-row');
  assert.deepEqual(switchRows.map((r) => r.p['data-provider']), ['p1', 'p2'], '总开关页按 providers 原序完整展示');
  assert.equal(types(switchTree).filter((t) => t === 'input' && false).length, 0, '占位');
  assert.equal(findAll(switchTree, (n) => typeName(n.t) === 'input' && n.p?.type === 'time').length, 0, '不再有 time input');
  assert.equal(findNode(switchTree, (n) => n.p?.['data-dsh-model-pool'] === 'add-switch-select'), undefined, '无「添加 API 开关」下拉');
  const bars = findAll(switchTree, (n) => n.p?.['data-dsh-model-pool'] === 'time-bar');
  assert.equal(bars.length, 2, '每行一条时间条');
  assert.equal(bars[0].p.role, 'img');
  assert.equal(bars[0].p['aria-label'], tz('time.apiAvailable', { name: "p1", ranges: tz('time.allDay') }), '无禁用段 → aria「全天」');
  assert.equal(bars[0].p.style.backgroundColor, '#1f7a47', '可用底色＝绿 #1f7a47（约定「绿和灰」＋同日 12:06「配色改成明度差更大的」；与禁用灰 #d9d9d9 WCAG 对比 3.78:1，旧 #3fae6a↔#a6a6a6 仅 1.15:1）');
  assert.equal(findAll(switchTree, (n) => n.p?.['data-segment'] !== undefined).length, 0, '无禁用段 → 无灰段');
  assert.equal(findAll(switchTree, (n) => n.p?.['data-dsh-model-pool'] === 'slider-handle').length, 0, '无禁用段 → 无滑块');
  assert.equal(findAll(switchTree, (n) => n.p?.['data-dsh-model-pool'] === 'add-segment').length, 2, '每行一个「+ 禁用时段」');
  const sliders = findAll(switchTree, (n) => n.p?.['data-dsh-model-pool'] === 'availability-slider' && n.p['data-model'] === undefined);
  assert.deepEqual(sliders.map((s) => [s.p['aria-label'], s.p['data-value']]), [[tz('avail.aria', { owner: "p1" }), 'on'], [tz('avail.aria', { owner: "p2" }), 'off']], '三档滑块 aria 落容器、档位取 apiSwitches（三档滑块取代布尔勾选框）');
  assert.equal(switchRows[1].p.style.opacity, '0.45', '不勾＝整行灰');
});

test('模型池面板：池页勾选——在池原位翻转（行位置零移动）、不在池追加末尾并置脏；手柄 Alt+↓ 移到相邻数组行；未勾选的数组行同样可拖（固定位置）', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.apiSwitches] = { value: [] };
  harness.cells[index.pools] = { value: { logic: [{ provider: 'a', model: 'ma' }, { provider: 'b', model: 'mb', enabled: false }, { provider: 'c', model: 'mc' }], normal: [], multimodal: [] } };
  harness.cells[index.providers] = { value: [{ id: 'a', models: [{ id: 'ma' }, { id: 'ma2' }] }, { id: 'b', models: [{ id: 'mb' }] }, { id: 'c', models: [{ id: 'mc' }] }] };
  harness.cells[index.dirty] = { value: false };
  let tree = renderModelDialog(harness);
  let rows = poolRowSummaries(tree);
  assert.deepEqual(rows.map((r) => r.key), ['a·ma', 'b·mb', 'c·mc', 'a·ma2'], '文档序＝数组序平铺：数组行 a·ma/b·mb/c·mc 按数组序，兜底 a·ma2 追加尾部（组头废除，不再聚回 a 组）');
  assert.deepEqual(rows.map((r) => r.draggable), [true, true, true, false], '数组行全部可拖（含未勾选 b·mb）；兜底行 a·ma2（不在数组）不可拖');
  // 勾选不在池的 a·ma2 → 追加末尾 enabled:true，置脏（行序不变）
  rows.find((r) => r.key === 'a·ma2').checkbox.p.onChange({ target: { checked: true } });
  assert.deepEqual(harness.cells[index.pools].value.logic, [{ provider: 'a', model: 'ma' }, { provider: 'b', model: 'mb', enabled: false }, { provider: 'c', model: 'mc' }, { provider: 'a', model: 'ma2', enabled: true }], '追加到末尾');
  assert.equal(harness.cells[index.dirty].value, true, '勾选算改动');
  // 取消在池的 c·mc（数组 index 2）→ enabled=false，数组与行序都不变
  tree = renderModelDialog(harness);
  rows = poolRowSummaries(tree);
  assert.deepEqual(rows.map((r) => r.key), ['a·ma', 'b·mb', 'c·mc', 'a·ma2'], '勾选 a·ma2 后行序不变（零移动；a·ma2 勾选后入数组仍占原位尾部）');
  rows.find((r) => r.key === 'c·mc').checkbox.p.onChange({ target: { checked: false } });
  assert.deepEqual(harness.cells[index.pools].value.logic.map((e) => `${e.provider}:${e.enabled}`), ['a:undefined', 'b:false', 'c:false', 'a:true'], '取消置 false 不删行、原位翻转');
  // 重新勾选 b·mb → 原位（第 2 位）
  tree = renderModelDialog(harness);
  rows = poolRowSummaries(tree);
  rows.find((r) => r.key === 'b·mb').checkbox.p.onChange({ target: { checked: true } });
  assert.equal(harness.cells[index.pools].value.logic[1].enabled, true, '重新勾选回原位');
  // 手柄键盘：Alt+ArrowDown 把 a·ma（池 index 0）移到相邻数组行 b·mb 之后（不再跳过未勾选项）
  tree = renderModelDialog(harness);
  const handleA = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'drag-handle' && n.p['aria-label'] === tz('identity.roleKind', { role: tz('pool.dragHandle', { name: "a" }), kind: "ma" }));
  let prevented = false;
  handleA.p.onKeyDown({ key: 'ArrowDown', altKey: true, preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.deepEqual(harness.cells[index.pools].value.logic.map((e) => e.provider), ['b', 'a', 'c', 'a'], 'a·ma 与相邻的 b·mb 交换（固定位置下相邻行即交换位）');
  // 未勾选行（c·mc）有拖放处理器（固定位置：全部数组行可拖）
  tree = renderModelDialog(harness);
  rows = poolRowSummaries(tree);
  const unchecked = rows.find((r) => !r.checked);
  assert.ok(unchecked, '存在未勾选行');
  assert.equal(unchecked.draggable, true, '未勾选的数组行同样可拖（固定位置）');
  assert.notEqual(unchecked.handle, null, '未勾选行有真实手柄（aria-label）');
  // 无 Alt 的方向键不动作
  const handleB = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'drag-handle' && n.p['aria-label'] === tz('identity.roleKind', { role: tz('pool.dragHandle', { name: "b" }), kind: "mb" }));
  assert.ok(handleB, '未勾选的 b·mb 也有手柄');
  const before = harness.cells[index.pools].value;
  handleB.p.onKeyDown({ key: 'ArrowUp', altKey: false, preventDefault: () => {} });
  assert.equal(harness.cells[index.pools].value, before, '无 Alt 不动');
  handleB.p.onKeyDown({ key: 'ArrowUp', altKey: true, preventDefault: () => {} });
  assert.equal(harness.cells[index.pools].value, before, 'b·mb 已在数组首位，Alt+↑ 越界不动');
  // Alt+↑ 把 a·ma（池 index 1）移到相邻前一行 b 之前
  const handleA2 = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'drag-handle' && n.p['aria-label'] === tz('identity.roleKind', { role: tz('pool.dragHandle', { name: "a" }), kind: "ma" }));
  handleA2.p.onKeyDown({ key: 'ArrowUp', altKey: true, preventDefault: () => {} });
  assert.deepEqual(harness.cells[index.pools].value.logic.map((e) => e.provider), ['a', 'b', 'c', 'a'], 'Alt+↑：a·ma 移到 b 之前');
  // 键盘拖放惯例：Enter 拿起（aria-pressed=true）→ ↓ 移动一位 → Enter 放下；Esc 也放下
  tree = renderModelDialog(harness);
  let handleA3 = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'drag-handle' && n.p['aria-label'] === tz('identity.roleKind', { role: tz('pool.dragHandle', { name: "a" }), kind: "ma" }));
  assert.equal(handleA3.p['aria-pressed'], 'false', '未拿起');
  handleA3.p.onKeyDown({ key: 'Enter', preventDefault: () => {} });
  assert.deepEqual(harness.cells[index.grabbed].value, { kind: 'logic', index: 0 }, 'Enter 拿起');
  tree = renderModelDialog(harness);
  handleA3 = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'drag-handle' && n.p['aria-label'] === tz('identity.roleKind', { role: tz('pool.dragHandle', { name: "a" }), kind: "ma" }));
  assert.equal(handleA3.p['aria-pressed'], 'true', '拿起态 aria-pressed=true');
  assert.equal(handleA3.p.style.cursor, 'grabbing', '拿起态光标');
  handleA3.p.onKeyDown({ key: 'ArrowDown', preventDefault: () => {} });
  assert.deepEqual(harness.cells[index.pools].value.logic.map((e) => e.provider), ['b', 'a', 'c', 'a'], '拿起后 ↓ 与相邻行交换（无需 Alt）');
  assert.deepEqual(harness.cells[index.grabbed].value, { kind: 'logic', index: 1 }, '拿起态跟随新位置');
  findNode(renderModelDialog(harness), (n) => n.p?.['data-dsh-model-pool'] === 'drag-handle' && n.p['aria-label'] === tz('identity.roleKind', { role: tz('pool.dragHandle', { name: "a" }), kind: "ma" })).p.onKeyDown({ key: 'ArrowDown', preventDefault: () => {} });
  assert.deepEqual(harness.cells[index.pools].value.logic.map((e) => e.provider), ['b', 'c', 'a', 'a'], '再 ↓ 与 c·mc（数组行，不再跳过）交换，落到 a·ma2 之前');
  findNode(renderModelDialog(harness), (n) => n.p?.['data-dsh-model-pool'] === 'drag-handle' && n.p['aria-label'] === tz('identity.roleKind', { role: tz('pool.dragHandle', { name: "a" }), kind: "ma" })).p.onKeyDown({ key: 'Escape', preventDefault: () => {} });
  assert.equal(harness.cells[index.grabbed].value, null, 'Esc 放下');
  // 放下后无 Alt 的方向键不动作
  const before2 = harness.cells[index.pools].value;
  findNode(renderModelDialog(harness), (n) => n.p?.['data-dsh-model-pool'] === 'drag-handle' && n.p['aria-label'] === tz('identity.roleKind', { role: tz('pool.dragHandle', { name: "a" }), kind: "ma" })).p.onKeyDown({ key: 'ArrowUp', altKey: false, preventDefault: () => {} });
  assert.equal(harness.cells[index.pools].value, before2, '放下后方向键不动');
});

test('模型池面板：空态——providers 为空且无池行 → 池页与总开关页均显示「当前没有已注册的 API」；models 为空的 provider 显示「（无模型）」且不可勾', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.apiSwitches] = { value: [] };
  harness.cells[index.pools] = { value: { logic: [], normal: [], multimodal: [] } };
  harness.cells[index.providers] = { value: [] };
  let tree = renderModelDialog(harness);
  assert.equal(texts(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'pool-empty')).join(''), tz('switch.empty'), '池页空态');
  harness.cells[index.activeTab] = { value: 'switches' };
  tree = renderModelDialog(harness);
  assert.equal(texts(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'switch-empty')).join(''), tz('switch.empty'), '总开关页空态');
  // models 为空且池内无该 provider → 「（无模型）」行，checkbox disabled
  harness.cells[index.activeTab] = { value: 'logic' };
  harness.cells[index.providers] = { value: [{ id: 'px', name: 'PX', models: [] }] };
  tree = renderModelDialog(harness);
  const rows = poolRowSummaries(tree);
  assert.deepEqual(rows.map((r) => r.key), ['px·'], '一行 provider、model 空');
  assert.equal(rows[0].checkbox.p.disabled, true, '无模型 → 不可勾');
  has(rows[0].checkbox.p['aria-label'], tz('identity.roleKind', { role: "px", kind: tz('common.noModel') }), 'aria 文案点明无模型');
  assert.equal(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'pool-empty'), undefined, '有 provider 行时不再显示空态');
});

/** 取总开关页某 provider 的滑块（side=start|end，第 index 段）。 */
function sliderOf(tree, provider, index, side) {
  return findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'slider-handle' && n.p['data-provider'] === provider && n.p['data-index'] === index && n.p['data-side'] === side)[0];
}
/** 模拟指针事件：条 rect 为 {left:0,width:1440}（1px＝1 分钟），currentTarget.parentElement 即条。 */
function pointerEvent(clientX) {
  return {
    clientX, pointerId: 1, buttons: 1,
    preventDefault() {},
    currentTarget: { setPointerCapture() {}, parentElement: { getBoundingClientRect: () => ({ left: 0, width: 1440 }) } },
  };
}
/** 取总开关页某 provider 第 index 段的起/止手输文本框（side=start|end）与其下 role=alert 提示。 */
function boundOf(tree, provider, index, side) {
  return findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'segment-bound' && n.p['data-provider'] === provider && n.p['data-index'] === index && n.p['data-side'] === side)[0];
}
function boundAlertOf(tree, provider, index, side) {
  return findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'segment-bound-alert' && n.p['data-provider'] === provider && n.p['data-index'] === index && n.p['data-side'] === side)[0];
}

test('总开关页：所有 provider 一视同仁渲染可用性滑块行（约定；三档滑块）——无「未登记」徽标；存储缺失的 provider 由 initModelPoolState 自动登记后与其他行同形', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.activeTab] = { value: 'switches' };
  harness.cells[index.providers] = { value: [{ id: 'p1', name: 'P One' }, { id: 'p2', name: 'P Two' }] };
  // 模拟 initModelPoolState 自动登记后的编辑态（p2 新加 → 自动 enabled:true）
  harness.cells[index.apiSwitches] = { value: [{ provider: 'p1', enabled: true, disabledWindows: [] }, { provider: 'p2', enabled: true, disabledWindows: [] }] };
  harness.cells[index.dirty] = { value: false };
  const tree = renderModelDialog(harness);
  const rows = findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'switch-row');
  assert.deepEqual(rows.map((r) => r.p['data-provider']), ['p1', 'p2'], '逐 provider 一行完整展示');
  assert.equal(findAll(tree, (n) => n.p?.['data-unregistered'] === 'true').length, 0, '无「未登记」态——所有行同形');
  assert.equal(findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'switch-unregistered-badge').length, 0, '无「未登记」徽标');
  const sliders = findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'availability-slider' && n.p['data-model'] === undefined);
  assert.deepEqual(sliders.map((s) => s.p['data-value']), ['on', 'on'], 'p2 与 p1 同样有可用性滑块（自动登记＝可用档，可管理）');
  assert.equal(findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'time-bar').length, 2, 'p2 与 p1 同样有时间条（可设禁用时段）');
  assert.equal(harness.cells[index.dirty].value, false, '渲染不改 apiSwitches、不置脏');
});

test('总开关页时间条：p2 与 p1 同有可用性滑块（无「未登记」差别待遇；三档滑块）、p1 点中档→不可用翻转「+ 禁用时段」加 02:00-06:00 段（两滑块 role=slider 含时刻 aria、灰段、aria 文案）；拖滑块改边界；键盘可调；× 删段', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.activeTab] = { value: 'switches' };
  harness.cells[index.apiSwitches] = { value: [{ provider: 'p1', enabled: true, disabledWindows: [] }, { provider: 'p2', enabled: true, disabledWindows: [] }] };
  harness.cells[index.providers] = { value: [{ id: 'p1', name: 'P One' }, { id: 'p2', name: 'P Two' }] };
  harness.cells[index.dirty] = { value: false };
  let tree = renderModelDialog(harness);
  // 所有 provider 同形：p2 与 p1 都有可用性滑块（「未登记」概念已废除）
  const sliders = findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'availability-slider' && n.p['data-model'] === undefined);
  assert.deepEqual(sliders.map((s) => s.p['data-value']), ['on', 'on'], 'p2 与 p1 同样有滑块');
  assert.equal(findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'switch-unregistered-badge').length, 0, '无「未登记」徽标');
  assert.equal(harness.cells[index.dirty].value, false, '打开不动不改 apiSwitches、不置脏');
  // p1 点中档 → enabled:false（禁用段不动；三档滑块点哪去哪）
  availTick(availSliderOf(tree, 'p1'), 'off').p.onClick({ stopPropagation() {} });
  assert.deepEqual(harness.cells[index.apiSwitches].value[0], { provider: 'p1', enabled: false, disabledWindows: [] }, '在表点中档 → 翻转为不可用');
  assert.equal(harness.cells[index.dirty].value, true);
  availTick(availSliderOf(renderModelDialog(harness), 'p1'), 'on').p.onClick({ stopPropagation() {} });
  // + 禁用时段 → 默认 02:00-06:00
  tree = renderModelDialog(harness);
  findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'add-segment')[0].p.onClick();
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].disabledWindows, [seg(120, 360)], '新增默认段 02:00-06:00');
  tree = renderModelDialog(harness);
  const bar = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'time-bar' && n.p['data-segment'] === undefined && n.p.role === 'img');
  assert.equal(bar.p['aria-label'], tz('time.apiAvailable', { name: "p1", ranges: "00:00-02:00, 06:00-24:00" }), 'aria 文案列出可用段');
  const gray = findAll(bar, (n) => n.p?.['data-segment'] !== undefined);
  assert.deepEqual(gray.map((g) => g.p['data-segment']), ['02:00-06:00'], '灰段一段');
  assert.equal(gray[0].p.style.left, `${(120 / 1440) * 100}%`, '灰段 left 与起点比例对齐');
  assert.equal(gray[0].p.style.width, `${(api.ratioOfMinute(360) - api.ratioOfMinute(120)) * 100}%`, '灰段宽度＝段长比例（与滑块同一映射）');
  assert.match(gray[0].p.style.backgroundImage, /repeating-linear-gradient/, '禁用段叠斜纹（色盲友好：不只靠颜色）');
  assert.equal(gray[0].p.style.borderLeft, '1px solid #333', '段边界 1px 深色线');
  const start = sliderOf(tree, 'p1', 0, 'start');
  const end = sliderOf(tree, 'p1', 0, 'end');
  assert.ok(start && end, '一段两滑块');
  assert.equal(start.p.role, 'slider');
  assert.equal(start.p.tabIndex, 0, '滑块可聚焦（键盘可达）');
  assert.equal(start.p['aria-label'], tz('seg.apiSliderAria', { name: "p1", index: "1", side: tz('seg.side.start'), time: "02:00" }), '滑块 aria-label 含时刻');
  assert.equal(end.p['aria-label'], tz('seg.apiSliderAria', { name: "p1", index: "1", side: tz('seg.side.end'), time: "06:00" }));
  assert.equal(start.p['aria-valuemin'], 0); assert.equal(start.p['aria-valuemax'], 1435); assert.equal(start.p['aria-valuenow'], 120); assert.equal(start.p['aria-valuetext'], '02:00');
  assert.equal(end.p['aria-valuemin'], 5); assert.equal(end.p['aria-valuemax'], 1440); assert.equal(end.p['aria-valuenow'], 360);
  assert.equal(start.p.style.left, `${(120 / 1440) * 100}%`, '滑块中心与段起点同一比例（对齐）');
  assert.equal(end.p.style.left, `${(360 / 1440) * 100}%`, '滑块中心与段终点同一比例');
  assert.equal(start.p.style.border, '2px solid #222', '滑块深色边框，绿/灰两段都对比清晰');
  // 阴阳配色：手柄两半＝它面朝的那一侧；中缝 1px #222；不再单色白芯
  const yinYang = (left, right) => `linear-gradient(90deg, ${left} 0 calc(50% - 0.5px), #222 calc(50% - 0.5px) calc(50% + 0.5px), ${right} calc(50% + 0.5px) 100%)`;
  assert.equal(start.p.style.backgroundColor, undefined, '手柄不再单色白芯（改阴阳 gradient）');
  assert.equal(start.p.style.backgroundImage, yinYang('#1f7a47', '#d9d9d9'), '起点滑块：左半绿（面朝左侧可用段）右半灰（面朝右侧禁用段）');
  assert.equal(end.p.style.backgroundImage, yinYang('#d9d9d9', '#1f7a47'), '终点滑块：左半灰右半绿（与起点镜像）');
  // 拖起点：pointerdown 落在 03:00（x=180）→ start=180；pointermove 到 04:00 → 240；pointerup 结束
  start.p.onPointerDown(pointerEvent(180));
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].disabledWindows, [seg(180, 360)], '按下即改边界');
  start.p.onPointerMove(pointerEvent(240));
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].disabledWindows, [seg(240, 360)], '拖动中实时改边界');
  start.p.onPointerUp({});
  start.p.onPointerMove(pointerEvent(300));
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].disabledWindows, [seg(240, 360)], '松开后 move 不动作');
  // 键盘：起点 → 5 分钟；Shift+→ 1 小时；Home 到 0；终点 End 到 1440（24:00）
  tree = renderModelDialog(harness);
  sliderOf(tree, 'p1', 0, 'start').p.onKeyDown({ key: 'ArrowLeft', preventDefault: () => {} });
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].disabledWindows, [seg(235, 360)], '← 5 分钟');
  sliderOf(renderModelDialog(harness), 'p1', 0, 'start').p.onKeyDown({ key: 'ArrowRight', shiftKey: true, preventDefault: () => {} });
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].disabledWindows, [seg(295, 360)], 'Shift+→ 1 小时');
  sliderOf(renderModelDialog(harness), 'p1', 0, 'start').p.onKeyDown({ key: 'Home', preventDefault: () => {} });
  sliderOf(renderModelDialog(harness), 'p1', 0, 'end').p.onKeyDown({ key: 'End', preventDefault: () => {} });
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].disabledWindows, [seg(0, 1440)], 'Home/End 到两端 → 00:00-24:00');
  // 跨零点：起点拖到 22:00（1320）、终点在 06:00（360）→ 渲染两段灰 22:00-24:00 与 00:00-06:00，aria 08:00-22:00 之外的补集
  harness.cells[index.apiSwitches] = { value: [{ provider: 'p1', enabled: true, disabledWindows: [seg(1320, 60)] }] };
  tree = renderModelDialog(harness);
  const bar2 = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'time-bar' && n.p.role === 'img');
  assert.equal(bar2.p['aria-label'], tz('time.apiAvailable', { name: "p1", ranges: "01:00-22:00" }), '跨零点禁用段 → 可用 01:00-22:00');
  assert.deepEqual(findAll(bar2, (n) => n.p?.['data-segment'] !== undefined).map((g) => g.p['data-segment']), ['22:00-24:00', '00:00-01:00'], '跨零点拆两段绘制');
  assert.equal(sliderOf(tree, 'p1', 0, 'start').p.style.left, `${(1320 / 1440) * 100}%`, '起点滑块在 22:00');
  assert.equal(sliderOf(tree, 'p1', 0, 'end').p.style.left, `${(60 / 1440) * 100}%`, '终点滑块在 01:00（左端块右沿）');
  // 跨零点段阴阳配色与普通段同一规则：右端块（22:00-24:00）起点滑块左绿右灰；左端块（00:00-01:00）终点滑块左灰右绿
  assert.equal(sliderOf(tree, 'p1', 0, 'start').p.style.backgroundImage, yinYang('#1f7a47', '#d9d9d9'), '跨零点·起点滑块：左半绿右半灰');
  assert.equal(sliderOf(tree, 'p1', 0, 'end').p.style.backgroundImage, yinYang('#d9d9d9', '#1f7a47'), '跨零点·终点滑块：左半灰右半绿');
  // 段标签与 ×：标签「禁用段 1」＋起止两枚输入框（跨零点原值 22:00 / 01:00，不拆）；删段 → []
  const chip = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'segment-chip');
  assert.equal(chip.p['data-segment'], '22:00-01:00', '芯片带段值标记（跨零点一段）');
  assert.deepEqual([boundOf(tree, 'p1', 0, 'start')?.p.value, boundOf(tree, 'p1', 0, 'end')?.p.value], ['22:00', '01:00'], '段标签起止输入框显示原值');
  findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'remove-segment').p.onClick();
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].disabledWindows, [], '× 删段');
  assert.equal(findNode(renderModelDialog(harness), (n) => n.p?.['data-dsh-model-pool'] === 'slider-handle'), undefined, '删后无滑块');
  // 再加一段：02:00-06:00 已空 → 默认落 02:00-06:00；再加第二段 → 取最空 4 小时
  // （先清空缓存镜像：前面的 Home/End·跨零点·删段路径已把 22:00-01:00 记进缓存槽 0——「删了再建回填」是新行为，
  //  此处测的是无缓存时的默认落点；回填行为另有专测）
  harness.cells[index.disabledWindowCache] = { value: {} };
  findAll(renderModelDialog(harness), (n) => n.p?.['data-dsh-model-pool'] === 'add-segment')[0].p.onClick();
  harness.cells[index.disabledWindowCache] = { value: {} };
  findAll(renderModelDialog(harness), (n) => n.p?.['data-dsh-model-pool'] === 'add-segment')[0].p.onClick();
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].disabledWindows, [seg(120, 360), seg(360, 600)], '两段：默认段＋最空段 06:00-10:00');
  tree = renderModelDialog(harness);
  assert.equal(findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'slider-handle').length, 4, '两段四滑块');
  assert.equal(findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'segment-chip').length, 2, '两段标签');
  assert.deepEqual(findAll(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'time-bar' && n.p.role === 'img'), (n) => n.p?.['data-segment'] !== undefined).map((g) => g.p['data-segment']), ['02:00-10:00'], '绘制时相邻段合并为一段灰');
  assert.equal(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'time-bar' && n.p.role === 'img').p['aria-label'], tz('time.apiAvailable', { name: "p1", ranges: "00:00-02:00, 10:00-24:00" }), '合并后可用段文案');
  // 保存：payload 归一成串
  const payload = api.buildModelPoolPayload({ apiSwitches: harness.cells[index.apiSwitches].value, pools: { logic: [], normal: [], multimodal: [] } });
  assert.deepEqual(payload.apiSwitches[0].disabledWindows, ['02:00-10:00'], '保存前合并相邻段并格式化');
});

test('总开关页段标签：起止为可手输文本框（约定「禁用段的两个时间点允许手动输入，这样更精确」）——受控值取段数据、aria/形态；输到一半不写回、输全即写回；blur/Enter 合法写回；非法恢复并 role=alert；起止相同拒绝；滑块与输入框互相同步；跨零点段显示原值', () => {
  // ① 纯函数 parseBoundInput：与服务端 validateTimeSegment 同口径（格式 / 起点上限 23:59 / 终点 24 只接受 24:00 / 起止须不同）
  assert.deepEqual(api.parseBoundInput('02:00', 'start', 360), { ok: true, minute: 120 });
  assert.deepEqual(api.parseBoundInput('2:05', 'end', 120), { ok: true, minute: 125 }, '小时可单位数（分钟两位）');
  assert.deepEqual(api.parseBoundInput(' 24:00 ', 'end', 120), { ok: true, minute: 1440 }, '终点 24:00 合法（首尾空白 trim）');
  assert.deepEqual(api.parseBoundInput('24:00', 'start', 360), { ok: false, errorKey: 'bound.format', error: tz('bound.format') }, '起点 24:00 拒绝（服务端 start out of range 同口径）');
  assert.deepEqual(api.parseBoundInput('24:30', 'end', 120), { ok: false, errorKey: 'bound.format', error: tz('bound.format') }, '24 只接受 24:00');
  for (const bad of ['02:', '0200', '2:0', '02:5', '25:00', '02:60', 'abc', '', '   ', null, 42, ['02:00']]) {
    assert.deepEqual(api.parseBoundInput(bad, 'start', 360), { ok: false, errorKey: 'bound.format', error: tz('bound.format') }, `${JSON.stringify(bad)} 应判格式非法`);
  }
  assert.deepEqual(api.parseBoundInput('06:00', 'start', 360), { ok: false, errorKey: 'bound.same', error: tz('bound.same') }, '起点＝现有终点 → 拒绝（服务端 must differ 同口径）');
  assert.deepEqual(api.parseBoundInput('02:00', 'end', 120), { ok: false, errorKey: 'bound.same', error: tz('bound.same') }, '终点侧同理');
  // ② 形态：一段两枚 type=text 输入框，受控 value 从段数据算，aria/尺寸/等宽/居中；芯片文案只剩标签、「-」、×
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.activeTab] = { value: 'switches' };
  harness.cells[index.apiSwitches] = { value: [{ provider: 'p1', enabled: true, disabledWindows: [seg(120, 360)] }] };
  harness.cells[index.providers] = { value: [{ id: 'p1', name: 'P One' }] };
  harness.cells[index.dirty] = { value: false };
  harness.cells[index.boundDrafts] = { value: {} };
  let tree = renderModelDialog(harness);
  const chip = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'segment-chip');
  assert.equal(chip.p['data-segment'], '02:00-06:00', '芯片带段值标记');
  const start = boundOf(tree, 'p1', 0, 'start');
  const end = boundOf(tree, 'p1', 0, 'end');
  assert.ok(start && end, '一段两枚输入框');
  assert.equal(typeName(start.t), 'input');
  assert.equal(start.p.type, 'text', 'type=text（非 time/timepicker，HH:MM 直输）');
  assert.equal(start.p.value, '02:00', '起点值从段数据算（formatMinute，不从滑块像素反推）');
  assert.equal(end.p.value, '06:00');
  assert.equal(start.p['aria-label'], tz('seg.boundAria', { index: "1", side: tz('seg.side.start') }), 'aria-label 为固定边界标签（不带 provider、不带时刻——值由 input 自读，标签不随输入过期）');
  assert.equal(end.p['aria-label'], tz('seg.boundAria', { index: "1", side: tz('seg.side.end') }));
  assert.equal(start.p['data-provider'], 'p1', 'provider 语境走 data-provider 供定位');
  assert.equal(start.p.inputMode, 'text');
  assert.equal(start.p.size, 5);
  assert.equal(start.p.style.width, '58px'); // 1.0.24 由 52px 加宽（HH:MM 不贴边），随共用样式 MP.segBoundInput 更新
  assert.match(start.p.style.fontFamily, /monospace/, '等宽字体');
  assert.equal(start.p.style.textAlign, 'center');
  assert.equal(start.p.autoComplete, 'off');
  assert.deepEqual(texts(chip).map((t) => t.trim()).filter((t) => t !== ''), [tz('seg.chipLabel', { index: "1" }), '-', '×'], '芯片文案：标签、分隔符、×；时刻进输入框不再作纯文本');
  assert.equal(findNode(chip, (n) => n.p?.role === 'alert'), undefined, '无错误时无 alert');
  assert.equal(start.p.disabled, false);
  // ③ 输入中只记本地编辑态：数据不写回、不算改动；输入框显示原文；另一端不受影响
  start.p.onChange({ target: { value: '03:' } });
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].disabledWindows, [seg(120, 360)], '输入到一半（"03:"）不写回、不归一');
  assert.equal(harness.cells[index.dirty].value, false, '输入中不算改动');
  tree = renderModelDialog(harness);
  assert.equal(boundOf(tree, 'p1', 0, 'start').p.value, '03:', '输入框显示本地编辑态原文');
  assert.equal(boundOf(tree, 'p1', 0, 'end').p.value, '06:00', '另一端不受影响');
  // ④ 非法输入 blur → 不写回、恢复显示当前值、aria-invalid、框下 role=alert 红字「格式 HH:MM」；另一端无提示
  boundOf(tree, 'p1', 0, 'start').p.onBlur();
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].disabledWindows, [seg(120, 360)], '非法输入不写回');
  assert.equal(harness.cells[index.dirty].value, false, '非法输入不算改动');
  tree = renderModelDialog(harness);
  const restored = boundOf(tree, 'p1', 0, 'start');
  assert.equal(restored.p.value, '02:00', '非法 → 恢复为当前段值');
  assert.equal(restored.p['aria-invalid'], 'true');
  assert.equal(restored.p.style.border, '1px solid #c0392b', '非法态输入框边框转红（aria-invalid 的视觉对应）');
  const alert = boundAlertOf(tree, 'p1', 0, 'start');
  assert.ok(alert, '输入框下有 role=alert');
  assert.equal(alert.p.role, 'alert');
  assert.equal(texts(alert).join(''), tz('bound.format'));
  assert.equal(alert.p.style.color, '#c0392b', '红字（同 inlineError 色）');
  assert.equal(boundAlertOf(tree, 'p1', 0, 'end'), undefined, '另一端无提示');
  // 提示落在输入框外盒内（输入框正下方）
  const box = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'segment-bound-box' && n.p['data-side'] === 'start');
  assert.deepEqual(box.c.map((n) => n.p?.['data-dsh-model-pool']), ['segment-bound', 'segment-bound-alert'], '外盒纵向：输入框在上、提示在下');
  assert.equal(box.p.style.flexDirection, 'column');
  // 未改动再次 blur → 幂等不动作、提示保留
  restored.p.onBlur();
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].disabledWindows, [seg(120, 360)], '无编辑的 blur 不写回');
  assert.ok(boundAlertOf(renderModelDialog(harness), 'p1', 0, 'start'), '未改动就离开 → 提示保留');
  // ⑤ 合法输入 Enter → 写回、清本地态与提示、置脏；滑块跟随（同一数据源）
  boundOf(renderModelDialog(harness), 'p1', 0, 'start').p.onChange({ target: { value: '3:00' } });
  tree = renderModelDialog(harness);
  assert.equal(boundOf(tree, 'p1', 0, 'start').p.value, '3:00', '输入中显示原文');
  assert.equal(boundAlertOf(tree, 'p1', 0, 'start'), undefined, '重新输入即清提示');
  let prevented = false;
  boundOf(tree, 'p1', 0, 'start').p.onKeyDown({ key: 'Enter', preventDefault() { prevented = true; } });
  assert.equal(prevented, true, 'Enter 不提交表单');
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].disabledWindows, [seg(180, 360)], 'Enter 合法写回（3:00 → 180 分钟，单位数小时宽松）');
  assert.equal(harness.cells[index.dirty].value, true, '写回算改动');
  tree = renderModelDialog(harness);
  assert.equal(boundOf(tree, 'p1', 0, 'start').p.value, '03:00', '写回后受控值＝段数据补零形态');
  assert.equal(boundOf(tree, 'p1', 0, 'start').p['aria-invalid'], undefined);
  assert.equal(boundOf(tree, 'p1', 0, 'start').p.style.border, '1px solid #333', '写回后边框回默认色');
  assert.equal(boundAlertOf(tree, 'p1', 0, 'start'), undefined);
  assert.equal(sliderOf(tree, 'p1', 0, 'start').p['aria-valuenow'], 180, '滑块值跟随输入框');
  assert.equal(sliderOf(tree, 'p1', 0, 'start').p['aria-valuetext'], '03:00');
  // 非 Enter 键不额外动作；IME 合成中的输入不即时写回（输全即写回）；合成中 Enter 不提交
  boundOf(tree, 'p1', 0, 'end').p.onChange({ target: { value: '07:00' } });
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].disabledWindows, [seg(180, 420)], '输全即写回 07:00（起不等 Enter）');
  const afterLive = harness.cells[index.apiSwitches].value[0].disabledWindows;
  tree = renderModelDialog(harness);
  const noPrevent = () => { assert.fail('不应 preventDefault'); };
  boundOf(tree, 'p1', 0, 'end').p.onKeyDown({ key: 'a', preventDefault: noPrevent });
  boundOf(tree, 'p1', 0, 'end').p.onKeyDown({ key: 'Enter', nativeEvent: { isComposing: true }, preventDefault: noPrevent });
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].disabledWindows, afterLive, '非 Enter 键 / 合成中 Enter 不再改状态');
  boundOf(tree, 'p1', 0, 'end').p.onChange({ target: { value: '07:30' }, nativeEvent: { isComposing: true } });
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].disabledWindows, afterLive, 'IME 合成中的 onChange 不写回');
  assert.equal(boundOf(renderModelDialog(harness), 'p1', 0, 'end').p.value, '07:30', '编辑态保留（合成中的原文）');
  boundOf(renderModelDialog(harness), 'p1', 0, 'end').p.onChange({ target: { value: '07:00' } }); // 回到 07:00，草稿仍留着
  tree = renderModelDialog(harness);
  assert.equal(boundOf(tree, 'p1', 0, 'end').p.value, '07:00', '编辑态保留 07:00');
  // ⑥ 终点 blur 合法 → 420；随后拖滑块/键盘改边界 → 输入框实时跟随（受控）
  boundOf(renderModelDialog(harness), 'p1', 0, 'end').p.onBlur();
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].disabledWindows, [seg(180, 420)], '终点 blur 合法写回 07:00');
  tree = renderModelDialog(harness);
  sliderOf(tree, 'p1', 0, 'start').p.onPointerDown(pointerEvent(60));
  tree = renderModelDialog(harness);
  assert.equal(boundOf(tree, 'p1', 0, 'start').p.value, '01:00', '拖滑块到 01:00 → 输入框跟随');
  sliderOf(tree, 'p1', 0, 'start').p.onPointerUp({});
  sliderOf(tree, 'p1', 0, 'start').p.onKeyDown({ key: 'ArrowRight', preventDefault() {} });
  assert.equal(boundOf(renderModelDialog(harness), 'p1', 0, 'start').p.value, '01:05', '键盘微调 → 输入框跟随');
  // ⑦ 起===止：终点输入 01:05（与起点相同）→ 拒绝「起止不能相同」、恢复、置脏不变（仍为已置脏）
  boundOf(renderModelDialog(harness), 'p1', 0, 'end').p.onChange({ target: { value: '01:05' } });
  boundOf(renderModelDialog(harness), 'p1', 0, 'end').p.onBlur();
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].disabledWindows, [seg(65, 420)], '起止相同不写回（不走 setSegmentBound 退步）');
  tree = renderModelDialog(harness);
  assert.equal(boundOf(tree, 'p1', 0, 'end').p.value, '07:00', '恢复为当前值');
  assert.equal(texts(boundAlertOf(tree, 'p1', 0, 'end')).join(''), tz('bound.same'));
  assert.equal(boundOf(tree, 'p1', 0, 'end').p['aria-invalid'], 'true');
  // 段一变（起点改动）→ 终点旧提示失效消失（提示挂在段值快照上）
  sliderOf(tree, 'p1', 0, 'start').p.onKeyDown({ key: 'ArrowRight', preventDefault() {} });
  assert.equal(boundAlertOf(renderModelDialog(harness), 'p1', 0, 'end'), undefined, '起点改动后终点旧提示失效');
  // ⑧ 终点 24:00 合法（到午夜）；起点 24:00 拒绝
  boundOf(renderModelDialog(harness), 'p1', 0, 'end').p.onChange({ target: { value: '24:00' } });
  boundOf(renderModelDialog(harness), 'p1', 0, 'end').p.onBlur();
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].disabledWindows, [seg(70, 1440)], '终点 24:00 → 1440');
  assert.equal(boundOf(renderModelDialog(harness), 'p1', 0, 'end').p.value, '24:00', '1440 显示为 24:00');
  boundOf(renderModelDialog(harness), 'p1', 0, 'start').p.onChange({ target: { value: '24:00' } });
  boundOf(renderModelDialog(harness), 'p1', 0, 'start').p.onBlur();
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].disabledWindows, [seg(70, 1440)], '起点 24:00 拒绝不写回');
  assert.equal(texts(boundAlertOf(renderModelDialog(harness), 'p1', 0, 'start')).join(''), tz('bound.format'));
  // ⑨ 跨零点段 {22:00→01:00}：两框照常显示 22:00 / 01:00（数据一段不拆）；换段后旧提示失效；面板 disabled 时输入框随之 disabled
  harness.cells[index.apiSwitches] = { value: [{ provider: 'p1', enabled: true, disabledWindows: [seg(1320, 60)] }] };
  tree = renderModelDialog(harness);
  assert.equal(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'segment-chip').p['data-segment'], '22:00-01:00', '跨零点仍是一枚芯片');
  assert.equal(boundOf(tree, 'p1', 0, 'start').p.value, '22:00');
  assert.equal(boundOf(tree, 'p1', 0, 'end').p.value, '01:00');
  assert.equal(boundAlertOf(tree, 'p1', 0, 'start'), undefined, '换段后旧提示失效');
  harness.cells[index.loading] = { value: true };
  tree = renderModelDialog(harness);
  assert.equal(boundOf(tree, 'p1', 0, 'start').p.disabled, true, '面板 disabled（busy/loading）→ 输入框 disabled');
  harness.cells[index.loading] = { value: false };
  // 跨零点段手输起点 02:00 → {02:00→01:00} 仍是跨零点段（起点越过终点即成跨零点，与滑块环形语义一致）
  boundOf(renderModelDialog(harness), 'p1', 0, 'start').p.onChange({ target: { value: '02:00' } });
  boundOf(renderModelDialog(harness), 'p1', 0, 'start').p.onBlur();
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].disabledWindows, [seg(120, 60)], '跨零点段起点写回 02:00 → 02:00-01:00（跨零点）');
  assert.equal(boundOf(renderModelDialog(harness), 'p1', 0, 'end').p.value, '01:00', '终点框仍显示 01:00');
  // ⑩ 保存：手输结果经 buildModelPoolPayload 格式化成串（服务端 validateTimeSegment 可接受）
  const payload = api.buildModelPoolPayload({ apiSwitches: harness.cells[index.apiSwitches].value, pools: { logic: [], normal: [], multimodal: [] } });
  assert.deepEqual(payload.apiSwitches[0].disabledWindows, ['02:00-01:00']);
});

test('总开关页段标签：手输完整合法时刻立即写回（修 G5 条2）——时间条灰块与滑块把手当场跟随，无需 blur/Enter；不完整文本仍不写回；API 级独立态同口径', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.activeTab] = { value: 'switches' };
  harness.cells[index.apiSwitches] = { value: [{
    provider: 'p1',
    enabled: true,
    disabledWindows: [seg(120, 360)],
    apis: { m1: { model: 'm1', inherit: false, enabled: true, disabledWindows: [seg(120, 360)] } },
  }] };
  harness.cells[index.providers] = { value: [{ id: 'p1', name: 'P One', models: [{ id: 'm1' }] }] };
  harness.cells[index.dirty] = { value: false };
  harness.cells[index.boundDrafts] = { value: {} };
  const barOf = (tree, key, model) => findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === key && n.p.role === 'img' && (model === undefined || n.p['data-model'] === model));
  const grayOf = (bar) => findAll(bar, (n) => n.p?.['data-segment'] !== undefined).map((g) => g.p['data-segment']);
  let tree = renderModelDialog(harness);
  assert.deepEqual(grayOf(barOf(tree, 'time-bar')), ['02:00-06:00'], '前置：provider 条画 02:00-06:00');
  assert.deepEqual(grayOf(barOf(tree, 'api-time-bar', 'm1')), ['02:00-06:00'], '前置：API 条画 02:00-06:00');
  // ① provider 级：输入框 onChange 输入完整合法时刻 05:00 → 立即写回（不经 blur/Enter）
  boundOf(tree, 'p1', 0, 'end').p.onChange({ target: { value: '05:00' } });
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].disabledWindows, [seg(120, 300)], '完整合法输入立即写回（缺陷形态：只有 chip 文本变、时间条不动）');
  assert.equal(harness.cells[index.dirty].value, true, '写回置脏');
  tree = renderModelDialog(harness);
  const bar1 = barOf(tree, 'time-bar');
  assert.deepEqual(grayOf(bar1), ['02:00-05:00'], '时间条灰块 data-segment 跟着输入框变');
  const block1 = findAll(bar1, (n) => n.p?.['data-segment'] !== undefined)[0];
  assert.equal(block1.p.style.left, `${(120 / 1440) * 100}%`, '灰块 left 跟着变');
  assert.equal(block1.p.style.width, `${((300 - 120) / 1440) * 100}%`, '灰块宽度跟着变');
  assert.equal(sliderOf(tree, 'p1', 0, 'end').p['aria-valuenow'], 300, '终点滑块值跟着走');
  assert.equal(sliderOf(tree, 'p1', 0, 'end').p.style.left, `${(300 / 1440) * 100}%`, '终点把手几何跟着走');
  // ② 再输一次完整合法值 07:30：同样立即写回（与拖滑块同效果）
  boundOf(tree, 'p1', 0, 'end').p.onChange({ target: { value: '07:30' } });
  tree = renderModelDialog(harness);
  assert.deepEqual(grayOf(barOf(tree, 'time-bar')), ['02:00-07:30'], '第二次手输同样立即跟随');
  assert.equal(sliderOf(tree, 'p1', 0, 'end').p.style.left, `${(450 / 1440) * 100}%`, '第二次手输把手同样跟随');
  // ③ 不完整文本仍不写回（保留「输入中不写回」语义）
  boundOf(tree, 'p1', 0, 'start').p.onChange({ target: { value: '03:' } });
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].disabledWindows, [seg(120, 450)], '"03:"（不完整）不写回');
  // ④ API 级独立态同口径：03:30 → API 条与把手立即跟随，provider 条不受影响
  const apiStart = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-segment-bound' && n.p['data-model'] === 'm1' && n.p['data-side'] === 'start');
  apiStart.p.onChange({ target: { value: '03:30' } });
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].apis.m1.disabledWindows, [seg(210, 360)], 'API 级完整合法输入立即写回');
  tree = renderModelDialog(harness);
  assert.deepEqual(grayOf(barOf(tree, 'api-time-bar', 'm1')), ['03:30-06:00'], 'API 条跟着变');
  assert.deepEqual(grayOf(barOf(tree, 'time-bar')), ['02:00-07:30'], 'provider 条不受 API 级改动影响');
});

test('总开关页段标签：重开面板（拉取 effect 重载存储）清掉残留的手输草稿与提示——输入框回到重载后的段数据当前值', async () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.boundDrafts] = { value: { 'p1\u00000\u0000start': { text: '03:' }, 'p1\u00000\u0000end': { errorKey: 'bound.format', at: '02:00-06:00' } } };
  harness.cells[index.activeTab] = { value: 'switches' };
  harness.cells[index.apiSwitches] = { value: [{ provider: 'p1', enabled: true, disabledWindows: [seg(120, 360)] }] };
  harness.cells[index.providers] = { value: [{ id: 'p1', name: 'P One' }] };
  let tree = renderModelDialog(harness, { open: true }); // open 先置 true：拉取 effect 登记时捕获 open=true
  assert.equal(boundOf(tree, 'p1', 0, 'start').p.value, '03:', '前置：残留草稿确实命中该输入框（键 p1\\0\\0start）');
  assert.equal(texts(boundAlertOf(tree, 'p1', 0, 'end')).join(''), tz('bound.format'), '前置：残留提示确实显示');
  const fetchBox = makeFetch({
    'modelPool.get': { apiSwitches: [{ provider: 'p1', enabled: true, disabledWindows: ['02:00-06:00'] }], pools: { logic: [], normal: [], multimodal: [] } },
    'allowedModels.get': { source: 'none', enabled: false, allowedModels: [] },
    'providers.list': [{ id: 'p1', name: 'P One' }],
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchBox.fetchImpl;
  try {
    activeEffects(harness).forEach((fn, i) => { if (i !== 0) { try { fn(); } catch {} } }); // 订阅后执行拉取 effect
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(harness.cells[index.boundDrafts].value, {}, '残留草稿与提示随重载清空');
  tree = renderModelDialog(harness);
  assert.equal(boundOf(tree, 'p1', 0, 'start').p.value, '02:00', '输入框回到重载后的段值（不再显示 "03:"）');
  assert.equal(boundAlertOf(tree, 'p1', 0, 'end'), undefined, '旧提示不再显示');
});

test('总开关页：表内已失效 provider（不在 providers 清单）整块不显示、不计入「共 N 个 provider」（展示面与系统模型库一致，开关表只作台账）；已注册 provider 经自动登记后同表展示；disabled 非法段按丢弃处理', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.activeTab] = { value: 'switches' };
  harness.cells[index.providers] = { value: [{ id: 'p1', name: 'P One' }] };
  // 真实流程：initModelPoolState 自动登记 p1（enabled:true），存储里的 gone（stale）原样保留在编辑态（台账不丢）
  harness.cells[index.apiSwitches] = { value: api.initModelPoolState(
    { apiSwitches: [{ provider: 'gone', enabled: true, disabledWindows: [], stale: true }], pools: { logic: [], normal: [], multimodal: [] } },
    { source: 'none', enabled: false, allowedModels: [] }, harness.cells[index.providers].value,
  ).apiSwitches };
  const tree = renderModelDialog(harness);
  const rows = findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'switch-row');
  assert.deepEqual(rows.map((r) => r.p['data-provider']), ['p1'], '只显示宿主清单内的 provider；失效的 gone 整块不显示');
  assert.equal(findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'switch-row' && n.p['data-stale'] === 'true').length, 0, '页面无带 data-stale 的块头');
  assert.equal(findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'switch-block').some((b) => texts(b).join(' ').includes(tz('common.stale'))), false, '块内无「（已失效）」标注');
  assert.equal(harness.cells[index.apiSwitches].value.some((sw) => sw.provider === 'gone' && sw.stale === true), true, '编辑态仍保留 gone 行（台账不动）');
});

/* ---------- 时段停用开关＋绿底斜杠配色＋按序号缓存 ---------- */

test('时段停用：芯片停用开关——取消勾选＝停用（数据保留、滑块与灰段消失、aria 文案变全天、「已停用」标签、aria-disabled）；勾回恢复；停用态配色＝绿底＋斜杠（不灰化）', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.activeTab] = { value: 'switches' };
  harness.cells[index.apiSwitches] = { value: [{ provider: 'p1', enabled: true, disabledWindows: [seg(120, 360)] }] };
  harness.cells[index.providers] = { value: [{ id: 'p1', name: 'P One' }] };
  let tree = renderModelDialog(harness);
  // 启用态：芯片灰底斜纹（原样）、开关勾着、无 aria-disabled
  const chipOn = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'segment-chip');
  assert.equal(chipOn.p['data-enabled'], 'true');
  assert.equal(chipOn.p.style.backgroundColor, '#d9d9d9', '启用态芯片＝灰底（原样）');
  assert.equal(chipOn.p['aria-disabled'], undefined);
  const toggle = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'segment-toggle');
  assert.equal(toggle.p.type, 'checkbox', '停用开关是 checkbox');
  assert.equal(toggle.p.checked, true);
  assert.equal(toggle.p['aria-label'], tz('seg.toggleAria', { owner: "p1", index: "1" }), 'aria-label 含「停用」');
  assert.equal(findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'segment-disabled-tag').length, 0, '启用态无「已停用」标签');
  // 取消勾选 → 停用（数据保留不删除）
  toggle.p.onChange({ target: { checked: false } });
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].disabledWindows, [{ start: 120, end: 360, enabled: false }], '停用只翻 enabled，起止不动');
  assert.equal(harness.cells[index.dirty].value, true, '停用置脏（需保存）');
  // 停用态渲染
  tree = renderModelDialog(harness);
  const chipOff = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'segment-chip');
  assert.equal(chipOff.p['data-enabled'], 'false');
  assert.equal(chipOff.p['aria-disabled'], 'true', '芯片 aria-disabled');
  assert.equal(chipOff.p.style.backgroundColor, 'rgba(31,122,71,0.12)', '停用态＝绿底（绿底加斜杠，不灰化）');
  assert.match(chipOff.p.style.backgroundImage, /repeating-linear-gradient/, '停用态叠斜杠纹理');
  assert.match(chipOff.p.style.border, /dashed #1f7a47/, '虚线边框进一步区分（不只靠颜色）');
  assert.equal(chipOff.p['data-segment'], '02:00-06:00', '停用段起止仍随芯片展示');
  const tag = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'segment-disabled-tag');
  assert.equal(texts(tag).join(''), tz('seg.stoppedTag'), '文字标签「已停用」（不只靠颜色）');
  const toggleOff = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'segment-toggle');
  assert.equal(toggleOff.p.checked, false, '开关镜像停用态');
  assert.equal(toggleOff.p['aria-disabled'], 'true', '开关 aria-disabled');
  assert.equal(findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'slider-handle').length, 0, '停用段不渲染滑块（当不存在）');
  assert.equal(findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'segment-bound').length, 0, '停用段不渲染手输框（只读展示时刻文本）');
  const bar = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'time-bar' && n.p.role === 'img');
  assert.equal(bar.p['aria-label'], tz('time.apiAvailable', { name: "p1", ranges: tz('time.allDay') }), '停用段不参与 aria 可用时段文案');
  assert.equal(findAll(bar, (n) => n.p?.['data-segment'] !== undefined).length, 0, '时间条上无灰段（停用当不存在）');
  // 勾回 → 恢复启用（数据原样回来）
  toggleOff.p.onChange({ target: { checked: true } });
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].disabledWindows, [{ start: 120, end: 360, enabled: true }], '勾回恢复 enabled:true');
  tree = renderModelDialog(harness);
  assert.equal(findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'slider-handle').length, 2, '恢复后滑块回来');
  assert.equal(findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'segment-disabled-tag').length, 0);
});

test('时段停用（回归用例，client 面）：apiSwitchState 对落停用段的时刻判 on（停用段当不存在）——删掉 enabled 过滤此用例即红', () => {
  const switches = [{ provider: 'p1', enabled: true, disabledWindows: [{ start: 120, end: 360, enabled: false }] }];
  // 03:00（180）落在停用段内：启用（不判 window）
  assert.equal(api.apiSwitchState(switches, 'p1', new Date(2026, 11, 9, 3, 0)), 'on');
  // 生效段仍禁制：12:00 落生效段 11:00-13:00 → window
  const mixed = [{ provider: 'p1', enabled: true, disabledWindows: [{ start: 660, end: 780 }, { start: 120, end: 360, enabled: false }] }];
  assert.equal(api.apiSwitchState(mixed, 'p1', new Date(2026, 11, 9, 12, 30)), 'window');
});

test('时段缓存：面板加载「建过即记」补槽；+ 禁用时段按同序号回填（无缓存才默认 02:00-06:00）；cacheKey 按 provider::model 隔离——同序号 A/B 各回各的值（删掉 model 部分 A/B 同键互踩即红）', () => {
  // 纯函数面：initDisabledWindowCache＝服务端缓存＋建过即记（上限 10、坏槽丢弃）
  const cached = api.initDisabledWindowCache(
    { 'p1::mA': { 0: '07:00-08:00', 9: '23:00-24:00', bad: 'x' } },
    [{ provider: 'p1', enabled: true, disabledWindows: [seg(120, 360), seg(720, 780)], apis: {} }],
  );
  assert.deepEqual(cached['p1::_provider_'], { 0: '02:00-06:00', 1: '12:00-13:00' }, '建过即记：provider 级两槽（本表值补进）');
  assert.deepEqual(cached['p1::mA'], { 0: '07:00-08:00', 9: '23:00-24:00' }, '服务端键保留、坏槽丢弃');
  assert.equal(api.windowCacheKey('p1'), 'p1::_provider_', 'provider 级占位键');
  assert.equal(api.windowCacheKey('p1', 'mA'), 'p1::mA');
  assert.notEqual(api.windowCacheKey('p1', 'mA'), api.windowCacheKey('p1', 'mB'), '不同模型不同键（隔离硬约束）');
  // 键同构锚：客户端键与服务端 disabledWindowCacheKey 输出逐字一致（两份实现漂移即红——键不一致＝面板回填与落盘缓存对不上号）
  assert.equal(api.windowCacheKey('p1', 'mA'), disabledWindowCacheKey('p1', 'mA'));
  assert.equal(api.windowCacheKey('p1'), disabledWindowCacheKey('p1'));
  assert.equal(api.windowCacheKey('p1', 'mB'), disabledWindowCacheKey('p1', 'mB'));
  // 行为面：无缓存 → add 落默认 02:00-06:00
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.activeTab] = { value: 'switches' };
  harness.cells[index.apiSwitches] = { value: [{ provider: 'p1', enabled: true, disabledWindows: [] }] };
  harness.cells[index.providers] = { value: [{ id: 'p1', name: 'P One' }] };
  harness.cells[index.disabledWindowCache] = { value: {} };
  let tree = renderModelDialog(harness);
  findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'add-segment')[0].p.onClick();
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].disabledWindows, [seg(120, 360)], '无缓存 → 默认段');
  // 写入即记缓存（建过即记）
  assert.deepEqual(harness.cells[index.disabledWindowCache].value['p1::_provider_'], { 0: '02:00-06:00' }, '写入时段即记同序号槽');
  // 预填缓存 → add 回填同序号槽值（不是默认 02:00-06:00）
  harness.cells[index.disabledWindowCache] = { value: { 'p1::_provider_': { 0: '08:00-09:00', 1: '22:00-23:00' } } };
  tree = renderModelDialog(harness);
  findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'add-segment')[0].p.onClick();
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].disabledWindows, [seg(120, 360), { start: 1320, end: 1380, enabled: true }], '第二段按序号 1 回填缓存 22:00-23:00');
  // 删了再建 → 同槽回填（「不需要每次都重新设置」）
  tree = renderModelDialog(harness);
  findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'remove-segment')[1].p.onClick(); // 删第二段（段序＝按钮序）
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].disabledWindows, [seg(120, 360)], '删掉第二段');
  assert.deepEqual(harness.cells[index.disabledWindowCache].value['p1::_provider_'][1], '22:00-23:00', '删除不删缓存');
  tree = renderModelDialog(harness);
  findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'add-segment')[0].p.onClick();
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].disabledWindows[1], { start: 1320, end: 1380, enabled: true }, '删了再建回填同一时段');
  // 模型隔离（行为级）：mA 与 mB 各自的同序号槽互不影响
  const harness2 = createHookHarness();
  const idx2 = modelDialogCells();
  harness2.cells[idx2.activeTab] = { value: 'switches' };
  harness2.cells[idx2.providers] = { value: [{ id: 'p1', name: 'P One', models: [{ id: 'mA' }, { id: 'mB' }] }] };
  harness2.cells[idx2.apiSwitches] = { value: api.initModelPoolState(
    { apiSwitches: [{ provider: 'p1', enabled: true, disabledWindows: [], apis: [
      { model: 'mA', inherit: false, enabled: true, disabledWindows: [] },
      { model: 'mB', inherit: false, enabled: true, disabledWindows: [] },
    ] }], pools: { logic: [], normal: [], multimodal: [] } },
    { source: 'none', enabled: false, allowedModels: [] }, harness2.cells[idx2.providers].value,
  ).apiSwitches };
  harness2.cells[idx2.disabledWindowCache] = { value: { 'p1::mA': { 0: '07:00-08:00' }, 'p1::mB': { 0: '09:00-10:00' } } };
  const tree2 = renderModelDialog(harness2);
  const addBtns = findAll(tree2, (n) => n.p?.['data-dsh-model-pool'] === 'api-add-segment');
  assert.equal(addBtns.length, 2, 'mA/mB 两个独立行各有 + 禁用时段');
  addBtns[0].p.onClick();
  addBtns[1].p.onClick();
  const rows = harness2.cells[idx2.apiSwitches].value[0].apis;
  assert.deepEqual(rows.mA.disabledWindows, [{ start: 420, end: 480, enabled: true }], 'mA 第 1 段回填缓存 07:00-08:00');
  assert.deepEqual(rows.mB.disabledWindows, [{ start: 540, end: 600, enabled: true }], 'mB 第 1 段回填自己的缓存 09:00-10:00——同序号不同值＝互不影响');
  assert.deepEqual(harness2.cells[idx2.disabledWindowCache].value['p1::mA'][0], '07:00-08:00', 'mA 槽未被 B 写入');
  assert.deepEqual(harness2.cells[idx2.disabledWindowCache].value['p1::mB'][0], '09:00-10:00', 'mB 槽未被 A 写入');
});

/* ---------- 默认补齐 / 时段缓存 回归（真实浏览器实测缺陷） ---------- */

test('消费端：modelPool.get 的缺省补齐（defaults.normal=allowedModels）喂面板 → 主对话列勾选＝普通池条目，与模型池页/生效预览同一答案', async () => {
  const harness = createHookHarness();
  renderDialogOnce(harness, 'session-abcd1234', { open: false });
  const effects = activeEffects(harness);
  const surface = api.surfaceFor('session-abcd1234');
  const fetchBox = makeFetch({
    'pool.get': null, // 从未保存过会话池 → 编辑态走全默认（useSystem=true、行全不勾）
    'providers.list': [
      { id: 'p1', name: 'P One', models: [{ id: 'm1' }] },
      { id: 'p2', name: 'P Two', models: [{ id: 'm2' }] },
    ],
    // 服务端 modelPool.get 默认补齐契约：普通池为空 → 用宿主允许清单补齐 + defaults 标记（不落盘）
    'modelPool.get': { apiSwitches: [], pools: { logic: [], normal: [{ provider: 'p1', model: 'm1' }], multimodal: [] }, defaults: { normal: 'allowedModels' } },
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchBox.fetchImpl;
  try {
    effects[1](); // 订阅
    surface.setOpen(true);
    await flush();
    const effectsAfterOpen = activeEffects(harness);
    effectsAfterOpen[2]();
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  const tree = renderDialogOnce(harness, 'session-abcd1234');
  const checks = findAll(tree, (n) => typeName(n.t) === 'Checkbox' && typeof n.p?.title === 'string' && n.p.title !== '');
  // 1.0.23：modelPool.get 无 updatedAt（含 defaults.normal 补齐视图）＝全局池从未保存 → 主对话列镜像宿主目录全量，
  // 目录里的每一行都勾（此前只按普通池条目勾、p2::m2 全不勾误导用户存出空候选）。
  assert.deepEqual(checks.slice(0, 3).map((c) => c.p.checked), [true, true, true], 'p1::m1 勾（普通池条目 ∪ 目录全量缺省）');
  assert.deepEqual(checks.slice(3, 6).map((c) => c.p.checked), [true, true, true], 'p2::m2 也勾：未保存全局池＝镜像全目录（新增即默认选中）');
  has(checks[0].p.title, tz('perm.inheritSuffix'), 'title 仍标继承来源（既有回归锚）');
  has(checks[0].p.title, tz('perm.inheritSuffix'), 'title 写明空池缺省语义（与提示行同口径）');
  const dialogNode = findNode(tree, (n) => n.p?.['data-dsh-api-master'] === 'dialog');
  has(texts(dialogNode).join(' '), tz('perm.inheritHint'), '提示行说明三处同一口径（口径统一）');
});

test('多段只删第一段后点「+ 禁用时段」——同序号缓存槽与现存段重复时不回填，落默认段；不重复的槽照旧回填', () => {
  // 纯函数面：整段区间重复 → 落默认；不重复 → 回填缓存槽
  const two = [seg(480, 540), seg(1080, 1140)]; // 08:00-09:00, 18:00-19:00
  const afterDelete = [seg(1080, 1140)];        // 删第一段后剩余（位置左移到 0）
  // 「建过即记」在删除后把 0 号槽改写为剩余段，1 号槽仍是旧第二段的残留 —— 缺陷形态
  const staleCache = { 'p1::_provider_': { 0: '18:00-19:00', 1: '18:00-19:00' } };
  const added = api.pickAddedSegment(afterDelete, staleCache, 'p1', undefined);
  assert.deepEqual([added.start, added.end], [0, 240], '缓存槽与现存段重复 → 落默认最空 4 小时窗（00:00-04:00），不是复制 18:00-19:00');
  assert.deepEqual(api.pickAddedSegment(afterDelete, { 'p1::_provider_': { 1: '22:00-23:00' } }, 'p1', undefined), { start: 1320, end: 1380, enabled: true }, '不重复的缓存槽照旧回填（「删了再建不用重设」不回退）');
  assert.deepEqual(api.pickAddedSegment([], { 'p1::_provider_': { 0: '08:00-09:00' } }, 'p1', undefined), { start: 480, end: 540, enabled: true }, '空表按 0 号槽回填');
  // API 级缓存按模型隔离：mA 的重复残留不影响 mB
  assert.deepEqual(api.pickAddedSegment(afterDelete, staleCache, 'p1', 'mB'), { start: 0, end: 240 }, 'mB 无该槽 → 默认（不借用 provider 级/mA 的槽）');

  // 行为级：两段 → 删第一段 → 点一次「+」→ 两枚芯片时段不同（真实面板链路）
  const harness = createHookHarness();
  const index = modelDialogCells();
  const switches = [{ provider: 'p1', enabled: true, disabledWindows: [seg(480, 540), seg(1080, 1140)], apis: {} }];
  harness.cells[index.activeTab] = { value: 'switches' };
  harness.cells[index.providers] = { value: [{ id: 'p1', name: 'P One' }] };
  harness.cells[index.apiSwitches] = { value: switches.map((s) => ({ ...s, disabledWindows: [...s.disabledWindows] })) };
  // 面板打开时的「建过即记」：两段写进 0/1 号槽
  harness.cells[index.disabledWindowCache] = { value: api.initDisabledWindowCache({}, switches) };
  let tree = renderModelDialog(harness);
  findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'remove-segment')[0].p.onClick(); // 删第一段（按钮序＝段序）
  tree = renderModelDialog(harness);
  findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'add-segment')[0].p.onClick();   // 只点一次
  const list = harness.cells[index.apiSwitches].value[0].disabledWindows;
  assert.equal(list.length, 2, '删一段加一段 → 仍是两段');
  assert.deepEqual(list.map((s) => `${s.start}-${s.end}`), ['1080-1140', '0-240'], '第二段是默认窗 00:00-04:00，与现存 18:00-19:00 不同（缺陷形态是两枚都是 18:00-19:00）');
});

test('时段双形态 payload：启用段合并排序为字符串在前、停用段对象 {start,end,enabled:false} 在后；纯启用段输出全字符串（旧存储形态零变化）；保存不提交 disabledWindowCache', () => {
  const payload = api.buildModelPoolPayload({
    apiSwitches: [{ provider: 'p1', enabled: true, disabledWindows: [seg(1320, 360), seg(480, 540), { start: 720, end: 780, enabled: false }, { start: 900, end: 960, enabled: false }] }],
    pools: { logic: [], normal: [], multimodal: [] },
  });
  assert.deepEqual(payload.apiSwitches[0].disabledWindows, [
    '08:00-09:00', '22:00-06:00',
    { start: '12:00', end: '13:00', enabled: false }, { start: '15:00', end: '16:00', enabled: false },
  ], '启用段归一排序字符串在前；停用段对象按原序在后');
  const legacyLike = api.buildModelPoolPayload({
    apiSwitches: [{ provider: 'p1', enabled: true, disabledWindows: [seg(120, 360), seg(360, 600)] }],
    pools: { logic: [], normal: [], multimodal: [] },
  });
  assert.deepEqual(legacyLike.apiSwitches[0].disabledWindows, ['02:00-10:00'], '纯启用段 → 全字符串（与旧版本存储一致）');
  const apis = api.apiOverridesOf({ mA: { model: 'mA', inherit: false, enabled: true, disabledWindows: [seg(120, 360), { start: 720, end: 780, enabled: false }] } });
  assert.deepEqual(apis[0].disabledWindows, ['02:00-06:00', { start: '12:00', end: '13:00', enabled: false }], 'API 级覆盖同口径');
});

test('总开关页两层·两开关解耦：可用性三档滑块只管可用（继承态镜像只读；独立覆盖态可编辑）；时段来源开关在时段区标题旁只管时段；provider 块头＋API 行；勾选→默认展开、未勾→默认折叠；provider 总闸关只灰可用性、时段区仍可操作；停用段灰显；折叠覆盖记住选择', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.activeTab] = { value: 'switches' };
  harness.cells[index.apiSwitches] = { value: [
    { provider: 'p1', enabled: true, disabledWindows: [], apis: { m1b: { model: 'm1b', inherit: false, enabled: false, windowsInherited: false, disabledWindows: [{ start: 120, end: 360, enabled: false }], weekendAvailability: undefined, weekendInherit: undefined, availIndependent: true } } },
    { provider: 'p2', enabled: false, disabledWindows: [], apis: {} },
  ] };
  harness.cells[index.providers] = { value: [
    { id: 'p1', name: 'P One', models: [{ id: 'm1' }, { id: 'm1b' }] },
    { id: 'p2', name: 'P Two', models: [{ id: 'm2' }] },
  ] };
  let tree = renderModelDialog(harness);
  const blocks = findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'switch-block');
  assert.deepEqual(blocks.map((b) => b.p['data-provider']), ['p1', 'p2'], '两个 provider 块');
  const rows = findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'switch-row');
  assert.equal(rows.length, 2, 'provider 块头行');
  assert.equal(rows[0].p['data-expanded'], 'true', 'p1 勾选 → 默认展开');
  assert.equal(rows[1].p['data-expanded'], 'false', 'p2 未勾 → 默认折叠');
  assert.equal(findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'switch-api-count').length, 0, '行内不显示 API 计数（不显示几个 API 几个独立）');
  assert.ok(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-list' && n.p['data-provider'] === 'p1'), 'p1 展开 → 有 api-list');
  const apiRows = findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-row');
  assert.deepEqual(apiRows.map((r) => r.p['data-model']), ['m1', 'm1b'], 'p1 的 API 行 m1/m1b（p2 折叠不渲染）');
  assert.equal(findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-list' && n.p['data-provider'] === 'p2').length, 0, 'p2 折叠 → 无 api-list');
  // —— m1：无覆盖 → 可用性镜像 provider 档位（只读）；两个独立勾选都不勾（默认跟随 provider）——
  const m1Slider = availSliderOf(tree, 'p1', 'm1');
  assert.equal(m1Slider.p['data-value'], 'on', 'm1 可用性镜像 provider enabled=true（无覆盖态）');
  assert.equal(m1Slider.p['data-readonly'], 'true', 'm1 镜像只读（未勾「独立可用性」）');
  assert.equal(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-avail-indep-checkbox' && n.p['data-model'] === 'm1').p.checked, false, 'm1 「独立可用性」默认不勾');
  const m1Inherit = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-windows-indep-checkbox' && n.p['data-model'] === 'm1');
  assert.equal(m1Inherit.p.checked, false, 'm1 「独立时段」默认不勾（跟随 provider 时段）');
  assert.equal(m1Inherit.p.disabled, false, '「独立时段」可用（可用性状态不影响它）');
  assert.equal(findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-time-bar' && n.p['data-model'] === 'm1').length, 0, '未勾「独立时段」→ 不显示 API 时间条');
  assert.equal(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-row' && n.p['data-model'] === 'm1').p['data-windows-inherit'], 'true', 'm1 行 data-windows-inherit=true');
  // —— 回归用例①：勾「独立时段」→ 可用性不受影响（滑块仍只读，直到勾「独立可用性」）——
  m1Inherit.p.onChange({ target: { checked: true } });
  assert.equal(harness.cells[index.apiSwitches].value[0].apis.m1.inherit, false, '勾「独立时段」→ 新建覆盖条目');
  assert.equal(harness.cells[index.apiSwitches].value[0].apis.m1.windowsInherited, false, '勾「独立时段」→ windowsInherited:false');
  assert.equal(harness.cells[index.apiSwitches].value[0].apis.m1.enabled, true, '勾「独立时段」不改可用性');
  tree = renderModelDialog(harness);
  const m1After = availSliderOf(tree, 'p1', 'm1');
  assert.equal(m1After.p['data-value'], 'on', '重渲染后 m1 可用性仍可用档');
  assert.equal(m1After.p['data-readonly'], 'true', '只勾「独立时段」→ 滑块仍只读（两勾选彼此独立）');
  assert.equal(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-avail-indep-checkbox' && n.p['data-model'] === 'm1').p.checked, false, '「独立可用性」仍不勾');
  assert.equal(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-row' && n.p['data-model'] === 'm1').p['data-windows-inherit'], 'false', 'm1 行 data-windows-inherit=false');
  assert.equal(findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-time-bar' && n.p['data-model'] === 'm1').length, 1, '勾「独立时段」→ 显示 API 时间条');
  assert.equal(findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-add-segment' && n.p['data-model'] === 'm1').length, 1, '独立时段态出现「+ 禁用时段」按钮');
  // —— 勾「独立可用性」→ 滑块解锁 ——
  findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-avail-indep-checkbox' && n.p['data-model'] === 'm1').p.onChange({ target: { checked: true } });
  tree = renderModelDialog(harness);
  assert.equal(availSliderOf(tree, 'p1', 'm1').p['data-readonly'], undefined, '勾「独立可用性」→ 滑块可编辑');
  // —— 回归用例②：改可用性不牵动时段区 ——
  const m1bSlider = availSliderOf(tree, 'p1', 'm1b');
  assert.equal(m1bSlider.p['data-value'], 'off', 'm1b 独立态滑块取自身 enabled=false');
  assert.equal(m1bSlider.p['data-readonly'], undefined, 'm1b 独立态可编辑');
  const m1bInherit = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-windows-indep-checkbox' && n.p['data-model'] === 'm1b');
  assert.equal(m1bInherit.p.checked, true, 'm1b 「独立时段」已勾（存储里有 disabledWindows）');
  assert.equal(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-avail-indep-checkbox' && n.p['data-model'] === 'm1b').p.checked, true, 'm1b 「独立可用性」已勾（存储里有 inherit:false 且 enabled:false）');
  availTick(m1bSlider, 'on').p.onClick({ stopPropagation() {} });
  assert.equal(harness.cells[index.apiSwitches].value[0].apis.m1b.enabled, true, '独立态点右档 → 写回自身 enabled');
  assert.equal(harness.cells[index.apiSwitches].value[0].apis.m1b.windowsInherited, false, '改可用性不动时段来源');
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].apis.m1b.disabledWindows, [{ start: 120, end: 360, enabled: false }], '改可用性不动时段数据（回归用例②）');
  assert.equal(harness.cells[index.dirty].value, true, '改动置脏');
  // —— 停用段灰显（回归用例④：绿底斜杠停用态＋「已停用」标记＝不生效语义） ——
  tree = renderModelDialog(harness);
  const stoppedTag = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'segment-disabled-tag');
  assert.ok(stoppedTag, 'm1b 停用段渲染「已停用」标记（本树内仅此一处停用段）');
  assert.ok(stoppedTag.p.title.includes(tz('seg.stoppedTitle')), '停用标记 title 说明「不参与判定（不生效）」');
  const m1bChipToggle = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'segment-toggle' && n.p['data-model'] === 'm1b');
  assert.equal(m1bChipToggle.p.checked, false, '停用段复选框未勾（停用态）');
  // —— 回归用例③：provider 关总闸 → 只灰可用性展示，时段区仍可操作 ——
  harness.cells[index.expandedOverrides] = { value: { p2: true } };
  tree = renderModelDialog(harness);
  const p2api = findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-row' && n.p['data-provider'] === 'p2');
  assert.equal(p2api.length, 1, '用户展开 p2 → 渲染 m2 API 行');
  assert.equal(p2api[0].p.style.opacity, undefined, 'provider 未勾 → 行整体不再压暗（只灰可用性展示）');
  const m2Slider = availSliderOf(tree, 'p2', 'm2');
  assert.equal(m2Slider.p['data-value'], 'off', 'provider 关 → m2 镜像不可用档');
  assert.equal(m2Slider.p['data-readonly'], 'true', 'provider 关 → m2 镜像只读（总闸语义）');
  const m2Inherit = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-windows-indep-checkbox' && n.p['data-model'] === 'm2');
  assert.equal(m2Inherit.p.checked, false, 'provider 关 → m2 「独立时段」未勾');
  assert.equal(m2Inherit.p.disabled, false, 'provider 关 → m2 「独立时段」仍可操作（配置与生效分离）');
  m2Inherit.p.onChange({ target: { checked: true } });
  assert.equal(harness.cells[index.apiSwitches].value[1].apis.m2.windowsInherited, false, 'provider 关 → 时段区仍可切独立（回归用例③）');
  // —— m1 取消「独立时段」→ 覆盖保留（已勾独立可用性）、段数据保留（不生效，重新勾上恢复）——
  tree = renderModelDialog(harness);
  findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-windows-indep-checkbox' && n.p['data-model'] === 'm1').p.onChange({ target: { checked: false } });
  assert.equal(harness.cells[index.apiSwitches].value[0].apis.m1.windowsInherited, true, 'm1 取消「独立时段」→ windowsInherited:true');
  assert.equal(harness.cells[index.apiSwitches].value[0].apis.m1.inherit, false, '取消「独立时段」保留可用性覆盖（已勾「独立可用性」，不整行回继承）');
  // —— 折叠覆盖记住选择（原结构断言保留） ——
  tree = renderModelDialog(harness);
  findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'switch-collapse' && n.p['data-provider'] === 'p1').p.onClick();
  assert.equal(harness.cells[index.expandedOverrides].value.p1, false, '手动折叠 p1 → 记录覆盖 false');
  tree = renderModelDialog(harness);
  assert.equal(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-list' && n.p['data-provider'] === 'p1'), undefined, '折叠后 p1 API 行隐藏');
});

/* ---------- 1.0.24 独立时段区布局：三层堆叠＋共用渲染＋宽度/间距/弹性＋次级折叠 ---------- */

/** 1.0.24 布局用例的公共装配：p1 勾选展开；m1 独立时段（含一段禁用段）；provider 自身也有一段。 */
function layoutHarness() {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.activeTab] = { value: 'switches' };
  harness.cells[index.apiSwitches] = { value: [
    { provider: 'p1', enabled: true, disabledWindows: [{ start: 60, end: 120 }], apis: { m1: { model: 'm1', inherit: false, enabled: true, windowsInherited: false, disabledWindows: [{ start: 120, end: 360 }] } } },
  ] };
  harness.cells[index.providers] = { value: [{ id: 'p1', name: 'P One', models: [{ id: 'm1' }] }] };
  return { harness, index };
}

test('总开关页 1.0.24 布局：API 级刻度行与段芯片移出条行，与 provider 级同构三层堆叠（条行只含条与加段按钮）', () => {
  const { harness, index } = layoutHarness();
  const tree = renderModelDialog(harness);
  // —— provider wrap：直接子行＝[条行, 刻度行, 芯片容器]（三层）——
  const pWrap = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'time-bar-wrap');
  const pKids = (pWrap?.c ?? []).filter(Boolean);
  assert.equal(pKids.length, 3, 'provider wrap 三层：条行/刻度/芯片');
  assert.ok(findNode(pKids[0], (n) => n.p?.['data-dsh-model-pool'] === 'time-bar'), '第 1 层含 provider 时间条');
  assert.equal(pKids[1].p.style.justifyContent, 'space-between', '第 2 层是刻度行（space-between）');
  assert.equal(pKids[2].p['data-dsh-model-pool'], 'segment-chips', '第 3 层是 provider 段芯片容器');
  const pLine = parentOf(tree, (n) => n.p?.['data-dsh-model-pool'] === 'time-bar');
  assert.equal((pLine.c ?? []).filter(Boolean).length, 2, 'provider 条行只含条与加段按钮');
  // —— API wrap（m1 独立时段）：勾选行＋同构三层；刻度/芯片不再是条行子元素 ——
  const aWrap = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-time-bar-wrap');
  const aKids = (aWrap?.c ?? []).filter(Boolean);
  assert.equal(aKids.length, 4, 'API wrap 四子行：勾选行＋条行＋刻度行＋芯片行');
  assert.equal(aKids[0].p['data-dsh-model-pool'], 'api-window-source-row', '第 1 行是独立勾选行');
  const aLine = aKids[1];
  assert.ok(findNode(aLine, (n) => n.p?.['data-dsh-model-pool'] === 'api-time-bar'), '第 2 行是条行（含 API 时间条）');
  assert.ok(findNode(aLine, (n) => n.p?.['data-dsh-model-pool'] === 'api-add-segment'), '条行含加段按钮');
  assert.equal((aLine.c ?? []).filter(Boolean).length, 2, 'API 条行只含条与加段按钮（刻度/芯片已移出）');
  assert.equal(aKids[2].p.style.justifyContent, 'space-between', '第 3 行是刻度行');
  assert.equal(aKids[3].p['data-dsh-model-pool'], 'api-segment-chips', '第 4 行是 API 段芯片容器（全宽换行）');
  const apiBarLine = parentOf(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-time-bar');
  assert.notEqual(apiBarLine, aWrap, 'API 条的直接父是条行不是 wrap');
  assert.equal((apiBarLine.c ?? []).filter(Boolean).length, 2, 'API 条行子节点只有条与加段按钮');
});

test('总开关页 1.0.24：provider 与 API 共用同一三层堆叠渲染函数（timeBarStack 定义一次、恰好两个调用点）', () => {
  const source = nodeFs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'client.js'), 'utf8');
  assert.equal((source.match(/const timeBarStack = /g) ?? []).length, 1, 'timeBarStack 只定义一次');
  assert.equal((source.match(/timeBarStack\(\{/g) ?? []).length, 2, 'provider 与 API 两个调用点共用同一函数');
});

test('总开关页 1.0.24：时刻输入框加宽到 58px、行距/行 padding 呼吸间距、模型名弹性宽', () => {
  const { harness, index } = layoutHarness();
  const tree = renderModelDialog(harness);
  const apiInput = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-segment-bound');
  assert.equal(apiInput.p.style.width, '58px', 'API 级时刻输入框 58px（原 52px 贴边）');
  const provInput = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'segment-bound');
  assert.equal(provInput.p.style.width, '58px', 'provider 级同一样式 58px（共用 MP.segBoundInput）');
  const apiRowNode = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-row');
  assert.equal(apiRowNode.p.style.padding, '8px 0', 'API 行 padding 8px（原 4px）');
  const aWrap = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-time-bar-wrap');
  assert.equal(aWrap.p.style.gap, '8px', 'wrap 行距 8px（原 3px 挤）');
  const nameSpan = findNode(apiRowNode, (n) => n.p?.style?.flex === '0 1 128px');
  assert.ok(nameSpan, '模型名 flex:0 1 128px（窄窗可收缩，不再固定吃 128px）');
});

test('总开关页 1.0.24 次级折叠：独立时段勾上默认展开；折叠后条/刻度/芯片隐藏、勾选行仍在；再点恢复', () => {
  const { harness, index } = layoutHarness();
  let tree = renderModelDialog(harness);
  let btn = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-windows-collapse' && n.p['data-model'] === 'm1');
  assert.ok(btn, '独立时段态出现时段区折叠按钮');
  assert.equal(btn.p['aria-expanded'], 'true', '默认展开（与现行为兼容：勾上即见条）');
  assert.equal(findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-time-bar').length, 1, '默认展开 → 条在');
  btn.p.onClick();
  assert.deepEqual(harness.cells[index.apiSectionCollapsed].value, { 'p1\u0000m1': true }, '折叠写入纯 UI 态（键 provider\\0model，不落盘）');
  tree = renderModelDialog(harness);
  assert.equal(findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-time-bar').length, 0, '折叠 → 条隐藏');
  assert.equal(findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-segment-chip').length, 0, '折叠 → 芯片隐藏');
  assert.ok(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-window-source-row'), '折叠 → 勾选行仍在');
  btn = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-windows-collapse' && n.p['data-model'] === 'm1');
  assert.equal(btn.p['aria-expanded'], 'false', '折叠态 aria-expanded=false');
  btn.p.onClick();
  assert.equal(harness.cells[index.apiSectionCollapsed].value['p1\u0000m1'], false, '再点 → 恢复展开');
  tree = renderModelDialog(harness);
  assert.equal(findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-time-bar').length, 1, '恢复 → 条回来');
});

test('总开关页：payload 含 apis（继承只存 model+inherit、独立存 enabled+时段）——保存模型池时一并写入', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.activeTab] = { value: 'switches' };
  harness.cells[index.apiSwitches] = { value: [
    { provider: 'p1', enabled: true, disabledWindows: [], apis: { m1: { model: 'm1', inherit: true, enabled: true, disabledWindows: [] }, m2: { model: 'm2', inherit: false, enabled: false, disabledWindows: [{ start: 120, end: 360 }] } } },
  ] };
  harness.cells[index.providers] = { value: [{ id: 'p1', name: 'P One', models: [{ id: 'm1' }, { id: 'm2' }] }] };
  renderModelDialog(harness);
  const payload = api.buildModelPoolPayload({ apiSwitches: harness.cells[index.apiSwitches].value, pools: { logic: [], normal: [], multimodal: [] } });
  assert.deepEqual(payload.apiSwitches[0], {
    provider: 'p1',
    enabled: true,
    disabledWindows: [],
    apis: [{ model: 'm1', inherit: true }, { model: 'm2', inherit: false, enabled: false, disabledWindows: ['02:00-06:00'] }],
  }, 'payload 含 apis：继承只存 model+inherit，独立存 enabled+格式化时段');
});

test('模型池面板：打开时并行拉 modelPool.get＋allowedModels.get＋providers.list＋presetTaskMap.get＋presets.list 并初始化编辑态', async () => {
  const harness = createHookHarness();
  renderModelDialog(harness, { open: true }); // open 先置 true：拉取 effect 登记时捕获 open=true
  const effects = activeEffects(harness);
  assert.ok(effects.length >= 3, 'useLife＋订阅＋拉取 effect');
  const fetchBox = makeFetch({
    'killswitch.get': { disabled: false, markerPath: 'C:/x/api-master.disabled' },
    'modelPool.get': { apiSwitches: [{ provider: 'p1', enabled: true, window: null }], pools: { logic: [], normal: [], multimodal: [] } },
    'allowedModels.get': { source: 'settings', enabled: true, allowedModels: [{ provider: 'pA', model: 'mA' }], revision: 3, writable: true },
    'providers.list': [{ id: 'p1', name: 'P One' }, { id: 'pA', name: 'PA' }],
    'presetTaskMap.get': { map: {}, taskKinds: ['logic', 'normal', 'multimodal'] },
    'presets.list': { source: 'unavailable', presets: [] },
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchBox.fetchImpl;
  try {
    effects.forEach((fn, i) => { if (i !== 0) { try { fn(); } catch {} } }); // 订阅后可执行拉取 effect
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  const index = modelDialogCells();
  // 模型库跟随：打开另拉一次 config.version 作基线（轮询 effect 注册时即发），不计入「七法」序列
  assert.deepEqual(fetchBox.calls.map((c) => c.method).filter((m) => m !== 'config.version'), ['killswitch.get', 'modelPool.get', 'allowedModels.get', 'providers.list', 'presetTaskMap.get', 'presets.list', 'pool.list', 'apiStatus.list'], '打开拉八法（含停用插件开关状态 killswitch.get＋apiStatus.list）');
  assert.equal(fetchBox.calls.filter((c) => c.method === 'config.version').length, 1, '打开拉一次 config.version 作轮询基线');
  assert.deepEqual(fetchBox.calls.find((c) => c.method === 'presetTaskMap.get').params, {}, 'presetTaskMap.get 无参数');
  assert.deepEqual(harness.cells[index.pools].value.normal, [{ provider: 'pA', model: 'mA', enabled: true }], 'allowedModels 覆盖普通池（expandPoolList 展开：缺省勾选）');
  assert.equal(harness.cells[index.apiSwitches].value[0].enabled, true);
  assert.equal(harness.cells[index.allowedRevision].value, 3, '保留宿主 revision 供写回 expectedRevision');
  assert.equal(harness.cells[index.presetLoaded].value, true, 'presetTaskMap.get 成功 → presetLoaded');
  assert.equal(harness.cells[index.killDisabled].value, false, 'killswitch.get disabled:false → 开关镜像未停用');
  assert.equal(fetchBox.calls.find((c) => c.method === 'modelPool.get').init.body, '{"method":"modelPool.get","params":{}}');
});

test('模型池面板：打开拉 killswitch.get disabled:true → 停用镜像置位（横幅＋开关勾选；控件照常不禁用）', async () => {
  const harness = createHookHarness();
  renderModelDialog(harness, { open: true });
  const effects = activeEffects(harness);
  const fetchBox = makeFetch({
    'killswitch.get': { disabled: true, markerPath: 'C:/x/api-master.disabled' },
    'modelPool.get': { apiSwitches: [], pools: { logic: [], normal: [], multimodal: [] } },
    'allowedModels.get': { source: 'none', enabled: false, allowedModels: [] },
    'providers.list': [],
    'presetTaskMap.get': { map: {}, taskKinds: ['logic', 'normal', 'multimodal'] },
    'presets.list': { source: 'unavailable', presets: [] },
    'pool.list': [],
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchBox.fetchImpl;
  try {
    effects.forEach((fn, i) => { if (i !== 0) { try { fn(); } catch {} } });
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  const index = modelDialogCells();
  assert.equal(harness.cells[index.killDisabled].value, true, 'killswitch.get disabled:true → 镜像置位');
  const tree = renderModelDialog(harness);
  const banner = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'killswitch-banner');
  assert.ok(banner, '停用态显示横幅');
  has(texts(banner).join(''), tz('kill.banner'), '横幅文案');
  assert.equal(banner.p.role, 'alert');
  const checkbox = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'killswitch-checkbox');
  assert.ok(checkbox, '标题栏停用开关存在');
  assert.equal(checkbox.p.checked, true, '开关勾选＝停用态');
  const saveButton = findNode(tree, (n) => typeName(n.t) === 'Button' && texts(n).join('') === tz('common.save'));
  assert.equal(saveButton.p.disabled, false, '停用态控件不禁用（定调：管理面照常）');
});

test('停用插件开关：标题栏渲染（正常态未勾、无横幅）；切换发 killswitch.set 并即时镜像＋横幅＋toast；再切回恢复', async () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.open] = { value: true };
  const tree = renderModelDialog(harness);
  const toggle = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'killswitch-toggle');
  assert.ok(toggle, '标题栏停用开关存在');
  let checkbox = findNode(toggle, (n) => n.p?.['data-dsh-model-pool'] === 'killswitch-checkbox');
  assert.equal(checkbox.p.checked, false, '正常态未勾');
  assert.equal(typeof checkbox.p.onChange, 'function');
  assert.equal(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'killswitch-banner'), undefined, '正常态无横幅');
  assert.equal(texts(toggle).join(''), tz('kill.label'), '开关文案');

  // 切换 → killswitch.set {disabled:true} → 镜像置位＋横幅＋toast（即时生效：标志文件由服务端写）
  const box = makeFetch({ 'killswitch.set': { disabled: true } });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = box.fetchImpl;
  try {
    checkbox.p.onChange();
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(box.calls.map((c) => c.method), ['killswitch.set'], '切换发 killswitch.set');
  assert.deepEqual(box.calls[0].params, { disabled: true }, 'set 参数＝{disabled:true}');
  assert.equal(harness.cells[index.killDisabled].value, true, 'set 成功 → 镜像置位');
  assert.equal(harness.cells[index.killBusy].value, false, '请求完成后 killBusy 复位');
  const treeOn = renderModelDialog(harness);
  const banner = findNode(treeOn, (n) => n.p?.['data-dsh-model-pool'] === 'killswitch-banner');
  assert.ok(banner, '停用后显示横幅');
  has(texts(banner).join(''), tz('kill.banner'), '横幅文案');
  checkbox = findNode(treeOn, (n) => n.p?.['data-dsh-model-pool'] === 'killswitch-checkbox');
  assert.equal(checkbox.p.checked, true, '开关勾选＝停用态');
  has(texts(findNode(treeOn, (n) => n.p?.['data-dsh-model-pool'] === 'toast')).join(''), tz('kill.disabledToast'), 'toast 提示停用');

  // 再切回 → killswitch.set {disabled:false} → 镜像复位＋横幅消失＋恢复 toast
  const box2 = makeFetch({ 'killswitch.set': { disabled: false } });
  globalThis.fetch = box2.fetchImpl;
  try {
    checkbox.p.onChange();
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(box2.calls.map((c) => c.method), ['killswitch.set']);
  assert.deepEqual(box2.calls[0].params, { disabled: false });
  assert.equal(harness.cells[index.killDisabled].value, false, '恢复 → 镜像复位');
  const treeOff = renderModelDialog(harness);
  assert.equal(findNode(treeOff, (n) => n.p?.['data-dsh-model-pool'] === 'killswitch-banner'), undefined, '恢复后横幅消失');
  has(texts(findNode(treeOff, (n) => n.p?.['data-dsh-model-pool'] === 'toast')).join(''), tz('kill.enabledToast'), 'toast 提示恢复');
});

test('停用插件开关：killswitch.set 失败 → 不动镜像，error 行如实提示', async () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.open] = { value: true };
  const tree = renderModelDialog(harness);
  const checkbox = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'killswitch-checkbox');
  const failing = async () => ({ json: async () => ({ ok: false, error: 'failed to write disable marker: EACCES' }) });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = failing;
  try {
    checkbox.p.onChange();
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(harness.cells[index.killDisabled].value, false, '失败 → 镜像不动');
  assert.equal(texts(findNode(renderModelDialog(harness), (n) => n.p?.role === 'alert')).join(''), tz('kill.toggleFailed', { error: 'failed to write disable marker: EACCES' }), 'error 行如实提示');
});

test('静默重试提示（默认开启）：工具条渲染（缺省勾选＋标签＋说明句）；取消勾选即发 modelPool.silentNotices.set {silentNotices:false} 并镜像＋toast；再切回恢复', async () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.open] = { value: true };
  const tree = renderModelDialog(harness);
  const row = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'silent-toggle');
  assert.ok(row, '选项卡栏上方工具条存在静默重试提示行');
  let checkbox = findNode(row, (n) => n.p?.['data-dsh-model-pool'] === 'silent-checkbox');
  assert.ok(checkbox, '静默重试提示勾选框存在');
  assert.equal(checkbox.p.type, 'checkbox', 'checkbox 控件');
  assert.equal(checkbox.p.checked, true, '缺省勾选（约定「默认开启」：镜像初值 true＝静默）');
  assert.equal(checkbox.p['aria-label'], tz('silent.label'), 'aria 标签');
  has(texts(row).join(''), tz('silent.label'), '标签文案');
  const hint = findNode(row, (n) => n.p?.['data-dsh-model-pool'] === 'silent-hint');
  has(texts(hint).join(''), tz('silent.hint'), '说明句交代缺省态');
  has(texts(hint).join(''), tz('silent.hint'), '说明句交代取消勾选后的行为');

  // 取消勾选 → modelPool.silentNotices.set {silentNotices:false} → 镜像复位＋toast（即时保存：服务端单键写，显式 false 落盘跨升级持久）
  const box = makeFetch({ 'modelPool.silentNotices.set': { saved: true, silentNotices: false, updatedAt: 1 } });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = box.fetchImpl;
  try {
    checkbox.p.onChange();
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(box.calls.map((c) => c.method), ['modelPool.silentNotices.set'], '切换即保存（独立单键端点，不带池/开关数据）');
  assert.deepEqual(box.calls[0].params, { silentNotices: false }, '取消勾选 → set 参数＝{silentNotices:false}');
  assert.equal(harness.cells[index.silentNotices].value, false, 'set 成功 → 镜像复位（播报态）');
  assert.equal(harness.cells[index.silentBusy].value, false, '请求完成后 silentBusy 复位');
  assert.equal(harness.cells[index.dirty].value !== true, true, '即时保存不置 dirty（不属于面板未保存改动）');
  const treeOff = renderModelDialog(harness);
  checkbox = findNode(findNode(treeOff, (n) => n.p?.['data-dsh-model-pool'] === 'silent-toggle'), (n) => n.p?.['data-dsh-model-pool'] === 'silent-checkbox');
  assert.equal(checkbox.p.checked, false, '未勾选＝播报态');
  has(texts(findNode(treeOff, (n) => n.p?.['data-dsh-model-pool'] === 'toast')).join(''), tz('silent.offToast'), 'toast 提示已恢复显示');

  // 再勾回 → {silentNotices:true} → 镜像置位＋静默 toast
  const box2 = makeFetch({ 'modelPool.silentNotices.set': { saved: true, silentNotices: true, updatedAt: 2 } });
  globalThis.fetch = box2.fetchImpl;
  try {
    checkbox.p.onChange();
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(box2.calls.map((c) => c.method), ['modelPool.silentNotices.set']);
  assert.deepEqual(box2.calls[0].params, { silentNotices: true });
  assert.equal(harness.cells[index.silentNotices].value, true, '勾回 → 镜像置位（静默态）');
  const treeOn = renderModelDialog(harness);
  has(texts(findNode(treeOn, (n) => n.p?.['data-dsh-model-pool'] === 'toast')).join(''), tz('silent.onToast'), 'toast 提示已静默');
});

test('静默重试提示：镜像缺省勾选（未拉取即 true）；modelPool.silentNotices.set 失败 → 不动镜像，error 行如实提示', async () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.open] = { value: true };
  const tree = renderModelDialog(harness);
  const checkbox = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'silent-checkbox');
  assert.equal(harness.cells[index.silentNotices].value, true, '镜像初值＝true（缺省开启，拉取前也勾选）');
  assert.equal(checkbox.p.checked, true, '渲染缺省勾选');
  const failing = async () => ({ json: async () => ({ ok: false, error: 'invalid model pool: silentNotices must be a boolean' }) });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = failing;
  try {
    checkbox.p.onChange();
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(harness.cells[index.silentNotices].value, true, '失败 → 镜像不动（保持缺省勾选）');
  assert.equal(harness.cells[index.silentBusy].value, false, '失败 → 在途复位');
  assert.equal(texts(findNode(renderModelDialog(harness), (n) => n.p?.role === 'alert')).join(''), tz('silent.toggleFailed', { error: 'invalid model pool: silentNotices must be a boolean' }), 'error 行如实提示');
});

test('静默重试提示（默认开启）：打开拉取 modelPool.get 缺键/未配置 → 勾选镜像；显式 false → 未勾选', async () => {
  const harness = createHookHarness();
  renderModelDialog(harness, { open: true });
  const effects = activeEffects(harness);
  // 缺键（旧文件/未配置）→ 缺省开＝勾选
  const fetchBox = makeFetch({
    'killswitch.get': { disabled: false, markerPath: 'C:/x/api-master.disabled' },
    'modelPool.get': { apiSwitches: [], pools: { logic: [], normal: [], multimodal: [] } },
    'allowedModels.get': { source: 'none', enabled: false, allowedModels: [] },
    'providers.list': [],
    'presetTaskMap.get': { map: {}, taskKinds: ['logic', 'normal', 'multimodal'] },
    'presets.list': { source: 'unavailable', presets: [] },
    'pool.list': [],
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchBox.fetchImpl;
  try {
    effects.forEach((fn, i) => { if (i !== 0) { try { fn(); } catch {} } });
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  const index = modelDialogCells();
  assert.equal(harness.cells[index.silentNotices].value, true, '存储缺键 → 缺省勾选（默认开启）');
  const treeOn = renderModelDialog(harness);
  const checkboxOn = findNode(treeOn, (n) => n.p?.['data-dsh-model-pool'] === 'silent-checkbox');
  assert.equal(checkboxOn.p.checked, true, '渲染勾选态');

  // 显式 false（用户曾取消勾选，盘上落 silentNotices:false）→ 未勾选
  const harness2 = createHookHarness();
  renderModelDialog(harness2, { open: true });
  const effects2 = activeEffects(harness2);
  const fetchBox2 = makeFetch({
    'killswitch.get': { disabled: false, markerPath: 'C:/x/api-master.disabled' },
    'modelPool.get': { apiSwitches: [], pools: { logic: [], normal: [], multimodal: [] }, silentNotices: false },
    'allowedModels.get': { source: 'none', enabled: false, allowedModels: [] },
    'providers.list': [],
    'presetTaskMap.get': { map: {}, taskKinds: ['logic', 'normal', 'multimodal'] },
    'presets.list': { source: 'unavailable', presets: [] },
    'pool.list': [],
  });
  globalThis.fetch = fetchBox2.fetchImpl;
  try {
    effects2.forEach((fn, i) => { if (i !== 0) { try { fn(); } catch {} } });
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  const index2 = modelDialogCells();
  assert.equal(harness2.cells[index2.silentNotices].value, false, '显式 false → 未勾选（播报态，跨升级持久）');
});

test('模型池面板：保存 → 并行 modelPool.set（全量）＋ allowedModels.set（普通池导出写回）；写回降级时 toast 如实提示', async () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.open] = { value: true };
  harness.cells[index.apiSwitches] = { value: [{ provider: 'p1', enabled: true, disabledWindows: [] }] };
  harness.cells[index.pools] = { value: { logic: [], normal: [{ provider: 'pA', model: 'mA' }], multimodal: [] } };
  harness.cells[index.allowedRevision] = { value: 3 };
  const tree = renderModelDialog(harness);
  const saveButton = findNode(tree, (n) => typeName(n.t) === 'Button' && texts(n).join('') === tz('common.save'));
  assert.ok(saveButton, '缺少保存按钮');

  // 写回失败（settings 不可用 → written:false）：toast 带降级提示，不静默
  const degraded = makeFetch({
    'modelPool.set': { saved: true, updatedAt: 123 },
    'allowedModels.set': { written: false, reason: 'settings-service-unavailable', message: '宿主 settings 服务不可用（仅本插件存储）' },
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = degraded.fetchImpl;
  try {
    saveButton.p.onClick();
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(degraded.calls.map((c) => c.method).join(','), 'modelPool.set,allowedModels.set');
  assert.deepEqual(degraded.calls[1].params.allowedModels, [{ provider: 'pA', model: 'mA' }], '普通池导出为 allowedModels 写回');
  assert.equal(degraded.calls[1].params.revision, 3, '写回带宿主 revision（expectedRevision）');
  assert.equal(degraded.calls[0].params.pools.normal[0].model, 'mA', 'modelPool.set 全量保存');
  const after = renderModelDialog(harness);
  const toast = findNode(after, (n) => n.p?.['data-dsh-model-pool'] === 'toast');
  assert.ok(toast, '保存后 toast');
  has(texts(toast).join(' '), tz('save.pluginOnly', { reason: '宿主 settings 服务不可用（仅本插件存储）' }), '写回降级如实提示');

  // 写回成功：toast 显示已同步
  const ok = makeFetch({
    'modelPool.set': { saved: true, updatedAt: 456 },
    'allowedModels.set': { written: true, revision: 4, allowedModels: [{ provider: 'pA', model: 'mA' }] },
  });
  const harness2 = createHookHarness();
  const idx2 = modelDialogCells();
  harness2.cells[idx2.open] = { value: true };
  harness2.cells[idx2.apiSwitches] = { value: [] };
  harness2.cells[idx2.pools] = { value: { logic: [], normal: [{ provider: 'pA', model: 'mA' }], multimodal: [] } };
  harness2.cells[idx2.allowedRevision] = { value: 3 };
  current = harness2;
  harness2.beginRender();
  const tree2 = api.ModelPoolDialog();
  const save2 = findNode(tree2, (n) => typeName(n.t) === 'Button' && texts(n).join('') === tz('common.save'));
  globalThis.fetch = ok.fetchImpl;
  try {
    save2.p.onClick();
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  const after2 = renderModelDialog(harness2);
  const toast2 = findNode(after2, (n) => n.p?.['data-dsh-model-pool'] === 'toast');
  has(texts(toast2).join(' '), tz('save.allowedSynced'), '写回成功提示');
  await new Promise((resolve) => setTimeout(resolve, 7100)); // 等 toast 定时器，避免悬挂
});

test('模型池面板：普通池勾空保存 → toast 显示「普通列表为空，未同步到宿主」（中英双语同步）', async () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.open] = { value: true };
  harness.cells[index.apiSwitches] = { value: [{ provider: 'p1', enabled: true, disabledWindows: [] }] };
  harness.cells[index.pools] = { value: { logic: [], normal: [], multimodal: [] } };
  harness.cells[index.allowedRevision] = { value: 3 };
  const tree = renderModelDialog(harness);
  const saveButton = findNode(tree, (n) => typeName(n.t) === 'Button' && texts(n).join('') === tz('common.save'));
  assert.ok(saveButton, '缺少保存按钮');
  const emptyBox = makeFetch({
    'modelPool.set': { saved: true, updatedAt: 789 },
    'allowedModels.set': { written: false, reason: 'empty-pool-not-synced', message: '普通列表为空，未同步到宿主' },
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = emptyBox.fetchImpl;
  try {
    saveButton.p.onClick();
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(emptyBox.calls[1].params.allowedModels, [], '空普通池导出空数组');
  const afterZh = renderModelDialog(harness);
  const toastZh = findNode(afterZh, (n) => n.p?.['data-dsh-model-pool'] === 'toast');
  assert.ok(toastZh, '保存后应显示 toast');
  const zhText = texts(toastZh).join(' ');
  has(zhText, tz('save.emptyPoolNotSynced'), '中文 toast 显示空池未同步提示');
  assert.equal(zhText.includes('需手动同步'), false, '空池提示不误导用户手动同步');
  // 切换英文 t 重渲染：同一 toast 描述符即时切为英文
  current = harness;
  harness.beginRender();
  const afterEn = api.ModelPoolDialog({ t: te });
  const toastEn = findNode(afterEn, (n) => n.p?.['data-dsh-model-pool'] === 'toast');
  const enText = texts(toastEn).join(' ');
  has(enText, te('save.emptyPoolNotSynced'), '英文 toast 同步显示空池未同步提示');
  await new Promise((resolve) => setTimeout(resolve, 7100)); // 等 toast 定时器，避免悬挂
});

test('模型池面板：连续两次保存 → 第一次写回返回 revision N+1 后立即回填，第二次保存请求必须携带 N+1（不再用旧 revision 撞冲突）', async () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.open] = { value: true };
  harness.cells[index.apiSwitches] = { value: [{ provider: 'p1', enabled: true, disabledWindows: [] }] };
  harness.cells[index.pools] = { value: { logic: [], normal: [{ provider: 'pA', model: 'mA' }], multimodal: [] } };
  harness.cells[index.allowedRevision] = { value: 3 };

  const calls = [];
  let writeCount = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ method: body.method, params: body.params });
    if (body.method === 'modelPool.set') {
      return { json: async () => ({ ok: true, data: { saved: true, updatedAt: Date.now() } }) };
    }
    if (body.method === 'allowedModels.set') {
      writeCount += 1;
      const nextRev = 3 + writeCount; // 第 1 次返回 4，第 2 次返回 5
      return { json: async () => ({ ok: true, data: { written: true, revision: nextRev, allowedModels: body.params.allowedModels } }) };
    }
    return { json: async () => ({ ok: true, data: {} }) };
  };
  try {
    // 第一次保存：携带初始 revision 3，服务端写回后返回 revision 4
    const tree1 = renderModelDialog(harness);
    const saveBtn1 = findNode(tree1, (n) => typeName(n.t) === 'Button' && texts(n).join('') === tz('common.save'));
    assert.ok(saveBtn1, '缺少保存按钮（第一次）');
    saveBtn1.p.onClick();
    await flush();

    // 第二次保存（不重开面板）：应携带第一次返回的 revision 4，而不是载入时的 3
    const tree2 = renderModelDialog(harness);
    const saveBtn2 = findNode(tree2, (n) => typeName(n.t) === 'Button' && texts(n).join('') === tz('common.save'));
    assert.ok(saveBtn2, '缺少保存按钮（第二次）');
    saveBtn2.p.onClick();
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  const allowedCalls = calls.filter((c) => c.method === 'allowedModels.set');
  assert.equal(allowedCalls.length, 2, '两次保存均应发出 allowedModels.set');
  assert.equal(allowedCalls[0].params.revision, 3, '第一次保存携带载入时的 revision 3');
  assert.equal(allowedCalls[1].params.revision, 4, '第二次保存必须携带第一次返回的新 revision 4');
  assert.equal(harness.cells[index.allowedRevision].value, 5, '第二次保存成功后状态继续更新为 revision 5');
  await new Promise((resolve) => setTimeout(resolve, 7100)); // 等 toast 定时器，避免悬挂
});

/* ---------- ⑩ 模型池面板：Preset 任务类型映射节（第四节） ---------- */

/** 可控应答 fetch 替身：responses[method] = { ok, data?, error? }；未登记方法 → { ok:false, error:'unknown method' }。
 *  与 makeFetch 的区别：能模拟服务端 400（ok:false 带错误文案），用于「失败不静默」用例。 */
function makeFetchRaw(responses) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, init, method: body.method, params: body.params });
    const r = responses[body.method];
    const payload = r ? { ok: r.ok === true, data: r.data, error: r.error } : { ok: false, error: 'unknown method' };
    return { json: async () => payload };
  };
  return { calls, fetchImpl };
}
/** 收集全部命中节点（深度优先、文档序）。 */
function findAll(node, predicate, acc = []) {
  if (!node || typeof node !== 'object') return acc;
  if (predicate(node)) acc.push(node);
  for (const child of subTrees(node)) findAll(child, predicate, acc);
  return acc;
}
/** 执行 harness 里除 useLife 清理外的全部 effect（订阅＋拉取），用给定 fetch 替身并 flush。 */
async function runEffects(harness, box) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = box.fetchImpl;
  try {
    activeEffects(harness).forEach((fn, i) => { if (i !== 0) { try { fn(); } catch {} } });
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
}
/** 点树里文案为 label 的 primitives.Button（同步调用 onClick）。 */
function clickButton(tree, label) {
  const button = findNode(tree, (n) => typeName(n.t) === 'Button' && texts(n).join('') === label);
  assert.ok(button, `缺少按钮「${label}」`);
  button.p.onClick();
}
/** 异步点「保存」并 flush，结束后恢复 fetch。 */
async function clickSave(tree, box) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = box.fetchImpl;
  try {
    clickButton(tree, tz('common.save'));
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('模型池弹层：六选项卡结构（tablist＋tabpanel，mapping 插在 switches 前）；三个池页只含池一节（映射节已迁出）；mapping 页结构＝标题＋说明＋行/空态，任何页都没有「添加映射」行', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.presetLoaded] = { value: true };
  let tree = renderModelDialog(harness);
  const tablist = findNode(tree, (n) => n.p?.role === 'tablist');
  assert.ok(tablist, '缺选项卡栏（role=tablist）');
  const tabs = tablist.c.filter((n) => n.p?.role === 'tab');
  assert.deepEqual(tabs.map((t) => texts(t).join('')), [tz('kind.logic'), tz('kind.normal'), tz('kind.multimodal'), tz('tab.mapping'), tz('switch.title'), tz('tab.preview')], '六个选项卡顺序与文案（约定「全局模型池再加一页」）');
  assert.deepEqual(tabs.map((t) => t.p['aria-selected']), [true, false, false, false, false, false], '默认选中逻辑型');
  assert.deepEqual(tabs.map((t) => t.p['data-tab']), ['logic', 'normal', 'multimodal', 'mapping', 'switches', 'preview'], '选项卡 id 顺序');
  assert.deepEqual(tabs.map((t) => t.p['aria-controls']), ['mp-panel-logic', 'mp-panel-normal', 'mp-panel-multimodal', 'mp-panel-mapping', 'mp-panel-switches', 'mp-panel-preview'], 'aria-controls 指向各面板 id');
  const cardsOf = (t) => findAll(findNode(t, (n) => n.p?.role === 'tabpanel'), (n) => typeof n.p?.['data-dsh-model-pool'] === 'string' && ['switches', 'pools', 'add', 'preset-map'].includes(n.p['data-dsh-model-pool'])).map((n) => n.p['data-dsh-model-pool']);
  let panel = findNode(tree, (n) => n.p?.role === 'tabpanel');
  assert.ok(panel, '缺 tabpanel');
  assert.equal(panel.p['data-tab'], 'logic');
  assert.equal(panel.p.id, 'mp-panel-logic');
  assert.deepEqual(cardsOf(tree), ['pools'], '逻辑型页只含池一节：映射节整体迁出，不含总开关（「添加 API」早已删）');
  // 六个页签都没有「添加映射」行的任何部件（名输入框/候选下拉/类型下拉/按钮）——添加行整体取消
  const noAddRow = (t, where) => {
    assert.equal(findNode(t, (n) => n.p?.['data-dsh-model-pool'] === 'preset-name-input'), undefined, `${where} 无 preset 名输入框`);
    assert.equal(findNode(t, (n) => n.p?.['data-dsh-model-pool'] === 'preset-picker'), undefined, `${where} 无候选下拉`);
    assert.equal(findNode(t, (n) => n.p?.['data-dsh-model-pool'] === 'preset-add-kind'), undefined, `${where} 无类型下拉`);
    assert.equal(findNode(t, (n) => typeName(n.t) === 'Button' && /添加映射|Add mapping/.test(texts(n).join(''))), undefined, `${where} 无「添加映射」按钮`);
    assert.equal(findNode(t, (n) => n.p?.['data-dsh-model-pool'] === 'preset-map-notice'), undefined, `${where} 无添加行提示位`);
  };
  // 三个池页都不再渲染映射节（标题/说明/过滤表整体删除）
  for (const tab of ['logic', 'normal', 'multimodal']) {
    harness.cells[index.activeTab] = { value: tab };
    tree = renderModelDialog(harness);
    assert.equal(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preset-map'), undefined, `${tab} 页无映射节`);
    noAddRow(tree, `${tab} 页`);
    assert.equal(findNode(tree, (n) => /^哪些 agent 算/.test(texts(n).join(''))), undefined, `${tab} 页无「哪些 agent 算…」标题`);
    assert.deepEqual(cardsOf(tree), ['pools'], `${tab} 页只有池一节`);
  }
  // 切到 mapping 页
  harness.cells[index.activeTab] = { value: 'mapping' };
  tree = renderModelDialog(harness);
  panel = findNode(tree, (n) => n.p?.role === 'tabpanel');
  assert.equal(panel.p['data-tab'], 'mapping');
  assert.equal(panel.p.id, 'mp-panel-mapping');
  assert.equal(panel.p['aria-labelledby'], 'mp-tab-mapping');
  assert.deepEqual(cardsOf(tree), ['preset-map'], 'mapping 页只含映射一节：不含池、不含总开关');
  assert.equal(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'pool-row'), undefined, 'mapping 页不渲染池行');
  const section = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preset-map');
  assert.equal(section.p.style.border, '1px solid rgba(127,127,127,0.28)', '沿用 S.card 内联样式');
  const heading = findNode(section, (n) => typeName(n.t) === 'h3');
  assert.equal(texts(heading).join(''), tz('preset.heading'), '页标题文案');
  const hint = findNode(section, (n) => n.p?.['data-dsh-model-pool'] === 'preset-map-hint');
  assert.ok(hint, '页标题下缺说明文字');
  assert.equal(texts(hint).join(''), tz('preset.hint'), '说明句文案');
  assert.equal(hint.p.style.fontSize, '12px', '小字说明');
  const empty = findNode(section, (n) => n.p?.['data-dsh-model-pool'] === 'preset-map-empty');
  assert.ok(empty, '加载成功且登记表读不到、也无改过的键 → 空态');
  assert.equal(texts(empty).join(''), tz('preset.empty'), '空态文案');
  assert.equal(findNode(section, (n) => n.p?.['data-dsh-model-pool'] === 'preset-map-unloaded'), undefined, '已加载不显示未加载提示');
  noAddRow(tree, 'mapping 页');
  assert.deepEqual(section.c.filter(Boolean).map((k) => k.p?.['data-dsh-model-pool'] ?? typeName(k.t)), ['h3', 'preset-map-hint', 'preset-map-empty'], '卡片内只有说明＋空态＋关闭按钮之前的结构，没有添加行');
  // 生效预览页不动：无映射节
  harness.cells[index.activeTab] = { value: 'preview' };
  tree = renderModelDialog(harness);
  assert.equal(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preset-map'), undefined, '生效预览页无映射节（不动）');
  assert.equal(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'pools'), undefined, '生效预览页无池节（不动）');
});

test('Preset 映射节：打开弹层拉 presetTaskMap.get＋presets.list 回填；行＝登记表全部在册预设 ∪ 用户文件已有键（N 个在册 N 行）；每行类型与来源跟服务端一致；在册行无删除、旧键行有删除', async () => {
  const harness = createHookHarness();
  renderModelDialog(harness, { open: true });
  const box = makeFetchRaw({
    'killswitch.get': { ok: true, data: { disabled: false, markerPath: 'C:/x/api-master.disabled' } },
    'modelPool.get': { ok: true, data: { apiSwitches: [], pools: { logic: [], normal: [], multimodal: [] } } },
    'allowedModels.get': { ok: true, data: { source: 'none', enabled: false, allowedModels: [] } },
    'providers.list': { ok: true, data: [] },
    'presetTaskMap.get': { ok: true, data: { map: { reviewer: 'normal', ' writer ': 'logic', broken: 'nope', '': 'logic' }, taskKinds: ['logic', 'normal', 'multimodal'] } },
    'presets.list': { ok: true, data: { source: 'host', presets: [
      { id: 'reviewer', kind: 'normal', source: 'user', defaultKind: 'logic' },
      { id: 'builder', kind: 'normal', source: 'default', defaultKind: 'normal' },
      { id: 'builder', kind: 'normal', source: 'default', defaultKind: 'normal' },
      { id: ' ', kind: 'normal', source: 'default', defaultKind: 'normal' },
    ] } },
    'pool.list': { ok: true, data: [] },
  });
  await runEffects(harness, box);
  assert.deepEqual(box.calls.map((c) => c.method).filter((m) => m !== 'config.version'), ['killswitch.get', 'modelPool.get', 'allowedModels.get', 'providers.list', 'presetTaskMap.get', 'presets.list', 'pool.list', 'apiStatus.list'], '打开拉八法（含 killswitch.get＋apiStatus.list）');
  assert.equal(box.calls.filter((c) => c.method === 'config.version').length, 1, '打开拉一次 config.version 作轮询基线');
  const index = modelDialogCells();
  assert.deepEqual(harness.cells[index.presetMap].value, { reviewer: 'normal', writer: 'logic' }, '回填并归一（键 trim；非法值/空键剔除）——编辑态只有用户改过的键');
  assert.equal(harness.cells[index.presetLoaded].value, true);
  assert.deepEqual(harness.cells[index.presetCandidates].value, { source: 'host', list: ['reviewer', 'builder'], meta: { reviewer: { defaultKind: 'logic' }, builder: { defaultKind: 'normal' } } }, '候选 trim/去空/去重；defaultKind 进 meta');
  harness.cells[index.activeTab] = { value: 'mapping' }; // 映射行只在新映射页渲染（池页不再含映射节）
  const tree = renderModelDialog(harness);
  const rows = findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preset-row');
  // 2 个在册（reviewer、builder）＋ 1 个只在用户文件里的旧键（writer）＝ 3 行，按名码点序
  assert.deepEqual(rows.map((r) => r.p['data-preset']), ['builder', 'reviewer', 'writer'], '行＝在册 ∪ 用户文件已有键，按名序');
  assert.deepEqual(rows.map((r) => [r.p['data-kind'], r.p['data-source'], r.p['data-removable']]), [
    ['normal', 'default', 'false'],
    ['normal', 'user', 'false'],
    ['logic', 'user', 'true'],
  ], 'builder＝现算默认普通；reviewer＝用户改成普通；writer＝登记表里已没有的旧键（可删）');
  assert.equal(texts(rows[0].c[0]).join(''), 'builder', '左边显示 agentPreset 名');
  const group = findNode(rows[1], (n) => n.p?.role === 'radiogroup');
  assert.equal(group.p['aria-label'], tz('preset.groupAria', { name: "reviewer" }));
  assert.deepEqual(group.c.map((b) => ({ label: texts(b).join(''), checked: b.p['aria-checked'], role: b.p.role })), [
    { label: tz('kind.logic'), checked: false, role: 'radio' },
    { label: tz('kind.normal'), checked: true, role: 'radio' },
    { label: tz('kind.multimodal'), checked: false, role: 'radio' },
  ], 'reviewer＝用户改成的普通：三个带 aria 的按钮，选中者 aria-checked');
  const radioOf = (row, kind) => findNode(row, (n) => n.p?.role === 'radio' && n.p['data-kind'] === kind)?.p['aria-checked'];
  assert.deepEqual([radioOf(rows[0], 'normal'), radioOf(rows[2], 'logic')], [true, true], 'builder 默认普通、writer 逻辑型');
  const delButton = (row) => findNode(row, (n) => typeName(n.t) === 'button' && n.p?.['aria-label'] === tz('preset.removeAria', { name: row.p['data-preset'] }));
  assert.equal(delButton(rows[0]), undefined, '在册预设的行不出删除按钮');
  assert.equal(delButton(rows[1]), undefined, '在册预设即使用户改过也不出删除按钮（改回默认即撤销，不需要删）');
  assert.ok(delButton(rows[2]), '登记表里已没有的旧键行出删除按钮');
  assert.equal(delButton(rows[2]).p.title, tz('preset.staleTitle'), '删除按钮 title 说明这行是已不在登记表的旧键');
});

test('映射页：broken 预设照列并标不可用；系统显示名进 title/文字；登记表读不到时只列用户文件里的键（全部可删）', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.presetLoaded] = { value: true };
  harness.cells[index.presetMap] = { value: { 'gone-agent': 'multimodal' } };
  harness.cells[index.presetCandidates] = { value: api.initPresetCandidates({ source: 'host', presets: [
    { id: 'vision', name: '识图助手', broken: 'persona: missing', kind: 'multimodal', source: 'default', defaultKind: 'multimodal' },
    { id: 'plain', kind: 'normal', source: 'default', defaultKind: 'normal' },
  ] }) };
  harness.cells[index.activeTab] = { value: 'mapping' };
  let tree = renderModelDialog(harness);
  let rows = findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preset-row');
  assert.deepEqual(rows.map((r) => [r.p['data-preset'], r.p['data-kind'], r.p['data-removable']]), [['gone-agent', 'multimodal', 'true'], ['plain', 'normal', 'false'], ['vision', 'multimodal', 'false']], 'broken 的 vision 照列（排最后是因为名序 v > p > g）');
  const vision = rows[2];
  const nameNode = vision.c[0];
  assert.equal(texts(nameNode).join(''), tz('preset.candidateBroken', { name: tz('preset.candidateNamed', { name: '识图助手', id: 'vision' }) }), 'broken 行名字带「（不可用）」并显示系统名');
  has(nameNode.p.title, tz('preset.brokenTitle'), 'name 的 title 说明挂载失败');
  has(nameNode.p.title, 'persona: missing', 'title 带宿主给的失败原因');
  assert.equal(findNode(vision, (n) => typeName(n.t) === 'button' && n.p?.['aria-label'] === tz('preset.removeAria', { name: 'vision' })), undefined, 'broken 但在册 → 不可删');
  assert.equal(findNode(vision, (n) => n.p?.role === 'radio' && n.p['data-kind'] === 'multimodal')?.p['aria-checked'], true, 'broken 行仍显示其类型（默认多模态）');
  // 登记表读不到：只剩用户文件里的键
  harness.cells[index.presetCandidates] = { value: { source: 'unavailable', list: [], meta: {} } };
  tree = renderModelDialog(harness);
  rows = findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preset-row');
  assert.deepEqual(rows.map((r) => [r.p['data-preset'], r.p['data-kind'], r.p['data-removable']]), [['gone-agent', 'multimodal', 'true']], '登记表不可读 → 只列旧键，可删');
});

test('映射页：全量列出——不按类型过滤、按 agent 名码点序（大写先于小写）；每行三选一反映各自类型；编辑态键序不变；三池页不再出现映射行', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.presetLoaded] = { value: true };
  // 插入序故意打乱（writer 先、Alpha 后），四种归属都有；登记表只含 writer/builder（其余是旧键）
  harness.cells[index.presetMap] = { value: { writer: 'logic', reviewer: 'normal', builder: 'multimodal', Alpha: 'logic' } };
  harness.cells[index.presetCandidates] = { value: api.initPresetCandidates({ source: 'host', presets: [
    { id: 'writer', kind: 'logic', source: 'user', defaultKind: 'normal' },
    { id: 'builder', kind: 'multimodal', source: 'user', defaultKind: 'normal' },
  ] }) };
  harness.cells[index.activeTab] = { value: 'mapping' };
  const tree = renderModelDialog(harness);
  const rows = findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preset-row');
  assert.deepEqual(rows.map((r) => r.p['data-preset']), ['Alpha', 'builder', 'reviewer', 'writer'], '四条全部列出（逻辑型/普通/多模态一个不漏），按名码点序：大写 A(65) 先于小写');
  const checkedOf = (row) => findNode(row, (n) => n.p?.role === 'radiogroup').c.map((b) => b.p['aria-checked']);
  assert.deepEqual(checkedOf(rows[0]), [true, false, false], 'Alpha＝逻辑型');
  assert.deepEqual(checkedOf(rows[1]), [false, false, true], 'builder＝多模态');
  assert.deepEqual(checkedOf(rows[2]), [false, true, false], 'reviewer＝普通');
  assert.deepEqual(checkedOf(rows[3]), [true, false, false], 'writer＝逻辑型');
  assert.equal(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preset-map-empty'), undefined, '有行不显示空态');
  assert.deepEqual(Object.keys(harness.cells[index.presetMap].value), ['writer', 'reviewer', 'builder', 'Alpha'], '排序只影响展示，编辑态键序（保存时的写回序）不变');
  for (const tab of ['logic', 'normal', 'multimodal']) {
    harness.cells[index.activeTab] = { value: tab };
    const t = renderModelDialog(harness);
    assert.equal(findAll(t, (n) => n.p?.['data-dsh-model-pool'] === 'preset-row').length, 0, `${tab} 页无映射行`);
    assert.deepEqual(harness.cells[index.presetMap].value, { writer: 'logic', reviewer: 'normal', builder: 'multimodal', Alpha: 'logic' }, '切页不动映射数据');
  }
});

test('映射页：改一行保存 → presetTaskMap.set 的 map 只有这一个键（默认值不落盘）；改回默认值 → 该键从 map 移除；并行调用与线上字节形态；未加载且未改动时保存不发 set', async () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.presetLoaded] = { value: true };
  harness.cells[index.presetMap] = { value: {} };
  // 登记表 3 个：reviewer 默认逻辑型、writer 默认普通、vision 默认多模态；用户都没改过 → 文件为空
  harness.cells[index.presetCandidates] = { value: api.initPresetCandidates({ source: 'host', presets: [
    { id: 'reviewer', kind: 'logic', source: 'default', defaultKind: 'logic' },
    { id: 'writer', kind: 'normal', source: 'default', defaultKind: 'normal' },
    { id: 'vision', kind: 'multimodal', source: 'default', defaultKind: 'multimodal' },
  ] }) };
  harness.cells[index.activeTab] = { value: 'mapping' };
  let tree = renderModelDialog(harness);
  const rowOf = (t, id) => findNode(t, (n) => n.p?.['data-dsh-model-pool'] === 'preset-row' && n.p['data-preset'] === id);
  const radio = (t, id, kind) => findNode(rowOf(t, id), (n) => n.p?.role === 'radio' && n.p['data-kind'] === kind);
  assert.deepEqual(harness.cells[index.presetMap].value, {}, '没改过 → 编辑态为空（默认值不进表）');
  // 改 writer（默认普通）→ 多模态：这是与默认不同的值 → 入表
  radio(tree, 'writer', 'multimodal').p.onClick();
  assert.deepEqual(harness.cells[index.presetMap].value, { writer: 'multimodal' }, '只改的这一行入表，其余两行仍是现算默认、不进表');
  assert.equal(harness.cells[index.presetDirty].value, true);
  tree = renderModelDialog(harness);
  assert.equal(rowOf(tree, 'writer').p['data-source'], 'user', '改后该行来源＝用户');
  assert.deepEqual([rowOf(tree, 'reviewer').p['data-source'], rowOf(tree, 'vision').p['data-source']], ['default', 'default'], '其余行仍是默认');
  assert.deepEqual([radio(tree, 'reviewer', 'logic').p['aria-checked'], radio(tree, 'writer', 'multimodal').p['aria-checked'], radio(tree, 'vision', 'multimodal').p['aria-checked']], [true, true, true], '三行各自类型正确');
  const box = makeFetchRaw({
    'modelPool.set': { ok: true, data: { saved: true, updatedAt: 123 } },
    'allowedModels.set': { ok: true, data: { written: false, message: '宿主 settings 服务不可用（仅本插件存储）' } },
    'presetTaskMap.set': { ok: true, data: { saved: true, map: { writer: 'multimodal' } } },
  });
  await clickSave(tree, box);
  assert.deepEqual(box.calls.map((c) => c.method), ['modelPool.set', 'allowedModels.set', 'presetTaskMap.set'], '保存三法并行');
  assert.deepEqual(box.calls[2].params, { map: { writer: 'multimodal' } }, 'set 参数形状 { map: { <preset>: kind } }，只含改过的键');
  assert.equal(box.calls[2].init.body, '{"method":"presetTaskMap.set","params":{"map":{"writer":"multimodal"}}}', '线上字节形态：数据文件只会落这一个键');
  assert.equal(box.calls[2].url, '/api/api-master/api');
  assert.equal(harness.cells[index.presetDirty].value, false, '保存成功后 dirty 复位');
  // 再把 writer 点回「普通」（＝它的默认值）→ 键从表里移除（回到现算默认）
  tree = renderModelDialog(harness);
  radio(tree, 'writer', 'normal').p.onClick();
  assert.deepEqual(harness.cells[index.presetMap].value, {}, '改回默认值 → 该键移除');
  assert.equal(harness.cells[index.presetDirty].value, true, '撤销也算改动（要把删除写回文件）');
  tree = renderModelDialog(harness);
  assert.equal(rowOf(tree, 'writer').p['data-source'], 'default', '改回后该行回到默认来源');
  const box2 = makeFetchRaw({
    'modelPool.set': { ok: true, data: { saved: true, updatedAt: 124 } },
    'allowedModels.set': { ok: true, data: { written: true } },
    'presetTaskMap.set': { ok: true, data: { saved: true, map: {} } },
  });
  await clickSave(tree, box2);
  assert.deepEqual(box2.calls.find((c) => c.method === 'presetTaskMap.set').params, { map: {} }, '保存写回空表（键已移除）');
  // 点当前已选的值＝无改动
  const before = harness.cells[index.presetMap].value;
  radio(renderModelDialog(harness), 'reviewer', 'logic').p.onClick();
  assert.equal(harness.cells[index.presetMap].value, before, '点已选中的默认值 → 编辑态原引用不变');
  // 对照：未加载且未改动 → 不发 presetTaskMap.set（避免用空表覆盖服务端映射）
  const harness2 = createHookHarness();
  const index2 = modelDialogCells();
  harness2.cells[index2.open] = { value: true };
  current = harness2;
  harness2.beginRender();
  const tree2 = api.ModelPoolDialog();
  const box3 = makeFetchRaw({
    'modelPool.set': { ok: true, data: { saved: true, updatedAt: 1 } },
    'allowedModels.set': { ok: true, data: { written: true } },
    'presetTaskMap.set': { ok: true, data: { saved: true, map: {} } },
  });
  await clickSave(tree2, box3);
  assert.equal(box3.calls.map((c) => c.method).join(','), 'modelPool.set,allowedModels.set', '未加载且未改动 → 不发 set');
  assert.equal(findNode(renderModelDialog(harness2), (n) => n.p?.['data-dsh-model-pool'] === 'toast') !== undefined, true, '模型池保存照常 toast');
  await new Promise((resolve) => setTimeout(resolve, 7100)); // 等 toast 定时器，避免悬挂
});

test('映射页·expert-team 规范默认：在册行默认显示逻辑型（defaultKind logic）；改成普通 → 入表 user；再点回逻辑型（＝默认）→ 键移除回默认', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.presetLoaded] = { value: true };
  harness.cells[index.presetMap] = { value: {} };
  // 服务端 presets.list 对在册 expert-team 给 kind logic / source default / defaultKind logic
  harness.cells[index.presetCandidates] = { value: api.initPresetCandidates({ source: 'host', presets: [
    { id: 'expert-team', kind: 'logic', source: 'default', defaultKind: 'logic' },
    { id: 'expert-team-backend', kind: 'normal', source: 'default', defaultKind: 'normal' },
  ] }) };
  harness.cells[index.activeTab] = { value: 'mapping' };
  let tree = renderModelDialog(harness);
  const rowOf = (t, id) => findNode(t, (n) => n.p?.['data-dsh-model-pool'] === 'preset-row' && n.p['data-preset'] === id);
  const radio = (t, id, kind) => findNode(rowOf(t, id), (n) => n.p?.role === 'radio' && n.p['data-kind'] === kind);
  const et = rowOf(tree, 'expert-team');
  assert.equal(et.p['data-kind'], 'logic', '初始 kind＝logic（规范默认）');
  assert.equal(et.p['data-source'], 'default', '初始 source＝default');
  assert.equal(et.p['data-removable'], 'false', '在册行不可删');
  assert.deepEqual(['logic', 'normal', 'multimodal'].map((k) => radio(tree, 'expert-team', k).p['aria-checked']), [true, false, false], '三选一显示逻辑型选中');
  assert.equal(rowOf(tree, 'expert-team-backend').p['data-kind'], 'normal', 'expert-team-backend 仍是普通（只认精确 id）');
  assert.deepEqual(harness.cells[index.presetMap].value, {}, '没改过 → 编辑态为空（规范默认不进表）');
  // 用户改成普通：与默认不同 → 入表，行来源 user
  radio(tree, 'expert-team', 'normal').p.onClick();
  assert.deepEqual(harness.cells[index.presetMap].value, { 'expert-team': 'normal' }, '改成普通 → 入表 { expert-team: normal }');
  assert.equal(harness.cells[index.presetDirty].value, true);
  tree = renderModelDialog(harness);
  assert.equal(rowOf(tree, 'expert-team').p['data-kind'], 'normal', '渲染行 kind 取用户值 → 编辑态 normal 显示为选中普通');
  assert.deepEqual(['logic', 'normal', 'multimodal'].map((k) => radio(tree, 'expert-team', k).p['aria-checked']), [false, true, false], '此时普通选中');
  assert.equal(rowOf(tree, 'expert-team').p['data-source'], 'user', '用户覆盖 → source user');
  // 改回默认（逻辑型）：与 defaultKind logic 相等 → 键移除（回到规范默认）
  radio(tree, 'expert-team', 'logic').p.onClick();
  assert.deepEqual(harness.cells[index.presetMap].value, {}, '点回逻辑型（＝默认）→ 键移除，编辑态回空');
  tree = renderModelDialog(harness);
  assert.equal(rowOf(tree, 'expert-team').p['data-kind'], 'logic');
  assert.equal(rowOf(tree, 'expert-team').p['data-source'], 'default', '回到现算默认来源');
  // 纯函数口径：defaultKind logic 时 normal 入表、logic 移除
  assert.deepEqual(api.setPresetMappingKind({ 'expert-team': 'normal' }, 'expert-team', 'logic', 'logic'), {}, 'setPresetMappingKind：改回默认值 → 移除');
  assert.deepEqual(api.setPresetMappingKind({}, 'expert-team', 'normal', 'logic'), { 'expert-team': 'normal' }, '改到非默认值 → 入表');
  assert.deepEqual(api.buildPresetTaskMapPayload({ 'expert-team': 'normal' }), { map: { 'expert-team': 'normal' } }, '保存 payload 带用户覆盖');
});

test('Preset 映射节：删除一个旧键行后保存，presetTaskMap.set 的 map 不含该键且其余键保留', async () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.presetLoaded] = { value: true };
  // a/b/c 都不在登记表里（登记表读不到）→ 全是旧键行、都可删
  harness.cells[index.presetMap] = { value: { a: 'logic', b: 'logic', c: 'logic' } };
  harness.cells[index.activeTab] = { value: 'mapping' };
  let tree = renderModelDialog(harness);
  const rows = findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preset-row');
  const deleteB = findNode(rows[1], (n) => typeName(n.t) === 'button' && n.p?.['aria-label'] === tz('preset.removeAria', { name: "b" }));
  assert.ok(deleteB, '第二行（b）的删除按钮');
  deleteB.p.onClick();
  assert.deepEqual(harness.cells[index.presetMap].value, { a: 'logic', c: 'logic' }, '仅移除 b');
  assert.equal(harness.cells[index.presetDirty].value, true);
  tree = renderModelDialog(harness);
  assert.deepEqual(findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preset-row').map((r) => r.p['data-preset']), ['a', 'c'], '行消失、顺序保持');
  const box = makeFetchRaw({
    'modelPool.set': { ok: true, data: { saved: true, updatedAt: 1 } },
    'allowedModels.set': { ok: true, data: { written: true } },
    'presetTaskMap.set': { ok: true, data: { saved: true, map: { a: 'logic', c: 'logic' } } },
  });
  await clickSave(tree, box);
  const setCall = box.calls.find((c) => c.method === 'presetTaskMap.set');
  assert.ok(setCall, '保存调用了 presetTaskMap.set');
  assert.deepEqual(setCall.params, { map: { a: 'logic', c: 'logic' } }, '整表写回：不含已删键 b');
  assert.equal(Object.prototype.hasOwnProperty.call(setCall.params.map, 'b'), false, 'map 不含 b');
  await new Promise((resolve) => setTimeout(resolve, 7100)); // 等 toast 定时器，避免悬挂
});

test('Preset 映射节：服务端 presetTaskMap.set 返回 400 → 弹层 role=alert 显示错误（不静默），不报「已保存」', async () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.presetLoaded] = { value: true };
  harness.cells[index.presetMap] = { value: { reviewer: 'logic' } };
  const tree = renderModelDialog(harness);
  const box = makeFetchRaw({
    'modelPool.set': { ok: true, data: { saved: true, updatedAt: 1 } },
    'allowedModels.set': { ok: true, data: { written: true } },
    'presetTaskMap.set': { ok: false, error: 'invalid preset task map: presetTaskMap[reviewer] must be one of logic/normal/multimodal' },
  });
  await clickSave(tree, box);
  assert.equal(box.calls.filter((c) => c.method === 'presetTaskMap.set').length, 1, '确实发了 set');
  const after = renderModelDialog(harness);
  const alert = findNode(after, (n) => n.p?.role === 'alert');
  assert.ok(alert, '弹层内必须有 role=alert 错误提示');
  const alertText = texts(alert).join(' ');
  has(alertText, tz('save.presetMapFailed', { error: 'invalid preset task map: presetTaskMap[reviewer] must be one of logic/normal/multimodal' }), '点明是映射未保存');
  assert.match(alertText, /invalid preset task map/, '带服务端错误原文');
  assert.equal(findNode(after, (n) => n.p?.['data-dsh-model-pool'] === 'toast'), undefined, '不得静默报已保存');
  assert.equal(harness.cells[index.busy].value, false, 'busy 复位');
});

test('Preset 映射节：presetTaskMap.get 失败 → 弹层 alert 显示加载错误＋节内「未加载」提示，presetLoaded=false；此时未改动直接保存不发 set；改了登记表里的一行则拒存映射并明示原因', async () => {
  const harness = createHookHarness();
  renderModelDialog(harness, { open: true });
  const box = makeFetchRaw({
    'modelPool.get': { ok: true, data: { apiSwitches: [], pools: { logic: [], normal: [], multimodal: [] } } },
    'allowedModels.get': { ok: true, data: { source: 'none', enabled: false, allowedModels: [] } },
    'providers.list': { ok: true, data: [] },
    'presetTaskMap.get': { ok: false, error: 'preset task map store unavailable' },
    'presets.list': { ok: true, data: { source: 'host', presets: [{ id: 'builder', kind: 'normal', source: 'default', defaultKind: 'normal' }, { id: 'reviewer', kind: 'logic', source: 'default', defaultKind: 'logic' }] } },
  });
  await runEffects(harness, box);
  const index = modelDialogCells();
  assert.equal(harness.cells[index.presetLoaded].value, false, '加载失败 → presetLoaded=false');
  assert.deepEqual(harness.cells[index.presetMap].value, {}, '编辑态为空表');
  harness.cells[index.activeTab] = { value: 'mapping' }; // 「未加载」提示只在映射页渲染
  let tree = renderModelDialog(harness);
  const alert = findNode(tree, (n) => n.p?.role === 'alert');
  has(texts(alert).join(' '), tz('preset.loadFailed', { error: "preset task map store unavailable" }), '加载错误不静默');
  assert.ok(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preset-map-unloaded'), '节内「未加载」提示');
  assert.equal(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preset-map-empty'), undefined, '未加载不冒充空态');
  // 登记表读到了 → 在册预设照列（显示的是现算默认，不代表服务端文件里没有别的用户键）
  assert.deepEqual(findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preset-row').map((r) => r.p['data-preset']), ['builder', 'reviewer'], '未加载时登记表行照列');
  const save = makeFetchRaw({
    'modelPool.set': { ok: true, data: { saved: true, updatedAt: 1 } },
    'allowedModels.set': { ok: true, data: { written: true } },
    'presetTaskMap.set': { ok: true, data: { saved: true, map: {} } },
  });
  await clickSave(tree, save);
  assert.equal(save.calls.some((c) => c.method === 'presetTaskMap.set'), false, '加载失败且未改动 → 不发 set（不用空表覆盖服务端）');
  // 加载失败但用户改了一行 → 拒存映射并明示原因（语义审查 C#4：此时保存会以「空表＋这一处改动」
  // 覆盖服务端全量映射），但模型池与普通池照常保存，错误提示讲清出路（重开面板待加载成功后再改映射）。
  findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preset-row' && n.p['data-preset'] === 'builder').c[1].c[2].p.onClick();
  assert.deepEqual(harness.cells[index.presetMap].value, { builder: 'multimodal' }, '用户改了一行（builder → 多模态）');
  const save2 = makeFetchRaw({
    'modelPool.set': { ok: true, data: { saved: true, updatedAt: 2 } },
    'allowedModels.set': { ok: true, data: { written: true } },
    'presetTaskMap.set': { ok: true, data: { saved: true, map: { builder: 'multimodal' } } },
  });
  await clickSave(renderModelDialog(harness), save2);
  const setCall = save2.calls.find((c) => c.method === 'presetTaskMap.set');
  assert.equal(setCall, undefined, 'get 失败＋用户改过 → 不发 set（拒存映射防覆盖）');
  assert.ok(save2.calls.some((c) => c.method === 'modelPool.set'), '模型池照常保存');
  const errNode = findNode(renderModelDialog(harness), (n) => n.p?.role === 'alert' && new RegExp(esc(tz('save.presetUnsafe'))).test(texts(n).join('')));
  assert.ok(errNode, '拒存时有 alert 提示');
  has(texts(errNode).join(''), tz('save.presetUnsafe'), '提示讲清为什么拒存');
  await new Promise((resolve) => setTimeout(resolve, 7100)); // 等 toast 定时器，避免悬挂
});

test('Preset 映射纯函数：presetMapRows/setPresetMappingKind/removePresetMapping/buildPresetTaskMapPayload/initPresetTaskMap/initPresetCandidates 边界', () => {
  assert.deepEqual(api.PRESET_KIND_LABELS, { logic: tz('kind.logic'), normal: tz('kind.normal'), multimodal: tz('kind.multimodal') });
  const base = { a: 'logic', b: 'normal' };
  assert.equal(api.setPresetMappingKind(base, 'a', 'logic'), base, '值未变原引用');
  assert.equal(api.setPresetMappingKind(base, 'a', 'bogus'), base, '非法类型原引用');
  assert.deepEqual(api.setPresetMappingKind(base, 'a', 'multimodal'), { a: 'multimodal', b: 'normal' }, '改成非默认值 → 写入');
  assert.deepEqual(api.setPresetMappingKind(base, 'a', 'logic', 'logic'), base, '值未变（即使等于默认）原引用');
  assert.deepEqual(api.setPresetMappingKind(base, 'a', 'normal', 'normal'), { b: 'normal' }, '改回默认值 → 键移除');
  assert.deepEqual(api.setPresetMappingKind(base, 'a', 'logic', null), base, '没有默认值信息（旧键行）→ 只比较当前值');
  assert.deepEqual(api.setPresetMappingKind({}, 'new-one', 'logic', 'logic'), {}, '改成等于默认的值 → 不入表（哪怕键原本不在表里）');
  assert.deepEqual(api.setPresetMappingKind({}, 'new-one', 'normal', 'logic'), { 'new-one': 'normal' }, '改成与默认不同 → 入表（在册预设行原本不在表里）');
  assert.equal(api.removePresetMapping(base, 'zzz'), base, '删不存在的键原引用');
  assert.deepEqual(api.removePresetMapping(base, 'a'), { b: 'normal' });
  assert.deepEqual(api.buildPresetTaskMapPayload({ ' p ': 'logic', '': 'normal', q: 'nope', r: 'multimodal' }), { map: { p: 'logic', r: 'multimodal' } }, 'payload 只含合法键值、键 trim');
  assert.deepEqual(api.buildPresetTaskMapPayload(null), { map: {} });
  assert.deepEqual(api.initPresetTaskMap(null), {});
  assert.deepEqual(api.initPresetTaskMap({ map: { a: 'logic', b: 'x' } }), { a: 'logic' });
  assert.deepEqual(api.initPresetCandidates({ source: 'host', presets: ['a', ' a ', '', 'b'] }), { source: 'host', list: ['a', 'b'], meta: {} }, '字符串行无元数据');
  assert.deepEqual(api.initPresetCandidates({ source: 'unavailable', presets: [] }), { source: 'unavailable', list: [], meta: {} });
  assert.deepEqual(api.initPresetCandidates(null), { source: 'unavailable', list: [], meta: {} });
  assert.deepEqual(api.initPresetCandidates({ source: 'host', presets: 'not-array' }), { source: 'unavailable', list: [], meta: {} }, 'presets 非数组 → 不可用');
  // 对象行（现服务端形状）：id 去重保序；name/description/broken/defaultKind 进 meta；坏行丢弃
  assert.deepEqual(api.initPresetCandidates({ source: 'host', presets: [
    { id: 'r1', name: '审查员', description: '代码审查', broken: 'persona: missing', defaultKind: 'logic' },
    { id: 'r1' }, { name: 'fallback' }, { id: '' }, null, { id: 'plain', defaultKind: 'bogus' },
  ] }), { source: 'host', list: ['r1', 'fallback', 'plain'], meta: { r1: { name: '审查员', description: '代码审查', broken: 'persona: missing', defaultKind: 'logic' }, fallback: {}, plain: {} } }, '非法 defaultKind 不进 meta');
  assert.equal(api.presetCandidateLabel('r1', api.initPresetCandidates({ source: 'host', presets: [{ id: 'r1', name: '审查员', broken: 'x' }] })), tz('preset.candidateBroken', { name: tz('preset.candidateNamed', { name: '审查员', id: 'r1' }) }), '显示名优先系统名、broken 加不可用标记');
  assert.equal(api.presetCandidateLabel('plain', api.initPresetCandidates({ source: 'host', presets: ['plain'] })), 'plain', '无元数据 → 显示 id');
  // 行集：在册 ∪ 旧键
  const cands = api.initPresetCandidates({ source: 'host', presets: [
    { id: 'reviewer', defaultKind: 'logic' }, { id: 'writer', defaultKind: 'normal' }, 'plain', { id: 'vision', defaultKind: 'multimodal' },
  ] });
  assert.deepEqual(api.presetMapRows({}, cands), [
    { id: 'plain', kind: 'normal', source: 'default', defaultKind: 'normal', removable: false, registered: true },
    { id: 'reviewer', kind: 'logic', source: 'default', defaultKind: 'logic', removable: false, registered: true },
    { id: 'vision', kind: 'multimodal', source: 'default', defaultKind: 'multimodal', removable: false, registered: true },
    { id: 'writer', kind: 'normal', source: 'default', defaultKind: 'normal', removable: false, registered: true },
  ], 'N 个在册 N 行（按名序）；没改过 → 全部默认来源、不可删；旧服务端字符串行 defaultKind 缺省按普通');
  assert.deepEqual(api.presetMapRows({ reviewer: 'normal', 'gone-agent': 'logic', writer: 'bogus', '': 'logic' }, cands).map((r) => [r.id, r.kind, r.source, r.removable]), [
    ['gone-agent', 'logic', 'user', true],
    ['plain', 'normal', 'default', false],
    ['reviewer', 'normal', 'user', false],
    ['vision', 'multimodal', 'default', false],
    ['writer', 'normal', 'default', false],
  ], '用户改过的在册行用用户值；登记表里没有的键出行、可删；非法值与空键不出现');
  assert.deepEqual(api.presetMapRows({ a: 'logic' }, { source: 'unavailable', list: [], meta: {} }).map((r) => [r.id, r.removable]), [['a', true]], '登记表读不到 → 只列用户文件里的键，全部可删');
  assert.deepEqual(api.presetMapRows(null, null), [], '入参形状异常 → []');
  assert.deepEqual(api.presetMapRows({}, { source: 'host', list: ['x', 'x', ''], meta: {} }).map((r) => r.id), ['x'], '重复/空 id 去重去空');
});

test('生效预览：空开关表→全部可用（与服务端 computeCandidates 同口径）；表内关闭项消失、表外自动可用；空池出告警', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.activeTab] = { value: 'preview' };
  harness.cells[index.pools] = { value: {
    logic: [{ provider: 'p1', model: 'm1' }, { provider: 'p2', model: 'm2' }],
    normal: [],
    multimodal: [{ provider: 'p3', model: 'm3' }],
  } };
  // 甲态：空开关表＝全放行（用户一个开关都没登记时，预览必须说可用，不能与真实路由相反）
  harness.cells[index.apiSwitches] = { value: [] };
  let tree = renderModelDialog(harness);
  let cards = findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preview-card');
  assert.deepEqual(cards.map((c) => c.p['data-kind']), ['logic', 'normal', 'multimodal'], '三类各一块');
  assert.equal(findAll(cards[0], (n) => n.p?.['data-dsh-model-pool'] === 'preview-row').length, 2, '空表→逻辑型两条全可用');
  const emptyAlert = findNode(cards[1], (n) => n.p?.['data-dsh-model-pool'] === 'preview-empty');
  assert.ok(emptyAlert, '普通池为空→告警');
  assert.equal(emptyAlert.p.role, 'alert');
  has(texts(emptyAlert).join(''), tz('preview.emptyGlobal'), '空池告警文案');
  assert.equal(findAll(cards[2], (n) => n.p?.['data-dsh-model-pool'] === 'preview-row').length, 1, '空表→多模态一条可用');
  // 乙态：表内 p2 关闭、p3 未登记 → 逻辑型只剩 p1；表外 p3 自动可用（约定），多模态仍一条
  harness.cells[index.apiSwitches] = { value: [
    { provider: 'p1', enabled: true, disabledWindows: [] },
    { provider: 'p2', enabled: false, disabledWindows: [] },
  ] };
  tree = renderModelDialog(harness);
  cards = findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preview-card');
  const logicRows = findAll(cards[0], (n) => n.p?.['data-dsh-model-pool'] === 'preview-row');
  assert.equal(logicRows.length, 1, '表内关闭的 p2 从预览消失');
  assert.match(texts(logicRows[0]).join(' '), /p1/, '保留的可用项是 p1');
  assert.equal(findAll(cards[2], (n) => n.p?.['data-dsh-model-pool'] === 'preview-row').length, 1, '表外未登记的 p3 自动可用（不再被剔除）');
  assert.match(texts(findAll(cards[2], (n) => n.p?.['data-dsh-model-pool'] === 'preview-row')[0]).join(' '), /p3/, '多模态保留 p3');
  assert.equal(findNode(cards[2], (n) => n.p?.['data-dsh-model-pool'] === 'preview-empty'), undefined, 'p3 可用 → 多模态无空告警');
  // 丙态（「左档模型在生效预览页显示不可用」）：p3 左档 → 可用清单不变（p3 不进 preview-row），
  // 但出现灰显排除行 preview-row-excluded 带「彻底禁用」徽标——让「可用 X / 共 N」的差值可见原因
  harness.cells[index.apiSwitches] = { value: [
    { provider: 'p1', enabled: true, disabledWindows: [] },
    { provider: 'p3', enabled: 'blocked', disabledWindows: [] },
  ] };
  tree = renderModelDialog(harness);
  cards = findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preview-card');
  assert.equal(findAll(cards[0], (n) => n.p?.['data-dsh-model-pool'] === 'preview-row').length, 2, '左档不改变可用清单语义（逻辑池 preview-row 仍是 p1+p2，p2 表外自动可用）');
  const excluded = findAll(cards[2], (n) => n.p?.['data-dsh-model-pool'] === 'preview-row-excluded');
  assert.equal(excluded.length, 1, '多模态出现一条排除行（p3 左档）');
  assert.equal(excluded[0].p['data-provider'], 'p3', '排除行是 p3');
  has(texts(excluded[0]).join(' '), tz('badge.blocked'), '排除行徽标「彻底禁用」（左档在预览页可见不可用）');
  assert.equal(excluded[0].p.style.opacity, 0.5, '排除行灰显');
  const countText = texts(findNode(cards[2], (n) => n.p?.['data-dsh-model-pool'] === 'preview-count')).join('');
  has(countText, tz('preview.count', { usable: "0", total: "1" }), '计数文案照旧（可用 0 / 共 1；差值原因由排除行表达）');
});

test('生效预览（API 级覆盖回归）：API 级左档进 excludedRows 带「彻底禁用」；API 级中档/右档口径', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.activeTab] = { value: 'preview' };
  harness.cells[index.pools] = { value: {
    logic: [
      { provider: 'test-x', model: 'm' },
      { provider: 'test-y', model: 'm' },
      { provider: 'test-z', model: 'm' },
    ],
    normal: [],
    multimodal: [],
  } };
  // 实测形态：provider 级 test-x 中档关、test-y 右档但其 API m 独立左档（API 级覆盖）、test-z provider 左档——
  // 修复前预览只按 provider 级过滤，test-y·m 误列可用（「可用 1 / 共 3」）。
  harness.cells[index.apiSwitches] = { value: [
    { provider: 'test-x', enabled: false, disabledWindows: [] },
    { provider: 'test-y', enabled: true, disabledWindows: [], apis: [{ model: 'm', inherit: false, enabled: 'blocked' }] },
    { provider: 'test-z', enabled: 'blocked', disabledWindows: [] },
  ] };
  let tree = renderModelDialog(harness);
  let cards = findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preview-card');
  assert.equal(findAll(cards[0], (n) => n.p?.['data-dsh-model-pool'] === 'preview-row').length, 0, '可用清单为空：API 级左档的 test-y·m 不再误列可用（实测「可用 1」反转为 0）');
  const excluded = findAll(cards[0], (n) => n.p?.['data-dsh-model-pool'] === 'preview-row-excluded');
  assert.deepEqual(excluded.map((r) => r.p['data-provider']), ['test-x', 'test-y', 'test-z'], '三行全进排除区（保池序）');
  const yRow = excluded.find((r) => r.p['data-provider'] === 'test-y');
  has(texts(yRow).join(' '), tz('badge.blocked'), 'API 级左档徽标「彻底禁用」（修复前按 provider 级误判可用）');
  assert.equal(yRow.p.style.opacity, 0.5, '排除行灰显');
  const countText = texts(findNode(cards[0], (n) => n.p?.['data-dsh-model-pool'] === 'preview-count')).join('');
  has(countText, tz('preview.count', { usable: "0", total: "3" }), '计数「可用 0 / 共 3」');
  // 第二形态：API 级中档带独立全天生效时段 → 徽标「非时段」（与服务端 outside-window 手选不可救同口径）；
  // API 级右档（inherit:false, true）→ 可用；字段缺省＝时段继承 provider（总闸已过＝无段可挡）。
  harness.cells[index.pools] = { value: { logic: [{ provider: 'test-y', model: 'm' }, { provider: 'test-y', model: 'm2' }], normal: [], multimodal: [] } };
  harness.cells[index.apiSwitches] = { value: [
    { provider: 'test-y', enabled: true, disabledWindows: [], apis: [
      { model: 'm', inherit: false, enabled: false, disabledWindows: ['00:00-24:00'] },
      { model: 'm2', inherit: false, enabled: true },
    ] },
  ] };
  tree = renderModelDialog(harness);
  cards = findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preview-card');
  const usable2 = findAll(cards[0], (n) => n.p?.['data-dsh-model-pool'] === 'preview-row');
  assert.equal(usable2.length, 1, 'API 级右档 m2 可用');
  assert.match(texts(usable2[0]).join(' '), /test-y · m2/, '可用的那条是 m2');
  const excluded2 = findAll(cards[0], (n) => n.p?.['data-dsh-model-pool'] === 'preview-row-excluded');
  assert.equal(excluded2.length, 1, 'API 级中档 m 进排除区');
  has(texts(excluded2[0]).join(' '), tz('badge.window'), 'API 级中档带独立生效时段 → 徽标「非时段」');
});

test('易用性：改动后底部出现未保存提示；有脏改动时取消需确认；保存成功后 dirty 复位', async () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.presetLoaded] = { value: true };
  harness.cells[index.providers] = { value: [{ id: 'p1', name: 'P One', models: [{ id: 'm1' }] }] };
  harness.cells[index.dirty] = { value: false };
  let tree = renderModelDialog(harness);
  assert.equal(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'dirty-hint').p.children, '', '无改动时底部不显示提示');
  const originalWindow = globalThis.window;
  try {
    // 勾选池页一行（不在池 → 追加）即置脏
    findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'pool-checkbox').p.onChange({ target: { checked: true } });
    assert.equal(harness.cells[index.dirty].value, true, '池页勾选后置脏');
    tree = renderModelDialog(harness);
    const hint = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'dirty-hint');
    assert.equal(hint.p.children, tz('common.dirty'), '底部提示可见');
    assert.equal(hint.p.role, 'status', '提示为 role=status');
    // 有脏改动时点取消 → 触发确认；用户取消 → 弹层不关
    globalThis.window = { confirm: () => false };
    clickButton(tree, tz('common.cancel'));
    assert.equal(harness.cells[index.open].value, true, '确认被拒 → 不关闭');
    // 用户确认 → 关闭
    globalThis.window = { confirm: () => true };
    clickButton(tree, tz('common.cancel'));
    assert.equal(harness.cells[index.open].value, false, '确认后关闭');
    // 保存成功后 dirty 复位
    harness.cells[index.open] = { value: true };
    harness.cells[index.dirty] = { value: true };
    const box = makeFetchRaw({
      'modelPool.set': { ok: true, data: { saved: true, updatedAt: 1 } },
      'allowedModels.set': { ok: true, data: { written: true } },
      'presetTaskMap.set': { ok: true, data: { saved: true, map: {} } },
    });
    tree = renderModelDialog(harness);
    await clickSave(tree, box);
    assert.equal(harness.cells[index.dirty].value, false, '保存成功后 dirty 复位');
  } finally {
    if (originalWindow === undefined) delete globalThis.window; else globalThis.window = originalWindow;
    await new Promise((resolve) => setTimeout(resolve, 7100)); // 等 toast 定时器，避免悬挂
  }
});

/* ---------- 焦点管理回归 ---------- */

/** 把焦点陷阱 effect 从 harness 里拎出来跑：预设 dialogRef cell，替换 document 为可控替身。 */
function runFocusEffect(harness, dialogEl, activeEl) {
  const index = modelDialogCells();
  harness.cells[index.open] = { value: true };
  harness.cells[index.dialogRef] = { value: dialogEl };
  harness.cells[index.returnFocus] = { value: null };
  const added = []; const removed = letRemove();
  function letRemove() { return []; }
  const fakeDoc = {
    activeElement: activeEl,
    addEventListener: (type, fn, opts) => { added.push({ type, fn, capture: opts === true }); },
    removeEventListener: (type) => { removed.push(type); },
  };
  const origDesc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { value: fakeDoc, configurable: true, writable: true });
  let cleanup = null;
  try {
    current = harness; harness.beginRender();
    api.ModelPoolDialog();
    for (const fn of activeEffects(harness)) { if (typeof fn === 'function') { const c = fn(); if (typeof c === 'function') cleanup = c; } }
  } finally {
    if (origDesc) Object.defineProperty(globalThis, 'document', origDesc); else delete globalThis.document;
  }
  return { added, removed, getCleanup: () => cleanup };
}

test('焦点管理：弹层打开登记 capture 阶段 keydown 监听；关闭清理时移除', () => {
  const harness = createHookHarness();
  const first = { focus() {} }; const last = { focus() {} };
  const dialogEl = { contains: () => true, querySelector: () => first, querySelectorAll: () => [first, last], focus() {} };
  const r = runFocusEffect(harness, dialogEl, null);
  assert.ok(r.added.some((a) => a.type === 'keydown' && a.capture === true), '登记 capture 阶段 keydown 监听');
  assert.equal(typeof r.getCleanup(), 'function', 'effect 返回清理函数');
});

test('焦点陷阱：Tab 在末元素时拦截并回到首元素；Esc 触发 close', async () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.dirty] = { value: false };
  let focused = null;
  const first = { focus: () => { focused = 'first'; } };
  const last = { focus: () => { focused = 'last'; } };
  const dialogEl = { contains: () => true, querySelector: () => first, querySelectorAll: () => [first, last], focus() {} };
  const r = runFocusEffect(harness, dialogEl, last);
  const keydown = r.added.find((a) => a.type === 'keydown');
  assert.ok(keydown, '拿到 keydown 监听');
  // 注意：effect 闭包里读的是 globalThis.document.activeElement——替换后的 fakeDoc 已还原，故 activeElement 需重新注入
  const fakeDoc2 = { activeElement: last, addEventListener() {}, removeEventListener() {} };
  const origDesc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { value: fakeDoc2, configurable: true, writable: true });
  try {
    let prevented = false;
    keydown.fn({ key: 'Tab', shiftKey: false, preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true, 'Tab 在末元素被拦截');
    assert.equal(focused, 'first', '焦点回到首元素（陷阱生效）');
    prevented = false;
    keydown.fn({ key: 'Escape', preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true, 'Esc 被拦截');
    assert.equal(harness.cells[index.open].value, false, 'Esc 关闭弹层（dirty=false 不弹 confirm）');
  } finally {
    if (origDesc) Object.defineProperty(globalThis, 'document', origDesc); else delete globalThis.document;
  }
});

test('方向键切换选项卡后焦点跟随到新选项卡按钮', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  const tree = renderModelDialog(harness);
  const tablist = findNode(tree, (n) => n.p?.role === 'tablist');
  const tabs = tablist.c.filter((n) => n.p?.role === 'tab');
  let focusedTarget = null;
  const normalBtn = { focus: () => { focusedTarget = 'normal'; } };
  const parentEl = { querySelector: (sel) => (sel === '[data-tab="normal"]' ? normalBtn : null) };
  tabs[0].p.onKeyDown({ key: 'ArrowRight', preventDefault: () => {}, currentTarget: { parentElement: parentEl } });
  assert.equal(harness.cells[index.activeTab].value, 'normal', '切到普通页');
  assert.equal(focusedTarget, 'normal', '焦点跟随到新选项卡（修复前焦点滞留在 tabIndex=-1 的旧按钮）');
});

/* ---------- 会话池面板焦点管理（QA B10/SG-a11y，补齐到模型池面板同标准） ---------- */

/** 会话池面板焦点 effect 测试台（照 runFocusEffect 形态）：预设 dialogRef cell，替换 document 为可控替身。 */
function runPoolFocusEffect(harness, dialogEl, activeEl, sessionId = 'session-abcd1234') {
  const index = dialogCells(harness);
  harness.cells[index.open] = { value: true };
  harness.cells[index.dialogRef] = { value: dialogEl };
  harness.cells[index.returnFocus] = { value: null };
  const added = []; const removed = [];
  const fakeDoc = {
    activeElement: activeEl,
    addEventListener: (type, fn, opts) => { added.push({ type, fn, capture: opts === true }); },
    removeEventListener: (type) => { removed.push(type); },
  };
  const origDesc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { value: fakeDoc, configurable: true, writable: true });
  let cleanup = null;
  try {
    current = harness; harness.beginRender();
    api.ApiPoolDialog({ sessionId });
    for (const fn of activeEffects(harness)) { if (typeof fn === 'function') { const c = fn(); if (typeof c === 'function') cleanup = c; } }
  } finally {
    if (origDesc) Object.defineProperty(globalThis, 'document', origDesc); else delete globalThis.document;
  }
  return { added, removed, getCleanup: () => cleanup };
}

test('会话池面板焦点管理：打开登记 capture keydown＋焦点移入首元素；清理移除监听＋还焦原处', () => {
  const harness = createHookHarness();
  let focused = null;
  const first = { focus: () => { focused = 'first'; } };
  const last = { focus() {} };
  const dialogEl = {
    contains: () => true,
    querySelector: (sel) => (String(sel).includes('data-dsh-api-master') ? null : first),
    querySelectorAll: () => [first, last],
    focus() {}
  };
  const originReturned = [];
  const origin = { focus: () => { originReturned.push(true); }, isConnected: true };
  const r = runPoolFocusEffect(harness, dialogEl, origin);
  assert.equal(focused, 'first', '打开时焦点移入面板首个可聚焦元素');
  assert.ok(r.added.some((a) => a.type === 'keydown' && a.capture === true), '登记 document 级 capture 阶段 keydown 监听');
  assert.equal(typeof r.getCleanup(), 'function', 'effect 返回清理函数');
  focused = null;
  // cleanup 里 document.removeEventListener 需要可用的 document 替身（此时 fakeDoc 已还原为真实替身）
  const fakeDoc3 = { activeElement: null, addEventListener() {}, removeEventListener() {} };
  const origDesc3 = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { value: fakeDoc3, configurable: true, writable: true });
  try {
    r.getCleanup()();
  } finally {
    if (origDesc3) Object.defineProperty(globalThis, 'document', origDesc3); else delete globalThis.document;
  }
  assert.deepEqual(originReturned, [true], '清理时焦点还回打开前的原元素（键盘用户不丢位置）');
  assert.equal(typeof r.removed, 'object', '清理函数可执行');
});

test('会话池面板焦点陷阱：Tab 在末元素拦截并回首元素（不逃逸背景页）；Esc 直关（本面板无脏确认）', () => {
  const harness = createHookHarness();
  const index = dialogCells(harness);
  let focused = null;
  const first = { focus: () => { focused = 'first'; } };
  const last = { focus: () => { focused = 'last'; } };
  const dialogEl = {
    contains: () => true,
    querySelector: (sel) => (String(sel).includes('data-dsh-api-master') ? null : first),
    querySelectorAll: () => [first, last],
    focus() {}
  };
  const r = runPoolFocusEffect(harness, dialogEl, null);
  focused = null; // 打开时移焦首元素的调用清掉，只看本次按键
  const keydown = r.added.find((a) => a.type === 'keydown');
  assert.ok(keydown, '拿到 keydown 监听');
  // effect 闭包运行时读 globalThis.document.activeElement——fakeDoc 已还原，调用前重新注入
  const fakeDoc2 = { activeElement: last, addEventListener() {}, removeEventListener() {} };
  const origDesc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { value: fakeDoc2, configurable: true, writable: true });
  try {
    let prevented = false;
    keydown.fn({ key: 'Tab', shiftKey: false, preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true, 'Tab 在末元素被拦截（QA B10：不再逃逸到背景页）');
    assert.equal(focused, 'first', '焦点回首元素（陷阱生效）');
    prevented = false;
    keydown.fn({ key: 'Escape', preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true, 'Esc 被拦截');
    assert.equal(harness.cells[index.open].value, false, 'Esc 关闭面板（close 直关，保持既有无确认行为）');
  } finally {
    if (origDesc) Object.defineProperty(globalThis, 'document', origDesc); else delete globalThis.document;
  }
});

test('会话池面板方向键：表格内 ↑/↓ 在相邻行间移动焦点（列位对齐）；首/末行拦住焦点不逃逸', () => {
  const harness = createHookHarness();
  let focused = null;
  const r1c1 = { focus: () => { focused = 'r1c1'; } }; const r1c2 = { focus: () => { focused = 'r1c2'; } };
  const r2c1 = { focus: () => { focused = 'r2c1'; } }; const r2c2 = { focus: () => { focused = 'r2c2'; } };
  const r3c1 = { focus: () => { focused = 'r3c1'; } };
  const row1 = { querySelectorAll: () => [r1c1, r1c2] };
  const row2 = { querySelectorAll: () => [r2c1, r2c2] };
  const row3 = { querySelectorAll: () => [r3c1] };
  const table = { querySelectorAll: () => [row1, row2, row3] };
  const dialogEl = {
    contains: () => true,
    querySelector: (sel) => (String(sel).includes('data-dsh-api-master') ? table : r1c1),
    querySelectorAll: () => [r1c1, r1c2, r2c1, r2c2, r3c1],
    focus() {}
  };
  const r = runPoolFocusEffect(harness, dialogEl, r1c1);
  const keydown = r.added.find((a) => a.type === 'keydown');
  assert.ok(keydown, '拿到 keydown 监听');
  const fakeDoc2 = { activeElement: r1c1, addEventListener() {}, removeEventListener() {} };
  const origDesc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { value: fakeDoc2, configurable: true, writable: true });
  try {
    let prevented = false;
    keydown.fn({ key: 'ArrowDown', preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true, '↓ 被拦截（吃掉默认滚动）');
    assert.equal(focused, 'r2c1', '↓：行 1 列 1 → 行 2 列 1（列位对齐，焦点不丢失）');
    focused = null;
    fakeDoc2.activeElement = r3c1;
    keydown.fn({ key: 'ArrowDown', preventDefault: () => {} });
    assert.equal(focused, null, '↓：末行拦住，焦点不逃出表格');
    fakeDoc2.activeElement = r1c1;
    keydown.fn({ key: 'ArrowUp', preventDefault: () => {} });
    assert.equal(focused, null, '↑：首行拦住，焦点不逃出表格');
    fakeDoc2.activeElement = r2c2;
    keydown.fn({ key: 'ArrowUp', preventDefault: () => {} });
    assert.equal(focused, 'r1c2', '↑：行 2 列 2 → 行 1 列 2');
    fakeDoc2.activeElement = r2c2;
    keydown.fn({ key: 'ArrowDown', preventDefault: () => {} });
    assert.equal(focused, 'r3c1', '↓：行 2 列 2 → 行 3（单列行取末个可聚焦元素）');
  } finally {
    if (origDesc) Object.defineProperty(globalThis, 'document', origDesc); else delete globalThis.document;
  }
});

/* ---------- 会话池继承链（约定：全局普通池 → 主对话 → 团队席 → 任务席） ---------- */

test('继承链：useSystem=true 时主对话列按 provider::model 镜像全局普通池；团队席镜像主对话；任务席镜像团队席', () => {
  const harness = createHookHarness();
  const index = dialogCells(harness);
  harness.cells[index.useSystem] = { value: true };
  harness.cells[index.configureTeam] = { value: false };
  harness.cells[index.configureTask] = { value: false };
  harness.cells[index.rows] = { value: [
    { name: 'a::m1', label: 'A · m1', provider: 'a', providerLabel: 'A', model: 'm1', main: false, team: false, task: false, stale: false },
    { name: 'b::m2', label: 'B · m2', provider: 'b', providerLabel: 'B', model: 'm2', main: true, team: false, task: false, stale: false },
  ] };
  harness.cells[index.globalNormal] = { value: [{ provider: 'a', model: 'm1' }] }; // 全局普通池只含 a::m1（API 级条目）
  const tree = renderDialogOnce(harness, 'session-abcd1234');
  const body = findNode(tree, (n) => n.p?.['data-dsh-api-master'] === 'body');
  const checks = findAll(body, (n) => typeName(n.t) === 'Checkbox' && typeof n.p?.title === 'string' && n.p.title !== '');
  // 每行 3 个勾选框，顺序 main/team/task
  assert.deepEqual(checks.slice(0, 3).map((c) => c.p.checked), [true, true, true], 'a::m1 在全局普通池：三列全勾（继承链逐级传递）');
  assert.deepEqual(checks.slice(3, 6).map((c) => c.p.checked), [false, false, false], 'b::m2 不在全局普通池：主对话不勾，团队/任务席跟着不勾（粒度=API，b 的 provider 名相撞也不勾）');
  has(checks[0].p.title, tz('perm.inheritSuffix'), '主对话勾选框 title 标注继承来源');
});

test('继承链：configureTeam=true 时团队席取行内值（不再镜像主对话）；任务席仍继承团队席有效值', () => {
  const harness = createHookHarness();
  const index = dialogCells(harness);
  harness.cells[index.useSystem] = { value: false };
  harness.cells[index.configureTeam] = { value: true };
  harness.cells[index.configureTask] = { value: false };
  harness.cells[index.rows] = { value: [
    { name: 'a::m1', label: 'A · m1', provider: 'a', providerLabel: 'A', model: 'm1', main: true, team: false, task: false, stale: false },
    { name: 'b::m2', label: 'B · m2', provider: 'b', providerLabel: 'B', model: 'm2', main: false, team: true, task: false, stale: false },
  ] };
  const tree = renderDialogOnce(harness, 'session-abcd1234');
  const body = findNode(tree, (n) => n.p?.['data-dsh-api-master'] === 'body');
  const checks = findAll(body, (n) => typeName(n.t) === 'Checkbox' && typeof n.p?.title === 'string' && n.p.title !== '');
  assert.deepEqual(checks.slice(0, 3).map((c) => c.p.checked), [true, false, false], 'a：主对话勾、团队席独立不勾、任务席继承团队席也不勾');
  assert.deepEqual(checks.slice(3, 6).map((c) => c.p.checked), [false, true, true], 'b：主对话不勾、团队席独立勾、任务席继承团队席也勾');
});

test('继承链：继承态下改任意列 → 镜像态先固化再解锁 useSystem', () => {
  const harness = createHookHarness();
  const index = dialogCells(harness);
  harness.cells[index.useSystem] = { value: true };
  harness.cells[index.configureTeam] = { value: false };
  harness.cells[index.configureTask] = { value: false };
  harness.cells[index.rows] = { value: [
    { name: 'a::m1', label: 'A · m1', provider: 'a', providerLabel: 'A', model: 'm1', main: false, team: false, task: false, stale: false },
    { name: 'b::m2', label: 'B · m2', provider: 'b', providerLabel: 'B', model: 'm2', main: false, team: false, task: false, stale: false },
  ] };
  harness.cells[index.globalNormal] = { value: [{ provider: 'a', model: 'm1' }] };
  const tree = renderDialogOnce(harness, 'session-abcd1234');
  const body = findNode(tree, (n) => n.p?.['data-dsh-api-master'] === 'body');
  const checks = findAll(body, (n) => typeName(n.t) === 'Checkbox' && typeof n.p?.title === 'string' && n.p.title !== '');
  // 改 b 的任务席（第 6 个勾选框，index 5）
  checks[5].p.onChange(true);
  const rows = harness.cells[index.rows].value;
  assert.equal(harness.cells[index.useSystem].value, false, '改动后 useSystem 解锁');
  assert.deepEqual(rows[0], { name: 'a::m1', label: 'A · m1', provider: 'a', providerLabel: 'A', model: 'm1', main: true, team: true, task: true, stale: false }, 'a::m1：镜像态固化（原来三列全继承）');
  assert.deepEqual(rows[1], { name: 'b::m2', label: 'B · m2', provider: 'b', providerLabel: 'B', model: 'm2', main: false, team: false, task: true, stale: false }, 'b::m2：镜像态固化后再改任务席');
});

test('服务端 resolveEffectiveApis 继承链：任务席默认继承团队席（团队席未单独配置时再继承主对话）', async () => {
  const pool = await import('../lib/pool.mjs');
  const base = { useSystem: false, configureTeam: false, configureTask: false, apis: [{ name: 'a', main: 'a', team: '', task: '' }] };
  assert.deepEqual(pool.resolveEffectiveApis(base), { main: [{ name: 'a', value: 'a' }], team: [{ name: 'a', value: 'a' }], task: [{ name: 'a', value: 'a' }] }, '全继承：三列都来自 main');
  const teamOnly = { ...base, configureTeam: true, apis: [{ name: 'a', main: 'a', team: '', task: '' }] };
  assert.deepEqual(pool.resolveEffectiveApis(teamOnly), { main: [{ name: 'a', value: 'a' }], team: [{ name: 'a', value: '' }], task: [{ name: 'a', value: '' }] }, '团队席独立为空 → 任务席继承团队席（空），不再跳到 main');
  const taskOnly = { ...base, configureTask: true, apis: [{ name: 'a', main: 'a', team: '', task: '' }] };
  assert.deepEqual(pool.resolveEffectiveApis(taskOnly), { main: [{ name: 'a', value: 'a' }], team: [{ name: 'a', value: 'a' }], task: [{ name: 'a', value: '' }] }, '任务席独立为空 → 团队席仍继承 main');
});

/* ---------- 会话池粒度改 API（约定「粒度必须是 api」）：命中键、分组渲染、旧 provider 级组头 ---------- */

test('sessionPoolAllows：provider::model 精确命中；裸 provider 旧值命中该 provider 全部 model；null 恒放行', () => {
  const set = new Set(['p1::m1', 'p-legacy']);
  assert.equal(api.sessionPoolAllows(null, 'p1', 'm1'), true, 'null＝不限制');
  assert.equal(api.sessionPoolAllows(set, 'p1', 'm1'), true, '精确 API 键命中');
  assert.equal(api.sessionPoolAllows(set, 'p1', 'm2'), false, '同 provider 不同 model 不命中（API 粒度）');
  assert.equal(api.sessionPoolAllows(set, 'p-legacy', 'any-model'), true, '旧裸 provider 值命中该 provider 任意 model');
  assert.equal(api.sessionPoolAllows(set, 'p2', 'm1'), false, '其他 provider 不命中');
  assert.equal(api.sessionPoolAllows(new Set(), 'p1', 'm1'), false, '空 Set＝显式全禁');
});

test('分组渲染：provider 名做组头，组内每 model 一行显示 provider · model；勾选写 provider::model 键', async () => {
  const harness = createHookHarness();
  const index = dialogCells(harness);
  harness.cells[index.useSystem] = { value: false };
  harness.cells[index.rows] = { value: [
    { name: 'p1::m1', label: 'P One · m1', provider: 'p1', providerLabel: 'P One', model: 'm1', main: false, team: false, task: false, stale: false },
    { name: 'p1::m2', label: 'P One · m2', provider: 'p1', providerLabel: 'P One', model: 'm2', main: false, team: false, task: false, stale: false },
    { name: 'p2::m2', label: 'P Two · m2', provider: 'p2', providerLabel: 'P Two', model: 'm2', main: false, team: false, task: false, stale: false },
  ] };
  let tree = renderDialogOnce(harness, 'session-abcd1234');
  const heads = findAll(tree, (n) => n.p?.['data-dsh-api-master'] === 'group-head');
  assert.deepEqual(heads.map((h) => h.p['data-provider']), ['p1', 'p2'], '两个 provider 组头（按 provider 分组）');
  assert.match(texts(heads[0]).join(' '), /P One/, '组头显示 provider 名');
  assert.equal(findNode(heads[0], (n) => typeName(n.t) === 'Checkbox'), undefined, '无旧行的组头不放勾选框');
  const apiRows = findAll(tree, (n) => n.p?.['data-dsh-api-master'] === 'row');
  assert.deepEqual(apiRows.map((r) => r.p['data-api']), ['p1::m1', 'p1::m2', 'p2::m2'], '组内 API 行按 provider 聚集（组头行后跟组内行）');
  const m1Name = findNode(apiRows[0], (n) => n.p?.style?.fontSize === '13px');
  assert.match(texts(apiRows[0]).join(' '), /P One · m1/, 'API 行显示 provider · model');
  // 勾选写键：点 p1::m1 主对话 → 保存体 main=p1::m1、name=显示标签
  const m1Main = findNode(tree, (n) => typeName(n.t) === 'Checkbox' && n.p.title === tz('identity.roleKind', { role: "P One", kind: tz('perm.colTitle', { name: "m1", seat: tz('seat.main') }) }));
  m1Main.p.onChange(true);
  tree = renderDialogOnce(harness, 'session-abcd1234'); // 重渲染取新闭包（onChange 后 rows 已更新）
  const fetchBox = makeFetch({ 'pool.set': { updatedAt: 123 } });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchBox.fetchImpl;
  try {
    const saveButton = findNode(tree, (n) => typeName(n.t) === 'Button' && texts(n).join('') === tz('common.save'));
    saveButton.p.onClick();
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  const saved = fetchBox.calls[0].params.pool.apis;
  assert.deepEqual(saved, [
    { name: 'P One · m1', main: 'p1::m1', team: '', task: '' },
    { name: 'P One · m2', main: '', team: '', task: '' },
    { name: 'P Two · m2', main: '', team: '', task: '' }
  ], '勾选值＝provider::model 键，name＝显示标签（provider · model）');
});

test('旧 provider 级行：组头三列勾选框（值=裸 provider）＋旧版标注；点组头框固化组内逐 API 行；保存旧行保留', async () => {
  const harness = createHookHarness();
  const index = dialogCells(harness);
  harness.cells[index.useSystem] = { value: false };
  harness.cells[index.configureTask] = { value: true };
  harness.cells[index.rows] = { value: [
    { name: 'p1::m1', label: 'P One · m1', provider: 'p1', providerLabel: 'P One', model: 'm1', main: false, team: false, task: false, stale: false },
    { name: 'p1::m2', label: 'P One · m2', provider: 'p1', providerLabel: 'P One', model: 'm2', main: false, team: false, task: false, stale: false },
  ] };
  harness.cells[index.groups] = { value: [
    { provider: 'p1', main: true, team: false, task: false, touched: false, stale: false }
  ] };
  let tree = renderDialogOnce(harness, 'session-abcd1234');
  const head = findNode(tree, (n) => n.p?.['data-dsh-api-master'] === 'group-head');
  has(texts(head).join(' '), tz('perm.legacyTag'), '组头标注旧版提示（G-1 口径：转换保留数据）');
  const headMain = findNode(head, (n) => typeName(n.t) === 'Checkbox' && n.p.title === tz('perm.legacyTitle', { provider: "p1", seat: tz('seat.main') }));
  const headTask = findNode(head, (n) => typeName(n.t) === 'Checkbox' && n.p.title === tz('perm.legacyTitle', { provider: "p1", seat: tz('seat.task') }));
  assert.ok(headMain && headTask, '组头三列勾选框（值=裸 provider，语义=该 provider 全部 model）');
  assert.equal(headMain.p.checked, true, '旧行 main=p1 → 组头框勾选');
  assert.equal(headTask.p.disabled, false, '任务席单独配置已勾 → 组头任务席框可编辑');

  // ① 未触碰直接保存：旧行原样保留（normalize 不改写，匹配层命中该 provider 全部 model）
  const fetchBox1 = makeFetch({ 'pool.set': { updatedAt: 123 } });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchBox1.fetchImpl;
  try {
    findNode(tree, (n) => typeName(n.t) === 'Button' && texts(n).join('') === tz('common.save')).p.onClick();
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(fetchBox1.calls[0].params.pool.apis.find((r) => r.name === 'p1'), { name: 'p1', main: 'p1', team: '', task: '' }, '未触碰旧行原样保留（值=裸 provider）');

  // ② 点组头 main 勾选框 → 组内两行 main 同步固化、touched=true；此后三列全空＝零候选死会话形态 → 保存被禁用（1.0.23 保存守卫），不再产生「空候选槽位」
  tree = renderDialogOnce(harness, 'session-abcd1234');
  const headAgain = findNode(tree, (n) => n.p?.['data-dsh-api-master'] === 'group-head');
  findNode(headAgain, (n) => typeName(n.t) === 'Checkbox' && n.p.title === tz('perm.legacyTitle', { provider: "p1", seat: tz('seat.main') })).p.onChange(false);
  const rowsState = harness.cells[index.rows].value;
  assert.deepEqual(rowsState.map((r) => r.main), [false, false], '组内逐 API 行随组头固化（取消勾选）');
  assert.equal(harness.cells[index.groups].value[0].touched, true, '触碰后 touched=true（保存不再写旧 provider 级行）');
  tree = renderDialogOnce(harness, 'session-abcd1234'); // 重渲染取新闭包
  const saveBtn = findNode(tree, (n) => typeName(n.t) === 'Button' && texts(n).join('') === tz('common.save'));
  assert.equal(saveBtn.p.disabled, true, '三列全空（零候选）→ 保存按钮禁用：不允许存出死会话槽位');
  assert.ok(findNode(tree, (n) => n.p?.['data-dsh-api-master'] === 'save-blocked'), '面板出现「至少保留一个」提示');
  const fetchBox2 = makeFetch({ 'pool.set': { updatedAt: 456 } });
  globalThis.fetch = fetchBox2.fetchImpl;
  try {
    saveBtn.p.onClick(); // disabled 态直调也不落盘（onSave 内再拦一道）
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(fetchBox2.calls.length, 0, '守卫生效：零候选形态不发起 pool.set');
});

test('G-1 转换保留数据：旧 {main:p1} 点组头 team → 组内每行 main 固化为 p1::<model> 且 team=点击值；保存旧行消失、main 不丢失', async () => {
  const harness = createHookHarness();
  const index = dialogCells(harness);
  harness.cells[index.useSystem] = { value: false };
  harness.cells[index.configureTeam] = { value: true };
  harness.cells[index.rows] = { value: [
    { name: 'p1::m1', label: 'P One · m1', provider: 'p1', providerLabel: 'P One', model: 'm1', main: false, team: false, task: false, stale: false },
    { name: 'p1::m2', label: 'P One · m2', provider: 'p1', providerLabel: 'P One', model: 'm2', main: false, team: false, task: false, stale: false },
  ] };
  harness.cells[index.groups] = { value: [
    { provider: 'p1', main: true, team: false, task: false, touched: false, stale: false } // 旧池 {name:'p1', main:'p1'}（QA G-1 形态）
  ] };
  let tree = renderDialogOnce(harness, 'session-abcd1234');
  const head = findNode(tree, (n) => n.p?.['data-dsh-api-master'] === 'group-head');
  const headTeam = findNode(head, (n) => typeName(n.t) === 'Checkbox' && n.p.title === tz('perm.legacyTitle', { provider: "p1", seat: tz('seat.team') }));
  headTeam.p.onChange(true);
  const rowsState = harness.cells[index.rows].value;
  assert.deepEqual(rowsState.map((r) => [r.main, r.team]), [[true, true], [true, true]], '点 team 前：旧行 main=true 先全列固化到每行（G-1：main 不丢失），再叠加点击列 team=true');
  assert.equal(harness.cells[index.groups].value[0].touched, true, '组头标 touched');
  tree = renderDialogOnce(harness, 'session-abcd1234'); // 重渲染取新闭包
  const fetchBox = makeFetch({ 'pool.set': { updatedAt: 789 } });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchBox.fetchImpl;
  try {
    findNode(tree, (n) => typeName(n.t) === 'Button' && texts(n).join('') === tz('common.save')).p.onClick();
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(fetchBox.calls[0].params.pool.apis, [
    { name: 'P One · m1', main: 'p1::m1', team: 'p1::m1', task: '' },
    { name: 'P One · m2', main: 'p1::m2', team: 'p1::m2', task: '' }
  ], '保存后：旧裸行消失，逐 API 行保留全部旧勾选（main=p1::<model>）＋本次点击（team=p1::<model>）');
});

test('G-2 全空旧行 UI 入口：pool.get 全空旧行 → 组头三列框出现（初始全不勾＋标注）；勾 team → 固化语义写逐 API 行', async () => {
  const harness = createHookHarness();
  renderDialogOnce(harness, 'session-abcd1234', { open: false });
  const surface = api.surfaceFor('session-abcd1234');
  const originalFetch = globalThis.fetch;
  const fetchBox = makeFetch({
    'pool.get': { useSystem: false, configureTeam: true, configureTask: false, apis: [{ name: 'p1', main: '', team: '', task: '' }], updatedAt: 1 },
    'providers.list': [{ id: 'p1', name: 'P One', active: true, configurable: false, models: [{ id: 'm1' }, { id: 'm2' }] }]
  });
  globalThis.fetch = fetchBox.fetchImpl;
  try {
    activeEffects(harness)[1](); // 订阅
    surface.setOpen(true); // open 翻 true
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  renderDialogOnce(harness, 'session-abcd1234'); // open=true 渲染登记拉取/焦点 effect
  globalThis.fetch = fetchBox.fetchImpl;
  try {
    activeEffects(harness)[2](); // 拉取 effect
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  const loaded = renderDialogOnce(harness, 'session-abcd1234');
  const head = findNode(loaded, (n) => n.p?.['data-dsh-api-master'] === 'group-head');
  assert.ok(head, '全空旧行 → 组头出现（修复前无框无标注隐身）');
  has(texts(head).join(' '), tz('perm.legacyTag'), '组头带旧版标注（同修复一文案）');
  const headMain = findNode(head, (n) => typeName(n.t) === 'Checkbox' && n.p.title === tz('perm.legacyTitle', { provider: "p1", seat: tz('seat.main') }));
  const headTeam = findNode(head, (n) => typeName(n.t) === 'Checkbox' && n.p.title === tz('perm.legacyTitle', { provider: "p1", seat: tz('seat.team') }));
  const headTask = findNode(head, (n) => typeName(n.t) === 'Checkbox' && n.p.title === tz('perm.legacyTitle', { provider: "p1", seat: tz('seat.task') }));
  assert.ok(headMain && headTeam && headTask, '组头三列勾选框齐全');
  assert.deepEqual([headMain.p.checked, headTeam.p.checked, headTask.p.checked], [false, false, false], '初始全不勾（语义等价保留：不勾＝无权限）');
  headTeam.p.onChange(true); // 勾任一列＝按修复一的固化语义写入
  const rowsState = harness.cells[8].value;
  assert.deepEqual(rowsState.map((r) => [r.main, r.team]), [[false, true], [false, true]], '组内两行 team=点击值（旧行无勾选可固化，仅叠加本次点击）');
  const savedTree = renderDialogOnce(harness, 'session-abcd1234');
  const fetchBox2 = makeFetch({ 'pool.set': { updatedAt: 2 } });
  globalThis.fetch = fetchBox2.fetchImpl;
  try {
    findNode(savedTree, (n) => typeName(n.t) === 'Button' && texts(n).join('') === tz('common.save')).p.onClick();
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(fetchBox2.calls[0].params.pool.apis, [
    { name: 'P One · m1', main: '', team: 'p1::m1', task: '' },
    { name: 'P One · m2', main: '', team: 'p1::m2', task: '' }
  ], '保存：全空旧行被转换（touched 不写旧行），逐 API 行 team=p1::<model>');
});

test('生效预览：会话池按 provider::model 精确过滤（同 provider 不同 model 不命中）；旧裸 provider 值命中全部 model', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.activeTab] = { value: 'preview' };
  harness.cells[index.pools] = { value: {
    logic: [{ provider: 'p1', model: 'm1' }, { provider: 'p1', model: 'm2' }, { provider: 'p2', model: 'm2' }],
    normal: [],
    multimodal: [],
  } };
  harness.cells[index.apiSwitches] = { value: [] };
  harness.cells[index.sessionPools] = { value: [
    { sessionId: 's1', useSystem: false, configureTeam: false, configureTask: false,
      apis: [{ name: 'P One · m1', main: 'p1::m1', team: '', task: '' }, { name: 'p2', main: 'p2', team: '', task: '' }] },
  ] };
  harness.cells[index.previewSessionId] = { value: 's1' };
  harness.cells[index.previewSeat] = { value: 'main' };
  const tree = renderModelDialog(harness);
  const cards = findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preview-card');
  const rows = findAll(cards[0], (n) => n.p?.['data-dsh-model-pool'] === 'preview-row');
  assert.deepEqual(rows.map((r) => texts(r).join(' ')).map((t) => t.includes('p1 · m1') ? 'p1·m1' : t.includes('p1 · m2') ? 'p1·m2' : 'p2·m2'),
    ['p1·m1', 'p2·m2'], 'p1::m1 精确命中、p1::m2 同 provider 不同 model 不命中、p2::m2 靠旧裸 provider 值命中');
});

test('生效预览口径（1.0.23 新增即默认选中）：已保存池的未入池组合默认勾选参与预览；白名单仅含 L 时多模态卡仍有 L', () => {
  const providers = [
    { id: 'mock-hub', models: [{ id: 'L' }, { id: 'N' }, { id: 'M' }] },
  ];
  const stored = {
    apiSwitches: [{ provider: 'mock-hub', enabled: true, disabledWindows: [] }],
    pools: {
      logic: [{ provider: 'mock-hub', model: 'L', enabled: true }],
      normal: [{ provider: 'mock-hub', model: 'N', enabled: true }],
      multimodal: [{ provider: 'mock-hub', model: 'M', enabled: true }],
    },
    updatedAt: 1,
  };
  const init = api.initModelPoolState(stored, { source: 'none', enabled: false, allowedModels: [] }, providers);
  assert.deepEqual(init.pools.multimodal, [
    { provider: 'mock-hub', model: 'M', enabled: true },
    { provider: 'mock-hub', model: 'L', enabled: true },
    { provider: 'mock-hub', model: 'N', enabled: true },
  ], '1.0.23：存储条目保序保 enabled，缺失组合（L/N）追加默认 enabled:true');

  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.activeTab] = { value: 'preview' };
  harness.cells[index.pools] = { value: init.pools };
  harness.cells[index.apiSwitches] = { value: init.apiSwitches };
  harness.cells[index.sessionPools] = { value: [
    { sessionId: 's-wl', useSystem: false, configureTeam: false, configureTask: false,
      apis: [{ name: 'Mock · L', main: 'mock-hub::L', team: '', task: '' }] },
  ] };

  // 未选对话：三卡各展示池内 3 个模型（可用 3 / 共 3）
  harness.cells[index.previewSessionId] = { value: '' };
  let tree = renderModelDialog(harness);
  let cards = findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preview-card');
  for (let i = 0; i < 3; i += 1) {
    assert.equal(findAll(cards[i], (n) => n.p?.['data-dsh-model-pool'] === 'preview-row').length, 3, `未选对话卡 ${i} 展示池内 3 条`);
    const cnt = texts(findNode(cards[i], (n) => n.p?.['data-dsh-model-pool'] === 'preview-count')).join('');
    has(cnt, tz('preview.count', { usable: '3', total: '3' }), `未选对话卡 ${i} 计数为 3 / 3`);
  }

  // 选白名单={L} 的对话：三卡都只剩 L（多模态池现在含 L，白名单精确命中）
  harness.cells[index.previewSessionId] = { value: 's-wl' };
  harness.cells[index.previewSeat] = { value: 'main' };
  tree = renderModelDialog(harness);
  cards = findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preview-card');
  const logicRows = findAll(cards[0], (n) => n.p?.['data-dsh-model-pool'] === 'preview-row');
  assert.equal(logicRows.length, 1, '逻辑卡保留 L');
  assert.match(texts(logicRows[0]).join(' '), /mock-hub · L/);
  const mmRows = findAll(cards[2], (n) => n.p?.['data-dsh-model-pool'] === 'preview-row');
  assert.equal(mmRows.length, 1, '多模态卡含 L（1.0.23 新增即默认选中后 L 入池），过白名单 {L} 保留 1 条');
  assert.match(texts(mmRows[0]).join(' '), /mock-hub · L/);
  const mmCount = texts(findNode(cards[2], (n) => n.p?.['data-dsh-model-pool'] === 'preview-count')).join('');
  has(mmCount, tz('preview.countFiltered', { base: '3', usable: '1' }), '多模态卡计数：池内可用 3 → 过会话池后 1');
});

/* ---------- ⑪ 模型库跟随（约定「系统模型库变化后模型池第一时间获悉并跟随」） ---------- */

/** 带可控版本号的 fetch 替身：box.version 由测试改；`config.version` 按 box.version 应答；
 *  `providers.list` 按 box.providers 应答并计数（box.providersCalls）；其余方法走 base 应答（缺省 ok:false）。
 *  调用全部记入 calls（含 method），供断言「版本不变不调 providers.list」。 */
function makeFetchVersioned(box, base = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, init, method: body.method, params: body.params });
    let payload;
    if (body.method === 'config.version') {
      payload = { ok: true, data: { version: box.version, bumpedAt: '1970-01-01T00:00:00.000Z', lastSource: 'adapters-updated' } };
    } else if (body.method === 'providers.list') {
      box.providersCalls = (box.providersCalls ?? 0) + 1;
      payload = { ok: true, data: box.providers };
    } else if (body.method in base) {
      const r = base[body.method];
      payload = { ok: r.ok === true, data: r.data, error: r.error };
    } else {
      payload = { ok: false, error: 'unknown method' };
    }
    return { json: async () => payload };
  };
  return { calls, fetchImpl };
}

/** 记录型 setInterval 替身：返回 {__fakeInterval, fn, ms}（与文件头 stub 同形）并把句柄收进 arr，供测试手动驱动 fn。 */
function captureIntervals(arr) {
  return (fn, ms) => { const h = { __fakeInterval: true, fn, ms }; arr.push(h); return h; };
}

const MODEL_POOL_BASE = {
  'killswitch.get': { ok: true, data: { disabled: false, markerPath: 'C:/x/api-master.disabled' } },
  'modelPool.get': { ok: true, data: { apiSwitches: [], pools: { logic: [], normal: [], multimodal: [] } } },
  'allowedModels.get': { ok: true, data: { source: 'none', enabled: false, allowedModels: [] } },
  'presetTaskMap.get': { ok: true, data: { map: {}, taskKinds: ['logic', 'normal', 'multimodal'] } },
  'presets.list': { ok: true, data: { source: 'unavailable', presets: [] } },
  'pool.list': { ok: true, data: [] },
};

test('模型库跟随（模型池）：打开时取 config.version 基线 1 次；轮询间隔 3000ms；版本不变不调 providers.list；版本变化调一次 providers.list 并跟随新清单', async () => {
  const harness = createHookHarness();
  renderModelDialog(harness, { open: true });
  const index = modelDialogCells();
  const box = { version: 7, providers: [{ id: 'p1', models: [{ id: 'm1' }] }], providersCalls: 0 };
  const fx = makeFetchVersioned(box, MODEL_POOL_BASE);
  const intervals = [];
  const originalFetch = globalThis.fetch;
  const originalSetInterval = globalThis.setInterval;
  globalThis.fetch = fx.fetchImpl;
  globalThis.setInterval = captureIntervals(intervals);
  try {
    activeEffects(harness).forEach((fn, i) => { if (i !== 0) { try { fn(); } catch {} } });
    await flush();
    assert.equal(fx.calls.filter((c) => c.method === 'config.version').length, 1, '打开：基线拉 1 次 config.version');
    assert.equal(box.providersCalls, 1, '打开：providers.list 1 次（打开拉取）');
    assert.equal(harness.cells[index.catalogVersionRef].current, 7, '基线版本记入 ref');
    assert.equal(intervals.length, 1, '面板只注册一个轮询 interval');
    assert.equal(intervals[0].ms, 3000, '轮询间隔 3000ms（版本号轻轮询）');
    // 版本不变：驱动一次轮询 → 只多一次 config.version，providers.list 不动
    await intervals[0].fn();
    await flush();
    assert.equal(fx.calls.filter((c) => c.method === 'config.version').length, 2, '轮询拉 1 次 config.version');
    assert.equal(box.providersCalls, 1, '版本不变 → 不调 providers.list');
    // 版本变化（宿主模型库加了 m2）：驱动一次轮询 → providers.list +1，池跟随新清单
    box.version = 8;
    box.providers = [{ id: 'p1', models: [{ id: 'm1' }, { id: 'm2' }] }];
    await intervals[0].fn();
    await flush();
    assert.equal(box.providersCalls, 2, '版本变化 → 重拉 providers.list 一次');
    assert.equal(harness.cells[index.catalogVersionRef].current, 8, 'ref 更新到新版本');
    assert.deepEqual(harness.cells[index.providers].value[0].models.map((m) => m.id), ['m1', 'm2'], 'providers 清单跟随');
    assert.ok(harness.cells[index.pools].value.logic.some((e) => e.provider === 'p1' && e.model === 'm2'), '新增模型 m2 追加进逻辑型池（expandPoolList 尾部补缺）');
    assert.equal(harness.cells[index.dirty].value, false, '自动跟随不置脏');
    // 再驱动一次（版本未再变）→ 不再重拉
    await intervals[0].fn();
    await flush();
    assert.equal(box.providersCalls, 2, '版本稳定后不再重拉');
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setInterval = originalSetInterval;
  }
});

test('模型库跟随（模型池）dirty 守卫：有未保存改动时版本变化 → 跳过自动重拉、显示「模型库已变化」提示；手动「刷新模型清单」→ 重拉＋清提示＋记新基线', async () => {
  const harness = createHookHarness();
  renderModelDialog(harness, { open: true });
  const index = modelDialogCells();
  const box = { version: 3, providers: [{ id: 'p1', models: [{ id: 'm1' }] }], providersCalls: 0 };
  const fx = makeFetchVersioned(box, MODEL_POOL_BASE);
  const intervals = [];
  const originalFetch = globalThis.fetch;
  const originalSetInterval = globalThis.setInterval;
  globalThis.fetch = fx.fetchImpl;
  globalThis.setInterval = captureIntervals(intervals);
  try {
    activeEffects(harness).forEach((fn, i) => { if (i !== 0) { try { fn(); } catch {} } });
    await flush();
    assert.equal(harness.cells[index.catalogVersionRef].current, 3, '基线');
    // 用户改了池（置脏）→ effect 依赖 dirty 重注册：重新渲染后再跑一遍 effect（模拟 React 依赖变化重注册）
    harness.cells[index.dirty] = { value: true };
    renderModelDialog(harness, { open: true });
    intervals.length = 0;
    activeEffects(harness).forEach((fn, i) => { if (i !== 0) { try { fn(); } catch {} } });
    await flush();
    assert.equal(intervals.length, 1, 'dirty 翻转后轮询 effect 重注册');
    // 版本变化 → 轮询 → 跳过重拉、置 stale
    box.version = 4;
    box.providers = [{ id: 'p1', models: [{ id: 'm1' }, { id: 'm2' }] }];
    const before = box.providersCalls;
    await intervals[0].fn();
    await flush();
    assert.equal(box.providersCalls, before, 'dirty=true → 不自动重拉 providers.list');
    assert.equal(harness.cells[index.catalogStale].value, true, '置 catalogStale');
    assert.equal(harness.cells[index.catalogVersionRef].current, 3, 'ref 不前进（仍指向待跟随的旧版本）');
    const tree = renderModelDialog(harness, { open: true });
    const hint = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'catalog-stale-hint');
    assert.ok(hint, 'footer 渲染 catalog-stale-hint');
    has(texts(hint).join(''), tz('common.catalogStale'), '提示文案');
    assert.equal(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'dirty-hint') !== undefined, true, 'dirty-hint 同屏共存');
    // 手动「刷新模型清单」（用户显式动作，不受 dirty 守卫限制）→ 重拉 providers.list ＋ config.version ＋ 清 stale
    const refreshBtn = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'refresh-providers');
    assert.ok(refreshBtn, '刷新按钮存在');
    await refreshBtn.p.onClick();
    await flush();
    assert.equal(box.providersCalls, before + 1, '手动刷新 → providers.list +1');
    assert.equal(harness.cells[index.catalogVersionRef].current, 4, '手动刷新 → 记新基线');
    assert.equal(harness.cells[index.catalogStale].value, false, '手动刷新 → 清 stale');
    assert.deepEqual(harness.cells[index.pools].value.logic.map((e) => e.model), ['m1', 'm2'], '手动刷新后池跟随（expandPoolList 保序追加 m2）');
    const tree2 = renderModelDialog(harness, { open: true });
    assert.equal(findNode(tree2, (n) => n.p?.['data-dsh-model-pool'] === 'catalog-stale-hint'), undefined, '提示消失');
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setInterval = originalSetInterval;
  }
});

test('模型库跟随（模型池）dirty 回 false 后：下一轮轮询若版本仍不同 → 自动重拉并清 stale', async () => {
  const harness = createHookHarness();
  renderModelDialog(harness, { open: true });
  const index = modelDialogCells();
  const box = { version: 1, providers: [{ id: 'p1', models: [{ id: 'm1' }] }], providersCalls: 0 };
  const fx = makeFetchVersioned(box, MODEL_POOL_BASE);
  const intervals = [];
  const originalFetch = globalThis.fetch;
  const originalSetInterval = globalThis.setInterval;
  globalThis.fetch = fx.fetchImpl;
  globalThis.setInterval = captureIntervals(intervals);
  try {
    activeEffects(harness).forEach((fn, i) => { if (i !== 0) { try { fn(); } catch {} } });
    await flush();
    // dirty=true 期间版本变了 → stale
    harness.cells[index.dirty] = { value: true };
    renderModelDialog(harness, { open: true });
    intervals.length = 0;
    activeEffects(harness).forEach((fn, i) => { if (i !== 0) { try { fn(); } catch {} } });
    await flush();
    box.version = 2;
    await intervals[0].fn();
    await flush();
    assert.equal(harness.cells[index.catalogStale].value, true, 'dirty 期间版本变化 → stale');
    // 用户保存/放弃 → dirty=false → effect 重注册 → 下一轮轮询版本仍 ≠ ref → 自动重拉
    harness.cells[index.dirty] = { value: false };
    renderModelDialog(harness, { open: true });
    intervals.length = 0;
    activeEffects(harness).forEach((fn, i) => { if (i !== 0) { try { fn(); } catch {} } });
    await flush();
    const before = box.providersCalls;
    await intervals[0].fn();
    await flush();
    assert.equal(box.providersCalls, before + 1, 'dirty 回 false → 下一轮自动重拉');
    assert.equal(harness.cells[index.catalogVersionRef].current, 2, 'ref 前进');
    assert.equal(harness.cells[index.catalogStale].value, false, 'stale 清掉（重拉即视为已跟上）');
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setInterval = originalSetInterval;
  }
});

test('模型库跟随（会话池）：打开取基线 1 次；轮询 3000ms；版本不变不调 providers.list；版本变化重拉并经 mergeRowsWithProviders 尾部补新行、不动勾选态', async () => {
  const harness = createHookHarness();
  const dialog = dialogCells(harness);
  renderDialogOnce(harness, 'session-abcd1234', { open: true });
  const box = { version: 5, providers: [{ id: 'p1', models: [{ id: 'm1' }] }], providersCalls: 0 };
  const base = {
    'pool.get': { ok: true, data: null },
    'modelPool.get': { ok: true, data: { apiSwitches: [], pools: { logic: [], normal: [], multimodal: [] } } },
  };
  const fx = makeFetchVersioned(box, base);
  const intervals = [];
  const originalFetch = globalThis.fetch;
  const originalSetInterval = globalThis.setInterval;
  globalThis.fetch = fx.fetchImpl;
  globalThis.setInterval = captureIntervals(intervals);
  try {
    activeEffects(harness).forEach((fn, i) => { if (i !== 0) { try { fn(); } catch {} } });
    await flush();
    assert.equal(fx.calls.filter((c) => c.method === 'config.version').length, 1, '基线 1 次');
    assert.equal(intervals.length, 1, '一个轮询 interval');
    assert.equal(intervals[0].ms, 3000, '间隔 3000ms');
    assert.equal(harness.cells[dialog.catalogVersionRef].current, 5, '基线记入 ref');
    // 用户勾了 m1（编辑态）——mergeRowsWithProviders 不得覆盖勾选态。只改 cell.value（替换整个 cell 对象会让 setter 写进被丢弃的旧对象）
    harness.cells[dialog.rows].value = harness.cells[dialog.rows].value.map((r) => (r.name === 'p1::m1' ? { ...r, main: true } : r));
    await intervals[0].fn();
    await flush();
    assert.equal(box.providersCalls, 1, '版本不变 → 不调 providers.list');
    box.version = 6;
    box.providers = [{ id: 'p1', models: [{ id: 'm1' }, { id: 'm2' }] }];
    await intervals[0].fn();
    await flush();
    assert.equal(box.providersCalls, 2, '版本变化 → 重拉 1 次');
    const rows = harness.cells[dialog.rows].value;
    assert.equal(rows.find((r) => r.name === 'p1::m1').main, true, '既有行勾选态保留');
    const added = rows.find((r) => r.name === 'p1::m2');
    assert.ok(added, '新模型 m2 追加');
    assert.equal(added.main, true, '新行默认勾选（1.0.23 新增即默认选中）');
    assert.equal(harness.cells[dialog.catalogVersionRef].current, 6, 'ref 更新');
    assert.deepEqual(harness.cells[dialog.runtimeProviders].value[0].models.map((m) => m.id), ['m1', 'm2'], 'runtimeProviders 跟随（保存滤 stale 键依据同步）');
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setInterval = originalSetInterval;
  }
});

test('模型库跟随：config.version 端点失败（旧版服务端无此方法）→ 轮询静默跳过、不重拉、不报错', async () => {
  const harness = createHookHarness();
  renderModelDialog(harness, { open: true });
  const index = modelDialogCells();
  const box = { providers: [], providersCalls: 0 };
  const fx = makeFetchVersioned(box, MODEL_POOL_BASE);
  // 让 config.version 失败：把 box.version 变成非法 → 改用 raw 替身更直接
  const raw = makeFetchRaw({ ...MODEL_POOL_BASE, 'providers.list': { ok: true, data: [] }, 'config.version': { ok: false, error: 'unknown method' } });
  const intervals = [];
  const originalFetch = globalThis.fetch;
  const originalSetInterval = globalThis.setInterval;
  globalThis.fetch = raw.fetchImpl;
  globalThis.setInterval = captureIntervals(intervals);
  try {
    activeEffects(harness).forEach((fn, i) => { if (i !== 0) { try { fn(); } catch {} } });
    await flush();
    assert.equal(harness.cells[index.catalogVersionRef].current, null, '基线失败 → ref 仍 null');
    await intervals[0].fn();
    await flush();
    assert.equal(raw.calls.filter((c) => c.method === 'providers.list').length, 1, '失败不触发重拉');
    assert.equal(harness.cells[index.catalogStale].value, false, '不误置 stale');
    assert.equal(harness.cells[index.error].value, null, '不写入 error（静默）');
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setInterval = originalSetInterval;
  }
});

/* ---------- ⑫ 端到端回归：清单变了但「没人调 providers.list」→ 面板自己发现并重拉 ----------
 * 缺陷现场（真实浏览器实测）：面板打开着改 profile yml 的 models，25 秒（8 个 3s 轮询周期）三个池一行没多，
 * 手点「刷新模型清单」2.5 秒内才出现。根因是自我锁死：config.version 的 providers-changed 兜底要求「先有人调
 * providers.list」，面板只读版本号 → 永远读到同一个值。
 * 本用例不用替身协议：fetch 直连**真实 createApiHandler**、yml 是真实临时文件，断言面板侧轮询后自己重拉。
 * 回归捕捉点：把 config.version 的目录指纹（index.js noteCatalogFingerprint）删掉 → 版本不变 → 面板不重拉 → 红。 */
function writeLlmYmlForClient(ymlPath, models) {
  const lines = [
    '- id: llm-pi-ai', '  name: "@deepseek-ai/dsh-llm-pi-ai"', '  config:', '    providers:',
    '      p1:', '        apiKeyEnv: SOME_KEY', '        models:',
  ];
  for (const m of models) lines.push(`          - id: ${m}`, `            name: ${m}-display`);
  nodeFs.writeFileSync(ymlPath, lines.join('\n') + '\n', 'utf8');
}

test('端到端（真实 handler＋真实 yml）：改 yml 加模型之后没人调 providers.list，面板下一轮 3s 轮询自己发现并重拉，三池尾部补新模型', async () => {
  const dir = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'api-master-client-ar-'));
  const yml = path.join(dir, 'cordis.patch.yml');
  writeLlmYmlForClient(yml, ['m1']);
  resetConfigSignalForTest();
  const store = createPoolStore({ statePath: path.join(dir, 'pools.json') });
  const modelPoolStore = createModelPoolStore({ statePath: path.join(dir, 'mp.json') });
  const gate = createKillswitch({ env: {}, markerPath: path.join(dir, 'x.disabled') });
  const llm = {
    listProviders: () => [{ id: 'p1', name: 'Prov1' }],
    listModels: async () => [],
    listConfigurableProviders: () => [],
  };
  const handler = createApiHandler({
    store, modelPoolStore, gate,
    getService: (name) => (name === 'llm' ? llm : undefined),
    profileYmlPath: yml,
    env: {},
  });
  const methods = [];
  const originalFetch = globalThis.fetch;
  const originalSetInterval = globalThis.setInterval;
  const intervals = [];
  globalThis.fetch = async (url, init) => {
    methods.push(JSON.parse(init.body).method);
    return handler(new Request('http://x' + url, init));
  };
  globalThis.setInterval = captureIntervals(intervals);
  try {
    const harness = createHookHarness();
    renderModelDialog(harness, { open: true });
    const index = modelDialogCells();
    activeEffects(harness).forEach((fn, i) => { if (i !== 0) { try { fn(); } catch {} } });
    await flush();
    assert.equal(methods.filter((m) => m === 'providers.list').length, 1, '打开：providers.list 一次');
    assert.deepEqual(harness.cells[index.providers].value.map((p) => p.models.map((m) => m.id)), [['m1']], '基线只有 m1');

    // 用户在设置里加模型：只改 yml，全程没有任何 API 调用（这正是缺陷现场）
    writeLlmYmlForClient(yml, ['m1', 'm2']);
    const before = methods.length;
    await intervals[0].fn();
    await flush(8);
    assert.equal(methods.length > before, true, '轮询确实发了请求');
    assert.equal(methods.filter((m) => m === 'providers.list').length, 2, '面板自己重拉了 providers.list（无人点刷新、无写动作）');
    assert.deepEqual(harness.cells[index.providers].value.map((p) => p.models.map((m) => m.id)), [['m1', 'm2']], 'providers 清单跟随');
    assert.ok(harness.cells[index.pools].value.logic.some((e) => e.provider === 'p1' && e.model === 'm2'), '逻辑型池尾部补 m2（expandPoolList）');
    assert.ok(harness.cells[index.pools].value.normal.some((e) => e.provider === 'p1' && e.model === 'm2'), '普通池同样跟随');
    assert.ok(harness.cells[index.pools].value.multimodal.some((e) => e.provider === 'p1' && e.model === 'm2'), '多模态池同样跟随');
    assert.equal(harness.cells[index.dirty].value, false, '自动跟随不置脏');

    // 删模型同样自己消失（同一链路，反向）
    writeLlmYmlForClient(yml, ['m1']);
    await intervals[0].fn();
    await flush(8);
    assert.deepEqual(harness.cells[index.providers].value.map((p) => p.models.map((m) => m.id)), [['m1']], '删模型后清单跟随');
    assert.equal(harness.cells[index.pools].value.logic.some((e) => e.model === 'm2'), false, '逻辑型池里 m2 已被 expandPoolList 剔除');
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setInterval = originalSetInterval;
    resetConfigSignalForTest();
  }
});

/* ---------- 三档可用性滑块：左 'blocked' ✗ 彻底禁用｜中 false 不可用｜右 true ✓ 可用 ---------- */

/** 取总开关页（或 API 行）的三档滑块节点：provider 必填；model 缺省＝provider 行滑块。 */
function availSliderOf(tree, provider, model) {
  return findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'availability-slider'
    && n.p['data-provider'] === provider
    && (model === undefined ? n.p['data-model'] === undefined : n.p['data-model'] === model))[0];
}
function availTick(slider, position) {
  return findAll(slider, (n) => n.p?.['data-dsh-model-pool'] === 'availability-tick' && n.p['data-position'] === position)[0];
}
function availThumb(slider) {
  return findNode(slider, (n) => n.p?.['data-dsh-model-pool'] === 'availability-thumb');
}
/** 三栏开关页 fixture：p1 可用 / p2 关闭 / p3 左档；各带一个 model 供 API 行断言。 */
function triSwitchFixture(harness, index, over = {}) {
  harness.cells[index.activeTab] = { value: 'switches' };
  harness.cells[index.apiSwitches] = { value: [
    { provider: 'p1', enabled: true, disabledWindows: [], apis: {} },
    { provider: 'p2', enabled: false, disabledWindows: [], apis: {} },
    { provider: 'p3', enabled: 'blocked', disabledWindows: [], apis: {} },
    ...(over.apiSwitches ?? []),
  ] };
  harness.cells[index.providers] = { value: [
    { id: 'p1', name: 'P One', models: [{ id: 'm1' }] },
    { id: 'p2', name: 'P Two', models: [{ id: 'm2' }] },
    { id: 'p3', name: 'P Three', models: [{ id: 'm3' }] },
    ...(over.providers ?? []),
  ] };
  harness.cells[index.dirty] = { value: false };
}

test('三档滑块渲染：三档刻度全可见（×／空／✓）、当前档高亮、aria slider 三值、左档行灰显最深（0.32＜0.45）、徽标「彻底禁用」与 pool 页联动', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  triSwitchFixture(harness, index);
  const tree = renderModelDialog(harness);
  const s1 = availSliderOf(tree, 'p1');
  const s2 = availSliderOf(tree, 'p2');
  const s3 = availSliderOf(tree, 'p3');
  assert.ok(s1 && s2 && s3, '每个 provider 行都有三档滑块（不再有布尔 checkbox）');
  assert.equal(findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'switch-checkbox').length, 0, '布尔勾选框已被三档滑块取代');
  // 三档刻度全可见；当前档 data-current；档位图形 ×/空/✓
  for (const [s, value, now, vtext] of [[s1, 'on', 2, tz('avail.on')], [s2, 'off', 1, tz('avail.off')], [s3, 'blocked', 0, tz('avail.blocked')]]) {
    assert.equal(s.p['data-value'], value, `滑块 data-value=${value}`);
    assert.equal(s.p.role, 'slider', 'role=slider（键盘可达）');
    assert.equal(s.p['aria-valuemin'], 0);
    assert.equal(s.p['aria-valuemax'], 2);
    assert.equal(s.p['aria-valuenow'], now, `aria-valuenow=${now}`);
    assert.equal(s.p['aria-valuetext'], vtext, `aria-valuetext=${vtext}`);
    const ticks = findAll(s, (n) => n.p?.['data-dsh-model-pool'] === 'availability-tick');
    assert.deepEqual(ticks.map((t) => t.p['data-position']), ['blocked', 'off', 'on'], '三刻度从左到右：彻底禁用/不可用/可用');
    assert.deepEqual(ticks.map((t) => t.p['data-current'] === 'true'), [value === 'blocked', value === 'off', value === 'on'], '当前档 data-current 高亮');
    assert.match(String(texts(ticks[0]).join('')), /×/, '左档带 × 图形标识');
    assert.match(String(texts(ticks[2]).join('')), /✓/, '右档带 ✓ 图形标识');
    assert.equal(String(texts(ticks[1]).join('')).trim(), '', '中档空（无图形）');
  }
  assert.equal(availThumb(s3) !== undefined, true, '可拖把手存在');
  // 行灰显三档：左档最深 0.32 ＜ 中档 0.45 ＜ 右档不灰
  const rows = findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'switch-row');
  assert.equal(rows[0].p.style.opacity, undefined, '右档行不灰');
  assert.equal(rows[1].p.style.opacity, '0.45', '中档行灰 0.45（原口径）');
  assert.equal(rows[2].p.style.opacity, '0.32', '左档行灰最深 0.32');
  // 池页徽标联动：blocked provider 在池页显示「彻底禁用」
  harness.cells[index.activeTab] = { value: 'logic' };
  harness.cells[index.pools] = { value: { logic: [{ provider: 'p3', model: 'm3' }], normal: [], multimodal: [] } };
  const poolTree = renderModelDialog(harness);
  const badgeRow = poolRowSummaries(poolTree)[0];
  assert.equal(api.apiSwitchState(harness.cells[index.apiSwitches].value, 'p3'), 'blocked', 'apiSwitchState 返回 blocked');
  has(badgeRow.badge, tz('badge.blocked'), '池页徽标显示「彻底禁用」');
  assert.equal(badgeRow.checked, true, '池页勾选不受影响（正交面）');
});

test('点击即切换（点哪去哪）：右档点左刻度一步到左（不经中）、左档点右刻度一步到右、点当前档无动作；中档照常', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  triSwitchFixture(harness, index);
  let tree = renderModelDialog(harness);
  // ① p1（on）点左刻度 → 一步 'blocked'（不是先到 off）
  availTick(availSliderOf(tree, 'p1'), 'blocked').p.onClick({ stopPropagation() {} });
  assert.equal(harness.cells[index.apiSwitches].value[0].enabled, 'blocked', '右→左一步直达 blocked');
  assert.equal(harness.cells[index.dirty].value, true, '切换置脏');
  // ② p3（blocked）点右刻度 → 一步 true
  tree = renderModelDialog(harness);
  availTick(availSliderOf(tree, 'p3'), 'on').p.onClick({ stopPropagation() {} });
  assert.equal(harness.cells[index.apiSwitches].value[2].enabled, true, '左→右一步直达 true');
  // ③ 点当前档无动作：p2（off）点中刻度 → enabled 不变、不置脏
  tree = renderModelDialog(harness);
  const before = JSON.stringify(harness.cells[index.apiSwitches].value);
  const dirtyBefore = harness.cells[index.dirty].value;
  availTick(availSliderOf(tree, 'p2'), 'off').p.onClick({ stopPropagation() {} });
  assert.equal(JSON.stringify(harness.cells[index.apiSwitches].value), before, '点当前档：状态零变化');
  assert.equal(harness.cells[index.dirty].value, dirtyBefore, '点当前档：不置脏');
  // ④ 中档照常：p1（true）点中刻度 → false
  tree = renderModelDialog(harness);
  availTick(availSliderOf(tree, 'p1'), 'off').p.onClick({ stopPropagation() {} });
  assert.equal(harness.cells[index.apiSwitches].value[0].enabled, false, '点中刻度 → false（原「取消勾选」语义）');
});

test('拖动：把手拖到任一档释放与点击到达同一状态（右→左拖=blocked；左→中拖=off）；指针落点三分区映射', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  triSwitchFixture(harness, index);
  let tree = renderModelDialog(harness);
  const thumb = availThumb(availSliderOf(tree, 'p1'));
  const rect = { left: 0, width: 54 };
  const ev = (x) => ({ clientX: x, pointerId: 1, buttons: 1, preventDefault() {}, currentTarget: { setPointerCapture() {}, parentElement: { getBoundingClientRect: () => rect } } });
  assert.equal(availSliderOf(tree, 'p1').p['data-value'], 'on');
  thumb.p.onPointerDown(ev(45)); // 起点在右档
  thumb.p.onPointerMove(ev(9));  // 拖到左档分区（9/54*2=0.33 → 档 0）
  thumb.p.onPointerUp(ev(9));
  assert.equal(harness.cells[index.apiSwitches].value[0].enabled, 'blocked', '拖到左档 → blocked（与点击同状态）');
  // 左→中拖
  tree = renderModelDialog(harness);
  const thumb2 = availThumb(availSliderOf(tree, 'p1'));
  thumb2.p.onPointerDown(ev(9));
  thumb2.p.onPointerMove(ev(27)); // 中档分区（27/54*2=1.0 → 档 1）
  thumb2.p.onPointerUp(ev(27));
  assert.equal(harness.cells[index.apiSwitches].value[0].enabled, false, '拖到中档 → false（与点击同状态）');
  // 悬停（未按键 buttons=0）不误触
  tree = renderModelDialog(harness);
  const thumb3 = availThumb(availSliderOf(tree, 'p1'));
  const snap = JSON.stringify(harness.cells[index.apiSwitches].value);
  thumb3.p.onPointerMove({ clientX: 9, pointerId: 1, buttons: 0, preventDefault() {}, currentTarget: { parentElement: { getBoundingClientRect: () => rect } } });
  assert.equal(JSON.stringify(harness.cells[index.apiSwitches].value), snap, '未按键的 pointermove（悬停）不改档');
});

test('键盘：←/→ 逐档换、Home/End 直达两端、space 无动作；只读态（继承镜像）不可点不可拖不可聚焦', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  triSwitchFixture(harness, index);
  let tree = renderModelDialog(harness);
  const s1 = availSliderOf(tree, 'p1');
  const pd = () => { let v = false; return { get: () => v, wrap: (e) => ({ ...e, preventDefault: () => { v = true; } }) }; };
  // ← on→off→blocked
  let d = pd(); s1.p.onKeyDown(d.wrap({ key: 'ArrowLeft' }));
  assert.equal(harness.cells[index.apiSwitches].value[0].enabled, false, 'ArrowLeft on→off');
  tree = renderModelDialog(harness);
  d = pd(); availSliderOf(tree, 'p1').p.onKeyDown(d.wrap({ key: 'ArrowLeft' }));
  assert.equal(harness.cells[index.apiSwitches].value[0].enabled, 'blocked', 'ArrowLeft off→blocked');
  assert.equal(d.get(), true, '换档 preventDefault');
  // Home 已在左档 → 无动作；End → on（直达右端，不经中）
  tree = renderModelDialog(harness);
  d = pd(); availSliderOf(tree, 'p1').p.onKeyDown(d.wrap({ key: 'End' }));
  assert.equal(harness.cells[index.apiSwitches].value[0].enabled, true, 'End 直达右档');
  // space 无动作
  tree = renderModelDialog(harness);
  const snap = JSON.stringify(harness.cells[index.apiSwitches].value);
  d = pd(); availSliderOf(tree, 'p1').p.onKeyDown(d.wrap({ key: ' ' }));
  assert.equal(JSON.stringify(harness.cells[index.apiSwitches].value), snap, 'space 无动作');
  assert.equal(d.get(), false, 'space 不 preventDefault（未消费）');
  // ArrowUp 同 →（逐档）、Home 在中途 → 直达左端
  tree = renderModelDialog(harness);
  d = pd(); availSliderOf(tree, 'p1').p.onKeyDown(d.wrap({ key: 'ArrowLeft' })); // on→off
  tree = renderModelDialog(harness);
  d = pd(); availSliderOf(tree, 'p1').p.onKeyDown(d.wrap({ key: 'Home' })); // off→blocked
  assert.equal(harness.cells[index.apiSwitches].value[0].enabled, 'blocked', 'Home 直达左档');
  // 继承镜像只读：API 行滑块 readOnly 交互面在 T24-C5 验；此处补 provider 滑块 disabled 态（busy）不可换档
  const harness2 = createHookHarness();
  const idx2 = modelDialogCells();
  triSwitchFixture(harness2, idx2);
  harness2.cells[idx2.busy] = { value: true };
  const tree2 = renderModelDialog(harness2);
  const s1b = availSliderOf(tree2, 'p1');
  assert.equal(s1b.p['data-readonly'], 'true', 'busy → 只读');
  const snap2 = JSON.stringify(harness2.cells[idx2.apiSwitches].value);
  d = pd(); s1b.p.onKeyDown(d.wrap({ key: 'ArrowLeft' }));
  assert.equal(JSON.stringify(harness2.cells[idx2.apiSwitches].value), snap2, '只读态键盘无动作');
  availTick(s1b, 'blocked').p.onClick({ stopPropagation() {} });
  assert.equal(JSON.stringify(harness2.cells[idx2.apiSwitches].value), snap2, '只读态点击无动作');
});

test('API 行三档滑块（未勾独立可用性→镜像只读；勾上→可编辑）：镜像只读不可点不可聚焦；provider 中/左档下镜像同样只读；勾「独立可用性」建覆盖 → 滑块可编辑 → 独立左档写穿 payload', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.activeTab] = { value: 'switches' };
  harness.cells[index.expandedOverrides] = { value: { p1: true, p2: true, p3: true } };
  harness.cells[index.apiSwitches] = { value: [
    { provider: 'p1', enabled: true, disabledWindows: [], apis: {} },
    { provider: 'p2', enabled: false, disabledWindows: [], apis: {} },
    { provider: 'p3', enabled: 'blocked', disabledWindows: [], apis: {} },
  ] };
  harness.cells[index.providers] = { value: [
    { id: 'p1', name: 'P One', models: [{ id: 'm1' }] },
    { id: 'p2', name: 'P Two', models: [{ id: 'm2' }] },
    { id: 'p3', name: 'P Three', models: [{ id: 'm3' }] },
  ] };
  harness.cells[index.dirty] = { value: false };
  let tree = renderModelDialog(harness);
  // ① p1·m1 无覆盖：镜像 provider（on）只读（继承态：镜像 provider 档位只读，不可拖不可点）
  const m1 = availSliderOf(tree, 'p1', 'm1');
  assert.equal(m1.p['data-value'], 'on', '镜像 provider on');
  assert.equal(m1.p['data-readonly'], 'true', '继承态镜像只读');
  assert.equal(m1.p.tabIndex, undefined, '只读不可聚焦');
  assert.equal(m1.p.role, undefined, '只读无 slider 角色');
  const snap0 = JSON.stringify(harness.cells[index.apiSwitches].value);
  availTick(m1, 'blocked').p.onClick({ stopPropagation() {} });
  assert.equal(JSON.stringify(harness.cells[index.apiSwitches].value), snap0, '只读镜像点击无效（不可创建覆盖）');
  // ② p2·m2（provider off）：镜像 off 只读
  const m2 = availSliderOf(tree, 'p2', 'm2');
  assert.equal(m2.p['data-value'], 'off', '镜像 provider off');
  assert.equal(m2.p['data-readonly'], 'true', 'provider 总闸非 on → 镜像只读');
  // ③ p3·m3（provider blocked）：镜像 blocked 只读——左档总闸含手选，API 行不能救
  const m3 = availSliderOf(tree, 'p3', 'm3');
  assert.equal(m3.p['data-value'], 'blocked', '镜像 provider blocked');
  assert.equal(m3.p['data-readonly'], 'true', 'provider 左档 → API 行只读镜像');
  // ④ 建覆盖路径：勾「独立可用性」→ 覆盖条目存在 → 滑块变可编辑
  findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-avail-indep-checkbox' && n.p['data-model'] === 'm1').p.onChange({ target: { checked: true } });
  tree = renderModelDialog(harness);
  const m1b = availSliderOf(tree, 'p1', 'm1');
  assert.equal(m1b.p['data-readonly'], undefined, '独立覆盖态 → 可编辑');
  assert.equal(m1b.p.tabIndex, 0, '可聚焦（键盘可达）');
  // ⑤ 独立左档：点 × → 写 'blocked'、payload 写穿
  availTick(m1b, 'blocked').p.onClick({ stopPropagation() {} });
  assert.equal(harness.cells[index.apiSwitches].value[0].apis.m1.enabled, 'blocked', 'API 独立左档写回');
  tree = renderModelDialog(harness);
  assert.equal(availSliderOf(tree, 'p1', 'm1').p['data-value'], 'blocked', '重渲染显示左档');
  const payload = api.buildModelPoolPayload({ apiSwitches: harness.cells[index.apiSwitches].value, pools: { logic: [], normal: [], multimodal: [] } });
  assert.deepEqual(payload.apiSwitches[0].apis, [{ model: 'm1', inherit: false, enabled: 'blocked', availIndependent: true, windowsInherited: true }], 'payload 三态写穿（enabled:\'blocked\'）');
  // ⑥ 视觉区分：非独立（镜像 provider 档位）→ 整条滑块淡化（opacity 0.4）；勾上「独立可用性」→ 不淡化
  //    disabled（保存中 busy）只禁交互不淡化——淡化只跟「是不是镜像」走，不跟「能不能点」走
  const harness2 = createHookHarness();
  const index2 = modelDialogCells();
  harness2.cells[index2.activeTab] = { value: 'switches' };
  harness2.cells[index2.apiSwitches] = { value: [
    { provider: 'p1', enabled: true, disabledWindows: [], apis: { m1: { model: 'm1', inherit: false, enabled: true, windowsInherited: true, disabledWindows: null, weekendEnabled: false, weekendWindows: [], weekendAvailability: undefined, weekendInherit: undefined, availIndependent: true } } },
    { provider: 'p2', enabled: false, disabledWindows: [], apis: {} },
  ] };
  harness2.cells[index2.providers] = { value: [{ id: 'p1', name: 'P One', models: [{ id: 'm1' }] }, { id: 'p2', name: 'P Two', models: [{ id: 'm2' }] }] };
  harness2.cells[index2.expandedOverrides] = { value: { p1: true, p2: true } };
  const tree2 = renderModelDialog(harness2);
  assert.equal(availSliderOf(tree2, 'p1', 'm1').p.style.opacity, undefined, '独立态滑块不淡化');
  const mirrored = availSliderOf(tree2, 'p2', 'm2');
  assert.equal(mirrored.p['data-readonly'], 'true', '镜像态只读');
  assert.equal(mirrored.p.style.opacity, 0.4, '镜像态整条滑块淡化（与非独立形成明显视觉区分）');
  assert.equal(mirrored.p['aria-readonly'], 'true', '淡化之外无障碍冗余照旧：aria-readonly');
  // 保存中 busy：disabled 而非 readOnly → 禁交互但不淡化
  harness2.cells[index2.busy] = { value: true };
  const tree3 = renderModelDialog(harness2);
  const busy = availSliderOf(tree3, 'p1', 'm1');
  assert.equal(busy.p['data-readonly'], 'true', 'busy → 只读交互面');
  assert.equal(busy.p.style.opacity, undefined, 'busy 不淡化（淡化只表示「这是镜像」）');
});

/* ---------- API 最近调用状态红绿灯（行首圆点：红=最近 error+title 时间戳/错误；绿=最近 success 无 title；灰=无记录） ---------- */

function statusDotOf(tree, provider, model) {
  return findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-status-dot'
    && n.p['data-provider'] === provider && n.p['data-model'] === model);
}

test('API 状态红绿灯 池页行首圆点：红=最近 error（title=时间戳·HTTP·错误文本，无 key）；绿=最近 success（无 title）；灰=无记录（无 title）；aria 含状态', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  const atErr = new Date(2026, 11, 10, 9, 41).getTime(); // 09:41 本地时
  const atOk = new Date(2026, 11, 10, 10, 2).getTime();
  harness.cells[index.apiStatus] = { value: {
    'p1::m1': { lastOutcome: 'error', at: atErr, error: { code: 'HTTP_500', message: 'Rate limit exceeded', httpStatus: 500 } },
    'p2::m2': { lastOutcome: 'success', at: atOk },
  } };
  harness.cells[index.apiSwitches] = { value: [] };
  harness.cells[index.pools] = { value: { logic: [{ provider: 'p1', model: 'm1' }, { provider: 'p2', model: 'm2' }], normal: [], multimodal: [] } };
  harness.cells[index.providers] = { value: [{ id: 'p1', name: 'P One', models: [{ id: 'm1' }, { id: 'm1b' }] }, { id: 'p2', name: 'P Two', models: [{ id: 'm2' }] }] };
  const tree = renderModelDialog(harness);
  const dots = findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-status-dot');
  assert.deepEqual(dots.map((d) => `${d.p['data-provider']}·${d.p['data-model']}`), ['p1·m1', 'p2·m2', 'p1·m1b'], '三池页每行一枚圆点（行序=行序）');
  const red = statusDotOf(tree, 'p1', 'm1');
  assert.equal(red.p['data-status'], 'error', '红点 data-status=error');
  assert.equal(red.p.style.backgroundColor, '#c0392b', '红点颜色');
  assert.match(red.p.title, /12-10 09:41/, 'title 含时间戳（MM-DD HH:mm）');
  assert.match(red.p.title, /HTTP 500/, 'title 含 HTTP 状态');
  assert.match(red.p.title, /Rate limit exceeded/, 'title 含错误文本');
  assert.ok(red.p['aria-label'].includes(tz('status.error')), 'aria-label 含状态（失败）');
  assert.ok(red.p['aria-label'].includes('12-10 09:41'), 'aria-label 含时间');
  const green = statusDotOf(tree, 'p2', 'm2');
  assert.equal(green.p['data-status'], 'success', '绿点 data-status=success');
  assert.equal(green.p.style.backgroundColor, '#27ae60', '绿点颜色');
  assert.equal(green.p.title, undefined, '绿点无悬停（无 title，C4）');
  const gray = statusDotOf(tree, 'p1', 'm1b');
  assert.equal(gray.p['data-status'], 'unknown', '无记录=灰（data-status=unknown）');
  assert.equal(gray.p.style.backgroundColor, 'rgba(127,127,127,0.45)', '灰点颜色');
  assert.equal(gray.p.title, undefined, '灰点无 title（C1）');
  // 圆点在行首（children[0]＝pool-row 第一个子元素）
  const row = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'pool-row' && n.p['data-model'] === 'm1');
  assert.equal(row.c[0].p?.['data-dsh-model-pool'], 'api-status-dot', '圆点在池行最前面');
});

test('API 状态红绿灯 总开关页 API 行行首圆点：同一模型跨页状态一致（C8）；初始空状态全部灰（C1）', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  const at = new Date(2026, 11, 10, 9, 41).getTime();
  harness.cells[index.apiStatus] = { value: {
    'p1::m1': { lastOutcome: 'error', at, error: { code: 'HTTP_500', message: 'boom', httpStatus: 500 } },
    'p2::m2': { lastOutcome: 'success', at },
  } };
  harness.cells[index.apiSwitches] = { value: [
    { provider: 'p1', enabled: true, disabledWindows: [] },
    { provider: 'p2', enabled: true, disabledWindows: [] },
  ] };
  harness.cells[index.providers] = { value: [{ id: 'p1', name: 'P One', models: [{ id: 'm1' }] }, { id: 'p2', name: 'P Two', models: [{ id: 'm2' }] }] };
  harness.cells[index.activeTab] = { value: 'switches' };
  const tree = renderModelDialog(harness);
  const apiRow = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-row' && n.p['data-model'] === 'm1');
  assert.ok(apiRow, '总开关页 p1·m1 API 行在');
  assert.equal(apiRow.c[0].p?.['data-dsh-model-pool'], 'api-status-dot', '圆点在 API 行最前面');
  assert.equal(statusDotOf(tree, 'p1', 'm1').p['data-status'], 'error', '跨页一致：总开关页 p1·m1 红');
  assert.equal(statusDotOf(tree, 'p2', 'm2').p['data-status'], 'success', '跨页一致：总开关页 p2·m2 绿');
  // 初始（无任何状态记录）：全部灰、无 title
  const harness2 = createHookHarness();
  const index2 = modelDialogCells();
  harness2.cells[index2.apiSwitches] = { value: [{ provider: 'p1', enabled: true, disabledWindows: [] }] };
  harness2.cells[index2.providers] = { value: [{ id: 'p1', name: 'P One', models: [{ id: 'm1' }] }] };
  harness2.cells[index2.activeTab] = { value: 'switches' };
  const tree2 = renderModelDialog(harness2);
  const dots2 = findAll(tree2, (n) => n.p?.['data-dsh-model-pool'] === 'api-status-dot');
  assert.equal(dots2.length, 1, '每行一枚');
  assert.equal(dots2[0].p['data-status'], 'unknown', '初始全部灰（C1）');
  assert.equal(dots2[0].p.title, undefined, '初始无 title');
});

test('API 状态红绿灯 打开装载：拉取 effect 带 apiStatus.list 并折进镜像（键=provider::model）；端点失败静默（不置 error、镜像保持空）', async () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  renderModelDialog(harness, { open: true });
  const box = makeFetch({
    'killswitch.get': { disabled: false },
    'modelPool.get': { apiSwitches: [], pools: { logic: [], normal: [], multimodal: [] } },
    'allowedModels.get': { source: 'none', enabled: false, allowedModels: [] },
    'providers.list': [{ id: 'p1', name: 'P One', models: [{ id: 'm1' }] }],
    'presetTaskMap.get': null,
    'presets.list': { source: 'unavailable', list: [] },
    'pool.list': [],
    'apiStatus.list': [{ provider: 'p1', model: 'm1', lastOutcome: 'success', at: 1799566860000 }],
  });
  await runEffects(harness, box);
  assert.equal(box.calls.some((c) => c.method === 'apiStatus.list'), true, '打开拉取带 apiStatus.list');
  assert.equal(harness.cells[index.apiStatus].value['p1::m1']?.lastOutcome, 'success', '响应数组折进镜像（键=provider::model）');
  // 端点失败：镜像空、不置 error（观测态静默降级，不干扰主流程）
  const harness2 = createHookHarness();
  renderModelDialog(harness2, { open: true });
  const box2 = makeFetch({
    'killswitch.get': { disabled: false },
    'modelPool.get': { apiSwitches: [], pools: { logic: [], normal: [], multimodal: [] } },
    'allowedModels.get': { source: 'none', enabled: false, allowedModels: [] },
    'providers.list': [{ id: 'p1', name: 'P One', models: [{ id: 'm1' }] }],
    'presetTaskMap.get': null,
    'presets.list': { source: 'unavailable', list: [] },
    'pool.list': [],
  });
  await runEffects(harness2, box2);
  assert.deepEqual(harness2.cells[index.apiStatus].value, {}, '端点缺席/失败 → 镜像空（灰）');
  assert.equal(harness2.cells[index.error].value, null, 'apiStatus 失败不置 error（不干扰主流程提示）');
});

test('API 状态红绿灯 版本轮询跟随：config.version 变化 → 轮询 effect 同时重拉 providers.list 与 apiStatus.list（不依赖面板重开）', async () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.catalogVersionRef] = { current: 7 };
  harness.cells[index.dirty] = { value: false };
  renderModelDialog(harness, { open: true });
  const box = makeFetch({
    'config.version': { version: 8 },
    'providers.list': [{ id: 'p1', name: 'P One', models: [{ id: 'm1' }] }],
    'apiStatus.list': [{ provider: 'p1', model: 'm1', lastOutcome: 'error', at: 1799566860000, error: { code: 'X', message: 'boom', httpStatus: 500 } }],
  });
  const originalFetch = globalThis.fetch;
  // 假 setInterval（文件顶部 stub）只登记不触发：临时换捕获桩拿到 interval 回调，手动触发一次 tick
  let tick = null;
  const realSetInterval = globalThis.setInterval;
  globalThis.setInterval = (fn, ms) => { tick = fn; return { __fakeInterval: true, fn, ms }; };
  globalThis.fetch = box.fetchImpl;
  try {
    const pollEffect = activeEffects(harness).find((fn) => fn.toString().includes('config.version'));
    assert.ok(pollEffect, '轮询 effect 在');
    pollEffect();
    assert.ok(typeof tick === 'function', 'interval 回调已捕获');
    await tick();
    await flush();
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.fetch = originalFetch;
  }
  assert.equal(box.calls.some((c) => c.method === 'apiStatus.list'), true, '版本变化 → 重拉 apiStatus.list');
  assert.equal(harness.cells[index.apiStatus].value['p1::m1']?.lastOutcome, 'error', '镜像更新为红');
});

test('三态读写链路：initModelPoolState 载入 \'blocked\' 原样带出；buildModelPoolPayload 写穿；apiSwitchState/switchBadge 徽标三态；左档 ⊥ 时段（时段数据在左档切换中零变化）', () => {
  const stored = {
    apiSwitches: [
      { provider: 'p1', enabled: 'blocked', disabledWindows: ['02:00-06:00'] },
      { provider: 'p2', enabled: false, disabledWindows: [] },
    ],
    pools: { logic: [], normal: [], multimodal: [] },
  };
  const providers = [{ id: 'p1', name: 'Prov1', models: [{ id: 'm1' }] }, { id: 'p2', name: 'Prov2', models: [{ id: 'm2' }] }];
  const st = api.initModelPoolState({ apiSwitches: stored.apiSwitches, pools: stored.pools }, { source: 'none' }, providers);
  assert.equal(st.apiSwitches.find((s) => s.provider === 'p1').enabled, 'blocked', '载入左档原样（编辑态不降级成布尔）');
  const payload = api.buildModelPoolPayload({ apiSwitches: st.apiSwitches, pools: st.pools }, providers);
  assert.equal(payload.apiSwitches[0].enabled, 'blocked', 'payload 左档写穿（不折叠成 false）');
  assert.equal(api.apiSwitchState(payload.apiSwitches, 'p1'), 'blocked', '判定 blocked');
  // 左档 ⊥ 时段：带时段的 provider 切左档，时段数据原样；再切回右档，时段仍原样
  harness_noop: {
    const harness = createHookHarness();
    const index = modelDialogCells();
    harness.cells[index.activeTab] = { value: 'switches' };
    harness.cells[index.apiSwitches] = { value: [{ provider: 'p1', enabled: true, disabledWindows: [{ start: 120, end: 360, enabled: true }], apis: {} }] };
    harness.cells[index.providers] = { value: [{ id: 'p1', name: 'Prov1', models: [{ id: 'm1' }] }] };
    harness.cells[index.dirty] = { value: false };
    const tree = renderModelDialog(harness);
    availTick(availSliderOf(tree, 'p1'), 'blocked').p.onClick({ stopPropagation() {} });
    assert.deepEqual(harness.cells[index.apiSwitches].value[0].disabledWindows, [{ start: 120, end: 360, enabled: true }], '切左档不动时段数据（正交）');
  }
});

/* ---------- ⑬ 多语言：字典一致性、调用点核对、英文渲染与语言切换 ----------
 * 判据来源：lib/locales/zh.mjs ＋ en.mjs（可读源）与 lib/client.js 内联字典块（浏览器端实际拿到的副本）。
 * 本组只用字典取文案（tz/te），不写死任何一句界面文字；保留中文字面量的只有用例标题与说明文字。 */

const HAN_RE = /[\u3400-\u9fff]/;
const repoFile = (...parts) => path.join(path.dirname(fileURLToPath(import.meta.url)), '..', ...parts);
const clientSourceNow = () => nodeFs.readFileSync(clientPath, 'utf8').replace(/\r\n/g, '\n');
const localeZh = (await import('../lib/locales/zh.mjs')).zh;
const localeEn = (await import('../lib/locales/en.mjs')).en;
const placeholdersOf = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

/** 自 start（恰在反引号之后）起跳过一个模板串，返回收尾反引号的下标。 */
function skipTemplate(source, start, to) {
	let j = start;
	while (j < to) {
		const c = source[j];
		if (c === '\\') { j += 2; continue; }
		if (c === '`') return j;
		if (c === '$' && source[j + 1] === '{') { j = matchBrace(source, j + 2, to) + 1; continue; }
		j += 1;
	}
	return to - 1;
}
/** 自 start（恰在左花括号之后）起找到配对的右花括号下标；途中跳过字符串与嵌套模板。 */
function matchBrace(source, start, to) {
	let depth = 1;
	let j = start;
	while (j < to) {
		const c = source[j];
		if (c === '\\') { j += 2; continue; }
		if (c === "'" || c === '"') { j += 1; while (j < to && source[j] !== c) j += source[j] === '\\' ? 2 : 1; j += 1; continue; }
		if (c === '`') { j = skipTemplate(source, j + 1, to) + 1; continue; }
		if (c === '{') depth += 1;
		else if (c === '}') { depth -= 1; if (depth === 0) return j; }
		j += 1;
	}
	return to - 1;
}
/** 记号化 JS 源码：切出注释、字符串、正则，以及模板串的「准静态文字段」（tpl）——模板插值里的表达式递归记号化，
 *  所以 `${t("key")}` 里的键也是独立记号。「代码本体」类核对据此遮蔽，不用正则挖注释。 */
function tokenizeJs(source, from = 0, to = source.length) {
	const out = [];
	let i = from;
	let prev = '';
	while (i < to) {
		const c = source[i];
		const d = source[i + 1];
		if (c === '/' && d === '/') { let e = source.indexOf('\n', i); if (e < 0 || e > to) e = to; out.push({ type: 'comment', start: i, end: e }); i = e; continue; }
		if (c === '/' && d === '*') { let e = source.indexOf('*/', i + 2); e = e < 0 || e + 2 > to ? to : e + 2; out.push({ type: 'comment', start: i, end: e }); i = e; continue; }
		if (c === '"' || c === "'") { let j = i + 1; while (j < to && source[j] !== c && source[j] !== '\n') j += source[j] === '\\' ? 2 : 1; out.push({ type: 'str', start: i, end: j + 1 }); i = j + 1; continue; }
		if (c === '`') {
			const end = skipTemplate(source, i + 1, to);
			let j = i + 1;
			let quasiStart = j;
			while (j < end) {
				const e = source[j];
				if (e === '\\') { j += 2; continue; }
				if (e === '$' && source[j + 1] === '{') {
					if (j > quasiStart) out.push({ type: 'tpl', start: quasiStart, end: j });
					const close = matchBrace(source, j + 2, end);
					out.push(...tokenizeJs(source, j + 2, close));
					j = close + 1;
					quasiStart = j;
					continue;
				}
				j += 1;
			}
			if (end > quasiStart) out.push({ type: 'tpl', start: quasiStart, end });
			i = end + 1;
			prev = '`';
			continue;
		}
		if (c === '/' && ((prev && !/[\w$)\]]/.test(prev)) || ['return', 'typeof', 'case', 'in', 'of', 'instanceof', 'new', 'do', 'else', 'yield', 'await'].includes(prev))) {
			let j = i + 1;
			let inClass = false;
			while (j < to) {
				const e = source[j];
				if (e === '\\') { j += 2; continue; }
				if (e === '[') inClass = true;
				else if (e === ']') inClass = false;
				else if (e === '/' && !inClass) break;
				else if (e === '\n') break;
				j += 1;
			}
			if (source[j] === '/') { out.push({ type: 'regex', start: i, end: j + 1 }); i = j + 1; continue; }
		}
		if (!/\s/.test(c)) prev = c;
		i += 1;
	}
	return out;
}
/** 内联字典块在源码里的区间 [begin, end)；不在则返回 null。 */
function inlineRangeOf(source) {
	const block = INLINE_SOURCE_RE.exec(source);
	return block ? [block.index, block.index + block[0].length] : null;
}
/** 把记号区间遮蔽成空格（保留换行）：用于得到「代码本体」。 */
function blankTokens(source, tokens, pick) {
	const masked = source.split('');
	for (const t of tokens) {
		if (!pick(t)) continue;
		for (let k = t.start; k < t.end; k += 1) if (masked[k] !== '\n') masked[k] = ' ';
	}
	return masked.join('');
}
/** 元素树里「页面上可见的字符串」：子文本＋title/aria-label/label/placeholder 等属性。 */
const USER_STRING_PROPS = ['title', 'aria-label', 'label', 'placeholder', 'alt', 'aria-description', 'aria-valuetext', 'aria-roledescription'];
function userStringsOf(node, acc = []) {
	if (typeof node === 'string') { acc.push(node); return acc; }
	if (!node || typeof node !== 'object') return acc;
	for (const [key, value] of Object.entries(node.p ?? {})) if (USER_STRING_PROPS.includes(key) && typeof value === 'string') acc.push(value);
	for (const child of subTrees(node)) userStringsOf(child, acc);
	return acc;
}
const hanOf = (strings) => strings.filter((s) => HAN_RE.test(s));

test('i18n① zh/en 字典键集完全一致（任一边缺键即红）；值都是非空字符串', () => {
	const zk = Object.keys(localeZh);
	const ek = Object.keys(localeEn);
	assert.deepEqual(ek.sort(), zk.slice().sort(), `zh/en 键集不一致：zh 独有 [${zk.filter((k) => !(k in localeEn))}]；en 独有 [${ek.filter((k) => !(k in localeZh))}]`);
	for (const [k, v] of Object.entries(localeZh)) assert.equal(typeof v, 'string', `zh.${k} 不是字符串`);
	for (const [k, v] of Object.entries(localeEn)) assert.ok(typeof v === 'string' && v.trim() !== '', `en.${k} 缺译或为空`);
	assert.ok(zk.length > 0);
});

test('i18n② 每条插值句的占位符名在 zh/en 两边一致（多一个、少一个、改名即红）', () => {
	const bad = Object.keys(localeZh).filter((k) => k in localeEn && placeholdersOf(localeZh[k]).join(',') !== placeholdersOf(localeEn[k]).join(','));
	assert.deepEqual(bad, [], `占位符不一致的键：${bad.map((k) => `${k}（zh {${placeholdersOf(localeZh[k])}} / en {${placeholdersOf(localeEn[k])}}）`).join('；')}`);
	// 占位名只含字母数字下划线（宿主插值正则 \{(\w+)\} 只认这种）
	const odd = Object.entries(localeZh).filter(([, v]) => [...v.matchAll(/\{([^}]*)\}/g)].some((m) => !/^\w+$/.test(m[1]))).map(([k]) => k);
	assert.deepEqual(odd, [], `占位符名含非 \\w 字符的键：${odd}`);
});

test('i18n③ 字典无零宽空格（U+200B）与 BOM（U+FEFF）：字典文件、内联块、导出的字典对象都查', () => {
	const zhRaw = nodeFs.readFileSync(repoFile('lib', 'locales', 'zh.mjs'), 'utf8');
	const enRaw = nodeFs.readFileSync(repoFile('lib', 'locales', 'en.mjs'), 'utf8');
	const clientRaw = nodeFs.readFileSync(clientPath, 'utf8');
	for (const [name, text] of [['zh.mjs', zhRaw], ['en.mjs', enRaw], ['client.js', clientRaw]]) {
		assert.equal(/[\u200b\ufeff]/.test(text), false, `${name} 含 U+200B 或 U+FEFF`);
	}
	assert.notEqual(zhRaw.charCodeAt(0), 0xfeff, 'zh.mjs 以 BOM 开头');
	assert.notEqual(enRaw.charCodeAt(0), 0xfeff, 'en.mjs 以 BOM 开头');
	assert.deepEqual([...Object.values(api.zh), ...Object.values(api.en)].filter((s) => /[\u200b\ufeff]/.test(s)), []);
});

test('i18n④ data-dsh-* 探针属性值无中文（CDP 验收脚本按这些英文值定位）', () => {
	const source = clientSourceNow();
	const values = [];
	for (const m of source.matchAll(/"(data-dsh[\w-]*)":\s*/g)) {
		let j = m.index + m[0].length;
		let depth = 0;
		let quote = null;
		const start = j;
		for (; j < source.length; j += 1) {
			const c = source[j];
			if (quote) { if (c === '\\') { j += 1; continue; } if (c === quote) quote = null; continue; }
			if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
			if ('([{'.includes(c)) depth += 1;
			else if (')]}'.includes(c)) { if (depth === 0) break; depth -= 1; }
			else if ((c === ',' || c === '\n') && depth === 0) break;
		}
		values.push({ name: m[1], value: source.slice(start, j).trim() });
	}
	assert.ok(values.length >= 100, `探针属性数异常：${values.length}（基线 103）`);
	const withHan = values.filter((v) => HAN_RE.test(v.value));
	assert.deepEqual(withHan, [], `data-dsh-* 属性值出现中文：${withHan.map((v) => `${v.name}=${v.value}`).join(' | ')}`);
});

test('i18n⑤ client.js 内联字典块与 lib/locales/*.mjs 逐键相等（浏览器端拿到的＝可读源）；块内纯 ASCII；同步入口幂等', () => {
	const source = clientSourceNow();
	const inline = readInlineLocales(source);
	assert.equal(inline.NS, 'api-master');
	assert.deepEqual(inline.zh, localeZh, '内联 zh 与 lib/locales/zh.mjs 不一致（改了字典后运行 node tests/client.test.mjs --sync-locales）');
	assert.deepEqual(inline.en, localeEn, '内联 en 与 lib/locales/en.mjs 不一致（改了字典后运行 node tests/client.test.mjs --sync-locales）');
	const range = inlineRangeOf(source);
	const block = source.slice(range[0], range[1]);
	assert.equal([...block].some((ch) => ch.charCodeAt(0) > 0x7e), false, '内联块应纯 ASCII（文案以 \\uXXXX 转义）');
	// 同步入口幂等：按字典重新渲染一遍，与现有块逐字节相同
	assert.equal(replaceInlineLocales(source, localeZh, localeEn), source, '--sync-locales 重跑应零改动（幂等）');
});

test('i18n⑥ client.js 渲染代码零中文：汉字只出现在注释与内联字典块（记号级判定，含模板插值内的字符串）', () => {
	const source = clientSourceNow();
	const tokens = tokenizeJs(source);
	const range = inlineRangeOf(source);
	const outside = tokens.filter((t) => t.type !== 'comment' && !(t.start >= range[0] && t.end <= range[1]) && HAN_RE.test(source.slice(t.start, t.end)));
	assert.deepEqual(outside.map((t) => `${t.type}@${source.slice(0, t.start).split('\n').length}: ${source.slice(t.start, t.end).slice(0, 80)}`), [], 'client.js 注释与内联字典块之外出现汉字');
	// 代码本体：注释、内联块、字符串/模板整体遮蔽后不应再有汉字（防把文案写进标识符）
	const code = blankTokens(source, tokens, (t) => t.type !== 'regex');
	assert.equal(HAN_RE.test(code.slice(0, range[0]) + code.slice(range[1])), false, 'client.js 代码本体（注释、内联块、字符串之外）出现汉字');
});

test('i18n⑦ 中文参照词表只作导出、不参与渲染（除「定义」与「exports 导出行」外不得出现；POOL_LABELS 已删）', () => {
	const source = clientSourceNow();
	const code = blankTokens(source, tokenizeJs(source), () => true).replace(/exports\.[A-Z_]+ = [A-Z_]+;/g, ''); // 注释与字符串全部遮蔽，导出行剔除，只看其余标识符
	for (const name of ['PRESET_KIND_LABELS', 'SEAT_LABELS', 'IDENTITY_TYPE_UNSET', 'IDENTITY_TYPE_UNKNOWN']) {
		assert.equal((code.match(new RegExp(`\\b${name}\\b`, 'g')) ?? []).length, 1, `${name} 应只剩定义一处（多出来的用处＝被拿来渲染，不会随语言切换）`);
	}
	assert.equal(/\bPOOL_LABELS\b/.test(code), false, 'POOL_LABELS 词表已由字典 pool.* 取代，不应残留');
});

test('i18n⑧ 调用点键都在字典里、字典键都有调用点（无缺键、无死键）', () => {
	const source = clientSourceNow();
	const tokens = tokenizeJs(source);
	const range = inlineRangeOf(source);
	const used = new Set();
	for (const t of tokens) {
		if (t.type !== 'str' && t.type !== 'tpl') continue;
		if (t.start >= range[0] && t.end <= range[1]) continue;
		const value = source.slice(t.start, t.end);
		if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && Object.hasOwn(localeZh, value.slice(1, -1))) used.add(value.slice(1, -1));
	}
	const keys = new Set(Object.keys(localeZh));
	const missing = [...used].filter((k) => !keys.has(k));
	const dead = [...keys].filter((k) => !used.has(k));
	assert.deepEqual(missing, [], `代码里用了字典没有的键：${missing}`);
	assert.deepEqual(dead, [], `字典里有、代码从不使用的键：${dead}`);
});

test('i18n⑨ 每个带字面键的翻译调用（含模板插值里的）的实参名＝该键占位符名（多传、少传、拼错即红）', () => {
	const source = clientSourceNow();
	const tokens = tokenizeJs(source);
	const masked = source.split('');
	for (const t of tokens) for (let k = t.start; k < t.end; k += 1) if (masked[k] !== '\n') masked[k] = '·';
	const strAt = (pos) => tokens.find((x) => x.type === 'str' && x.start === pos);
	const skipWs = (pos) => { while (pos < source.length && /\s/.test(source[pos])) pos += 1; return pos; };
	const calls = [];
	for (const m of masked.join('').matchAll(/\b(t|defaultT|msg)\(\s*/g)) {
		const tok = strAt(m.index + m[0].length);
		if (!tok) continue;
		const key = source.slice(tok.start + 1, tok.end - 1);
		if (!Object.hasOwn(localeZh, key)) continue;
		let params = null;
		let j = skipWs(tok.end);
		if (source[j] === ',') {
			j = skipWs(j + 1);
			if (source[j] === '{') {
				const close = matchBrace(source, j + 1, source.length);
				const body = source.slice(j + 1, close);
				const parts = [];
				let d = 0;
				let quote = null;
				let start = 0;
				for (let x = 0; x <= body.length; x += 1) {
					const c = body[x];
					if (quote) { if (c === '\\') { x += 1; continue; } if (c === quote) quote = null; continue; }
					if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
					if ('([{'.includes(c)) d += 1;
					else if (')]}'.includes(c)) d -= 1;
					if ((c === ',' && d === 0) || x === body.length) { if (body.slice(start, x).trim() !== '') parts.push(body.slice(start, x).trim()); start = x + 1; }
				}
				params = parts.map((part) => /^([A-Za-z_$][\w$]*)\s*(?::|$)/.exec(part)?.[1] ?? `<展开或计算属性:${part.slice(0, 24)}>`);
			}
		}
		calls.push({ key, params });
	}
	assert.ok(calls.length >= 150, `核对到的调用数异常：${calls.length}`);
	const problems = [];
	for (const call of calls) {
		const expected = placeholdersOf(localeZh[call.key]);
		if (call.params === null) { if (expected.length > 0) problems.push(`${call.key}：字典有占位符 {${expected}}，调用没传实参对象`); continue; }
		if (expected.length === 0) problems.push(`${call.key}：字典无占位符，调用却传了 {${call.params}}`);
		else if (call.params.slice().sort().join(',') !== expected.join(',')) problems.push(`${call.key}：调用实参 {${call.params}} ≠ 占位符 {${expected}}`);
	}
	assert.deepEqual(problems, [], `翻译调用与字典占位符不符：\n${problems.join('\n')}`);
});

test('i18n⑩ 本地翻译器（无 locale 服务时的回退）：其它语言回 en、缺键回原键、插值与未传占位符原样保留', () => {
	assert.equal(api.NS, 'api-master');
	assert.equal(api.t('en')('kind.logic'), localeEn['kind.logic']);
	assert.equal(api.t('ja')('kind.logic'), localeEn['kind.logic'], '未注册语言按宿主机制回退 en');
	assert.equal(api.t('zh')('not.a.key'), 'not.a.key', '缺键返回键名本身');
	assert.equal(api.t('en')('preview.count', { usable: 1, total: 3 }), '1 available / 3 total');
	assert.equal(api.t('zh')('preview.count'), '可用 {usable} / 共 {total}', '不传实参时占位符原样保留（与宿主一致）');
	assert.equal(api.t('zh')('preview.count', { total: 3 }), '可用 {usable} / 共 3', '只传部分实参时未传的占位符保留');
});

test('i18n⑪ 英文渲染：组件拿到宿主给的英文 t 时，五个面板的文案全为英文（元素树内零汉字）', () => {
	const sessionId = 'session-i18n-en';
	// ① 入口按钮：类型标签按原始数据现算（含手动后缀）＋悬停提示
	{
		const surface = api.surfaceFor(sessionId);
		const identity = { unknown: false, identityKind: 'lead', identityKey: 'ptc', taskKind: 'logic', source: 'preset', agentPreset: 'ptc', override: true, setting: 'manual', overrideRole: 'ptc' };
		surface.setIdentityType(`${te('identity.roleKind', { role: 'ptc', kind: te('kind.logic') })}${te('identity.manualSuffix')}`, true, identity);
		const harness = createHookHarness();
		current = harness;
		harness.beginRender();
		const strings = userStringsOf(api.ApiPoolButton({ sessionId, t: te }));
		assert.deepEqual(hanOf(strings), [], `入口按钮残留中文：${hanOf(strings).join(' | ')}`);
		has(strings.join(' '), te('entry.typeLabel', { label: `${te('identity.roleKind', { role: 'ptc', kind: te('kind.logic') })}${te('identity.manualSuffix')}` }), '类型标签英文（角色 · 归类 · manual）');
		has(strings.join(' '), te('entry.apiPool'), 'API 池按钮英文');
		has(strings.join(' '), te('identity.hint.unset'), '悬停提示英文');
	}
	// ② 本对话 API 权限面板：标题、副标题、开关、选项行、表头、行（含无模型行与旧版组头）、底部三键、toast
	{
		const harness = createHookHarness();
		const index = dialogCells(harness);
		const edit = api.initEditState({ useSystem: false, configureTeam: true, configureTask: false, apis: [{ name: 'p-legacy', main: 'p-legacy', team: '', task: '' }] }, [{ id: 'p1', name: 'P One', models: [{ id: 'm1' }] }, { id: 'p-legacy', name: 'legacy', models: [] }, { id: 'p2', name: 'P Two', models: [] }], te);
		harness.cells[index.open] = { value: true };
		harness.cells[index.useSystem] = { value: edit.useSystem };
		harness.cells[index.configureTeam] = { value: edit.configureTeam };
		harness.cells[index.configureTask] = { value: edit.configureTask };
		harness.cells[index.rows] = { value: edit.rows };
		harness.cells[index.groups] = { value: edit.groups };
		harness.cells[index.toast] = { value: [{ key: 'save.cleaned', params: { count: 1 }, sep: 'none' }, { key: 'perm.save.done', params: { time: '10:00:00' }, sep: 'none' }] };
		current = harness;
		harness.beginRender();
		const strings = userStringsOf(api.ApiPoolDialog({ sessionId, t: te }));
		assert.deepEqual(hanOf(strings), [], `API 权限面板残留中文：${hanOf(strings).join(' | ')}`);
		has(strings.join(' '), te('perm.title', { tail: sessionId.slice(-4) }), '标题英文');
		has(strings.join(' '), te('perm.configureTeam'), '选项行英文');
		has(strings.join(' '), te('perm.legacyTag'), '旧版组头标注英文');
		has(strings.join(' '), `${te('save.cleaned', { count: 1 })}${te('perm.save.done', { time: '10:00:00' })}`, 'toast 英文（清理提示＋已保存）');
	}
	// ③ 当前席位类型面板
	{
		const harness = createHookHarness();
		const index = seatTypeCells();
		harness.cells[index.open] = { value: true };
		harness.cells[index.identity] = { value: { unknown: false, identityKind: 'lead', identityKey: 'ptc', taskKind: 'logic', source: 'preset', agentPreset: 'ptc', override: false, setting: 'auto', overrideRole: null } };
		harness.cells[index.candidates] = { value: { source: 'host', list: ['ptc'] } };
		harness.cells[index.toast] = { value: { key: 'seatType.saved', params: { kind: te('kind.logic') } } };
		current = harness;
		harness.beginRender();
		const strings = userStringsOf(api.SeatTypeDialog({ sessionId, t: te }));
		assert.deepEqual(hanOf(strings), [], `席位类型面板残留中文：${hanOf(strings).join(' | ')}`);
		has(strings.join(' '), te('seatType.title', { tail: sessionId.slice(-4) }), '标题英文');
		has(strings.join(' '), te('seatType.currentSeat', { seat: te('seat.main') }), '当前席位英文');
		has(strings.join(' '), te('seatType.hintKnown'), '说明英文');
	}
	// ④ 模型池面板：六个选项卡逐页渲染（含时段芯片、三档滑块、状态点、预览卡）
	{
		const harness = createHookHarness();
		const index = modelDialogCells();
		harness.cells[index.open] = { value: true };
		harness.cells[index.apiSwitches] = { value: [
			{ provider: 'p1', enabled: true, disabledWindows: [{ start: 120, end: 360, enabled: true }, { start: 600, end: 720, enabled: false }] },
			{ provider: 'p2', enabled: 'blocked', disabledWindows: [] },
			{ provider: 'p3', enabled: false, disabledWindows: [] }
		] };
		harness.cells[index.pools] = { value: { logic: [{ provider: 'p1', model: 'm1' }], normal: [], multimodal: [] } };
		harness.cells[index.providers] = { value: [{ id: 'p1', name: 'P One', models: [{ id: 'm1' }] }, { id: 'p2', name: 'P Two', models: [{ id: 'm2' }] }, { id: 'p3', name: 'P Three', models: [] }] };
		harness.cells[index.presetLoaded] = { value: true };
		harness.cells[index.presetMap] = { value: { reviewer: 'logic' } };
		harness.cells[index.presetCandidates] = { value: { source: 'host', list: ['reviewer', 'writer'] } };
		harness.cells[index.apiStatus] = { value: { 'p1::m1': { lastOutcome: 'error', at: 1700000000000, error: 'HTTP 500' } } };
		for (const tab of ['logic', 'normal', 'multimodal', 'mapping', 'switches', 'preview']) {
			harness.cells[index.activeTab] = { value: tab };
			current = harness;
			harness.beginRender();
			const strings = userStringsOf(api.ModelPoolDialog({ t: te }));
			assert.deepEqual(hanOf(strings), [], `[${tab}] 页残留中文：${hanOf(strings).join(' | ')}`);
			for (const label of [te('kind.logic'), te('kind.normal'), te('kind.multimodal'), te('tab.mapping'), te('switch.title'), te('tab.preview')]) has(strings.join(' '), label, `[${tab}] 选项卡栏含英文标签 ${label}`);
			has(strings.join(' '), te('settings.title'), `[${tab}] 标题英文`);
		}
	}
	// ⑤ 侧栏入口按钮（窄/宽两态）
	for (const props of [{ t: te }, { wide: true, t: te }]) {
		const harness = createHookHarness();
		current = harness;
		harness.beginRender();
		const strings = userStringsOf(api.ModelPoolButton(props));
		assert.deepEqual(hanOf(strings), [], `模型池入口按钮残留中文：${hanOf(strings).join(' | ')}`);
		has(strings.join(' '), props.wide === true ? te('settings.title') : te('settings.entryNarrow'), '入口按钮文字英文');
	}
});

test('i18n⑫ 语言切换实时跟随：state 里的提示/错误/校验文案存的是描述符——同一份状态换 t 重渲染即换语言（不重拉、不重开）', () => {
	const harness = createHookHarness();
	const index = modelDialogCells();
	harness.cells[index.open] = { value: true };
	harness.cells[index.activeTab] = { value: 'switches' };
	harness.cells[index.apiSwitches] = { value: [{ provider: 'p1', enabled: true, disabledWindows: [{ start: 120, end: 360, enabled: true }] }] };
	harness.cells[index.providers] = { value: [{ id: 'p1', name: 'Prov1', models: [{ id: 'm1' }] }] };
	// 四类「落进 state 的文案」：toast（多条拼接）、error、手输校验提示、普通池同步提示
	harness.cells[index.toast] = { value: [{ key: 'save.cleaned', params: { count: 2 } }, { key: 'save.doneAt', params: { time: '09:30:00' }, sep: 'none' }] };
	harness.cells[index.error] = { value: [{ key: 'kill.toggleFailed', params: { error: 'EACCES' } }] };
	harness.cells[index.boundDrafts] = { value: { 'p1\u00000\u0000end': { errorKey: 'bound.format', at: '02:00-06:00' } } };
	harness.cells[index.syncHint] = { value: 'sync.settings' };
	const renderWith = (t) => { current = harness; harness.beginRender(); return userStringsOf(api.ModelPoolDialog({ t })).join(' '); };
	const zhText = renderWith(tz);
	has(zhText, `${tz('save.cleaned', { count: 2 })}${tz('save.doneAt', { time: '09:30:00' })}`, '中文 toast（清理提示＋保存时刻）');
	has(zhText, tz('kill.toggleFailed', { error: 'EACCES' }), '中文错误行');
	has(zhText, tz('bound.format'), '中文手输校验提示');
	has(zhText, tz('switch.title'), '中文页标题');
	const enText = renderWith(te);
	assert.deepEqual(hanOf([enText]), [], `换成英文 t 后仍残留中文：${enText.match(/[\u3400-\u9fff]+/g)?.join(' | ')}`);
	has(enText, `${te('save.cleaned', { count: 2 })}${te('save.doneAt', { time: '09:30:00' })}`, '同一份 toast 状态换成英文');
	has(enText, te('kill.toggleFailed', { error: 'EACCES' }), '同一份错误状态换成英文');
	has(enText, te('bound.format'), '同一份校验提示换成英文');
	has(enText, te('switch.title'), '页标题英文');
	// 切回中文：复原
	has(renderWith(tz), tz('kill.toggleFailed', { error: 'EACCES' }), '切回中文后错误行复原');

});

test('i18n⑬ apply 接入：有 locale 服务时字典经 ctx.effect 注册（带注销函数）、槽位全带 locale、槽位外翻译换成宿主绑定；无 locale 服务时回本地 zh', () => {
	const run = (localeRuntime) => {
		const effects = [];
		const slots = [];
		const ctx = {
			locale: localeRuntime,
			effect(fn, label) { const dispose = fn(); effects.push({ dispose, label }); return dispose; },
			slots: { inject(slotName, callback) { return callback(); }, register(options, component) { slots.push({ options, component }); return { dispose() {} }; } }
		};
		api.apply(ctx);
		return { effects, slots };
	};
	const live = [];
	const localeRuntime = {
		register(ns, dicts) { live.push({ ns, dicts }); return () => { live.splice(0, 1); }; },
		bind(ns) { return (key, params) => `host:${ns}:${key}:${Object.values(params ?? {}).join(',')}`; }
	};
	const first = run(localeRuntime);
	assert.deepEqual(live.map((x) => x.ns), ['api-master'], '字典注册一次，命名空间 api-master');
	assert.deepEqual(live[0].dicts.zh, api.zh, '注册进去的 zh＝导出的字典');
	assert.deepEqual(live[0].dicts.en, api.en, '注册进去的 en＝导出的字典');
	const dictEffect = first.effects.find((e) => e.label === 'api-master: dictionaries');
	assert.equal(typeof dictEffect?.dispose, 'function', '字典注册挂在 ctx.effect 上（带注销函数）');
	assert.deepEqual(first.slots.map((s) => s.options.locale), ['api-master', 'api-master', 'api-master', 'api-master', 'api-master'], '五处槽位登记都带 locale: api-master');
	const settingsEntry = first.slots.find((s) => s.options.id === 'model-pool-entry');
	assert.equal(typeof settingsEntry.options.label, 'function', '侧栏入口 label 是函数（渲染时取当下语言）');
	assert.equal(settingsEntry.options.label(), 'host:api-master:settings.title:', '槽位外文案走宿主绑定的翻译');
	dictEffect.dispose();
	assert.equal(live.length, 0, '注销函数执行后宿主表清空（重载不再撞重复注册）');
	const bare = run(undefined);
	assert.equal(bare.slots.length, 5, '无 locale 服务时照常登记五个槽位');
	assert.equal(bare.effects.some((e) => e.label === 'api-master: dictionaries'), false, '无 locale 服务时不注册字典');
	assert.equal(bare.slots.find((s) => s.options.id === 'model-pool-entry').options.label(), tz('settings.title'), '无 locale 服务：回到本地 zh（不残留上一次的宿主绑定）');
});

test('勾选态跨保存/重载保真（1.0.13）：取消「独立时段」→ 已配段保留但不生效 → 保存 payload → 重载后勾选态与段数据不丢、重新勾上即恢复；取消「独立可用性」无时段数据 → 条目删除不留残留', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.activeTab] = { value: 'switches' };
  harness.cells[index.apiSwitches] = { value: [
    { provider: 'p1', enabled: true, disabledWindows: [], apis: {} },
  ] };
  harness.cells[index.providers] = { value: [{ id: 'p1', name: 'P One', models: [{ id: 'm1' }] }] };
  const payloadOf = () => api.buildModelPoolPayload({ apiSwitches: harness.cells[index.apiSwitches].value, pools: { logic: [], normal: [], multimodal: [] } });
  let tree = renderModelDialog(harness);
  // ① 勾「独立时段」→ 加段 02:00-06:00
  findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-windows-indep-checkbox' && n.p['data-model'] === 'm1').p.onChange({ target: { checked: true } });
  tree = renderModelDialog(harness);
  findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-add-segment' && n.p['data-model'] === 'm1').p.onClick();
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].apis.m1.disabledWindows, [{ start: 120, end: 360 }], '加段 02:00-06:00');
  // ② 取消「独立时段」→ 时间条消失，段数据保留，windowsInherited:true；独立可用性仍未勾
  tree = renderModelDialog(harness);
  findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-windows-indep-checkbox' && n.p['data-model'] === 'm1').p.onChange({ target: { checked: false } });
  const m1 = harness.cells[index.apiSwitches].value[0].apis.m1;
  assert.equal(m1.windowsInherited, true, '取消独立时段 → windowsInherited:true');
  assert.equal(m1.availIndependent, false, '独立可用性仍未勾（不被连带勾上）');
  assert.deepEqual(m1.disabledWindows, [{ start: 120, end: 360 }], '段数据保留');
  tree = renderModelDialog(harness);
  assert.equal(findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-time-bar' && n.p['data-model'] === 'm1').length, 0, '取消勾选 → 时间条消失');
  // ③ 保存 → 重载：payload 带保留段 + 显式标记；重载勾选态与段数据不丢
  const payload = payloadOf();
  assert.deepEqual(payload.apiSwitches[0].apis, [{ model: 'm1', inherit: false, enabled: true, availIndependent: false, disabledWindows: ['02:00-06:00'], windowsInherited: true }], 'payload 带保留段 + 两个显式标记');
  const reloaded = api.initSwitchApis(payload.apiSwitches[0].apis);
  assert.equal(reloaded.m1.windowsInherited, true, '重载后时段仍继承（勾选态不丢）');
  assert.equal(reloaded.m1.availIndependent, false, '重载后独立可用性仍未勾');
  assert.deepEqual(reloaded.m1.disabledWindows, [{ start: 120, end: 360, enabled: true }], '重载后段数据保留');
  // ④ 重载后 UI：两勾选都不勾、滑块只读、无时间条；重新勾上「独立时段」→ 段回来
  harness.cells[index.apiSwitches] = { value: [{ provider: 'p1', enabled: true, disabledWindows: [], apis: reloaded }] };
  tree = renderModelDialog(harness);
  assert.equal(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-windows-indep-checkbox' && n.p['data-model'] === 'm1').p.checked, false, '重载后独立时段未勾');
  assert.equal(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-avail-indep-checkbox' && n.p['data-model'] === 'm1').p.checked, false, '重载后独立可用性未勾');
  assert.equal(availSliderOf(tree, 'p1', 'm1').p['data-readonly'], 'true', '重载后滑块只读镜像 provider');
  findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-windows-indep-checkbox' && n.p['data-model'] === 'm1').p.onChange({ target: { checked: true } });
  assert.equal(harness.cells[index.apiSwitches].value[0].apis.m1.windowsInherited, false, '重新勾上 → windowsInherited:false');
  assert.deepEqual(harness.cells[index.apiSwitches].value[0].apis.m1.disabledWindows, [{ start: 120, end: 360, enabled: true }], '重新勾上 → 段恢复');
  tree = renderModelDialog(harness);
  assert.ok(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-time-bar' && n.p['data-model'] === 'm1'), '重新勾上 → 时间条回来');
  assert.deepEqual(findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-segment-chip' && n.p['data-model'] === 'm1').map((n) => n.p['data-segment']), ['02:00-06:00'], '段芯片回来');
  // ⑤ 只勾「独立可用性」后取消 → 无任何时段数据 → 条目删除（payload 无残留）
  harness.cells[index.apiSwitches] = { value: [{ provider: 'p1', enabled: true, disabledWindows: [], apis: {} }] };
  tree = renderModelDialog(harness);
  findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-avail-indep-checkbox' && n.p['data-model'] === 'm1').p.onChange({ target: { checked: true } });
  assert.equal(harness.cells[index.apiSwitches].value[0].apis.m1.availIndependent, true, '勾独立可用性 → availIndependent:true');
  tree = renderModelDialog(harness);
  findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-avail-indep-checkbox' && n.p['data-model'] === 'm1').p.onChange({ target: { checked: false } });
  assert.equal(harness.cells[index.apiSwitches].value[0].apis.m1, undefined, '取消独立可用性且无时段数据 → 条目删除（无残留）');
  assert.equal(payloadOf().apiSwitches[0].apis, undefined, 'payload 无 apis 残留');
  // ⑥ 勾「独立时段」但未加段 → 取消 → 空壳条目不写进 payload
  tree = renderModelDialog(harness);
  findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-windows-indep-checkbox' && n.p['data-model'] === 'm1').p.onChange({ target: { checked: true } });
  tree = renderModelDialog(harness);
  findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'api-windows-indep-checkbox' && n.p['data-model'] === 'm1').p.onChange({ target: { checked: false } });
  assert.equal(payloadOf().apiSwitches[0].apis, undefined, '空壳条目（未独立且无保留段/周末）不写进 payload');
});

test('周末双配置回归：勾选后才切「独立」的 API 行必须带 weekend 字段——provider 已启用周末 → 新行 weekendEnabled=true（否则两套共用一份）', () => {
  // setApiOverrideWindowsSource 新建独立行
  const base = [{ provider: 'p', enabled: true, disabledWindows: [{ start: 120, end: 360, enabled: true }], weekendEnabled: true, weekendWindows: [{ start: 120, end: 360, enabled: true }], apis: {}, stale: false }];
  const afterSource = api.setApiOverrideWindowsSource(base, 'p', 'm', true);
  const row = afterSource[0].apis.m;
  assert.equal(row.inherit, false);
  assert.equal(row.weekendEnabled, true, '新建独立行继承 provider 的 weekendEnabled');
  assert.deepEqual(row.weekendWindows, [], '周末初值为空（时段继承 provider 直至用户添加，与默认套同口径）');
  // setApiOverrideWindows 兜底建行分支
  const base2 = [{ provider: 'p', enabled: true, disabledWindows: [], weekendEnabled: true, weekendWindows: [], apis: {}, stale: false }];
  const afterWindows = api.setApiOverrideWindows(base2, 'p', 'm', [{ start: 120, end: 360 }]);
  assert.equal(afterWindows[0].apis.m.weekendEnabled, true, 'setApiOverrideWindows 兜底建行也带 weekendEnabled');
  // provider 未启用周末 → 新行 weekendEnabled=false
  const base3 = [{ provider: 'q', enabled: true, disabledWindows: [], weekendEnabled: false, weekendWindows: [], apis: {}, stale: false }];
  assert.equal(api.setApiOverrideWindowsSource(base3, 'q', 'm', true)[0].apis.m.weekendEnabled, false, '未启用周末的 provider 新行 weekendEnabled=false');
  // payload 写出：启用周末的独立行写 weekend 键
  const payload = api.buildModelPoolPayload({ apiSwitches: afterSource, pools: { logic: [], normal: [], multimodal: [] } }, []);
  assert.deepEqual(payload.apiSwitches[0].apis[0], { model: 'm', inherit: false, enabled: true, availIndependent: false, windowsInherited: false, weekend: { enabled: true, disabledWindows: [], availability: true, inherit: false } }, 'payload 里该独立行带 weekend:{enabled:true,disabledWindows:[]}');
});

test('周末双配置回归：①键盘 ←/→ 调段边界按页签选套写（周末页签不改默认套）②周末页签 API 行可用性滑块按三档字符串显示（weekendAvailability:true → on，不误显 off）', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.activeTab] = { value: 'switches' };
  harness.cells[index.apiSwitches] = { value: [
    { provider: 'p1', enabled: true, disabledWindows: [{ start: 120, end: 360, enabled: true }], weekendEnabled: true, weekendWindows: [{ start: 120, end: 360, enabled: true }], weekendAvailability: true, apis: { m1: { model: 'm1', inherit: false, enabled: true, windowsInherited: true, disabledWindows: null, weekendEnabled: true, weekendWindows: [], weekendAvailability: true, weekendInherit: true } }, stale: false },
  ] };
  harness.cells[index.providers] = { value: [{ id: 'p1', name: 'P One', models: [{ id: 'm1' }] }] };
  // dayTab 是组件最后一个 useState（#61）→ cell 42（「添加映射」行三 hook 移除后前移 3）；先在默认页签渲染
  harness.cells[42] = { value: 'weekday' };
  let tree = renderModelDialog(harness);
  assert.equal(findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'day-page-tabs').length, 1, '已启用周末 → 有页签');
  assert.equal(availSliderOf(tree, 'p1', 'm1').p['data-value'], 'on', '默认页签：m1 可用性 on');
  // 切到周末页签
  harness.cells[42] = { value: 'weekend' };
  tree = renderModelDialog(harness);
  assert.equal(availSliderOf(tree, 'p1', 'm1').p['data-value'], 'on', '周末页签：weekendAvailability:true 显示 on（不是 off）');
  const timeBars = findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'time-bar');
  assert.equal(timeBars[0].p['data-day-kind'], 'weekend', 'provider 时间条在周末套');
  // 键盘 ArrowRight 在起点手柄：应改周末套，不改默认套
  const startHandle = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'slider-handle' && n.p['data-provider'] === 'p1' && n.p['data-index'] === 0 && n.p['data-side'] === 'start');
  assert.ok(startHandle, '起点手柄存在');
  startHandle.p.onKeyDown({ key: 'ArrowRight', code: 'ArrowRight', preventDefault() {}, stopPropagation() {} });
  const after = harness.cells[index.apiSwitches].value[0];
  assert.deepEqual(after.weekendWindows, [{ start: 125, end: 360 }], '周末页签键盘 → 写周末套（02:05）');
  assert.deepEqual(after.disabledWindows, [{ start: 120, end: 360, enabled: true }], '默认套不变（02:00）');
});

/* ---------- 总开关页：已失效（宿主模型库已删）的模型不显示 ----------
 * 用户报：「API 总开关与其他池中显示总数量不一致，总开关中出现很多系统模型库中没有的模型（之前添加过但又删掉的，
 * 标记为已失效），已失效的不要显示」。判据＝既有「是否已失效」判定（provider::model 不在 providers.list 清单），
 * 不写模型名单。以下用例把「失效行生成」改回 push 即红。 */

/** 总开关页摘要：块头 provider 序、API 行（provider::model，含 data-stale 行）。
 * 渲染两次：一次原态，一次把全部折叠块头展开后再取 API 行——折叠态不渲染 api-list，须展开才能核到全部行。 */
function switchesView(harness, index) {
	harness.cells[index.activeTab] = { value: 'switches' };
	const tree = renderModelDialog(harness);
	const rows = findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'switch-row');
	const at = (n) => n.p['data-provider'] + '::' + n.p['data-model'];
	// 折叠态块头的 title 含「（N 个 API）」（展开态是「收起」文案不带计数）：先把全部块头切到折叠态再读
	for (const r of rows) {
		if (r.p['data-expanded'] === 'true') findNode(r, (n) => n.p?.['data-dsh-model-pool'] === 'switch-collapse').p.onClick();
	}
	const collapsedRows = findAll(renderModelDialog(harness), (n) => n.p?.['data-dsh-model-pool'] === 'switch-row');
	const collapseCounts = Object.fromEntries(collapsedRows.map((r) => [r.p['data-provider'], collapseTitleCountOf(r)]));
	for (const r of collapsedRows) {
		if (r.p['data-expanded'] !== 'true') findNode(r, (n) => n.p?.['data-dsh-model-pool'] === 'switch-collapse').p.onClick();
	}
	const tree2 = renderModelDialog(harness);
	const apiNodes = findAll(tree2, (n) => n.p?.['data-dsh-model-pool'] === 'api-row');
	return {
		rows,
		apiNodes,
		collapseCounts,
		switchRows: rows.map((r) => r.p['data-provider']),
		apiRows: apiNodes.map(at),
		staleApiRows: apiNodes.filter((n) => n.p['data-stale'] === 'true').map(at),
		staleSwitchRows: rows.filter((r) => r.p['data-stale'] === 'true').map((r) => r.p['data-provider']),
	};
}
/** 标题「共 N 个 provider」的 N（switches 卡片内文本）。 */
function switchCountOf(tree) {
	const m = texts(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'switches') ?? { c: [] }).join(' ').match(/共 (\d+) 个 provider/);
	return m === null ? null : Number(m[1]);
}
/** 块头折叠按钮 title 里的「（N 个 API）」——折叠态下用户看到的该块 API 数。 */
function collapseTitleCountOf(row) {
	const btn = findNode(row, (n) => n.p?.['data-dsh-model-pool'] === 'switch-collapse');
	const m = (btn?.p.title ?? '').match(/（(\d+) 个 API）/);
	return m === null ? null : Number(m[1]);
}

test('总开关页：已失效模型不显示——开关表登记了宿主模型库已删的模型（独立覆盖与继承两种形态）时只列宿主清单内模型；计数不含失效项；编辑态仍保留失效条目（只改显示不删数据）', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  // 生产形态复刻（api-master-model-pools.json：zai-coding-cn 开关表登记 glm-4.6v/glm-5.3，宿主清单已无）→ gone-*＝已失效
  harness.cells[index.providers] = { value: [{ id: 'zai', name: 'Zai', models: [{ id: 'live-a' }, { id: 'live-b' }] }] };
  harness.cells[index.apiSwitches] = { value: api.initModelPoolState(
    { apiSwitches: [{ provider: 'zai', enabled: true, disabledWindows: [], apis: [
      { model: 'gone-override', inherit: false, enabled: true, availIndependent: true, disabledWindows: [] },
      { model: 'gone-inherit', inherit: true },
      { model: 'live-b', inherit: true },
    ] }], pools: { logic: [], normal: [], multimodal: [] } },
    { source: 'none', enabled: false, allowedModels: [] }, harness.cells[index.providers].value,
  ).apiSwitches };
  assert.deepEqual(Object.keys(harness.cells[index.apiSwitches].value[0].apis).sort(), ['gone-inherit', 'gone-override', 'live-b'], '前置：三条都进了编辑态（数据未删）');
  const v = switchesView(harness, index);
  assert.deepEqual(v.switchRows, ['zai']);
  assert.deepEqual(v.apiRows, ['zai::live-a', 'zai::live-b'], 'API 行只列宿主清单内模型；失效的 gone-override / gone-inherit 不显示');
  assert.deepEqual(v.staleApiRows, [], '页面无带 data-stale 的 API 行');
  assert.equal(switchCountOf(renderModelDialog(harness)), 1, '标题「共 1 个 provider」按显示的块头数算');
  assert.equal(v.collapseCounts.zai, 2, '折叠按钮「（2 个 API）」不含失效项');
  assert.deepEqual(Object.keys(harness.cells[index.apiSwitches].value[0].apis).sort(), ['gone-inherit', 'gone-override', 'live-b'], '渲染后编辑态的失效条目原样保留');
});

test('总开关页不变量：展示面每个对象当且仅当在宿主模型库清单里（设计原则「总开关页要真实的反映当前系统模型池，插件自己的台账只作编辑用，展示面必须与系统展示一致」）——服务商块与模型行都走同一判定 catalogEntryOf；开关表里不在清单的 provider 整块及其模型覆盖都不显示、不计入页头「共 N 个 provider」；台账原样保留', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.providers] = { value: [{ id: 'live', name: 'Live', models: [{ id: 'm1' }] }] };
  harness.cells[index.apiSwitches] = { value: api.initModelPoolState(
    { apiSwitches: [{ provider: 'gone-provider', enabled: true, disabledWindows: [], apis: [{ model: 'gone-model', inherit: true }] }], pools: { logic: [], normal: [], multimodal: [] } },
    { source: 'none', enabled: false, allowedModels: [] }, harness.cells[index.providers].value,
  ).apiSwitches };
  // 判定本体：服务商级与模型级同一函数
  const cat = harness.cells[index.providers].value;
  assert.equal(api.catalogEntryOf(cat, 'live'), true);
  assert.equal(api.catalogEntryOf(cat, 'gone-provider'), false, '服务商不在清单 → 不显示');
  assert.equal(api.catalogEntryOf(cat, 'live', 'm1'), true);
  assert.equal(api.catalogEntryOf(cat, 'live', 'gone-model'), false, '模型不在清单 → 不显示');
  assert.equal(api.catalogEntryOf(cat, 'gone-provider', 'gone-model'), false, '服务商不在清单 → 其模型一律不算在清单');
  assert.equal(api.catalogEntryOf(cat, '', 'm1'), false, '空 provider');
  assert.equal(api.catalogEntryOf(cat, 'live', ''), false, '空 model');
  assert.equal(api.catalogEntryOf(null, 'live'), false, '清单未知 → 全不算在清单');
  const v = switchesView(harness, index);
  assert.deepEqual(v.switchRows, ['live'], '失效 provider 整块不显示');
  assert.deepEqual(v.staleSwitchRows, [], '页面无 data-stale 块头');
  assert.deepEqual(v.apiRows, ['live::m1'], '失效 provider 块下的模型覆盖也不显示');
  assert.equal(switchCountOf(renderModelDialog(harness)), 1, '页头「共 1 个 provider」不含失效 provider');
  assert.equal(v.switchRows.includes('gone-provider'), false);
  const sw = harness.cells[index.apiSwitches].value.find((x) => x.provider === 'gone-provider');
  assert.equal(sw.stale, true, '台账：gone-provider 行仍在编辑态且标 stale');
  assert.deepEqual(Object.keys(sw.apis), ['gone-model'], '台账：其模型覆盖原样保留');
});

test('总开关页不变量（既有行为钉住，本次不改）：用户点「保存」时，失效 provider 的行、其模型覆盖、有效 provider 下的失效模型覆盖（独立与继承两种形态）全部原样写回 payload，只剥 stale 字段——隐藏只发生在展示面，台账经保存往返不丢', () => {
  // 既有口径（lib/client.js buildModelPoolPayload：apiSwitches 逐行映射原样保留；apiOverridesOf 只跳过编辑态显式 stale:true 的覆盖，
  // 而 initModelPoolState 从不给模型级条目设 stale → 真实数据流里无条目被跳过）。本用例只钉现状。
  const providers = [{ id: 'live', name: 'Live', models: [{ id: 'm1' }] }];
  const stored = { apiSwitches: [
    { provider: 'gone-provider', enabled: true, disabledWindows: [], apis: [
      { model: 'g-override', inherit: false, enabled: true, availIndependent: true, disabledWindows: [] },
      { model: 'g-inherit', inherit: true },
    ] },
    { provider: 'live', enabled: true, disabledWindows: [], apis: [
      { model: 'gone-model-override', inherit: false, enabled: true, availIndependent: true, disabledWindows: [] },
      { model: 'gone-model-inherit', inherit: true },
      { model: 'm1', inherit: true },
    ] },
  ], pools: { logic: [], normal: [], multimodal: [] } };
  const edit = api.initModelPoolState(stored, { source: 'none', enabled: false, allowedModels: [] }, providers);
  assert.equal(edit.apiSwitches.find((s) => s.provider === 'gone-provider').stale, true, '前置：失效 provider 在编辑态标 stale（台账标记）');
  const payload = api.buildModelPoolPayload(edit, providers);
  assert.deepEqual(payload.apiSwitches.map((s) => s.provider), ['gone-provider', 'live'], '既有行为：失效 provider 行原样写回（不删）');
  assert.deepEqual(payload.apiSwitches[0].apis.map((a) => a.model), ['g-inherit', 'g-override'], '既有行为：其模型覆盖两种形态都写回');
  assert.deepEqual(payload.apiSwitches[1].apis.map((a) => a.model), ['gone-model-inherit', 'gone-model-override', 'm1'], '既有行为：有效 provider 下的失效模型覆盖也原样写回');
  assert.equal(JSON.stringify(payload).includes('"stale"'), false, '只剥 stale 字段');
});

test('总开关页：无已失效条目时与现状逐项相同——清单内模型全部显示、顺序＝宿主清单序；表内覆盖均在清单内时无任何 data-stale 行；计数不变', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  const providers = [
    { id: 'p1', name: 'P One', models: [{ id: 'm1' }, { id: 'm2' }] },
    { id: 'p2', name: 'P Two', models: [{ id: 'm2' }] },
  ];
  harness.cells[index.providers] = { value: providers };
  harness.cells[index.apiSwitches] = { value: api.initModelPoolState(
    { apiSwitches: [
      { provider: 'p1', enabled: true, disabledWindows: [], apis: [{ model: 'm2', inherit: false, enabled: false, availIndependent: true, disabledWindows: [] }] },
      { provider: 'p2', enabled: false, disabledWindows: [] },
    ], pools: { logic: [], normal: [], multimodal: [] } },
    { source: 'none', enabled: false, allowedModels: [] }, providers,
  ).apiSwitches };
  const v = switchesView(harness, index);
  assert.deepEqual(v.switchRows, ['p1', 'p2']);
  assert.deepEqual(v.apiRows, ['p1::m1', 'p1::m2', 'p2::m2'], '全部清单内模型按宿主清单序显示');
  assert.deepEqual(v.staleApiRows, []);
  assert.equal(v.collapseCounts.p1, 2);
  assert.equal(v.collapseCounts.p2, 1);
});

test('总开关页：只改显示不改数据——含失效条目的模型池经 store 落盘回载原样；加载成编辑态、渲染都不触碰存储文件', async () => {
  const dir = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'am-stale-'));
  try {
    const statePath = path.join(dir, 'model-pools.json');
    const store = createModelPoolStore({ statePath });
    const stored = { apiSwitches: [{ provider: 'zai', enabled: true, disabledWindows: [], apis: [
      { model: 'gone-override', inherit: false, enabled: true, availIndependent: true, disabledWindows: [] },
      { model: 'live-b', inherit: true },
    ] }], pools: { logic: [], normal: [], multimodal: [] } };
    const res = await store.set(stored);
    assert.equal(res.ok, true, '落盘：' + JSON.stringify(res?.errors));
    const before = nodeFs.readFileSync(statePath, 'utf8');
    assert.deepEqual(JSON.parse(before).modelPool.apiSwitches[0].apis.map((a) => a.model), ['gone-override', 'live-b'], '盘上含失效条目（对照生产形态）');
    const providers = [{ id: 'zai', name: 'Zai', models: [{ id: 'live-a' }, { id: 'live-b' }] }];
    const edit = api.initModelPoolState(store.get(), { source: 'none', enabled: false, allowedModels: [] }, providers);
    const harness = createHookHarness();
    const index = modelDialogCells();
    harness.cells[index.providers] = { value: providers };
    harness.cells[index.apiSwitches] = { value: edit.apiSwitches };
    const v = switchesView(harness, index);
    assert.deepEqual(v.apiRows, ['zai::live-a', 'zai::live-b'], '渲染不显示失效条目');
    assert.equal(nodeFs.readFileSync(statePath, 'utf8'), before, '加载＋编辑态＋渲染前后，存储文件逐字节不变');
    assert.deepEqual(store.get().apiSwitches[0].apis.map((a) => a.model), ['gone-override', 'live-b'], 'store 内存态仍含失效条目');
  } finally {
    nodeFs.rmSync(dir, { recursive: true, force: true });
  }
});

test('总开关页不变量：只浏览不保存——含失效 provider 整块（及其模型覆盖）的模型池经 store 落盘回载原样；加载成编辑态、渲染总开关页后存储文件逐字节不变', async () => {
  const dir = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'am-stale-provider-'));
  try {
    const statePath = path.join(dir, 'model-pools.json');
    const store = createModelPoolStore({ statePath });
    const stored = { apiSwitches: [
      { provider: 'gone-provider', enabled: true, disabledWindows: [], apis: [
        { model: 'gone-model-override', inherit: false, enabled: true, availIndependent: true, disabledWindows: [] },
        { model: 'gone-model-inherit', inherit: true },
      ] },
      { provider: 'live', enabled: true, disabledWindows: [], apis: [{ model: 'm1', inherit: true }] },
    ], pools: { logic: [], normal: [], multimodal: [] } };
    const res = await store.set(stored);
    assert.equal(res.ok, true, '落盘：' + JSON.stringify(res?.errors));
    const before = nodeFs.readFileSync(statePath, 'utf8');
    assert.deepEqual(JSON.parse(before).modelPool.apiSwitches.map((s) => s.provider), ['gone-provider', 'live'], '盘上含失效 provider 整块');
    const providers = [{ id: 'live', name: 'Live', models: [{ id: 'm1' }] }];
    const edit = api.initModelPoolState(store.get(), { source: 'none', enabled: false, allowedModels: [] }, providers);
    assert.equal(edit.apiSwitches.find((s) => s.provider === 'gone-provider').stale, true, '编辑态含失效 provider 行（台账）');
    const harness = createHookHarness();
    const index = modelDialogCells();
    harness.cells[index.providers] = { value: providers };
    harness.cells[index.apiSwitches] = { value: edit.apiSwitches };
    const v = switchesView(harness, index);
    assert.deepEqual(v.switchRows, ['live'], '失效 provider 整块不显示');
    assert.deepEqual(v.apiRows, ['live::m1']);
    assert.equal(switchCountOf(renderModelDialog(harness)), 1, '页头「共 1 个 provider」');
    assert.equal(nodeFs.readFileSync(statePath, 'utf8'), before, '加载＋编辑态＋渲染前后，存储文件逐字节不变');
    assert.deepEqual(store.get().apiSwitches.map((s) => s.provider), ['gone-provider', 'live'], 'store 内存态仍含失效 provider');
  } finally {
    nodeFs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------- 1.0.23 新增即默认选中（全选缺省）：纯函数面 ---------- */

test('initEditState 1.0.23：null 槽位行三列默认勾选；已保存槽位里「从不在存储记录中的行（新增 API）」默认勾选、「存储有记录但全空（明确取消）」保持未勾', () => {
  const providers = [{ id: 'p1', name: 'P One', models: [{ id: 'm1' }, { id: 'm2' }] }, { id: 'p2', name: 'P Two', models: [{ id: 'm3' }] }];
  // ① null 槽位：行初值三列全勾（新增对话的全选起点）
  const fresh = api.initEditState(null, providers);
  for (const row of fresh.rows) {
    assert.deepEqual({ main: row.main, team: row.team, task: row.task }, { main: true, team: true, task: true }, `null 槽位行 ${row.name} 三列默认 true`);
  }
  // ② 已保存槽位：m2 是用户明确取消（全空行，name=显示标签）→ 保持未勾；m3 是存储里从没出现的新 API → 默认勾
  const stored = {
    useSystem: false, configureTeam: true, configureTask: true,
    apis: [
      { name: 'P One · m1', main: 'p1::m1', team: '', task: 'p1::m1' }, // 部分勾
      { name: 'P One · m2', main: '', team: '', task: '' },             // 明确取消（全空）
    ]
  };
  const state = api.initEditState(stored, providers);
  const m1 = state.rows.find((r) => r.name === 'p1::m1');
  const m2 = state.rows.find((r) => r.name === 'p1::m2');
  const m3 = state.rows.find((r) => r.name === 'p2::m3');
  assert.deepEqual({ main: m1.main, team: m1.team, task: m1.task }, { main: true, team: false, task: true }, 'm1 精确命中按存储覆盖');
  assert.deepEqual({ main: m2.main, team: m2.team, task: m2.task }, { main: false, team: false, task: false }, 'm2 全空记录＝明确取消 → 保持未勾（绝不翻回）');
  assert.deepEqual({ main: m3.main, team: m3.team, task: m3.task }, { main: true, team: true, task: true }, 'm3 从不在存储记录 → 新增 API 默认勾');
});

test('initEditState 1.0.23：旧 provider 级全空行（name=裸 provider id）不翻组内行默认值——组语义「该 provider 全不勾」保留', () => {
  const providers = [{ id: 'p1', name: 'P One', models: [{ id: 'm1' }] }];
  const stored = {
    useSystem: false, configureTeam: false, configureTask: false,
    apis: [{ name: 'p1', main: '', team: '', task: '' }] // 旧 provider 级全空行
  };
  const state = api.initEditState(stored, providers);
  const row = state.rows.find((r) => r.name === 'p1::m1');
  assert.deepEqual({ main: row.main, team: row.team, task: row.task }, { main: false, team: false, task: false }, '旧全空行（provider id 形态）也是明确取消 → 组内行保持未勾');
  assert.deepEqual(state.groups, [{ provider: 'p1', main: false, team: false, task: false, touched: false, stale: false }], '组头入口保留');
});

test('mergeRowsWithProviders 1.0.23：打开期间新出现的 API 行默认三列勾选；既有行勾选态不动；noModel 行不受影响', () => {
  const existing = [
    { name: 'p1::m1', label: 'P One · m1', provider: 'p1', providerLabel: 'P One', model: 'm1', main: true, team: false, task: false, stale: false },
    { name: 'p0::', label: 'P Zero（无模型）', provider: 'p0', providerLabel: 'P Zero', model: '', noModel: true, main: false, team: false, task: false, stale: false },
  ];
  const out = api.mergeRowsWithProviders(existing, [
    { id: 'p1', name: 'P One', models: [{ id: 'm1' }, { id: 'm2' }] }, // m2 是新增
    { id: 'p0', name: 'P Zero' },                                      // 仍无模型
  ]);
  const m2 = out.find((r) => r.name === 'p1::m2');
  assert.ok(m2, '新行 m2 追加');
  assert.deepEqual({ main: m2.main, team: m2.team, task: m2.task }, { main: true, team: true, task: true }, '新增 API 行默认勾选');
  assert.equal(out.find((r) => r.name === 'p1::m1').main, true, '既有行勾选态不动');
});

test('initModelPoolState 1.0.23：已保存池的新增组合默认 enabled:true、显式 enabled:false 不复活；normal 的宿主 allowedModels 路径按 stored 普通池取消名单保留未勾', () => {
  const providers = [
    { id: 'p1', models: [{ id: 'm1' }, { id: 'm2' }] },
    { id: 'p2', models: [{ id: 'm3' }] },
  ];
  const allowedNone = { source: 'none', enabled: false, allowedModels: [] };
  // ① logic：存储里 m1 显式 false 保留；m2 是新增 → 默认 true
  const savedLogic = api.initModelPoolState(
    { apiSwitches: [], pools: { logic: [{ provider: 'p1', model: 'm1', enabled: false }], normal: [], multimodal: [] }, updatedAt: 1 },
    allowedNone, providers,
  );
  assert.deepEqual(savedLogic.pools.logic.map((e) => e.enabled), [false, true, true], '已保存逻辑池：显式 false 不复活，新增组合默认 true（追加按目录序：p1::m2 先于 p2::m3）');
  // ② normal 走宿主 allowedModels：stored 普通池里 enabled:false 的（p2::m3）保留未勾；allowedModels 之外的新组合（p1::m2）默认勾
  const savedNormal = api.initModelPoolState(
    { apiSwitches: [], pools: { logic: [], normal: [{ provider: 'p1', model: 'm1', enabled: true }, { provider: 'p2', model: 'm3', enabled: false }], multimodal: [] }, updatedAt: 1 },
    { source: 'settings', enabled: true, allowedModels: [{ provider: 'p1', model: 'm1' }], revision: 1 }, providers,
  );
  const normalByKey = new Map(savedNormal.pools.normal.map((e) => [`${e.provider}::${e.model}`, e]));
  assert.equal(normalByKey.get('p2::m3').enabled, false, 'stored 普通池显式 false（不在 allowedModels 但在取消名单）→ 保留未勾');
  assert.equal(normalByKey.get('p1::m2').enabled, true, 'allowedModels 与 stored 都没出现的新组合 → 默认勾');
  assert.equal(normalByKey.get('p1::m1').enabled, true, 'allowedModels 条目照旧勾');
  // ③ 首次打开（无 updatedAt）行为不变：全勾（含 defaults.normal 补齐形态）
  const firstOpen = api.initModelPoolState(
    { apiSwitches: [], pools: { logic: [], normal: [{ provider: 'p1', model: 'm1' }], multimodal: [] }, defaults: { normal: 'allowedModels' } },
    { source: 'settings', enabled: true, allowedModels: [{ provider: 'p1', model: 'm1' }], revision: 1 }, providers,
  );
  assert.deepEqual(firstOpen.pools.logic.map((e) => e.enabled), [true, true, true], '首次打开逻辑池全勾');
  assert.deepEqual(firstOpen.pools.normal.map((e) => e.enabled), [true, true, true], '首次打开普通池全勾');
});

/* ---------- 1.0.23 新增即默认选中（全选缺省）：面板消费面 ---------- */

test('面板消费面 1.0.23：全局池从未保存（modelPool.get 无 updatedAt）→ useSystem=true 镜像全目录三列全勾；已保存池仍忠实镜像普通池', async () => {
  const providersList = [
    { id: 'p1', name: 'P One', models: [{ id: 'm1' }, { id: 'm2' }] },
    { id: 'p2', name: 'P Two', models: [{ id: 'm3' }] },
  ];
  // ① 从未保存（无 updatedAt）→ 镜像全目录：三行三列全勾
  {
    const harness = createHookHarness();
    renderDialogOnce(harness, 'session-abcd1234', { open: false });
    const effects = activeEffects(harness);
    const surface = api.surfaceFor('session-abcd1234');
    const fetchBox = makeFetch({
      'pool.get': null,
      'providers.list': providersList,
      'modelPool.get': { apiSwitches: [], pools: { logic: [], normal: [], multimodal: [] } }, // 无 updatedAt
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchBox.fetchImpl;
    try {
      effects[1]();
      surface.setOpen(true);
      await flush();
      activeEffects(harness)[2]();
      await flush();
    } finally { globalThis.fetch = originalFetch; }
    const tree = renderDialogOnce(harness, 'session-abcd1234');
    const checks = findAll(tree, (n) => typeName(n.t) === 'Checkbox' && typeof n.p?.title === 'string' && n.p.title !== '');
    assert.equal(checks.length, 9, '三行 × 三列');
    assert.deepEqual(checks.map((c) => c.p.checked), Array.from({ length: 9 }, () => true), '未保存全局池 → 三列全勾（镜像全目录）');
  }
  // ② 已保存（有 updatedAt）→ 仍按存储普通池镜像：p1::m1 勾、p1::m2/p2::m3 不勾
  {
    const harness = createHookHarness();
    renderDialogOnce(harness, 'session-abcd1234', { open: false });
    const effects = activeEffects(harness);
    const surface = api.surfaceFor('session-abcd1234');
    const fetchBox = makeFetch({
      'pool.get': null,
      'providers.list': providersList,
      'modelPool.get': { apiSwitches: [], pools: { logic: [], normal: [{ provider: 'p1', model: 'm1' }], multimodal: [] }, updatedAt: 99 },
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchBox.fetchImpl;
    try {
      effects[1]();
      surface.setOpen(true);
      await flush();
      activeEffects(harness)[2]();
      await flush();
    } finally { globalThis.fetch = originalFetch; }
    const tree = renderDialogOnce(harness, 'session-abcd1234');
    const checks = findAll(tree, (n) => typeName(n.t) === 'Checkbox' && typeof n.p?.title === 'string' && n.p.title !== '');
    assert.deepEqual(checks.slice(0, 3).map((c) => c.p.checked), [true, true, true], 'p1::m1 在普通池 → 勾');
    assert.deepEqual(checks.slice(3, 9).map((c) => c.p.checked), Array.from({ length: 6 }, () => false), '普通池外的行仍忠实镜像为不勾');
  }
});
