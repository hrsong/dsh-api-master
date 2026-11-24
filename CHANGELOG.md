# CHANGELOG

## 0.1.0（2026-11-24）

第一阶段（用户裁决逐条落实，设计定稿见 `reports/PER_SESSION_API_POOL_DESIGN.md` 与
`reports/MODEL_MENU_EXTENSION_POINT.md`）：

- 服务端：`POST /api/api-master/api` 四方法（`pool.get` / `pool.set` / `providers.list` /
  `pool.clear`）；存储 `~/.dsh_rule_api_master_pools.json` 按 sessionId 分槽＋写临时文件
  rename 原子替换＋进程内内存 map＋写互斥；`providers.list` 走宿主 llm 服务
  （`listProviders` join `listConfigurableProviders`，`ctx.get` 动态解析不前置注入）；
  杀开关（`API_MASTER_DISABLE` / `~/.dsh/api-master.disabled` → 全方法 403 零副作用）。
- 客户端：`conversation.input.right` 槽「API 池」入口按钮（非系统默认时小徽标）＋
  `conversation.input.overlay` 槽 Modal 面板（使用系统值开关灰显、团队席/任务席单独
  配置、三列勾选表、继承列只读镜像、保存/重置/取消、保存成功面板内 toast）；
  激活标记 `document.documentElement.dataset.dshApiMaster = "active"`。
- 生效口径：仅存储，路由接入为后续迭代。
- 测试：单测 4 文件 node 直跑；plugtest 全链证据 `reports/API_MASTER_TEST1.md`。
