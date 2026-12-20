# DESIGN — api-master 设计总纲

> 本文档从当前代码反写，每节带函数名锚。模型目录收录口径见第 12 节。

## 1. 分层架构

三层：**面板（lib/client.js）→ 服务端（lib/index.js＋三个 store）→ 钩子（lib/adapter/plugin-shell.mjs → hook-core.mjs）**。
- 面板只走 HTTP 端点 `/api/api-master/api`，判定函数在客户端镜像一份（面板不能 import 服务端模块，`lib/client.js:66`）。
- 服务端持有三 store：poolStore（会话池）、modelPoolStore（全局池）、presetTaskMapStore（映射），apply 内装配
  （`lib/index.js:601-655`）；钩子与面板同进程，池数据经 `setPoolReader` 进程内直读（`lib/adapter/plugin-shell.mjs:397`），
  跨仓文件契约已废除（`lib/adapter/api-pool.mjs:1-9`）。
- 钩子壳只做三件事：桥接 `llm/stream` waterfall 到核心 `intercept`（`makeNextAdapter`，`plugin-shell.mjs:71`）、
  订阅 `session/event` `model/selection` 镜像 leader 手选（`attachSignalSubscription`，`plugin-shell.mjs:316`）、注入
  poolReader；核心静态 import（不做热加载，`plugin-shell.mjs:42`）。

## 2. 队列模型（全量＋available 标记）

注册表 `loadRegistry()` 载入全部流经 API；`maintainQueue`（`hook-core.mjs:1421-1457`）四步：
①全置 `available=false`（:1423）→ ②按 `queuePlanOf` 计划（身份编排＋来源标注 request-payload/leader-slot/allowlist/
model-current/legacy-state）对**全量**逐项打标记（:1425-1435）→ ③leader 跳过允许清单（:1443）→ ④可用项按计划
优先级排序、恒 false 项保持注册表原序垫底（:1445-1455）。**队列＝全量＋有效/无效标记**：不可用项不参与尝试但留在队列里可观测；大循环只试 `available=true` 项（`hook-core.mjs:2064-2065`）。
可用性判定链：任务池条目 `taskPoolEntries`（池页勾选 false＝占位不进队列，reason='pool-unchecked'）→ 总开关
`switchVerdictOf` → 会话池 `poolAllowsCandidate`，被剔除项分别记 `excludedBySwitch`/`excludedByPool`
（`api-pool.mjs:374-397`）。

## 3. 三条触发（任一依赖变化立即 continue）

等待循环 `waitForQueueChange`（`hook-core.mjs:1985-2018`）把 5 分钟轮间等待切成 3 秒段（`LOOP_WAIT_SEGMENT_MS`，
`hook-core.mjs:474`），每段依次查三条触发：
1. **bumpConfig store 写入**：poolStore/modelPoolStore/presetTaskMapStore 每次写成功即 `bumpConfig`（`lib/pool.mjs:263,280`；
   `lib/model-pool.mjs:721,833`），版本号 +1 唤醒全部 `sleepConfigSignal` 等待者（`lib/config-signal.mjs:25-61`）；
   任一依赖项发生变化即触发 continue（config-signal.mjs:2）。
2. **分槽比对**：`syncMainApiOnWait`（`hook-core.mjs:1903-1974`）leader 侧取宿主 `model.current()` 与在跑路由/分槽
   比对，不同则刷新在跑路由＋按 'model-current' 写槽＋置 changed（:1923-1937）；子代理侧观察 leader 会话同口径落槽
   （:1956-1969）。
3. **B′ 失明世界退化**：`sessionModelCurrentOf` 不可达（服务缺席/抛错/thenable 归一 null）时，实时比对与队列签名
   全盲——订阅镜像写下的分槽是唯一活信号，读槽与在跑基线不同即采纳槽值唤醒（`hook-core.mjs:1939-1953`）。

段末重建队列比对可用键签名（`queueSignatureOf`，键＋来源双要素）与 leader 分槽键，任一变化即提前结束等待
（`hook-core.mjs:2005-2011`）；5 分钟总时长（`LOOP_WAIT_MS`）不变。

