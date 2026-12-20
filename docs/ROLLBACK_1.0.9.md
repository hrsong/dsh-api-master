# dsh-api-master 1.0.9 回滚预案

## 适用

本档适用于 **1.0.9**（发布卫生修正、`engines.dsh` 下沿调整为 `>=0.2.2-rc.5`、普通列表为空跳过宿主 `allowedModels` 写回、`resolveProfileYml` 对齐 `DSH_HOME` 路径）。回滚目标是 **1.0.8**（tag `v1.0.8`，commit `c33bce1d2bf620ab21c426f4427b642d7539b7ee`）——它在 npm registry 上仍存在，但当前带弃用标记（`deprecated: "This version has known issues. Please upgrade to the latest version."`）；回滚时须按下文 npm 面第 2 步清除，否则用户装回滚版仍见该提示。

## 一、npm 面

```bash
# 1. 标记 1.0.9 已废弃（用户装到会看到提示）
npm deprecate dsh-api-master@1.0.9 "1.0.9 已撤回，请使用 1.0.8：npm i dsh-api-master@1.0.8"

# 2. 清除 1.0.8 的弃用标记（registry 上 1.0.8 当前带 deprecated 提示，不清则用户装回滚版仍见警告）
npm deprecate dsh-api-master@1.0.8 ""

# 2. 把 latest 指回 1.0.8
npm dist-tag add dsh-api-master@1.0.8 latest

# 3. （可选）发布 72 小时内可撤下 1.0.9 本体：
#    npm unpublish dsh-api-master@1.0.9
#    注意：Granular 绕 2FA 的 token 执行 unpublish 会被 npm 拒绝（403），
#    需在 npmjs.com 网页由包主操作。
```

**生效确认**（不要看 CLI 退出码，npm CLI 会把部分失败吞成 0）：

```bash
# 带时间戳绕过缓存。返回 JSON 的 dist-tags.latest 应为 "1.0.8"。
curl "https://registry.npmjs.org/dsh-api-master?t=$(date +%s)"
```

## 二、GitHub 面

> 远端仓库为公开仓库 `git@github.com:hrsong/dsh-api-master.git`（`origin`），`main` 与 tag `v1.0.9` 指向 1.0.9 发布提交；远端只保留 `main` 与 `v1.0.9`（旧分支与旧 tag 不在远端）。
> 回滚目标 1.0.8 的发布提交 `c33bce1d2bf620ab21c426f4427b642d7539b7ee` 在本地 tag `v1.0.8` 与 worktree 祖先链中可达；远端 `main` 为单提交历史，不含该提交——远端回退需强推该提交（会恢复旧提交历史；需要远端 tag 时另行推送）。

```bash
# 在仓库目录（origin 指向 git@github.com:hrsong/dsh-api-master.git）
git push origin c33bce1d2bf620ab21c426f4427b642d7539b7ee:main --force
git tag -d v1.0.9 && git push origin :refs/tags/v1.0.9
```

**生效确认**：`git ls-remote --tags origin v1.0.9` 应无输出；`git ls-remote origin main` 指向 `c33bce1d2bf620ab21c426f4427b642d7539b7ee`（1.0.8 发布提交；本地 tag `v1.0.8` 同指）。

## 三、生产部署面（web profile）

### 升级前备份

`<DSH_HOME>/backups/pre-1.0.9-<时间戳>/`：`package.json`、`cordis.patch.yml`、`pnpm-lock.yaml`、`dsh-api-master-1.0.8.tgz`（若留有本地包）。

### 回滚步骤

```powershell
# 0. 记下当前 profile 配置里 dsh.profile.bundles 的原文（稍后比对）
# 1. 停止运行中的 DSH web 实例
# 2. 从 profile 目录装回 1.0.8
cd <DSH_HOME>\profiles\web
pnpm add dsh-api-master@1.0.8
# 若使用本地备份包，可改为：pnpm add file:<path>/dsh-api-master-1.0.8.tgz
# 3. 【必做】核对 package.json 中 dsh.profile.bundles 仍含 dsh-api-master ——
#    pnpm 重装可能抹掉该条目，抹掉后面板整层消失。缺失则按第 0 步原文补回。
# 4. 重新启动 DSH web 实例
```

**生效确认**（页面级）：
- 浏览器打开 GUI，`window.__DSH_BOOT__.entries` 含 `dsh-api-master`
- 页面 DOM 有 `[data-dsh-api-master="entry"]`，输入框旁入口文字「API 池」，侧栏含「模型池设置」
- 打开「模型池设置」→ 六选项卡、API 总开关三档滑块、保存回读正常；进程日志 `[api-master] state=…` 恰出现 1 行

### 回滚后的后果

| 项 | 状态 |
|---|---|
| 0.2.2-rc.5 / 0.2.3-alpha.4 / 0.3.0-rc.1 / 0.3.0-rc.2 核心功能 | **保留**（面板、路由、i18n、三档滑块、红绿灯、重启续跑均在 1.0.8 中） |
| 普通池勾空保存保护 | **退回**：回滚至 1.0.8 后，将「普通」池全部取消勾选并保存会把宿主 `allowedModels` 写成 `[]`，可能导致宿主拒绝新建会话（须保持普通池非空或手工补回宿主配置） |
| `resolveProfileYml` 显式 `DSH_HOME` 路径 | **退回**：显式设置 `DSH_HOME` 且未配置 `profileYmlPath` 时，只读兜底路径会多拼一层 `.dsh` |
| `engines.dsh` 下沿声明 | **退回**：变为 `>=0.2.2-rc.1`（在 `0.2.2-rc.1`～`rc.4` 上子代理续跑会被宿主拒绝） |

## 四、时限一览

| 动作 | 时限 | 逾期后果 |
|---|---|---|
| `npm unpublish dsh-api-master@1.0.9` | 发布后 **72 小时内** | 逾期只能 deprecate + dist-tag，版本号永久占用 |
| `npm dist-tag add … latest` | 无时限 | — |
| GitHub force-push `main` | 无时限 | — |

## 五、已知边界

- 状态数据文件位于 `<DSH_HOME>/data/plugins/api-master/`，1.0.9 与 1.0.8 的持久化 schema 完全一致，回滚无需迁移数据文件。
- 1.0.9 新增的 i18n 键 `save.emptyPoolNotSynced` 在 1.0.8 中不存在，但 1.0.8 前端也不会引用该键，回滚后无缺键风险。
- 整包下架后 24 小时内同名包无法重新发布，非必要不执行整包 unpublish。
