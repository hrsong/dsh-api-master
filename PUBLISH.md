# PUBLISH — npm 与 GitHub 两处发布

> 2026-12-08。HEAD `0921c2c`（脱敏后）。两处分发同一份源码。

## 发布前状态（已验收）

| 项 | 值 |
|---|---|
| HEAD | `0921c2c` |
| npm test | 384/384 exit 0 |
| 全仓语法 | 0 错（lib/tests/scripts/packages 全量 node --check）|
| 全仓脱敏复扫 | 0 残留（本机路径/内部口吻/脏话/悬空引用/环境变量名）|
| npm 包 | 19 文件，259.7 kB，shasum `3d35ee39…` |
| 许可证 | MIT；lib/ 9 文件 + LICENSE 齐；package.json `license: MIT` |
| 敏感信息 | 真实密钥 0；测试 token 已替换 `<token>`；本机路径已替换 `$HOME`/`$env:USERPROFILE` |

## 一、npm 发布

```bash
cd <repo>
npm pack --dry-run          # 核包内文件、无 tests/scripts/reports、无三篇内部档；深层 docs 不在包内
npm login                   # 首次，需 npm 账号（hrsong）
npm publish --access public # 公开包
```

发布后核：
```bash
npm view dsh-api-master version dist-tags.latest dist.tarball
```

**包内容边界**（package.json `files` + 否定模式）：
- 含：`lib/`（9）、`docs/`（2 篇：PRINCIPLES_UNENDING_RUN/ROUTE_RESOLUTION）、README（中英）、CHANGELOG、LICENSE、package.json、cordis.patch.yml
- 不含：tests/、scripts/、reports/、packages/、state/ 及三篇内部治理档（RESTART_BAN/DECISIONS/INCIDENTS）；
  深层文档（DESIGN/DEPLOYMENT/TESTING/UNATTENDED_RECOVERY）自 1.0.2 起不再打进包，README 以 GitHub 链接指向

## 二、GitHub 发布

### 2.1 首次建仓（remote 尚未配置）

```bash
cd <repo>
git remote add origin git@github.com:hrsong/dsh-api-master.git   # 或 https 形态
git push -u origin feat/api-master-cc                            # 推分支
git tag -a v1.0.0 -m "dsh-api-master v1.0.0"
git push origin v1.0.0
```

或在 GitHub 网页新建仓库后按提示推。

### 2.2 Release 页

- Tag：`v1.0.0`
- 标题：`dsh-api-master v1.0.0 — 全局模型池 + 每对话 API 权限池 + LLM 前置钩子`
- 正文：取 `CHANGELOG.md` 的 v1.0.0 段 + `RELEASE.md` 的功能表与已知边界
- 附件：`npm pack` 产出的 `dsh-api-master-1.0.0.tgz`（可选，npm 已分发）

### 2.3 仓库公开后的内容边界

公开（会随 `git push` 可见）：
- `lib/`、`docs/`（含三篇内部治理档——已脱敏为中性表述，但仍是治理记录）、`tests/`、`scripts/`、`packages/`、README/CHANGELOG/RELEASE/LICENSE

不公开（`.gitignore` 排除）：`reports/`、`state/`、`*.tgz`、`.tmp-*`、`.test-home/`、`node_modules/`

## 三、脱敏清单（本次做了什么）

| 类别 | 处理 |
|---|---|
| 本机路径 `C:\Users\Lenovo\…` | → `$HOME/…` / `$env:USERPROFILE` / `process.env.*` / `<repo>` / `<testkit>` |
| 内部协作口吻（对决策人与协作角色的内部称呼、决策过程记述） | → `设计决定（日期）` / `维护者` / `审查者` / `角色` |
| 内部代号（Ephfit、dd5a、cc-style、rev-N、D22） | → `<项目>` / `<风格件>` / `<修订号>` 或删除 |
| 悬空档名引用（reports/…、FEASIBILITY_…、GATE_…、ISSUES.md、ABORT_CONTRACT.md、WORKFLOW.md、MAINLINE.md、GOAL_TREE.md、~/.claude/…） | → `<内部档案>` / `<内部配置>` |
| 环境变量名 | → `<PROVIDER>_API_KEY` / `<ENTRY_TOKEN>`（lib/index.js 功能常量抽为 `DEEPSEEK_KEY_REF` 并注「占位示例」）|
| provider 名（文档语境） | → `<provider-a>`…`<provider-f>`（lib 功能键名保留）|
| 字面 token | 测试档里的 `token=_RQkpam…` → `token=<token>` |
| 脏话 | 全仓 0（含代码/注释/测试/文档）|
| 保留项（合理） | 「席位」在池语义里=main/team/task 三种 API 槽位（功能术语）；provider 键名在 lib 代码里；author 邮箱；环境变量名作为配置接口说明 |

## 四、已知边界（随发布披露）

- 重启后自动点火会往会话里投一条 `[api-master] 继续` 短消息（续航优先于界面无痕）
- `docs/UNATTENDED_RECOVERY.md` 记录的设计边界照旧
- 插件依赖 DSH 宿主 ≥ 0.2.x（见 RELEASE 兼容表）

## 五、回滚

详见 `docs/ROLLBACK_1.0.4.md`（三面命令、台账迁移步骤、时限）。要点：

- npm：`npm dist-tag add dsh-api-master@1.0.2 latest` 把 latest 指回；`npm deprecate dsh-api-master@1.0.4 "reason"` 标记废弃；彻底撤回 `npm unpublish dsh-api-master@1.0.4` **仅限发布后 72 小时内**且无依赖者，超时只能 deprecate
- GitHub：删 tag `git push origin --delete v1.0.4`；Release 页手动删。不建议 force-push（不可逆）
- 生产：保留 `~/.dsh/installed/dsh-api-master-1.0.3.tgz`，从 web profile 目录 `pnpm add` 装回 + 重启。**升级前必须先把包内 `state/evidence/*.jsonl` 复制到 `$DSH_HOME/data/plugins/api-master/`**（1.0.4 把台账迁出了安装目录，不迁会在 `pnpm add` 时被删）

## 六、待用户提供

- GitHub 仓库 URL（`package.json` 写的 `hrsong/dsh-api-master` 是否为目标仓库）
- npm 账号（`hrsong`）是否可发布、是否需 2FA
- 是否先推 GitHub 再 `npm publish`，或并行
