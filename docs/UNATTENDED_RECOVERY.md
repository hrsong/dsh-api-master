# 无人值守永动：活跃通信台账 + 重启恢复 + 断点续传

> 开发文档。功能自 `f58baed`（2026-12-04）起，至 `a456215`（2026-12-07）生产实装。
> 用户原始要求（2026-12-04 原话）：「增加一个活跃llm通信台账，进入钩子注册，通过合法途径离开钩子则退出，目的是检测因意外强行中断的llm通信，如重启，要存储完备的llm通信信息，重启中断的钩子在重启后应恢复，这个比较难，不得轻易上现役3080，必需充分中测试环境下经历多次重启测试确保稳定，不泄露内存，不出现死台账」。
> 演进目标（2026-12-06 原话）：「我的目的是能在无人值守的情况下，实现任务的永动」「重启后，所有任务都不应该感受到重启过程的存在，就像做手术打麻药一样，能够自然醒来」。

## 1. 目标与边界

| 层 | 中断对象 | 恢复动作 | 实现提交 |
|---|---|---|---|
| L1 | LLM 流（`llm/stream` 在飞）| 会话 followup/steer 续跑 | f58baed |
| L2 | 工具执行（`tool/call`→`tool/result` 之间）| 同上，文案列出被中断工具 | b0d18ec |
| L3 | 子代理（origin=subagent）| followup 父 + 附 checkpoint 清单，父从中断点续跑 | 4496083/3abed5b/c207045 |
| L4 | 目标（goal，自动续轮授权）| `goals.resume(agent, ref)` 重新武装 | a456215 |

**不动宿主**（用户裁决 2026-12-06「尽量不改宿主」）。全部在 api-master 钩子层与宿主开放服务面实现。

## 2. 台账形态

- 目录：`<activeLedgerPath>/active-llm/<pid>-<seq>-<8hex>.json`，一通信一文件。生产路径 `~/.dsh/data/plugins/api-master/api-master-pools-active-llm/`。
- 原子落盘：tmp + rename。合法退出（流消费完 / tool/result）→ unlink。崩溃（kill -9）→ 文件残留 = 恢复对象。
- 记录字段：`id, pid, phase, at, sessionId, parentSession（子代理→父；主会话 null）, identity, api{provider,model}, purpose, kind('llm'|'tool'), tool{callId,name}, payload`（用户裁决：完整 payload）。
- 内存索引 `activeComms`：Map 只存索引不存 payload，上限 `ACTIVE_COMMS_MAX=200`（超限 WARN 拒登记，防泄漏）。
- **不归档**（用户裁决 2026-12-05「不归档，恢复完即删」）：残留处理完即 unlink。
- 观测：`<activeLedgerPath>/recover-log.jsonl` 每次扫描追加一行（pid/scanned/各 status 计数/每条 reason/via/goalResume）。

## 3. 恢复流程 `recoverInterruptedComms(deps)`

启动后 `RECOVER_DELAY_MS=5000` 扫描。每条残留按序判定：

```
孤儿 .tmp（>60s） → 清
stale（mtime>24h 且 pid≠当前） → unlink，不恢复
JSON 不可解析 → unlink，unrecoverable(unparseable)
pid 存活且≠当前（另一实例在飞） → skipped，原地保留
带 recoveredAt（上次已 followup 但归档失败） → 直接算 recovered，不重复注入
purpose 非空（compaction/标题等辅助请求） → auxiliary，不 followup
sessionId 与已恢复的同会话 → merged，不重复注入
── 以下进入恢复 ──
有 parentSession（子代理残留） → resolveAgent(父) → 父 idle:followup / running:steer
                                 附 subagentCheckpointMessage → recovered(isSubagent, recoveredViaParent)
                                 父不可达 → unrecoverable
无 parentSession（主会话）    → resolveAgent(sid) → 空闲 followup / 运行中 steer
                                 附 recoveryMessage → recovered
恢复成功后 → tryResumeGoal(agent)：goals.get → phase==='active' && activation==='disarmed' → goals.resume
```

瞬时错误（`resolve-timeout` / writer-held / gateway/internal）→ `retry`，写 `retryCount` 保留文件，下次启动再试，`RETRY_MAX=3` 后终态 unrecoverable。多条恢复之间 `RECOVER_GAP_MS=2000`。

### 3.1 为什么不重放 payload
原调用栈已死、接收方不存在；重放 = 绕过宿主 ToolCallRecovery。恢复动作是「让会话自己继续」：宿主在会话重开时把「有 tool-call 无 tool/result」的调用合成 error result（`TOOL_OUTCOME_UNKNOWN`，dsh-session `repair.js:13-18`），不重执行。工具重复执行的真正防线在宿主。

