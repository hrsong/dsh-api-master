# CHANGELOG

## 1.0.3（2026-12-08）

- **齿轮是唯一权威**：模型池只显示 DSH 齿轮（设置里的模型选择器）当前能用的模型。没登录、没凭据的 provider 不再出现；齿轮里删掉的模型从池里消失，不残留。
- 修复：全新实例未配任何模型，池里却出现 zai-coding-cn 等模型——原因是迁移逻辑把家目录里的旧配置拉了进来。
- 用独立 DSH_HOME 的多个实例现在是彻底独立的安装，不再读取家目录里的旧状态文件。

## 1.0.2（2026-12-08）

- 状态文件改放 $DSH_HOME/data/plugins/api-master/（与生产 profile 配置同名），不再直接落在用户家目录根。
- 从旧版升级（默认 DSH_HOME）：旧文件自动复制到新位置，旧文件保留。
- README 重写为用户视角（你会遇到的问题 / 装上之后 / 怎么用 / 怎么确认它在工作），新增英文版。
- 深层文档（DESIGN / DEPLOYMENT / UNATTENDED_RECOVERY / TESTING）不再打进 npm 包，改为链接到 GitHub。
- 修复：装上后宿主启动即崩（TDZ）；装上但插件不加载（缺 dsh.bundle 声明）。

---

## 按提交逐条记录

分支 `feat/api-master-cc`（基点 `613d7d8`，自 master 创建于 2026-11-30）。以下逐条与 `git log --oneline` 一一对应，
按「队列模型 / 全局池 UI / 会话池 / 总开关 / 打断与死链 / 唤醒 / 无障碍 / 部署与测试」归类；哈希为短哈希。

## 无人值守永动（活跃通信台账＋重启恢复）

详见 [docs/UNATTENDED_RECOVERY.md](<docs/UNATTENDED_RECOVERY.md>)。

- 2026-12-04 `5149178` docs: 重启禁令落档——维护者 永久失去重启权限（设计决定 D22）。
- 2026-12-04 `f58baed` feat(comm-ledger): 活跃 LLM 通信台账＋重启后恢复——进入钩子登记、合法退出删行、kill -9 残留重启后 resolveAgent→followup/steer 续跑。
- 2026-12-04 `296af60` fix(comm-ledger): 关停时保留活跃通信文件——正常重启也要恢复。
- 2026-12-04 `7c2b054` fix(comm-ledger): 审查四项——恢复消息形态（id/role/source）、tool-call 中断窗口硬约束、序列化永不丢、N7/N5。
- 2026-12-04 `d1a62dc` test(comm-ledger): test.llmProbe 探针端点（仅非生产 profile）。
- 2026-12-04 `628187d` fix(comm-ledger): 恢复解包 `{agent}`——真实 Agent 在包装内（用户实测 B 部分阻断）。
- 2026-12-05 `0e806d1` fix(comm-ledger): sessionId 回填写回文件。
- 2026-12-05 `d938c3f` fix(comm-ledger): 恢复扫描清扫孤儿 .tmp。
- 2026-12-05 `4f4b27a` fix(comm-ledger): 红队 P1——信号处理器不再 process.exit（截断宿主 dispose）、辅助请求不恢复、同会话不重复注入、插值白名单。
- 2026-12-05 `195cb67` fix(comm-ledger): 红队 P2——存活进程跳过、recoveredAt 幂等、瞬时错误重试、恢复铺开间隔。
- 2026-12-05 `1dcfeb2` test(comm-ledger): AC14 EventEmitter 时序证明 dispose 链未截断。
- 2026-12-05 `0791b1b` feat(comm-ledger): 不归档，处理完即删（设计决定 D23）。
- 2026-12-06 `b0d18ec` feat(comm-ledger): 工具执行阶段纳入台账（D24）。
- 2026-12-06 `4f944a3` feat(comm-ledger): 恢复文案改为无人值守永动（D25）。
- 2026-12-06 `e5465c1`/`2ac2704` feat(comm-ledger): 子代理恢复尝试走 AgentRegistry（后被 D26 取代，死代码已删）。
- 2026-12-06 `4496083`/`3abed5b`/`c207045` feat(comm-ledger): 子代理 checkpoint 断点续传——记父、解析工具时序、父从中断点续跑；R4 长任务压缩清单、空 content 误判修复（D26）。
- 2026-12-07 `a456215` feat(comm-ledger): 重启后 active 目标自动续轮（D27）+ 恢复处置日志 recover-log.jsonl 落盘（生产恢复失败无法归因的观测盲区）。

