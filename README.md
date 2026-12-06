# dsh-api-master (v1.0.0) — 全局模型池 ＋ 每对话 API 权限池 ＋ LLM 请求前置钩子（三合一插件）

DSH 宿主侧插件：面板管理「全局三类任务池 ＋ API 总开关 ＋ agent 类型映射」，按会话配置「本对话 API 权限」，
并在 `llm/stream` 注入点做候选计算、自动换 API 重试与配置变更即时响应（原 dsh-llm-pre-send 已并入，见 §9）。

## 1. 功能总览

**模型池设置弹层（侧栏底部入口，`sidebar.footer.action` 槽，root 作用域）六选项卡**
（`lib/client.js:137-144`；三池页固定位置＋按 provider 分块为用户裁决 2026-12-02 20:03，commit `a198721`）：

| 选项卡 | 内容 |
| --- | --- |
| 逻辑型 / 普通 / 多模态 | 三类任务池页（固定位置）：全量 provider×model 打勾＋拖动排序（勾选＝入池，取消＝占位不参与队列、顺序保留）；已勾选项按池顺序排上方、整行 draggable |
| agent 类型映射 | 独立选项卡（用户裁决 2026-12-02，commit `9367eb8`）：preset 名 → 逻辑型/普通/多模态 三选一映射表＋候选下拉（宿主 agentPreset） |
| API 总开关 | provider 分块两层（commit `b4cd113`）：provider 块头折叠/勾选/计数/时间条＋API 行继承/独立/勾选/时间条；provider 勾选＝总闸，独立只能 override 时段不能 override 总闸；时间条多禁用段（disabledWindows）、起止可手输 HH:MM |
| 生效预览 | 含会话池选择：选对话＋选席位，显示「池内可用 → 过会话池后可用」两态（commit `3bf2ab1`） |

**本对话 API 权限面板（输入区「API 池」按钮，`conversation.input.right`＋`conversation.input.overlay` 槽）**：
对话池 API 粒度（用户裁决 2026-12-02「粒度必须是 api」，commit `efb6952`）——行＝全量 provider×model、按 provider
分组、勾选值写 `provider::model` 键；旧裸 provider 行＝组头级勾选，向后兼容、保存后转换为逐 API 勾选；
继承链与三席位（主对话｜团队席｜任务席）勾选语义见 §2。

## 2. 生效判定口径（先读）

- **最终可用 ＝ 任务池顺序 ∩ 会话池 ∩ 总开关（apiSwitches.enabled ＋ 不在禁用段）**，按任务池顺序出队
  （`lib/model-pool.mjs:23`；服务端判定 `lib/adapter/api-pool.mjs` `taskPoolCandidates`/`switchVerdictOf`，
  客户端预览同口径镜像）。
- **会话池继承链（用户裁决 2026-12-02，commit `e54af4d`/`a775a68`）**：全局普通池 → 主对话 → 团队席 → 任务席。
  `useSystem=true` → 不限制（等价继承全局普通池）；团队席未单独配置 → 取主对话列；任务席未单独配置 →
  取团队席有效列（`lib/adapter/api-pool.mjs:71-82` `sessionAllowSetOf`；路由级落点 `a775a68`）。
- **手选两层规则（用户裁决 2026-12-02「手选模型可以 override 手动取消勾选，但不能 override 禁用时段」）**：
  手选（leader-slot / request-payload 来源）跳过池过滤并 override `disabled`/`unmanaged`；落禁用段
  （outside-window/invalid-window）→ 队列全量首位但 `available=false`，可用项自动顺位下一个
  （`lib/adapter/api-pool.mjs:294-312` `manualPickAvailability`；落队接线 commit `8f9fd11`）。
- **总开关两层判定（`lib/adapter/api-pool.mjs:333-354` `apiSwitchVerdictOf`）**：先 provider 总闸
  （关 → 该 provider 全部 model 不可用，独立设置不能 override），再 API 级覆盖
  （`apis:[{model, inherit, enabled?, disabledWindows?}]`，inherit=false 才用自己的值）。
- **空总开关表＝全放行**（避免新用户未登记即无候选）；表非空时未登记 provider 不可用（reason='unmanaged'）
  （`lib/adapter/api-pool.mjs:257-282` `switchVerdictOf`；commit `5618f79`）。

## 3. 架构一览（lib 各文件职责）

