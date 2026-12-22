# 冷恢复时把预设缺失或损坏的子会话换成缺省预设

本文说明 api-master 在宿主重启后自动续跑（启动点火）中断的子代理/队友之前，如何处理其预设名已在系统里不存在或挂载失败的情况。行为说明见 `UNATTENDED_RECOVERY.md` 3.5 节。

## 一、宿主行为与插件切入点

宿主重启后恢复一个子代理时，先从会话日志取预设名（最后一条 `agent-preset/selected` 事件算出的投影；没有这类事件取创建头 `agentPreset`），原样去预设登记表查；查不到或该定义挂载失败就拒绝，对外报 `subagent "<id>" is unavailable`（`dsh-subagent\lib\index.js:2300-2302`、`:2325`；登记表 `dsh-agent-preset-registry\lib\index.js:651-655` 抛 `agent-preset/not-found`，`:656-665` 抛 `agent-preset/invalid`）。宿主没有回落路径：缺省预设只在「没记名字」时使用（`:649`、`:471-473`）；读名字到装配之间没有事件或回调；`select` 对已开跑的会话上锁（`:769`）。

api-master 的冷恢复借宿主子代理通道发起（`lib/index.js:1515-1521`、`lib/adapter/active-comm.mjs:931-932`），因此停在同一个判定上，并在 24 小时内等待重试（`active-comm.mjs:61`、`988-990`）。

## 二、做法：把会话换成缺省预设

冷恢复调用 `subagents.prompt` **之前**，对每条待恢复子会话（子代理与队友走同一段代码）：

1. `sessionPersistence.open(sid, 'write')` 拿写句柄（只占写所有权，不启动会话、不触发恢复）；`handle.read()` 取全部事件，按宿主同规则算「恢复时会用的预设名」＝最后一条 `agent-preset/selected` 的 `data.agentPreset`，没有则 `handle.header.agentPreset`。
2. 该名字为空 → 不动（宿主本来走缺省）。
3. `agentPresets.list()` 里有该名字且无 `broken` → 不动。
4. 查无，或 `broken !== undefined` → **把会话换成缺省预设**：取缺省预设名（`agentPresets.remoteExportList()` 里 `isDefault` 那一行的 id）；确认它在 `list()` 里且无 `broken`；往句柄追加 `{ type: 'agent-preset/selected', seq: 最后事件 seq+1（无事件则 0）, time: Date.now(), data: { agentPreset: <缺省名> } }`，`flush()`，`close()`。
5. 写句柄在 `finally` 里确保 `close()`（写所有权释放后才调 `subagents.prompt`，否则宿主恢复撞 `SessionAlreadyOwnedError`）。
6. 任一环节失败（服务缺席、写所有权被占、缺省预设读不到或本身 `broken`、`append`/`flush` 抛错）→ 记一行日志说明原因，按现状继续（宿主会拒，残留留待下轮重试）。

### 2.1 依据（宿主接口）

- 恢复时预设名的取法：先取会话日志里最后一条 `agent-preset/selected` 事件算出的投影，取不到才取创建头（`dsh-subagent\lib\index.js:2300-2302`；投影 `init` 取头、`apply` 遇到 `agent-preset/selected` 覆盖，`dsh-agent-preset-registry\lib\index.js:51-52`）。所以往日志追加一条带缺省预设名的事件，恢复就会按缺省预设装配。
- `ctx.sessionPersistence.open(id, 'write')` 是宿主公开服务（`dsh-session-persistence\lib\types\index.d.ts:133`），句柄有 `read`/`append`/`flush`/`close`（`handle.d.ts:88-105`）。会启动会话的入口（`sessionController.resume`/`claim`）不用于此处。
- 事件信封 `{type, seq, time, data}`；`seq` 必须等于存储的下一序号（连续性校验 `dsh-session-persistence-jsonl\lib\index.js:227`、打开时 `cursor: stored.events.length` 同文件 `:2533`）；`agent-preset/selected` 的 `data` 无字段校验，取 `data.agentPreset` 字符串（登记表 `:52`）。
- 写句柄关闭前，宿主恢复会撞单写所有权（`SessionAlreadyOwnedError`）——追加、flush、close 之后才能调 `subagents.prompt`。
- api-master 冷恢复链的服务取用器：`sessionController`、`subagents`、`sessionQuery`、`agentPresets`、`sessionPersistence`（`lib/index.js:1511-1542`，均运行时 `ctx.get(...)`，不加 `inject`）。
- 缺省预设的读法：登记表 `remoteExportList()` 返回 `{ presets: [...{isDefault}] }`（`:601-606`）；`list()` 的每行带 `broken`（`:588-595`）。