### 3.2 恢复文案（无人值守永动，4f944a3）
用户裁决：「可以知道自己被麻醉过，但是必须能自然醒来恢复全部机能」。原文案「先向用户汇报并等待确认」在无人场景 = 死锁，改为「自行核实 → 直接继续 → 不要停下来等待用户确认 → 不要重复已生效操作」。`RECOVERY_HARD_CONSTRAINT_PHRASES = ['自行核实','不要停下来等待用户确认','不要重复执行']` 为测试锚。工具分支附 `argsSummary`（200 字单行脱敏）。

### 3.3 子代理 checkpoint（4496083）
- **为什么不能恢复子代理 Agent 进程**（可研 FEASIBILITY_SUBAGENT_RESUME）：`sessionController.resolveAgent(子代理sid)` 对 `origin=subagent` 返回 `{}`/`session/agent-busy`（`hasApiSessionSubagentOwner`）；`getService('agents').resume(sid)` 返回 `{}`——子代理 Agent 是进程内对象，重启后不可重建。
- **为什么能续跑**：子代理每次 `llm/stream` 的 `payload.messages` 含完整工具调用时序（3082 实证）= 细粒度 checkpoint。
- **登记记父**：`makeParentOf(ctx)`（plugin-shell）经 `ctx.get('agents').get(sid).session.header.parentSession` 取父 sid，hook-core 调 `beginComm` 时传 `parentSession`。
- **解析**：`checkpointSummary(rec)`——tool-call 建条目，`role=tool` 按 `source.callId` 标完成（不论 content 空否，c207045 修）。
- **文案**：`subagentCheckpointMessage`——「已完成（勿重复执行，共 N 步）」清单（`compactList`：每条 `工具名: 参数关键标识` 72 字，上限 120 首尾各半+省略标）+「中断时进行中（先核实）」+ 无人值守句。文案自足，不指向文件（记录随恢复即删）。
- 父 LLM 据此判断「前 N 步已完成」自行接管或重派，从中断点续跑。

### 3.4 目标续轮（a456215）
宿主 `dsh-goal/lib/index.js:600-602`：`agent/created` 时强制 `setActivation(disarmed)`——续轮授权不跨进程（`:623` human-authorized resume）。恢复会话后若目标 `phase=active` 则调服务层 `goals.resume(agent, {id, revision})`（服务层无「人 turn」门；该门在 `dsh-tool-goal` 工具层）。只动 active：complete/paused/blocked 不动，already-armed 跳过，exhausted 不动。用户裁决 2026-12-07「自动 resume active 目标」。

## 4. 关键宿主签名（零静态宿主依赖，运行时解析）

| 面 | 来源 | 用途 |
|---|---|---|
| `sessionController.resolveAgent(sid)` | dsh-api-session-controller `resolve()` :175-211 | 取主会话 Agent；返回 `Agent`/`{agent}`/`{error}`/`{}` |
| `agent.followup(msg)` / `agent.steer(msg)` / `agent.status` | dsh-agent runtime-types :220/:228/:174 | 注入恢复消息 |
| `agents.get(sid)` / `agents.list()` | `getService('agents')`（AgentRegistry，cordis 服务）| 查子代理 `header.parentSession` |
| `goals.get(agent)` / `goals.resume(agent, ref)` | `getService('goals')` | 目标续轮 |
| `ToolCallRecovery` / `TOOL_OUTCOME_UNKNOWN` | dsh-session repair.js:13-18 | 宿主合成未知结果，不重执行工具 |
| UserMessage 形态 | dsh-session :1783 / agent-loop :873 | `{id: randomUUID(), role:'user', source:{kind:'user'}, content}` 缺一不可 |

## 5. 端点与探针（`lib/index.js`）

| 端点 | 用途 |
|---|---|
| `activeComms.list` | 当前在飞（kind/tool/sessionId）|
| `activeComms.interrupted` | 最近一次扫描处置（status/reason/via/isSubagent/recoveredViaParent/goalResume）|
| `test.llmProbe` | 非生产 profile：钩子层探测 LLM 通道 |
| `test.ctxProbe` | 非生产 profile：`ctx.agents/sessions` 可及性、`agents` 方法面、`listAgents`、`tryResolve`、`tryResume`、`goalSid` 视图 |

守卫按活动 profile yml 路径判生产（`/profiles/web/` → 拒）。

## 6. 测试