| 文件 | 职责 |
| --- | --- |
| `lib/index.js` | 服务端入口：HTTP 端点 `POST /api/api-master/api`（15 方法）、config 归一 `normalizeConfig`（:186）、杀开关 `createKillswitch`（:152）、providers 凭据探测 `collectProviders`（:235）、`apply` 装配三 store＋钩子＋路由＋宿主 `llm/adapters-updated` 订阅（模型库跟随，2026-12-03） |
| `lib/client.js` | 浏览器端面板：六选项卡弹层＋对话池面板＋槽位注册；判定与匹配函数与服务端同口径镜像（面板不能 import 服务端模块） |
| `lib/pool.mjs` | 会话池存储层：schema 校验 `validatePool`（:51）、继承 `resolveEffectiveApis`（:97）、单文件分槽＋临时文件 rename 原子写＋内存 map；`pool.set/clear` 写成功即 `bumpConfig('sessionPool')`（:263/:280） |
| `lib/model-pool.mjs` | 全局模型池存储层：apiSwitches（两层 apis）＋三任务池＋presetTaskMap；时段校验 `validateTimeSegment`/`validateTimeWindow`、判定 `isWithinWindow`（:97）/`switchTimeVerdict`、候选 `computeCandidates`（:510）；写入即 `bumpConfig`（:721/:833） |
| `lib/config-signal.mjs` | 配置变更信号：`bumpConfig`（:25）版本号＋等待者集合，并记最近一次 bump 时刻/来源（`configBumpedAt`/`configBumpSource`，2026-12-03）；`sleepConfigSignal`（:40）可被打断的睡眠（用户裁决 2026-12-02「任一依赖变化必须触发 continue」） |
| `lib/adapter/plugin-shell.mjs` | 钩子适配层：桥接宿主 `llm/stream` waterfall 到核心 `intercept`（`makeNextAdapter` :71）、订阅 `session/event` `model/selection` 镜像 leader 手选（`attachSignalSubscription` :316）、钩子总闸查询 `isHookDisabled`（:281）、注入 poolReader |
| `lib/adapter/hook-core.mjs` | 钩子核心（v3→v4.2x 演进史见文件头注）：身份解析 `resolveIdentity`（:914）、mainAPI 两级解析 `resolveMainApiForQueue`（:1168）、队列维护 `maintainQueue`（:1396）、无限重试大循环 `handleDisallowed`（:1975）、入口 `intercept`（:2206） |
| `lib/adapter/api-pool.mjs` | 池消费面（纯函数）：判定链 `switchVerdictOf`（:273）/`apiSwitchVerdictOf`（:345）/`manualPickAvailability`（:307）/`sessionAllowSetOf`（:76）/`sessionPoolAllows`（:115）/`poolAllowsCandidate`（:122）；任务类型 `taskKindOf`（:241）；候选规划 `planCandidates`（:399 起） |
| `lib/adapter/active-comm.mjs` | **活跃 LLM 通信台账＋重启后恢复**（用户 2026-12-04）：`beginComm`/`endComm`（进入钩子登记、合法退出删行；目录形态 `<activeLedgerPath>/active-llm/<id>.json`，payload 完整存）、内存表 `activeComms`（只存索引、上限 200）、`recoverInterruptedComms`（启动扫残留 → `sessionController.resolveAgent` → `followup`/`steer` 让会话自己继续，不重放 payload）、`installExitHooks`（正常关停标 `interrupted-by-shutdown` 删行，只有 kill -9／崩溃才留残留）；见 §6.5 |

## 4. HTTP API（`POST /api/api-master/api`）

body `{"method":"...","params":{...}}`；成功 200 `{"ok":true,"data":...}`；参数/schema 错 400；handler 异常 500。
杀开关停用态**不** 403（2026-12-03 用户定调：停用只停钩子干预，管理面照常）。
方法清单（`lib/client.js:106-122` 与服务端一一对应）：

