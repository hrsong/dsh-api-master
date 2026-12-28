# DESIGN 1.0.22 — 目标续轮的契约收尾与启动时序修复

> 版本：**1.0.22** ｜ 日期：2026-12-28 ｜ 前置：`DESIGN_1.0.20_GOAL_RESUME.md`、`DESIGN_1.0.21_GOAL_RESUME_FIXES.md`

## 1. 背景

1.0.21 在隔离的真实 DSH 宿主上验证了「宿主重启后，进行中的目标自动重新武装并续轮」（进程日志、目标台账、activation、会话转录、模型请求计数五个面同时命中）。本版处理四处遗留问题：

1. **`{error}` 包装未识别**：1.0.21 的解包只认 `{agent}` 包装与裸对象；宿主 `resolveAgent` 的另一种合法返回 `{error: RemoteError}` 会落到「当作裸 agent」分支，被传进 `goals.get`，抛出的却是 `agent "undefined" is not live in this registry`，真实的错误码（`session/not-found`、`session/agent-busy`、`session/writer-held`、`gateway/internal`）被吞掉。
2. **生效时延过长**：隔离宿主两次实测 spawn→armed 分别为 48.2 s 与 49.7 s；armed 时刻恰好等于「插件 apply 后 30 s 巡检」那一拍，首拍既没有成功行也没有失败行、stderr 无警告。原因是 apply 首拍 `ctx.get('goals')` 尚未就绪，旧判断直接跳过，且该拍返回的待重试数为 0，不会续 500ms 短链，只能空等 30 s 巡检。
3. **残留点火路径的 `resumeGoal` 未接线**：`kickRecoveredSessions` 不接受 `resumeGoal` 参数，`tryResumeGoal` 只在 `recoverInterruptedComms`（`deps.resumeGoal`）里存在；主会话残留被点火后，其已失去续轮授权的 active 目标不会被重新武装。
4. **子代理自有目标记录永久挂起**：台账里 `parentSession` 非空的记录在 `resumePendingGoals` 里每拍都被 `skipped`，从不出清，`goals.pending` 清单永远挂着它。

## 2. 宿主契约（依据：宿主包源码）

- `sessionController.resolveAgent(sessionId)` 的返回类型只有两种（`@deepseek-ai/dsh-api-session-controller/src/agent.ts:87-92`）：

  ```ts
  type ApiSessionAgentResult =
    | { readonly agent: Agent }
    | { readonly error: ApiSessionAgentError }   // RemoteError<'session/not-found' | 'session/agent-busy' | 'session/writer-held' | 'gateway/internal'>
  ```

  实现 `resolve()` 整段 `try/catch`，任何异常都被包成 `{error}` 返回，不向外抛（同文件 `:165-211`）。因此不存在「返回裸 Agent」或「直接抛错」的宿主形态；裸对象分支只用于兼容桩与旧实现。
- **`resolveAgent` 拿不到子代理（`origin === 'subagent'`）的 agent**：
  - `hasApiSessionSubagentOwner(session)` 判 `session.header.origin === 'subagent'`（`:99-101`）；
  - 活实例出口 `liveAgent()` 返回 `{error: {code:'session/agent-busy', message:'session "<id>" is owned by subagent routing'}}`（`:278-284`）；
  - 已附着会话同样直接返回 `agent-busy`（`:171-174`）；
  - 冷恢复出口 `resumeObserved()` 对 `origin === 'subagent'` 抛 `ApiSessionSubagentOwnership`（`:307-309`），被 `resolve()` 捕获后转成同一个 `{error: session/agent-busy}`（`:191-193`）。
  - 子代理会话只在宿主子代理路由 `subagents.prompt → restoreTarget` 路径上重建，重建后的 agent 仍归子代理路由所有。对子代理自身会话号调用普通 `resolveAgent(childSid)` **在活与冷两种状态下都只会得到 `{error: session/agent-busy}`**，与树根是否存活无关。

