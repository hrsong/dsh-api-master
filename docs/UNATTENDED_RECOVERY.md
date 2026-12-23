# 无人值守永动：活跃通信台账 + 重启恢复 + 断点续传

> 开发文档：说明活跃通信台账、重启恢复与断点续传的设计与边界。
> 目标：维护一个活跃 LLM 通信台账，进入钩子时登记、经合法途径离开钩子时退出登记；用于检测因意外中断（如重启）而未正常退出的 LLM 通信，并在重启后恢复被中断的会话。须稳定、不泄漏内存、不出现死台账。在此基础上实现无人值守：重启后所有任务都能自然醒来，不感受到重启过程的存在。

## 1. 目标与边界

| 层 | 中断对象 | 恢复动作 |
|---|---|---|
| L1 | LLM 流（`llm/stream` 在飞）| 会话 followup/steer 续跑 |
| L2 | 工具执行（`tool/call`→`tool/result` 之间）| 同上，文案列出被中断工具 |
| L3 | 子代理（origin=subagent）| followup 父 + 附 checkpoint 清单，父从中断点续跑 |
| L4 | 目标（goal，自动续轮授权）| `goals.resume(agent, ref)` 重新武装 |

**不动宿主**：全部在 api-master 钩子层与宿主开放服务面实现。

## 2. 台账形态

- 目录：`<activeLedgerPath>/active-llm/<pid>-<seq>-<8hex>.json`，一通信一文件。生产路径 `~/.dsh/data/plugins/api-master/api-master-pools-active-llm/`。
- 原子落盘：tmp + rename。合法退出（流消费完 / tool/result）→ unlink。崩溃（kill -9）→ 文件残留 = 恢复对象。
- 记录字段：`id, pid, phase, at, sessionId, parentSession（子代理→父；主会话 null）, identity, api{provider,model}, purpose, kind('llm'|'tool'), tool{callId,name}, payload`（含完整 payload）。
- 内存索引 `activeComms`：Map 只存索引不存 payload，上限 `ACTIVE_COMMS_MAX=200`（超限 WARN 拒登记，防泄漏）。
- **不归档**：残留处理完即 unlink。
- 观测：`<activeLedgerPath>/recover-log.jsonl` 每次扫描追加一行（pid/scanned/各 status 计数/每条 reason/via/goalResume）。

## 3. 恢复流程 `recoverInterruptedComms(deps)`

启动后 `RECOVER_DELAY_MS=5000` 扫描。每条残留按序判定：

