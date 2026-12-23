/**
 * tests/adapter/preset-fallback-kind.test.mjs — 类型兜底 × 预设兜底：角色与类型不脱钩（2026-12-24）
 *
 * 问题：预设兜底把子代理/队友的预设换成在册的缺省预设（standard）后，类型判定的身份键从原预设名变成
 * `standard`，`resolveTaskKindOf` 得 normal/default——原角色（如 expert-team-reviewer → logic）的映射丢了。
 * 修法（docs/RESTORE_FALLBACK_PRESET_DESIGN.md 2.3 节，选项 C 创建头）：会话创建头 header.agentPreset 不随
 * 切换变；身份对象带 presetAtCreation＝创建头预设名，注册表事实带 creationUnregistered＝创建头预设在册否；
 * 子代理/队友「创建头预设非空且 ≠ 当前预设 且 创建头预设查无」时，类型判定改用创建头原预设名并按查无处理
 * → 用户给原预设的映射仍优先（map），否则逻辑型 unknown-fallback。主对话不兜底；手选与 payload 标记不动。
 *
 * 本文件覆盖：queuePlanOf 直调（①②③④⑤⑥⑦ 及 payload 标记边界）、presetRegistryFacts 纯函数（⑧）、
 * resolveIdentity/identityOfSession 身份携带欠字段（⑨）、intercept 端到端行为级（子代理被兜底换预设后
 * 请求落到逻辑型池 gamma、观测行 logic/unknown-fallback）。
 *
 * 隔离：与 api-pool.test.mjs 同法——家目录重定向到临时目录、DSH_PROFILE 假 profile、状态三件指临时目录，
 * 必须在动态 import 之前设置（hook-core 的状态件路径是模块加载期求值）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ISOL_HOME = fs.mkdtempSync(path.join(os.tmpdir(), `preset-fallback-home-${process.pid}-`));
process.env.USERPROFILE = ISOL_HOME;
process.env.HOME = ISOL_HOME;
delete process.env.API_MASTER_DISABLE;
delete process.env.LLM_PRE_SEND_DISABLE;
const PROFILE_NAME = 'llmpresend-preset-fallback-test';
const PROFILE_DIR = path.join(os.homedir(), '.dsh', 'profiles', PROFILE_NAME);
if (process.env.DSH_HOME) delete process.env.DSH_HOME;
process.env.DSH_PROFILE = PROFILE_NAME;
fs.mkdirSync(PROFILE_DIR, { recursive: true });
fs.writeFileSync(path.join(PROFILE_DIR, 'cordis.patch.yml'), [
  '- id: agent-default-model',
  '  config:',
  '    provider: zai-coding-cn',
  '    model: glm-5.3',
  '- id: subagent-model-selection-settings',
  '  name: "@deepseek-ai/dsh-tool-subagent/model-selection-settings"',
  '  config:',
  '    enabled: true',
  '    allowedModels:',
  '      - provider: alpha',
  '        model: m1',
  '      - provider: beta',
  '        model: m2',
  '',
].join('\n'), 'utf8');
const TMP_BASE = fs.mkdtempSync(path.join(os.tmpdir(), `preset-fallback-test-${process.pid}-`));
process.env.API_MASTER_STATE_FILE = path.join(TMP_BASE, 'state.json');
process.env.API_MASTER_REGISTRY_FILE = path.join(TMP_BASE, 'registry.json');
process.env.API_MASTER_LIMITS_FILE = path.join(TMP_BASE, 'limits.json');
const LEDGER_TMP = path.join(TMP_BASE, 'ledger.jsonl');

const api = await import('../../lib/adapter/api-pool.mjs');
const h = await import('../../lib/adapter/hook-core.mjs');

const POOLS = {
  logic: [{ provider: 'gamma', model: 'g1' }],
  normal: [{ provider: 'alpha', model: 'm1' }, { provider: 'beta', model: 'm2' }],
  multimodal: [{ provider: 'gamma', model: 'g1' }],
};
/** 注入池 reader（每例可改 presetTaskMap / seatRole / pools）。 */
function useReader({ map = {}, seatRoles = {}, pools = POOLS } = {}) {
  api.setPoolReader({
    sessionAllowSet: () => null,
    modelPool: () => ({ apiSwitches: [], pools }),
    presetTaskMap: () => map,
    nowMinute: () => 600,
    seatRole: (sid) => (Object.hasOwn(seatRoles, sid) ? seatRoles[sid] : null),
  });
}
/** 纯文本 payload。 */
const textPayload = (sessionId, text = 'hi') => ({ sessionId, messages: [{ role: 'user', content: [{ type: 'text', text }] }] });
/** 带图 payload。 */
const imagePayload = (sessionId) => ({ sessionId, messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] }] });
/** 被兜底换过预设的会话身份（创建头 pkg/ghost，当前 standard）。 */
const switched = (kind, sessionId, extra = {}) => ({ kind, name: '', sessionId, depth: 1, agentPreset: 'standard', presetAtCreation: 'pkg/ghost', ...extra });
const rtEmpty = { ctx: { get: () => undefined } };

