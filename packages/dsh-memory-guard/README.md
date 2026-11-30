# @local/dsh-memory-guard — 会话冷逐出插件（封堵宿主 SessionStore 无界增长）

宿主侧（dsh web 长驻进程）内存封堵插件：周期扫描 `sessions` 服务（`SessionStore`），把**冷会话**经官方拆卸路径逐出内存；后续访问自动从盘恢复。依据：`reports/MEMORY_LEAK_AUDIT.md`（头号嫌疑＝`dsh-session/lib/index.js:1724` 的 `store = new Map()` 终身持有全部活会话、无淘汰，9 小时 780 MB → 2,254 MB）。

## 逐出安全性的前提（必读）

1. **走官方拆卸路径，不是裸删 Map**：每个 store entry 上挂 `detach()`（`dsh-session/lib/index.js:1882-1884`），调用即执行 `detachEntered`（:1901-1908）——与「创建该会话的 fiber 卸载」**完全相同**的拆卸链：`store.delete` → attachments 置空 → `session/disposed` 广播（:1944-1956）。持久化 writer 在该广播里 close 并排干缓冲（`dsh-session-persistence-jsonl/lib/index.js:434-440`）；运行期事件本就经 `enqueueLive` 异步落盘（:421-424）。本插件逐出前还先调公开 `sessions.flush()`（`dsh-session/lib/index.js:1970-1987`）兜底，flush 抛错即放弃本次逐出（记错误行，不重试）。
2. **从盘重载语义（逐出后访问自动恢复）**：GUI/API 消费方在 `agents.get` 与 `sessions.get` 双 miss 时走 `sessionQuery.observeSession`（盘）→ `agents.resume` 重建活会话（`dsh-api-session-controller/lib/index.js:192-217`、`283-317`、`328-378`；`dsh-agent/lib/index.js:589-600`「Load a persisted session and resume an agent on it」）。`prepare` 只在 store 仍持有同 id 时拒绝（`dsh-session:1814`），逐出后无冲突；writer 已随 detach 释放，resume 不受写所有权阻碍。
3. **防误删**：外部逐出后，原创建 fiber 卸载时再触发拆卸会被 `store.get(entry.id) !== entry` 检查挡住（`dsh-session:1903-1904`）——即使同 id 会话已被 resume 重建也不会误删新会话。
4. **冷判定双条件（缺一不逐）**：① `agents.get(sessionId) === undefined`（会话不挂任何活跃 agent——逐出挂活跃 agent 的会话会经 agent-loop 的 `session/disposed → checkReleased` 把 agent 释放掉，`dsh-agent-loop/lib/index.js:1438`）；② 末事件 `time`（空会话取 `header.createdAt`）距今超过 `idleHours`。两条件的数值全部在 config/常量，无隐藏数值。

### 逐出后首次访问的性能代价

被逐出的会话再次打开时走冷读：整份 `session.v4.jsonl.zstd` 解压 → 全事件数组 → 折叠投影（审计 §一.A.5）。瞬时内存峰值＝该会话全量事件（当前最大档 8.1 MB 压缩、解压后数十 MB），折叠完成后释放；表现为「打开旧会话第一次明显慢」。这是用时间换常驻空间的既定取舍——冷会话默认 2 小时无活动，多为已结束的对话。

### 已知边界

- `store` 公开字段与 `entry.detach()` 属「对象上可达但未文档化」的接口面（公开 API 只有 `enter` 返回的 disposer）。dsh-session 升级（当前 0.2.2-rc.1）需复核 `detachEntered` 行为是否变化；本插件每次逐出前后都记台账行，异常形态可从台账直接定位。
- 逐出仅治 `SessionStore`（审计嫌疑 #1）；`session_projcache` 域全量表（#4，慢性 ≈10 MB）不在本插件射程，需上游加淘汰。

## 紧急停用开关（红线合规：不得依赖改代码止血）

满足其一即不注册定时器、扫描直通：

- 环境变量 `MEMORY_GUARD_DISABLE` 非空白；
- 停用标志文件存在（默认 `~/.dsh/memory-guard.disabled`，空文件即可，路径可经 config 改）。

## config（全部可调，判定依据无隐藏数值）

