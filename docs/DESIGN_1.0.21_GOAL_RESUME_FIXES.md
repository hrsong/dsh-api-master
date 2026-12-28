# DESIGN 1.0.21 — 目标续轮在真实宿主上的两处修复

> 版本：**1.0.21** ｜ 日期：2026-12-28 ｜ 前置：`DESIGN_1.0.20_GOAL_RESUME.md`

## 1. 现象（1.0.20 安装到运行中的 DSH 后，一次真实重启的实测）

台账 `api-master-goals.jsonl` 出现两类失败行：

- `agent-unreachable`（会话服务就绪前，预期）；
- `goals-get-error:agent "undefined" is not live` ——把一个 `{ agent: undefined }` 包装直接传给了 `goals.get`。

并且失败行以每 0.5 秒一行的速度写入（10 秒 20 行）。

## 2. 根因

1. 宿主 `sessionController.resolveAgent(sessionId)` 返回 **Agent 本身或 `{ agent }` 包装**（既有恢复代码 `active-comm.mjs` 的解包口径）。1.0.20 的 `resumePendingGoals` 只判断「是对象」，没有解包。
2. `index.js` 把 resume 的 `failed` 计入了点火调度的「待重试数」，触发 500ms 短链连续重试；每次失败都追加一行台账。

## 3. 修法

| 位置 | 改动 |
|---|---|
| `lib/adapter/goal-ledger.mjs` `resumePendingGoals` | 解包：返回值含 `agent` 键 → 取 `found.agent`（非对象则视为拿不到）；否则视为 Agent 本身 |
| `lib/adapter/goal-ledger.mjs` | 失败行节流：同 `sessionId + reason` 60 秒内只追加一行（内存表，进程重启即清；不影响索引与重试） |
| `lib/index.js` 点火回调 | resume 的失败**不再**计入 `unresolved`（不驱动 500ms 短链），由 30 秒巡检重试；残留恢复的短链行为不变 |

## 4. 测试

新增 2 条（套件 10 → 12）：

| # | 场景 |
|---|---|
| ⑪ | `resolveAgent` 返回 `{ agent: <live> }` → 解包后 resume、`goals.get` 收到解包后的 agent；返回 `{ agent: undefined }` → 视为拿不到，`goals.get` 不被调，记 `agent-unreachable` |
| ⑫ | 同一会话连续 8 次失败 → 台账只追加 ≤2 行 |

两条在 1.0.20 代码上为红（复现上述现象），修复后绿。

## 5. 边界

- 节流是进程内的：重启后同一会话的首次失败仍会记一行（这是需要的）。
- `agent-unreachable` 在宿主会话服务就绪前会持续到巡检拿到为止；`goals.pending` 端点可看当前待 resume 清单。