### 2.2 队友（teammate）走同一段路径

队友就是子代理：`dsh-agent-team\lib\index.js` 全文对 `agents.create`/`agents.resume`/`followup` 零命中，一切经 `ctx.subagents`（team:464、603、614、805；包内注释「teammates are subagents」team:753）。创建与恢复都走 `dsh-subagent\lib\index.js` 同一段（创建 1560-1575，恢复 2293-2326），预设缺失在同一行拒（sub:2325）。

api-master 侧没有队友分叉：`lib/adapter\active-comm.mjs` 全文对 `teammate`、`identityKind` 零命中；冷恢复按「残留记录有没有父会话」分叉（am:993-996），队友会话头同样带 `parentSession`（sub:318），与子代理进同一条，调同一个 `subagents.prompt`（am:1075、1092；`lib\index.js`:1515-1522、1539）。插件区分队友/子代理只在发请求时的身份判定层（`hook-core.mjs`:828、903；`api-pool.mjs`:73），不影响恢复路径。

### 2.3 与「查无预设→逻辑型池」判定的关系

`resolveTaskKindOf` 的规则：子代理/队友的预设名在登记表查无 → 逻辑型池（`api-pool.mjs:346-356`）。会话被换成缺省预设后，`isPresetUnregistered` 见到的是在册的缺省预设名，此后按普通子代理走默认判定（不再走「查无→逻辑型池」）；这是换预设的自然结果，不做特判。

### 2.4 日志

前缀与启动点火一致，可在宿主日志里按 `冷恢复` 检索：

```
[api-master] 启动点火：冷恢复把预设 <原名> 换成缺省预设 <新名>，会话 <sid>
[api-master] 启动点火：冷恢复预设检查：会话 <sid> 的预设 <名> 在表里且正常，不动
[api-master] 启动点火：冷恢复预设检查：会话 <sid> 未记录预设名（恢复时宿主走缺省预设），不动
[api-master] 启动点火：冷恢复预设检查：会话 <sid> 跳过（<原因>）；按现状继续（宿主会拒，残留留待下轮重试）
```

## 三、边界

- 缺省预设本身若也坏了或不在表里：不做替换，按现状拒绝（`list()` 会给缺省预设标 `broken`）。
- 已被写成缺省预设名的会话，原预设名（日志旧事件里）仍在，但恢复只认最后一条——不再回退。
- 宿主 `sessionQuery` 内存缓存在直接写盘后是否立刻翻新未核；恢复路径读的是持久层，按句柄契约（`handle.d.ts:46-49`），追加解析后新读可见。
- 用户或主会话直接给这个子代理发消息触发的恢复（不经 api-master 冷恢复）：没有插手口，仍是 `unavailable`。只有 api-master 自己启动点火的那条路被接住。
- 预设「查得到但坏了」：按上面第 4 步处理（换成缺省预设）。
- 队友（teammate）身份：与子代理同一段代码，同一挂点。
- 没查到的两处（保留原样）：宿主侧把会话登记为队友的那段代码（只搜了两个包）；`subagents.prompt` 内部 3199 行之后到 `deliverToMember` 的中间段。

## 四、改动面与可逆性

- 改动面：`lib/adapter/active-comm.mjs`（前置检查与换预设）、`lib/adapter/api-pool.mjs`、`lib/index.js`（服务取用器传参）、对应测试、文档。
- 验收：独立实例、假模型、真实浏览器；覆盖预设在册不动、查无换缺省、坏定义换缺省、缺省不可用不动、追加一条连续事件、重启后再恢复等。
- 可逆：纯插件侧改动；整版回滚按 `ROLLBACK_1.0.14.md`。