| method | 说明 |
| --- | --- |
| `pool.get` / `pool.set` / `pool.clear` / `pool.list` | 会话池槽位读/整槽覆盖写/删（幂等）/列全部已配槽位（生效预览用，`lib/index.js:399`） |
| `providers.list` | 已注册 provider＋凭据探测 available＋models 目录（三池页数据源；默认只返回可用）。**models 目录以 yml 为真相**（D19）：`profileYmlPath` 指定时读 `cordis.patch.yml` 的 `llm-pi-ai.config.providers.<id>.models`；yml 有该 provider 非空 models→以 yml 为准（yml 删了的模型宿主仍返回也不收录），yml 无该 provider / models 空→回落宿主 `llm.listModels` 目录。每次调用时对账清洗磁盘池死条目（D18）：三池里宿主目录已知且不含的剔除并回写 |
| `modelPool.get` / `modelPool.set` | 全局模型池（apiSwitches＋三池；schema 校验失败 400 不落盘） |
| `allowedModels.get` / `allowedModels.set` | 宿主 subagent-model-selection-settings 真源读取/写回（写回不可用 200 如实降级，不伪装） |
| `presetTaskMap.get` / `presetTaskMap.set` / `presets.list` | agent 类型映射表读/整表覆盖写/宿主 agentPreset 候选 |
| `killswitch.get` / `killswitch.set` | 杀开关状态读（`{disabled, markerPath}`，实时 stat）/标志文件写删（`{disabled:boolean}`，true 建 false 删；面板「停用插件」开关用，2026-12-03） |
| `config.version` | 配置版本读（`{version, bumpedAt, lastSource}`，2026-12-03 模型库跟随）：`version`＝config-signal 单调递增版本号，任一依赖写成功／宿主 `llm/adapters-updated` 事件／`providers.list` 返回集变化均 +1；面板打开期间每 3s 轮询此端点，版本变了才重拉 `providers.list` |
| `activeComms.list` | 活跃 LLM 通信清单（`{active:[{id,at,sessionId,api,outcome}], max:200}`，2026-12-04）：此刻正在钩子里的请求索引（不含 payload）。正常状态恒为空；非空＝有请求在钩子内（含流尚未消费完） |
| `activeComms.interrupted` | 上次重启中断清单（`{interrupted:[{id,sessionId,api,at,pid,status,risk,via?,reason?,archivedAt?,archivedTo?}], scannedAt}`）：`status`＝`recovered`（已 followup/steer 让会话继续，`via` 标明走哪条）／`unrecoverable`（会话已删、宿主拒绝或 `resolve-timeout`，`reason` 带原因）／`stale`（残留超 24h 且 pid≠当前，不恢复）；`risk` 恒为 `'tool-call-possibly-lost'`（残留存在＝可能发出了未落盘的 tool-call，2026-12-05 审查 A6）；机制见 §6.5 |

旧字段 `window`（可用时段单串）只读兼容一版：读到取补集转禁用段，写回只用 `disabledWindows`
（`lib/model-pool.mjs:16-21`）。`pool` 槽位 schema 与旧版 provider 级兼容口径见 `lib/pool.mjs:14-21`。

## 5. 配置键（`lib/index.js:167-212` `normalizeConfig`）与状态文件

| config 键 | 默认值 | 用途 |
| --- | --- | --- |
| `statePath` | `~/.dsh_rule_api_master_pools.json`（`lib/pool.mjs:34`） | 会话池槽位文件 |
| `modelPoolStatePath` | `~/.dsh_rule_api_master_model_pools.json`（`lib/model-pool.mjs:37`） | 全局模型池文件 |
| `presetTaskMapStatePath` | `~/.dsh_rule_api_master_preset_task_map.json`（`lib/model-pool.mjs:619`） | agent 类型映射文件 |
| `profileYmlPath` | 经 `DSH_HOME`/`DSH_PROFILE` 解析（`lib/index.js:203`） | 活动 profile 的 cordis.patch.yml——**模型目录真相源**（D19，读 `llm-pi-ai.config.providers.<id>.models`）＋允许清单兜底＋钩子允许清单 |
| `disableMarkerPath` | `~/.dsh/api-master.disabled`（`lib/index.js:206`） | 杀开关标志文件 |
| `credentialRefs` | `{}`（内置表 `PROVIDER_CREDENTIAL_MAP`，`lib/index.js:78-81`） | provider→凭据映射显式覆盖（API key 型 ref / account 型 endpoint） |
| `activeLedgerPath` | `<statePath 同目录>/<statePath 文件名去扩展名>-active-llm/`（默认即 `~/.dsh_rule_api_master_pools-active-llm/`，`lib/index.js` `normalizeConfig`） | 活跃 LLM 通信台账根目录（2026-12-04）：`active-llm/` 子目录每通信一文件（退出即删、处理完即删，**不归档**）；见 §6.5 |
| `commRecoverDelayMs` | 不配＝`RECOVER_DELAY_MS`（5000ms，`lib/adapter/active-comm.mjs`） | 启动后延迟多久扫残留做恢复（等宿主 sessionController 就绪）；仅测试环境建议缩短，生产不配 |