| 键 | 默认值 | 约束 | 含义 |
| --- | --- | --- | --- |
| `scanIntervalMs` | `900000`（15 分钟） | ≥ 60000（下限 1 分钟，防把毫秒当秒误配） | 扫描间隔（cordis 定时器） |
| `idleHours` | `2` | ≥ 0 的有限数（0＝无活跃 agent 即冷，激进） | 冷会话窗口：末事件距今超过该时长才可逐 |
| `ledgerPath` | `<包>/state/evidence/memory-guard.jsonl` | 非空字符串 | 台账 JSONL 路径（file: 挂载后必须显式指回仓库，见下） |
| `disableMarkerPath` | `~/.dsh/memory-guard.disabled` | 非空字符串 | 停用标志文件路径 |
| `dryRun` | `false` | 仅 `true` 生效 | 只记台账不逐出（灰度观察用） |

导出常量（与上表同源）：`DEFAULT_SCAN_INTERVAL_MS=900000`、`DEFAULT_IDLE_HOURS=2`、`MIN_SCAN_INTERVAL_MS=60000`、`MS_PER_HOUR=3600000`、`DEFAULTS`（聚合冻结对象）。

## 台账格式（JSONL，每行一记录）

- 扫描行：`{"event":"scan","at":ISO,"storeSize":N,"rss":B,"heapUsed":B,"external":B}`——每次扫描一行，与宿主外 MEM_MONITOR 采样对应的进程内视角。
- 逐出前行：`{"event":"evict-before","at":ISO,"sessionId":S,"lastEventAt":ISO,"evicted":true,"storeSizeBefore":N}`
- 逐出后行：`{"event":"evict-after","at":ISO,"sessionId":S,"lastEventAt":ISO,"evicted":true,"storeSizeBefore":N,"storeSizeAfter":N}`
- 失败行：`{"event":"evict-failed","at":ISO,"sessionId":S,"lastEventAt":ISO,"evicted":false,"storeSizeBefore":N,"error":"…"}`——逐出（flush/detach）抛错即跳过该会话，不重试。
- 演练行（dryRun）：`{"event":"evict-dryrun","at":ISO,"sessionId":S,"lastEventAt":ISO,"evicted":false,"reason":"dry-run"}`

## 部署声明（本仓库只开发，不自动部署；部署是独立四闸动作）

1. **依赖（profile 的 package.json，@local file: 硬链接，同 model-switch-signal 惯例）**：

   ```json
   "devDependencies": {
     "@local/dsh-memory-guard": "file:../../Desktop/dsh_rule/dsh-llm-pre-send/packages/dsh-memory-guard"
   }
   ```

   （相对路径按实际 profile 位置调整；硬链接后包内相对路径解析进 profile，须显式传 `ledgerPath` 指回仓库。）

2. **注册（profile 的 `cordis.patch.yml`，insert 行示例）**：

   ```yaml
   - $import: @local/dsh-memory-guard
     memory-guard:
       scanIntervalMs: 900000   # 15 分钟；最低 60000
       idleHours: 2             # 冷会话窗口（小时）
       ledgerPath: C:/Users/Lenovo/Desktop/dsh_rule/dsh-llm-pre-send/state/evidence/memory-guard.jsonl
       dryRun: false            # 首次部署建议先 true 观察一轮台账
   ```

   （insert 语法以宿主 profile 现有 `dsh.profile.bundles` 条目为准，形态同其他 @local 插件。）

3. **灰度建议**：先 `dryRun: true` 跑 1–2 个扫描周期，核对台账 `evict-dryrun` 行的会话确属预期冷会话，再切 `false`。
4. **回滚**：创建停用标志文件（`New-Item ~/.dsh/memory-guard.disabled`）或设 `MEMORY_GUARD_DISABLE=1` 后重启宿主即直通；已逐出会话不受影响（访问时自动从盘 resume）。

## 测试

`node tests/memory-guard.test.mjs`（node:test，8 例）：①冷会话被逐出且台账 evict-before/evict-after 两行＋scan 行含 rss/heapUsed/external；②活跃 agent 关联不逐；③最近事件在窗内不逐（含 idleHours 收紧后判冷的口径验证）；④detach 抛错被吞、记错误行、不挡同轮其他会话；⑤定时器随 stop/停用开关清理；补充：flush 抛错不逐、config 归一与默认值、dryRun 不逐。