## 4. 会话池 API 粒度匹配

- 勾选键＝`provider::model`（与全局池 keyOf 同形）；匹配＝精确 API 键 ∨ 裸 provider（旧 provider 级行值向后兼容）：
  `sessionPoolAllows`（`api-pool.mjs:115-119`）。服务端 `sessionAllowSetOf` 行值原样入集、name 只是显示标签
  （:76-93）；客户端镜像同规则（`lib/client.js` sessionPoolAllows）。
- 旧数据兼容三态：旧行原样保留（validate 不强转，`lib/pool.mjs:46-48`）；面板旧行＝组头级勾选＋标注
  「（旧版 provider 级，保存后转换为逐 API 勾选）」，用户点组头即固化（`lib/client.js:31-34`）；转换保留数据。

## 5. 继承链

**全局普通池 → 主对话 → 团队席 → 任务席**：`sessionAllowSetOf`（`api-pool.mjs:71-82`）——
`useSystem=true` → null（不限制＝由全局池兜底）；团队席未单独配置 → 取 main；任务席未单独配置 → 取**团队席有效列**
（面板与路由统一为同一口径，消除两套口径）。
存储层镜像 `resolveEffectiveApis`
（`lib/pool.mjs:97-100`）；面板「主对话默认继承全局普通池」＝useSystem 时主对话列镜像全局普通池条目（`lib/client.js:30`）。

## 6. disabledWindows 禁用段语义

- 每段 `"HH:MM-HH:MM"`，**起点含、终点不含**；终点可写 24:00（当日结束）；**允许 start>end 跨零点**
  （"22:00-06:00"＝22:00 起至次日 06:00 前）；start===end 零长段拒绝（`lib/model-pool.mjs:126-131` validateTimeSegment）。
- 可多段、可重叠，写盘前 `mergeDisabledSegments` 归一合并；空数组/缺省＝全天可用（`lib/model-pool.mjs:16-24`）。
- 判定 `switchTimeVerdict` 委托同一函数（请求路径与面板预览不分叉）；非法时段判不可用（防偷跑）；
  旧字段 `window` 只读兼容一版，取补集转禁用段（`lib/model-pool.mjs:19-21`）。

## 7. 手选两层规则

- 来源 leader-slot / request-payload 为手选豁免面（`api-pool.mjs:47-49`）：跳过任务池与会话池过滤。
- 对总开关只 override `disabled`（手动取消勾选）与 `unmanaged`（表外未登记），**不 override 禁用时段**：
  `manualPickAvailability`（`api-pool.mjs:307-312`）——outside-window/invalid-window → available=false 顺位下一个；
  override 命中以 `manual-override:<原因>` 透传可观测。
- API 级覆盖在 `apiSwitchVerdictOf`（`api-pool.mjs:345-354`）先过 provider 总闸、再查 `apiEntryOf`
  （inherit=false 才用自己的 enabled/disabledWindows）；手选同样受「总闸关 → 全不可用」约束（总闸不可 override）。
- 条目上的两个可选布尔标记（1.0.13）：`availIndependent:false`＝可用性跟随服务商（条目保留仅用于独立/保留时段）；
  `windowsInherited:true` 且带 `disabledWindows`＝时段继承服务商、已配时段仅保留不生效。两键缺省时按旧规则推断
  （`disabledWindows` 是否存在、`inherit:false` 即独立），旧数据零漂移；校验/归一在 `lib/model-pool.mjs`。

## 8. IMAGE_OFFLOAD 放回宿主机制

死链根因＝钩子把 `IMAGE_OFFLOAD_REQUIRED` 当普通失败吞进大循环无限换 API，宿主 dsh-compaction-image-offload 的
request-error handler 永不触发、图永不标 offloaded，每次重发从原始 payload 带图永远超预算。修复做法：
`handleDisallowed` 轮内命中 image 类错误且未被用户打断时，直接 `errorFinishStream(r.err, signal)` 放回宿主——
agent-loop 走 request-error → image-offload 剔图打标 → retry → 图已脱标收敛；failure 必须透传原始 r.err
（`offloadImages` 字段不能丢，宿主 :142 判 void 则不剔图）（`hook-core.mjs:2098-2107`）。

