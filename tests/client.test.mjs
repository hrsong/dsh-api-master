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
  assert.equal(typeof api.addPresetMapping, 'function', 'Preset 映射纯函数导出');
  assert.equal(typeof api.buildPresetTaskMapPayload, 'function');
  assert.equal(api.API_PATH, '/api/api-master/api');
  assert.deepEqual(api.METHODS, ['pool.get', 'pool.set', 'providers.list', 'pool.clear', 'pool.list', 'modelPool.get', 'modelPool.set', 'allowedModels.get', 'allowedModels.set', 'presetTaskMap.get', 'presetTaskMap.set', 'presets.list']);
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
    life: 0, open: 2, loading: 3, error: 4, useSystem: 5, configureTeam: 6, configureTask: 7, rows: 8, busy: 9, toast: 10,
    globalNormal: 11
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
  assert.equal(dialog.p.style.width, 'min(720px, 94vw)', '面板定宽（560px 上限）');
  assert.equal(dialog.p.style.minWidth, '560px', '面板最小宽度 560px（选项卡布局加宽）');
  const closeButton = findNode(tree, (n) => typeName(n.t) === 'button' && n.p?.['aria-label'] === '关闭');
  assert.ok(closeButton, '缺少关闭按钮');
  assert.equal(typeof closeButton.p.onClick, 'function');
  const useSystemSwitch = findNode(tree, (n) => typeName(n.t) === 'Switch' && n.p.label === '使用系统值');
  assert.ok(useSystemSwitch, '找不到使用系统值开关');
  assert.equal(useSystemSwitch.p.checked, true, '默认勾选');
  const body = findNode(tree, (n) => n.p?.['data-dsh-api-master'] === 'body');
  assert.ok(body, '找不到面板主体容器');
  assert.equal(body.p.style, undefined, '继承态（useSystem=true）下不再灰显整表：三列勾选可见为继承结果（用户裁决 2026-12-02）');  assert.equal(body.p.style?.pointerEvents, undefined, '继承态不禁用点击：改任一列即脱离继承');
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
  assert.deepEqual(fetchBox.calls.map((c) => c.method), ['pool.get', 'providers.list', 'modelPool.get'], '面板打开拉三法（含全局普通池供继承链镜像）');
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
  assert.equal(body.p.style, undefined, '重置后回继承态：不再灰显整表，三列勾选为继承结果（用户裁决 2026-12-02）');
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
  assert.deepEqual(payload.pools.logic, [{ provider: 'p1', model: 'm1', enabled: true }], '空 provider 行剥离；新条目带 enabled 默认 true');
  assert.deepEqual(payload.pools.multimodal, [{ provider: 'p3', model: 'm3', enabled: true }]);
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
    { provider: 'c', model: 'm-c', enabled: true },
  ], '追加到列表末尾（新行默认勾选）');
  assert.equal(api.addPoolEntry(base, 'logic', { provider: 'a', model: 'm-a' }), base, '复合键重复拒绝（宿主 assertAllowedModelRoutes 同口径）');
  const moved = api.movePoolEntry(added, 'logic', 2, -1);
  assert.deepEqual(moved.logic, [
    { provider: 'a', model: 'm-a' },
    { provider: 'c', model: 'm-c', enabled: true },
    { provider: 'b', model: 'm-b' },
  ], '上移后顺序（c 提到 b 前）');
  assert.equal(api.movePoolEntry(moved, 'logic', 0, -1), moved, '越界上移不变');
  const removed = api.removePoolEntry(moved, 'logic', 1);
  assert.deepEqual(removed.logic, [
    { provider: 'a', model: 'm-a' },
    { provider: 'b', model: 'm-b' },
  ]);
});

test('模型池：togglePoolEntry——池页勾选翻转只改该行 enabled，顺序与其余行不动', () => {
  const base = { logic: [{ provider: 'a', model: 'm-a' }, { provider: 'b', model: 'm-b' }], normal: [], multimodal: [] };
  const off = api.togglePoolEntry(base, 'logic', 0, false);
  assert.deepEqual(off.logic, [
    { provider: 'a', model: 'm-a', enabled: false },
    { provider: 'b', model: 'm-b' },
  ], '取消勾选：该行 enabled=false、顺序不变');
  const back = api.togglePoolEntry(off, 'logic', 0, true);
  assert.deepEqual(back.logic, [
    { provider: 'a', model: 'm-a', enabled: true },
    { provider: 'b', model: 'm-b' },
  ], '重新勾选：enabled=true');
  assert.equal(api.togglePoolEntry(base, 'logic', 9, false), base, '越界索引原引用');
  assert.equal(api.togglePoolEntry(base, 'normal', 0, false), base, '空池原引用');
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
  // 空表＝全放行（与服务端 computeCandidates 同口径）：一个开关都没登记时所有 provider 视为可用。
  // 若不这样，预览页会显示「该类任务当前无可用 API」，而真实路由是全放行，两个结论相反。
  assert.equal(api.apiSwitchState([], 'anything', now), 'on', '空开关表→全部可用');
  assert.equal(api.apiSwitchState(null, 'anything', now), 'on', '开关表缺席→全部可用');
  assert.equal(api.apiSwitchState(undefined, 'anything', now), 'on', '开关表 undefined→全部可用');
});

