import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

// ===== 压缩请求（purpose='compaction'）不再是辅助请求：走主请求同一条链路 =====
//
// 判据（读码口径）：isAuxiliaryRequest(payload) 对 compaction 返回 false → interceptInner 不走辅助直通分支，
// 落到身份解析及之后的主链路；session-title / auto-review 仍为辅助直通（next 原样放行恰一次）。
//
// 用法与隔离口径同 tests/adapter/hook-core.test.mjs：
//   $env:API_MASTER_IMPL='<repo>\lib\adapter\hook-core.mjs'   # 可选：指向别的实现（变异检查用）
//   node tests\adapter\aux-route.test.mjs

const ISOL_HOME = fs.mkdtempSync(path.join(os.tmpdir(), `aux-route-home-${process.pid}-`));
process.env.USERPROFILE = ISOL_HOME;
process.env.HOME = ISOL_HOME;
delete process.env.API_MASTER_DISABLE;
delete process.env.LLM_PRE_SEND_DISABLE;
delete process.env.API_MASTER_DEV;
delete process.env.LLM_PRE_SEND_DEV;
if (process.env.DSH_HOME) delete process.env.DSH_HOME;
const PROFILE_NAME = 'aux-route-test';
const PROFILE_DIR = path.join(os.homedir(), '.dsh', 'profiles', PROFILE_NAME);
process.env.DSH_PROFILE = PROFILE_NAME;
fs.mkdirSync(PROFILE_DIR, { recursive: true });
// 允许清单夹具为空：无池 reader 时队内候选只有请求自带 API。
fs.writeFileSync(path.join(PROFILE_DIR, 'cordis.patch.yml'), [
  '- id: agent-default-model',
  '  config:',
  '    provider: zai-coding-cn',
  '    model: glm-5.3',
  '- id: subagent-model-selection-settings',
  '  name: "@deepseek-ai/dsh-tool-subagent/model-selection-settings"',
  '  config:',
  '    enabled: true',
  '    allowedModels: []',
  '',
].join('\n'));

const IMPL_ENV = process.env.API_MASTER_IMPL;
const IMPL_SPECIFIER = (typeof IMPL_ENV === 'string' && IMPL_ENV.trim() !== '')
  ? (IMPL_ENV.trim().startsWith('file:') ? IMPL_ENV.trim() : pathToFileURL(path.resolve(IMPL_ENV.trim())).href)
  : new URL('../../lib/adapter/hook-core.mjs', import.meta.url).href;
const h = await import(IMPL_SPECIFIER);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), `aux-route-state-${process.pid}-`));
const LEDGER = path.join(TMP, 'ledger.jsonl');
const ACTIVE_ROOT = path.join(TMP, 'comm-root');
const ac = await import('../../lib/adapter/active-comm.mjs');
ac.setActiveLedgerPath(ACTIVE_ROOT);

const okChunk = { type: 'token' };
const stopChunk = { type: 'finish', reason: { kind: 'stop' } };
const errFinish = { type: 'finish', reason: { kind: 'error', failure: { code: 'E', message: 'stream broke' } } };
const iterOf = (chunks) => (async function* g() { yield* chunks; })();
const drain = async (s) => { const out = []; for await (const c of s) out.push(c); return out; };
const SID = 'aux-route-lead-1';
const rtLead = { ctx: { get: (n) => (n === 'sessions' ? { list: () => [{ id: SID, header: { id: SID, isSeeded: false } }] } : undefined) } };
const commExits = () => (fs.existsSync(LEDGER) ? fs.readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.event === 'comm-exit') : []);
const OPTS = { ledgerFile: LEDGER, firstChunkTimeoutMs: 200, sleepMs: 5, preLoopDelayMs: 0 };

test.beforeEach(() => { h.writeState({ mainApis: {} }); h.saveRegistry([]); fs.rmSync(LEDGER, { force: true }); });
test.after(() => { ac.setActiveLedgerPath(''); fs.rmSync(ISOL_HOME, { recursive: true, force: true }); fs.rmSync(TMP, { recursive: true, force: true }); });

test('① compaction 不再是辅助请求：进主链路（身份按会话解析为 lead，next 失败后按队重试而非一次直通）', async () => {
  assert.equal(h.isAuxiliaryRequest({ purpose: 'compaction' }), false, 'isAuxiliaryRequest 对 compaction 返回 false');
  let calls = 0;
  const next = async () => { calls += 1; return iterOf([errFinish]); };
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 400).unref(); // 队内五发失败后会进循环等待，用 abort 收口
  const res = await h.intercept({ provider: 'cmp-p', model: 'cm', sessionId: SID, purpose: 'compaction', messages: [{ role: 'user', content: 'summarize' }] }, next, rtLead, ctl.signal, { ...OPTS, loopWaitMs: 20 });
  if (res) await drain(res).catch(() => {});
  assert.ok(calls > 1, `走主链路：next 被多次调用（实际 ${calls}；辅助直通形态恒为 1）`);
  const exit = commExits().at(-1);
  assert.ok(exit, '通信台账有收尾行');
  assert.equal(exit.identity?.kind, 'lead', '身份按会话解析为 lead（辅助直通形态为 auxiliary/compaction）');
});

test('② session-title 仍是辅助直通：原样 payload 放行恰一次、原生流块原样返回', async () => {
  assert.equal(h.isAuxiliaryRequest({ purpose: 'session-title' }), true);
  const stream = iterOf([okChunk, stopChunk]);
  const sent = [];
  const res = await h.intercept({ provider: 'title-p', model: 'tm', sessionId: SID, purpose: 'session-title' }, async (p) => { sent.push(`${p.provider}/${p.model}/${p.purpose}`); return stream; }, rtLead, null, OPTS);
  assert.deepEqual(await drain(res), [okChunk, stopChunk], '原生流的块原样返回（通信台账在位时外层只包一层透传）');
  assert.deepEqual(sent, ['title-p/tm/session-title'], '原样 payload 放行一次');
  assert.equal(commExits().at(-1)?.identity?.name, 'session-title', '台账身份仍记 auxiliary');
});

test('③ auto-review 仍是辅助直通：原样 payload 放行恰一次', async () => {
  assert.equal(h.isAuxiliaryRequest({ purpose: 'auto-review' }), true);
  const stream = iterOf([okChunk, stopChunk]);
  const sent = [];
  const res = await h.intercept({ provider: 'rev-p', model: 'rm', sessionId: SID, purpose: 'auto-review' }, async (p) => { sent.push(`${p.provider}/${p.model}/${p.purpose}`); return stream; }, rtLead, null, OPTS);
  assert.deepEqual(await drain(res), [okChunk, stopChunk], '原生流的块原样返回');
  assert.deepEqual(sent, ['rev-p/rm/auto-review'], '原样 payload 放行一次');
  assert.equal(commExits().at(-1)?.identity?.name, 'auto-review');
});