test.afterEach(() => {
  api.setPoolReader(null);
  h.clearIdentityObservations();
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
});
test.after(() => {
  api.setPoolReader(null);
  for (const d of [TMP_BASE, ISOL_HOME]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 清理失败不影响判定 */ } }
});

/* ---------- queuePlanOf 直调：类型判定 ---------- */

test('① 子代理被兜底换预设（创建头 pkg/ghost 查无、当前 standard 在册）→ 按原预设查无兜底：logic / unknown-fallback', () => {
  useReader();
  h.writeState({ mainApis: {} });
  const plan = h.queuePlanOf({ identity: switched('subagent', 'pf-sub-1'), isMainDialogue: false, payload: textPayload('pf-sub-1'), requestApi: { provider: 'alpha', model: 'm1' }, rt: rtEmpty, presetCreationUnregistered: true, presetUnregistered: false });
  assert.equal(plan.taskKind, 'logic', '类型＝逻辑型（不再掉 normal）');
  const obs = h.getIdentityObservation('pf-sub-1');
  assert.equal(obs.taskKind, 'logic');
  assert.equal(obs.taskKindSource, 'unknown-fallback', '来源 unknown-fallback');
  assert.equal(obs.identityKey, 'pkg/ghost', '判定键＝创建头原预设名');
  assert.equal(obs.agentPreset, 'standard', '观测行仍记当前预设 standard');
  // F3：观测行自动标识/来源与改判对齐（autoIdentityKey 也是创建头原预设名；autoSource 沿用既有值 'preset'，不新增枚举）
  assert.equal(obs.autoIdentityKey, 'pkg/ghost', 'F3：autoIdentityKey＝创建头原预设名（清覆盖/预设广播重算不会掉回 normal）');
  assert.equal(obs.autoSource, 'preset', 'F3：autoSource 沿用既有值 preset');
  assert.equal(obs.source, 'preset', '观测行 source 同为 preset（自动判定，非手选）');
});

test('② 队友（无角色名 name=""）同条件 → 同样 logic / unknown-fallback（F2 改口径：仅无角色名才走创建头预设）', () => {
  useReader();
  h.writeState({ mainApis: {} });
  const plan = h.queuePlanOf({ identity: switched('teammate', 'pf-mate-1', { name: '' }), isMainDialogue: false, payload: textPayload('pf-mate-1'), requestApi: { provider: 'alpha', model: 'm1' }, rt: rtEmpty, presetCreationUnregistered: true, presetUnregistered: false });
  assert.equal(plan.taskKind, 'logic');
  const obs = h.getIdentityObservation('pf-mate-1');
  assert.equal(obs.taskKindSource, 'unknown-fallback');
  assert.equal(obs.identityKey, 'pkg/ghost');
  assert.equal(obs.autoIdentityKey, 'pkg/ghost', 'F3：autoIdentityKey 对齐创建头原预设名');
  assert.equal(obs.autoSource, 'preset');
});

test('②b F2：队友有角色名 worker-1 + 用户映射 worker-1→multimodal + 被换预设（创建头 pkg/ghost 查无）→ 仍按角色名：multimodal / map、identityKey=worker-1（不被创建头预设覆盖）', () => {
  useReader({ map: { 'worker-1': 'multimodal' } });
  h.writeState({ mainApis: {} });
  const plan = h.queuePlanOf({ identity: switched('teammate', 'pf-mate-1b', { name: 'worker-1' }), isMainDialogue: false, payload: textPayload('pf-mate-1b'), requestApi: { provider: 'alpha', model: 'm1' }, rt: rtEmpty, presetCreationUnregistered: true, presetUnregistered: false });
  assert.equal(plan.taskKind, 'multimodal', '角色名用户映射照常生效（HEAD 行为）');
  const obs = h.getIdentityObservation('pf-mate-1b');
  assert.equal(obs.taskKindSource, 'map');
  assert.equal(obs.identityKey, 'worker-1', '身份键仍是角色名，不是 pkg/ghost');
  assert.equal(obs.autoIdentityKey, 'worker-1', 'autoIdentityKey 也是角色名');
  assert.equal(obs.autoSource, 'role-name');
  assert.equal(obs.agentPreset, 'standard', '当前预设照记');
});