/** 模型池面板 hook cells 索引（ModelPoolDialog hook 顺序；useLife 先 useState@0 再 useEffect@1，
 *  故 open 在 index 2，与一阶段 ApiPoolDialog 的 dialogCells 同理）。
 *  Preset 映射节新增 hook 追加在 dragOver(18) 之后：19-25（源文件同序，勿插队）。 */
function modelDialogCells() {
  return {
    life: 0, open: 2, loading: 3, error: 4, toast: 5, apiSwitches: 6, pools: 7,
    allowedSource: 8, allowedRevision: 9, syncHint: 10, busy: 11,
    addKind: 12, addProvider: 13, addModel: 14, switchProvider: 15, providers: 16,
    dragFrom: 17, dragOver: 18,
    presetMap: 19, presetLoaded: 20, presetDirty: 21, presetAddName: 22, presetAddKind: 23, presetNotice: 24, presetCandidates: 25,
    activeTab: 26, dirty: 27,
    // 焦点管理（B 席审查高危 #1/#2 修复）：useRef dialogRef(28)、useRef returnFocus(29)；keydown 监听依赖 [open, dirty] 每次重注册
    dialogRef: 28, returnFocus: 29,
  };
}
function renderModelDialog(harness, { open = true } = {}) {
  if (open === true) harness.cells[2] = { value: true };
  current = harness;
  harness.beginRender();
  return api.ModelPoolDialog();
}

test('模型池面板渲染：portal 独立浮层（mask＋dialog）；五选项卡栏；默认逻辑型页含池与添加行；切到总开关页显示开关表与 time input', () => {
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
  assert.equal(dialog.p.style.width, 'min(720px, 94vw)', '面板定宽');
  const tabTexts = texts(findNode(tree, (n) => n.p?.role === 'tablist')).join(' ');
  for (const label of ['逻辑型', '普通', '多模态', 'API 总开关', '生效预览']) {
    assert.match(tabTexts, new RegExp(label), `选项卡栏应含 ${label}`);
  }
  // 默认逻辑型页：池行（p1 可用）、添加 API 行；不含普通池的 p2
  const logicTexts = texts(tree).join(' ');
  assert.match(logicTexts, /逻辑型任务/, '默认页显示逻辑型池');
  assert.match(logicTexts, /p1 · m1/, '逻辑型池行');
  assert.match(logicTexts, /可用/, '可用徽标');
  assert.match(logicTexts, /添加 API/, '添加行');
  assert.equal(/p2 · m2/.test(logicTexts), false, '默认页不含普通池条目');
  // 切到普通页：p2 关闭 → 行尾徽标「已关闭」
  harness.cells[index.activeTab] = { value: 'normal' };
  const normalTree = renderModelDialog(harness);
  const normalTexts = texts(normalTree).join(' ');
  assert.match(normalTexts, /p2 · m2/, '普通页显示 p2');
  assert.match(normalTexts, /已关闭/, '关闭的 provider 在池行显示「已关闭」徽标（只读展示）');
  // 切到总开关页：开关行带两个 time input
  harness.cells[index.activeTab] = { value: 'switches' };
  const switchTree = renderModelDialog(harness);
  assert.match(texts(switchTree).join(' '), /API 总开关/);
  const rows = types(switchTree).filter((t) => t === 'input');
  assert.ok(rows.length >= 2, '总开关行带两个 time input');
});