## 9. requestApiOverride 与 getter 口径

`reqCtx.requestApi` 不是冻结常量，而是 `defineRequestApiGetter` 挂的惰性访问器（`hook-core.mjs:2239-2249`）：
- get 口径：leader＝`sessionModelCurrentOf()`（实时选择恒优先）→ `requestApiOverride`（等待段采纳值，残余形态
  兜底）→ 本请求 payload；非 leader＝`requestApiOverride ?? payload`。
- set 口径＝只记 `this.requestApiOverride`（采纳通道，`hook-core.mjs:2248`）；`resolveMainApiForQueue` 对 leader
  且有采纳值时首跳取采纳值（:1198-1201）。
- 约束：payload 基线每次现取 `pickApi(reqCtx?.payload)`、不经 getter（否则与 model.current() 比对恒等、实时覆盖
  永不发生）——这是该约束要避免的死代码路径。

## 10. 身份与 preset 映射

- 身份标识：`identityKeyOf`（`api-pool.mjs:146-150`）——团队角色名覆盖 preset 名；payload 无标记时回落此函数；
  标记行 `[api-master:identity <key>]` 由 `appendIdentityMark` 追加在发送拷贝 messages[0] 末尾、经
  `identityKeyFromPayload`（:170）读回。
- 任务类型：`taskKindOf`（api-pool.mjs）——请求带 image 块 → multimodal（身份优先、带图改走多模态）；否则
  `presetTaskMap[identityKey]`（用户改过的）；再否则该标识是在册预设且按特征词现算的默认不是普通
  （`presetDefaults[identityKey]`）；未命中 → normal。队列维护每次现读映射表、默认表与全局池
  （每次队列维护时重新读取生成，:24）。查表顺序＝**用户数据 > 现算默认 > normal**。
- 自动默认映射（1.0.13 起，取代写死的名单）：**代理名单与默认类型都不在本插件落盘**——
  `presets.list` 每次现读宿主 `agentPresets` 注册表（`agentPresets.list()`，透传 id/name/description/broken），
  并对每个在册预设用同一纯函数 `defaultPresetTaskKind({ id, name })`（`lib/model-pool.mjs`）算出
  `defaultKind`，连同最终生效的 `kind` 与 `source`（`user` 用户改过／`default` 现算默认）一并带出：
  `presets: [{ id, name?, description?, broken?, kind, source, defaultKind }]`（字符串行也转成只带 id 的对象，形状恒定）。
  判定规则：取 id 的各段（按 `-` `_` `/` `:` `.` 与大小写变化切开）与显示名里的词，逐个与词表（`PRESET_KIND_WORDS`）
  做**整词或前缀**匹配（`presetWordHit`，不做任意子串）：英文/ASCII 特征词＝词等于它，或特征词长度 ≥3 时以它开头
  （`reviewer`←`review`、`planning`←`plan`、`analysis`←`analy`、`researcher`←`research`、`tester/testing`←`test`、
  `guardian`←`guard`）；长度 <3 的 `pm`、`qa` 只认整词相等；非 ASCII 的中文特征词（审/评/核/析/规划/守护/视觉/识图/多模态）
  保持「包含」。先判多模态、再判逻辑型、都不中＝普通；**描述不参与**（描述说的是整个插件）。
  **精确 id 的规范默认**：`PRESET_CANONICAL_DEFAULTS`（冻结常量）在特征词判定之前查，只在 id 完全相等时生效——
  `expert-team`（「专家团模式」本体）→ `logic`（既定规范默认；该 id 没有任何命中词）。这只是这一条规范默认，
  不是扩充词表的理由；`expert-team-*` 角色名仍按特征词走（`pm`/`reviewer`/`qa`/`architect`/`researcher` 等命中逻辑型，其余普通）。
  词表是通用特征词（来源＝1.0.11 两张被删表的键里出现过的词），不是任何用户的名单。
