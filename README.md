# dsh-api-master

dsh-api-master 是 DeepSeek Harness（DSH，一个 AI 编码助手）的插件：把你已经配置好的多个模型 API（不同厂商、不同额度、不同强弱）编成候选列表，一次请求用哪个、失败了换哪个，在面板里点选即可。

> 中文 | [English](./README.en.md)

## 它能帮你做什么

DSH 自带的模型选择器一次只能选一个服务商（provider，即提供模型 API 的那家公司或平台）和一个模型。装上 dsh-api-master 之后，你可以：

| 你想做的 | 它怎么帮你 |
| --- | --- |
| 一个 API 额度用完、被限流或密钥失效时，对话照常进行 | 候选列表里排好顺序，当前这个不可用就自动换下一个；换成功的那个会在本对话里优先沿用 |
| 推理任务用强模型，日常问答用便宜模型，带图片的请求用支持视觉的模型 | 三类任务（逻辑型 / 普通 / 多模态）各有一份候选列表，请求按类型自动进对应的列表 |
| 跑长任务的子代理用便宜的，自己问答用贵的 | 每个对话单独勾选它能用哪些 API，互不影响 |
| 某个 API 只想在夜间额度便宜时用 | 给它设「禁用时段」，时段内自动跳过；时段可随时停用而不必删掉，起止时刻按序号记住，下次加时段自动回填 |
| DSH 重启后，之前在跑的子代理接着跑 | 启动时自动给中断的对话发一条续跑消息，从断点继续 |

## 怎么用

### 安装

一条命令：

```bash
dsh plugin --profile web add dsh-api-master
```

它把包安装到 DSH 的 web 配置档（profile，DSH 的一套运行环境配置）里，并登记为插件层。安装只做这一件事：不改 DSH 的设置、不动你已有的服务商登录和密钥、不改 DSH 自带的模型选择器。插件自身零依赖。

### 启动

用你平时的方式启动 DSH，命令行是：

```bash
dsh web
```

### 第一个配置动作

点侧栏底部的「模型池设置」，打开面板。面板顶部有六个选项卡——三页任务池、一页类型映射、一页总开关、一页预览：

| 选项卡 | 是什么，对你有什么用 |
| --- | --- |
| 逻辑型 / 普通 / 多模态（三页） | 三类任务各自的候选列表。每页只列出 DSH 设置里当前可用的模型（没登录、没密钥的服务商不会出现）。勾上即加入，拖动即调整先后顺序。推理任务走逻辑型，日常任务走普通，带图片的请求自动走多模态。**DSH 里还没配任何服务商凭据时，这里会是空的**——先去 DSH 设置里配好服务商，再回来打开本面板 |
| agent 类型映射 | 给某一种 agent（DSH 里带预设角色的子代理）指定它属于哪类任务。没指定的 agent 按普通任务处理。也可以在对话里直接改：点输入框旁的类型标注，弹出的面板只管**当前席位**——用「直接指定类型」三键（与模型池三档同名）或填角色定位，保存后立即生效，清空恢复自动判定 |
| API 总开关 | 按服务商分块，一行一个 API。取消勾选即整个关掉；可以加「禁用时段」，只在特定时间可用。每个时段带一个停用开关（关掉即跳过但不删），停用态显示为绿底加斜杠；同一模型加新时段时，起止时刻按序号从上次记下的值自动回填 |
| 生效预览 | 只读。选一个对话和一个席位（见下文），看最终哪些 API 参与、按什么顺序 |

改完点保存。对某个对话单独限制可用 API，用对话输入框右侧的「本对话 API 权限」入口：按席位勾选，席位是 DSH 对话里的三种角色——主对话（你和助手的直接对话）、团队席（主对话派发的子代理）、任务席（子代理再派发的子代理）。

几个要点：

- 候选列表里能出现的，只有 DSH 设置里当前可用的模型。你在 DSH 里删掉某个模型或退出某个服务商，它就从列表里消失。
- 某一类任务的列表一个都没勾时，这类请求直接按 DSH 原生的选择发送，插件不介入。
- 你在对话里手动选的模型优先于「取消勾选」，但不能越过「禁用时段」。
- 保存时，「普通」列表会同步写成 DSH 的子代理允许模型清单（allowedModels），两边保持一致。
- 面板右上角有「停用插件」开关：打开后所有请求按 DSH 原生方式发送，面板仍可查看和修改，顶部会提示配置暂不生效。

需要手工指定文件位置时，在配置档的 `cordis.patch.yml` 里覆盖配置键（全部可选）：

```yaml
- id: api-master
  config:
    statePath: '<自定义路径>/api-master-pools.json'               # 每个对话勾选的 API
    modelPoolStatePath: '<自定义路径>/api-master-model-pools.json' # 任务候选列表与总开关
    presetTaskMapStatePath: '<自定义路径>/api-master-preset-task-map.json' # agent 类型映射
    disableMarkerPath: '<自定义路径>/api-master.disabled'         # 停用标志文件
    activeLedgerPath: '<自定义路径>/api-master-active-llm'         # 进行中请求的登记目录
```

## 怎么确认它在工作