```
孤儿 .tmp（>60s） → 清
stale（mtime>24h 且 pid≠当前） → unlink，不恢复
JSON 不可解析 → unlink，unrecoverable(unparseable)
pid 存活且≠当前（另一实例在飞） → skipped，原地保留
带 recoveredAt（上次已 followup 但归档失败） → 直接算 recovered，不重复注入
purpose 非空（标题等后台请求；compaction 的残留亦按此归档） → auxiliary，不 followup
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

### 3.2 恢复文案（无人值守永动）
原则：会话可以知道自己被中断过，但必须能自然醒来恢复全部机能。若文案要求「先向用户汇报并等待确认」，在无人场景即为死锁；因此文案为「自行核实 → 直接继续 → 不要停下来等待用户确认 → 不要重复已生效操作」。`RECOVERY_HARD_CONSTRAINT_PHRASES = ['自行核实','不要停下来等待用户确认','不要重复执行']` 为测试锚。工具分支附 `argsSummary`（200 字单行脱敏）。

### 3.3 子代理 checkpoint
- **为什么不能恢复子代理 Agent 进程**（见下两条）：`sessionController.resolveAgent(子代理sid)` 对 `origin=subagent` 返回 `{}`/`session/agent-busy`（`hasApiSessionSubagentOwner`）；`getService('agents').resume(sid)` 返回 `{}`——子代理 Agent 是进程内对象，重启后不可重建。
- **为什么能续跑**：子代理每次 `llm/stream` 的 `payload.messages` 含完整工具调用时序，即细粒度 checkpoint。
- **登记记父**：`makeParentOf(ctx)`（plugin-shell）经 `ctx.get('agents').get(sid).session.header.parentSession` 取父 sid，hook-core 调 `beginComm` 时传 `parentSession`。
- **解析**：`checkpointSummary(rec)`——tool-call 建条目，`role=tool` 按 `source.callId` 标完成（不论 content 空否）。
- **文案**：`subagentCheckpointMessage`——「已完成（勿重复执行，共 N 步）」清单（`compactList`：每条 `工具名: 参数关键标识` 72 字，上限 120 首尾各半+省略标）+「中断时进行中（先核实）」+ 无人值守句。文案自足，不指向文件（记录随恢复即删）。
- 父 LLM 据此判断「前 N 步已完成」自行接管或重派，从中断点续跑。

### 3.4 目标续轮
宿主 `dsh-goal/lib/index.js:600-602`：`agent/created` 时强制 `setActivation(disarmed)`——续轮授权不跨进程（`:623` human-authorized resume）。恢复会话后若目标 `phase=active` 则调服务层 `goals.resume(agent, {id, revision})`（服务层无「人 turn」门；该门在 `dsh-tool-goal` 工具层）。只动 active：complete/paused/blocked 不动，already-armed 跳过，exhausted 不动。

### 3.5 预设缺失或损坏的会话自动换成缺省预设（1.0.15 起三个时机全覆盖）
宿主恢复一个会话时，按会话记录里的预设名去登记表（`agentPresets`）查；查无或预设「坏了」（`broken`／`agent-preset/invalid`）即拒，没有回落路径。api-master 自己的冷恢复借的同一条宿主通道，所以声明该预设的插件没装回来时，中断的对话一直卡住。

处置（只改 api-master，不改宿主；设计稿见 `RESTORE_FALLBACK_PRESET_DESIGN.md`）。**三个时机**：

1. **重启后自动续跑子代理/队友之前**：对每条待恢复子会话——经宿主 `sessionPersistence.open(sid, 'write')` 拿写句柄（只占写所有权，不启动会话、不触发恢复），`handle.read()` 取全部事件；按宿主同规则算「恢复时会用的预设名」（最后一条 `agent-preset/selected` 胜出，没有则取会话头 `agentPreset`）；名字为空不动、`list()` 里有且无 `broken` 不动；**查无或 `broken` → 换成缺省预设**（取 `remoteExportList()` 里 `isDefault` 行，确认在表且无 `broken`，往会话日志追加 `{ type: 'agent-preset/selected', seq: 最后事件 seq+1（无事件则 0）, time: Date.now(), data: { agentPreset: <缺省名> } }`，`flush()`，`close()`）。写句柄在 `finally` 里确保 `close()`（写所有权释放后才调 `subagents.prompt`，否则宿主恢复撞 `SessionAlreadyOwnedError`）；任一环节失败 → 记一行日志说明原因，按现状继续（宿主会拒，残留留待下轮重试）。
2. **重启后自动续跑主对话残留、以及子代理的顶层父对话（树根）之前**：同一套检查。此前这两处没有预设检查——树根失效时子代理必然续不上，主对话残留会一直重试失败。
3. **在旧对话里发消息、宿主恢复失败之后**（1.0.15）：宿主恢复失败的对外错误不带可判别的错误码，所以 api-master 包装 `sessionController.agents.resolveAgent`（查找器、对外接口、内部恢复三条路共用这一个方法）：先原样调用，失败且该会话尚未核对过预设 → 跑同一套检查；换成了 → 重试一次（消息正常发出，宿主日志有「发消息时发现会话 … 的预设已失效」）；预设正常 → 原错误照旧返回，并在本进程内记住不再重复核对（健康对话零额外开销）。插件启动后若宿主服务还没就绪，会以短周期重试安装（最多 15 秒），之后随每次巡检兜底；插件卸载时还原原方法。

会话被换成缺省预设后，`isPresetUnregistered` 见到的是在册的缺省预设名，此后按普通判定走默认路由（不再走「查无→逻辑型池」）；这是换预设的自然结果，不做特判。子代理被换预设时，恢复提示会注明原预设的工具不再可用。**换预设不回退**：默认预设本身不可用时不换；原预设名留在历史里，将来该预设恢复安装也不会自动切回。

**失败可见**（1.0.15）：自动续跑失败时在宿主日志打一行失败原因（含宿主原话）；同一对话首次失败及之后每第 20 次尝试各一行，不刷屏。

**日志**（前缀与启动点火一致，可在宿主日志里按 `冷恢复` / `发消息时发现` / `续跑失败` 检索）：
```
[api-master] 启动点火：冷恢复把预设 <原名> 换成缺省预设 <新名>，会话 <sid>
[api-master] 启动点火：冷恢复预设检查：会话 <sid> 的预设 <名> 在表里且正常，不动
[api-master] 启动点火：冷恢复预设检查：会话 <sid> 未记录预设名（恢复时宿主走缺省预设），不动
[api-master] 启动点火：冷恢复预设检查：会话 <sid> 跳过（<原因>）；按现状继续（宿主会拒，残留留待下轮重试）
[api-master] 启动点火：发消息时发现会话 <sid> 的预设已失效，已换成缺省预设 <新名>，重试恢复
[api-master] 发消息入口的预设兜底已装（预设失效的会话在发消息时自动换成缺省预设并重试）
[api-master] 启动点火：续跑失败：会话 <sid>（主会话|子代理）第 <N> 次——<原因>；残留保留待重试
```

## 4. 关键宿主签名（零静态宿主依赖，运行时解析）

| 面 | 来源 | 用途 |
|---|---|---|
| `sessionController.resolveAgent(sid)` | dsh-api-session-controller `resolve()` :175-211 | 取主会话 Agent；返回 `Agent`/`{agent}`/`{error}`/`{}` |
| `agent.followup(msg)` / `agent.steer(msg)` / `agent.status` | dsh-agent runtime-types :220/:228/:174 | 注入恢复消息 |
| `agents.get(sid)` / `agents.list()` | `getService('agents')`（AgentRegistry，cordis 服务）| 查子代理 `header.parentSession` |
| `goals.get(agent)` / `goals.resume(agent, ref)` | `getService('goals')` | 目标续轮 |
| `ToolCallRecovery` / `TOOL_OUTCOME_UNKNOWN` | dsh-session repair.js:13-18 | 宿主合成未知结果，不重执行工具 |
| UserMessage 形态 | dsh-session :1783 / agent-loop :873 | `{id: randomUUID(), role:'user', source:{kind:'user'}, content}` 缺一不可 |
| `sessionPersistence.open(id, 'write')` → `handle.read()/append()/flush()/close()` | dsh-session-persistence `handle.d.ts:46-105`、`index.d.ts:133` | 冷恢复换缺省预设（3.5）：写句柄追加 `agent-preset/selected` 事件 |
| `agentPresets.list()` / `remoteExportList()` | dsh-agent-preset-registry lib/index.js:586-597、:601-607 | 冷恢复换缺省预设（3.5）：判断预设查无/broken、取缺省预设 id |

## 5. 端点与探针（`lib/index.js`）

| 端点 | 用途 |
|---|---|
| `activeComms.list` | 当前在飞（kind/tool/sessionId）|
| `activeComms.interrupted` | 最近一次扫描处置（status/reason/via/isSubagent/recoveredViaParent/goalResume）|
| `test.llmProbe` | 非生产 profile：钩子层探测 LLM 通道 |
| `test.ctxProbe` | 非生产 profile：`ctx.agents/sessions` 可及性、`agents` 方法面、`listAgents`、`tryResolve`、`tryResume`、`goalSid` 视图 |

守卫按活动 profile yml 路径判生产（`/profiles/web/` → 拒）。

## 6. 测试

### 6.1 单测（`npm test` 全量通过；`tests/adapter/active-comm.test.mjs` + plugin-shell）

台账/恢复基础：无 process.exit、EventEmitter 时序、孤儿 tmp 清理、插值白名单、存活 pid 跳过、recoveredAt 幂等、retry 与终态；工具台账登记/退出与工具残留恢复；子代理 checkpoint（已完成/进行中/省略清单、父不可达、无 parentSession 主流程、空 content、300 步压缩、多子代理同父）；目标续轮（resumed/no-goal/抛错不阻断/未注入/recover-log 落盘）。
plugin-shell：工具 listener 行为、`makeParentOf`（子代理→父、主会话/未知/缺席/抛错→null）。
每条核心分支均有反证（去掉对应分支 → 对应用例转红）。

### 6.2 端到端测试（真 kill -9 + 真重启；脚本不随本仓库分发）
覆盖场景：LLM 流中断后恢复并续跑；工具阶段中断后走工具分支文案且不重跑工具；无人值守下多步任务在中断后自动核实并完成；
子代理 Agent 不可重建（unrecoverable）的前提；子代理 checkpoint 在不同 kill 点后父只写剩余步骤、已完成步骤 mtime 不变；
目标在飞被 kill 后 `goalResume={resumed:true}`、`activation: armed`；多会话同时在飞全部 recovered 且 recover-log 落盘；
长时运行下台账无泄漏、无死账（tmp=0、archive=false）。

## 7. 已知边界（如实）
- 宿主 UI「已停止」瞬时显示消不掉（属宿主侧），恢复在 5s 后自动续。
- 子代理续跑由父 LLM 决定「自行接管」或「重派」；超 120 步中间省略。
- 父不可达（父会话不可 resume）→ 子代理残留 unrecoverable，reason 含父 sid。
- 重启前**没有在飞**的会话无恢复对象（正常闲置）。
- `isProcessAlive` 基于 `process.kill(pid,0)`；Windows pid 复用理论可能误判 skipped（文件保留，下次启动再处理）。
- 冷恢复换缺省预设（3.5）只接 api-master 自己点火的那条恢复路；用户或主会话直接给该子代理发消息触发的恢复不经这里，仍被宿主拒。
- 缺省预设本身若也坏了或不在登记表里：不做替换，按现状拒绝。
- 已被换成缺省预设的会话，旧日志里的原预设名仍在，但恢复只认最后一条 `agent-preset/selected`，不再回退。

## 8. 运维
- 生产台账：`~/.dsh/data/plugins/api-master/api-master-pools-active-llm/`；处置日志 `recover-log.jsonl`。
- 紧急停用：创建停用标志文件 `$DSH_HOME/data/plugins/api-master/api-master.disabled`（或环境变量 `API_MASTER_DISABLE=1`）→ 钩子直通，台账零写入。
