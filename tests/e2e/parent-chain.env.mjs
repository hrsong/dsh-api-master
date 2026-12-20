/**
 * tests/e2e/parent-chain.env.mjs — 真实宿主 e2e 的环境模块（搭建/起停/清理）
 *
 * 边界（硬底线）：只装本工作树插件副本（junction）；不碰生产 3080、不碰真实 ~/.dsh；隔离家/端口/mock 全部独立；
 * 用完杀干净（宿主进程、mock、Chrome；端口释放核验）。不改宿主一字。
 *
 * 隔离家：<临时根>/.testhome-fpc2/profiles/fpc2（使用已验证的真实宿主子代理隔离 profile 形态）。
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, appendFileSync, rmSync, cpSync, symlinkSync, createWriteStream } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const HERE = path.dirname(fileURLToPath(import.meta.url)); // tests/e2e
export const REPO = path.resolve(HERE, '..', '..');
export const E2E_ROOT = process.env.DSH_E2E_DIR || path.join(os.tmpdir(), 'dsh-api-master-e2e');
export const HOME = path.join(E2E_ROOT, '.testhome-fpc2');
export const PROFILE_DIR = path.join(HOME, 'profiles', 'fpc2');
export const STATE_DIR = path.join(PROFILE_DIR, 'state');
export const LEDGER_ROOT = path.join(STATE_DIR, 'api-master-pools-active-llm');
export const LEDGER_DIR = path.join(LEDGER_ROOT, 'active-llm');
export const HOST_PORT = 3091;
export const MOCK_PORT = 3199;
export const HOST_LOG = path.join(HOME, 'host.log');
export const MOCK_LOG = path.join(HOME, 'mock.log');
export const EVID_DIR = path.resolve(REPO, '.test-home', 'parent-chain-realhost');
// 宿主 dsh 可执行入口：@deepseek-ai/dsh 是 devDependencies（npm 标准解析；其 exports 暴露 ./package.json，
// bin 字段为 lib/bin.js）。可用环境变量 DSH_BIN 覆盖。
const requireFromHere = createRequire(import.meta.url);
export const DSH_BIN = process.env.DSH_BIN || path.join(path.dirname(requireFromHere.resolve('@deepseek-ai/dsh/package.json')), 'lib', 'bin.js');
export const WORKTREE = REPO;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const now = () => new Date().toISOString();

/** 端口占用探测（true＝有监听）。 */
export function portBusy(port) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: '127.0.0.1', port }, () => { sock.destroy(); resolve(true); });
    sock.on('error', () => resolve(false));
    sock.setTimeout(1500, () => { sock.destroy(); resolve(false); });
  });
}

