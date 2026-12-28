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
 * 子代理会话（header.parentSession 在场）不单独 resume：其 agent 由父链冷恢复重建，重建时 agent/created
 * 再 disarmed 一次，由钩子注入路径的 tryResumeGoal 处理（既有机制）。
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
  const out = { scanned: 0, resumed: 0, exhausted: 0, skipped: 0, failed: 0 };
  if (!ledger || !goals || typeof resolveAgent !== 'function') return out;
  const list = ledger.pending();
  out.scanned = list.length;
  for (const p of list) {
    if (p.pid === pid) { out.skipped += 1; continue; } // 本进程自己登记：宿主自己管武装
    if (p.parentSession) { out.skipped += 1; continue; } // 子代理：由父链冷恢复后钩子注入路径 tryResumeGoal 处理
    let found;
    try { found = await resolveAgent(p.sessionId); } catch { found = undefined; }
    // 宿主 resolveAgent 返回 Agent 本身或 { agent } 包装（同 active-comm.mjs:849 的解包口径）
    const agent = (found && typeof found === 'object' && 'agent' in found) ? (found.agent && typeof found.agent === 'object' ? found.agent : undefined) : (found && typeof found === 'object' ? found : undefined);
    if (!agent || typeof agent !== 'object') {
      out.failed += 1;
      appendFailureRow(ledger._ledgerPath, { at: new Date().toISOString(), event: 'goal-resumed', sessionId: p.sessionId, goalId: p.goalId, resumed: false, reason: 'agent-unreachable', pid });
      continue; // 留给下一拍
    }
    let view;
    try { view = goals.get(agent); } catch (error) { view = { __error: String(error?.message ?? error) }; }
    if (view && view.__error) { out.failed += 1; appendFailureRow(ledger._ledgerPath, { at: new Date().toISOString(), event: 'goal-resumed', sessionId: p.sessionId, goalId: p.goalId, resumed: false, reason: 'goals-get-error:' + view.__error.slice(0, 120), pid }); continue; }
    if (!view) { ledger._clear(p.sessionId, 'no-goal'); out.skipped += 1; continue; }
    if (view.phase !== 'active') { ledger._clear(p.sessionId, `phase:${view.phase}`); out.skipped += 1; continue; }
    if (view.activation === 'armed') { ledger._clear(p.sessionId, 'already-armed'); out.skipped += 1; continue; }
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
      out.failed += 1;
      appendFailureRow(ledger._ledgerPath, { at: new Date().toISOString(), event: 'goal-resumed', sessionId: p.sessionId, goalId: p.goalId, resumed: false, reason: 'resume-error:' + String(error?.message ?? error).slice(0, 120), pid });
    }
  }
  return out;
}
