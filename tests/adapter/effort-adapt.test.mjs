import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ===== effort-adapt 测试：reasoningEffort 按目标模型能力自适应下调（A）＋ 强度变化重置循环（B） =====
//
// 环境隔离与 mock 形态照 hook-core.test.mjs / plugin-shell.test.mjs 开头：假家目录 + 三个状态文件重定向 +
// 不存在的 profile（允许清单空）。全部用例注入临时 ledgerFile，禁止写生产 state/evidence。
// 用法：node tests/adapter/effort-adapt.test.mjs

const ISOL_HOME = fs.mkdtempSync(path.join(os.tmpdir(), `effort-adapt-home-${process.pid}-`));
process.env.USERPROFILE = ISOL_HOME;
process.env.HOME = ISOL_HOME;
delete process.env.API_MASTER_DISABLE;
delete process.env.LLM_PRE_SEND_DISABLE;
delete process.env.API_MASTER_DEV;
if (process.env.DSH_HOME) delete process.env.DSH_HOME;
const PROFILE_NAME = 'effort-adapt-test';
const PROFILE_DIR = path.join(os.homedir(), '.dsh', 'profiles', PROFILE_NAME);
process.env.DSH_PROFILE = PROFILE_NAME;
fs.mkdirSync(PROFILE_DIR, { recursive: true });
const writeFixture = (providers) => fs.writeFileSync(path.join(PROFILE_DIR, 'cordis.patch.yml'), [
  '- id: agent-default-model',
  '  config:',
  '    provider: none',
  '    model: none',
  '- id: subagent-model-selection-settings',
  '  name: "@deepseek-ai/dsh-tool-subagent/model-selection-settings"',
  '  config:',
  '    enabled: true',
  '    allowedModels:',
  ...providers.flatMap((p) => [`      - provider: ${p.provider}`, `        model: ${p.model}`]),
  '',
].join('\n'), 'utf8');
writeFixture([]);

const { createHookAdapter, core: h } = await import('../../lib/adapter/plugin-shell.mjs');
const { createPoolStore } = await import('../../lib/pool.mjs');
const { createModelPoolStore, createPresetTaskMapStore } = await import('../../lib/model-pool.mjs');

const okChunk = { type: 'token', text: 'hi' };
const stopChunk = { type: 'finish', reason: { kind: 'stop' } };
const iterOf = (chunks) => (async function* g() { yield* chunks; })();
const collect = async (stream) => { const out = []; for await (const c of stream) out.push(c); return out; };
const unsupportedChunk = () => ({ type: 'finish', reason: { kind: 'error', failure: { code: 'UNSUPPORTED_REASONING_EFFORT', message: 'does not support reasoning effort' } } });
const LEDGER = () => { const f = path.join(os.tmpdir(), `effort-adapt-ledger-${process.pid}-${Math.random().toString(36).slice(2, 8)}.jsonl`); fs.rmSync(f, { force: true }); return f; };
const rowsOf = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)) : []);

let logs = [];
test.beforeEach(() => { logs = []; console.log = (...a) => logs.push(a.join(' ')); });
test.afterEach(() => { console.log = console.log; });

/** lead 会话 mock：agents.get(sid).model.current()＝currentImpl；llm 服务＝llmImpl（resolveModelInfo）。 */
const rtLead = (sid, currentImpl, llmImpl) => ({ ctx: { get: (n) => {
  if (n === 'agents') return { get: (id) => (id === sid ? { id, model: { current: currentImpl } } : undefined) };
  if (n === 'sessions') return { list: () => [{ id: sid, header: { id: sid, isSeeded: false } }] };
  if (n === 'llm' && llmImpl) return llmImpl;
  return undefined;
} } });

// ———— A. pickEffortForCapabilities（纯函数）————
const caps = (...ids) => ({ efforts: ids.map((id) => ({ id, name: id })) });

