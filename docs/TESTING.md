# TESTING — api-master 测试指南

## 1. 单测：npm test 套件与计数

`npm test` 串行跑 18 个套件（`package.json` 的 `scripts.test`），零外部依赖（node:test 直跑、不启宿主）：

| # | 套件 | 覆盖 |
| --- | --- | --- |
| 0 | `tests/state-path.test.mjs` | 状态文件路径：`$DSH_HOME` 解析、旧路径迁移与边界（显式 DSH_HOME 不迁移），全部用例注入临时目录 |
| 1 | `tests/pool.test.mjs` | 会话池存储：schema 拒非法、sessionId 分槽隔离、原子写（模拟 rename 失败）、继承 resolve、pool.clear、内存回载、写互斥合并、pool.list |
| 2 | `tests/model-pool.test.mjs` | 全局池存储：apiSwitches CRUD/禁用段校验合并（旧 window 兼容读）、三池结构、顺序保持、关 provider 三池全排除、allowedModels 映射、presetTaskMap、API 级覆盖与时段继承 |
| 3 | `tests/api.test.mjs` | API 分发：未知 method/缺参 400、各数据方法正路、allowedModels 三源与写回降级、杀开关停用态端点照常 200、`identity.current` 无观测回 unknown／有观测与 `queuePlanOf` 的 taskKind 同源、模型目录清洗与 config.version 跟随 |
| 4 | `tests/config-signal.test.mjs` | 配置变更信号：bump 唤醒、去抖、与 signal 正交 |
| 5 | `tests/client.test.mjs` | 客户端渲染：槽位注册、六选项卡、三法拉取/保存出口、池纯函数镜像、入口类型标签（`identity.current` → 逻辑型/普通/多模态/未判定）、i18n、焦点管理 |
| 6 | `tests/client-activation.test.mjs` | inject=["slots","locale"] → cordis fiber ACTIVE |
| 7 | `tests/adapter/api-pool.test.mjs` | 判定链：switchVerdictOf/apiSwitchVerdictOf/manualPickAvailability/sessionAllowSetOf/sessionPoolAllows/taskKindOf |
| 8 | `tests/adapter/plugin-shell.test.mjs` | 壳：next 适配、防重入、钩子总闸、事件订阅镜像、池 reader 注入、父链映射 |
| 9 | `tests/adapter/no-retry-append.test.mjs` | 不向会话日志 append 重试提示的不变式 |
| 10 | `tests/adapter/memory-guard.test.mjs` | dsh-memory-guard 包 |
| 11 | `tests/adapter/active-comm.test.mjs` | 活跃通信台账：进入/退出登记、残留与定启恢复、主会话与子代理冷恢复、目标续轮 |
| 12 | `tests/adapter/kick-schedule.test.mjs` | 启动点火节拍器 |
| 13 | `tests/adapter/parent-chain.attach.test.mjs` | 在跑子代理父链查询与兜底写入 |
| 14 | `tests/adapter/seat-role.test.mjs` | 席位定位覆盖（按席位手动修改类型）与无观测会话兜底 |
| 15 | `tests/adaptive-services.test.mjs` | 服务解析自适应（宿主服务有则用、无则回落） |
| 16 | `tests/compat-anchor.test.mjs` | 跨版本应用根锚点与自学习上限解析 |
| 17 | `tests/weekend.test.mjs` | 周末/默认双配置判定（星期取法、两套可用性、时段继承与独立） |

**计数基线（全绿口径）**：以 `npm test` 实跑为准——18 个套件全部通过，共 638 例（0 失败、0 跳过）。只增不减：新增行为必须带新用例，改口径先改测试。

## 2. test:core（钩子核心）

`npm run test:core` ＝ `node tests/adapter/hook-core.test.mjs`（`package.json:42`）。该套件不在 `npm test` 集合内，单独运行。
**已知外观问题**：用例跑完后进程可能因未关闭句柄不退出（表现为命令行挂住、无新输出）。**判别法**：日志末尾出现收尾用例
「清理: 还原持久件与假 profile」的 `✔`（`tests/adapter/hook-core.test.mjs:2228`）即全部用例已执行完，可安全 Ctrl-C 终止；
`pass`/`fail` 计数以实跑输出为准，不因进程不退出判败。该外观须按「泄漏句柄」另行排查，不在测试内掩盖。

## 3. test:isolated（隔离用户主目录）

`npm run test:isolated` ＝ `pwsh -NoProfile -File scripts/test-isolated.ps1`（`package.json:43`）：把用户主目录重定向到
临时目录再跑，**根治测试与生产写同一份状态文件**（钩子停用标志/registry/state 的读写都在临时 home 内）。
跑测试的默认姿势：改动 lib 后先 `npm run test:isolated` 再跑 `npm test`。适配器测试已内置用户主目录重定向
（隔离真实 `~/.dsh` 下的钩子停用标志）。

## 4. 部署前行为级验证

发布或部署到正式 profile 之前，先在专用测试 profile 完成全链验证：

1. **隔离环境**：测试 profile 使用隔离 home（临时目录）＋**独立端口**（不与正式端口相同），
   测试环境不设在役端口、不写在役状态。