## 3. 改动

### A. `unwrapResolvedAgent(found)`（`lib/adapter/goal-ledger.mjs`，导出）

| `found` 形态 | 返回 |
|---|---|
| 非对象 / `null` / 数组 | `{ok:false, reason:'agent-unreachable'}` |
| 含 `agent` 键，且 `found.agent` 是非数组对象（非空对象） | `{ok:true, agent: found.agent}` |
| 含 `agent` 键，但 `found.agent` 是 `undefined`/`null`/原始值/数组 | `{ok:false, reason:'agent-unreachable'}` |
| 同时含 `agent` 与 `error` 键 | 按上两行先看 `agent`（`agent` 键优先） |
| 否则含 `error` 键 | `{ok:false, reason:'resolve-error:' + 文本}`，文本取 `error.code` → `error.message` → `String(error)`，截 120 字符 |
| 其它对象（兼容桩/旧实现直接返回裸 Agent） | `{ok:true, agent: found}` |

- `resumePendingGoals` 改用该函数返回值：`ok:false` 时记 `out.failed += 1` 与台账失败行，失败原因原样写 `unwrapped.reason`（`agent-unreachable` 或 `resolve-error:<真实码>`）；`{error}` 包装绝不送进 `goals.get`。`resolveAgent` 调用本身抛错时归一为 `agent-unreachable`。
- `resumePendingGoals` 的返回对象新增 `failures: [{sessionId, reason}]`（本轮需要重试的失败条目的原因，供上层按原因限量打日志；原 `scanned/resumed/exhausted/skipped/failed` 字段不变）。`exhausted` 已出清、不需要重试，不计入 `failures`（`out.exhausted` 仍计数，台账仍写 `goal-resumed resumed:false reason:'exhausted'`）。

### B. 启动即武装（`lib/index.js`）

- 目标续轮使用**独立的节拍器实例** `goalKickScheduler = createKickScheduler({ shortChainMax: 120, run })`，与残留点火的 `kickScheduler` 各自独立：各自的 `inFlight`、短链计时器、巡检计时器、`run`；残留恢复慢或抛错不影响目标续轮，反之亦然。`dispose` 同时停止两者。
- `run()` 每拍：
  1. 先 `clearSubagentOwnedGoals(goalLedger, process.pid)`：把「非本进程 pid 且 `parentSession` 非空」的子代理旧记录无条件出清（`goal-cleared reason=subagent-owned`），不依赖宿主服务是否就绪（见 D 与 §3.E）。
  2. `retryable = goalLedger.pending().filter(p => p.pid !== process.pid && !p.parentSession).length`；为 0 → 返回 0（不试探服务、不打日志）。
  3. 现取 `goals`（`get`/`resume` 可调）与 `sessionController`（`resolveAgent` 可调）。任一未就绪 → 按 key `service-not-ready` 限量 `console.warn`，返回 `retryable`（>0 → 续短链）。
  4. 就绪 → `await resumePendingGoals({ ledger: goalLedger, goals: gsvc, resolveAgent: resolveAgentForKick, pid: process.pid })`；`resumed > 0` 时打成功行 `[api-master] 目标续轮：N 个 active 目标已重新武装…`；对 `failures` 按 `failed:<reason>` 限量 `console.warn`；返回调用后的剩余 `retryable` 数（成功重登记为当前 pid / 已出清 / 无待办 → 0，短链停）。
  5. 整批异常 → 按 `exception:<msg>` 限量 `console.warn`，返回剩余 `retryable`。
- 上限：`shortChainMax = 120`、默认间隔 500ms → 首拍立即，之后 500ms 一拍直至第 120 拍（约 59.5 s）；之后由该调度器自带的 30 s 巡检接力。成功或没有可重试目标即停。
- 日志限量：
  - `console.warn`（stdout/stderr）按 key（`service-not-ready`、`failed:<reason>`、`exception:<msg>`）60 s 内至多一行；
  - 成功日志只在 `resumed > 0` 时每拍一行（成功即通常只有一行）；
  - 台账失败行仍由 `appendFailureRow` 按 `sessionId + reason` 60 s 内至多一行。