test('① 请求 high，模型支持 low/medium/high → high（原样命中）', () => {
  assert.equal(h.pickEffortForCapabilities('high', caps('low', 'medium', 'high')), 'high');
});
test('② 请求 xhigh，模型支持 low/medium/high → high（按通用强度序下调到 ≤ 的最高档）', () => {
  assert.equal(h.pickEffortForCapabilities('xhigh', caps('low', 'medium', 'high')), 'high');
});
test('③ 请求 high，模型支持 low/medium → medium', () => {
  assert.equal(h.pickEffortForCapabilities('high', caps('low', 'medium')), 'medium');
});
test('④ 请求 low，模型支持 low/medium → low', () => {
  assert.equal(h.pickEffortForCapabilities('low', caps('low', 'medium')), 'low');
});
test('⑤ 请求 medium，模型只支持 low → low', () => {
  assert.equal(h.pickEffortForCapabilities('medium', caps('low')), 'low');
});
test('⑥ reasoning undefined（模型不支持任何档位）→ undefined', () => {
  assert.equal(h.pickEffortForCapabilities('high', undefined), undefined);
  assert.equal(h.pickEffortForCapabilities('high', null), undefined);
});
test('⑦ efforts 空 → undefined', () => {
  assert.equal(h.pickEffortForCapabilities('high', { efforts: [] }), undefined);
});
test('⑧ requested 非字符串 → undefined', () => {
  assert.equal(h.pickEffortForCapabilities(undefined, caps('low')), undefined);
  assert.equal(h.pickEffortForCapabilities(3, caps('low')), undefined);
});
test('⑨ 大小写 High → 归一命中（id 不区分大小写匹配序；返回模型声明的 id）', () => {
  assert.equal(h.pickEffortForCapabilities('High', caps('low', 'high')), 'high');
  assert.equal(h.pickEffortForCapabilities('high', caps('LOW')), 'LOW');
});
test('⑩ efforts 只含序外 id（deep）不可比 → 请求 high 时 undefined', () => {
  assert.equal(h.pickEffortForCapabilities('high', caps('deep')), undefined);
});

// ———— A. adaptForApi（同步，能力从 reqCtx.effortCaps 读）————
const apiX = { provider: 'p-x', model: 'm-x' };
const withCaps = (capsVal) => ({ effortCaps: new Map([[h.keyOf(apiX), capsVal]]) });

test('⑪ caps 已知且需下调 → 发送拷贝 reasoningEffort 降档', () => {
  const sent = h.adaptForApi({ provider: 'o', model: 'x', reasoningEffort: 'high' }, apiX, withCaps(caps('low', 'medium')));
  assert.equal(sent.reasoningEffort, 'medium');
});
test('⑫ caps 已知不支持任何档 → 字段删除', () => {
  const sent = h.adaptForApi({ provider: 'o', model: 'x', reasoningEffort: 'high' }, apiX, withCaps({ efforts: [] }));
  assert.equal('reasoningEffort' in sent, false);
  assert.equal(h.adaptForApi({ provider: 'o', model: 'x', reasoningEffort: 'high' }, apiX, withCaps(caps('deep'))).reasoningEffort, undefined, '序外不可比亦删除');
});
test('⑬ caps 未知（Map 无键 / 键值 undefined / 无 reqCtx）→ 字段不动', () => {
  assert.equal(h.adaptForApi({ provider: 'o', model: 'x', reasoningEffort: 'high' }, apiX, { effortCaps: new Map() }).reasoningEffort, 'high');
  assert.equal(h.adaptForApi({ provider: 'o', model: 'x', reasoningEffort: 'high' }, apiX, withCaps(undefined)).reasoningEffort, 'high');
  assert.equal(h.adaptForApi({ provider: 'o', model: 'x', reasoningEffort: 'high' }, apiX, null).reasoningEffort, 'high');
  assert.equal(h.adaptForApi({ provider: 'o', model: 'x', reasoningEffort: 'high' }, apiX).reasoningEffort, 'high');
});
test('⑭ 原 payload 不被改（宿主 deepFreeze 不变量）', () => {
  const origin = { provider: 'o', model: 'x', reasoningEffort: 'high', sessionId: 's' };
  const sent = h.adaptForApi(origin, apiX, withCaps({ efforts: [] }));
  assert.equal(origin.reasoningEffort, 'high');
  assert.equal(sent.reasoningEffort, undefined);
  assert.equal(sent.provider, 'p-x');
  assert.equal(sent.sessionId, 's');
});