- 路由侧同源：异步入口（`presetRegistryFacts`，`api-pool.mjs`）对带预设名的请求查一次注册表，把
  `{ id: 非普通的默认类型 }` 挂到 `reqCtx.presetDefaults`，同步的 `queuePlanOf` 只读；面板与对话类型标注
  （`identity.current` / `seatRole.set` / 预设切换事件）走同一张表（服务端 `presetDefaultsNow()`；预设切换事件
  用最近一次请求取到的表）。注册表读不到（旧宿主／服务缺席）→ 没有默认表，行为与 1.0.11 相同（未改过的按普通）。
  带来的代价：带预设名的**所有**请求（含主对话）都多一次 `agentPresets.list()`（此前只有子代理/团队席查）。
  **已知边界（不改代码）**：预设切换事件的类型标注（`notePresetSelected`，由 `plugin-shell.mjs` 回调）只带映射表、
  带不了默认表，用的是**最近一次请求取到的默认表**（`hook-core.mjs` 的 `lastPresetDefaults`）；宿主重启后、下一次请求
  发出前的预设切换按「无默认表」算（未改过的显示普通），下一次请求即按新表纠正。
- 手选与默认：席位定位手选（`manual=true`）到某在册预设且命中其现算默认时，按该预设默认走、带图也不越过
  （与手选命中映射/类型词同口径）；手选了但映射、类型词、默认都不命中 → 仍按带图/缺省走。
- 映射页的行（1.0.13 起）：**登记表全部在册预设 ∪ 用户文件里已有的键**（`presetMapRows`，`lib/client.js`），按名码点序；
  没有「添加映射」行，`presetTaskMap.set` 拒绝登记表里没有的新键（400；文件里已有的旧键允许保留与删除）。
  **映射表只存用户改过的条目**：默认值不写盘；把一行改回默认值＝该键移除（`setPresetMappingKind`）。
  在册预设的行不可删（删了下次按默认补回）；登记表里已没有的旧键（预设被卸载）保留显示、可删。
  新装用户映射文件为空、首次保存前不生成；已有映射文件原样读回。
  存储形状不变（`{ version, presetTaskMap: { <身份标识>: logic|normal|multimodal } }`），旧文件零迁移。
- 任务类型判定分两层（1.0.13 起）：`taskKindOf`（纯函数，签名不变）管常态——带图 multimodal、映射命中按映射、
  规范类型词直选、在册预设按现算默认、其余 normal。`resolveTaskKindOf` 在其上加**一条异常兜底**：子代理/团队席带了预设名、
  但该名字在宿主 agentPresets 注册表里查无（`presetUnregistered`）→ **逻辑型**（`UNKNOWN_TASK_KIND`，来源标 `unknown-fallback`）。
  来源标新增 `preset-default`（在册预设的现算默认命中）；`map` 仍只表示用户改过的条目命中。
  为什么兜底是逻辑型：预设查无＝某个插件没正确注册 agent 类型，这个子代理「设置的代理类型未知」；宁可用更强的模型，
  也不能让推理任务因注册缺失被悄悄降档。**不兜底**的情形（都按 normal）：主对话（本就没角色名）；子代理没带预设名
  （老会话头/老宿主的常态）；预设在系统里正常存在、只是用户没改过（新用户就是这样，按现算默认走）。优先级：带图 > 手选 > 用户映射 > 现算默认 > 兜底（查无预设才走兜底）。
  `presetUnregistered` 的求法：宿主注册表没有同步读名单的公开方法（`list()` 内部 `await` 挂载诊断），而路由 `queuePlanOf`
  是同步的——所以由异步入口 `intercept` 在进路由前调 `isPresetUnregistered(identity, ctx)` 算好挂到 `reqCtx`，`queuePlanOf` 只读；
  注册表缺席/旧宿主无 `list`/查询抛错/返回非数组 → `false`（查不了就不当异常，不误伤）。同步直调 `queuePlanOf` 不带该字段 → 不兜底。
  来源于观测行 `taskKindSource` 可辨：`map`（用户改过的映射命中）/`preset-default`（在册预设现算默认命中）/`canonical`（手选规范类型词）/`default`（什么都没设）/`image`（带图）/`unknown-fallback`（异常兜底）——面板与台账据此区分「用户设的」「自动默认落的」与「兜底落的」。