调试开关：`includeConfigurable` / `includeUnavailable` / `showUnknown`（默认全 false，面板只展示已注册且凭据可用的 provider）。

钩子侧状态文件（可用环境变量注入，旧 `LLM_PRE_SEND_*` 名兼容一版，`lib/adapter/hook-core.mjs:417-429`）：
`~/.dsh_rule_hook_state.json`（mainApis 观察记忆）、`~/.dsh_api_master_registry.json`（API 注册表）、
`~/.dsh_api_master_limits.json`（自学习上限表）；旧名 `~/.dsh_llm_pre_send_{registry,limits}.json` 检测到即打
WARN 提示手动迁移（`hook-core.mjs:430-437`，迁移记录见 docs/DEPLOYMENT.md §5）。

## 6. 杀开关（紧急停用）

- 环境变量 `API_MASTER_DISABLE=1`，或标志文件存在（`disableMarkerPath`，生产部署配
  `~/.dsh/data/plugins/api-master/api-master.disabled`）→ **钩子入口直通原生流零副作用**
  （`lib/index.js:146-165`；钩子入口判定 `lib/adapter/hook-core.mjs:2244-2261`）。恢复＝清变量＋删标志文件，无需重启
  （钩子每请求现读 statSync，切换即时生效）。
- **端点与管理面在停用态照常工作**（2026-12-03 用户定调「插件 disable 不应该影响 UI 显示」）：
  数据方法不再 403；面板标题栏「停用插件」开关走 `killswitch.get/set` 读写标志文件，
  停用时面板顶部红字横幅提示「配置暂不生效」，控件不禁用。env 停用无法经 UI 解除（get 如实反映）。
- 旧名兼容（钩子入口有实现）：env `LLM_PRE_SEND_DISABLE=1`、旧标志 `~/.dsh_llm_pre_send_disable`，命中打 WARN 同样停用
  （`hook-core.mjs:2161-2173`）。
- 钩子总闸（第二道）：外部插件 `@local/dsh-hooks-killswitch` 服务 `hooksKillswitch.isDisabled('api-master')`，
  旧键 `'llm-pre-send'` 兼容（`lib/adapter/plugin-shell.mjs:24-26,280-293`）。

### 6.5 活跃 LLM 通信台账＋重启后恢复（用户 2026-12-04；`lib/adapter/active-comm.mjs`）

用户原话：「增加一个活跃llm通信台账，进入钩子注册，通过合法途径离开钩子则退出，目的是检测因意外强行中断的llm通信，
如重启，要存储完备的llm通信信息，重启中断的钩子在重启后应恢复」。恢复语义用户定：「应重发，注意，要避免工具重复执行问题」
「宿主不会主动重发。一个真正的ai需要脱离身体硬件自治运行，你要自己掌控自己」。存储粒度用户定：**完整 payload**。

- **登记／退出**：钩子入口 `intercept`（`hook-core.mjs`）在紧急停用判定之后、一切逻辑之前 `beginComm`（写
  `<activeLedgerPath>/active-llm/<pid>-<seq>-<rand>.json`，含完整 payload，tmp＋rename 原子落盘）；外层
  `try/finally` 必达 `endComm`（删文件＋落一行 `event:'comm-exit'` 到核心台账 jsonl）。`outcome` ∈
  `success`（队内直通／循环／单飞门跟随成功）／`aborted`（用户打断：循环 abortExit、单飞门随 abort）／
  `native`（辅助请求、身份 unknown、紧急停用以外的原生放行）／`error`（循环中途异常、流内 error finish、
  未设 outcome 的异常退出）／`interrupted-by-shutdown`（正常关停）。
- **流尾收尾**：success／native 出口返回的是尚未消费的流，「合法离开钩子」以流被消费完为准——`endComm` 推迟到流的
  finally（done／throw／调用方 return），流中途进程被杀同样留残留。保险：流被取走却 `COMM_MAX_STREAM_MS`（30 分钟，
  `opts.commMaxStreamMs` 测试注入）内未收尾 → 按 `error` 强制收尾＋WARN（用户「不出现死台账」）。流内
  `finish{kind:'error'|'aborted'}` 分片会把 outcome 修正为 error／aborted（失败的流不记 success）。