/** 按 netstat 找监听该端口的 PID 并杀树（仅限测试端口；3080 拒绝）。 */
export async function killPortOwner(port) {
  if (port === 3080) throw new Error('拒绝操作生产端口 3080');
  const { execSync } = await import('node:child_process');
  let out = '';
  try { out = execSync('netstat -ano', { encoding: 'utf8' }); } catch { return false; }
  const pids = new Set();
  for (const line of out.split('\n')) {
    if (line.includes(`:${port} `) && /LISTENING/i.test(line)) {
      const pid = Number(line.trim().split(/\s+/).at(-1));
      if (Number.isInteger(pid) && pid > 0) pids.add(pid);
    }
  }
  for (const pid of pids) {
    try { execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore' }); } catch { /* 已死 */ }
  }
  return pids.size > 0;
}

/** 搭隔离家（幂等）：目录 + cordis.yml/patch + package.json + 凭据占位 + 插件 junction。 */
export async function setupHome() {
  mkdirSync(PROFILE_DIR, { recursive: true });
  mkdirSync(path.join(HOME, 'logs'), { recursive: true });
  mkdirSync(EVID_DIR, { recursive: true });
  writeFileSync(path.join(PROFILE_DIR, 'cordis.yml'), '[]\n', 'utf8');
  const u = (p) => p.replace(/\\/g, '/');
  // patch 配置：隔离 profile（四处本地化——路径全部指向本隔离家、mock 端口 3199）。
  const patch = `# tests/e2e/parent-chain.realhost.mjs 专用隔离 profile（fpc2）。
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: glm-team
    model: glm-5.3-flash
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      glm-team:
        apiKeyEnv: GLM_TEAM_API_KEY
        api: anthropic-messages
        baseURL: http://127.0.0.1:${MOCK_PORT}
        models:
          - id: glm-5.3-flash
            name: GLM-5.3-Flash
            input:
              - text
- id: subagent
  name: "@deepseek-ai/dsh-subagent"
  config:
    maxDepth: 3
    maxActiveSubagents: 8
- insert:
    - id: api-master
      name: dsh-api-master
      config:
        statePath: ${u(path.join(STATE_DIR, 'api-master-pools.json'))}
        disableMarkerPath: ${u(path.join(STATE_DIR, 'api-master.disabled'))}
        profileYmlPath: ${u(path.join(PROFILE_DIR, 'cordis.patch.yml'))}
- id: session-persistence-jsonl
  name: '@deepseek-ai/dsh-session-persistence-jsonl'
  config:
    root: '${u(path.join(STATE_DIR, 'sessions'))}'
- id: storage-json
  name: '@deepseek-ai/dsh-storage-json'
  config:
    root: '${u(path.join(STATE_DIR, 'storages'))}'
`;
  writeFileSync(path.join(PROFILE_DIR, 'cordis.patch.yml'), patch, 'utf8');
  writeFileSync(path.join(PROFILE_DIR, 'package.json'), JSON.stringify({
    name: 'dsh-profile-fpc2',
    private: true,
    dependencies: { 'dsh-api-master': `file:${u(WORKTREE)}` },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
  }, null, 2), 'utf8');
  // 凭据占位：浏览器会话 grant 复制自 vfinal2（独立家独立会话）；六个 API key 全 placeholder，零真 key。
  const credSrc = path.join(E2E_ROOT, '.testhome-vfinal2', '.credentials.yaml');
  cpSync(credSrc, path.join(HOME, '.credentials.yaml'));
  // 插件 junction（等效 npm install file: 的 file 依赖；不动 npm 缓存）
  const nm = path.join(PROFILE_DIR, 'node_modules');
  mkdirSync(nm, { recursive: true });
  const link = path.join(nm, 'dsh-api-master');
  try { rmSync(link, { recursive: true, force: true }); } catch { /* junction 或目录 */ }
  try { symlinkSync(WORKTREE, link, 'junction'); } catch (e) { throw new Error(`junction 失败：${e.message}`); }
  // 台账目录清空（幂等重跑）
  rmSync(LEDGER_ROOT, { recursive: true, force: true });
  mkdirSync(LEDGER_DIR, { recursive: true });
  return PROFILE_DIR;
}

/** 起隔离 mock LLM（Anthropic Messages SSE）：
 *  · 首轮对话（全对话含 PC2-SPAWN 且尚无 assistant/tool_result）→ tool_use subagent（派真实子代理）；
 *  · 子代理请求（含 PC2-SUB）→ **挂流 holdMs**（给「请求中途杀进程」留窗口；缺省 25s 后回文本）；
 *  · 其余 → 立即文本。每请求一行 JSON 到 mock-requests.jsonl（旁证：恢复链确实又发起了请求）。 */
export function startMock({ holdMs = 25_000, logFile = null } = {}) {
  const sse = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || !req.url.includes('/v1/messages')) { res.writeHead(404).end(); return; }
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw); } catch { /* 非 JSON 按空 */ }
      const msgs = Array.isArray(body?.messages) ? body.messages : [];
      const all = JSON.stringify(msgs);
      const hasAssistant = msgs.some((m) => m?.role === 'assistant');
      const last = msgs[msgs.length - 1];
      const lastHasToolResult = Array.isArray(last?.content) && last.content.some((p) => p?.type === 'tool_result');
      const isSpawn = all.includes('PC2-SPAWN') && !hasAssistant && !lastHasToolResult;
      const isSub = all.includes('PC2-SUB');
      try { if (logFile) appendLine(logFile, JSON.stringify({ at: now(), msgCount: msgs.length, isSpawn, isSub, hasAssistant, lastHasToolResult })); } catch { /* 日志失败不影响 */ }
      const replyText = (text, delay) => {
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
          sse(res, 'message_start', { type: 'message_start', message: { id: 'msg_pc2', model: body?.model ?? 'mock', usage: { input_tokens: 1, output_tokens: 0 } } });
          sse(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
          sse(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
          sse(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
          sse(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 1, output_tokens: 2 } });
          sse(res, 'message_stop', { type: 'message_stop' });
          res.end();
        }, delay);
      };
      if (isSpawn) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
        sse(res, 'message_start', { type: 'message_start', message: { id: 'msg_pc2_spawn', model: body?.model ?? 'mock', usage: { input_tokens: 1, output_tokens: 0 } } });
        sse(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_pc2_spawn', name: 'subagent', input: {} } });
        sse(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ description: 'PC2 派子代理占位', prompt: 'PC2-SUB 子代理占位：只回报一句即可，不要做任何其他事。' }) } });
        sse(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
        sse(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { input_tokens: 1, output_tokens: 3 } });
        sse(res, 'message_stop', { type: 'message_stop' });
        res.end();
      } else if (isSub) {
        replyText('PC2-SUB 收到，完成。', holdMs); // 挂流：kill 窗口
      } else {
        replyText('收到，已完成。', 100);
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(MOCK_PORT, '127.0.0.1', () => resolve({ server, close: () => new Promise((r) => server.close(() => r())) }));
  });
}

function appendLine(file, line) {
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, line + '\n', 'utf8');
}