- 判定观测（用于在对话窗口标注当前智能体类型）：`queuePlanOf` 算出 `taskKind` 后，把同一组值记进进程内表
  `identityObservations`（`hook-core.mjs:1015-1038`；写入点 :1463-1480；键＝请求所属会话 id，上限 2000，超限淘汰最旧）：
  `identityKey`、`taskKind`、`source`（`payload-mark|role-name|preset|fallback`）、`taskKindSource`（`image|map|preset-default|canonical|default|unknown-fallback`）、
  `poolConfigured`、时刻。只读端点 `identity.current` 回放该行；无观测时按会话注册表推断席位：该席位有手动定位 → 按手动定位给出类型（`override:true`）；无手动定位但会话当前预设已知 → 按该预设走路由同一判定给出自动类型（`unknown:false`、`override:false`、`setting:'auto'`、`source:'preset'`，标签与对话当前代理类型同步，中途切换无需发请求即可见；`taskKindSource` 取 map/default）；无手动定位且预设名为空 → `{ unknown:true, seat, seatSource:'session' }`（客户端据此允许先设定类型）；推不出席位才返回裸 `{ unknown:true }`。
  客户端入口按钮挂载时并行拉 `pool.get`＋`identity.current`，之后每 `IDENTITY_TYPE_POLL_MS`（3 秒，`lib/client.js:652`）
  轮询并显示「类型：逻辑型|普通|多模态|未判定」（`lib/client.js:1202-1240`）。纯观测：不参与路由、不落台账、进程重启即清空。
- 观测的即时刷新（1.0.13 起，类型标签与会话实际代理类型同步）：除每次 LLM 请求重算外，另有两个不发请求也会改观测的入口——
  ① 用户在席位类型面板保存/清空定位（`seatRole.set` → `refreshIdentityObservation`）；② **会话中途切换 agent 预设**：
  宿主以会话事件 `agent-preset/selected` 广播，插件壳在应用根另挂一个 `session/event` 监听（`plugin-shell.mjs` `attachPresetSelectionSubscription`，
  独立闩），收到即调 `notePresetSelected`（`hook-core.mjs`）按新预设名用同一个 `taskKindOf` 重算——不等下一次 LLM 请求。
  优先级与请求路径一致：请求自带标记 > 手选席位定位 > 预设名；畸形事件（`agentPreset` 非字符串）不改任何状态；
  无观测的会话不造行。**会话创建头里的 `agentPreset` 是创建时冻结的事实，不反映中途切换**，所以判定不直接读它：
  `resolveIdentity`（请求路径）与 `identityOfSession`（面板无观测兜底）都经 `currentPresetOfSession` 优先读宿主注册表
  `agentPresets.presetForSession(session)`（会话投影＝创建头初值＋之后每次选择事件折叠），注册表缺席/旧宿主无此方法/抛错/返回空才回落创建头。
  因此中途切换后的下一条真实请求，路由与标签按同一个新预设算。

## 11. 杀开关

三层判定，任一命中即停用且零副作用：
①HTTP 端点 `createKillswitch`（`lib/index.js:152-165`）：env `API_MASTER_DISABLE==='1'` 或标志文件
`disableMarkerPath` 存在（实时 stat，异常按不存在）；②钩子入口第一判（`hook-core.mjs:2200-2219`）：同名 env＋
标志文件，旧名 `LLM_PRE_SEND_DISABLE`/`~/.dsh_llm_pre_send_disable` 兼容一版（命中打 WARN）；③钩子总闸服务
`hooksKillswitch.isDisabled('api-master')`（旧键 'llm-pre-send' 兼容，`plugin-shell.mjs:280-293`）。
命中时钩子直通原生流、不读写任何路由存储；端点数据方法照常应答（面板仍可查看与修改配置，顶部提示暂不生效）。

