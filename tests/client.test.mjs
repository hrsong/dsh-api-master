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
  assert.equal(typeof api.ModelPoolButton, 'function');
  assert.equal(typeof api.ModelPoolDialog, 'function');
  assert.equal(typeof api.initEditState, 'function');
  assert.equal(typeof api.initModelPoolState, 'function');
  assert.equal(api.API_PATH, '/api/api-master/api');
  assert.deepEqual(api.METHODS, ['pool.get', 'pool.set', 'providers.list', 'pool.clear', 'modelPool.get', 'modelPool.set', 'allowedModels.get', 'allowedModels.set']);
});

/* ---------- ② 三槽注册＋激活标记 ---------- */

test('apply 注册四槽：input.right（入口）＋ input.overlay（面板）＋ sidebar.footer.action×2（模型池按钮＋面板挂载点）', () => {
  const injected = [];
  const registered = [];
  const ctx = {
    slots: {
      inject(slotName, callback) { injected.push(slotName); return callback(); },
      register(options, component) { registered.push({ options, component }); return { dispose() {} }; }
    }
  };
  api.apply(ctx);
  assert.deepEqual(injected.sort(), ['conversation.input.overlay', 'conversation.input.right', 'sidebar.footer.action', 'sidebar.footer.action']);
  assert.equal(registered.length, 4);
  const entry = registered.find((r) => r.options.id === 'api-pool-entry');
  const dialog = registered.find((r) => r.options.id === 'api-pool-dialog');
  const setting = registered.find((r) => r.options.id === 'model-pool-entry');
  const settingDialog = registered.find((r) => r.options.id === 'model-pool-dialog');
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

  const labelText = typeof setting.options.label === 'function' ? setting.options.label() : String(setting.options.label);
  assert.match(labelText, /模型池设置/);
  assert.equal(dialog.component, api.ApiPoolDialog);
  assert.equal(entry.component, api.ApiPoolButton);
  assert.equal(setting.component, api.ModelPoolButton);
  assert.equal(settingDialog.component, api.ModelPoolDialog);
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

/* ---------- ⑨ 模型池设置：纯函数（data 面） ---------- */

test('模型池：initModelPoolState——无存储无 allowed → 空默认；存储保留 apiSwitches/池；allowed 真源覆盖普通池', () => {
  const empty = api.initModelPoolState(null, null, []);
  assert.deepEqual(empty.apiSwitches, []);
  assert.deepEqual(empty.pools, { logic: [], normal: [], multimodal: [] });
  assert.equal(empty.allowedSource, 'none');

  const stored = {
    apiSwitches: [{ provider: 'p1', enabled: false, window: '09:00-18:00' }],
    pools: { logic: [{ provider: 'p1', model: 'm1' }], normal: [{ provider: 'p2', model: 'm2' }], multimodal: [] },
    updatedAt: 1,
  };
  // allowed source='settings'（真源优先）→ 普通池被 allowedModels 覆盖
  const settings = api.initModelPoolState(stored, { source: 'settings', enabled: true, allowedModels: [{ provider: 'pA', model: 'mA' }], revision: 7 }, [{ id: 'p1', name: 'P One' }]);
  assert.deepEqual(settings.pools.logic, [{ provider: 'p1', model: 'm1' }]);
  assert.deepEqual(settings.pools.normal, [{ provider: 'pA', model: 'mA' }], '普通池以宿主 allowedModels 为真源');
  assert.equal(settings.allowedRevision, 7);
  assert.match(settings.syncHint, /已与宿主/);
  assert.equal(settings.apiSwitches[0].stale, false, 'p1 在 providers 清单 → 非 stale');
  // allowed source='none'（宿主未登记）→ 用本地普通池
  const none = api.initModelPoolState(stored, { source: 'none', enabled: false, allowedModels: [] }, []);
  assert.deepEqual(none.pools.normal, [{ provider: 'p2', model: 'm2' }]);
  // provider 清单外 → 标 stale（已配即保留）
  const stale = api.initModelPoolState(stored, null, [{ id: 'other', name: 'Other' }]);
  assert.equal(stale.apiSwitches[0].stale, true);
});

test('模型池：buildModelPoolPayload 归一时段窗/null 与只保留 provider/model；apiSwitches 过滤空 provider', () => {
  const payload = api.buildModelPoolPayload({
    apiSwitches: [
      { provider: 'p1', enabled: false, window: '09:00-18:00', stale: true },
      { provider: 'p2', enabled: true, window: null, stale: false },
      { provider: '', enabled: true, window: null },
    ],
    pools: {
      logic: [{ provider: 'p1', model: 'm1' }, { provider: '', model: 'x' }],
      normal: [],
      multimodal: [{ provider: 'p3', model: 'm3' }],
    },
  });
  assert.deepEqual(payload.apiSwitches, [
    { provider: 'p1', enabled: false, window: '09:00-18:00' },
    { provider: 'p2', enabled: true, window: null },
  ], 'stale 字段剥离、空 provider 过滤');
  assert.deepEqual(payload.pools.logic, [{ provider: 'p1', model: 'm1' }], '空 provider 行剥离');
  assert.deepEqual(payload.pools.multimodal, [{ provider: 'p3', model: 'm3' }]);
  assert.deepEqual(payload.pools.normal, []);
});

test('模型池：toggleApiSwitch/setApiWindow/addApiSwitch——勾选翻转、留空＝全天、provider 去重', () => {
  let rows = [{ provider: 'p1', enabled: true, window: null }, { provider: 'p2', enabled: false, window: '08:00-20:00' }];
  rows = api.toggleApiSwitch(rows, 'p1', false);
  assert.equal(rows[0].enabled, false, '勾选翻转生效');
  rows = api.setApiWindow(rows, 'p2', '09:00', '18:00');
  assert.equal(rows[1].window, '09:00-18:00', '时段窗拼接');
  rows = api.setApiWindow(rows, 'p2', '', '18:00');
  assert.equal(rows[1].window, null, '任一留空（time input 为空）＝全天');
  const added = api.addApiSwitch(rows, 'p1');
  assert.equal(added.length, 2, '已存在 provider 去重（唯一权威）');
  const added2 = api.addApiSwitch(rows, 'p3');
  assert.equal(added2.length, 3);
  assert.deepEqual(added2[2], { provider: 'p3', enabled: true, window: null }, '新增默认启用');
});

test('模型池：addPoolEntry/movePoolEntry/removePoolEntry——追加末尾、上下移顺序、删除', () => {
  const base = { logic: [{ provider: 'a', model: 'm-a' }, { provider: 'b', model: 'm-b' }], normal: [], multimodal: [] };
  const added = api.addPoolEntry(base, 'logic', { provider: 'c', model: 'm-c' });
  assert.deepEqual(added.logic, [
    { provider: 'a', model: 'm-a' },
    { provider: 'b', model: 'm-b' },
    { provider: 'c', model: 'm-c' },
  ], '追加到列表末尾');
  assert.equal(api.addPoolEntry(base, 'logic', { provider: 'a', model: 'm-a' }), base, '复合键重复拒绝（宿主 assertAllowedModelRoutes 同口径）');
  const moved = api.movePoolEntry(added, 'logic', 2, -1);
  assert.deepEqual(moved.logic, [
    { provider: 'a', model: 'm-a' },
    { provider: 'c', model: 'm-c' },
    { provider: 'b', model: 'm-b' },
  ], '上移后顺序（c 提到 b 前）');
  assert.equal(api.movePoolEntry(moved, 'logic', 0, -1), moved, '越界上移不变');
  const removed = api.removePoolEntry(moved, 'logic', 1);
  assert.deepEqual(removed.logic, [
    { provider: 'a', model: 'm-a' },
    { provider: 'b', model: 'm-b' },
  ]);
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

test('模型池：exportAllowedModelsFromPool 导出普通池为 allowedModels（顺序保持、复合 provider/model）', () => {
  const exported = api.exportAllowedModelsFromPool([
    { provider: 'zai-coding-cn', model: 'glm-5' },
    { provider: 'deepseek-official', model: 'deepseek-chat' },
    { provider: '', model: 'x' },
    null,
  ]);
  assert.deepEqual(exported, [
    { provider: 'zai-coding-cn', model: 'glm-5' },
    { provider: 'deepseek-official', model: 'deepseek-chat' },
  ], '无效行剥离、顺序保持、provider+model 复合');
  assert.deepEqual(api.exportAllowedModelsFromPool([]), []);
});

test('模型池：apiSwitchState 只读徽标四态（on/off/window/unmanaged）', () => {
  const rows = [
    { provider: 'on', enabled: true, window: null },
    { provider: 'off', enabled: false, window: null },
    { provider: 'win', enabled: true, window: '00:00-23:59' },
  ];
  const now = new Date(2026, 10, 30, 12, 0); // 12:00 落在 00:00-23:59 内
  assert.equal(api.apiSwitchState(rows, 'on', now), 'on');
  assert.equal(api.apiSwitchState(rows, 'off', now), 'off');
  assert.equal(api.apiSwitchState(rows, 'win', now), 'on');
  assert.equal(api.apiSwitchState([...rows, { provider: 'win2', enabled: true, window: '18:00-20:00' }], 'win2', now), 'window', '时段外显示“非时段”');
  assert.equal(api.apiSwitchState(rows, 'nope', now), 'unmanaged', '未被总开关登记→“未纳管”');
});

/** 模型池面板 hook cells 索引（ModelPoolDialog hook 顺序；useLife 先 useState@0 再 useEffect@1，
 *  故 open 在 index 2，与一阶段 ApiPoolDialog 的 dialogCells 同理）。 */
function modelDialogCells() {
  return {
    life: 0, open: 2, loading: 3, error: 4, toast: 5, apiSwitches: 6, pools: 7,
    allowedSource: 8, allowedRevision: 9, syncHint: 10, busy: 11,
    addKind: 12, addProvider: 13, addModel: 14, switchProvider: 15, providers: 16,
  };
}
function renderModelDialog(harness, { open = true } = {}) {
  if (open === true) harness.cells[2] = { value: true };
  current = harness;
  harness.beginRender();
  return api.ModelPoolDialog();
}

test('模型池面板渲染：portal 独立浮层（mask＋dialog）；标题「模型池设置」；三类任务池节与总开关表齐备', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.apiSwitches] = { value: [
    { provider: 'p1', enabled: true, window: null },
    { provider: 'p2', enabled: false, window: null },
  ] };
  harness.cells[index.pools] = { value: {
    logic: [{ provider: 'p1', model: 'm1' }],
    normal: [{ provider: 'p2', model: 'm2' }],
    multimodal: [],
  } };
  harness.cells[index.providers] = { value: [{ id: 'p1', name: 'P One' }, { id: 'p2', name: 'P Two' }] };
  const tree = renderModelDialog(harness);
  assert.equal(typeName(tree.t), 'Portal', '必须经 createPortal 渲染为独立浮层');
  const mask = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'mask');
  const dialog = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'dialog');
  assert.ok(mask, '找不到遮罩');
  assert.equal(mask.p.style.position, 'fixed');
  assert.ok(dialog, '找不到面板容器');
  assert.match(dialog.p['aria-label'], /模型池设置/);
  assert.equal(dialog.p.style.width, 'min(560px, 92vw)', '面板定宽与一阶段一致');
  const allTexts = texts(tree).join(' ');
  for (const label of ['API 总开关', '逻辑型任务', '普通任务', '多模态任务', '添加模型']) {
    assert.match(allTexts, new RegExp(label), `面板应含 ${label}`);
  }
  const rows = types(tree).filter((t) => t === 'input');
  assert.ok(rows.length >= 2, '总开关行带两个 time input');
  // 普通池行尾应出现只读徽标（p2 关闭 → “已关闭”）
  assert.match(allTexts, /已关闭/, '关闭的 provider 在池行显示“已关闭”徽标（只读展示）');
});

