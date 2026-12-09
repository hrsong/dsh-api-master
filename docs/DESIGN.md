# DESIGN — api-master 设计总纲

> 本文档从在役代码反写（HEAD `4ae0c67`），每节带函数名锚。2026-12-08 修订见 §12。

## 1. 分层架构

三层：**面板（lib/client.js）→ 服务端（lib/index.js＋三个 store）→ 钩子（lib/adapter/plugin-shell.mjs → hook-core.mjs）**。
- 面板只走 HTTP 端点 `/api/api-master/api`，判定函数在客户端镜像一份（面板不能 import 服务端模块，`lib/client.js:66`）。
- 服务端持有三 store：poolStore（会话池）、modelPoolStore（全局池）、presetTaskMapStore（映射），apply 内装配
  （`lib/index.js:601-655`）；钩子与面板同进程，池数据经 `setPoolReader` 进程内直读（`lib/adapter/plugin-shell.mjs:397`），
  跨仓文件契约已废除（`lib/adapter/api-pool.mjs:1-9`）。
- 钩子壳只做三件事：桥接 `llm/stream` waterfall 到核心 `intercept`（`makeNextAdapter`，`plugin-shell.mjs:71`）、
  订阅 `session/event` `model/selection` 镜像 leader 手选（`attachSignalSubscription`，`plugin-shell.mjs:316`）、注入
  poolReader；核心静态 import（放弃热加载，设计决定 4，`plugin-shell.mjs:42`）。

## 2. 队列模型（全量＋available 标记）

注册表 `loadRegistry()` 载入全部流经 API；`maintainQueue`（`hook-core.mjs:1421-1457`）四步：
①全置 `available=false`（:1423）→ ②按 `queuePlanOf` 计划（身份编排＋来源标注 request-payload/leader-slot/allowlist/
model-current/legacy-state）对**全量**逐项打标记（:1425-1435）→ ③leader 跳过允许清单（:1443）→ ④可用项按计划
优先级排序、恒 false 项保持注册表原序垫底（:1445-1455）。**队列＝全量＋有效/无效标记**（设计决定（2026-12-02），
commit `3456c02`）：不可用项不参与尝试但留在队列里可观测；大循环只试 `available=true` 项（`hook-core.mjs:2064-2065`）。
可用性判定链：任务池条目 `taskPoolEntries`（池页勾选 false＝占位不进队列，reason='pool-unchecked'）→ 总开关
`switchVerdictOf` → 会话池 `poolAllowsCandidate`，被剔除项分别记 `excludedBySwitch`/`excludedByPool`
（`api-pool.mjs:374-397`）。

## 3. 三条触发（任一依赖变化立即 continue）

等待循环 `waitForQueueChange`（`hook-core.mjs:1985-2018`）把 5 分钟轮间等待切成 3 秒段（`LOOP_WAIT_SEGMENT_MS`，
`hook-core.mjs:474`），每段依次查三条触发：
1. **bumpConfig store 写入**：poolStore/modelPoolStore/presetTaskMapStore 每次写成功即 `bumpConfig`（`lib/pool.mjs:263,280`；
   `lib/model-pool.mjs:721,833`），版本号 +1 唤醒全部 `sleepConfigSignal` 等待者（`lib/config-signal.mjs:25-61`）；
   设计决定原话「任何一个依赖项发生变化，都必须触发 continue」（config-signal.mjs:2）。
2. **W1 分槽比对**：`syncMainApiOnWait`（`hook-core.mjs:1903-1974`）leader 侧取宿主 `model.current()` 与在跑路由/分槽
   比对，不同则刷新在跑路由＋按 'model-current' 写槽＋置 changed（:1923-1937）；子代理侧观察 leader 会话同口径落槽
   （:1956-1969）。
