# @local/api-master — 每对话专属 API 权限池（第一阶段）

> 设计定稿：`reports/PER_SESSION_API_POOL_DESIGN.md`（存储与读写）＋
> `reports/MODEL_MENU_EXTENSION_POINT.md`（UI 落点），均 2026-11-24。
> 独立仓（用户裁决），不并入 llm-pre-send：服务名与端点均不冲突（设计稿 §4）。

DSH 宿主侧插件：给每个会话一份「本对话 API 权限」配置——哪些 API（provider）允许用于
主对话、团队席、任务席。第一阶段＝**入口按钮＋设置面板＋按会话存储**。

## 生效口径（先读）

**当前版本仅提供设置面板与按会话存储；路由使用（按池选 API）为后续迭代——保存后
不改变实际请求的 provider/model**（设计稿 §5）。验收口径即：plugtest 全链
（加载 → 面板 → pool.set → pool.get 回读一致 → 文件内容核对），行为级证据落 `reports/`。

**第二阶段（模型池设置面板，2026-11-30 用户裁决）**：新增侧栏底部「模型池设置」入口（
`sidebar.footer.action` 槽，root 作用域）＋全局面板：
- **「API 总开关」表（apiSwitches）＝唯一权威**，按 provider 一条
  `{provider, enabled, disabledWindows}`；关一个 API，三个任务池同时失效（防分支太多漏关漏开偷跑）；
- **时段＝禁用段列表 `disabledWindows: ["HH:MM-HH:MM", ...]`**（用户裁决 2026-12-02：时间条＋成对滑块，
  「可能有多个时段」）：空数组/缺省＝全天可用；每段起点含、终点不含，允许 start>end 表示跨零点
  （"22:00-06:00"＝22:00 起至次日 06:00 前），终点可写 24:00；相邻/重叠段写盘前合并。
  旧字段 `window`（可用时段单串，null＝全天）**只读兼容一版**：读到即视为可用时段、取补集转成一个禁用段，
  写回只用 `disabledWindows`。判定：now 不落在任一禁用段 → 可用（`lib/model-pool.mjs` `switchTimeVerdict`，
  队列消费方 `lib/adapter/api-pool.mjs` `switchVerdictOf` 同一函数）；
- **三类任务池（logic/normal/multimodal）只保留顺序与纳管**，行内可带 `enabled:false`（池页取消勾选＝占位不参与队列，顺序保留）；
- **判定语义（用户裁决原话的落码）**：最终可用 ＝ 任务池顺序 ∩ 会话池 ∩
  (apiSwitches.enabled && 不在禁用段内)；
- 普通任务池与宿主 `subagent-model-selection-settings` 的 `allowedModels` 双向同步
  （加载读宿主真源、保存写回；写回不可用如实降级提示，不静默假同步）；
- **部署成对绑定**：api-master 与 dsh-llm-pre-send 必须成对安装、成对回滚——单独装
  api-master＝池无人消费；单独装 pre-llm＝池缺失 fail-open。启动自检未装 pre-llm 打一行
  WARN：`[api-master] WARN dsh-llm-pre-send 未安装，池配置不会被消费`。

## 用法

### 1. 面板（Web GUI）

- **入口**：输入区模型选择器同一行左侧紧邻位有「API 池」按钮（`conversation.input.right`
  槽注入；宿主既有渲染顺序，零宿主改动——MODEL_MENU_EXTENSION_POINT.md §6.1 方案 A）。
  当前会话**非系统默认**（存储槽位存在且未勾「使用系统值」）时按钮带小圆点徽标。
- **面板**：点击弹 Modal「本对话 API 权限 …<会话 id 尾 4 位>」：
  - 顶部开关「使用系统值」（默认勾选）：勾选时下方全部灰显禁用（`opacity:.45`＋
    `pointer-events:none`），取消后解锁；
  - 解锁后两个选项行：「团队席 单独配置」「任务席 单独配置」（勾选框，默认不勾）；
  - 表格：每行＝API 名称列＋三列勾选框（**主对话｜团队席｜任务席**；行高 32px、
    名称列左对齐、三列居中）；
  - **继承语义**：席位未勾「单独配置」→ 对应列灰显，镜像显示主对话列的勾选状态
    （只读）；勾选后可独立编辑；
  - 底部：「重置为默认」（调 `pool.clear`）＋「保存」（调 `pool.set`）＋「取消」；
    保存成功面板内 toast 提示（附生效口径文案）。

面板截图（占位，plugtest 证据见 `reports/API_MASTER_TEST1.md`）：

```
![本对话 API 权限面板](docs/panel.png)   ← 占位：截图位
```

### 2. HTTP API（`POST /api/api-master/api`）

请求 `Content-Type: application/json`，body `{"method": "...", "params": {...}}`；
成功 HTTP 200 `{"ok": true, "data": ...}`；失败 `{"ok": false, "error": "..."}`。
未知 method / 非法 JSON / 参数类型错误 / schema 校验失败 → **400**；杀开关命中 → **403**；
handler 内部异常 → **500**（绝不外抛）。