## 12. 模型目录以 yml 为真相源

- **背景**：`providers.list` 早期以宿主 `llm.listModels`（pi-ai 适配器）为模型目录源。pi-ai 装目录自带显式
  `models` 时本应完全替换（`resolveRouteModels`：`configured.length>0 ? configured : defaults`），但运行时实际观测到
  yml 只剩 glm-5.4 仍返回 glm-5.3-flash——宿主目录与 yml 不一致，导致「设置里删了池里还有」。
- **修法**：`collectProviders` 的模型目录改为 `readProviderModelsFromYml(profileYmlPath)`（`lib/index.js`）解析
  `cordis.patch.yml` 的 `llm-pi-ai.config.providers.<id>.models` 为真相；该 provider 在 yml 有**非空** models → 以 yml
  为准（宿主多说的不收录），yml 无该 provider / models 空 → 回落 `llm.listModels` 宿主目录。
  `profileYmlPath` 未显式配置时不猜路径（不读 `~/.dsh` 生产 yml——测试/headless 必须与生产隔离）。
- **边界**：source B（subagent-model-selection-settings allowedModels）对目录来自 yml 的 provider 跳过合并，
  不复活 yml 已删的模型；目录来自宿主的照并（保留「宿主 UI 加的模型进池」）。

### 收录口径：宿主 providers 清单是唯一依据

上述「yml 为真相源」仍是模型目录的读取方式，但收录口径在此基础上收紧为三条规则：

1. **宿主清单唯一依据**（`collectProviders` 的收录闸）：已映射 provider 按凭据探测结果决定——未登录 / 无 key → 不收录；
   **未映射 provider 一律不收录**（无法证明可用；即不采用「有模型就收录、不得静默消失」的宽口径）。
   `includeUnavailable` / `showUnknown` 为诊断开关，可让不可用 / 未映射项可见，默认关闭。
2. **显示层同步**：`poolViewRows`（全局池）与 `initEditState`（对话池）对宿主清单里没有的条目直接剔除，不再保留标 stale
   （陈旧标记）。
   **展示面与系统模型库一致，自有数据仅作台账**：「API 总开关」页展示面上出现的每个对象——服务商块、
   块内模型行、页头「共 N 个 provider」与块头「N 个 API」——**当且仅当**它在宿主当前 `providers.list` 清单里；判定收成
   `catalogEntryOf(providers, provider, model?)` 一处（`lib/client.js`），服务商级与模型级都走它。开关表 `apiSwitches`
   （含 `apis` 模型覆盖）只作台账，供编辑与写回用，不参与决定显隐；被隐藏的条目原样留在编辑态与存储文件里，对象加回宿主
   清单即重新显示，保存往返不丢。
3. **状态路径与迁移边界**：三个状态文件缺省落
   `$DSH_HOME/data/plugins/api-master/api-master-{pools,model-pools,preset-task-map}.json`；仅当 `DSH_HOME` 未设
   （即默认 `~/.dsh`）时才迁移旧位置 `~/.dsh_rule_api_master_*.json`（复制，旧文件保留）；设置了 `DSH_HOME` 的实例
   不读取用户主目录下的历史状态，多个实例彼此彻底独立。

## 13. 池清洗对账（以状态对账为准）

- `prunePoolAgainstCatalog`（`lib/index.js`）在**每次** `providers.list` 对账时清洗磁盘池：三池里宿主目录
  （yml 真相源）已知且不含该 model 的条目剔除并回写，有变更才写。
- **看状态不看过程**：清洗挂在每次对账而非「目录哈希变化」事件——宿主重启后系统库已是删过态、哈希不变，
  死条目照样要清（若挂「目录哈希变化」事件，重启后哈希不变即漏删）。幂等：无死条目不回写。
- 目录不可得（providers 空 / provider 缺 models 字段）不动池，防误删用户配置。
- 钩子路由与面板读同一份磁盘池，所以清掉即同时清路由死条目（`modelPool.get` 直接吐磁盘）。