/** 队内五发全败（确定性错误）→ 进大循环的 next 桩；loopImpl 只接管第 6 次起。 */
const nextAfterPreLoop = (loopImpl, seen) => async (p) => {
  seen.push(p);
  if (seen.length <= 5) throw new Error('Provider is not configured');
  return loopImpl(p, seen.length);
};
const leadIntercept = async (rt, next, extra = {}) => {
  const ledger = LEDGER();
  const ac = new AbortController(); const killer = setTimeout(() => ac.abort(), 15000); // 有界：回归时 15s 中止 → 结局断言判红而非挂死
  let res; try { res = await h.intercept({ provider: 'cand-p', model: 'cand-m', reasoningEffort: 'high', sessionId: 's-e2e' }, next, rt, ac.signal, { ledgerFile: ledger, preLoopDelayMs: 0, firstChunkTimeoutMs: 500, loopWaitMs: 2000, loopWaitSegmentMs: 40, ...extra }); } finally { clearTimeout(killer); }
  const out = await collect(res);
  return { out, ledger };
};

test('⑮ intercept 端到端: resolveModelInfo 返回 efforts [low,medium] → 循环内 next 收到 medium，且同一 API 只查一次', async () => {
  h.saveRegistry([]); h.writeState({ mainApi: null });
  const queries = [];
  const rt = rtLead('s-e2e', () => ({ provider: 'cand-p', model: 'cand-m', reasoningEffort: 'high' }), { resolveModelInfo: async (pv, m) => { queries.push(`${pv}::${m}`); return { reasoning: { efforts: [{ id: 'low', name: 'low' }, { id: 'medium', name: 'medium' }] } }; } });
  const seen = [];
  const { out, ledger } = await leadIntercept(rt, nextAfterPreLoop((p) => iterOf([okChunk, stopChunk]), seen));
  assert.equal(out[out.length - 1].reason.kind, 'stop');
  assert.equal(seen.length, 6);
  assert.equal(seen[5].reasoningEffort, 'medium', '循环内发送拷贝已下调');
  assert.deepEqual(queries, ['cand-p::cand-m'], '同一 API 只查一次能力');
  const round = rowsOf(ledger).filter((r) => r.event === 'round');
  assert.equal(round.length, 1); assert.equal(round[0].action, 'recovered'); assert.equal(round[0].tried[0].failureClass, null, '正常成功行，无 effort-adapted');
  fs.rmSync(ledger, { force: true });
});

test('⑯ 宿主元数据称支持但发送仍回 UNSUPPORTED_REASONING_EFFORT → 立刻无字段重发一次成功，tried 含 effort-adapted，不换 API', async () => {
  h.saveRegistry([]); h.writeState({ mainApi: null });
  const rt = rtLead('s-e2e', () => ({ provider: 'cand-p', model: 'cand-m', reasoningEffort: 'high' }), { resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }] } }) }); // 元数据称支持 high
  const seen = [];
  const { out, ledger } = await leadIntercept(rt, nextAfterPreLoop((p, n) => (n === 6 ? iterOf([unsupportedChunk()]) : iterOf([okChunk, stopChunk])), seen));
  assert.equal(out[out.length - 1].reason.kind, 'stop');
  assert.equal(seen.length, 7, '五发队内 + 循环首发 + 一次能力修正重发');
  assert.equal(seen[5].reasoningEffort, 'high', '首发字段未动（能力未知）');
  assert.equal('reasoningEffort' in seen[6], false, '重发拷贝无 effort 字段');
  assert.ok(seen.slice(5).every((p) => p.provider === 'cand-p'), '没有换 API');
  const round = rowsOf(ledger).filter((r) => r.event === 'round');
  assert.equal(round.length, 1, '只一轮');
  assert.equal(round[0].action, 'recovered');
  assert.deepEqual(round[0].tried.map((t) => [t.code, t.failureClass, t.attempt]), [['UNSUPPORTED_REASONING_EFFORT', 'effort-adapted', 1], [null, null, 1]], 'tried：能力修正行 + 成功行，同一 attempt');
  assert.deepEqual(round[0].tried.map((t) => t.api), ['cand-p::cand-m', 'cand-p::cand-m'], '轮次台账不因此多记一个失败 API');
  assert.equal(h.readState().mainApis?.['s-e2e']?.provider, 'cand-p');
  fs.rmSync(ledger, { force: true });
});

