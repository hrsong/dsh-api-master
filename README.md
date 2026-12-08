# dsh-api-master

给 DeepSeek Harness 装一个**API 调度中枢**：每个对话自己一套可用的 API 白名单，全局三档任务池决定谁先谁后，某个 API 挂掉自动换下一个，全部在侧栏面板里点选。

> English: [README.en.md](./README.en.md)

## 它解决什么

DeepSeek Harness 原生只能选一个 provider/model。实际用起来会撞三面墙：

1. **一个 API 不够用** —— 配额、限流、预算、区域故障，任一发生整个会话就卡住，得手动去设置里换。
2. **不同任务该用不同模型** —— 写代码要推理强的，批量改文件要便宜的，图片输入要支持视觉的。原生只有一个全局选择。
3. **不同对话该有不同权限** —— 一个给子代理跑长任务的会话，不该和随手问答共用一个昂贵模型。

dsh-api-master 在 `llm/stream` 注入点接管路由，做三件事：

1. **全局模型池** —— 按 provider 分块列出所有可用模型，勾选即启用，拖动即调整优先级；三档任务池（主对话 / 团队 / 任务）分别配。
2. **每对话 API 权限池** —— 每个会话单独选自己能用哪些 API，不勾就继承上一级。
3. **自动换 API 重试** —— 当前 API 返回限流/预算/故障时，按池顺序自动切下一个，成功后记住这个会话的胜出 API。

外加：**agent 类型映射**（按 preset 名映射到不同池）、**时段禁用**（某些 API 只在特定时段可用）、**紧急停用开关**（标志文件出现即全链直通）。

## 装完之后

侧栏底部出现「模型池设置」入口，六个选项卡：

| 选项卡 | 做什么 |
| --- | --- |
| 全局池 | 所有 provider × model，勾选启用、拖动排序 |
| 总开关 | 按 provider 分块，两层（provider 级 + model 级）启停 |
| 时段禁用 | 给某 API 指定不可用时段 |
| 对话池 | 每个会话单独选可用 API（按 provider 分组） |
| 类型映射 | preset 名 → 池 的映射表 |
| 停用插件 | 紧急停用开关 |

## 安装

```bash
dsh plugin --profile web add dsh-api-master
```

`package.json` 里声明了 `dsh.bundle.patch`，`dsh plugin add` 会自动把本插件追加进该 profile 的 bundle 列表，不需要手工改任何文件。

装完重启宿主：

```bash
dsh web
```

**兼容性**：DSH `>= 0.2.2-rc.1`，Node `>= 20`，web profile。

## 配置

全部可在面板里点选，不需要改文件。需要手改时，在 profile 的 `cordis.patch.yml` 覆盖：

```yaml
- id: api-master
  config:
    statePath: '<自定义>/api-master-pools.json'     # 每对话池
    modelPoolStatePath: '<自定义>/model-pools.json' # 全局模型池
    disableMarkerPath: '<自定义>/api-master.disabled' # 紧急停用标志
```

所有键都有缺省值（落在 `$DSH_HOME/data/plugins/api-master/` 下）。完整键表见 [docs/DESIGN.md](./docs/DESIGN.md)。

## 怎么确认它在工作

1. 打开侧栏「模型池设置」，六个选项卡都在 → 面板已加载。
2. 全局池里勾一个模型，再开一个新对话 → 新对话的 API 请求会走池内候选。
3. 在对话池里给某会话只留一个 API，然后让那个 API 返回一次错误 → 钩子应自动切到队列下一个（宿主日志或 `POST /api/api-master/api` 的 `activeComms.list` 可见）。

HTTP 端点：`POST /api/api-master/api`，body `{"method": "...", "params": {...}}`。方法清单见 [docs/DESIGN.md](./docs/DESIGN.md)。

## 边界

- **不改 DSH 原生模型选择控件** —— 面板是独立入口，不动宿主原有下拉。
- **不做跨会话负载均衡** —— 每个会话独立选池，互不影响。
- **不改请求内容** —— 只在 `llm/stream` 注入点改路由（provider/model/参数），不碰 messages。
- **零外部依赖** —— 只用 Node 内置模块，无 npm 依赖树。

## 文档

| 文档 | 内容 |
| --- | --- |
| [docs/DESIGN.md](./docs/DESIGN.md) | 架构、lib 各文件职责、HTTP API 全表、配置键全表 |
| [docs/DEPLOYMENT.md](./docs/DEPLOYMENT.md) | 部署流程、四闸验收、回滚 |
| [docs/UNATTENDED_RECOVERY.md](./docs/UNATTENDED_RECOVERY.md) | 无人值守恢复：活跃通信台账、重启续跑、子代理冷恢复 |
| [docs/PRINCIPLES_UNENDING_RUN.md](./docs/PRINCIPLES_UNENDING_RUN.md) | 设计原则：重启即暂停不是死亡 |
| [docs/ROUTE_RESOLUTION.md](./docs/ROUTE_RESOLUTION.md) | 路由解析链：主对话独立判断、子代理沿用上次胜出 |
| [docs/TESTING.md](./docs/TESTING.md) | 测试结构、套件说明、已知基建债 |
| [CHANGELOG.md](./CHANGELOG.md) | 变更记录 |

## 许可

MIT © 2026 hrsong
