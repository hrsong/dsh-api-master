// 复现：主会话空闲（rootLiveAgent 取不到活 Agent）时，其子代理是否被冷恢复？
// 真实场景（2026-12-08 生产）：session-7e792667 空闲 + 两个子代理在跑 → 重启后子代理没恢复。
import { mkdtempSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = mkdtempSync(path.join(os.tmpdir(), 'kick-repro-'));
process.env.DSH_HOME = HOME;
const DIR = path.join(HOME, 'data', 'plugins', 'api-master', 'api-master-pools-active-llm', 'active-llm');
mkdirSync(DIR, { recursive: true });

const PARENT = 'session-parent-idle';
const CHILD_A = 'child-a-running';
const CHILD_B = 'child-b-running';

// 三个残留：父 + 两个子代理（父空闲未装配，子代理在跑）
for (const [sid, parent] of [[PARENT, null], [CHILD_A, PARENT], [CHILD_B, PARENT]]) {
  writeFileSync(path.join(DIR, `${process.pid}-${Math.random().toString(36).slice(2, 8)}-x.json`), JSON.stringify({
    sessionId: sid, parentSession: parent, pid: 999999, kind: 'llm', at: Date.now(),
    provider: 'p', model: 'm', payload: null,
  }));
}

const { kickRecoveredSessions, setActiveLedgerPath } = await import('../lib/adapter/active-comm.mjs');
setActiveLedgerPath(path.join(HOME, 'data', 'plugins', 'api-master', 'api-master-pools-active-llm'));

// 关键：模拟「父会话空闲、无活 Agent」——resolveAgent 对父与子都返回 null
const resolveAgent = async () => null;
const prompted = [];
const promptSubagent = async (childId, msg) => { prompted.push(childId); return { messageId: 'm-' + childId }; };

const r = await kickRecoveredSessions({ resolveAgent, promptSubagent });

console.log('=== 结果 ===');
console.log('resumed（子代理冷恢复）:', JSON.stringify(r.resumed));
console.log('unresolved（放弃）:', JSON.stringify(r.unresolved));
console.log('promptSubagent 实际调用:', JSON.stringify(prompted));
console.log('');
if (r.resumed.length === 0 && prompted.length === 0) {
  console.log('❌ 缺陷复现：父会话空闲时，子代理完全没被尝试冷恢复');
  console.log('   （宿主本可用 subagents.prompt(childId) 按原 id 重建，不依赖父活）');
} else {
  console.log('✅ 子代理被尝试恢复：' + prompted.join(','));
}
process.exit(0);
