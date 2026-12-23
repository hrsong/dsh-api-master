# 路由解析链：主对话 / 子代理

> 要点：子代理按自身历史保持逻辑一贯性；主对话每次判断独立，不采用历史胜负记忆。
> 子代理默认用自己上次胜出的 API；读主对话手选槽只作兜底。

## 原则
- **主对话：每次判断独立，不受任何历史信息影响。** 不读 last-winner 记忆、不读失败记忆、不写记忆。解析链只有：payload 手选 → 槽 → 宿主 model.current → 旧 state。
- **子代理：保持一贯性，默认沿用它自己上次胜出的 API。** 记忆缺失时才兜底读主对话手选槽。

## 解析链

### 主对话
```
payload 显式 provider/model（手动选择）
  → 宿主 model.current()（面板上切换的实时值）
  → mainApis[<主对话会话 id>] 槽（上次请求写入的 current）
  → 旧单键 state
```
**无记忆分支、无失败记忆甄别。** 手选 payload 恒作为 cur 进队内判定。

### 子代理 / 队友
```
lastWinners[子代理 sid]（自己上次胜出）        ← 默认
  → 兜底：mainApis[<主对话会话 id>] 槽（主对话手选）
  → 兜底：本请求 payload
  → 兜底：池内全量
```
胜出后写 `lastWinners[子代理 sid]`（只写自己的，不写主对话的）。

## 写入规则
- `lastWinners[sid]` 只由 **该 sid 自身** 胜出写入（主对话 sid 不写；子代理写自己的）。
- `mainApis[<主对话会话 id>]` 槽由主对话请求写入 current（供子代理兜底与等待段跟随）。
- `lastFailureByApi`：**仅用于 UI 展示标注**，不参与任何路由判定。

## 压缩请求（purpose: 'compaction'）

上下文压缩的摘要调用是一次普通 LLM 调用：它带 `purpose: 'compaction'` 和发起压缩的会话 `sessionId`，走上面同一套路由链——身份随会话解析（主对话会话 → 主对话队列；子代理会话 → 子代理队列），任务类型按该会话的预设/角色映射判定，同享模型池、API 切换与重试。

其余带 `purpose` 的后台请求（`session-title`、`auto-review`）不进路由：直接放行宿主原生调用。
