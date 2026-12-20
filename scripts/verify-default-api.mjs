// 独立验证子代理默认 API 三路（入口逻辑），带硬超时，不依赖 hook-core 套件
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { fileURLToPath } from 'node:url';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'default-api-verify-'));
process.env.API_MASTER_STATE_FILE = path.join(tmp, 'state.json');
process.env.API_MASTER_REGISTRY_FILE = path.join(tmp, 'registry.json');
process.env.API_MASTER_LIMITS_FILE = path.join(tmp, 'limits.json');
process.env.API_MASTER_DEV = '1';
// W = 仓库根；可由环境变量 API_MASTER_REPO 配置，缺省取本脚本所在目录的上一级
const W = process.env.API_MASTER_REPO || path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const h = await import('file:///' + W + '/lib/adapter/hook-core.mjs');
const apiMod = await import('file:///' + W + '/lib/adapter/api-pool.mjs');
apiMod.setPoolReader(null);

const okStop = () => (async function* () { yield { type: 'text-delta', text: 'ok' }; yield { type: 'finish', reason: { kind: 'stop' } }; })();
const run = async (payload, rt, label) => {
  const sent = [];
  const ac = new AbortController();
  const tm = setTimeout(() => { console.log(`[${label}] TIMEOUT 8s sent=${JSON.stringify(sent)}`); ac.abort(); }, 8000); tm.unref();
  const next = async (p) => { sent.push(`${p.provider}::${p.model}`); return okStop(); };
  const res = await h.intercept(payload, next, rt, ac.signal, { sleepMs: 5, firstChunkTimeoutMs: 200, ledgerFile: path.join(tmp, 'l.jsonl'), preLoopDelayMs: 0 });
  let n = 0; for await (const c of res) n++;
  clearTimeout(tm);
  console.log(`[${label}] chunks=${n} sent=${JSON.stringify(sent)}`);
  return sent;
};
const rtSub = (sid, parent) => ({ ctx: { get: (n) => (n === 'sessions' ? { list: () => [{ id: sid, header: { id: sid, origin: 'subagent', delegationDepth: 1, ...(parent ? { parentSession: parent } : {}) } }, ...(parent ? [{ id: parent, header: { id: parent, delegationDepth: 0 } }] : [])] } : undefined) } });

const results = {};
// 场景 A：有 lastWinners[sub] → 首发走上次胜出 ustc（payload 是 ustc-ping，若走 payload 兜底会错）
h.saveRegistry([]); h.writeState({ lastWinners: { 'sub-a': { provider: 'ustc', model: 'deepseek-v4-flash', at: new Date().toISOString() } } });
results.A = await run({ provider: 'ustc-ping', model: 'deepseek-v4-flash', sessionId: 'sub-a' }, rtSub('sub-a'), 'A 上次胜出');
// 场景 B：无上次，有 leader 槽 glm-team → 走槽
h.saveRegistry([]); h.writeState({ mainApis: { 'lead-b': { provider: 'glm-team', model: 'glm-5.3-flash', source: 'model-current', updatedAt: new Date().toISOString(), writerSessionId: 'lead-b' } } });
results.B = await run({ provider: 'ustc-ping', model: 'deepseek-v4-flash', sessionId: 'sub-b' }, rtSub('sub-b', 'lead-b'), 'B leader槽兜底');
// 场景 C：无上次无槽 → payload
h.saveRegistry([]); h.writeState({});
results.C = await run({ provider: 'ustc-ping', model: 'deepseek-v4-flash', sessionId: 'sub-c' }, rtSub('sub-c'), 'C payload兜底');
// 场景 D：子代理胜出后写自己的 lastWinners（不写 leader）
h.saveRegistry([]); h.writeState({});
await run({ provider: 'ustc-ping', model: 'deepseek-v4-flash', sessionId: 'sub-d' }, rtSub('sub-d', 'lead-d'), 'D 胜出写入');
const st = h.readState();
results.D = { sub: st.lastWinners?.['sub-d']?.provider ?? null, leader: st.lastWinners?.['lead-d']?.provider ?? null };
console.log(`[D 写入] lastWinners[sub-d]=${results.D.sub} lastWinners[lead-d]=${results.D.leader ?? '无'}`);

const pass = results.A[0] === 'ustc::deepseek-v4-flash' && results.B[0] === 'glm-team::glm-5.3-flash' && results.C[0] === 'ustc-ping::deepseek-v4-flash' && results.D.sub === 'ustc-ping' && results.D.leader === null;
console.log(pass ? '\n默认 API 独立验证: PASS' : '\n默认 API 独立验证: FAIL ' + JSON.stringify(results));
process.exit(pass ? 0 : 1);