## 队列模型

- 2026-12-01 `2b89aa7` feat(adapter): 候选计算改为全局池决定可用与顺序，池全不可用才兜底。
- 2026-12-02 `3456c02` feat(queue): 队列改为全量＋有效/无效标记；池页独立勾选；子代理手选强制有效排池后。
- 2026-12-02 `8047cfa` fix(queue): 废除 streamRetries: Infinity——429 不再流内热重发，交外层换 API（OOM 根因修复）。
- 2026-12-02 `1c3f01d` revert: 回滚 `8047cfa`（保留 confirmSend 内部 streamRetries=Infinity 口径，用户「循环内不设上限」）。
- 2026-12-02 `8f9fd11` feat(pool): 手选模型不 override 禁用时段——落队列接线（agent-103 暂存工作收口，维护者 代提交）。

## 全局池 UI（模型池设置弹层）

- 2026-12-01 `bebca07` feat(client): 模型池设置弹层新增「Preset 任务类型映射」第四节。
- 2026-12-01 `85e5958` feat(client): 模型池设置弹层改为五选项卡骨架（逻辑型/普通/多模态/API 总开关/生效预览）。
- 2026-12-01 `c619385` fix(client): 空开关表时预览页误报「无可用 API」——前端徽标判定改为与服务端同口径。
- 2026-12-01 `3c496cc` feat(client): 第二期易用性——未保存改动提示与关闭确认、时段说明、修 setOpen 栈溢出。
- 2026-12-02 `0f62536` feat(client): agentPreset 候选改显式下拉——列全部已注册 preset，已映射者禁选并标注归属。
- 2026-12-02 `3bf2ab1` feat(preview): 生效预览纳入会话池——选对话＋选席位，显示池内可用→过会话池后可用。
- 2026-12-02 `91d8d46` fix(client): 映射防覆盖收紧＋保存结果如实分项呈报（语义审查 C#3/#4）。
- 2026-12-02 `9c1b76d` feat(pool): 三池页全量 provider×model 打勾＋拖动排序；总开关页时间条多禁用段（disabledWindows）。
- 2026-12-02 `ad485bf` style(pool): 时间条明度差配色＋滑块阴阳双色芯（设计决定）。
- 2026-12-02 `03d2bae` feat(pool): 禁用段起止时刻可手输——芯片内两枚 HH:MM 文本框，blur/Enter 校验写回（设计决定）。
- 2026-12-02 `9367eb8` feat(pool): 模型池设置新增独立选项卡「agent 类型映射」——三池页底部映射节整体迁入（设计决定「全局模型池再加一页」）。
- 2026-12-02 `b58a078` fix(pool): agent 类型映射页两处瑕疵——候选下拉占位文案被截断、添加被拒提示页顶与就地两处同显。
- 2026-12-02 `432c3eb` fix(pool): agent 类型映射页候选下拉——无候选状态下放开 maxWidth，占位提示不再被截断。
- 2026-12-02 `b4cd113` feat(switch): API 总开关页改 provider 分块两层（provider 总闸＋API 级覆盖，apiSwitchVerdictOf 两层判定；设计决定（2026-12-02））。
- 2026-12-02 `a198721` feat(globalpool): 全局池三页固定位置＋按 provider 分块（设计决定）。

## 会话池（每对话 API 权限池）

- 2026-12-02 `e54af4d` feat(pool): 会话池继承链——全局普通池 → 主对话 → 团队席 → 任务席，继承体现在勾选上。
- 2026-12-02 `a775a68` fix(pool): 继承链落到路由解析器；继承态勾「单独配置」先固化再解锁；修陈旧文案（SG-2 修复）。
- 2026-12-02 `efb6952` feat(sessionpool): 会话池粒度 provider → API（provider×model）——勾选键 provider::model，旧 provider 级行向后兼容。
- 2026-12-02 `d23ca30` fix(sessionpool): 会话池面板三处 QA 修复——G-1 转换保留数据／SG-a11y 焦点设施／G-2 全空旧行建组。

## 总开关（apiSwitches）