- 残留点火的 `kickScheduler` 回调保持原有节拍与语义（`unresolved` 才续短链，默认 `shortChainMax = 20`），仅移除了原先嵌在其内的目标续轮代码块。

### C. `resumeGoal` 接线

- `kickRecoveredSessions` 新增可选参数 `resumeGoal`，形状与 `recoverInterruptedComms` 的 `deps.resumeGoal` 一致：`resumeGoal(agent, sessionId) → {resumed:true, id, revision}` 或 `{resumed:false, reason}` / `{resumed:false, error}`。未注入时 no-op。
- 主会话残留 `live.followup/steer` 成功后调用 `await tryResumeGoal(live, seed)`：
  - 结果记入 `out.goalResume`（`[{sessionId, ...结果}]`，`out` 原 `kicked/unresolved/resumed` 不变）；
  - `resumed:true` → `[api-master] 会话 <sid> 的 active 目标已重新武装（goal <id>）`；
  - `resumed:false` 且 reason 不是 `no-goal` / `not-active` / `already-armed` → `console.warn` 一行；
  - 超时（`resolveTimeoutMs`）或抛错 → `{resumed:false, error}`，不阻断点火。
- `index.js` 的 `kickRecoveredSessions` 调用传入 `resumeGoal: resumeGoalForRecovery`。该函数在同文件更靠前的位置定义（早于两个调度器的创建），形参 `(agent, sessionId)`，返回 `{resumed:true, id, revision}` 或 `{resumed:false, reason|error, ...}`，与 `kickRecoveredSessions` 期望形状一致；注入路径（`setResumeGoalForInjection`）继续使用同一个函数。
- 子代理残留分支（`promptSubagent` 冷恢复子树）不调用 `resumeGoal`：该分支恢复的是子代理自身，其自有目标不归普通 `resolveAgent` 通道；树根若有 active 目标，由 B 的台账续轮负责。

### D. 子代理自有目标

- 依据 §2，子代理会话不能经 `resolveAgent(childSid)` 单独恢复——活与冷都返回 `{error: session/agent-busy}`，与树根是否存活无关。因此选「保留跳过，但出清并标清原因」：
  - `resumePendingGoals` 遇到 `parentSession` 非空的记录：不调 `resolveAgent`、不调 `goals.get`/`goals.resume`；
  - `ledger._clear(sessionId, 'subagent-owned')` → 追加一行 `{"event":"goal-cleared","sessionId":…,"reason":"subagent-owned"}`，并从索引删除；`out.skipped += 1`；
  - 下一拍不再扫到它（零新增行），`goals.pending` 端点不再永久挂起。原因常量导出为 `SUBAGENT_GOAL_CLEAR_REASON = 'subagent-owned'`（`lib/adapter/goal-ledger.mjs`）。
- 边界：子代理自有的 active 目标在宿主重启后不经本插件的普通续轮路径武装；若需恢复，须宿主子代理路由提供自己的目标恢复入口（不在本版本范围）。

### E. 复核补充修正（运行态 D、竞争窗口 R、exhausted 误报）