/** 起隔离宿主（DSH_HOME=隔离家）。返回 {pid, token, kill()}。token 从 host.log 抓（起前截断，确保是本轮的）。 */
export async function startHost() {
  writeFileSync(HOST_LOG, ''); // 截断：追加日志里之前运行留下的 token 会让轮询立刻返回旧值（用旧 token 导航 = 401 空 UI）
  const out = createWriteStream(HOST_LOG, { flags: 'a' });
  const child = spawn(process.execPath, [DSH_BIN, '--profile', 'fpc2', '--no-open', '--port', String(HOST_PORT)], {
    env: {
      ...process.env,
      DSH_HOME: HOME,
      USERPROFILE: HOME,
      HOME: HOME,
      ZAI_CODING_CN_API_KEY: 'placeholder',
      USTC_API_KEY: 'placeholder',
      GLM_TEAM_API_KEY: 'placeholder',
      USTC_PING_API_KEY: 'placeholder',
      USTC_LGJ_API_KEY: 'placeholder',
      DEEPSEEK_API_KEY: 'placeholder',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => out.write(d));
  child.stderr.on('data', (d) => out.write(d));
  let token = null;
  const t0 = Date.now();
  while (Date.now() - t0 < 90_000 && !token) {
    await sleep(1000);
    try { const m = readFileSync(HOST_LOG, 'utf8').match(/token=([A-Za-z0-9_-]{8,})/g); if (m?.length) token = m.at(-1).split('=')[1]; } catch { /* 尚未写出 */ }
  }
  if (!token) { try { child.kill(); } catch { /* ignore */ } throw new Error('宿主 90s 未出 token（看 ' + HOST_LOG + '）'); }
  return { pid: child.pid, token, kill: () => { try { child.kill(); } catch { /* ignore */ } }, child };
}

function writeStream(file, flags) {
  return createWriteStream(file, { flags });
}

/** cookie 制 RPC（GET /?token= 换 cookie → POST /api/<method>）。 */
export function makeRpc(port, token) {
  let cookie = null;
  const raw = (p, headers, body) => new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method: body ? 'POST' : 'GET', headers: { ...headers, ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}) } }, (res) => {
      let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
    });
    req.on('error', (e) => resolve({ status: 0, body: 'ERR ' + e.message, headers: {} }));
    if (body) req.write(body);
    req.end();
  });
  return async function rpc(method, args, timeoutMs = 60_000) {
    if (!cookie) {
      const t = await raw(`/?token=${token}`, {});
      cookie = (t.headers?.['set-cookie'] ?? []).map((c) => c.split(';')[0]).join('; ');
      if (!cookie) throw new Error('no set-cookie');
    }
    const data = JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload: { args } });
    const r = await raw(`/api/${method}`, { cookie }, data);
    try {
      const j = JSON.parse(r.body);
      const res = j?.result;
      return res?.ok === true ? { ok: true, value: res.value } : { ok: false, error: JSON.stringify(res?.error ?? j).slice(0, 400) };
    } catch { return { ok: false, error: `HTTP=${r.status} ${r.body.slice(0, 200)}` }; }
  };
}

/** 插件通道（/api/api-master/api；与 UI callApi 同形态）。 */
export function makePluginRpc(port, token) {
  let cookie = null;
  const raw = (p, headers, body) => new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method: body ? 'POST' : 'GET', headers: { ...headers, ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}) } }, (res) => {
      let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
    });
    req.on('error', (e) => resolve({ status: 0, body: 'ERR ' + e.message, headers: {} }));
    if (body) req.write(body);
    req.end();
  });
  return async function plug(method, params = {}) {
    if (!cookie) {
      const t = await raw(`/?token=${token}`, {});
      cookie = (t.headers?.['set-cookie'] ?? []).map((c) => c.split(';')[0]).join('; ');
      if (!cookie) throw new Error('no set-cookie');
    }
    const data = JSON.stringify({ method, params });
    const r = await raw('/api/api-master/api', { cookie }, data);
    try { return { ok: true, value: JSON.parse(r.body)?.data }; } catch { return { ok: false, error: `HTTP=${r.status} ${r.body.slice(0, 200)}` }; }
  };
}

/** 收拾干净：杀宿主 PID 树、mock、残留 Chrome（本脚本起的 cdp 实例由调用方 kill）；核端口释放。 */
export async function cleanup({ hostPid = null, mockClose = null } = {}) {
  const { execSync } = await import('node:child_process');
  if (hostPid) { try { execSync(`taskkill /PID ${hostPid} /T /F`, { stdio: 'ignore' }); } catch { /* 已死 */ } }
  if (mockClose) { try { await mockClose(); } catch { /* ignore */ } }
  await sleep(1200);
  const busyHost = await portBusy(HOST_PORT);
  const busyMock = await portBusy(MOCK_PORT);
  return { hostPortFree: !busyHost, mockPortFree: !busyMock };
}
