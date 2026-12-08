# 路由解析链：主对话 / 子代理（用户裁决 2026-12-07 定稿）

> 用户原话（2026-12-07）：「子代理记录赢家是我要求的，目的是保持逻辑一贯性，但是我也明确说了主对话不能采用这个逻辑」
> 「子代理读leader手选槽是兜底！默认用上次的api！」「每一次的判断都应该是独立的，不能受历史信息影响」
> 「子代理默认用上次的 API」= 子代理**自己**上次胜出的（`lastWinners[子代理 sid]`）。

## 原则
- **主对话：每次判断独立，不受任何历史信息影响。** 不读 last-winner 记忆、不读失败记忆、不写记忆。解析链只有：payload 手选 → 槽 → 宿主 model.current → 旧 state。
- **子代理：保持一贯性，默认沿用它自己上次胜出的 API。** 记忆缺失时才兜底读 leader 手选槽。

## 解析链（定稿）

### 主对话（leader）
```
payload 显式 provider/model（用户手选）
  → 宿主 model.current()（用户在面板切换的实时值）
  → mainApis[leaderId] 槽（上次请求写入的 current）
  → 旧单键 state
```
**无记忆分支、无失败记忆甄别。** 手选 payload 恒作为 cur 进队内判定。

### 子代理 / 队友
```
lastWinners[子代理 sid]（自己上次胜出）        ← 默认
  → 兜底：mainApis[leaderId] 槽（leader 手选）
  → 兜底：本请求 payload
  → 兜底：池内全量
```
胜出后写 `lastWinners[子代理 sid]`（只写自己的，不写 leader 的）。

## 写入规则
- `lastWinners[sid]` 只由 **该 sid 自身** 胜出写入（主对话 sid 不写；子代理写自己的）。
- `mainApis[leaderId]` 槽由 leader 请求写入 current（供子代理兜底与等待段跟随）。
- `lastFailureByApi`：**仅用于 UI 展示标注**，不参与任何路由判定。

## 与旧实现差异（本次拆除）
| 旧 | 新 |
|---|---|
| leader 解析链含 last-winner 分支（39fa072）| 删除 |
| leader 入口 A-1 失败记忆置 null（d0f8d15）| 删除 |
| leader 自身写 lastWinners（「leader 也记」）| 删除 |
| 子代理不读记忆，只读槽 | 子代理先读自己记忆，槽降为兜底 |