test('模型池面板：打开时并行拉 modelPool.get＋allowedModels.get＋providers.list＋presetTaskMap.get＋presets.list 并初始化编辑态', async () => {
  const harness = createHookHarness();
  renderModelDialog(harness, { open: true }); // open 先置 true：拉取 effect 登记时捕获 open=true
  const effects = activeEffects(harness);
  assert.ok(effects.length >= 3, 'useLife＋订阅＋拉取 effect');
  const fetchBox = makeFetch({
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
  assert.deepEqual(fetchBox.calls.map((c) => c.method), ['modelPool.get', 'allowedModels.get', 'providers.list', 'presetTaskMap.get', 'presets.list', 'pool.list'], '打开拉六法（含生效预览用的 pool.list）');
  assert.deepEqual(fetchBox.calls[3].params, {}, 'presetTaskMap.get 无参数');
  assert.deepEqual(harness.cells[index.pools].value.normal, [{ provider: 'pA', model: 'mA' }], 'allowedModels 覆盖普通池');
  assert.equal(harness.cells[index.apiSwitches].value[0].enabled, true);
  assert.equal(harness.cells[index.allowedRevision].value, 3, '保留宿主 revision 供写回 expectedRevision');
  assert.equal(harness.cells[index.presetLoaded].value, true, 'presetTaskMap.get 成功 → presetLoaded');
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
    clickButton(tree, '保存');
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('模型池弹层：五选项卡结构（tablist＋tabpanel）；默认逻辑型页含池/添加/映射三节，不含总开关；映射节标题随选项卡变化', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.presetLoaded] = { value: true };
  const tree = renderModelDialog(harness);
  const tablist = findNode(tree, (n) => n.p?.role === 'tablist');
  assert.ok(tablist, '缺选项卡栏（role=tablist）');
  const tabs = tablist.c.filter((n) => n.p?.role === 'tab');
  assert.deepEqual(tabs.map((t) => texts(t).join('')), ['逻辑型', '普通', '多模态', 'API 总开关', '生效预览'], '五个选项卡顺序与文案');
  assert.deepEqual(tabs.map((t) => t.p['aria-selected']), [true, false, false, false, false], '默认选中逻辑型');
  assert.deepEqual(tabs.map((t) => t.p['data-tab']), ['logic', 'normal', 'multimodal', 'switches', 'preview'], '选项卡 id 顺序');
  const panel = findNode(tree, (n) => n.p?.role === 'tabpanel');
  assert.ok(panel, '缺 tabpanel');
  assert.equal(panel.p['data-tab'], 'logic');
  const cards = findAll(panel, (n) => typeof n.p?.['data-dsh-model-pool'] === 'string' && ['switches', 'pools', 'add', 'preset-map'].includes(n.p['data-dsh-model-pool']));
  assert.deepEqual(cards.map((n) => n.p['data-dsh-model-pool']), ['pools', 'add', 'preset-map'], '逻辑型页含池/添加/映射三节，不含总开关');
  const section = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preset-map');
  assert.equal(section.p.style.border, '1px solid rgba(127,127,127,0.28)', '沿用 S.card 内联样式');
  const heading = findNode(section, (n) => typeName(n.t) === 'h3');
  assert.equal(texts(heading).join(''), '哪些 agent 算逻辑型任务', '映射节标题随选项卡变化');
  const hint = findNode(section, (n) => n.p?.['data-dsh-model-pool'] === 'preset-map-hint');
  assert.ok(hint, '节标题下缺说明文字');
  assert.equal(hint.p.style.fontSize, '12px', '小字说明');
  assert.ok(findNode(section, (n) => n.p?.['data-dsh-model-pool'] === 'preset-map-empty'), '加载成功且无行 → 空态');
  assert.equal(findNode(section, (n) => n.p?.['data-dsh-model-pool'] === 'preset-map-unloaded'), undefined, '已加载不显示未加载提示');
  const input = findNode(section, (n) => n.p?.['data-dsh-model-pool'] === 'preset-name-input');
  assert.ok(input, '缺 preset 名输入框');
  assert.equal(input.p.type, 'text');
  assert.equal(input.p['aria-label'], 'agentPreset 名');
  const pickerOff = findNode(section, (n) => n.p?.['data-dsh-model-pool'] === 'preset-picker');
  assert.match(texts(pickerOff).join(''), /宿主未提供候选列表/, 'presets.list 不可用时下拉只含提示项');
  assert.equal(pickerOff.c.filter((n) => typeName(n.t) === 'option').length, 1, '无候选时只有占位项');
  assert.equal(findNode(section, (n) => n.p?.['data-dsh-model-pool'] === 'preset-add-kind'), undefined, '不再有默认类型下拉（类型由当前选项卡决定）');
  const addButton = findNode(section, (n) => typeName(n.t) === 'Button' && texts(n).join('') === '添加映射');
  assert.ok(addButton, '缺「添加映射」按钮');
  assert.equal(addButton.p.disabled, false, '空名不靠禁用拦截，由点击后就地提示拒绝');
});

test('Preset 映射节：打开弹层拉 presetTaskMap.get＋presets.list 回填各行；三选一 aria-checked 反映类型；候选下拉列全部已注册 preset 并标注已映射', async () => {
  const harness = createHookHarness();
  renderModelDialog(harness, { open: true });
  const box = makeFetchRaw({
    'modelPool.get': { ok: true, data: { apiSwitches: [], pools: { logic: [], normal: [], multimodal: [] } } },
    'allowedModels.get': { ok: true, data: { source: 'none', enabled: false, allowedModels: [] } },
    'providers.list': { ok: true, data: [] },
    'presetTaskMap.get': { ok: true, data: { map: { reviewer: 'logic', ' writer ': 'logic', broken: 'nope', '': 'logic' }, taskKinds: ['logic', 'normal', 'multimodal'] } },
    'presets.list': { ok: true, data: { source: 'host', presets: ['reviewer', 'builder', 'builder', ' '] } },
    'pool.list': { ok: true, data: [] },
  });
  await runEffects(harness, box);
  assert.deepEqual(box.calls.map((c) => c.method), ['modelPool.get', 'allowedModels.get', 'providers.list', 'presetTaskMap.get', 'presets.list', 'pool.list'], '打开拉六法');
  const index = modelDialogCells();
  assert.deepEqual(harness.cells[index.presetMap].value, { reviewer: 'logic', writer: 'logic' }, '回填并归一（键 trim；非法值/空键剔除）');
  assert.equal(harness.cells[index.presetLoaded].value, true);
  assert.deepEqual(harness.cells[index.presetCandidates].value, { source: 'host', list: ['reviewer', 'builder'] }, '候选 trim/去空/去重');
  const tree = renderModelDialog(harness);
  const rows = findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preset-row');
  assert.deepEqual(rows.map((r) => r.p['data-preset']), ['reviewer', 'writer'], '一行一条映射');
  assert.equal(texts(rows[0].c[0]).join(''), 'reviewer', '左边显示 agentPreset 名');
  const group = findNode(rows[0], (n) => n.p?.role === 'radiogroup');
  assert.equal(group.p['aria-label'], 'reviewer 任务类型');
  assert.deepEqual(group.c.map((b) => ({ label: texts(b).join(''), checked: b.p['aria-checked'], role: b.p.role })), [
    { label: '逻辑型', checked: true, role: 'radio' },
    { label: '普通', checked: false, role: 'radio' },
    { label: '多模态', checked: false, role: 'radio' },
  ], 'reviewer＝逻辑型：三个带 aria 的按钮，选中者 aria-checked');
  const group2 = findNode(rows[1], (n) => n.p?.role === 'radiogroup');
  assert.deepEqual(group2.c.map((b) => b.p['aria-checked']), [true, false, false], 'writer＝逻辑型');
  assert.ok(findNode(rows[0], (n) => typeName(n.t) === 'button' && n.p?.['aria-label'] === '删除 reviewer 的映射'), '每行带删除按钮（aria-label）');
  const input = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preset-name-input');
  const picker = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preset-picker');
  assert.ok(picker, 'source=host → 有候选下拉');
  const opts = picker.c.filter((n) => typeName(n.t) === 'option');
  assert.deepEqual(opts.map((o) => o.p.value), ['', 'reviewer', 'builder'], '候选列全部已注册 preset（含已映射的，首项为占位）');
  assert.deepEqual(opts.slice(1).map((o) => o.p.disabled === true), [true, false], '已映射的 reviewer 禁选、未映射的 builder 可选');
  assert.match(texts(opts[1]).join(''), /reviewer（已归逻辑型）/, '已映射项标注归属类型');
});

test('Preset 映射节：添加——空名与重复名被拒并就地 role=alert 提示（map 不变、不算改动）；合法名 trim 后入表、提示与输入清空', () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.presetLoaded] = { value: true };
  harness.cells[index.presetMap] = { value: { reviewer: 'logic' } };
  harness.cells[index.presetAddName] = { value: '   ' };
  let tree = renderModelDialog(harness);
  clickButton(tree, '添加映射');
  tree = renderModelDialog(harness);
  let notice = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preset-map-notice');
  assert.ok(notice, '空名 → 就地提示');
  assert.equal(notice.p.role, 'alert');
  assert.match(texts(notice).join(''), /不能为空/);
  assert.deepEqual(harness.cells[index.presetMap].value, { reviewer: 'logic' }, '空名拒绝：map 不变');
  // 重复名（带首尾空白也应识别为重复）
  harness.cells[index.presetAddName] = { value: '  reviewer  ' };
  tree = renderModelDialog(harness);
  clickButton(tree, '添加映射');
  tree = renderModelDialog(harness);
  notice = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preset-map-notice');
  assert.match(texts(notice).join(''), /「reviewer」已在映射中/, '重复名提示');
  assert.deepEqual(harness.cells[index.presetMap].value, { reviewer: 'logic' }, '重复拒绝：map 不变');
  assert.equal(harness.cells[index.presetDirty].value, false, '被拒的添加不算改动');
  // 合法名：trim 后入表，类型取当前选项卡（逻辑型）
  harness.cells[index.presetAddName] = { value: ' builder ' };
  tree = renderModelDialog(harness);
  clickButton(tree, '添加映射');
  assert.deepEqual(harness.cells[index.presetMap].value, { reviewer: 'logic', builder: 'logic' }, 'trim 后入表，类型＝当前选项卡');
  assert.equal(harness.cells[index.presetDirty].value, true, '添加算改动');
  assert.equal(harness.cells[index.presetAddName].value, '', '输入框清空');
  tree = renderModelDialog(harness);
  assert.equal(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preset-map-notice'), undefined, '提示清空');
  assert.deepEqual(findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preset-row').map((r) => r.p['data-preset']), ['reviewer', 'builder'], '新行追加在末尾');
});

test('Preset 映射节：三选一变更后保存 → 并行调用 presetTaskMap.set 且参数形状 { map } 正确；未加载且未改动时保存不发 set（防空表覆盖）', async () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.presetLoaded] = { value: true };
  harness.cells[index.presetMap] = { value: { reviewer: 'logic', writer: 'logic' } };
  let tree = renderModelDialog(harness);
  const rows = findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preset-row');
  const multimodalRadio = findNode(rows[1], (n) => n.p?.role === 'radio' && n.p['data-kind'] === 'multimodal');
  multimodalRadio.p.onClick();
  assert.deepEqual(harness.cells[index.presetMap].value, { reviewer: 'logic', writer: 'multimodal' }, '点选即变');
  assert.equal(harness.cells[index.presetDirty].value, true);
  tree = renderModelDialog(harness);
  const group = findNode(findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preset-row')[0], (n) => n.p?.role === 'radiogroup');
  assert.deepEqual(group.c.map((b) => b.p['aria-checked']), [true, false, false], '改到别的类型后离开当前选项卡；reviewer 仍在逻辑型');
  const box = makeFetchRaw({
    'modelPool.set': { ok: true, data: { saved: true, updatedAt: 123 } },
    'allowedModels.set': { ok: true, data: { written: false, message: '宿主 settings 服务不可用（仅本插件存储）' } },
    'presetTaskMap.set': { ok: true, data: { saved: true, map: { reviewer: 'logic', writer: 'multimodal' } } },
  });
  await clickSave(tree, box);
  assert.deepEqual(box.calls.map((c) => c.method), ['modelPool.set', 'allowedModels.set', 'presetTaskMap.set'], '保存三法并行');
  assert.deepEqual(box.calls[2].params, { map: { reviewer: 'logic', writer: 'multimodal' } }, 'set 参数形状 { map: { <preset>: kind } }');
  assert.equal(box.calls[2].init.body, '{"method":"presetTaskMap.set","params":{"map":{"reviewer":"logic","writer":"multimodal"}}}', '线上字节形态');
  assert.equal(box.calls[2].url, '/api/api-master/api');
  tree = renderModelDialog(harness);
  const toast = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'toast');
  assert.match(texts(toast).join(' '), /Preset 任务类型映射已保存/, 'toast 带映射已保存');
  assert.equal(harness.cells[index.presetDirty].value, false, '保存成功后 dirty 复位');
  // 对照：未加载且未改动 → 不发 presetTaskMap.set（避免用空表覆盖服务端映射）
  const harness2 = createHookHarness();
  const index2 = modelDialogCells();
  harness2.cells[index2.open] = { value: true };
  current = harness2;
  harness2.beginRender();
  const tree2 = api.ModelPoolDialog();
  const box2 = makeFetchRaw({
    'modelPool.set': { ok: true, data: { saved: true, updatedAt: 1 } },
    'allowedModels.set': { ok: true, data: { written: true } },
    'presetTaskMap.set': { ok: true, data: { saved: true, map: {} } },
  });
  await clickSave(tree2, box2);
  assert.equal(box2.calls.map((c) => c.method).join(','), 'modelPool.set,allowedModels.set', '未加载且未改动 → 不发 set');
  assert.equal(findNode(renderModelDialog(harness2), (n) => n.p?.['data-dsh-model-pool'] === 'toast') !== undefined, true, '模型池保存照常 toast');
  await new Promise((resolve) => setTimeout(resolve, 7100)); // 等 toast 定时器，避免悬挂
});

