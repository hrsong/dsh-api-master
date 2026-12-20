/**
 * dsh-api-master — DSH 宿主插件：全局模型池 + 每对话 API 权限池 + LLM 请求前置钩子
 *
 * Copyright (c) 2026 hrsong
 * SPDX-License-Identifier: MIT
 * License text: see LICENSE in the package root.
 */
/**
 * lib/adapter/kick-schedule.mjs — 启动点火的节拍器
 *
 * 两层节拍：短链每 500ms 跑一批，最多 20 次；之后由 30s 巡检接力，使 unresolved 重试持续进行，
 * attempts 持续增长、lastAt 持续刷新。节拍器自身不含放弃或降级逻辑。
 *
 * 运行状态拆成两件：`inFlight`（此刻是否有一批在跑）与 `chainTimer`（短链计时器，触发即清）。
  * 巡检只在没有批在跑、也没有短链在排时接力，避免一批耗时超过 30s 时叠批并发导致同一会话被重复 prompt。
 *
 * 纯节拍器：不认识台账与宿主，`run(attempt)` 由调用方注入（返回本轮待重试条数），时钟可注入（测试用假时钟）。
 */

/** 短链上限：到这个 attempt 就不再派生 500ms 重试，交 30s 巡检接力。 */
export const KICK_SHORT_CHAIN_MAX = 20;
/** 短链间隔。 */
export const KICK_SHORT_DELAY_MS = 500;
/** 巡检间隔。 */
export const KICK_PATROL_MS = 30 * 1000;

/**
 * 造节拍器。
 * @param {object} deps
 * @param {(attempt:number) => Promise<number|void>|number|void} deps.run 跑一批；返回本轮待重试条数（>0 才续短链）。
 * @param {number} [deps.shortChainMax] 短链上限（缺省 20）。
 * @param {number} [deps.shortDelayMs] 短链间隔（缺省 500）。
 * @param {number} [deps.patrolMs] 巡检间隔（缺省 30000）。
 * @param {{setTimeout,clearTimeout,setInterval,clearInterval}} [deps.timers] 时钟注入（测试用；缺省宿主全局）。
 * @returns {{start, stop, patrol, batch, state}}
 */
export function createKickScheduler({ run, shortChainMax = KICK_SHORT_CHAIN_MAX, shortDelayMs = KICK_SHORT_DELAY_MS, patrolMs = KICK_PATROL_MS, timers = null } = {}) {
  const t = timers ?? { setTimeout, clearTimeout, setInterval, clearInterval };
  const state = { inFlight: false, chainTimer: null, patrolTimer: null, stopped: false, batches: 0, lastAttempt: 0, lastPending: null };
  const unref = (handle) => { try { handle?.unref?.(); } catch { /* 句柄无 unref（假时钟） */ } };
  const doRun = typeof run === 'function' ? run : async () => 0;

  /** 跑一批（attempt＝第几次）。永不 reject；被挡（已停／有批在跑）时直接返回。 */
  async function batch(attempt) {
    if (state.stopped || state.inFlight) return; // 上一批没跑完：不叠批
    state.inFlight = true;
    state.batches += 1;
    state.lastAttempt = attempt;
    let pending = 0;
    try {
      pending = Number(await doRun(attempt)) || 0;
    } catch {
      pending = 0; // run 抛错（调用方约定不抛）：本轮不续短链，由 30s 巡检照常接力
    } finally {
      state.inFlight = false;
    }
    state.lastPending = pending;
    if (state.stopped) return;
    // 未就绪：500ms 后只重试尚未点火的条目（已点火的幂等跳过）；短链到上限后交巡检接力，
    // 重试状态与计数记录在 activeComms.interrupted.unresolved。
    if (pending > 0 && attempt < shortChainMax) {
      state.chainTimer = t.setTimeout(() => { state.chainTimer = null; batch(attempt + 1); }, shortDelayMs);
      unref(state.chainTimer);
    }
  }

  /** 巡检一拍：没有批在跑、没有短链在排才接力（attempt＝上限 → 本批不再派生短链，留待下轮）。 */
  function patrol() {
    if (state.stopped || state.inFlight || state.chainTimer !== null) return; // 让给在跑的批／在排的短链
    batch(shortChainMax);
  }

  /** 启动：立即首批（不等；apply 已在宿主服务装配后）＋周期巡检。 */
  function start() {
    batch(1);
    state.patrolTimer = t.setInterval(patrol, patrolMs);
    unref(state.patrolTimer);
  }

  /** 停：插件卸载时调。清短链计时器与巡检；在跑的那批让它自然收尾（不再派生新批）。 */
  function stop() {
    state.stopped = true;
    if (state.chainTimer !== null) t.clearTimeout(state.chainTimer);
    if (state.patrolTimer !== null) t.clearInterval(state.patrolTimer);
    state.chainTimer = null;
    state.patrolTimer = null;
  }

  return { start, stop, patrol, batch, state };
}
