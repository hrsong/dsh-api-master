// 钩子层注入 E2E 驱动。用法：node inj-drive.mjs <token> create | continue <sid>
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
// RP（会话 cwd / 标记文件目录）可由环境变量 E2E_RP 配置，缺省落到用户目录下的 testkit 占位
const tok = process.argv[2], phase = process.argv[3], sidIn = process.argv[4], PORT = 3082, RP = process.env.E2E_RP || `${os.homedir()}/testkit/reports/e2e-run`;
function rpc(method, args, timeoutMs = 180000) {
  return new Promise((resolve) => {
    const data = JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload: { args } });
    const req = http.request({ host: '127.0.0.1', port: PORT, path: `/api/${method}`, method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}`, 'content-length': Buffer.byteLength(data) }, timeout: timeoutMs }, (res) => {
      let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => { try { const j = JSON.parse(b); const r = j?.result; resolve(r?.ok === true ? { ok: true, value: r.value } : { ok: false, error: JSON.stringify(r?.error ?? j).slice(0, 300) }); } catch { resolve({ ok: false, error: b.slice(0, 300) }); } });
    });
    req.on('error', (e) => resolve({ ok: false, error: e.message })); req.write(data); req.end();
  });
}
if (phase === 'create') {
  const created = await rpc('session/create', { request: { cwd: RP } });
  const sid = created.value?.sessionId;
  console.log('SID ' + sid);
  // 长输出给 kill 窗口；要求先写一个标记文件再写散文（核「续跑时知道做到哪」）
  const pr = await rpc('session/prompt', { request: { requestId: randomUUID(), sessionId: sid, mode: 'queue', content: [{ type: 'text', text: '请先用 write 工具写文件 inj-ck-1.txt（内容 step1），然后写 3000 字海洋散文，逐字完整输出不要省略，全程不要问我。' }] } });
  console.log('PROMPT ' + (pr.ok ? 'ok' : pr.error.slice(0, 200)));
  process.exit(0);
} else if (phase === 'continue') {
  const pr = await rpc('session/prompt', { request: { requestId: randomUUID(), sessionId: sidIn, mode: 'queue', content: [{ type: 'text', text: '继续' }] } });
  console.log('CONTINUE ' + (pr.ok ? 'ok' : pr.error.slice(0, 200)));
  await new Promise((r) => setTimeout(r, 75000));
  const ev = await rpc('session/events', { request: { address: { kind: 'session', sessionId: sidIn } } });
  const s = JSON.stringify(ev.value ?? {});
  const texts = [...s.matchAll(/"text":"((?:[^"\\]|\\.){0,200})"/g)].map((m) => m[1]);
  console.log('TEXTS=' + texts.slice(-6).join(' | ').slice(0, 1600));
  // 核注入：本次请求的 system 是否含恢复提示——从 session events 抓 llm 请求侧不可得，改抓 assistant 是否提到中断/核实
  console.log('AWARE=' + (/(中断|重启|恢复|核实|继续未完成|api-master)/.test(texts.slice(-3).join(' ')) ? 'YES' : 'NO'));
  process.exit(0);
}