1. **D 在 apply 运行态生效**：仅有子代理旧记录时，`goalRetryableCount()` 过滤掉 `parentSession` 记录会得 0，旧写法在调用 `resumePendingGoals` 前就 `return 0`，出清从未执行。现在 `goal-ledger.mjs` 导出 `clearSubagentOwnedGoals(ledger, pid)`：遍历 `ledger.pending()`，对 `p.pid !== pid && p.parentSession` 的记录执行 `_clear(p.sessionId, SUBAGENT_GOAL_CLEAR_REASON)`（`goal-cleared reason=subagent-owned`），幂等、不依赖 `goals`/`sessionController`；`goalKickScheduler.run` 开头无条件调用它，然后再用只含主记录的 `retryable` 决定是否探服务/返回 0。子代理记录出清时对 `resolveAgent`/`goals.get`/`goals.resume` 零调用。
2. **R 竞争窗口不误清当前记录**：`resumePendingGoals` 在 `await resolveAgent` 挂起期间，另一路径（同会话残留恢复的 `tryResumeGoal`、外部 resume 等）可能已先 `goals.get → goals.resume` 并同步 `session/event` 把台账重登记为「当前 pid、新 revision」。恢复后 `goals.get` 看到 `activation==='armed'` 进入 `already-armed` 分支时，先 `const cur = ledger._peek(p.sessionId)`：仅当 `cur && cur.pid === p.pid && cur.revision === p.revision`（仍是本条旧记录）才 `_clear(p.sessionId,'already-armed')`；若索引已变成当前 pid 的新 revision，则**保留新记录**（不 clear、不写失败行、不刷屏，`out.skipped += 1`），下一次重启 `loadFromLedger` 仍能载入该目标凭据。
3. **exhausted 不再触发「待重试」**：`exhausted` 分支不再向 `out.failures` 推送，`out.exhausted` 仍 +1、台账仍写 `goal-resumed resumed:false reason:'exhausted'` 结果行，上层不再对已出清目标打 `待重试（exhausted）` 警告。

## 4. 测试

| 测试文件 | 新增用例 | 覆盖 |
|---|---|---|
| `tests/adapter/goal-resume.test.mjs` | ⑬ | `unwrapResolvedAgent` 契约：`{agent}`/`{error}`/裸对象/非对象/空 agent/截 120/`agent` 键优先 |
| 同上 | ⑭ | `resolveAgent` 返回 `{error: session/writer-held}`：`goals.get` 不被调、台账写 `resolve-error:session/writer-held`、记录保留、错误消失后可 resume |
| 同上 | ⑮ | 子代理自有目标：不调 `resolveAgent`/`goals.resume`，出清 `goal-cleared reason=subagent-owned`，`pending` 不再含它，下一拍零新增行 |
| 同上 | ⑯ | 竞争窗口 R（直接调用）：deferred `resolveAgent` 挂起期间另一路径 `goals.resume` 并同步重登记（pid 2000、rev4）→ `pending` 仍含 `{pid:2000,revision:4}`、无 `goal-cleared already-armed`、无失败行、直接 resume 只 1 次、下次重启可载入 rev4；对照：仍是旧记录时 `already-armed` 照旧出清 |
| 同上 | ⑰ | `exhausted`：`out.exhausted=1`、`out.failed=0`、`out.failures=[]`、不 resume、记录出清、台账仍记 `reason:'exhausted'` |
| `tests/adapter/goal-resume-wiring.test.mjs`（新增，apply 级，真时钟 500ms 短链） | B0 | 空台账 + 服务未就绪：不空转、不打「目标续轮」日志 |
| 同上 | B1 | 首拍服务未就绪 → 500ms 级快速重试；服务就绪后秒级武装（< 6 s，30 s 巡检之前）；`service-not-ready` 日志同原因只 1 行；成功只 resume 一次、成功行 1 行 |
| 同上 | B2 | 残留会话的 `resolveAgent` 挂起 1.5 s（占住残留点火批）时，目标仍在它返回之前武装（两个节拍互不阻塞） |
| 同上 | B3 | `resolveAgent` 连续 3 次返回 `{error}` 再成功：共调 4 次（500ms 级重试）、期间 `goals.get` 0 次、台账失败行 1 行且 reason=`resolve-error:session/writer-held`、stderr 同因警告 1 行、成功后 1 行成功日志 |
| 同上 | C | 残留点火接线：`apply` 的 `kickRecoveredSessions` 收到 `resumeGoalForRecovery`，主会话残留点火后原有 active 目标被重新武装（`goals.resume` 1 次、activation 回 armed） |
| 同上 | D2 | apply 运行态：台账仅一条旧 pid 子代理记录（`parentSession` 非空）→ 出清 `goal-cleared reason=subagent-owned`、`goals.pending` 空、`resolveAgent`/`goals.get`/`goals.resume` 零调用、无失败行、不重复写行 |
| 同上 | B5 | apply 运行态：唯一旧记录已耗尽 → 出清 `exhausted`、不 resume、无 `待重试（exhausted）` 警告、pending 空 |
| 同上 | R1 | apply 运行态：台账旧记录 + 同会话残留恢复并存 → 残留点火 `tryResumeGoal` 先 `goals.resume` 并同步重登记（当前 pid、rev4）；挂起的目标续轮恢复后 `already-armed` 分支不清新记录；`goals.pending` 仍含 rev4、下次重启可载入、直接 resume 只 1 次、无失败行、后续拍也不清 |
| `tests/adapter/active-comm.test.mjs` | 「启动点火的目标续轮接线（1.0.22）」 | `kickRecoveredSessions({resumeGoal})` 点火后调 `resumeGoal(liveAgent, sid)` 一次并记入 `out.goalResume`；未注入 no-op；抛错/`no-goal` 不阻断点火 |

