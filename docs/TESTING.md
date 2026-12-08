# TESTING — api-master 测试指南

## 1. 单测：npm test 十二套件与计数基线

`npm test` 串行跑十二个套件（`package.json:41`），零外部依赖（node:test 直跑、不启宿主）：

| # | 套件 | 覆盖 |
| --- | --- | --- |
| 0 | `tests/state-path.test.mjs` | 状态文件路径：`$DSH_HOME` 解析、旧路径迁移与边界（显式 DSH_HOME 不迁移），全部用例注入临时目录 |
| 1 | `tests/pool.test.mjs` | 会话池存储：schema 拒非法、sessionId 分槽隔离、原子写（模拟 rename 失败）、继承 resolve、pool.clear、内存回载、写互斥合并、pool.list |
| 2 | `tests/model-pool.test.mjs` | 全局池存储：apiSwitches CRUD/禁用段校验合并（旧 window 兼容读）、三池结构、顺序保持、关 provider 三池全排除、allowedModels 映射、presetTaskMap |
| 3 | `tests/api.test.mjs` | API 分发：未知 method/缺参 400、各数据方法正路、allowedModels 三源与写回降级、杀开关停用态端点照常 200、`identity.current` 无观测回 unknown／有观测与 `queuePlanOf` 的 taskKind 同源 |
| 4 | `tests/config-signal.test.mjs` | 配置变更信号：bump 唤醒、去抖、与 signal 正交 |
| 5 | `tests/client.test.mjs` | 客户端渲染：槽位注册、六选项卡、三法拉取/保存出口、池纯函数镜像、入口类型标签（`identity.current` → 逻辑型/普通/多模态/未判定） |
| 6 | `tests/client-activation.test.mjs` | inject=["slots"] → cordis fiber ACTIVE |
| 7 | `tests/adapter/api-pool.test.mjs` | 判定链：switchVerdictOf/apiSwitchVerdictOf/manualPickAvailability/sessionAllowSetOf/sessionPoolAllows/taskKindOf |
| 8 | `tests/adapter/plugin-shell.test.mjs` | 壳：next 适配、防重入、钩子总闸、事件订阅镜像 |
| 9 | `tests/adapter/no-retry-append.test.mjs` | 不向会话日志 append 重试提示的不变式 |
| 10 | `tests/adapter/memory-guard.test.mjs` | dsh-memory-guard 包 |
| 11 | `tests/adapter/active-comm.test.mjs` | 活跃通信台账：进入/退出登记、残留与定启恢复、主会话与子代理冷恢复 |

**计数基线演进（全绿口径）**：`305`（`d0618c0`，2026-12-02 15:2x 闸零档 GATE0_APIMASTER_D0618C0.md）→ `313`
（`efb6952`，<内部档案>.md B13，日志 verify-sessionpool/npm-test-b13.log）→ `321`（HEAD `a198721` 及其后）→
**基线 `351`**（HEAD `4ae0c67`；从 `321` 起 +30 全部来自 2026-12-03：手选 UDG 组 + 池自动跟随/源 B + 未登记废除 +
模型库跟随 + yml 源 + 死条目清洗 + 内置目录回归，均随 4c083c8~4ae0c67）。只增不减：新增行为必须带新用例，
改口径先改测试。以本仓 `npm test` 实跑复核为准。

**2026-12-09 实跑补记**：`427`（00:59，加「入口类型标签」前的本机基线；351→427 的中间演进未逐版登记）→
**当前基线 `430`**（01:05；+3＝`identity.current` 两例＋入口类型标签一例）。逐套件例数：state-path 13、pool 24、
model-pool 37、api 68、config-signal 8、client 105、client-activation 3、adapter/api-pool 95、adapter/plugin-shell 35、
adapter/no-retry-append 2、adapter/memory-guard 8、adapter/active-comm 32；另有 1 例跳过（既有的
`DEFAULT_DISABLE_MARKER 缺省形态`，本进程设了 DSH_HOME 时跳过）。

## 2. test:core（钩子核心）