1. 启动 DSH，在进程输出里找这两行：`[api-master] state=<路径> exists=<true|false>` 和 `[api-master] model-pool state=<路径> exists=<true|false>`。看到就说明插件已加载，路径就是它的数据文件位置。
2. 打开「模型池设置」，在「普通」页勾选两个模型，拖出先后顺序，点保存。保存成功后进程输出会有一行 `[api-pool] sessions=... modelPool=configured`。
3. 切到「生效预览」，选一个对话和主对话席位，看到的顺序应与刚才拖的一致。
4. 新开一个对话发一条消息，请求会在候选列表里按顺序尝试。
5. 点面板右上角「停用插件」，顶部出现红色提示「插件已停用——请求直通原生流」；再点一次恢复。
6. 看对话输入框右侧「API 池」按钮旁的类型标注：显示这个对话的角色名和它归到哪一类（逻辑型 / 普通 / 多模态）。刚建的对话还没发过消息时显示「点此设定」——点它可以直接给这个对话指定类型或角色定位；发过消息后按实际判定显示。

插件还提供一个 HTTP 端点 `POST /api/api-master/api`，请求体形如 `{"method": "...", "params": {...}}`，面板就是通过它读写配置；方法清单见[设计文档](https://github.com/hrsong/dsh-api-master/blob/main/docs/DESIGN.md)。

## 它不做什么

- 不改 DSH 自带的模型选择器，两者各自独立。
- 不做跨对话的负载均衡：每个对话各自按列表顺序尝试，不会在多个对话之间轮流分配 API。
- 不改你写的内容。它对请求做的全部改动只有四样：①决定发往哪个 API；②在首条消息末尾附加一小段身份标记（形如 `[api-master:identity <角色>]`），让被派发的子代理沿用同一套分池规则；③按你在面板里给该 API 设的上限裁小 `maxTokens`，该 API 不支持当前 `reasoningEffort` 档位时去掉这个字段（避免被上游拒绝）；④DSH 重启后给中断的对话在系统提示里附一段续跑说明。这四样都不改动你写的消息文本，也不影响回答内容。
- 不代管登录和密钥：只使用你已经在 DSH 里配置好的服务商。
- 不自己联网：不发任何额外请求，不把数据发往别处。

## 什么情况下用不上

手上只有一个模型 API，或者不需要在多个 API 之间自动切换——那这个插件对你没有额外价值。

## 数据存在哪

全部是本机文件，缺省在 `$DSH_HOME/data/plugins/api-master/` 下（`DSH_HOME` 是 DSH 的数据目录环境变量，未设置时为用户主目录下的 `~/.dsh`）：

| 文件或目录 | 内容 |
| --- | --- |
| `api-master-pools.json` | 每个对话勾选的 API、每个席位的定位设定 |
| `api-master-model-pools.json` | 三类任务的候选列表、API 总开关、禁用时段（含停用态）与各模型的时段记忆 |
| `api-master-preset-task-map.json` | agent 类型映射 |
| `api-master-pools-active-llm/` | 进行中请求的登记，用于重启后续跑 |
| `.dsh_rule_hook_state.json` | 主对话用过的 API 观察（决定下次沿用哪个） |
| `.dsh_api_master_registry.json` | 用过的 API 登记（每个 API 的可用性记录） |
| `.dsh_api_master_limits.json` | 自学习的单 API 上限 |
| `api-master.jsonl` | 请求放弃台账（API 试到第几个、为什么放弃） |
| `model-switch-signal.jsonl` | 模型切换信号台账（面板改动何时生效） |

停用标志文件缺省也在这个目录里：`$DSH_HOME/data/plugins/api-master/api-master.disabled`。

用不同的 `DSH_HOME` 运行多个 DSH 实例时，各实例的数据各在各的目录里，互不影响。

### 停用与卸载

- 临时停用：面板「停用插件」开关，或设置环境变量 `API_MASTER_DISABLE=1`，或创建上述标志文件。任一命中即停用，请求按 DSH 原生方式发送。
- 卸载：`dsh plugin --profile web remove dsh-api-master`，然后重启 DSH。数据文件会留在原处，不需要可自行删除。

## 兼容性

- DSH `>= 0.2.2-rc.1`
- Node.js `>= 20`
- DSH 的 web 配置档（浏览器界面）

## 更多

| 文档 | 内容 |
| --- | --- |
| [设计原则](https://github.com/hrsong/dsh-api-master/blob/main/docs/PRINCIPLES_UNENDING_RUN.md) | 重启视为暂停、对话应当续跑等基本约定 |
| [路由解析](./docs/ROUTE_RESOLUTION.md) | 主对话每次独立选择候选；子代理沿用上次成功的 API |
| [设计与 HTTP API 全表](https://github.com/hrsong/dsh-api-master/blob/main/docs/DESIGN.md) | 模块职责、方法清单、配置键全表 |
| [部署流程](https://github.com/hrsong/dsh-api-master/blob/main/docs/DEPLOYMENT.md) | 验收步骤与回滚 |
| [无人值守恢复](https://github.com/hrsong/dsh-api-master/blob/main/docs/UNATTENDED_RECOVERY.md) | 进行中请求的登记、重启续跑、子代理恢复 |
| [测试结构](https://github.com/hrsong/dsh-api-master/blob/main/docs/TESTING.md) | 测试套件说明 |
| [变更记录](./CHANGELOG.md) | 各版本变化 |
| [问题反馈](https://github.com/hrsong/dsh-api-master/issues) | 提 bug 与需求 |

## 开发方式

本项目由 AI 编码代理协作开发：作者负责需求、设计与验收，代码实现与测试由 AI 代理完成。

## 致谢

开发期间的部分模型 API 额度由中国科学技术大学大模型公共服务平台赞助。

## 许可

MIT © 2026 hrsong
