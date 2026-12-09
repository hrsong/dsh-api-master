# RELEASE — dsh-api-master v1.0.0（离线分发）

> 发布对象：dsh-api-master 插件，HEAD `7dfde6e`。线下分发，走 `installed/` 冻结点 + `npm pack` 两种形态。

## 1. 版本信息
| 项 | 值 |
|---|---|
| 包名 | `dsh-api-master` |
| 版本 | **1.0.0** |
| 提交 | `7dfde6e` |
| 发布日 | 2026-12-07 |
| 分发方式 | 线下（离线打包）|
| Node | ≥ 20 |
| 依赖 | 零外部依赖（仅 node: 内置模块）|
| 平台 | DSH web profile（`platform: web`）|
| 契约 | 被注入白名单 `@deepseek-ai/dsh-client-ui-primitives` |

## 2. 本版变更
相对上一分发形态的关键能力与修复：

| 类别 | 内容 | 关键提交 |
|---|---|---|
| 修复 | **手选模型队外**：主代理默认 API 恒为手选（删除 last-winner 记忆 / 失败记忆参与路由）| `7f5ec08`/`7767ab1` |
| 设计对齐 | 子代理默认 API＝上次胜出（`lastWinners[自身 sid]`），无则 leader 槽兜底 | `7767ab1` |
| 修复 | 恢复竞态：`sessionController` 未就绪→残留保留、500ms 后重试未点着的（取代旧的「下次启动再试」transient 链） | `79b7789`→`49176f5` |
| 新增 | **AI 无限续航**：重启后 apply 即并发点火全部残留主会话（kickRecoveredSessions）；每 30s 巡检覆盖不重启场景的二次中断 | `b706a5d` `eb20e65` `49176f5` |
| 新增 | **子代理冷恢复**（硬指标「那个子代理从断的地方接上，不重派」）：宿主原生 `subagents.prompt`→`restoreTarget` 原样重建同 id 同历史；嵌套链沿 parent 上溯到活根父 | `e3ab6a8` `7dfde6e` |
| 修复 | 嵌套子代理残留裸 UUID 匹配（sidMatch）；route-miss.jsonl 移台账上级目录 | `e3ab6a8` `3c132b4` |
| 修复 | plugin-shell F1 盲点：注入只改 messages 的 payload 被当原请求透传（sameRoute 加 messages 同引用判定） | `fb12d0c` |
| 修复 | 手选队外诊断落盘 `route-miss.jsonl` | `d01dadf` |
| 增强 | 无人值守永动恢复、子代理 checkpoint 断点续传、目标自动续轮 | `a456215` 前链 |

完整逐条见 README.md 与 docs/（下表）。

## 3. 离线分发物
| 物 | 路径 | 用途 |
|---|---|---|
| 冻结点 | `api-master-7dfde6e/`（本目录=完整 lib）| 解压到 `~/.dsh/installed/api-master-7dfde6e/` |
| npm 源码包 | `../dsh-api-master-1.0.0.tgz` | npm pack 产物，离线 `npm install <tgz>` |
| 文档 | docs/ 全量 + README.md + CHANGELOG.md + 本文件 | 安装/配置/测试/回滚 |

## 4. 环境要求
- DSH（DeepSeek Harness）宿主，web profile
- Node ≥ 20
- 已配好插件凭据（provider/API key 由宿主下游提供）
- 无 `dsh-client-ui-primitives` 之外的强制宿主依赖（缺失则 UI 注入降级，核心钩子不受影响）

## 5. 安装（frozen-link 形态，推荐同生产）
```powershell
# ① 冻结目录解压到位
Expand-Archive api-master-7dfde6e.zip -DestinationPath "$env:USERPROFILE\.dsh\installed\"
# ② 在目标 profile 的 package.json 加依赖指向（file: 形式，避免覆盖式重装）
#    "dependencies": { "dsh-api-master": "file:C:UsersLenovo/.dsh/installed/api-master-7dfde6e" }
cd "$env:USERPROFILE\.dsh\profiles\<profile>"
pnpm install
# ③ 重启 DSH 宿主
```

## 6. 配置（statePath 等）
`docs/DEPLOYMENT.md` §配置。核心 config 键：
- `activeLedgerPath`：台账目录（默认 `<statePath 同目录>/active-llm`）
- `commRecoverDelayMs`：恢复扫描延迟（默认 5s，测试可缩短）

## 7. 校验（装后）
```powershell
# 版本/哈希核验
(Get-FileHash "$env:USERPROFILE\.dsh\installed\api-master-7dfde6e\lib\index.js").Hash
# 行为冒烟：手选模型发起一次请求，确认不报「队外」；route-miss.jsonl 不新增
# 台账：~/.dsh/data/plugins/api-master/api-master-pools-active-llm/
```

## 8. 回滚

详见 `docs/ROLLBACK_1.0.4.md`。生产面：停 3080 → 从 web profile 目录 `pnpm add ~/.dsh/installed/dsh-api-master-1.0.3.tgz` → 恢复备份的 `package.json`/`cordis.patch.yml` → 重启。**升级前必须先迁台账**（包内 `state/evidence/*.jsonl` → `$DSH_HOME/data/plugins/api-master/`），否则 `pnpm add` 重建目录时历史被删。

## 9. 已知边界（如实）
- **无人值守自动续跑（AI 无限续航底线，2026-12-08）**：重启后 kickRecoveredSessions 自动点火（followup \[api-master] 继续\ 一条短消息），钩子层取残留注入恢复详情——GUI 显示这一条短消息（续航优先于无痕）。
- 恢复详情走钩子层注入（请求进 intercept 时取残留→注入 system→删残留），不写对话历史、不依赖会话队列。
- 子代理默认 API＝上次胜出（lastWinners[自身 sid]），无则 leader 槽兜底。
- 目标续轮：有 self 残留时经 setResumeGoalForInjection 重新武装 active 目标。
- 启动点火：apply 后立即并发处理全部残留（主会话 followup 点火；子代理经宿主 `subagents.prompt` 冷恢复自身，非重派非 checkpoint 转交）；每 30s 巡检（不重启场景的二次中断）；超 24h 陈旧残留清扫；sessionController 未就绪的会话每 500ms 只重试未点着的（最多 20 次，~10s），已点火的幂等跳过（2026-12-08业务量要求并发）。
- testkit(3082) hook-core 测试进程跑完主体后不退出（既有基建）；npm test 11 套件 383/383 通过。

- `route-miss.jsonl` 当前写在台账目录内（诊断文件），非正式归档路径。
- 生产 3080 已部署并运行 `7dfde6e`（2026-12-08 10:37 重启，PID 73624；备份 `.bak-20261208-apimaster-7dfde6e/`）；本包=生产验证版。