`npm run test:core` ＝ `node tests/adapter/hook-core.test.mjs`（`package.json:42`）。**已知外观问题**：全部用例
全绿后进程可能因泄漏句柄不退出（表现为命令行挂住、无新输出）。**判别法**：日志末尾出现收尾用例
「清理: 还原持久件与假 profile」的 `✔`（`tests/adapter/hook-core.test.mjs:2228`）即全过，可安全 Ctrl-C 终止；
summary 行 `pass 0 fail` 为准，不因进程不退出判败。该外观须按「泄漏句柄」另行排查，不在测试内掩盖。

**2026-12-09 01:08 实测状态：77 ✔／16 ✖，不满足上面的全过判据**；输出停在「清理」用例之后。在不包含「入口类型标签」
改动的副本上同样 77 ✔／16 ✖（受控对照，差异 0 条），属既有失败。16 条均为「过程打印／去重／轮次打印」类：L3×2、C、B3、
E2、E3、G2、G4、M1、P1、N4、T1、T2、S1、W1、U4。12-08 21:47—22:04 的三份运行日志里该套件还是 93 ✔／0 ✖。
**根因（2026-12-09 01:53 因果验证）**：16 条的断言都是「应有播报而实际 0 条」；`silentNoticesEnabled()`（`hook-core.mjs:807-811`）
在未注入读取器或键缺席时按「静默」处理，`emitNotice`（:816-821）遇静默直接返回，而这 16 条用例没有注入读取器。在临时副本里
只把这一处改成「只有显式 true 才静默」，同一套件跑到「清理」用例为 93 ✔／0 ✖。怎么修（把这 16 条用例改成显式开启播报）
与由谁修尚未定；2026-12-08 已定「静默重试提示默认开启」，改实现缺省会与它冲突。

## 3. test:isolated（隔离用户主目录）

`npm run test:isolated` ＝ `pwsh -NoProfile -File scripts/test-isolated.ps1`（`package.json:43`）：把用户主目录重定向到
临时目录再跑，**根治测试与生产写同一份状态文件**（钩子停用标志/registry/state 的读写都在临时 home 内）。
跑测试的默认姿势：改动 lib 后先 `npm run test:isolated` 再跑 `npm test`。适配器测试已内置用户主目录重定向
（commit `7fb743b`，隔离真实 `~/.dsh` 下的钩子停用标志）。

## 4. plugtest 行为级全链（实装前置闸零）

一切插件（新增/升级/配置变更）先在专用测试 profile 完成全链验证，全过才准入 web profile 实装四闸
（<修订号>；2026-11-22 决定 D11）：

1. **隔离环境**：plugtest profile 用隔离 home（如 `<testkit-home>`）＋**独立端口**（3081；生产 3080 不进测试），
   测试环境不设在役端口、不写在役状态。
2. **全链项**：启动无激活错误（日志无 `failed to import`/`did not activate`）→ 插件加载（`__DSH_BOOT__.entries`
   取到 `@local/api-master` 并核对下发 client 特征串/SHA256＝被测 commit）→ 界面注册（槽位渲染）→ 端点应答
   （`POST /api/api-master/api` 信封 `{method, params}`）→ 一次冒烟（最小无害请求）。
3. **证据档四要素**（<修订号>）：命令（可复跑）、输出（会话/进程级摘录）、台账行（plugtest 专属 evidence 路径与
   行号）、判读（PASS 判据对照）。「插件加载」验收＝**以新进程加载新副本后的行为级冒烟**，直调函数不算全链。
4. **行为级口径**（<修订号>）：未过 e2e 的产物只能标「未验证」，不得报「完成/可用」；等价路径（单测绿、静态检查、
   日志零命中）不构成 e2e 通过。

## 5b. 无人值守恢复（comm-ledger）——单测 AC1-AC25 + testkit 真 kill + recover-log

单测：`node tests/adapter/active-comm.test.mjs`（AC1–AC25）+ `plugin-shell.test.mjs`（工具 listener、makeParentOf）。每条核心分支有反证（禁分支→对应 AC 红）。全量基线 379。

testkit 真 kill E2E（脚本在 `<internal-doc>/`，均单 pwsh 调用内起→造在飞→kill -9→重启→核）：
`r2-kill-test.ps1`（LLM 流）、`toolrecover-test.ps1`（工具阶段）、`permanent-test.ps1`（无人值守 f1→kill→f2/f3 自动写）、`cke2e.ps1`（子代理 checkpoint，三轮 kill 点第 3/3/1 步后）、`goale2e.ps1`（目标续轮）、`multie2e.ps1`（多会话同时中断）。
判据锚：端点 `activeComms.interrupted` 的 status/via/isSubagent/recoveredViaParent/goalResume；会话事件里的恢复文案；产物 mtime（已完成步骤不重写）；`recover-log.jsonl`（a456215 起，每次扫描一行）。
证据档：`<内部档案>.md`、`<内部档案>.md`、`<内部档案>.md`、`DEPLOY_c207045_20261206.md`。