test('②c F2：队友有角色名 worker-1、无映射 → 保持 HEAD 角色名判定结果 normal / default（identityKey=worker-1，不因换预设变 logic）', () => {
  useReader();
  h.writeState({ mainApis: {} });
  const plan = h.queuePlanOf({ identity: switched('teammate', 'pf-mate-1c', { name: 'worker-1' }), isMainDialogue: false, payload: textPayload('pf-mate-1c'), requestApi: { provider: 'alpha', model: 'm1' }, rt: rtEmpty, presetCreationUnregistered: true, presetUnregistered: false });
  assert.equal(plan.taskKind, 'normal', '有角色名 → 维持 HEAD：角色名未命中映射 → normal');
  const obs = h.getIdentityObservation('pf-mate-1c');
  assert.equal(obs.taskKindSource, 'default');
  assert.equal(obs.identityKey, 'worker-1');
  assert.equal(obs.autoIdentityKey, 'worker-1');
  assert.equal(obs.autoSource, 'role-name');
});

test('③ 主对话同条件 → 不兜底，仍 normal / default（键保持当前预设 standard）', () => {
  useReader();
  h.writeState({ mainApis: {} });
  const plan = h.queuePlanOf({ identity: switched('lead', 'pf-lead-1'), isMainDialogue: true, payload: textPayload('pf-lead-1'), requestApi: { provider: 'alpha', model: 'm1' }, rt: rtEmpty, presetCreationUnregistered: true, presetUnregistered: false });
  assert.equal(plan.taskKind, 'normal', '主对话不兜底');
  const obs = h.getIdentityObservation('pf-lead-1');
  assert.equal(obs.taskKindSource, 'default');
  assert.equal(obs.identityKey, 'standard');
});

test('④ 用户给原预设设了映射 → 映射优先于兜底：按 map 走（multimodal）', () => {
  useReader({ map: { 'pkg/ghost': 'multimodal' } });
  h.writeState({ mainApis: {} });
  const plan = h.queuePlanOf({ identity: switched('subagent', 'pf-sub-4'), isMainDialogue: false, payload: textPayload('pf-sub-4'), requestApi: { provider: 'alpha', model: 'm1' }, rt: rtEmpty, presetCreationUnregistered: true, presetUnregistered: false });
  assert.equal(plan.taskKind, 'multimodal', '用户映射（原预设名）生效');
  const obs = h.getIdentityObservation('pf-sub-4');
  assert.equal(obs.taskKindSource, 'map');
  assert.equal(obs.identityKey, 'pkg/ghost');
  assert.equal(obs.autoIdentityKey, 'pkg/ghost', 'F3：映射命中时 autoIdentityKey 同为创建头原预设名');
});

test('⑤ 席位手选覆盖最高优先 → 手选值生效，不被「按原预设兜底」覆盖', () => {
  useReader({ seatRoles: { 'pf-sub-5': { task: 'normal' } } });
  h.writeState({ mainApis: {} });
  const plan = h.queuePlanOf({ identity: switched('subagent', 'pf-sub-5'), isMainDialogue: false, payload: textPayload('pf-sub-5'), requestApi: { provider: 'alpha', model: 'm1' }, rt: rtEmpty, presetCreationUnregistered: true, presetUnregistered: false });
  assert.equal(plan.taskKind, 'normal', '手选 normal 压过本条兜底');
  const obs = h.getIdentityObservation('pf-sub-5');
  assert.equal(obs.identityKey, 'normal');
  assert.equal(obs.taskKindSource, 'canonical');
  assert.equal(obs.override, true);
});

