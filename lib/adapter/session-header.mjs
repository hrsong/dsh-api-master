/**
 * dsh-api-master — DSH 宿主插件：恢复态会话头读取（双底座自适应）
 *
 * Copyright (c) 2026 hrsong
 * SPDX-License-Identifier: MIT
 * License text: see LICENSE in the package root.
 */
/**
 * lib/adapter/session-header.mjs —— 恢复态读一项会话头（不附着、不恢复冷会话）。
 *
 * 宿主会话查询接口的可用形态：
 * · inspectSession(sessionId, read, signal)：回调拿到的 session 带 .header；
 * · 0.3.0 起该接口从引擎公开面移除，替代面有两个：
 *   observeSession(sessionId, options = {}) 返回 observation lease：lease.header 是会话头，
 *   释放靠 lease[Symbol.dispose]（没有具名 release()/dispose()；retain() 是复制 lease，不是释放）；
 *   readSession(sessionId) 返回 { session: <cloned header>, inheritedEventCount, events }，字段名是 session。
 *
 * 探测顺序固定：
  * inspectSession → observeSession → readSession → 抛原错误 sessionQuery 服务不可得（待重试）。
 * 三者都缺席时调用方 active-comm.resolveParentChain 按「读不到」降级，下一轮重试再读。
 */

const UNAVAILABLE = 'sessionQuery 服务不可得（待重试）';

/** 三个分支共用同一返回形状：{id, parentSession, origin, delegationDepth, agentPreset}；无会话头 → null。
 * agentPreset＝会话创建头里记的预设名（宿主恢复子代理时按它查预设登记表）。 */
export function headerOfSession(source) {
  const h = source?.header ?? source?.session; // readSession 返回 { session: header }
  if (!h || typeof h !== 'object') return null;
  return { id: h.id, parentSession: h.parentSession, origin: h.origin, delegationDepth: h.delegationDepth, agentPreset: h.agentPreset };
}

/** 释放 observation lease（仅 [Symbol.dispose]；兜底链兼容其他实现）。释放失败不影响已读到的头。 */
function releaseLease(lease) {
  if (!lease || typeof lease !== 'object') return;
  try {
    const disposeSymbol = typeof Symbol === 'function' ? Symbol.dispose : undefined;
    if (disposeSymbol !== undefined && typeof lease[disposeSymbol] === 'function') { lease[disposeSymbol](); return; }
    if (typeof lease.release === 'function') { lease.release(); return; }
    if (typeof lease.dispose === 'function') lease.dispose();
  } catch { /* 已释放/宿主实现异常：读头结果不受影响 */ }
}

/** 读一项会话头（纯函数面：服务由调用方每次现取后传入，本函数不缓存服务、不改调用方导出面）。 */
export async function readSessionHeaderWith(svc, sessionId) {
  if (!svc) throw new Error(UNAVAILABLE);
  if (typeof svc.inspectSession === 'function') {
    return svc.inspectSession(sessionId, (session) => headerOfSession(session));
  }
  if (typeof svc.observeSession === 'function') {
    const lease = await svc.observeSession(sessionId, { projectionMode: 'none' });
    try { return headerOfSession(lease); } finally { releaseLease(lease); }
  }
  if (typeof svc.readSession === 'function') {
    return headerOfSession(await svc.readSession(sessionId));
  }
  throw new Error(UNAVAILABLE);
}
