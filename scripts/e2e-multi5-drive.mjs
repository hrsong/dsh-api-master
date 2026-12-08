// 5 并行子代理 E2E 驱动：主会话派 5 个子代理（各自写标记文件+长散文制造在飞），输出 SID
// 用法：node multi5-drive.mjs <token> create
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
// RP（会话 cwd / 标记文件目录）可由环境变量 E2E_RP 配置，缺省落到用户目录下的 testkit 占位
const tok = process.argv[2], phase = process.argv[3], sidIn = process.argv[4], PORT = 3082, RP = process.env.E2E_RP || `${os.homedir()}/testkit/reports/e2e-run`;
function rpc(method, args, timeoutMs = 180000) {
  return new Promise((resolve) => {
    const data = JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload: { args } });
    const req = http.request({ host: '127.0.0.1', port: PORT, path: `/api/${method}`, method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}`, 'content-length': Buffer.byteLength(data) }, timeout: timeoutMs }, (res) => {
      let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => { try { const j = JSON.parse(b); const r = j?.result; resolve(r?.ok === true ? { ok: true, value: r.value } : { ok: false, error: JSON.stringify(r?.error ?? j).slice(0, 250) }); } catch { resolve({ ok: false, error: b.slice(0, 250) }); } });
    });
    req.on('error', (e) => resolve({ ok: false, error: e.message })); req.write(data); req.end();
  });
}
if (phase === 'create') {
  const created = await rpc('session/create', { request: { cwd: RP } });
  const sid = created.value?.sessionId;
  console.log('SID ' + sid);
  // 主会话 prompt：要求它派 5 个子代理（subagent 工具），每个子代理先写 m5-N.txt（step1）再写 3000 字散文（制造在飞）
  const prompt = `请用 subagent 工具同时派出 5 个子代理（description 分别为 m5-1 到 m5-5，prompt 都相同）：\"先用 write 工具写文件 ${RP.replace(/\//g, '/')}/m5-你的编号.txt（内容 step1），然后用 write 工具写 3000 字海洋散文到 m5-你的编号-prose.txt，全程不要问问题\"。派出后等待它们完成。`;
  const pr = await rpc('session/prompt', { request: { requestId: randomUUID(), sessionId: sid, mode: 'queue', content: [{ type: 'text', text: prompt }] } });
  console.log('PROMPT ' + (pr.ok ? 'ok' : pr.error.slice(0, 200)));
  process.exit(0);
}
