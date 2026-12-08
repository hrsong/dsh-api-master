# dsh-api-master

给你的 DeepSeek Harness 装一个**API 调度中枢**：每个对话自己一套可用的 API 白名单，全局三档任务池决定谁先谁后，某个 API 挂掉自动换下一个——全部在侧栏面板里点选，不改任何文件。

> 中文 | [English](./README.en.md)

## 你会遇到的问题

DeepSeek Harness（下称 DSH）原生只能选一个 provider/model。实际用起来会撞三面墙：

| 现状 | 你被卡在哪 |
| --- | --- |
| 一个 API 额度用完、被限流、区域故障 | 整个会话中途停住，得手动去设置里换模型再重发 |
| 写代码要推理强的、批量改文件要便宜的、看图要支持视觉的 | 原生只有一个全局选择，没法按任务分派 |
| 给子代理跑长任务的对话，和随手问答共用一个昂贵模型 | 没法按对话限制它能用哪些 API |

另外，DSH 重启之后，正在跑的子代理不会自己接着跑——你得记得回去点一下。

## 装上之后

| 装上后 | 变化 |
| --- | --- |
| 某个 API 挂了 | 按池顺序自动切下一个，成功后记住这个会话的胜出 API |
| 不同任务用不同模型 | 三档任务池（逻辑型 / 普通 / 多模态）分别配，请求按类型落池 |
| 不同对话不同权限 | 每个对话单独勾选它能用的 API，不勾就继承上一级 |
| DSH 重启 | 正在跑的子代理被自动点火续跑，重启只是暂停，不是重来 |

## 怎么用

安装一条命令：

```bash
dsh plugin --profile web add dsh-api-master
```

装完要让 DSH 重新加载插件。用你平时的方式重启它，命令行是：

```bash
dsh web
```

然后点侧栏底部的「模型池设置」（Model pool settings），弹层有六个选项卡：

| 选项卡 | 是什么——对你有什么用 |
| --- | --- |
| 逻辑型 / 普通 / 多模态（Logic / Normal / Multimodal） | 三类任务各自的模型池。每页只列出**齿轮里当前能用的模型**（齿轮 = DSH 设置里那个模型选择器；没登录、没凭据的 provider 不会出现），勾上即参与、拖动即调优先级。推理任务走逻辑型、日常任务走普通、带图片的请求自动走多模态 |
| agent 类型映射（Agent type mapping） | 给某个 agent 预设绑定一个池。没绑的 agent 按普通任务处理 |
| API 总开关（API master switches） | 按 provider 分块，一行一个 API，取消勾选即整个关掉；还能给它加「禁用时段」，只在特定时间可用 |
| 生效预览（Effective preview） | 只读。选一个对话和席位，看最终哪些 API 会参与、按什么顺序 |

**一切以齿轮为准。** 池里能出现的，只有齿轮里当前能用的模型。齿轮里删掉某个模型、某个 provider 退出登录或凭据失效——它就从池里消失，不会残留。池里没勾任何模型时，请求直接走 DSH 原生选择，不干预。

最终可用 = 齿轮里可用 ∩ 任务池顺序 ∩ 该对话勾选 ∩ 总开关（开启且不在禁用时段）。全部可在面板里点选，不需要改文件。

需要手改时，在 profile 的 `cordis.patch.yml` 里覆盖配置键：

```yaml
- id: api-master
  config:
    statePath: '<自定义>/api-master-pools.json'              # 每对话池
    modelPoolStatePath: '<自定义>/api-master-model-pools.json' # 全局模型池
    disableMarkerPath: '<自定义>/api-master.disabled'        # 紧急停用标志
```

## 怎么确认它在工作

1. 重启后看 DSH 进程输出里有没有 `[api-master] state=<路径> exists=<true|false>` 这一行——它告诉你状态文件落在哪。
2. 在「逻辑型 / 普通 / 多模态」任一页勾一个模型，再开一个新对话发消息——新对话的请求会走池内候选。
3. 想看自动续跑：重启 DSH，之前有子代理在跑的对话里会出现一条 `[api-master] 继续` 的点火消息。

HTTP 端点是 `POST /api/api-master/api`，请求体 `{"method": "...", "params": {...}}`。方法清单见 [设计文档](https://github.com/hrsong/dsh-api-master/blob/main/docs/DESIGN.md)。

## 它不做什么

- **不改 DSH 原生的模型选择控件**——面板是独立入口，不动宿主原有下拉。
- **不做跨对话负载均衡**——每个对话独立选池，互不影响。
- **不改请求内容**——只在 `llm/stream` 注入点改路由（provider/model/参数），不碰 messages。
- **不联网**——只做路由，不向上游发任何额外请求；零 npm 依赖，只用 Node 内置模块。

## 数据存在哪

三个 JSON 文件，缺省都在 `$DSH_HOME/data/plugins/api-master/` 下（`DSH_HOME` 未设置时是 `~/.dsh`）：

| 文件 | 内容 |
| --- | --- |
| `api-master-pools.json` | 每个对话勾选的 API |
| `api-master-model-pools.json` | 三档任务池与 API 总开关、禁用时段 |
| `api-master-preset-task-map.json` | agent 类型映射 |

如果你从旧版本升级（用的是默认 `DSH_HOME`）：旧版把文件直接放在家目录根（`~/.dsh_rule_api_master_*.json`）。新版本启动时若发现新位置没有、旧位置有，会把旧文件**复制**过去（旧文件保留，切回旧版本仍可用）；新位置已有数据则不覆盖。

用独立 `DSH_HOME` 跑多个 DSH 实例时，各实例是**互不相干的独立安装**：状态文件各在各的 `$DSH_HOME` 下，**不会**去读家目录里的旧文件，也不会互相踩。想放到别处，用上面的 `statePath` 等配置键显式指定。

紧急停用标志缺省在 `~/.dsh/api-master.disabled`（不随 `DSH_HOME`）。

## 兼容性

- DSH `>= 0.2.2-rc.1`，Node `>= 20`，web profile。

## 更多

| 文档 | 内容 |
| --- | --- |
| [设计原则：重启即暂停不是死亡](./docs/PRINCIPLES_UNENDING_RUN.md) | 本项目不可推翻的底线 |
| [路由解析链](./docs/ROUTE_RESOLUTION.md) | 主对话每次独立判断；子代理沿用自己上次胜出的 API |
| [架构与 HTTP API 全表](https://github.com/hrsong/dsh-api-master/blob/main/docs/DESIGN.md) | lib 各文件职责、方法清单、配置键全表 |
| [部署流程](https://github.com/hrsong/dsh-api-master/blob/main/docs/DEPLOYMENT.md) | 四闸验收、回滚 |
| [无人值守恢复](https://github.com/hrsong/dsh-api-master/blob/main/docs/UNATTENDED_RECOVERY.md) | 活跃通信台账、重启续跑、子代理冷恢复 |
| [测试结构](https://github.com/hrsong/dsh-api-master/blob/main/docs/TESTING.md) | 套件说明、已知基建债 |
| [变更记录](./CHANGELOG.md) | 版本历史 |

## 许可

MIT © 2026 hrsong