test('⑥ presetAtCreation === agentPreset（没被换过）→ 行为不变：standard → normal / default', () => {
  useReader();
  h.writeState({ mainApis: {} });
  const plan = h.queuePlanOf({ identity: { kind: 'subagent', name: '', sessionId: 'pf-sub-6', depth: 1, agentPreset: 'standard', presetAtCreation: 'standard' }, isMainDialogue: false, payload: textPayload('pf-sub-6'), requestApi: { provider: 'alpha', model: 'm1' }, rt: rtEmpty, presetCreationUnregistered: true, presetUnregistered: false });
  assert.equal(plan.taskKind, 'normal');
  const obs = h.getIdentityObservation('pf-sub-6');
  assert.equal(obs.taskKindSource, 'default');
  assert.equal(obs.identityKey, 'standard');
});

test('⑦ 带图请求 → multimodal / image（请求级事实优先于兜底）', () => {
  useReader();
  h.writeState({ mainApis: {} });
  const plan = h.queuePlanOf({ identity: switched('subagent', 'pf-sub-7'), isMainDialogue: false, payload: imagePayload('pf-sub-7'), requestApi: { provider: 'alpha', model: 'm1' }, rt: rtEmpty, presetCreationUnregistered: true, presetUnregistered: false });
  assert.equal(plan.taskKind, 'multimodal');
  const obs = h.getIdentityObservation('pf-sub-7');
  assert.equal(obs.taskKindSource, 'image');
});

test('⑦b 边界（优先级口径）：payload 身份标记非空 → 本条不触发（payload 标记 > 角色名/preset 名），未声明原预设查无 → 按其标记走', () => {
  useReader();
  h.writeState({ mainApis: {} });
  const marked = { sessionId: 'pf-sub-7b', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'text', text: '[api-master:identity standard]' }] }] };
  const plan = h.queuePlanOf({ identity: switched('subagent', 'pf-sub-7b'), isMainDialogue: false, payload: marked, requestApi: { provider: 'alpha', model: 'm1' }, rt: rtEmpty, presetCreationUnregistered: true, presetUnregistered: false });
  assert.equal(plan.taskKind, 'normal', 'payload 标记在 → 行为与改动前逐字相同');
  const obs = h.getIdentityObservation('pf-sub-7b');
  assert.equal(obs.identityKey, 'standard');
  assert.equal(obs.taskKindSource, 'default');
  assert.equal(obs.source, 'payload-mark');
});

test('⑦c 边界：reqCtx.presetCreationUnregistered 未挂（手搓 reqCtx / 注册表查不了）→ 本条不触发，行为同改动前', () => {
  useReader();
  h.writeState({ mainApis: {} });
  const plan = h.queuePlanOf({ identity: switched('subagent', 'pf-sub-7c'), isMainDialogue: false, payload: textPayload('pf-sub-7c'), requestApi: { provider: 'alpha', model: 'm1' }, rt: rtEmpty, presetUnregistered: false });
  assert.equal(plan.taskKind, 'normal');
  assert.equal(h.getIdentityObservation('pf-sub-7c').taskKindSource, 'default');
});

/* ---------- presetRegistryFacts 纯函数 ---------- */