- 既有 ①–⑫ 全部保持通过；其中 ⑥「有 parentSession 的子代理记录 → 不单独 resume」语义不变（仍不 resume），新增的出清行为由 ⑮ 与 D2 覆盖。`resumePendingGoals` 返回对象多出 `failures` 数组，既有字段不变（`exhausted` 不在其中）。
- 最终用例数：`goal-resume.test.mjs` 17 条；`goal-resume-wiring.test.mjs` 9 条（含清理）；`active-comm.test.mjs` 56 条。

## 5. 边界

- 日志节流表（`goalRetryLogAt`、台账 `failureRowAt`）均在进程内：重启后同会话/同原因的首次记录仍会写出。
- 若 `goals`/`sessionController` 超过约 60 s 仍未就绪：500ms 短链停，回落该调度器每 30 s 巡检；台账失败行与 `service-not-ready` 日志仍按 60 s 一行。
- 非「未就绪」类的持续失败（例如会话文件短时不可读返回 `gateway/internal` 或 `session/not-found`）不在本版自动出清，保留记录并按短链→巡检重试，日志/台账限量。
- 不改宿主包；`goals.resume` 的调用语义不变（`ref` 取刚读到的 `view.id/revision`，`goals.get` 与 `goals.resume` 之间无 `await`）。
- 1.0.20 的边界「成功武装后若宿主重建 agent 再被 disarmed，本进程不再重武装」未在本版处理。

## 6. 涉及文件

| 文件 | 改动 |
|---|---|
| `lib/adapter/goal-ledger.mjs` | 新增 `unwrapResolvedAgent`、`SUBAGENT_GOAL_CLEAR_REASON`、`clearSubagentOwnedGoals`；`resumePendingGoals` 用解包结果/记真实错误码/`failures`（不含 exhausted）；子代理记录出清；`already-armed` 竞争窗口守卫 |
| `lib/adapter/active-comm.mjs` | `kickRecoveredSessions` 接受 `resumeGoal`，主会话点火后调用，结果记 `out.goalResume` |
| `lib/index.js` | 目标续轮独立 `goalKickScheduler`（500ms 短链至多 120 拍→30s 巡检）、每拍先 `clearSubagentOwnedGoals`、限量日志；`kickRecoveredSessions` 调用传 `resumeGoal: resumeGoalForRecovery`；`dispose` 停新调度器 |
| `tests/adapter/goal-resume.test.mjs` | 追加 ⑬⑭⑮⑯⑰ |
| `tests/adapter/goal-resume-wiring.test.mjs` | 新增（B0/B1/B2/B3/C/D2/B5/R1） |
| `tests/adapter/active-comm.test.mjs` | 追加 kick resumeGoal 接线用例 |
| `package.json` | version 1.0.22；`files` 加本文件；`scripts.test` 加入新测试文件 |
| `docs/DESIGN_1.0.22_GOAL_RESUME_FIXES.md` | 新增（本文件） |
| `CHANGELOG.md` | 1.0.22 条目 |