test('⑯b 宿主明示无 reasoning（带任何档位即拒）→ 循环内首发即无 reasoningEffort 键、零重发、tried 无 effort-adapted', async () => {
  h.saveRegistry([]); h.writeState({ mainApi: null });
  const rt = rtLead('s-e2e', () => ({ provider: 'cand-p', model: 'cand-m', reasoningEffort: 'high' }), { resolveModelInfo: async () => ({}) });
  const seen = [];
  const { out, ledger } = await leadIntercept(rt, nextAfterPreLoop((p) => iterOf([okChunk, stopChunk]), seen));
  assert.equal(out[out.length - 1].reason.kind, 'stop');
  assert.equal(seen.length, 6, '五发队内 + 循环内首发一次成功，无重发');
  assert.equal('reasoningEffort' in seen[5], false, '循环内首发即无该键');
  const round = rowsOf(ledger).filter((r) => r.event === 'round');
  assert.equal(round.length, 1); assert.equal(round[0].action, 'recovered');
  assert.deepEqual(round[0].tried.map((t) => t.failureClass), [null], '无 effort-adapted 行');
  fs.rmSync(ledger, { force: true });
});

test('⑰ resolveModelInfo 抛错 → 按未知不动字段，请求照常成功', async () => {
  h.saveRegistry([]); h.writeState({ mainApi: null });
  const queries = [];
  const rt = rtLead('s-e2e', () => ({ provider: 'cand-p', model: 'cand-m', reasoningEffort: 'high' }), { resolveModelInfo: async () => { queries.push(1); throw new Error('model not found'); } });
  const seen = [];
  const { out, ledger } = await leadIntercept(rt, nextAfterPreLoop((p) => iterOf([okChunk, stopChunk]), seen));
  assert.equal(out[out.length - 1].reason.kind, 'stop');
  assert.equal(seen[5].reasoningEffort, 'high', '字段不动');
  assert.ok(queries.length >= 1, `抛错不记键＝未知（每次发送前可再查，实际 ${queries.length} 次）`);
  fs.rmSync(ledger, { force: true });
});

test('⑰b 拿不到 llm 服务 → 未知不动字段、不抛', async () => {
  h.saveRegistry([]); h.writeState({ mainApi: null });
  const rt = rtLead('s-e2e', () => ({ provider: 'cand-p', model: 'cand-m', reasoningEffort: 'high' }));
  const seen = [];
  const { out, ledger } = await leadIntercept(rt, nextAfterPreLoop((p) => iterOf([okChunk, stopChunk]), seen));
  assert.equal(out[out.length - 1].reason.kind, 'stop');
  assert.equal(seen[5].reasoningEffort, 'high');
  fs.rmSync(ledger, { force: true });
});

test('⑰c resolveModelInfo 返回永不 resolve 的 thenable → 超时（3s）按未知：字段不动、请求照常发出且 8 秒内结束', async () => {
  h.saveRegistry([]); h.writeState({ mainApi: null });
  let calls = 0;
  const rt = rtLead('s-e2e', () => ({ provider: 'cand-p', model: 'cand-m', reasoningEffort: 'high' }), { resolveModelInfo: () => { calls += 1; return { then: () => {} }; } }); // thenable，永不 resolve
  const seen = [];
  const t0 = Date.now();
  const { out, ledger } = await leadIntercept(rt, nextAfterPreLoop((p) => iterOf([okChunk, stopChunk]), seen));
  const elapsed = Date.now() - t0;
  assert.equal(out[out.length - 1].reason.kind, 'stop');
  assert.ok(elapsed >= 2900 && elapsed < 8000, `超时兜底后照常完成（实际 ${elapsed}ms）`);
  assert.equal(seen[5].reasoningEffort, 'high', '字段不动');
  assert.ok(calls >= 1, `超时不记键＝未知（直通 1 次 + 循环 1 次，实际查 ${calls} 次）`);
  fs.rmSync(ledger, { force: true });
});

test('㉒ 缓存命中 + 学得上限（max_tokens 超限）→ 不抛，下一次尝试 maxTokens 已收敛', async () => {
  h.saveRegistry([]); h.writeState({ mainApi: null });
  const rt = rtLead('s-e2e', () => ({ provider: 'cand-p', model: 'cand-m', reasoningEffort: 'high' }));
  const seen = [];
  const ledger = LEDGER();
  const seenEfforts = [];
  const next = async (p) => {
    seen.push(p);
    if (seen.length <= 5) throw new Error('Provider is not configured'); // 队内五发
    if (seen.length === 6) throw new Error('Provider is not configured'); // 循环第 1 轮：建缓存
    if (seen.length === 7) throw new Error('max_tokens must be <= 1000'); // 第 2 轮：缓存命中路径上学得上限
    return iterOf([okChunk, stopChunk]);
  };
  const res = await h.intercept({ provider: 'cand-p', model: 'cand-m', reasoningEffort: 'high', maxTokens: 256000, sessionId: 's-e2e' }, next, rt, null, { ledgerFile: ledger, preLoopDelayMs: 0, firstChunkTimeoutMs: 500, loopWaitMs: 120, loopWaitSegmentMs: 40 });
  const out = await collect(res);
  assert.equal(out[out.length - 1].reason.kind, 'stop', '不抛、最终成功');
  assert.equal(seen.length, 8);
  seenEfforts.push(seen[7].maxTokens);
  assert.equal(seen[7].maxTokens, 1000, `学到上限后重适配的发送拷贝 maxTokens 收敛（实际 ${seen[7].maxTokens}）`);
  assert.equal(h.limitOf({ provider: 'cand-p', model: 'cand-m' })?.maxTokens, 1000);
  assert.equal(logs.some((l) => /ReferenceError|src is not defined/.test(l)), false, '无 ReferenceError');
  fs.rmSync(ledger, { force: true });
});