2. **全链项**：启动无激活错误（日志无 `failed to import`/`did not activate`）→ 插件加载（`__DSH_BOOT__.entries`
   取到 `dsh-api-master` 并核对下发 client 特征串/SHA256＝被测 commit）→ 界面注册（槽位渲染）→ 端点应答
   （`POST /api/api-master/api` 信封 `{method, params}`）→ 一次冒烟（最小无害请求）。
3. **加载口径**：「插件加载」验收＝**以新进程加载新副本后的行为级冒烟**，直调函数不算全链。
4. **判定口径**：未过端到端验证的产物只能标「未验证」，不得报「完成/可用」；单测绿、静态检查、日志零命中
   不构成端到端验证通过。

## 5b. 无人值守恢复（comm-ledger）——单测与真实进程终止验证

单测：`node tests/adapter/active-comm.test.mjs`（活跃通信台账与恢复）+ `plugin-shell.test.mjs`（工具 listener、makeParentOf）。每条核心分支有反证（禁分支→对应用例红）。全量以 `npm test` 实跑为准。

真实进程终止 E2E（脚本不随本仓库分发，均单 pwsh 调用内起→造在飞→kill -9→重启→核）：
LLM 流、工具阶段、无人值守自动续写、子代理 checkpoint、目标续轮、多会话同时中断。
判据锚：端点 `activeComms.interrupted` 的 status/via/isSubagent/recoveredViaParent/goalResume；会话事件里的恢复文案；产物 mtime（已完成步骤不重写）；`recover-log.jsonl`（每次扫描一行）。行为说明见 `docs/UNATTENDED_RECOVERY.md` 第 6 节。

## 5c. hook-core 整套件挂尾（node:test runner 行为，既有）

- 现象：`node tests/adapter/hook-core.test.mjs` 用例执行完后进程可能不退出（node:test runner finalize 挂起；stdout 缓冲不刷尾部汇总）。kill 进程后按输出判读：以 `ℹ pass` / `ℹ fail` 计数为准（该套件当前实测有 17 例 `not ok`，属既有测试债，见 `npm run test:core` 实跑输出；不要据此判 `npm test` 失败）。
- 「清理」测试之后的历史用例（图片放回宿主与手选直通组）在清理块还原隔离环境后定义，整文件运行不会执行；单跑会因隔离环境已还原而挂/红。
- `npm test` 的套件集合为 18 个（共 638 例），不含 hook-core 大套件；hook-core 以 `npm run test:core` 单独运行。
- 复现：`node tests/adapter/hook-core.test.mjs > out.txt`（输出会停在清理测试附近；判读以 `ℹ pass` / `ℹ fail` 计数为准，该套件当前实测 17 例 `not ok`，属既有测试债，与 §5c 上条一致）。

## 6. 效果测试原则

测试的目的是检验既定效果，不只证明实现自洽。

1. **从真实入口断言行为，禁只测叶函数**：hook 侧用 `h.intercept` 真实入口、`plugin-shell` 用真实 `next()`（no-arg 契约）断言
   「哪个 provider 先发」，并加 pin 断言证明冲突路径真执行过（如 `switch-followed` 记录行）——不是测 `manualRowHit`
   本身就能算数。
2. **状态对账闭环，不看过程**：池与系统库的一致性用「状态层对账」（`providers.list` 的 yml 源 vs `modelPool.get` 磁盘）
   判死条目/缺失双零——不是构造中间态看某一刻。若清洗挂在「哈希变化」事件上，宿主重启后哈希不变就不触发，
   恰是「删了池里还有」的根因。
3. **反证（falsify）必做**：新用例须证明它真的会红——临时回退修复→用例转红、恢复→转绿，才不是自证。反证用绝对路径
   （PowerShell `.NET` 相对路径忽略 `Set-Location`），且断言注入点要对（`Replace` 误替换相邻同名行会产生假反证）。

新测试形态锚（api.test.mjs）：`池读 yml`（yml 删模型宿主仍返回也不收录、加模型下次出现、无 models 回落宿主）、
`系统库删模型→磁盘池死条目清洗`（两次 providers.list 后三池清洗回写、目录不可得不动）、
`源 B`（yml 源不复活宿主 allowedModels、宿主源照并）、`readProviderModelsFromYml` 生产形态解析。

## 7. 验证记录建议

验证结论建议在仓库外单独记录，可采用以下形态：

- 功能验证：版本基线核验（先证「测的是新代码」）→ 测试总表
  （项/结论/判据事实/证据锚）→ 函数级证据形态说明。
- 缺项先报：先列未覆盖项＋判别性用例设计。
- 修复复测：失败场景完整复现＋五场景对照＋特征串 PRESENT/ABSENT 核验。
- 根因排查：版本基线先行＋静态链路逐项判定＋宿主侧判定。
- 行为级交互方法基准：headless Edge + CDP（`Input.dispatchMouseEvent/dispatchKeyEvent` 真实输入、
  `Runtime.evaluate` 读 DOM、`Page.javascriptDialogOpening` 同步应答原生 confirm）。