test('Preset 映射节：删除一行后保存，presetTaskMap.set 的 map 不含该键且其余键保留', async () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.presetLoaded] = { value: true };
  harness.cells[index.presetMap] = { value: { a: 'logic', b: 'logic', c: 'logic' } };
  let tree = renderModelDialog(harness);
  const rows = findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preset-row');
  const deleteB = findNode(rows[1], (n) => typeName(n.t) === 'button' && n.p?.['aria-label'] === '删除 b 的映射');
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
  assert.match(alertText, /Preset 任务类型映射未保存/, '点明是映射未保存');
  assert.match(alertText, /invalid preset task map/, '带服务端错误原文');
  assert.equal(findNode(after, (n) => n.p?.['data-dsh-model-pool'] === 'toast'), undefined, '不得静默报已保存');
  assert.equal(harness.cells[index.busy].value, false, 'busy 复位');
});

test('Preset 映射节：presetTaskMap.get 失败 → 弹层 alert 显示加载错误＋节内「未加载」提示，presetLoaded=false；此时未改动直接保存不发 set', async () => {
  const harness = createHookHarness();
  renderModelDialog(harness, { open: true });
  const box = makeFetchRaw({
    'modelPool.get': { ok: true, data: { apiSwitches: [], pools: { logic: [], normal: [], multimodal: [] } } },
    'allowedModels.get': { ok: true, data: { source: 'none', enabled: false, allowedModels: [] } },
    'providers.list': { ok: true, data: [] },
    'presetTaskMap.get': { ok: false, error: 'preset task map store unavailable' },
    'presets.list': { ok: true, data: { source: 'unavailable', presets: [] } },
  });
  await runEffects(harness, box);
  const index = modelDialogCells();
  assert.equal(harness.cells[index.presetLoaded].value, false, '加载失败 → presetLoaded=false');
  assert.deepEqual(harness.cells[index.presetMap].value, {}, '编辑态为空表');
  let tree = renderModelDialog(harness);
  const alert = findNode(tree, (n) => n.p?.role === 'alert');
  assert.match(texts(alert).join(' '), /Preset 任务类型映射加载失败：preset task map store unavailable/, '加载错误不静默');
  assert.ok(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preset-map-unloaded'), '节内「未加载」提示');
  assert.equal(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preset-map-empty'), undefined, '未加载不冒充空态');
  const save = makeFetchRaw({
    'modelPool.set': { ok: true, data: { saved: true, updatedAt: 1 } },
    'allowedModels.set': { ok: true, data: { written: true } },
    'presetTaskMap.set': { ok: true, data: { saved: true, map: {} } },
  });
  await clickSave(tree, save);
  assert.equal(save.calls.some((c) => c.method === 'presetTaskMap.set'), false, '加载失败且未改动 → 不发 set（不用空表覆盖服务端）');
  // 加载失败但用户添加了一行 → 拒存映射并明示原因（2026-12-02 语义审查 C#4：此时保存会以「空表＋新增」
  // 覆盖服务端全量映射），但模型池与普通池照常保存，错误提示讲清出路（重开面板待加载成功后再改映射）。
  harness.cells[index.presetAddName] = { value: 'builder' };
  tree = renderModelDialog(harness);
  clickButton(tree, '添加映射');
  const save2 = makeFetchRaw({
    'modelPool.set': { ok: true, data: { saved: true, updatedAt: 2 } },
    'allowedModels.set': { ok: true, data: { written: true } },
    'presetTaskMap.set': { ok: true, data: { saved: true, map: { builder: 'logic' } } },
  });
  await clickSave(renderModelDialog(harness), save2);
  const setCall = save2.calls.find((c) => c.method === 'presetTaskMap.set');
  assert.equal(setCall, undefined, 'get 失败＋用户改过 → 不发 set（拒存映射防覆盖）');
  assert.ok(save2.calls.some((c) => c.method === 'modelPool.set'), '模型池照常保存');
  const errNode = findNode(renderModelDialog(harness), (n) => n.p?.role === 'alert' && /覆盖服务端全量映射/.test(texts(n).join('')));
  assert.ok(errNode, '拒存时有 alert 提示');
  assert.match(texts(errNode).join(''), /覆盖服务端全量映射/, '提示讲清为什么拒存');
  await new Promise((resolve) => setTimeout(resolve, 7100)); // 等 toast 定时器，避免悬挂
});

test('Preset 映射纯函数：addPresetMapping/setPresetMappingKind/removePresetMapping/buildPresetTaskMapPayload/initPresetCandidates 边界', () => {
  assert.deepEqual(api.PRESET_KIND_LABELS, { logic: '逻辑型', normal: '普通', multimodal: '多模态' });
  assert.deepEqual(api.addPresetMapping({}, 'x', 'logic'), { ok: true, map: { x: 'logic' } });
  assert.equal(api.addPresetMapping({}, '', 'logic').ok, false);
  assert.equal(api.addPresetMapping({}, '   ', 'logic').ok, false, '全空白＝空名');
  assert.equal(api.addPresetMapping({ x: 'logic' }, ' x ', 'normal').ok, false, 'trim 后重复');
  assert.equal(api.addPresetMapping({}, 'x', 'bogus').ok, false, '非法类型拒绝');
  assert.equal(api.addPresetMapping(null, 'x', 'logic').map.x, 'logic', 'null map 视作空表');
  const base = { a: 'logic', b: 'normal' };
  assert.equal(api.setPresetMappingKind(base, 'a', 'logic'), base, '值未变原引用');
  assert.equal(api.setPresetMappingKind(base, 'zzz', 'logic'), base, '不存在的键原引用');
  assert.equal(api.setPresetMappingKind(base, 'a', 'bogus'), base, '非法类型原引用');
  assert.deepEqual(api.setPresetMappingKind(base, 'a', 'multimodal'), { a: 'multimodal', b: 'normal' });
  assert.equal(api.removePresetMapping(base, 'zzz'), base, '删不存在的键原引用');
  assert.deepEqual(api.removePresetMapping(base, 'a'), { b: 'normal' });
  assert.deepEqual(api.buildPresetTaskMapPayload({ ' p ': 'logic', '': 'normal', q: 'nope', r: 'multimodal' }), { map: { p: 'logic', r: 'multimodal' } }, 'payload 只含合法键值、键 trim');
  assert.deepEqual(api.buildPresetTaskMapPayload(null), { map: {} });
  assert.deepEqual(api.initPresetTaskMap(null), {});
  assert.deepEqual(api.initPresetTaskMap({ map: { a: 'logic', b: 'x' } }), { a: 'logic' });
  assert.deepEqual(api.initPresetCandidates({ source: 'host', presets: ['a', ' a ', '', 'b'] }), { source: 'host', list: ['a', 'b'] });
  assert.deepEqual(api.initPresetCandidates({ source: 'unavailable', presets: [] }), { source: 'unavailable', list: [] });
  assert.deepEqual(api.initPresetCandidates(null), { source: 'unavailable', list: [] });
  assert.deepEqual(api.initPresetCandidates({ source: 'host', presets: 'not-array' }), { source: 'unavailable', list: [] }, 'presets 非数组 → 不可用');
});

test('生效预览：空开关表→全部可用（与服务端 computeCandidates 同口径）；关闭项与未登记项从预览消失；空池出告警', () => {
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
  assert.match(texts(emptyAlert).join(''), /无可用 API/);
  assert.equal(findAll(cards[2], (n) => n.p?.['data-dsh-model-pool'] === 'preview-row').length, 1, '空表→多模态一条可用');
  // 乙态：表非空且 p2 关闭、p3 未登记 → 逻辑型只剩 p1、多模态归零
  harness.cells[index.apiSwitches] = { value: [
    { provider: 'p1', enabled: true, window: null },
    { provider: 'p2', enabled: false, window: null },
  ] };
  tree = renderModelDialog(harness);
  cards = findAll(tree, (n) => n.p?.['data-dsh-model-pool'] === 'preview-card');
  const logicRows = findAll(cards[0], (n) => n.p?.['data-dsh-model-pool'] === 'preview-row');
  assert.equal(logicRows.length, 1, '关闭的 p2 从预览消失');
  assert.match(texts(logicRows[0]).join(' '), /p1/, '保留的可用项是 p1');
  assert.equal(findAll(cards[2], (n) => n.p?.['data-dsh-model-pool'] === 'preview-row').length, 0, '表非空时未登记的 p3 不可用');
  assert.ok(findNode(cards[2], (n) => n.p?.['data-dsh-model-pool'] === 'preview-empty'), '多模态归零→告警');
});

test('易用性：改动后底部出现未保存提示；有脏改动时取消需确认；保存成功后 dirty 复位', async () => {
  const harness = createHookHarness();
  const index = modelDialogCells();
  harness.cells[index.presetLoaded] = { value: true };
  harness.cells[index.providers] = { value: [{ id: 'p1', name: 'P One' }] };
  harness.cells[index.addProvider] = { value: 'p1' };
  harness.cells[index.addModel] = { value: 'm1' };
  harness.cells[index.dirty] = { value: false };
  harness.cells[index.dirty] = { value: false };
  let tree = renderModelDialog(harness);
  assert.equal(findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'dirty-hint').p.children, '', '无改动时底部不显示提示');
  const originalWindow = globalThis.window;
  try {
    clickButton(tree, '加入列表末尾');
    assert.equal(harness.cells[index.dirty].value, true, '添加 API 后置脏');
    tree = renderModelDialog(harness);
    const hint = findNode(tree, (n) => n.p?.['data-dsh-model-pool'] === 'dirty-hint');
    assert.equal(hint.p.children, '有未保存的改动', '底部提示可见');
    assert.equal(hint.p.role, 'status', '提示为 role=status');
    // 有脏改动时点取消 → 触发确认；用户取消 → 弹层不关
    globalThis.window = { confirm: () => false };
    clickButton(tree, '取消');
    assert.equal(harness.cells[index.open].value, true, '确认被拒 → 不关闭');
    // 用户确认 → 关闭
    globalThis.window = { confirm: () => true };
    clickButton(tree, '取消');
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

/* ---------- 焦点管理（B 席审查高危 #1/#2/#3 修复，2026-12-02） ---------- */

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

/* ---------- 会话池继承链（用户裁决 2026-12-02：全局普通池 → 主对话 → 团队席 → 任务席） ---------- */

test('继承链：useSystem=true 时主对话列勾选镜像全局普通池；团队席镜像主对话；任务席镜像团队席', () => {
  const harness = createHookHarness();
  const index = dialogCells(harness);
  harness.cells[index.useSystem] = { value: true };
  harness.cells[index.configureTeam] = { value: false };
  harness.cells[index.configureTask] = { value: false };
  harness.cells[index.rows] = { value: [
    { name: 'a', label: 'A', main: false, team: false, task: false, stale: false },
    { name: 'b', label: 'B', main: true, team: false, task: false, stale: false },
  ] };
  harness.cells[index.globalNormal] = { value: ['a'] }; // 全局普通池只含 a
  const tree = renderDialogOnce(harness, 'session-abcd1234');
  const body = findNode(tree, (n) => n.p?.['data-dsh-api-master'] === 'body');
  const checks = findAll(body, (n) => typeName(n.t) === 'Checkbox' && typeof n.p?.title === 'string' && n.p.title !== '');
  // 每行 3 个勾选框，顺序 main/team/task
  assert.deepEqual(checks.slice(0, 3).map((c) => c.p.checked), [true, true, true], 'a 在全局普通池：三列全勾（继承链逐级传递）');
  assert.deepEqual(checks.slice(3, 6).map((c) => c.p.checked), [false, false, false], 'b 不在全局普通池：主对话不勾，团队/任务席跟着不勾（忽略行内残留的 main=true）');
  assert.match(checks[0].p.title, /继承全局普通池/, '主对话勾选框 title 标注继承来源');
});

test('继承链：configureTeam=true 时团队席取行内值（不再镜像主对话）；任务席仍继承团队席有效值', () => {
  const harness = createHookHarness();
  const index = dialogCells(harness);
  harness.cells[index.useSystem] = { value: false };
  harness.cells[index.configureTeam] = { value: true };
  harness.cells[index.configureTask] = { value: false };
  harness.cells[index.rows] = { value: [
    { name: 'a', label: 'A', main: true, team: false, task: false, stale: false },
    { name: 'b', label: 'B', main: false, team: true, task: false, stale: false },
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
    { name: 'a', label: 'A', main: false, team: false, task: false, stale: false },
    { name: 'b', label: 'B', main: false, team: false, task: false, stale: false },
  ] };
  harness.cells[index.globalNormal] = { value: ['a'] };
  const tree = renderDialogOnce(harness, 'session-abcd1234');
  const body = findNode(tree, (n) => n.p?.['data-dsh-api-master'] === 'body');
  const checks = findAll(body, (n) => typeName(n.t) === 'Checkbox' && typeof n.p?.title === 'string' && n.p.title !== '');
  // 改 b 的任务席（第 6 个勾选框，index 5）
  checks[5].p.onChange(true);
  const rows = harness.cells[index.rows].value;
  assert.equal(harness.cells[index.useSystem].value, false, '改动后 useSystem 解锁');
  assert.deepEqual(rows[0], { name: 'a', label: 'A', main: true, team: true, task: true, stale: false }, 'a：镜像态固化（原来三列全继承）');
  assert.deepEqual(rows[1], { name: 'b', label: 'B', main: false, team: false, task: true, stale: false }, 'b：镜像态固化后再改任务席');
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