test('㉓ 直通路径（队内命中）首发前查能力：手选 API 仅支持 low、payload high → 首发即 low，next 调用 1 次，零提示', async () => {
  writeFixture([{ provider: 'cand-p', model: 'cand-m' }]); h.saveRegistry([]); h.writeState({ mainApi: null });
  const queries = [];
  const rt = rtLead('s-e2e', () => ({ provider: 'cand-p', model: 'cand-m', reasoningEffort: 'high' }), { resolveModelInfo: async (pv, m) => { queries.push(`${pv}::${m}`); return { reasoning: { efforts: [{ id: 'low', name: 'low' }] } }; } });
  const seen = [];
  const ledger = LEDGER();
  const res = await h.intercept({ provider: 'cand-p', model: 'cand-m', reasoningEffort: 'high', sessionId: 's-e2e' }, async (p) => { seen.push(p); return iterOf([okChunk, stopChunk]); }, rt, null, { ledgerFile: ledger, preLoopDelayMs: 0 });
  const out = await collect(res);
  assert.equal(out[out.length - 1].reason.kind, 'stop');
  assert.equal(seen.length, 1, 'next 恰一次');
  assert.equal(seen[0].reasoningEffort, 'low', '首发即下调');
  assert.equal(seen[0].provider, 'cand-p');
  assert.deepEqual(queries, ['cand-p::cand-m']);
  assert.equal(logs.filter((l) => l.includes('[api-master]')).length, 0, `零提示（实际 ${JSON.stringify(logs)}）`);
  assert.equal(rowsOf(ledger).length, 0, '零台账行（未进循环）');
  fs.rmSync(ledger, { force: true });
});

test('㉓b 直通路径：手选 API 无 reasoning → 首发即无 reasoningEffort 键，next 恰一次', async () => {
  writeFixture([{ provider: 'cand-p', model: 'cand-m' }]); h.saveRegistry([]); h.writeState({ mainApi: null });
  const rt = rtLead('s-e2e', () => ({ provider: 'cand-p', model: 'cand-m', reasoningEffort: 'high' }), { resolveModelInfo: async () => ({}) });
  const seen = [];
  const ledger = LEDGER();
  const res = await h.intercept({ provider: 'cand-p', model: 'cand-m', reasoningEffort: 'high', sessionId: 's-e2e' }, async (p) => { seen.push(p); return iterOf([okChunk, stopChunk]); }, rt, null, { ledgerFile: ledger, preLoopDelayMs: 0 });
  const out = await collect(res);
  assert.equal(out[out.length - 1].reason.kind, 'stop');
  assert.equal(seen.length, 1);
  assert.equal('reasoningEffort' in seen[0], false);
  fs.rmSync(ledger, { force: true });
});

// ———— B. 强度变化重置循环 ————
test('⑱ sessionModelCurrentOf: model.current() 带 effort → 结果含 effort；不带 → 不带', () => {
  const rt = rtLead('s-18', () => ({ provider: 'p', model: 'm', reasoningEffort: 'high' }));
  assert.deepEqual(h.sessionModelCurrentOf({ identity: { sessionId: 's-18' }, rt }), { provider: 'p', model: 'm', reasoningEffort: 'high' });
  const rt2 = rtLead('s-18', () => ({ provider: 'p', model: 'm', reasoningEffort: '' }));
  assert.deepEqual(h.sessionModelCurrentOf({ identity: { sessionId: 's-18' }, rt: rt2 }), { provider: 'p', model: 'm' }, '空串不带');
});
test('routeKeyOf: 含强度、keyOf 不含', () => {
  assert.equal(h.routeKeyOf({ provider: 'a', model: 'b', reasoningEffort: 'high' }), 'a::b::high');
  assert.equal(h.routeKeyOf({ provider: 'a', model: 'b' }), 'a::b::');
  assert.equal(h.keyOf({ provider: 'a', model: 'b', reasoningEffort: 'high' }), 'a::b');
});