- 2026-12-01 `1ff8015` feat(model-pool): 时段判定抽出为 isWithinWindow，非法时段改为不可用。
- 2026-12-01 `83fe136` feat(adapter): 总开关接入候选计算，被剔除项记入 plan.excludedBySwitch。
- 2026-12-01 `5618f79` feat(api-switch): 空总开关表改为全放行，避免新用户未登记即无候选。
- 2026-12-01 `14d86a6` fix(api): presets.list 补 await，宿主 agentPreset 候选得以到达面板。
- 2026-12-01 `22f12db` feat(adapter): system 身份标识绑定全局 API 池，队列维护去请求级缓存。

## 打断与死链

- 2026-12-02 `c98bf0b` fix(image): IMAGE_OFFLOAD_REQUIRED 不再吞错误进死链——error finish 放回宿主让 image-offload 剔图。

## 唤醒（配置变更信号与切换实时生效）

- 2026-12-02 `f396ced` feat(wait): 配置变更信号——手选/会话池/全局池任一变化立即唤醒等待循环。
- 2026-12-02 `d0618c0` fix(wake): B′ 失明世界退化——手选切换不唤醒等待循环的根因修复。

## 无障碍（a11y）

- 2026-12-02 `e7e4bc6` fix(a11y): 修 B 席审查三处高危——焦点接管与陷阱、ESC 关闭、方向键焦点跟随；补焦点环与可访问名称。
- 2026-12-02 `cabeaaf` fix(a11y): QA 实测两处 FAIL——Esc 脏改动漏确认、开关勾选框无可访问名称。
- 2026-12-02 `258ee2b` a11y(pool): 拖动手柄按 ARIA 键盘拖放惯例——Enter 拿起（aria-pressed）→ ↑/↓ 移动 → Enter/Esc 放下。
- 2026-12-02 `e24931f` a11y(pool): 禁用段输入框 aria-label 按任务书字面「禁用段 N 起点/终点」（闭环闸驳回第 1 次后撤回 provider 前缀）。

## 部署与测试

- 2026-11-30 `7fb743b` test(adapter): 三套适配器测试重定向家目录到临时目录，隔离真实 ~/.dsh 下的钩子停用标志。
- 部署动作不产生本仓代码 commit：api-master 生产实装（`a775a68`→`c98bf0b`→`d0618c0` 三轮四闸）记录见
  `<internal-doc>` 与 docs/DEPLOYMENT.md。

## 2026-12-03（模型库真相源＋即时跟随＋死条目清洗）

- `e2b9ad3` fix(providers): 未映射凭据 provider 不再静默消失——收录闸交给宿主 listProviders（D21）。
  **已于 1.0.3 作废**（2026-12-08 决定）：未映射 provider 无法证明可用，一律不收录；池只显示齿轮里当前能用的模型。
- `d0f8d15` fix(manualpick): 手选强制可用全链贯通——四处独立缺陷一次修复＋UDG 既定效果组（D14）。
- `b757d96` feat(pool): 模型源读全＋agent 类型内置（expert-team 14 键）＋判层表外自动可用 reason 收口（D15）。
- `aa71b9f` fix(switch): 废除「未登记」差别待遇——所有 provider 自动登记勾选行（D16）。
- `4c083c8` feat(model-follow): 模型库变更后模型池第一时间跟随——宿事件订阅＋config.version 轮询＋哈希兜底（D17）。
- `d1cdfd9` fix(pool): 系统库变更时清洗磁盘池死条目（治本状态源；首版挂变化事件）。
- `5d44458` fix(pool): 清洗改为每次 providers.list 对账——看状态不看变化事件（D18；修 d1cdfd9 重启失效）。
- `6e01bd0` feat(pool): 模型目录以 yml 为真相源——readProviderModelsFromYml（D19）。
- `4ae0c67` fix(pool): 源 B 不得复活 yml 已删模型——yml 为真相时跳过源 B 合并（D20）。

---

## 0.1.0（2026-11-24，并入前第一阶段，存档）

- 服务端：`POST /api/api-master/api` 四方法（pool.get/pool.set/providers.list/pool.clear）；存储按 sessionId 分槽＋
  临时文件 rename 原子替换＋内存 map；杀开关（API_MASTER_DISABLE / 标志文件 → 全方法 403 零副作用）。
- 客户端：`conversation.input.right` 入口按钮＋`conversation.input.overlay` Modal 面板（使用系统值、团队席/任务席
  单独配置、三列勾选表、继承列只读镜像）。
- 测试：单测 4 文件；plugtest 全链证据 <内部档案>。
