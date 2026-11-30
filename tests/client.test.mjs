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
import path from 'node:path';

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
  return {
    cells,
    effects,
    setters,
    react: { createElement: element, useState, useEffect },
    beginRender() { cursor = 0; }
  };
}

let current = null;
const reactProxy = {
  createElement: element,
  useState: (...args) => current.react.useState(...args),
  useEffect: (...args) => current.react.useEffect(...args)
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

test('load 被调用一次，id 为 @local/api-master 且 factory 是函数', () => {
  assert.equal(loads.length, 1);
  assert.equal(loaded.id, '@local/api-master');
  assert.equal(typeof loaded.factory, 'function');
});

test('factory 产出 apply 与可复用的导出面；inject=["slots"]（super-manager 修好形态）', () => {
  assert.equal(typeof api.apply, 'function');
  assert.deepEqual(api.inject, ['slots']);
  assert.equal(typeof api.buildRequest, 'function');
  assert.equal(typeof api.callApi, 'function');
  assert.equal(typeof api.ApiPoolButton, 'function');
  assert.equal(typeof api.ApiPoolDialog, 'function');
  assert.equal(typeof api.initEditState, 'function');
  assert.equal(api.API_PATH, '/api/api-master/api');
  assert.deepEqual(api.METHODS, ['pool.get', 'pool.set', 'providers.list', 'pool.clear']);
});

/* ---------- ② 两槽注册＋激活标记 ---------- */

test('apply 注册两槽：input.right（入口）＋ input.overlay（面板），组件是第二实参', () => {
  const injected = [];
  const registered = [];
  const ctx = {
    slots: {
      inject(slotName, callback) { injected.push(slotName); return callback(); },
      register(options, component) { registered.push({ options, component }); return { dispose() {} }; }
    }
  };
  api.apply(ctx);
  assert.deepEqual(injected.sort(), ['conversation.input.overlay', 'conversation.input.right']);
  assert.equal(registered.length, 2);
  const entry = registered.find((r) => r.options.id === 'api-pool-entry');
  const dialog = registered.find((r) => r.options.id === 'api-pool-dialog');
  assert.ok(entry, '入口注册缺失');
  assert.ok(dialog, '面板注册缺失');
  assert.equal(entry.options.name, 'conversation.input.right');
  assert.equal(dialog.options.name, 'conversation.input.overlay');
  assert.equal(typeof entry.options.order, 'number');
  assert.equal(dialog.component, api.ApiPoolDialog);
  assert.equal(entry.component, api.ApiPoolButton);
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

/* ---------- ④ initEditState 纯函数 ---------- */

test('initEditState：null 槽位走全默认（useSystem 勾、席位不勾、行全不勾）；providers 建行', () => {
  const state = api.initEditState(null, [{ id: 'p1', name: 'P One' }, { id: 'p2', name: 'P Two' }]);
  assert.deepEqual(
    { useSystem: state.useSystem, configureTeam: state.configureTeam, configureTask: state.configureTask },
    { useSystem: true, configureTeam: false, configureTask: false }
  );
  assert.equal(state.rows.length, 2);
  assert.deepEqual(state.rows[0], { name: 'p1', label: 'P One', main: false, team: false, task: false, stale: false });
});

test('initEditState：存储槽位覆盖勾选态；失配 name 建 stale 行标黄（风险 3）', () => {
  const stored = {
    useSystem: false, configureTeam: true, configureTask: false,
    apis: [
      { name: 'p1', main: 'p1', team: '', task: 'p1' },
      { name: 'gone-api', main: 'gone-api', team: '', task: '' }
    ]
  };
  const state = api.initEditState(stored, [{ id: 'p1', name: 'P One' }]);
  assert.equal(state.useSystem, false);
  assert.equal(state.configureTeam, true);
  assert.equal(state.rows.length, 2);
  assert.equal(state.rows[0].main, true);
  assert.equal(state.rows[0].team, false, '空串=不勾');
  assert.equal(state.rows[0].task, true);
  assert.equal(state.rows[1].stale, true, 'providers 清单外的 name 标 stale');
});

/* ---------- ⑤ 入口按钮渲染与徽标 ---------- */

test('按钮渲染：ghost Button＋「API 池」文本＋data 标记；默认无徽标', () => {
  const harness = createHookHarness();
  current = harness;
  harness.beginRender();
  const tree = api.ApiPoolButton({ sessionId: 'session-abcd1234' });
  assert.equal(typeName(tree.t), 'Button');
  assert.equal(tree.p.variant, 'ghost');
  assert.equal(tree.p.size, 'sm');
  assert.equal(typeof tree.p.onClick, 'function');
  const all = texts(tree).join(' ');
  assert.match(all, /API 池/);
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
  assert.equal(fetchBox.calls.map((c) => c.method).join(','), 'pool.get');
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

/* ---------- ⑥ 面板渲染与继承列 ---------- */

function renderDialogOnce(harness, sessionId = 'session-abcd1234', { open = true } = {}) {
  // open 是面板第 3 个 useState（索引 2）；默认渲染为打开态（open=false 时组件返回 null，不产生树）
  if (open === true) harness.cells[2] = { value: true };
  current = harness;
  harness.beginRender();
  return api.ApiPoolDialog({ sessionId });
}

/** 把面板 state 直接摆到「已解锁＋两行数据」形态（cells 索引见组件 hook 序）。 */
function dialogCells(harness) {
  return {
    life: 0, open: 2, loading: 3, error: 4, useSystem: 5, configureTeam: 6, configureTask: 7, rows: 8, busy: 9, toast: 10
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
  assert.match(dialog.p['aria-label'], /本对话 API 权限 …1234/, '标题＝标题＋尾部 4 位');
  assert.equal(dialog.p.style.width, 'min(560px, 92vw)', '面板定宽（560px 上限）');
  assert.equal(dialog.p.style.minWidth, '480px', '面板最小宽度 480px');
  const closeButton = findNode(tree, (n) => typeName(n.t) === 'button' && n.p?.['aria-label'] === '关闭');
  assert.ok(closeButton, '缺少关闭按钮');
  assert.equal(typeof closeButton.p.onClick, 'function');
  const useSystemSwitch = findNode(tree, (n) => typeName(n.t) === 'Switch' && n.p.label === '使用系统值');
  assert.ok(useSystemSwitch, '找不到使用系统值开关');
  assert.equal(useSystemSwitch.p.checked, true, '默认勾选');
  const body = findNode(tree, (n) => n.p?.['data-dsh-api-master'] === 'body');
  assert.ok(body, '找不到面板主体容器');
  assert.equal(body.p.style.opacity, '0.45', '勾选系统值时下方灰显');
  assert.equal(body.p.style.pointerEvents, 'none', '灰显禁用点击');
});

test('面板渲染：两个选项行（团队席/任务席 单独配置，默认不勾）＋表头三列＋行高 32px', () => {
  const harness = createHookHarness();
  const tree = renderDialogOnce(harness);
  const teamOption = findNode(tree, (n) => typeName(n.t) === 'Checkbox' && n.p.label === '团队席 单独配置');
  const taskOption = findNode(tree, (n) => typeName(n.t) === 'Checkbox' && n.p.label === '任务席 单独配置');
  assert.ok(teamOption, '找不到团队席选项行');
  assert.ok(taskOption, '找不到任务席选项行');
  assert.equal(teamOption.p.checked, false, '默认不勾');
  assert.equal(taskOption.p.checked, false);
  const allTexts = texts(tree).join(' ');
  for (const head of ['API 名称', '主对话', '团队席', '任务席']) {
    assert.match(allTexts, new RegExp(head), `表头应含 ${head}`);
  }
  const head = findNode(tree, (n) => n.p?.style?.height === '32px' && n.p?.style?.borderBottom?.includes('rgba(127,127,127,0.28)'));
  assert.ok(head, '表头行高 32px');
  const rowStyle = findNode(tree, (n) => n.p?.style?.height === '32px' && n.p?.style?.borderBottom?.includes('rgba(127,127,127,0.18)'));
  assert.ok(rowStyle || allTexts.includes('当前没有已配置凭据的 API'), '数据行 32px（空态时显示凭据空态文案）');
});

test('继承列：席位不勾单独配置 → 对应列 Checkbox 灰显且镜像 main 勾选（只读）', () => {
  const harness = createHookHarness();
  const index = dialogCells(harness);
  harness.cells[index.useSystem] = { value: false }; // 解锁
  harness.cells[index.rows] = { value: [
    { name: 'p1', label: 'P One', main: true, team: false, task: false, stale: false },
    { name: 'p2', label: 'P Two', main: false, team: false, task: false, stale: false }
  ] };
  const tree = renderDialogOnce(harness);
  // p1 团队席列：镜像 main=true、disabled（configureTeam=false）
  const p1Team = findNode(tree, (n) => typeName(n.t) === 'Checkbox' && n.p.title === 'p1 团队席');
  const p1Task = findNode(tree, (n) => typeName(n.t) === 'Checkbox' && n.p.title === 'p1 任务席');
  assert.ok(p1Team, '找不到 p1 团队席列');
  assert.equal(p1Team.p.label, '', '表格勾选框内部 label 必须为空串（否则长文本撑破 72px 列）');
  assert.equal(p1Team.p.title, 'p1 团队席', '语义放 title（悬停提示/可访问性兜底）');
  assert.equal(p1Team.p.checked, true, '镜像：main 勾 → 团队席显示勾');
  assert.equal(p1Team.p.disabled, true, '未单独配置 → 只读灰显');
  assert.equal(p1Task.p.checked, true);
  assert.equal(p1Task.p.disabled, true);
  // p2：main 不勾 → 镜像列也不勾
  const p2Team = findNode(tree, (n) => typeName(n.t) === 'Checkbox' && n.p.title === 'p2 团队席');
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
    { name: 'p1', label: 'P One', main: true, team: false, task: false, stale: false }
  ] };
  const tree = renderDialogOnce(harness);
  const p1Team = findNode(tree, (n) => typeName(n.t) === 'Checkbox' && n.p.title === 'p1 团队席');
  assert.equal(p1Team.p.disabled, false, '勾选单独配置 → 可编辑');
  assert.equal(p1Team.p.checked, false, '独立值（team=false，不镜像 main=true）');
  const p1Task = findNode(tree, (n) => typeName(n.t) === 'Checkbox' && n.p.title === 'p1 任务席');
  assert.equal(p1Task.p.disabled, true, '任务席仍未单独配置 → 灰显镜像');
});

/* ---------- ⑦ 打开面板拉数据（effect 链） ---------- */

test('打开面板：surface.setOpen(true) → portal 浮层出现；拉取 effect 发 pool.get＋providers.list 并初始化编辑态', async () => {
  const harness = createHookHarness();
  renderDialogOnce(harness, 'session-abcd1234', { open: false });
  const effects = activeEffects(harness);
  assert.equal(effects.length, 3, 'useLife＋订阅＋拉取三个 effect');
  const surface = api.surfaceFor('session-abcd1234');
  const originalFetch = globalThis.fetch;
  const fetchBox = makeFetch({
    'pool.get': { useSystem: false, configureTeam: false, configureTask: false, apis: [{ name: 'p1', main: 'p1', team: '', task: '' }], updatedAt: 1 },
    'providers.list': [{ id: 'p1', name: 'P One', active: true, configurable: false }]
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
  assert.deepEqual(fetchBox.calls.map((c) => c.method), ['pool.get', 'providers.list'], '面板打开拉两法');
  assert.equal(fetchBox.calls[0].init.body, '{"method":"pool.get","params":{"sessionId":"session-abcd1234"}}');
  const loaded = renderDialogOnce(harness, 'session-abcd1234');
  const p1Main = findNode(loaded, (n) => typeName(n.t) === 'Checkbox' && n.p.title === 'p1 主对话');
  assert.ok(p1Main, 'providers 行已建');
  assert.equal(p1Main.p.label, '', '表格勾选框内部 label 为空串（长文本不外溢）');
  assert.equal(p1Main.p.checked, true, '存储槽位勾选态已初始化（main=p1 非空）');
  const body = findNode(loaded, (n) => n.p?.['data-dsh-api-master'] === 'body');
  assert.ok(!body.p.style || body.p.style.opacity !== '0.45', '存储槽位 useSystem=false → 面板解锁');
});

/* ---------- ⑧ 保存体契约（勾=name、不勾=空串） ---------- */

test('保存：点「保存」→ pool.set body 的 apis 勾=name、不勾=空串；成功后 toast', async () => {
  const harness = createHookHarness();
  const index = dialogCells(harness);
  harness.cells[index.useSystem] = { value: false };
  harness.cells[index.configureTeam] = { value: true };
  harness.cells[index.rows] = { value: [
    { name: 'p1', label: 'P One', main: true, team: false, task: false, stale: false },
    { name: 'p2', label: 'P Two', main: false, team: false, task: false, stale: false }
  ] };
  const tree = renderDialogOnce(harness);
  const saveButton = findNode(tree, (n) => typeName(n.t) === 'Button' && texts(n).join('') === '保存');
  const resetButton = findNode(tree, (n) => typeName(n.t) === 'Button' && texts(n).join('') === '重置为默认');
  const cancelButton = findNode(tree, (n) => typeName(n.t) === 'Button' && texts(n).join('') === '取消');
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
    { name: 'p1', main: 'p1', team: '', task: '' },
    { name: 'p2', main: '', team: '', task: '' }
  ], '勾=name、不勾=空串');
  const afterSave = renderDialogOnce(harness);
  const toast = findNode(afterSave, (n) => n.p?.['data-dsh-api-master'] === 'toast');
  assert.ok(toast, '保存成功面板内 toast');
  assert.match(texts(toast).join(' '), /已保存/);
  assert.match(texts(toast).join(' '), /仅存储/, 'toast 带生效口径提醒');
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
  const resetButton = findNode(tree, (n) => typeName(n.t) === 'Button' && texts(n).join('') === '重置为默认');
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
  assert.equal(body.p.style.opacity, '0.45', '重置后下方重新灰显');
  assert.equal(surface.badge, false, '徽标熄灭');
});