const waitReqCtx = (sid, rt) => h.defineRequestApiGetter({ identity: { kind: 'lead', sessionId: sid, name: 'lead', depth: 0, source: 'sessions' }, isMainDialogue: true, payload: { provider: 'p', model: 'm', sessionId: sid }, rt, notified: new Set(), ledgerFile: LEDGER(), effortCaps: new Map() });

test('⑲ waitForQueueChange: provider/model 不变、effort high→low → 一段内 changed:true（对照：effort 不变 → changed:false）', async () => {
  writeFixture([]); h.saveRegistry([]); h.writeState({ mainApi: null });
  let current = { provider: 'p', model: 'm', reasoningEffort: 'high' };
  const rt = rtLead('s-19', () => current);
  const reqCtx = waitReqCtx('s-19', rt);
  h.resolveMainApiForQueue(reqCtx, {}); // 请求在场时的首个采纳点：分槽已按 {p,m,high} 写下（真实流程同此）
  // 对照：不变
  const t0 = Date.now();
  const same = await h.waitForQueueChange(240, null, reqCtx, h.maintainQueue(reqCtx), { loopWaitSegmentMs: 40 });
  assert.equal(same.changed, false, 'effort 不变 → 不唤醒');
  assert.ok(Date.now() - t0 >= 200, '睡满');
  // 仅改强度
  setTimeout(() => { current = { provider: 'p', model: 'm', reasoningEffort: 'low' }; }, 60);
  const t1 = Date.now();
  const chg = await h.waitForQueueChange(1500, null, reqCtx, h.maintainQueue(reqCtx), { loopWaitSegmentMs: 40 }); // 有限等待：回归时 1.5s 内判红而非挂死
  assert.equal(chg.changed, true, '仅强度变化 → 唤醒');
  assert.ok(Date.now() - t1 < 1000, `一段内返回（实际 ${Date.now() - t1}ms）`);
  assert.equal(h.readState().mainApis['s-19'].reasoningEffort, 'low', '分槽带新强度');
});

test('⑲b 循环级：等待中仅改强度 → 内容缓存按新强度重建、下一轮发送拷贝带 low 并成功，switch-followed 行带 reasoningEffort（8s 有界，回归判红不挂）', async () => {
  writeFixture([]); h.saveRegistry([]); h.writeState({ mainApi: null });
  let current = { provider: 'p', model: 'm', reasoningEffort: 'high' };
  const rt = rtLead('s-19b', () => current);
  const seen = [];
  let switched = false;
  const next = async (p) => {
    seen.push(p.reasoningEffort);
    if (p.reasoningEffort === 'low') return iterOf([okChunk, stopChunk]);
    if (!switched) { switched = true; setTimeout(() => { current = { provider: 'p', model: 'm', reasoningEffort: 'low' }; }, 10); }
    throw new Error('Provider is not configured');
  };
  const ledger = LEDGER();
  const reqCtx = h.defineRequestApiGetter({ identity: { kind: 'lead', sessionId: 's-19b', name: 'lead', depth: 0, source: 'sessions' }, isMainDialogue: true, payload: { provider: 'p', model: 'm', reasoningEffort: 'high', sessionId: 's-19b' }, rt, notified: new Set(), ledgerFile: ledger, effortCaps: new Map() });
  const ac = new AbortController();
  const killer = setTimeout(() => ac.abort(), 8000); // 有界：回归（缓存不重建/发送拷贝不套路由强度）时 8s 中止 → 下面断言判红
  try {
    const t0 = Date.now();
    const res = await h.handleDisallowed({ provider: 'p', model: 'm', reasoningEffort: 'high', sessionId: 's-19b' }, next, rt, ac.signal, { loopWaitMs: 3000, loopWaitSegmentMs: 40, firstChunkTimeoutMs: 100, ledgerFile: ledger }, reqCtx);
    const out = await collect(res);
    const elapsed = Date.now() - t0;
    assert.equal(out[out.length - 1].reason.kind, 'stop', `应在新强度上成功而非被中止（耗时 ${elapsed}ms，发送序列 ${JSON.stringify(seen)}）`);
    assert.ok(elapsed < 8000, '有界等待内完成');
    assert.equal(seen[seen.length - 1], 'low', `醒来后发送拷贝带新强度 low（实际序列 ${JSON.stringify(seen)}）`);
    assert.ok(seen.lastIndexOf('high') < seen.indexOf('low'), '切到 low 之后不再发 high');
    assert.equal(reqCtx.requestApi.reasoningEffort, 'low', '在跑路由已刷成新强度');
    const sw = rowsOf(ledger).filter((r) => r.event === 'switch-followed');
    assert.equal(sw.length, 1, '强度变化已唤醒并跟随（switch-followed 行）');
    assert.deepEqual([sw[0].from, sw[0].to], [{ provider: 'p', model: 'm', reasoningEffort: 'high' }, { provider: 'p', model: 'm', reasoningEffort: 'low' }]);
  } finally { clearTimeout(killer); fs.rmSync(ledger, { force: true }); }
});