## 5c. hook-core 整套件挂尾（node:test runner 行为，既有）

- 现象：\
ode tests/adapter/hook-core.test.mjs\ 全部测试通过（93 ✔）后进程不退出（node:test runner finalize 挂起；stdout 缓冲不刷尾部汇总）。kill 进程即可读结果：✔=93 ✖=0 即通过（2026-12-09 01:08 实测 77 ✔／16 ✖，见 §2 实测状态）。
- 「清理」测试之后的 IMG-OFFLOAD×2/UDG-1~7 为历史死测试（在清理块还原隔离环境后定义，整文件运行从未执行过；单跑会因隔离环境已还原而挂/红）。
- 发布门禁用 \
pm test\（12 套件，2026-12-09 实跑 430 例：429 过／1 跳过，不含 hook-core 大套件）；hook-core 以 \	est:core\ 参考（✔ 尽 0 ✖ 即通过）。
- 复现：\
ode tests/adapter/hook-core.test.mjs > out.txt\（输出会停在清理测试附近，✔ 尽 0 ✖ + 含『清理: 还原』即全过）。

## 6. 既定效果测试三大纪律（2026-12-03 教训沉淀）

2026-12-03 的几起事故（「单测绿而用户侧坏」「没测试就敢放行」）沉淀出三律——测试的目的是检验既定效果：

1. **从真实入口断言行为，禁只测叶函数**：hook 侧用 `h.intercept` 真实入口、`plugin-shell` 用真实 `next()`（no-arg 契约）断言
   「哪个 provider 先发」，并加 pin 断言证明冲突路径真执行过（如 `switch-followed` 台账行）——不是测 `manualRowHit`
   本身就能算数。
2. **状态对账闭环，不看过程**：池与系统库的一致性用「状态层对账」（`providers.list` 的 yml 源 vs `modelPool.get` 磁盘）
   判死条目/缺失双零——不是构造中间态看某一刻。反例：挂在「哈希变化」事件上的清洗，宿主重启后哈希不变就不触发，
   恰是你报「删了池里还有」的根因（D18）。
3. **反证（falsify）必做**：新用例须证明它真的会红——临时回退修复→用例转红、恢复→转绿，才不是自证。反证用绝对路径
   （PowerShell `.NET` 相对路径忽略 `Set-Location`），且断言注入点要对（`Replace` 误替换相邻同名行会产生假反证）。

新测试形态锚（api.test.mjs）：`池读 yml`（yml 删模型宿主仍返回也不收录、加模型下次出现、无 models 回落宿主）、
`系统库删模型→磁盘池死条目清洗`（两次 providers.list 后三池清洗回写、目录不可得不动）、
`源 B`（yml 源不复活宿主 allowedModels、宿主源照并）、`readProviderModelsFromYml` 生产形态解析。

## 7. 报告模板（指向既有先例）

报告落 `<internal-doc>`，模板与先例（均在 `<internal-doc>/`）：
- `<内部档案>.md`——功能验证标准形：§0 版本基线核验（先证「测的是新代码」）→ §1 测试总表
  （项/结论/判据事实/证据锚）→ §2 函数级证据形态说明。
- `<内部档案>.md`——先报缺项（对方尚不能直接用的东西）表＋判别性用例设计。
- `<内部档案>.md` / `<内部档案>.md`——修复复测：失败场景完整复现＋五场景对照＋特征串 PRESENT/ABSENT 核验。
- 根因报告（只读排查）：`HANDPICK_SWITCH_NOWAKE_ROOTCAUSE.md`（版本基线先行＋静态链路逐项判定＋宿主侧判定）。
- 行为级交互方法基准：headless Edge + CDP（`Input.dispatchMouseEvent/dispatchKeyEvent` 真实输入、
  `Runtime.evaluate` 读 DOM、`Page.javascriptDialogOpening` 同步应答原生 confirm）。
