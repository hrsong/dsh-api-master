/**
 * tests/e2e/parent-chain.realhost.mjs — 父链兜底 + 巡检接力的真实宿主行为级验证（回炉第二轮，2026-12-10）
 *
 * 判据（复验席 VERIFY_FINAL2_20261210 P1 判据，工单硬要求；独立席角色：本脚本由实现方编写，但判据与
 * 反判据逐条来自复验席原文，日志与台账为宿主进程真产物，可由独立席复跑复核）：
 *   D7 真子代理端到端：lead 经真实 Chrome UI 派子代理（mock LLM，占位 key）→ 子代理请求中途杀宿主进程 →
 *      重启 → 无人干预 → 日志「重启延续：子代理 <sid> 冷恢复」，且该 sid 不出现 no-live-root-after-chain。
 *   D1 空父链残留自愈：冷子代理残留 parentSession=''（生产 5cd10dc5 形态）→ 重启 → 日志
 *      「兜底查得父 <root>（来源 persisted）」→ 冷恢复行。
 *   D2 查不到父链 → unresolved 且 attempts 超 20 持续涨（Q49 修复证据：短链 20 次打满后 30s 巡检接力）。
 *   D3 登记端：活子代理请求 → 残留 parentSession 非空。
 *   D4 ①null 但请求态查得 → 兜底写入：由 tests/adapter/parent-chain.attach.test.mjs PA2（真实 cordis attach +
 *      真 SessionStore + agents 缺席形态）行为级承载；本脚本用 test.ctxProbe 记录宿主 agents 注册表实况作旁证。
 *
 * 开闸：E2E_REALHOST=1 才执行（需真实 Chrome、宿主端口 3091、mock 端口 3199 空闲）。缺省打印 SKIP 并退出 0。
 * 纪律：不碰生产 3080 与真实 ~/.dsh；实例与 Chrome 用完杀干净；台账/会话/存储全部落隔离家
 *       dsh-plugin-testkit/.testhome-fpc2（gitignore 范围）。
 * 运行：E2E_REALHOST=1 node tests/e2e/parent-chain.realhost.mjs [--keep]   （--keep 保留实例供复验席查验）
 */