3. **B′ 失明世界退化**：`sessionModelCurrentOf` 不可达（服务缺席/抛错/thenable 归一 null）时，R1 实时比对与队列签名
   全盲——订阅镜像写下的分槽是唯一活信号，读槽与在跑基线不同即采纳槽值唤醒（`hook-core.mjs:1939-1953`；
   根因报告 `.worktrees/<testkit>/<内部档案>`，修复 commit `d0618c0`）。

段末重建队列比对可用键签名（`queueSignatureOf`，键＋来源双要素）与 leader 分槽键，任一变化即提前结束等待
（`hook-core.mjs:2005-2011`）；5 分钟总时长（`LOOP_WAIT_MS`，用户亲定）不变。

## 4. 会话池 API 粒度匹配

- 勾选键＝`provider::model`（与全局池 keyOf 同形）；匹配＝精确 API 键 ∨ 裸 provider（旧 provider 级行值向后兼容）：
  `sessionPoolAllows`（`api-pool.mjs:115-119`）。服务端 `sessionAllowSetOf` 行值原样入集、name 只是显示标签
  （:76-93）；客户端镜像同规则（`lib/client.js` sessionPoolAllows）。
- 旧数据兼容三态：旧行原样保留（validate 不强转，`lib/pool.mjs:46-48`）；面板旧行＝组头级勾选＋标注
  「（旧版 provider 级，保存后转换为逐 API 勾选）」，用户点组头即固化（`lib/client.js:31-34`）；QA 实测
  G-1 转换保留数据（`<内部档案>.md` A5，修复 commit `d23ca30`）。

## 5. 继承链

**全局普通池 → 主对话 → 团队席 → 任务席**（设计决定（2026-12-02））：`sessionAllowSetOf`（`api-pool.mjs:71-82`）——
`useSystem=true` → null（不限制＝由全局池兜底）；团队席未单独配置 → 取 main；任务席未单独配置 → 取**团队席有效列**
（QA SG-2 发现「面板与路由两套口径」，路由级修复 commit `a775a68`，判别用例见
`<internal-doc>` §3.1）。存储层镜像 `resolveEffectiveApis`
（`lib/pool.mjs:97-100`）；面板「主对话默认继承全局普通池」＝useSystem 时主对话列镜像全局普通池条目（`lib/client.js:30`）。

## 6. disabledWindows 禁用段语义

- 每段 `"HH:MM-HH:MM"`，**起点含、终点不含**；终点可写 24:00（当日结束）；**允许 start>end 跨零点**
  （"22:00-06:00"＝22:00 起至次日 06:00 前）；start===end 零长段拒绝（`lib/model-pool.mjs:126-131` validateTimeSegment）。
- 可多段、可重叠，写盘前 `mergeDisabledSegments` 归一合并；空数组/缺省＝全天可用（`lib/model-pool.mjs:16-24`）。
- 判定 `switchTimeVerdict` 委托同一函数（请求路径与面板预览不分叉）；非法时段判不可用（防偷跑，commit `1ff8015`）；
  旧字段 `window` 只读兼容一版，取补集转禁用段（`lib/model-pool.mjs:19-21`）。

## 7. 手选两层规则

- 来源 leader-slot / request-payload 为手选豁免面（`api-pool.mjs:47-49`）：跳过任务池与会话池过滤。
- 对总开关只 override `disabled`（手动取消勾选）与 `unmanaged`（表外未登记），**不 override 禁用时段**：
  `manualPickAvailability`（`api-pool.mjs:307-312`）——outside-window/invalid-window → available=false 顺位下一个；
  override 命中以 `manual-override:<原因>` 透传可观测。
- API 级覆盖在 `apiSwitchVerdictOf`（`api-pool.mjs:345-354`）先过 provider 总闸、再查 `apiEntryOf`
  （inherit=false 才用自己的 enabled/disabledWindows）；手选同样受「总闸关 → 全不可用」约束（总闸不可 override）。

## 8. IMAGE_OFFLOAD 放回宿主机制