## 7. 实测读数

### 7.1 隔离真实宿主（DSH 0.2.2-rc.5；profile 仅含 base + web-app + dsh-api-master + 观察探针；模型走本地离线 mock）

- 候选：`git archive 3d25d5a` 导出后安装，`installed: 1.0.22`；观察窗参数 `--window-ms 42000 --blind-ms 36000 --stop-early-after-resumed-ms 6000`（前 36 s 不调用探针 `/goal`）。
- 重启前：pid 46572，`phase=active activation=armed revision=1 roundsStarted=5 maxGoalRounds=200`；`residualAfterKill: []`；mock 请求 5 次。
- 重启后新进程 pid 22768：
  - `startedAt 03:39:37.069Z` → 台账 `goal-resumed resumed:true pid:22768 reRegistered:true` 在 `03:39:46.728Z` → **spawn→armed = 9.659 s**（此前 1.0.21 两场为 48.2 s / 49.7 s）。harness 的 healthy 轮询在 `msSinceStart = 10999` 时返回（约 `03:39:48.068Z`），即武装发生在其判定 healthy 之前约 1.3 s。
  - 进程输出（stdout，非探针行）：`[api-master] 目标续轮：1 个 active 目标已重新武装` 1 行；stderr 仅 1 行 `[api-master] 目标续轮：服务尚未就绪（goals 未就绪；待续 1 个目标），500ms 级快速重试中（同原因每分钟至多一行）`（apply 首拍；之后 500ms 级重试成功，无重复行）。
  - 目标台账 3 行（无失败行）：旧 pid `goal-registered rev=1 roundsStarted=0` → 新 pid `goal-registered rev=2 roundsStarted=5` → `goal-resumed resumed:true pid=22768 reRegistered:true`。
  - 会话转录：`goal/change` = seq 3 `create rev=1`、seq 55 `resume rev=2 roundsStarted=5`；`goalRoundMessages` 共 52 条（round 1..52，round 6 起因 `resume rev=2`）；`startedAt` 后 42 s 观察窗内 `roundsStarted` 由 5 增至 52，mock 总请求 52 次、其中重启后 47 次。
  - 判定（report.json → verdict）：`label: RESUMED`，`autoResumedAfterRestart: true`，`allSuccessCriteria` 6 项（`logResumeLinePresent / ledgerGoalResumedTrue / activationArmedAfterRestart / roundsAdvancedAfterRestart / mockRequestAfterRestart / newGoalRoundMessageAfterRestart`）全部 `true`。
  - 清理：`residualHostPids: []`、`refused: []`，host/probe/mock 三端口 57711/57712/57713 `listening:false`。

### 7.2 全量测试（提交 3d25d5a 的树）

| 平台 | 步骤 | 结果 |
|---|---|---|
| Windows（Node v24.22.3，npm 11.19.1） | 仓库内 `npm test`（22 个测试文件） | exit=0，tests 708 / pass 708 / fail 0，约 142.6 s |
| WSL ext4（Node v22.14.0，npm 10.9.2，`git archive` 导出到 `/tmp` 全新目录） | `npm ci` → `npm test` | `npm ci` exit=0；`npm test` exit=0，22 个测试文件，tests 708 / pass 708 / fail 0 |

### 7.3 复核补充修正后的隔离真实宿主复测（提交 `67a55cd`）