test('模型池面板：打开时并行拉 modelPool.get＋allowedModels.get＋providers.list 并初始化编辑态', async () => {
  const harness = createHookHarness();
  renderModelDialog(harness, { open: true }); // open 先置 true：拉取 effect 登记时捕获 open=true
  const effects = activeEffects(harness);
  assert.ok(effects.length >= 3, 'useLife＋订阅＋拉取 effect');
  const fetchBox = makeFetch({
    'modelPool.get': { apiSwitches: [{ provider: 'p1', enabled: true, window: null }], pools: { logic: [], normal: [], multimodal: [] } },
    'allowedModels.get': { source: 'settings', enabled: true, allowedModels: [{ provider: 'pA', model: 'mA' }], revision: 3, writable: true },
    'providers.list': [{ id: 'p1', name: 'P One' }, { id: 'pA', name: 'PA' }],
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
  assert.deepEqual(fetchBox.calls.map((c) => c.method), ['modelPool.get', 'allowedModels.get', 'providers.list'], '打开拉三法');
  assert.deepEqual(harness.cells[index.pools].value.normal, [{ provider: 'pA', model: 'mA' }], 'allowedModels 覆盖普通池');
  assert.equal(harness.cells[index.apiSwitches].value[0].enabled, true);
  assert.equal(harness.cells[index.allowedRevision].value, 3, '保留宿主 revision 供写回 expectedRevision');
  assert.equal(fetchBox.calls[0].init.body, '{"method":"modelPool.get","params":{}}');
});

test('模型池面板：保存 → 并行 modelPool.set（全量）＋ allowedModels.set（普通池导出写回）；写回降级时 toast 如实提示', async () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.open] = { value: true };
  harness.cells[index.apiSwitches] = { value: [{ provider: 'p1', enabled: true, window: null }] };
  harness.cells[index.pools] = { value: { logic: [], normal: [{ provider: 'pA', model: 'mA' }], multimodal: [] } };
  harness.cells[index.allowedRevision] = { value: 3 };
  const tree = renderModelDialog(harness);
  const saveButton = findNode(tree, (n) => typeName(n.t) === 'Button' && texts(n).join('') === '保存');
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
  assert.match(texts(toast).join(' '), /仅本插件存储|需手动同步/, '写回降级如实提示');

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
  const save2 = findNode(tree2, (n) => typeName(n.t) === 'Button' && texts(n).join('') === '保存');
  globalThis.fetch = ok.fetchImpl;
  try {
    save2.p.onClick();
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  const after2 = renderModelDialog(harness2);
  const toast2 = findNode(after2, (n) => n.p?.['data-dsh-model-pool'] === 'toast');
  assert.match(texts(toast2).join(' '), /已写回宿主|双向同步/, '写回成功提示');
  await new Promise((resolve) => setTimeout(resolve, 7100)); // 等 toast 定时器，避免悬挂
});
