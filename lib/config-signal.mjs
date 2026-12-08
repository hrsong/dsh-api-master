/**
 * dsh-api-master — DSH 宿主插件：全局模型池 + 每对话 API 权限池 + LLM 请求前置钩子
 *
 * Copyright (c) 2026 hrsong
 * SPDX-License-Identifier: MIT
 * License text: see LICENSE in the package root.
 */
/**
 * 配置变更信号（设计决定 2026-12-02：「手选模型、会话池、全局池，任何一个依赖项发生变化，都必须触发 continue」）。
 *
 * 机制：模块级版本号 + 等待者集合。三个依赖的写入方（服务端 set 方法／手选模型变更）写成功后调 bumpConfig()，
 * 版本号 +1 并唤醒所有在 sleepConfigSignal 里等待的等待循环；等待循环醒来后重算队列（maintainQueue 每轮现读 store），
 * 队列签名有变即提前结束等待、立即进入下一轮。
 *
 * 设计约束：
 *   · 零依赖、纯内存、有界——等待者集合在唤醒或超时后必定移除，无泄漏面；
 *   · 与 signal（AbortSignal）正交：config 信号只负责「提前醒」，中止仍由 signal 负责；
 *   · 去抖：同一 tick 内多次 bump 合并为一次唤醒（版本号仍逐次递增，等待者按版本比对）。
 */

/** 当前配置版本（单调递增；只用于比对「睡前 vs 醒后」是否变过）。 */
let configVersion = 0;
/** 等待者：Set<() => void>，每个元素是一个 resolve 回调。 */
const waiters = new Set();
/** 最近一次 bump 的时刻（ISO 串；从未 bump 过为 null）。`config.version` 端点带给前端做「变更已发生」的可见锚。 */
let lastBumpAt = null;
/** 最近一次 bump 的来源标签（'sessionPool' / 'modelPool' / 'presetTaskMap' / 'adapters-updated' / 'providers-changed' …；从未为 null）。 */
let lastBumpSource = null;

/** 读当前配置版本号。 */
export function configVersionNow() {
  return configVersion;
}

/** 最近一次 bump 的 ISO 时刻；从未 bump 过返回 null。 */
export function configBumpedAt() {
  return lastBumpAt;
}

/** 最近一次 bump 的来源标签；从未 bump 过返回 null。 */
export function configBumpSource() {
  return lastBumpSource;
}

/** 任一依赖（手选模型／会话池／全局池／映射／宿主模型库变更）写成功后调用：版本 +1，唤醒全部等待者。
 *  幂等无害。source 只做标签（排障与 config.version 透出），不参与判定。 */
export function bumpConfig(source = 'unknown') {
  configVersion += 1;
  lastBumpAt = new Date().toISOString();
  lastBumpSource = source;
  for (const wake of [...waiters]) {
    try { wake(); } catch { /* 单个等待者异常不影响其他 */ }
  }
  waiters.clear();
  return configVersion;
}

/**
 * 可被配置变更打断的睡眠。返回 'config'（配置变了，提前醒）／'done'（睡满）／'aborted'（signal 中止）。
 * @param {number} ms 最长睡多久
 * @param {AbortSignal} [signal] 中止信号
 * @param {number} [sinceVersion] 入睡前的配置版本；醒后若版本已变即返回 'config'
 */
export function sleepConfigSignal(ms, signal, sinceVersion = configVersion) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      waiters.delete(onWake);
      if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
      resolve(outcome);
    };
    const onWake = () => finish('config');
    const onAbort = () => finish('aborted');
    if (signal?.aborted) { finish('aborted'); return; }
    // 睡前版本已落后（bump 发生在调用本函数之前）→ 立即视为配置变更，不等
    if (configVersion !== sinceVersion) { finish('config'); return; }
    timer = setTimeout(() => finish('done'), ms);
    waiters.add(onWake);
    if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** 测试用：清空等待者并重置版本与最近 bump 记录（仅测试环境调用）。 */
export function resetConfigSignalForTest() {
  configVersion = 0;
  waiters.clear();
  lastBumpAt = null;
  lastBumpSource = null;
}