- 候选：`git archive 67a55cd` 导出后安装，`installed: 1.0.22`；run 目录 `runs\v1023-impl`；端口 host/probe/mock = 50100/50101/50102；观察窗参数同上。
- 重启前：pid 20452，`phase=active activation=armed revision=1 roundsStarted=5 maxGoalRounds=200`；`residualAfterKill: []`；mock 请求 5 次。
- 重启后新进程 pid 40068：
  - `startedAt 2026-12-28T04:00:11.685Z` → 台账 `goal-resumed resumed:true pid:40068 reRegistered:true` 在 `04:00:20.422Z` → **spawn→armed = 8.737 s**；`probe-apply 04:00:18.856Z` → armed 1.566 s；harness healthy 轮询 `msSinceStart = 9988` 返回（约 `04:00:21.673Z`），armed 早于其判定 healthy 约 1.25 s。
  - stdout 非探针行 1 行 `[api-master] 目标续轮：1 个 active 目标已重新武装`；stderr 非探针行仅 api-pool 基线 WARN 1 行 + `[api-master] 目标续轮：服务尚未就绪（goals 未就绪；待续 1 个目标），500ms 级快速重试中（同原因每分钟至多一行）` 1 行。
  - 台账 3 行、无失败行：旧 pid `goal-registered rev=1 roundsStarted=0` → 新 pid `goal-registered rev=2 roundsStarted=5` → `goal-resumed resumed:true pid:40068 reRegistered:true`。
  - 转录与轮次：`goal/change` seq 3 `create rev=1`、seq 55 `resume rev=2 roundsStarted=5`；`goalRoundMessages` 共 53 条（末条 `seq=484 round=53 rev=2`）；`roundsStarted` 5→53；mock 总请求 53、重启后 48。
  - `verdict`：`label: RESUMED`，`allSuccessCriteria` 6 项全部 `true`。
  - 清理：`killed` host pid 40068（`gone:true portClosed:true`）与 mock pid 62816；`refused: []`；三端口 `listening:false`；`residualHostPids: []`。

### 7.4 复核补充修正后的全量测试（提交 `67a55cd` 的树）

- 补充用例先在 `cab09ef` 上验证为红：`goal-resume.test.mjs` tests 17 / pass 15 / fail 2（⑯「不得清掉刚重登记的当前记录」、⑰「exhausted 不得进 failures」）；`goal-resume-wiring.test.mjs` tests 9 / pass 6 / fail 3（D2 运行态未出清仅剩子代理旧记录、B5 打出 `待重试（exhausted）`、R1 末行 `goal-cleared already-armed` 清掉了重登记记录）；修后两套分别 17/17、9/9 全过。
- Windows（Node v24.22.3，npm 11.19.1）`npm test`：exit=0，22 个测试文件，tests 713 / pass 713 / fail 0，约 141.5 s。
- WSL ext4（Node v22.14.0，npm 10.9.2，`git archive 67a55cd` 导出到 `/tmp` 全新目录）：`npm ci` exit=0；`npm test` exit=0，22 个测试文件，`# tests` 713 / `# pass` 713 / `# fail` 0、`not ok` 行 0。

## 8. 真实宿主环境实测（2026-12-28）

最小隔离宿主（单目标、无子代理）之外，另在一次真实宿主重启后观察到：

- 进程启动后约 60 s（期间会话写句柄被占用，首次 `goals.resume` 返回 `session/writer-held`，按 60 s 节流记录一行并在快速重试链内再次尝试），第二次尝试成功：`api-master-goals.jsonl` 依次出现 `goal-registered`（新进程 pid、新 revision）与 `goal-resumed resumed:true reRegistered:true`，进程输出 `[api-master] 目标续轮：1 个 active 目标已重新武装`。
- 宿主在该次 `resume` 之后发出了该目标的下一轮（`user/message` 的来源为 `goal`，`round` 递增），主会话由该轮继续执行并正常结束。
- 注意：宿主在发出目标轮次前会等待该会话名下的子代理全部空闲；若重启时该会话有子代理仍在运行，目标轮次会延后到子代理树空闲之后才出现（这是宿主调度行为，不是插件未重新武装）。插件在 `resume` 成功时即完成自己的职责。