test('⑧ presetRegistryFacts：creationUnregistered＝创建头预设非空且不在 rows；缺省 presetAtCreation → false；当前预设空但创建头非空仍查表；可枚举形状不变', async () => {
  const roster = [{ id: 'standard', name: 'Standard' }, { id: 'expert-team', name: 'Expert Team' }, 'plain'];
  let listCalls = 0;
  const ctx = { get: (name) => (name === 'agentPresets' ? { list: async () => { listCalls += 1; return roster; } } : undefined) };
  // 创建头预设在册 → false
  const f1 = await api.presetRegistryFacts({ agentPreset: 'standard', presetAtCreation: 'expert-team' }, ctx);
  assert.equal(f1.creationUnregistered, false, '创建头预设在册 → false');
  assert.equal(f1.unregistered, false);
  assert.equal(f1.defaults?.['expert-team'], 'logic', '默认表照给（在册 expert-team → logic）');
  // 创建头预设查无（被兜底换过）→ true
  const f2 = await api.presetRegistryFacts({ agentPreset: 'standard', presetAtCreation: 'pkg/ghost' }, ctx);
  assert.equal(f2.creationUnregistered, true, '创建头预设查无 → true');
  assert.equal(f2.unregistered, false, '当前预设 standard 在册 → unregistered 仍 false（口径不变）');
  assert.deepEqual(Object.keys(f2), ['unregistered', 'defaults'], '可枚举形状仍是 { unregistered, defaults }（兼容旧调用方）');
  // 缺 presetAtCreation → false
  const f3 = await api.presetRegistryFacts({ agentPreset: 'standard' }, ctx);
  assert.equal(f3.creationUnregistered, false, '缺 presetAtCreation → false');
  assert.equal(Object.hasOwn(f3, 'presetAtCreation'), false);
  // 当前预设为空但创建头非空 → 仍查表算 creationUnregistered/defaults（早退条件＝两者都空）
  const before = listCalls;
  const f4 = await api.presetRegistryFacts({ agentPreset: '', presetAtCreation: 'pkg/ghost' }, ctx);
  assert.equal(listCalls, before + 1, '当前预设空、创建头非空 → 仍查注册表');
  assert.equal(f4.creationUnregistered, true);
  assert.equal(f4.unregistered, false, '当前预设空 → unregistered 恒 false（不误伤）');
  assert.equal(f4.defaults?.['expert-team'], 'logic', '默认表照给');
  // 两者都空 → 早退不查
  const before2 = listCalls;
  const f5 = await api.presetRegistryFacts({ agentPreset: '  ', presetAtCreation: '' }, ctx);
  assert.equal(listCalls, before2, '两者都空 → 不查');
  assert.equal(f5.creationUnregistered, false);
  assert.equal(f5.unregistered, false);
  assert.equal(f5.defaults, null);
  // 注册表不可用 → 不兜底（creationUnregistered 也 false）
  const f6 = await api.presetRegistryFacts({ agentPreset: 'standard', presetAtCreation: 'pkg/ghost' }, null);
  assert.equal(f6.creationUnregistered, false, '无 ctx 查不了 → 不当异常');
  assert.equal(f6.defaults, null);
  const f7 = await api.presetRegistryFacts({ agentPreset: 'standard', presetAtCreation: 'pkg/ghost' }, { get: () => ({ list: async () => { throw new Error('down'); } }) });
  assert.equal(f7.creationUnregistered, false, 'list 抛错 → 不当异常');
  // isPresetUnregistered 薄封装口径不变
  assert.equal(await api.isPresetUnregistered({ agentPreset: 'standard', presetAtCreation: 'pkg/ghost' }, ctx), false);
});

test('⑧b F1：creationUnregistered 把「在表但 broken」视同失效（健康判据与 retargetPresetToDefault 对齐 active-comm.mjs:1210-1215）；当前预设 unregistered 仍只判查无不动', async () => {
  const roster = [{ id: 'standard', name: 'Standard' }, { id: 'pkg/ghost', name: 'Ghost', broken: 'mount failed: no such plugin' }, 'plain'];
  const ctx = { get: (n) => (n === 'agentPresets' ? { list: async () => roster } : undefined) };
  // ① 创建头预设在表里但 broken → 失效
  const f1 = await api.presetRegistryFacts({ agentPreset: 'standard', presetAtCreation: 'pkg/ghost' }, ctx);
  assert.equal(f1.creationUnregistered, true, '创建头预设行在表但 broken → creationUnregistered=true');
  assert.equal(f1.unregistered, false, '当前预设 standard 健康 → unregistered=false');
  assert.equal(Object.keys(f1).length, 2, '可枚举形状不变（仍两键）');
  // ② broken:null 也是 broken !== undefined → 视同失效
  const ctxNull = { get: (n) => (n === 'agentPresets' ? { list: async () => [{ id: 'standard' }, { id: 'pkg/ghost', broken: null }] } : undefined) };
  const f2 = await api.presetRegistryFacts({ agentPreset: 'standard', presetAtCreation: 'pkg/ghost' }, ctxNull);
  assert.equal(f2.creationUnregistered, true, 'broken:null → broken !== undefined → 失效');
  // ③ 不误伤别的：创建头预设 healthy（standard），另有别的行 broken → creationUnregistered=false
  const f3 = await api.presetRegistryFacts({ agentPreset: 'pkg/ghost', presetAtCreation: 'standard' }, ctx);
  assert.equal(f3.creationUnregistered, false, '创建头预设 standard 健康（别的行 broken 不影响它）');
  assert.equal(f3.unregistered, false, '当前预设 pkg/ghost 在 ids 里 → unregistered 仍 false（既有口径只判查无，不含 broken，另案）');
  // ④ 字符串行视为健康；别的 broken 行不影响
  const f4 = await api.presetRegistryFacts({ agentPreset: 'standard', presetAtCreation: 'plain' }, ctx);
  assert.equal(f4.creationUnregistered, false, '字符串行 plain 视为健康（typeof row === "string"）');
  // ⑤ 当前预设也是 broken 行且创建头预设也是 broken 行 → creationUnregistered=true、unregistered 仍 false（不动）
  const f5 = await api.presetRegistryFacts({ agentPreset: 'pkg/ghost', presetAtCreation: 'pkg/ghost' }, ctx);
  assert.equal(f5.creationUnregistered, true);
  assert.equal(f5.unregistered, false, '当前预设 broken 仍不计入 unregistered（既有语义未动）');
  // ⑥ 两者同名 healthy 行 → false（回到常态）
  const f6 = await api.presetRegistryFacts({ agentPreset: 'expert-team', presetAtCreation: 'expert-team' }, { get: (n) => (n === 'agentPresets' ? { list: async () => [{ id: 'expert-team', name: 'Expert Team' }] } : undefined) });
  assert.equal(f6.creationUnregistered, false, '同名 healthy 行 → false');
});

