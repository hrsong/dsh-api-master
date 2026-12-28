/**
 * dsh-api-master — DSH 宿主插件：全局模型池 + 每对话 API 权限池 + LLM 请求前置钩子
 *
 * Copyright (c) 2026 hrsong
 * SPDX-License-Identifier: MIT
 * License text: see LICENSE in the package root.
 */
/**
 * lib/adapter/goal-ledger.mjs — 目标台账与启动 resume（设计：docs/DESIGN_1.0.20_GOAL_RESUME.md）。
 *
 * 背景：宿主目标的 activation（armed/disarmed）只在进程内存，`agent/created` 时一律强制 disarmed
 * （dsh-goal lib/index.js:602-604）——每次重启所有 phase=active 的目标都失去续轮授权，必须有人调
 * `goals.resume(agent, {id, revision})` 才能重新武装；宿主没有「列出所有 active 目标」的接口。
 * 1.0.19 之前 resume 只挂在活跃通信残留恢复的尾巴上，没有在飞请求的会话目标永远不会续轮。
 *
 * 本件两件事：
 * 一、台账：订阅 session/event 的 goal/change，phase=active 登记、其它/clear 出清；落盘 jsonl（只追加）。
 *    只记 sessionId / goalId / revision / roundsStarted / maxGoalRounds / pid / 时刻——**不存 objective 正文**。
 *    新进程启动时 loadFromLedger() 把旧进程（pid≠当前）登记且未出清的 active 记录恢复进索引。
 * 二、resume：resumePendingGoals(deps) 对索引里每条 pid≠当前 的记录：resolveAgent → goals.get 校验仍 active
 *    且 disarmed 且未耗尽 → goals.resume。不发用户消息（续轮由宿主目标机制自己拉起）。失败只记台账、不下批丢。
 *
 * 子代理会话（header.parentSession 在场）不单独 resume：宿主 sessionController.resolveAgent 对 origin=subagent
 * 的会话在 live 与冷恢复两条路径都返回 {error:{code:'session/agent-busy'}}（api-session-controller/src/agent.ts），
 * 普通 resolveAgent 通道取不到其 agent；故不尝试单独恢复，直接出清该记录（goal-cleared，reason=subagent-owned），
 * 不让它永远挂在 pending。
 */

import { appendFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';

/** 只认宿主 goal/change 事件（dsh-goal:121-160 的 payload 形状）。 */
export function isGoalChangeEvent(event) {
  return Boolean(event && event.type === 'goal/change' && event.data && typeof event.data === 'object' && event.data.kind === 'goal/change');
}

function sessionIdOf(session) {
  const id = session?.id ?? session?.header?.id;
  return typeof id === 'string' && id !== '' ? id : null;
}

/** 失败行节流：同 sessionId+reason 在 FAILURE_ROW_THROTTLE_MS 内只落一行（防 500ms 短链把台账刷成每拍一行）。 */
export const FAILURE_ROW_THROTTLE_MS = 60 * 1000;
/** 子代理自有目标不单独恢复的出清原因（goal-cleared 行的 reason）。 */
export const SUBAGENT_GOAL_CLEAR_REASON = 'subagent-owned';
const RESOLVE_ERROR_PREFIX = 'resolve-error:';
const RESOLVE_ERROR_TEXT_MAX = 120;
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
function resolveErrorText(error) {
  if (isRecord(error)) {
    if (error.code !== undefined && error.code !== null && error.code !== '') return String(error.code).slice(0, RESOLVE_ERROR_TEXT_MAX);
    if (error.message !== undefined && error.message !== null && error.message !== '') return String(error.message).slice(0, RESOLVE_ERROR_TEXT_MAX);
    return String(error).slice(0, RESOLVE_ERROR_TEXT_MAX);
  }
  return String(error).slice(0, RESOLVE_ERROR_TEXT_MAX);
}

/**
 * 解包宿主 sessionController.resolveAgent(sid) 的返回值（api-session-controller/src/agent.ts:87-92,165-211）：
 * 宿主只返回 {agent: Agent} 或 {error: RemoteError}，自身不抛；兼容 mock/旧宿主直接返回裸 Agent 对象。
 * {error} 绝不能当 agent 传给 goals.get——那样只会得到误导性的 `agent "undefined" is not live` 并吞掉真实错误码。
 * @param {unknown} found resolveAgent 的返回值（或 catch 后的 undefined）
 * @returns {{ok:true, agent:object} | {ok:false, reason:string}}
 */
export function unwrapResolvedAgent(found) {
  if (!isRecord(found)) return { ok: false, reason: 'agent-unreachable' };
  if ('agent' in found) {
    return isRecord(found.agent) ? { ok: true, agent: found.agent } : { ok: false, reason: 'agent-unreachable' };
  }
  if ('error' in found) return { ok: false, reason: RESOLVE_ERROR_PREFIX + resolveErrorText(found.error) };
  return { ok: true, agent: found };
}

/**
 * 清掉台账里「非本进程 pid 且 parentSession 非空」的子代理旧记录（出清原因 subagent-owned）。
 * 这类记录不能经普通 resolveAgent 通道单独恢复（宿主一律返回 session/agent-busy）；出清不依赖 goals/sessionController 就绪，
 * 供启动节拍在「只剩这类记录、可重试主记录数为 0」时也先执行出清（否则提前 return 0 会让它们永久挂 pending）。
 * 幂等：没有匹配记录时不写任何行。永不抛。
 * @param {ReturnType<typeof createGoalLedger>} ledger
 * @param {number} [pid] 当前进程 pid（缺省 process.pid）
 * @returns {number} 本次出清条数
 */
export function clearSubagentOwnedGoals(ledger, pid = process.pid) {
  if (!ledger || typeof ledger.pending !== 'function' || typeof ledger._clear !== 'function') return 0;
  let cleared = 0;
  for (const p of ledger.pending()) {
    if (p.pid === pid || !p.parentSession) continue;
    if (ledger._clear(p.sessionId, SUBAGENT_GOAL_CLEAR_REASON)) cleared += 1;
  }
  return cleared;
}
const failureRowAt = new Map();
function appendFailureRow(ledgerPath, row) {
  const key = `${row.sessionId}|${row.reason}`;
  const now = Date.now();
  const last = failureRowAt.get(key);
  if (last !== undefined && now - last < FAILURE_ROW_THROTTLE_MS) return false;
  failureRowAt.set(key, now);
  appendRow(ledgerPath, row);
  return true;
}

function appendRow(ledgerPath, row) {
  if (!ledgerPath) return;
  try {
    mkdirSync(dirname(ledgerPath), { recursive: true });
    appendFileSync(ledgerPath, JSON.stringify(row) + '\n', 'utf8');
  } catch { /* 台账失败不阻断 */ }
}

/**
 * 造目标台账。
 * @param {object} deps
 * @param {string} [deps.ledgerPath] jsonl 路径（空＝不落盘，只在内存）
 * @param {number} [deps.pid] 当前进程 pid（缺省 process.pid）
 */
export function createGoalLedger({ ledgerPath = '', pid = process.pid } = {}) {
  /** sessionId -> {goalId, revision, roundsStarted, maxGoalRounds, pid, at, parentSession} */
  const index = new Map();

  const clear = (sessionId, reason) => {
    if (!index.has(sessionId)) return false;
    index.delete(sessionId);
    appendRow(ledgerPath, { at: new Date().toISOString(), event: 'goal-cleared', sessionId, reason, pid });
    return true;
  };

  return {
    /** 喂一条 session/event（只处理 goal/change；其它事件忽略）。 */
    onSessionEvent(session, event) {
      if (!isGoalChangeEvent(event)) return false;
      const sessionId = sessionIdOf(session);
      if (!sessionId) return false;
      const d = event.data;
      if (d.operation === 'clear' || !d.goal || d.goal.phase !== 'active') {
        return clear(sessionId, d.operation === 'clear' ? 'cleared' : `phase:${d.goal?.phase ?? 'unknown'}`);
      }
      const rec = {
        goalId: d.goal.id,
        revision: d.goal.revision,
        roundsStarted: d.roundsStarted,
        maxGoalRounds: d.goal.maxGoalRounds,
        pid,
        at: Date.now(),
        parentSession: typeof session?.header?.parentSession === 'string' && session.header.parentSession !== '' ? session.header.parentSession : null,
      };
      index.set(sessionId, rec);
      appendRow(ledgerPath, { at: new Date().toISOString(), event: 'goal-registered', sessionId, ...rec });
      return true;
    },

    /** 从台账恢复索引：取每个会话最后一条 registered 行；若其后有 cleared 行则跳过。 */
    loadFromLedger() {
      if (!ledgerPath || !existsSync(ledgerPath)) return 0;
      let n = 0;
      try {
        const last = new Map();
        for (const l of readFileSync(ledgerPath, 'utf8').split('\n')) {
          if (!l.trim()) continue;
          let r; try { r = JSON.parse(l); } catch { continue; }
          if (r.event !== 'goal-registered' && r.event !== 'goal-cleared') continue;
          last.set(r.sessionId, r);
        }
        for (const [sid, r] of last) {
          if (r.event !== 'goal-registered') continue;
          if (index.has(sid)) continue;
          index.set(sid, { goalId: r.goalId, revision: r.revision, roundsStarted: r.roundsStarted, maxGoalRounds: r.maxGoalRounds, pid: r.pid, at: r.at ?? Date.now(), parentSession: r.parentSession ?? null });
          n += 1;
        }
      } catch { /* 坏行跳过 */ }
      return n;
    },

    /** 当前待 resume 的记录（不含 objective）。 */
    pending() { return [...index.entries()].map(([sessionId, r]) => ({ sessionId, goalId: r.goalId, revision: r.revision, roundsStarted: r.roundsStarted, maxGoalRounds: r.maxGoalRounds, pid: r.pid, at: r.at, parentSession: r.parentSession ?? null })); },
    pendingView() { return { pending: this.pending(), scannedAt: Date.now() }; },
    /** 内部用：按 sessionId 取记录并出清。 */
    _take(sessionId) { const r = index.get(sessionId); if (r) index.delete(sessionId); return r; },
    _has(sessionId) { return index.has(sessionId); },
    _peek(sessionId) { return index.get(sessionId); },
    _clear: clear,
    _ledgerPath: ledgerPath,
  };
}

/**
 * 对台账里待 resume 的目标逐条尝试 goals.resume。
 * @param {object} deps
 * @param {ReturnType<typeof createGoalLedger>} deps.ledger
 * @param {{get:(agent)=>object|undefined, resume:(agent,ref)=>void}} deps.goals 宿主 goals 服务
 * @param {(sessionId:string)=>Promise<object|undefined>} deps.resolveAgent
 * @param {number} [deps.pid] 当前 pid（缺省 process.pid）
 */
export async function resumePendingGoals({ ledger, goals, resolveAgent, pid = process.pid } = {}) {
  const out = { scanned: 0, resumed: 0, exhausted: 0, skipped: 0, failed: 0, failures: [] };
  if (!ledger || !goals || typeof resolveAgent !== 'function') return out;
  const list = ledger.pending();
  out.scanned = list.length;
  for (const p of list) {
    if (p.pid === pid) { out.skipped += 1; continue; } // 本进程自己登记：宿主自己管武装
    if (p.parentSession) {
      // 子代理会话由子代理路由拥有：宿主 resolveAgent 对它一律返回 session/agent-busy，经本通道取不到其 agent，
      // 无法单独恢复；出清并记原因（不永远挂 pending，也不白跑一次必败的冷恢复调用）。
      ledger._clear(p.sessionId, SUBAGENT_GOAL_CLEAR_REASON);
      out.skipped += 1;
      continue;
    }
    let found;
    try { found = await resolveAgent(p.sessionId); } catch { found = undefined; }
    const unwrapped = unwrapResolvedAgent(found);
    if (!unwrapped.ok) {
      out.failed += 1;
      out.failures.push({ sessionId: p.sessionId, reason: unwrapped.reason });
      appendFailureRow(ledger._ledgerPath, { at: new Date().toISOString(), event: 'goal-resumed', sessionId: p.sessionId, goalId: p.goalId, resumed: false, reason: unwrapped.reason, pid });
      continue; // 留给下一拍
    }
    const agent = unwrapped.agent;
    let view;
    try { view = goals.get(agent); } catch (error) { view = { __error: String(error?.message ?? error) }; }
    if (view && view.__error) {
      const reason = 'goals-get-error:' + view.__error.slice(0, 120);
      out.failed += 1;
      out.failures.push({ sessionId: p.sessionId, reason });
      appendFailureRow(ledger._ledgerPath, { at: new Date().toISOString(), event: 'goal-resumed', sessionId: p.sessionId, goalId: p.goalId, resumed: false, reason, pid });
      continue;
    }
    if (!view) { ledger._clear(p.sessionId, 'no-goal'); out.skipped += 1; continue; }
    if (view.phase !== 'active') { ledger._clear(p.sessionId, `phase:${view.phase}`); out.skipped += 1; continue; }
    if (view.activation === 'armed') {
      // R（竞争窗口）：await resolveAgent 挂起期间另一路径可能已先 resume 并同步重登记为「当前 pid、新 revision」，
      // 此时 goals.get 看到的 armed 是那次 resume 的结果，索引里的记录也已不是本条旧记录——不得 clear 掉刚重登记的新记录
      // （那是下一次重启的凭据）。只有索引里仍是本条旧记录（pid 与 revision 都未变）时才出清 already-armed。
      const cur = ledger._peek(p.sessionId);
      if (cur && cur.pid === p.pid && cur.revision === p.revision) ledger._clear(p.sessionId, 'already-armed');
      out.skipped += 1;
      continue;
    }
    if (typeof view.maxGoalRounds === 'number' && view.roundsStarted >= view.maxGoalRounds) {
      ledger._clear(p.sessionId, 'exhausted');
      appendFailureRow(ledger._ledgerPath, { at: new Date().toISOString(), event: 'goal-resumed', sessionId: p.sessionId, goalId: p.goalId, resumed: false, reason: 'exhausted', pid });
      out.exhausted += 1;
      continue;
    }
    try {
      goals.resume(agent, { id: view.id ?? p.goalId, revision: view.revision ?? p.revision });
      // X1：宿主 goals.resume 内同步 append goal/change(resume) 并广播 session/event——本进程的 onSessionEvent 可能已把该会话
      // 重新登记成「当前 pid、新 revision」。此时不能清：新的那条是下一次重启要继续 resume 的记录；只有仍是旧记录才清。
      const now = ledger._peek(p.sessionId);
      if (now && now.pid === pid && now.revision !== p.revision) {
        appendRow(ledger._ledgerPath, { at: new Date().toISOString(), event: 'goal-resumed', sessionId: p.sessionId, goalId: p.goalId, resumed: true, pid, reRegistered: true });
      } else {
        ledger._clear(p.sessionId, 'resumed');
        appendRow(ledger._ledgerPath, { at: new Date().toISOString(), event: 'goal-resumed', sessionId: p.sessionId, goalId: p.goalId, resumed: true, pid });
      }
      out.resumed += 1;
    } catch (error) {
      const reason = 'resume-error:' + String(error?.message ?? error).slice(0, 120);
      out.failed += 1;
      out.failures.push({ sessionId: p.sessionId, reason });
      appendFailureRow(ledger._ledgerPath, { at: new Date().toISOString(), event: 'goal-resumed', sessionId: p.sessionId, goalId: p.goalId, resumed: false, reason, pid });
    }
  }
  return out;
}