import { appendFileSync, writeFileSync, readFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import {
  HOME, LEDGER_DIR, HOST_LOG, EVID_DIR, HOST_PORT, MOCK_PORT,
  setupHome, startMock, startHost, makeRpc, makePluginRpc, cleanup, killPortOwner, portBusy, sleep, now,
} from './parent-chain.env.mjs';

const KEEP = process.argv.includes('--keep');
const EVID = (name, text) => { appendFileSync(path.join(EVID_DIR, name), text + '\n', 'utf8'); console.log(text); };
const assertEq = (name, actual, expected) => {
  const ok = actual === expected;
  EVID('d-log.jsonl', JSON.stringify({ at: now(), assert: name, actual, expected, ok }));
  if (!ok) throw new Error(`ASSERT ${name}: actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`);
};
const assertOk = (name, cond, detail = '') => {
  EVID('d-log.jsonl', JSON.stringify({ at: now(), assert: name, ok: !!cond, detail }));
  if (!cond) throw new Error(`ASSERT ${name}: ${detail}`);
};

if (process.env.E2E_REALHOST !== '1') {
  console.log('SKIP tests/e2e/parent-chain.realhost.mjs（真实宿主行为级用例需 E2E_REALHOST=1 显式开闸：起真宿主+真 Chrome+mock LLM）');
  process.exit(0);
}

mkdirSync(EVID_DIR, { recursive: true });
appendFileSync(path.join(EVID_DIR, 'd-log.jsonl'), `=== run ${now()} ===\n`, 'utf8');

// —— 前置：端口占用检查（3091/3199 由本脚本专用；被占用即杀遗留实例）——
if (await portBusy(HOST_PORT)) { EVID('d-log.jsonl', `端口 ${HOST_PORT} 被占用 → 杀遗留实例`); await killPortOwner(HOST_PORT); await sleep(1500); }
if (await portBusy(MOCK_PORT)) { EVID('d-log.jsonl', `端口 ${MOCK_PORT} 被占用 → 杀遗留实例`); await killPortOwner(MOCK_PORT); await sleep(1500); }

const mainPid = process.pid;
process.on('exit', () => { EVID('d-log.jsonl', `run 结束 ${now()}（host log: ${HOST_LOG}；隔离家: ${HOME}）`); });

// —— 搭环境 ——
await setupHome();
EVID('d-log.jsonl', `隔离家就绪 ${HOME}`);

// —— Chrome 驱动（复用复验席 cdp-lib：真实 Chrome headless=new 渲染 + 页面内打字发送）——
const { launch, sleep: cdpSleep } = await import('file:///C:/Users/Lenovo/Desktop/dsh_rule/reports/window-ui-20261210/cdp-lib.mjs');

const mockLog = path.join(EVID_DIR, 'mock-requests.jsonl');
const mock = await startMock({ holdMs: 25_000, logFile: mockLog });
EVID('d-log.jsonl', `mock LLM 起于 127.0.0.1:${MOCK_PORT}（子代理请求挂流 25s 造 kill 窗口）`);

let host = null;
let browser = null;
const results = {};
try {
  // ========== 第一轮：D7（真 UI 派子代理 → 杀 → 重启 → 冷恢复）+ D3（登记端父链非空）==========
  host = await startHost();
  EVID('d-log.jsonl', `宿主起 pid=${host.pid} port=${HOST_PORT}`);
  const rpc = makeRpc(HOST_PORT, host.token);
  const plug = makePluginRpc(HOST_PORT, host.token);

  browser = await launch({ width: 1500, height: 1100 });
  const { send, ev } = browser;
  await send('Page.navigate', { url: `http://127.0.0.1:${HOST_PORT}/?token=${host.token}` });
  await cdpSleep(9000);
  await ev(`(() => { const btns = [...document.querySelectorAll('button')].filter((x) => ['继续', '开始使用', '知道了'].includes((x.innerText || '').trim())); if (btns.length) btns[0].click(); return 'ok'; })()`);
  await cdpSleep(2000);
  await ev(`(() => { const btn = [...document.querySelectorAll('button')].find((x) => (x.innerText || '').includes('新会话')); if (btn) btn.click(); return 'ok'; })()`);
  await cdpSleep(3500);
  const mainSid = await ev(`(() => {
    const sel = document.querySelector('[class*=sessionRow][class*=active],[class*=sessionRow][class*=selected]');
    const cand = sel ? (sel.getAttribute('data-row-key') || '') : '';
    const m = cand.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/);
    return m ? 'session-' + m[1] : null;
  })()`);
  assertOk('D7 主会话已建（UI 行）', !!mainSid, `mainSid=${mainSid}`);
  await ev(`(() => { const box = document.querySelector('textarea') || document.querySelector('[contenteditable=true],[contenteditable=plaintext-only]'); if (box) box.focus(); return 'ok'; })()`);
  await send('Input.insertText', { text: 'PC2-SPAWN 请直接调用 subagent 工具派一个子代理（提示词原样使用：PC2-SUB 子代理占位：只回报一句即可），等它回报后用一句话总结即可结束。' });
  await cdpSleep(700);
  await ev(`(() => { const btns = [...document.querySelectorAll('button')].filter((x) => (x.getAttribute('aria-label') || '') === '发送消息'); if (btns.length) btns[btns.length - 1].click(); return 'ok'; })()`);
  EVID('d-log.jsonl', `D7 消息已发送（main=${mainSid}）`);

  // 等子代理登记：残留出现且 parentSession 非空（D3）
  let childSid = null;
  let d3Parent = null;
  const t0 = Date.now();
  while (Date.now() - t0 < 60_000 && !childSid) {
    let names = [];
    try { names = readdirSync(LEDGER_DIR).filter((n) => n.endsWith('.json')); } catch { names = []; }
    for (const n of names) {
      try {
        const rec = JSON.parse(readFileSync(path.join(LEDGER_DIR, n), 'utf8'));
        if (rec.sessionId && rec.sessionId !== mainSid && rec.parentSession) { childSid = rec.sessionId; d3Parent = rec.parentSession; }
      } catch { /* 行被删 */ }
    }
    await sleep(500);
  }
  assertOk('D3 登记端父链非空（活子代理请求 → 残留 parentSession=主会话）', !!childSid && d3Parent === mainSid, `child=${childSid} parent=${d3Parent}`);
  results.D3 = { childSid, parent: d3Parent };
  EVID('d-log.jsonl', `D3 PASS（child=${childSid} parent=${d3Parent}）——子代理请求在飞`);
  // ctxProbe 旁证（D4 的宿主实况：agents 注册表此刻有活子代理）
  const probe = await plug('test.ctxProbe', { listAgents: true });
  EVID('ctxprobe-d7.json', JSON.stringify(probe, null, 2));

  // 子代理请求挂在 mock（25s 窗口）→ 杀宿主进程
  await sleep(2000);
  EVID('d-log.jsonl', `杀宿主 pid=${host.pid}（子代理请求中途）`);
  const killedFiles = readdirSync(LEDGER_DIR).filter((n) => n.endsWith('.json')).map((n) => {
    try { return JSON.parse(readFileSync(path.join(LEDGER_DIR, n), 'utf8')); } catch { return null; }
  }).filter(Boolean);
  EVID('residual-at-kill.json', JSON.stringify(killedFiles, null, 2));
  const { execSync } = await import('node:child_process');
  execSync(`taskkill /PID ${host.pid} /T /F`, { stdio: 'ignore' });
  await sleep(3000);
  host = null;

  // 重启（无人干预）
  host = await startHost();
  EVID('d-log.jsonl', `宿主重启 pid=${host.pid}（无人干预）`);
  const plug2 = makePluginRpc(HOST_PORT, host.token);
  // 等冷恢复行（kick 首批立即跑）
  let resumeLine = null;
  let sawNoLiveRoot = false;
  const t1 = Date.now();
  while (Date.now() - t1 < 45_000) {
    await sleep(1500);
    try {
      const txt = readFileSync(HOST_LOG, 'utf8');
      if (!resumeLine) { const m = txt.match(/.*重启延续：子代理 .+ 冷恢复.*/); if (m) resumeLine = m[0].trim(); }
      const ur = await plug2('activeComms.interrupted', {});
      const rows = ur?.value?.unresolved ?? [];
      if (rows.some((r) => r.sessionId === childSid && String(r.reason).includes('no-live-root-after-chain'))) sawNoLiveRoot = true;
      if (resumeLine) break;
    } catch { /* 宿主起中 */ }
  }
  writeFileSync(path.join(EVID_DIR, 'host-run1.log'), readFileSync(HOST_LOG, 'utf8'));
  assertOk('D7 冷恢复日志行', !!resumeLine, resumeLine ?? '45s 未出现「重启延续：子代理 … 冷恢复」');
  assertOk('D7 反判据（无 no-live-root-after-chain）', !sawNoLiveRoot, sawNoLiveRoot ? `${childSid} 走了主会话路径` : '未走主会话路径');
  // 恢复链确实把子代理重新跑起来：mock 收到第二次子代理请求（第一次＝派生；第二次＝冷恢复后续跑）
  let subRequests = 0;
  const t1b = Date.now();
  while (Date.now() - t1b < 40_000) {
    await sleep(2000);
    try {
      const lines = readFileSync(mockLog, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      subRequests = lines.filter((r) => r.isSub).length;
      if (subRequests >= 2) break;
    } catch { /* mock 日志未写出 */ }
  }
  assertOk('D7 冷恢复后子代理重新发起请求', subRequests >= 2, `mock 收到子代理请求 ${subRequests} 次`);
  results.D7 = { childSid, resumeLine, subRequests };
  EVID('d-log.jsonl', `D7 PASS（child=${childSid} subRequests=${subRequests}）resume=${resumeLine?.slice(0, 120)}`);
  writeFileSync(path.join(EVID_DIR, 'mock-requests-final.jsonl'), readFileSync(mockLog, 'utf8'));
  browser.kill(); browser = null;

  // ========== 第二段：D2（假 sid 残留 → 短链 20 次打满 → 巡检接力第 21 次：Q49 修复证据）==========
  // 形态＝重启场景：宿主停机时造假残留（pid 必死）→ 重启 → 首批立即跑、500ms 短链连挂到 20（~10s）→
  // 30s 巡检接力挂第 21+。巡检批的 attempt 恒=上限（一批挂一次、30s 一拍）——活实例形态下 attempts 每 30s +1，
  // 是设计内节奏；要观察「打满→接力」必须在重启形态（短链每 500ms 一批）。pid 必须先探测确认不活
  // （固定 999999 不可靠：Windows PID 动态分配，撞上活进程会被「另一实例在飞」跳过——上一轮实测发生）。
  const deadPid = (() => {
    for (let i = 0; i < 50; i++) {
      const p = 100_000 + Math.floor(Math.random() * 3_000_000);
      try { process.kill(p, 0); } catch (e) { if (e?.code !== 'EPERM') return p; }
    }
    return 999_998;
  })();
  mkdirSync(LEDGER_DIR, { recursive: true });
  const fakeSid = 'pc2-fake-sub-1';
  writeFileSync(path.join(LEDGER_DIR, 'pc2-fake.json'), JSON.stringify({
    id: 'pc2-fake', pid: deadPid, phase: 'enter', at: now(), sessionId: fakeSid, parentSession: '',
    identity: { kind: null, name: null }, api: { provider: 'glm-team', model: 'glm-5.3-flash' },
    purpose: null, kind: 'llm', tool: null, payload: { model: 'glm-5.3-flash', messages: [] },
  }), 'utf8');
  EVID('d-log.jsonl', `D2 假残留已造（${fakeSid} pid=${deadPid} 已探测必死）→ 杀宿主重启`);
  // 杀宿主重启（无人干预）， Immediately 采样 unresolved.attempts
  execSync(`taskkill /PID ${host.pid} /T /F`, { stdio: 'ignore' });
  await sleep(3000);
  host = null;
  host = await startHost();
  EVID('d-log.jsonl', `宿主重启 pid=${host.pid}（D2 采样开始）`);
  const plugD2 = makePluginRpc(HOST_PORT, host.token); // 新实例＝新 cookie（宿主重启换 token）
  const samples = [];
  const t2 = Date.now();
  while (Date.now() - t2 < 75_000) {
    await sleep(1200);
    try {
      const ur = await plugD2('activeComms.interrupted', {});
      const row = (ur?.value?.unresolved ?? []).find((r) => r.sessionId === fakeSid);
      if (row) {
        samples.push({ at: now(), attempts: row.attempts, lastAt: row.lastAt, reason: row.reason });
        EVID('d-log.jsonl', `D2 采样 attempts=${row.attempts} lastAt=${row.lastAt}`);
        if (row.attempts >= 21) break;
      }
    } catch { /* ignore */ }
  }
  writeFileSync(path.join(EVID_DIR, 'd2-samples.json'), JSON.stringify(samples, null, 2));
  writeFileSync(path.join(EVID_DIR, 'host-run2.log'), readFileSync(HOST_LOG, 'utf8'));
  const maxAttempts = Math.max(0, ...samples.map((s) => s.attempts));
  const distinctLastAt = new Set(samples.map((s) => s.lastAt)).size;
  assertOk('D2 attempts 超 20（短链打满 → 巡检接力第 21+）', maxAttempts >= 21, `max=${maxAttempts} samples=${samples.length}`);
  assertOk('D2 lastAt 持续刷新', distinctLastAt >= 5, `distinct=${distinctLastAt}/${samples.length}`);
  // 清掉假残留（磁盘），不污染后续轮
  try { const { unlinkSync } = await import('node:fs'); unlinkSync(path.join(LEDGER_DIR, 'pc2-fake.json')); } catch { /* ignore */ }
  results.D2 = { maxAttempts, distinctLastAt, samples: samples.length };
  EVID('d-log.jsonl', `D2 PASS（attempts=${maxAttempts} distinctLastAt=${distinctLastAt}）——Q49 修复实证：20 次后巡检接力`);

  // ========== 第三轮：D1（空父链冷子代理残留 → 兜底查得父（来源 persisted）→ 冷恢复）==========
  // 杀宿主 → 用第一轮真实 sid 造 parentSession:'' 残留（生产形态）→ 重启 → 兜底行 + 冷恢复行。
  execSync(`taskkill /PID ${host.pid} /T /F`, { stdio: 'ignore' });
  await sleep(3000);
  host = null;
  writeFileSync(path.join(LEDGER_DIR, 'pc2-orphan.json'), JSON.stringify({
    id: 'pc2-orphan', pid: deadPid, phase: 'enter', at: now(), sessionId: childSid, parentSession: '',
    identity: { kind: null, name: null }, api: { provider: 'glm-team', model: 'glm-5.3-flash' },
    purpose: null, kind: 'llm', tool: null, payload: { model: 'glm-5.3-flash', messages: [] },
  }), 'utf8');
  EVID('d-log.jsonl', `D1 空父链残留已造（child=${childSid} parentSession='' pid=${deadPid}，宿主已停）`);
  host = await startHost();
  EVID('d-log.jsonl', `宿主再启 pid=${host.pid}`);
  const plug3 = makePluginRpc(HOST_PORT, host.token);
  let healLine = null;
  let resumeLine2 = null;
  const t3 = Date.now();
  while (Date.now() - t3 < 45_000) {
    await sleep(1500);
    try {
      const txt = readFileSync(HOST_LOG, 'utf8');
      if (!healLine) { const m = txt.match(/.*兜底查得父 .+（来源 persisted）.*/); if (m) healLine = m[0].trim(); }
      if (!resumeLine2) { const m = txt.match(new RegExp(`.*重启延续：子代理 ${childSid} 冷恢复.*`)); if (m) resumeLine2 = m[0].trim(); }
      if (healLine && resumeLine2) break;
    } catch { /* ignore */ }
  }
  writeFileSync(path.join(EVID_DIR, 'host-run3.log'), readFileSync(HOST_LOG, 'utf8'));
  assertOk('D1 兜底查得父（来源 persisted）', !!healLine, healLine ?? '45s 未出现兜底行');
  assertOk('D1 冷恢复行', !!resumeLine2, resumeLine2 ?? '45s 未出现冷恢复行');
  const ur3 = await plug3('activeComms.interrupted', {});
  const stillUnresolved = (ur3?.value?.unresolved ?? []).some((r) => r.sessionId === childSid);
  assertOk('D1 终态出清（不在 unresolved）', !stillUnresolved, stillUnresolved ? JSON.stringify(ur3?.value?.unresolved) : '已出清');
  results.D1 = { childSid, healLine, resumeLine2 };
  EVID('d-log.jsonl', `D1 PASS（child=${childSid}）`);
} catch (err) {
  EVID('d-log.jsonl', `FATAL ${String(err && err.stack || err)}`);
  results.fatal = String(err && err.message || err);
} finally {
  try { browser?.kill(); } catch { /* ignore */ }
  const c = await cleanup({ hostPid: host?.pid ?? null, mockClose: mock?.close ?? null });
  EVID('d-log.jsonl', `清理：hostPortFree=${c.hostPortFree} mockPortFree=${c.mockPortFree}${KEEP ? '（--keep：宿主已按杀处理，隔离家保留取证）' : ''}`);
  assertOk('清理端口释放', c.hostPortFree && c.mockPortFree, `host=${c.hostPortFree} mock=${c.mockPortFree}`);
}
writeFileSync(path.join(EVID_DIR, 'd-results.json'), JSON.stringify(results, null, 2));
const okAll = !results.fatal;
console.log(okAll ? 'PARENT_CHAIN_REALHOST: ALL PASS' : 'PARENT_CHAIN_REALHOST: FAILED');
process.exit(okAll ? 0 : 1);