test('⑧c F1：创建头预设「在表但 broken」→ 队列按原预设判 logic / unknown-fallback（与查无同路）', () => {
  useReader();
  h.writeState({ mainApis: {} });
  const plan = h.queuePlanOf({ identity: switched('subagent', 'pf-sub-broken'), isMainDialogue: false, payload: textPayload('pf-sub-broken'), requestApi: { provider: 'alpha', model: 'm1' }, rt: rtEmpty, presetCreationUnregistered: true, presetUnregistered: false });
  assert.equal(plan.taskKind, 'logic', '类型＝逻辑型');
  const obs = h.getIdentityObservation('pf-sub-broken');
  assert.equal(obs.taskKindSource, 'unknown-fallback');
  assert.equal(obs.identityKey, 'pkg/ghost');
  assert.equal(obs.autoIdentityKey, 'pkg/ghost');
});

/* ---------- resolveIdentity / identityOfSession 携带 presetAtCreation ---------- */

test('⑨ resolveIdentity 与 identityOfSession：presetAtCreation＝创建头原预设（pkg/ghost）、agentPreset＝注册表投影当前预设（standard）；注册表缺席回落创建头', () => {
  const sid = 'pf-sess-9';
  const entry = { id: sid, header: { id: sid, origin: 'subagent', delegationDepth: 1, agentPreset: 'pkg/ghost' } };
  const registry = { presetForSession: (s) => (s?.id === sid ? 'standard' : null), list: async () => [{ id: 'standard' }] };
  const rt = { ctx: { get: (n) => (n === 'sessions' ? { list: () => [entry] } : n === 'agentPresets' ? registry : undefined) } };
  const id = h.resolveIdentity({ sessionId: sid }, rt);
  assert.equal(id.kind, 'subagent');
  assert.equal(id.agentPreset, 'standard', 'agentPreset＝当前预设（投影）');
  assert.equal(id.presetAtCreation, 'pkg/ghost', 'presetAtCreation＝创建头原预设');
  assert.equal(Object.keys(id).includes('presetAtCreation'), false, '非枚举自有属性：identity 对外可枚举形状不变');
  const viaIo = h.identityOfSession(sid, { sessions: { list: () => [entry] }, agentPresets: registry });
  assert.equal(viaIo.agentPreset, 'standard');
  assert.equal(viaIo.presetAtCreation, 'pkg/ghost', 'identityOfSession 同源带出创建头预设');
  // 注册表缺席 → agentPreset 回落创建头（两者相等）
  const rtNoReg = { ctx: { get: (n) => (n === 'sessions' ? { list: () => [entry] } : undefined) } };
  const id2 = h.resolveIdentity({ sessionId: sid }, rtNoReg);
  assert.equal(id2.agentPreset, 'pkg/ghost');
  assert.equal(id2.presetAtCreation, 'pkg/ghost');
  // 四类身份分支都带 presetAtCreation（lead / teammate / subagent / 普通 lead）
  const entries = [
    [{ id: 'e1', header: { id: 'e1', agentPreset: 'reviewer' }, agent: { id: 'e1' } }, { 'e1': { role: 'lead', name: 'lead' } }, 'lead'],
    [{ id: 'e2', header: { id: 'e2', agentPreset: 'reviewer' }, agent: { id: 'e2' } }, { 'e2': { role: 'teammate', name: 'worker-1' } }, 'teammate'],
    [{ id: 'e3', header: { id: 'e3', origin: 'subagent', agentPreset: 'reviewer' } }, {}, 'subagent'],
    [{ id: 'e4', header: { id: 'e4', agentPreset: 'reviewer' } }, {}, 'lead'],
  ];
  for (const [e, teams, kind] of entries) {
    const rtX = { ctx: { get: (n) => (n === 'sessions' ? { list: () => [e] } : n === 'agents' ? { get: (x) => e.agent } : n === 'agentTeams' ? { tryMembership: (a) => teams[a?.id] } : undefined) } };
    const ident = h.resolveIdentity({ sessionId: e.id }, rtX);
    assert.equal(ident.kind, kind, `${e.id}：类别 ${kind}`);
    assert.equal(ident.presetAtCreation, 'reviewer', `${e.id}：presetAtCreation 带出创建头预设`);
  }
});