// ———— B. plugin-shell 事件订阅 ————
function makeAdapter() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'effort-adapt-store-'));
  return { dir, adapter: createHookAdapter({ poolStore: createPoolStore({ statePath: path.join(dir, 'pools.json'), onDebug: null }), modelPoolStore: createModelPoolStore({ statePath: path.join(dir, 'mp.json'), onDebug: null }), presetTaskMapStore: createPresetTaskMapStore({ statePath: path.join(dir, 'ptm.json') }) }) };
}
const sigEnv = () => { const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'effort-adapt-sig-')); const state = path.join(tmp, 'state.json'); process.env.API_MASTER_STATE_FILE = state; return { tmp, state, ledger: path.join(tmp, 'ledger.jsonl') }; };
const sigRoot = () => { const listeners = []; const root = { on: (ev, fn) => { listeners.push({ ev, fn }); return () => {}; } }; return { root, listeners }; };
const sigCtx = (root) => ({ root, on: () => () => {}, effect: (execute) => execute() });
const sigEmit = (listeners, session, event) => { for (const { fn } of [...listeners]) fn(session, event); };
const sel = (provider, model, extra = {}) => ({ type: 'model/selection', seq: 1, time: new Date().toISOString(), data: { provider, model, ...extra } });

test('⑳ model/selection 带 reasoningEffort → 槽带 effort；同 provider/model 仅 effort 再变 → 再写一次', () => {
  const { adapter, dir } = makeAdapter();
  const { state, ledger } = sigEnv();
  const { root, listeners } = sigRoot();
  const att = adapter.attach(sigCtx(root), { signalLedgerPath: ledger });
  try {
    const appends = [];
    const session = { id: 'lead-20', header: {}, append: (...a) => appends.push(a) };
    sigEmit(listeners, session, sel('p', 'm', { reasoningEffort: 'high' }));
    const s1 = JSON.parse(fs.readFileSync(state, 'utf8')).mainApis['lead-20'];
    assert.equal(s1.reasoningEffort, 'high');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    sigEmit(listeners, session, sel('p', 'm', { reasoningEffort: 'low' }));
    const s2 = JSON.parse(fs.readFileSync(state, 'utf8')).mainApis['lead-20'];
    assert.equal(s2.reasoningEffort, 'low', '仅强度变化也写槽');
    assert.notEqual(s2.updatedAt, s1.updatedAt, '非幂等跳过');
    const lines = rowsOf(ledger);
    assert.equal(lines.length, 2, '台账两行');
    assert.deepEqual(lines.map((l) => l.reasoningEffort), ['high', 'low']);
    sigEmit(listeners, session, sel('p', 'm', { reasoningEffort: 'low' }));
    assert.equal(rowsOf(ledger).length, 2, '四同仍幂等');
    // 顺手：强度去掉后槽里不残留旧值
    sigEmit(listeners, session, sel('p', 'm'));
    assert.equal('reasoningEffort' in JSON.parse(fs.readFileSync(state, 'utf8')).mainApis['lead-20'], false, '无强度事件后槽值不残留旧 effort');
    assert.equal(rowsOf(ledger).length, 3);
    assert.deepEqual(appends, []);
  } finally { att.dispose(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('清理', () => { fs.rmSync(ISOL_HOME, { recursive: true, force: true }); });