死链根因＝钩子把 `IMAGE_OFFLOAD_REQUIRED` 当普通失败吞进大循环无限换 API，宿主 dsh-compaction-image-offload 的
request-error handler 永不触发、图永不标 offloaded，每次重发从原始 payload 带图永远超预算
（`.worktrees/<testkit>/<内部档案>` §结论 3）。修复（commit `c98bf0b`）：
`handleDisallowed` 轮内命中 image 类错误且未被用户打断时，直接 `errorFinishStream(r.err, signal)` 放回宿主——
agent-loop 走 request-error → image-offload 剔图打标 → retry → 图已脱标收敛；failure 必须透传原始 r.err
（`offloadImages` 字段不能丢，宿主 :142 判 void 则不剔图）（`hook-core.mjs:2098-2107`）。

## 9. requestApiOverride 与 getter 口径

`reqCtx.requestApi` 不是冻结常量，而是 `defineRequestApiGetter` 挂的惰性访问器（`hook-core.mjs:2239-2249`）：
- get 口径：维护者＝`sessionModelCurrentOf()`（实时选择恒优先，R1）→ `requestApiOverride`（等待段采纳值，W3 残余形态
  兜底）→ 本请求 payload；非 维护者＝`requestApiOverride ?? payload`。
- set 口径＝只记 `this.requestApiOverride`（W1/W3 采纳通道，`hook-core.mjs:2248`）；`resolveMainApiForQueue` 对 维护者
  且有采纳值时首跳取采纳值（:1198-1201）。
- R4 约束：payload 基线每次现取 `pickApi(reqCtx?.payload)`、不经 getter（否则与 model.current() 比对恒等、R1 覆盖
  永不发生）——这正是 W1② 死代码教训的机制根源。

## 10. 身份与 preset 映射

- 身份标识：`identityKeyOf`（`api-pool.mjs:146-150`）——团队角色名覆盖 preset 名；payload 无标记时回落此函数；
  标记行 `[api-master:identity <key>]` 由 `appendIdentityMark` 追加在发送拷贝 messages[0] 末尾、经
  `identityKeyFromPayload`（:170）读回。
- 任务类型：`taskKindOf`（:241-247）——请求带 image 块 → multimodal（身份优先、带图改走多模态）；否则
  `presetTaskMap[identityKey]`；未命中 → normal。队列维护每次现读映射表与全局池（设计决定（2026-12-01）
  「每次队列维护时重新读取生成」，:24）。
- 判定观测（2026-12-08「对话窗口标注当前智能体类型」）：`queuePlanOf` 算出 `taskKind` 后，把同一组值记进进程内表
  `identityObservations`（`hook-core.mjs:1015-1038`；写入点 :1463-1480；键＝请求所属会话 id，上限 2000，超限淘汰最旧）：
  `identityKey`、`taskKind`、`source`（`payload-mark|role-name|preset|fallback`）、`taskKindSource`（`image|map|default`）、
  `poolConfigured`、时刻。只读端点 `identity.current`（`lib/index.js:891-912`）回放该行；无观测返回 `{ unknown:true }`，不猜。
  客户端入口按钮挂载时并行拉 `pool.get`＋`identity.current`，之后每 `IDENTITY_TYPE_POLL_MS`（15 秒，`lib/client.js:153`）
  轮询并显示「类型：逻辑型|普通|多模态|未判定」（`lib/client.js:1202-1240`）。纯观测：不参与路由、不落台账、进程重启即清空。

## 11. 杀开关

三层判定，任一命中即停用且零副作用：
①HTTP 端点 `createKillswitch`（`lib/index.js:152-165`）：env `API_MASTER_DISABLE==='1'` 或标志文件
`disableMarkerPath` 存在（实时 stat，异常按不存在）；②钩子入口第一判（`hook-core.mjs:2200-2219`）：同名 env＋
标志文件，旧名 `LLM_PRE_SEND_DISABLE`/`~/.dsh_llm_pre_send_disable` 兼容一版（命中打 WARN）；③钩子总闸服务
`hooksKillswitch.isDisabled('api-master')`（旧键 'llm-pre-send' 兼容，`plugin-shell.mjs:280-293`）。
命中时端点全方法 403、钩子直通原生流，不读不写任何存储。