/* ---------- intercept 端到端（行为级）：子代理会话被兜底换预设后请求落逻辑型池 ---------- */

test('⑩ intercept 端到端：子代理会话创建头 pkg/ghost（查无）、宿主投影当前 standard（在册）→ 请求走逻辑型池 gamma、观测行 logic/unknown-fallback', async () => {
  useReader();
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  fs.rmSync(LEDGER_TMP, { force: true });
  const leadId = 'pf-e2e-lead';
  const subId = 'pf-e2e-sub';
  const entry = { id: subId, header: { id: subId, origin: 'subagent', delegationDepth: 1, parentSession: leadId, agentPreset: 'pkg/ghost' } };
  const rt = {
    ctx: {
      get: (n) => {
        if (n === 'sessions') return { list: () => [{ id: leadId, header: { id: leadId, isSeeded: false } }, entry] };
        if (n === 'agentPresets') return { presetForSession: (s) => (s?.id === subId ? 'standard' : null), list: async () => [{ id: 'standard', name: 'Standard' }, { id: 'expert-team', name: 'Expert Team' }, { id: 'ptc', name: 'PTC' }] };
        return undefined;
      },
    },
  };
  const okChunk = { type: 'token' };
  const stopChunk = { type: 'finish', reason: { kind: 'stop' } };
  const iterOf = (chunks) => (async function* g() { yield* chunks; })();
  const sent = [];
  const next = (p) => { sent.push(p.provider); return p.provider === 'gamma' ? iterOf([okChunk, stopChunk]) : { failure: { code: 'RATE_LIMIT', message: 'rl', status: 429 } }; };
  const payload = { provider: 'ghost-api', model: 'x', sessionId: subId, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] };
  // 信号兜底：若实现回归（请求没进逻辑型池 gamma），mock 对 alpha/beta 恒 429 会让重试循环一直转——
  // 2 秒后中止（abort 收尾），让回归表现为断言红而不是测试挂死。
  const ac = new AbortController();
  const guard = setTimeout(() => { try { ac.abort(new Error('preset-fallback-kind e2e guard')); } catch { /* ignore */ } }, 2000);
  let res;
  const out = [];
  try {
    res = await h.intercept(payload, async (p) => next(p), rt, ac.signal, { preLoopAttempts: 2, sleepMs: 5, firstChunkTimeoutMs: 300, ledgerFile: LEDGER_TMP, preLoopDelayMs: 0 });
    for await (const c of res) out.push(c);
  } finally { clearTimeout(guard); }
  assert.equal(sent[0], 'ghost-api', '请求自带 API 先试（不变）');
  assert.ok(sent.includes('gamma'), `兜底候选来自逻辑型池 gamma（实际 ${JSON.stringify(sent)}）`);
  assert.ok(!sent.includes('alpha') && !sent.includes('beta'), `普通池 alpha/beta 不参与（实际 ${JSON.stringify(sent)}）`);
  assert.ok(out.length > 0 && out[out.length - 1]?.type === 'finish', '请求正常完成');
  const obs = h.getIdentityObservation(subId);
  assert.equal(obs.taskKind, 'logic', '观测行：类型＝逻辑型');
  assert.equal(obs.taskKindSource, 'unknown-fallback', '观测行：来源＝unknown-fallback');
  assert.equal(obs.identityKey, 'pkg/ghost', '观测行：判定键＝原预设');
  assert.equal(obs.agentPreset, 'standard', '观测行：当前预设＝standard');
  assert.equal(obs.autoIdentityKey, 'pkg/ghost', 'F3：观测行 autoIdentityKey＝创建头原预设名');
  assert.equal(obs.autoSource, 'preset', 'F3：autoSource 沿用 preset');
  // 对照：同一会话身份但当前预设＝创建头（没被换过）且 pkg/ghost 查无 → 既有「当前预设查无」兜底同样 logic，不冲突
  const obsAfter = h.getIdentityObservation(subId);
  assert.equal(obsAfter.taskKind, 'logic');
});