### 6.1 单测（`npm test` 379/379，`tests/adapter/active-comm.test.mjs` AC1–AC25 + plugin-shell）
AC1-20 台账/恢复基础（含 AC14 无 process.exit + EventEmitter 时序、AC13 孤儿 tmp、AC17 插值白名单、AC18 存活 pid 跳过、AC19 recoveredAt 幂等、AC20 retry/终态）；
AC21 工具台账登记/退出；AC22 工具残留恢复；AC24 子代理 checkpoint（已完成/进行中/ck-5 不出现/父不可达/无 parentSession 主流程/空 content/R4 300 步压缩/R6 多子代理同父）；AC25 目标续轮（resumed/no-goal/抛错不阻断/未注入/recover-log）；
plugin-shell：工具 listener 行为、`makeParentOf`（子代理→父、主会话/未知/缺席/抛错→null）。
每条核心分支均有反证（禁分支 → 对应 AC 红）。

### 6.2 testkit 3082 E2E（真 kill -9 + 真重启，脚本在 `reports/PROD_DEV_SEPARATION_20261130/`）
| 脚本 | 验证 | 结果 |
|---|---|---|
| `r2-kill-test.ps1` / `noarch-btest.ps1` | LLM 流中断 → 恢复 → 续跑 | PASS |
| `toolkill-test.ps1` / `toolrecover-test.ps1` | 工具阶段中断 → 工具分支文案 → 不重跑 | PASS |
| `permanent-test.ps1` | 无人值守：f1→kill→f2/f3 自动写、核实、完成 | PASS |
| `sube2e2.ps1` | 子代理 Agent 不可重建（unrecoverable）→ 可研前提 | 实证 |
| `cke2e.ps1` ×3 | 子代理 checkpoint：kill 点第 3/3/1 步后 → 父读清单 → 只写剩余步骤，已完成 mtime 不变 | PASS |
| `goale2e.ps1` | create_goal → 在飞 kill → `goalResume={resumed:true}`、`activation: armed` | PASS |
| `multie2e.ps1` | 3 会话同时在飞 → 全 recovered；recover-log 落盘 | PASS |
| `ledger-watch.mjs` + `ledger-analyze.mjs` | 生产 23 分钟：seq 131→290、在飞峰值 4、tmp=0、archive=false | 无泄漏无死账 |

### 6.3 生产实证
主会话恢复 4+ 次真实发生（含 lead 自己被恢复多次）；`c207045` 部署时生产 5 会话同时恢复；`a456215` 重启 recover-log：`scanned=5 recovered=5`，`goalResume` 五种形态全对（resumed / complete 不动 / already-armed 跳过）。

## 7. 已知边界（如实）
- 宿主 UI「已停止」瞬时显示消不掉（宿主控件），恢复在 5s 后自动续。
- 子代理续跑由父 LLM 决定「自行接管」或「重派」（E2E 三轮都选接管）；超 120 步中间省略。
- 父不可达（父会话不可 resume）→ 子代理残留 unrecoverable，reason 含父 sid。
- 重启前**没有在飞**的会话无恢复对象（正常闲置）。
- `isProcessAlive` 基于 `process.kill(pid,0)`；Windows pid 复用理论可能误判 skipped（文件保留，下次启动再处理）。

## 8. 运维
- 生产台账：`~/.dsh/data/plugins/api-master/api-master-pools-active-llm/`；处置日志 `recover-log.jsonl`。
- 紧急停用：killswitch 标志文件（`<PLUGIN_ROOT>/state/disable.flag`）→ 钩子直通，台账零写入。
- 部署形态：frozen-link（`DEPLOYMENT.md` §frozen-link；备份→冻结→package.json 指向→pnpm install→哈希回读→重启→行为冒烟）。
- 回滚点：`.bak-2026120{6,7}-apimaster-*` 四件 + `installed/api-master-{4f944a3,c207045}`。

## 9. 决策记录索引
| 日期 | 裁决 | 落点 |
|---|---|---|
| 12-04 | 不重放 payload，让会话自己继续 | §3.1 |
| 12-04 | 正常关停也保留文件（重启也是重启）| 296af60 |
| 12-05 | 不归档，恢复完即删 | 0791b1b |
| 12-06 | 工具执行阶段纳入台账 | b0d18ec |
| 12-06 | 无人值守永动：不等确认 | 4f944a3 |
| 12-06 | 尽量不改宿主 | 全篇 |
| 12-06 | 恢复 work checkpoint 而非 Agent 进程 | 4496083 |
| 12-07 | 自动 resume active 目标 | a456215 |