- **重启恢复**（`apply` 启动后延迟 `RECOVER_DELAY_MS`=5s，`scheduleRecovery`）：扫 `active-llm/` 每个残留＝被中断的通信
  → `ctx.get('sessionController').resolveAgent(sessionId)` 取活 Agent（单条超时 `RESOLVE_TIMEOUT_MS`=30s，超时归
  `unrecoverable` reason `resolve-timeout`，不阻塞后续条目）→ 空闲 `agent.followup(恢复消息)`／在跑
  `agent.steer(恢复消息)`。**不重放 payload 到 `llm.stream`**（原调用栈已死、接收方不存在、绕过 ToolCallRecovery）。
  恢复消息是合规 `UserMessage`（`buildUserMessage`：`id`=随机 UUID、`role:'user'`、`source:{kind:'user'}`、`content` 文本块，
  与宿主 `createUserMessage` 产物逐字段同形——缺 `source` 则 agent-loop :873 解引用抛 TypeError，缺 `id` 则会话重开时
  dsh-session :1783「lacks an identified message」永久打不开）。原文：
  `[api-master 恢复] 宿主在上次响应中途中断（${provider}/${model}，${at}）。你上次的回复可能包含工具调用，其执行结果已丢失。在执行任何工具之前，必须先用文字向用户汇报你打算做什么并等待确认。不要重复执行可能已执行过的操作。`
  每条恢复独立 try/catch；有 recovered 即 `bumpConfig('comm-recovered')`。
- **工具重复执行的边界（审查 AUDIT_COMM_LEDGER_20261205 §A6／B4 实证，如实声明）**：宿主 `ToolCallRecovery`
  （`dsh-session/lib/index.js:1333-1381` `openTurnClosers`、`:1387-1480`）只对**已持久化** `assistant/message` 里的
  tool-call 块合成 error result；kill 发生在流式 tool-call 中途（`assistant/message` 尚未 settle 落盘，`dsh-agent-loop`
  :904/:962）时日志里没有 tool-call，合成 0 条——**该窗口无机制保证**。本插件的程序性防线是：残留文件存在＝enter 后无 exit
  ＝一律标 `risk:'tool-call-possibly-lost'`（`activeComms.interrupted` 每条带此字段），恢复文案为硬约束（上段原文，
  首句禁止直接调工具）。这是「强提示＋用户确认」，不是「机制保证」；行为级验证须在 3082 以 kill -9＋幂等标记文件实测
  （审查报告 §4 R3/R4）。
- **结局不归档、处理完即删**（用户裁决 2026-12-05「不归档，恢复完即删」）：残留处理完 `unlink`，磁盘不留任何对话副本；
  结局只记入内存行（`activeComms.interrupted` 端点读，进程重启即丢）：`recovered`（已让会话继续，`via` 标明 followup/steer）／
  `retry`（瞬时错误 `resolve-timeout`／`writer-held`，文件保留下次启动再试，超 3 次终态）／
  `unrecoverable`（会话已删 `session/not-found`、无 sessionId、sessionController 不可得——带 `reason`）／
  `stale`（mtime 超 24h 且 pid≠当前，不尝试恢复）／`auxiliary`（compaction/session-title 等辅助请求，不恢复）／
  `merged`（同会话多条残留并入首条）／`skipped`（pid 仍存活＝另一实例在飞，原地保留不处理）。
- **正常关停也恢复**（`296af60`，用户裁决「重启中断的钩子在重启后应恢复」）：`installExitHooks` 在 `process.on('exit')`／
  SIGINT／SIGTERM 把活跃表标 `interrupted-by-shutdown` 并**保留文件**（写入 `shutdown`/`shutdownAt`），重启后与 kill -9 残留
  走同一条恢复路径。Windows `Stop-Process` 走 TerminateProcess 不触发这三个钩子，文件自然残留。
- **payload 永不丢记录**（审查 A4）：`safeStringify` 带 replacer——BigInt→`"<bigint:N>"`、函数→`"<fn>"`、循环引用→
  `"<circular>"`、宿主对象（AbortSignal／ReadableStream／Map 等）→`"<host-object:Type>"`、显式 undefined 字段→`"<undefined>"`；
  任何情况都落盘（此前循环引用／BigInt 会让 `beginComm` 返 null 整条丢）。
- **防泄露**：内存表 `activeComms` 只存索引（不存 payload）、退出必删；上限 `ACTIVE_COMMS_MAX`=200，超限 WARN 并拒登记
  （payload 不落盘）。`beginComm`/`endComm`/恢复全程 try/catch，写盘失败不影响请求。