| method | params | 返回 `data` |
| --- | --- | --- |
| `pool.get` | `{sessionId}` | 该会话槽位对象或 `null`（未配置时前端走默认值） |
| `pool.set` | `{sessionId, pool}` | `{saved, sessionId, updatedAt}`；`pool` 结构见下；schema 校验失败 400 不落盘 |
| `providers.list` | 无 | `[{id, name, active, available, configurable, models}]`（llm 服务 `listProviders()` join `listConfigurableProviders()`，按 provider id 去重；llm 未就位返回空数组）。`models: [{id, name?}]` 来自宿主 `llm.listModels(provider.id)`（dsh-llm/lib/index.js:2192），取不到/抛错/非数组 → `[]`，不阻塞其他 provider；面板三池页据此完整列出 provider × model（用户裁决 2026-12-02） |
| `pool.clear` | `{sessionId}` | `{cleared, sessionId, existed}`（删除单会话槽位，幂等；**不做全局清空**） |
| `modelPool.get` | 无 | 全局模型池 `{apiSwitches, pools, updatedAt}`；未配置返回空默认 `{apiSwitches:[], pools:{logic:[],normal:[],multimodal:[]}}` |
| `modelPool.set` | `{apiSwitches, pools}` | `{saved, updatedAt}`；schema 校验失败 400 不落盘（结构见下） |
| `allowedModels.get` | 无 | 宿主普通池真源：`{source:'settings'\|'profile'\|'none', enabled, allowedModels, revision, writable}`（settings 服务优先，缺席回退读 profile 段） |
| `allowedModels.set` | `{allowedModels, enabled?, revision?}` | 写回宿主 subagent-model-selection-settings：`{written:true, revision}` 或 `{written:false, reason, message}`（**200 降级不伪装**）；非法列表 400 |

`modelPool` 结构（第二阶段 schema，用户裁决 2026-11-30；时段字段 2026-12-02 改禁用段列表）：

```jsonc
{
  "apiSwitches": [   // 唯一权威：按 provider 一条，不存在多池重复开关
    { "provider": "zai-coding-cn", "enabled": true,
      "disabledWindows": ["12:00-14:00", "22:00-06:00"] } // 禁用段列表；空数组/缺省＝全天可用；start>end 跨零点；终点可写 24:00
  ],
  "pools": {          // 三类任务池只保留顺序与纳管；行内 enabled:false＝池页取消勾选（占位、不参与队列、顺序保留）
    "logic": [{ "provider": "zai-coding-cn", "model": "glm-5" }],
    "normal": [{ "provider": "zai-coding-cn", "model": "glm-5" }],
    "multimodal": [{ "provider": "deepseek-official", "model": "deepseek-vl" }]
  },
  "updatedAt": 1796000000000
}
```

旧字段 `window: "HH:MM-HH:MM" | null`（可用时段单串）只读兼容：`modelPool.set` 仍接受它并转成补集禁用段落盘
（如 `"09:00-18:00"` → `["18:00-09:00"]`），`modelPool.get` 回读只有 `disabledWindows`。

`pool` 槽位结构（存储 schema，设计稿 §1）：

```jsonc
{
  "useSystem": false,        // 使用系统值（默认 true）
  "configureTeam": false,    // 团队席单独配置
  "configureTask": false,    // 任务席单独配置
  "apis": [                  // 每行三席位字符串槽位：勾选=存该 API 名称、不勾=空串
    { "name": "opencode-go", "main": "opencode-go", "team": "", "task": "" }
  ],
  "updatedAt": 1796000000000 // 服务端 pool.set 时盖戳
}
```

字符串槽位说明：第一阶段面板是勾选框形态（用户裁决），勾＝允许该 API 用于该席位，
存该 API 名称本身、不勾存空串——字符串槽位为后续路由迭代存具体模型名留兼容。

### 3. 存储行为

- 单文件 `~/.dsh_rule_api_master_pools.json`，顶层 `{"version":1,"pools":{"<sessionId>":{…}}}`；
- `pool.set` 整槽覆盖写（幂等，不做字段级 merge）；写盘＝写临时文件＋`rename` 原子替换
  （防半写）；写前重读盘上文件合并其它会话槽位（read-modify-write＋进程内互斥锁）；
- 插件进程内持有内存 map：`pool.get` 走内存零文件 IO；插件重启时回载（load 失败→
  视为空 map 并报错日志，不崩）；
- 挂载（profile 的 `cordis.patch.yml`，insert 行示例）：

```yaml
- $import: @local/api-master
  api-master:
    statePath: C:/Users/Lenovo/Desktop/dsh_rule/dsh-api-master/state/pools.json   # 缺省 ~/.dsh_rule_api_master_pools.json
    modelPoolStatePath: C:/Users/Lenovo/Desktop/dsh_rule/dsh-api-master/state/model-pools.json  # 缺省 ~/.dsh_rule_api_master_model_pools.json
```