## 12. 模型目录以 yml 为真相源（设计决定（2026-12-03）「池读 yml」）

- **背景**：`providers.list` 早期以宿主 `llm.listModels`（pi-ai 适配器）为模型目录源。pi-ai 装目录自带显式
  `models` 时本应完全替换（`resolveRouteModels`：`configured.length>0 ? configured : defaults`），但运行时实测
  （3082）yml 只剩 glm-5.4 仍返回 glm-5.3-flash——宿主目录与 yml 不一致，导致「设置里删了池里还有」。
- **修法**：`collectProviders` 的模型目录改为 `readProviderModelsFromYml(profileYmlPath)`（`lib/index.js`）解析
  `cordis.patch.yml` 的 `llm-pi-ai.config.providers.<id>.models` 为真相；该 provider 在 yml 有**非空** models → 以 yml
  为准（宿主多说的不收录），yml 无该 provider / models 空 → 回落 `llm.listModels` 宿主目录。
  `profileYmlPath` 未显式配置时不猜路径（不读 `~/.dsh` 生产 yml——测试/headless 必须与生产隔离）。
- **边界**：source B（subagent-model-selection-settings allowedModels）对目录来自 yml 的 provider 跳过合并，
  不复活 yml 已删的模型（D20，4082 实爆第二层根因）；目录来自宿主的照并（保留「宿主 UI 加的模型进池」D15）。

### 2026-12-08 修订：宿主 providers 清单是唯一依据

上述「yml 为真相源」仍是模型目录的读取方式，但收录口径在此基础上收紧为三条规则（2026-12-08 决定）：

1. **宿主清单唯一依据**（`collectProviders` 的收录闸）：已映射 provider 按凭据探测结果决定——未登录 / 无 key → 不收录；
   **未映射 provider 一律不收录**（无法证明可用）。2026-12-03「有模型就收录，不得静默消失」的旧口径作废。
   `includeUnavailable` / `showUnknown` 为诊断开关，可让不可用 / 未映射项可见，默认关闭。
2. **显示层同步**：`poolViewRows`（全局池）与 `initEditState`（对话池）对宿主清单里没有的条目直接剔除，不再保留标 stale
   （陈旧标记）。注意：总开关页（apiSwitches）的 stale 保留语义不变——那是「用户配过的开关不丢」，与池无关。
3. **状态路径与迁移边界**：三个状态文件缺省落
   `$DSH_HOME/data/plugins/api-master/api-master-{pools,model-pools,preset-task-map}.json`；仅当 `DSH_HOME` 未设
   （即默认 `~/.dsh`）时才迁移旧位置 `~/.dsh_rule_api_master_*.json`（复制，旧文件保留）；设置了 `DSH_HOME` 的实例
   不读取用户主目录下的历史状态，多个实例彼此彻底独立。

## 13. 池清洗对账（设计决定（2026-12-03）「不要在记录过程，要看状态」）

- `prunePoolAgainstCatalog`（`lib/index.js`）在**每次** `providers.list` 对账时清洗磁盘池：三池里宿主目录
  （yml 真相源）已知且不含该 model 的条目剔除并回写，有变更才写。
- **看状态不看过程**：清洗挂在每次对账而非「目录哈希变化」事件——宿主重启后系统库已是删过态、哈希不变，
  死条目照样要清（首版 `d1cdfd9` 挂在变化上、重启后失效，`5d44458` 修正）。幂等：无死条目不回写。
- 目录不可得（providers 空 / provider 缺 models 字段）不动池，防误删用户配置。
- 钩子路由与面板读同一份磁盘池，所以清掉即同时清路由死条目（`modelPool.get` 直接吐磁盘）。
