# DESIGN 1.0.20 — 目标台账与启动 resume（dsh-api-master）

> 版本：**1.0.20**
> 日期：2026-12-28
> 主题：宿主重启后，处于 active 状态的目标丢失续轮授权（activation 被重置为 disarmed）；1.0.20 为目标建立台账，并在启动时逐个重新武装。

## 1. 问题

宿主的目标（goal）有两层状态：

| 层 | 存在哪 | 重启后 |
|---|---|---|
| 持久态：objective、phase（active/paused/blocked/complete）、revision、已跑轮数 | 会话日志的 `goal` projection | **保留** |
| 激活态：activation（armed/disarmed） | **仅进程内存**（`dsh-goal` `runtimeStates`） | **一律变 disarmed** |

`dsh-goal/lib/index.js:602-604`：`ctx.on("agent/created", ({agent}) => this.setActivation(agent.session, "disarmed"))`——每次宿主重启、每个 agent 被重建时都强制解除武装。要重新续轮必须有人调 `goals.resume(agent, {id, revision})`。

api-master 1.0.19 及之前的 resume **只有一条路**：挂在「活跃通信残留」恢复的尾巴上（`active-comm.mjs:685 tryResumeGoal`，由 `index.js:1526 resumeGoalForRecovery` 注入）。**没有在飞请求的会话进不了残留台账 → 不恢复 → 不点火 → 目标永远 disarmed**。

宿主不提供「列出所有 active 目标」的接口：`goals` 服务只有 `get(agent)`（要求传 live agent）、`resume(agent, ref)`，状态经 `goalProjectionHandle.stateOf(session)` 读取——没有跨会话枚举面。

## 2. 方案

### A. 目标台账（新文件 `lib/adapter/goal-ledger.mjs`）

**登记来源**：订阅 `session/event`，只认 `event.type === 'goal/change'`（宿主在每次 goal 变更时写入，payload 见 `dsh-goal:121-160`）：

- `operation !== 'clear'` 且 `goal.phase === 'active'` → 登记一行：`{at, sessionId, goalId, revision, roundsStarted, maxGoalRounds, pid}`。**不存 objective 正文**（与活跃通信台账同口径：不落对话内容）。
- `operation === 'clear'` 或 `goal.phase !== 'active'`（paused/blocked/complete）→ 该会话的活跃记录**出清**（标 `clearedAt` + `reason`，行保留以便对账）。

**落盘**：`<DSH_HOME>/data/plugins/api-master/api-master-goals.jsonl`（经 `state-path.mjs` 统一解析，路径可注入，与现有 `LEDGER_FILE` 同机制）。只追加，不改写旧行。

**内存索引**：`Map<sessionId, {goalId, revision, roundsStarted, maxGoalRounds, pid, at}>`——出清即删。

### B. 启动点火 resume（改 `index.js` 的 `kickScheduler.run`）

与现有残留扫描**同节拍**（启动立即首批 + 500ms 短链 + 30s 巡检，`kick-schedule.mjs`）。每批多做一步 `resumePendingGoals()`：

对台账里每条**活跃记录**：
1. `pid === process.pid` 且会话 agent 活着 → 跳过（本进程自己登记的，宿主自己管武装）。
2. `resolveAgent(sessionId)` 拿活 agent（拿不到 → 本批跳过，留下批）。
3. `goals.get(agent)`：无目标 / `phase !== 'active'` / `activation === 'armed'` → 出清或跳过。
4. `roundsStarted >= maxGoalRounds` → 不 resume，出清标 `exhausted`。
5. **否则 `goals.resume(agent, {id, revision})`** → 记一行 `goal-resumed`（含 `resumed:true/false` 与原因）；成功即出清该条。
6. 子代理会话（有 parentSession）**不单独 resume**：其 agent 由父链冷恢复重建，重建时 `agent/created` 会再 disarmed 一次，由父恢复后的钩子注入路径 `tryResumeGoal` 处理（现有机制）。

**不向会话注入消息**：resume 只恢复宿主的续轮授权，由宿主目标机制自己拉起下一轮——不调用 followup/steer，也不 append 任何消息。

**错误不抛**：任何一步失败只记台账行，不影响同批其它条目；下一拍重试。

### C. 端点

`activeComms.interrupted` 旁新增只读端点 **`goals.pending`** → `{ pending: [{sessionId, goalId, revision, roundsStarted, maxGoalRounds, pid, at}], scannedAt }`，供面板/探针看「待 resume 的目标」。

### D. 测试

新增 10 条自动化测试（目标台账与启动 resume 套件）：

| # | 场景 |
|---|---|
| ① | goal/change(active) 事件 → 台账登记一行、索引有该会话；不存 objective 正文 |
| ② | goal/change(clear / paused / blocked / complete) → 出清、索引无 |
| ③ | 模拟重启（新 pid、台账里是死进程登记的 active 记录）：`resumePendingGoals()` 调 `goals.resume` 一次、记 `goal-resumed resumed:true`、索引出清，且 activation 从 disarmed 回到 armed |
| ④ | 本进程登记的记录不 resume |
| ⑤ | `roundsStarted >= maxGoalRounds` → 不 resume、出清标 exhausted |
| ⑥ | 有 parentSession 的子代理记录 → 不单独 resume |
| ⑦ | resolveAgent 拿不到 → 不 resume、记录保留给下一拍 |
| ⑧ | 端点 `goals.pending` 返回 pending 列表与 scannedAt |
| ⑨ | 端点 `goals.pending` 经 `createApiHandler` 可达（回归：曾因引用未绑定变量返回 HTTP 500） |
| ⑩ | resume 内部同步重登记（宿主在 `goals.resume` 里同步 append `goal/change` 并广播 `session/event`）→ 新进程那条记录保留，下一次重启仍能捡到 |

说明：1.0.19 中没有 `lib/adapter/goal-ledger.mjs`——本套件在 1.0.19 上加载即报模块不存在（新功能的「旧版本无此行为」证据）；③ 是行为级断言（mock goals 服务的 activation 由 disarmed 变 armed）。

### E. 文档

- 本文件 `docs/DESIGN_1.0.20_GOAL_RESUME.md`。
- `CHANGELOG.md` 1.0.20 条目（用户视角：重启后 active 目标自动续轮）。
- `README.md` / `README.en.md`：「它能帮你做什么」加一行；「怎么确认它在工作」加一条（启动日志 `[api-master] 目标续轮：N 个 active 目标已重新武装`，与 `lib/index.js` 实际输出一致）；「数据存在哪」「更多」与 config 示例同步。

## 3. 边界 / 不做

- 不改宿主 `dsh-goal`；不发用户消息；不碰压缩（compaction）逻辑。
- 目标台账只增不删历史行（出清=追加 cleared 行）。
- 不存 objective 正文。

## 4. 涉及文件

| 文件 | 改动 |
|---|---|
| `lib/adapter/goal-ledger.mjs` | **新增**：台账读写 + `resumePendingGoals(deps)` 纯函数 |
| `lib/index.js` | 订阅 `session/event` 登记；`kickScheduler.run` 加 resume 步；端点 `goals.pending`；dispose 清理 |
| `package.json` | `files` 加 `docs/DESIGN_1.0.20_GOAL_RESUME.md`；`scripts.test` 加新测试；version 1.0.20 |
| `tests/`（新增一条测试套件） | **新增**：目标台账与启动 resume 的 10 条测试 |
| `docs/DESIGN_1.0.20_GOAL_RESUME.md` | **新增**（本文件） |
| `CHANGELOG.md`、`README.md`、`README.en.md` | 1.0.20 条目 |