profile 的 package.json 依赖：`"@local/api-master": "file:../../Desktop/dsh_rule/dsh-api-master"`。

> **两侧必须指向同一文件（2026-11-30 契约修正）**：本插件（写）与 llm-pre-send 钩子
> （读）消费同一份池文件，否则面板保存的池钩子永远读不到（根因：钩子旧实现只认环境
> 变量、读不到 `statePath` 落盘的文件）。钩子侧解析顺序：①config `poolsPath` →
> ②环境变量 `API_MASTER_POOLS_FILE` → ③api-master 的 `state` 目录
> （`<dir>/api_master_pools.json`）→ ④`~/.dsh_rule_api_master_pools.json`；
> 本插件 `statePath` 未配时默认就是第④级路径。部署方改任一侧路径时**必须同步对齐
> 另一侧**；两侧启动各打印一行落盘位置——api-master：`[api-master] state=<path>
> exists=<bool>`；钩子：`[api-pool] pools=<path> exists=<bool>`——供逐字对账。

### 4. 停用与回滚（热加载型生产插件必带紧急开关）

- 环境变量 `API_MASTER_DISABLE=1`，或标志文件 `~/.dsh/api-master.disabled` 存在 →
  端点全部方法 403 `{ok:false,error:"api-master disabled"}`，**零副作用**（不读不写存储、
  不碰 llm）；恢复＝清环境变量＋删标志文件。
- 回滚：摘掉 profile 对应条目并重启宿主；存储文件是纯数据，回滚不受影响。

## 风险三条（设计稿 §6）

1. **sessionId 可获得性**：面板经 session 作用域 standardProps 拿 sessionId（UI 已定），
   服务端 `pool.set` / `pool.get` / `pool.clear` 校验 sessionId 非空字符串，否则 400 拒绝
   ——防整文件被空键污染。
2. **并发写**：单文件 rename 原子替换防半写；「后写覆盖先写」只发生在同一 sessionId
   （分槽隔离）；进程内写互斥＋写前重读合并缓解同进程并发；**跨进程并写（本机多宿主
   实例同时保存）为已知边界**，概率低，第一阶段不做跨进程锁。
3. **provider 清单与池条目失配**：池里存的 `name` 对应的 provider 可能被卸载/改名；
   面板打开时对照 `providers.list` 把失配条目标黄显示「（已失效）」（本阶段先存不改），
   路由迭代时须把失配条目视为不可用并回落默认，不得静默使用陈旧名。

## 与 llm 服务的关系（inject 口径）

顶层 `inject = []`（不阻塞宿主启动序——HOOKSMANAGER_BOOT_FAILURE.md §5 教训）；
`providers.list` 调用时以 `ctx.get('llm')` 实时解析（cordis `get` 口径：未提供返回
undefined、不抛 without inject），llm 未就位返回空清单，就位后同一端点即返回全量，
无状态迁移。

## 测试

```bash
npm test                          # = 下面五段逐跑（node 直跑，不启宿主）
node tests/pool.test.mjs          # 存储层：schema 校验（非法拒）、sessionId 分槽隔离、
                                  # 原子写（模拟 rename 失败不损旧文件）、继承语义 resolve、
                                  # pool.clear、内存 map 回载、写互斥合并
node tests/model-pool.test.mjs    # 模型池存储层：apiSwitches 的 CRUD/禁用段校验与合并（含旧 window 兼容读）/非法拒绝、
                                  # 三池结构校验（池内可带 enabled:false、无 window）、池 CRUD 与顺序保持、
                                  # 关键防偷跑（关闭某 provider → 三池候选都排除）、
                                  # 普通池与 allowedModels 导出/导入映射、空池、自检（pre-llm 成对绑定）
node tests/api.test.mjs           # API 分发：未知 method 400、缺参 400、一阶段四法正路、
                                  # 二阶段 modelPool.get/set 与 allowedModels.get/set（settings/
                                  # profile/none 三源、写回降级）、杀开关（全方法 403 零副作用）
node tests/client.test.mjs        # 客户端：加载样板、三槽注册（right+overlay+footer.action）、
                                  # 激活标记、一阶段按钮/面板渲染与继承、二阶段面板渲染与
                                  # 三法拉取/保存写回出口、模型池纯函数
node tests/client-activation.test.mjs # 客户端激活面：inject=["slots"] → cordis fiber ACTIVE
```

plugtest（行为级全链）证据：`reports/API_MASTER_TEST1.md`。

## 待办（后续迭代）

- 路由使用（按池选 API）：把存储槽位接入实际请求路由（llm-pre-send 可作为消费方只读
  本插件槽位，治 QUEUE_MAINAPI_STALE 的根因方向，设计稿 §4）；
- 孤儿清理：会话删除时 `pool.clear` 或定期对账（设计稿 §1：第一阶段无消费方不做）；
- providers 缓存＋拓扑变更通知失效（设计稿 §3 建议；当前实时读，本机量级无性能问题）。