test('⑪ intercept 端到端 F1：创建头 pkg/ghost 在登记表里但 broken、当前 standard 在册健康 → 请求走逻辑型池 gamma、观测行 logic/unknown-fallback', async () => {
  useReader();
  h.writeState({ mainApis: {} });
  h.saveRegistry([]);
  fs.rmSync(LEDGER_TMP, { force: true });
  const leadId = 'pf-e2e-lead-broken';
  const subId = 'pf-e2e-sub-broken';
  const entry = { id: subId, header: { id: subId, origin: 'subagent', delegationDepth: 1, parentSession: leadId, agentPreset: 'pkg/ghost' } };
  const rt = {
    ctx: {
      get: (n) => {
        if (n === 'sessions') return { list: () => [{ id: leadId, header: { id: leadId, isSeeded: false } }, entry] };
        if (n === 'agentPresets') return { presetForSession: (s) => (s?.id === subId ? 'standard' : null), list: async () => [{ id: 'standard', name: 'Standard' }, { id: 'pkg/ghost', name: 'Ghost', broken: 'mount failed: no such plugin' }, { id: 'expert-team', name: 'Expert Team' }, { id: 'ptc', name: 'PTC' }] };
        return undefined;
      },
    },
  };
  const okChunk = { type: 'token' };
  const stopChunk = { type: 'finish', reason: { kind: 'stop' } };
  const iterOf = (chunks) => (async function* g() { yield* chunks; })();
  const sent = [];
  const next = (p) => { sent.push(p.provider); return p.provider === 'gamma' ? iterOf([okChunk, stopChunk]) : { failure: { code: 'RATE_LIMIT', message: 'rl', status: 429 } }; };
  const payload = { provider: 'ghost-api', model: 'x', sessionId: subId, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] };
  const ac = new AbortController();
  const guard = setTimeout(() => { try { ac.abort(new Error('preset-fallback-kind e2e broken guard')); } catch { /* ignore */ } }, 2000);
  let res;
  const out = [];
  try {
    res = await h.intercept(payload, async (p) => next(p), rt, ac.signal, { preLoopAttempts: 2, sleepMs: 5, firstChunkTimeoutMs: 300, ledgerFile: LEDGER_TMP, preLoopDelayMs: 0 });
    for await (const c of res) out.push(c);
  } finally { clearTimeout(guard); }
  assert.equal(sent[0], 'ghost-api', '请求自带 API 先试（不变）');
  assert.ok(sent.includes('gamma'), `F1：创建头预设 broken 同样按原预设兜底走逻辑型池 gamma（实际 ${JSON.stringify(sent)}）`);
  assert.ok(!sent.includes('alpha') && !sent.includes('beta'), `普通池 alpha/beta 不参与（实际 ${JSON.stringify(sent)}）`);
  assert.ok(out.length > 0 && out[out.length - 1]?.type === 'finish', '请求正常完成');
  const obs = h.getIdentityObservation(subId);
  assert.equal(obs.taskKind, 'logic', '观测行：类型＝逻辑型');
  assert.equal(obs.taskKindSource, 'unknown-fallback', '观测行：来源＝unknown-fallback');
  assert.equal(obs.identityKey, 'pkg/ghost', '观测行：判定键＝创建头原预设');
  assert.equal(obs.autoIdentityKey, 'pkg/ghost', 'F3：autoIdentityKey 对齐创建头原预设');
  assert.equal(obs.autoSource, 'preset');
  assert.equal(obs.agentPreset, 'standard', '观测行：当前预设＝standard');
});