- **宿主签名依据**（lead 在 3082 实测时对照）：`resolveAgent` `dsh-api-session-controller/lib/index.js:3979-3981` →
  `:175-211` 返回 Agent 或 `{error}`；`followup`/`steer` `dsh-agent/lib/types/runtime-types.d.ts:220/:228`
  （`status: 'idle'|'running'` :174）；`UserMessage` 字段 `dsh-llm/lib/types/message.d.ts:124-146`，宿主 `createUserMessage`
  `dsh-llm/lib/index.js:60-65`（`id: brandString(randomUUID())`，`brandString` 运行时恒等 `dsh-brand/lib/index.js:20-22`）。
  本插件零静态宿主依赖且 `LlmService` 不暴露 `createUserMessage`，故 `buildUserMessage` 按同一形态自造。
- **测试**：`tests/adapter/active-comm.test.mjs`（12 例：五类出口零残留／throw 清目录／模拟重启合规消息＋硬约束＋risk／
  resolveAgent 失败／上限 200／24h stale／流尾收尾＋保险／关停保留文件／payload 序列化永不丢／resolveAgent 超时／
  IMAGE_OFFLOAD outcome=error／清理）；四组反证（裸 content、旧软文案、裸 JSON.stringify、无超时＋不设 N5 outcome）各自红。
  **现役 3080 未实装**，须在 3082 测试环境经历多次真实重启验证。

## 7. 安装与部署

生产部署走「冻结副本＋四闸＋D05 部署入口」流程，本仓 README 不展开——完整步骤（冻结副本机制、
`--register/--verify/--deploy` 三步与 token 自铸、回滚、旧登记表迁移、3080 生产实例备忘）见
**[docs/DEPLOYMENT.md](<docs/DEPLOYMENT.md>)**。开发环境只跑测试，不碰 `~/.dsh/installed/`。

## 8. 测试快速开始

```bash
npm test        # 十一套件（基线 379 例，含 active-comm AC1-AC25；清单与计数演进见 docs/TESTING.md）
npm run test:core       # 钩子核心套件（hook-core.test.mjs）
npm run test:isolated   # 隔离家目录跑测试（scripts/test-isolated.ps1）
```

plugtest 行为级全链（隔离 home＋独立端口＋四要素证据档）与报告模板见 **[docs/TESTING.md](<docs/TESTING.md>)**。

## 9. 文档地图与迁移兼容

| 文档 | 内容 |
| --- | --- |
| [docs/DESIGN.md](<docs/DESIGN.md>) | 设计总纲：分层、队列模型、三条触发、粒度匹配、继承链、禁用段、手选两层、IMAGE_OFFLOAD、身份映射、杀开关（带函数锚） |
| [docs/DECISIONS.md](<docs/DECISIONS.md>) | 裁决档案：用户历次裁决逐字原话＋日期＋落点 |
| [docs/UNATTENDED_RECOVERY.md](<docs/UNATTENDED_RECOVERY.md>) | 无人值守永动：活跃通信台账（LLM/工具/子代理）+ 重启恢复 + checkpoint 断点续传 + 目标续轮；宿主签名、端点、E2E、边界、决策索引 |
| [docs/DEPLOYMENT.md](<docs/DEPLOYMENT.md>) | 部署运维：冻结副本、D05 入口、杀开关、回滚、迁移、生产实例备忘 |
| [docs/TESTING.md](<docs/TESTING.md>) | 测试指南：十套件基线、test:core 已知外观、test:isolated、plugtest 流程、报告模板 |
| [docs/INCIDENTS.md](<docs/INCIDENTS.md>) | 事故与排查索引：现象/根因/修复 commit/详细报告路径 |
| [docs/RESTART_BAN.md](<docs/RESTART_BAN.md>) | **重启禁令**（用户裁决 2026-12-04）：lead 永久不得重启任何宿主、不得派子代理重启、「批准一次」≠「批准一类」；含四次事故链 |

**pre-send 并入（用户裁决 2026-11-30 A 方案；并入完成于本分支基点 `613d7d8` 之前，`lib/index.js:5-6` 头注）**：
dsh-llm-pre-send 整体并入本插件，
`inject=[]` 不阻塞宿主启动序（`lib/index.js:22-26`）；钩子在 apply 内挂 `llm/stream`＋`session/event`，
dispose 即卸载（`lib/index.js:645-655`）；跨仓文件契约废除（池数据进程内直读，`lib/adapter/api-pool.mjs:1-9`）。
改名迁移 26 类对照见 `lib/adapter/hook-core.mjs:372-380` 与 reports/PRE_SEND_MERGE_PLAN.md。
