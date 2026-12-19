# dsh-api-master 1.0.8 回滚预案

> **registry 现状**：`latest` 为 1.0.8；1.0.4–1.0.8 均已发布且全部带弃用标记 `This version has known issues. Please upgrade to the latest version.`。本档是 1.0.8 发布当时的历史回滚预案，现行回滚见 `ROLLBACK_1.0.9.md`。

## 适用

本档适用于 **1.0.8**（DSH 0.3.x 应用根锚点三级探测 `resolveAnchor`、生效预览未入池组合口径修正、自学习上限区间正则修正、README 兼容范围表）。回滚目标是 **1.0.7**（tag `v1.0.7`，commit `d040eb229f4262f43aadf2ae983d4f808ca82962`）——它在 npm registry 上仍存在。**按 registry 现状**：1.0.7 现已带弃用标记（见文首），回滚装回前须先清除：`npm deprecate dsh-api-master@1.0.7 ""`。

## 一、npm 面

```bash
# 1. 标记 1.0.8 已废弃（用户装到会看到提示）
npm deprecate dsh-api-master@1.0.8 "1.0.8 已撤回，请使用 1.0.7：npm i dsh-api-master@1.0.7"

# 2. 把 latest 指回 1.0.7
npm dist-tag add dsh-api-master@1.0.7 latest

# 3. （可选）发布 72 小时内可撤下 1.0.8 本体：
#    npm unpublish dsh-api-master@1.0.8
#    注意：Granular 绕 2FA 的 token 执行 unpublish 会被 npm 拒绝（403），
#    需在 npmjs.com 网页由包主操作。
```

**生效确认**（不要看 CLI 退出码，npm CLI 会把部分失败吞成 0）：

```bash
# 带时间戳绕过缓存。返回 JSON 的 dist-tags.latest 应为 "1.0.7"。
curl "https://registry.npmjs.org/dsh-api-master?t=$(date +%s)"
```

## 二、GitHub 面

```bash
# 在仓库目录
git push https://github.com/hrsong/dsh-api-master.git d040eb229f4262f43aadf2ae983d4f808ca82962:main --force
git tag -d v1.0.8 && git push https://github.com/hrsong/dsh-api-master.git :refs/tags/v1.0.8
```

**生效确认**：`git ls-remote --tags origin v1.0.8` 应无输出；`main` 指向 `d040eb229f4262f43aadf2ae983d4f808ca82962`。

## 三、生产部署面（web profile）

### 升级前备份

`<DSH_HOME>/backups/pre-1.0.8-<时间戳>/`：`package.json`、`cordis.patch.yml`、`pnpm-lock.yaml`、`dsh-api-master-1.0.7.tgz`（若留有本地包）。

### 回滚步骤

```powershell
# 0. 记下当前 profile 配置里 dsh.profile.bundles 的原文（稍后比对）
# 1. 停止运行中的 DSH web 实例
# 2. 从 profile 目录装回 1.0.7
cd <DSH_HOME>\profiles\web
pnpm add dsh-api-master@1.0.7
# 若使用本地备份包，可改为：pnpm add file:<path>/dsh-api-master-1.0.7.tgz
# 3. 【必做】核对 package.json 中 dsh.profile.bundles 仍含 dsh-api-master ——
#    pnpm 重装可能抹掉该条目，抹掉后面板整层消失。缺失则按第 0 步原文补回。
# 4. 重新启动 DSH web 实例
```

**生效确认**（页面级）：
- 浏览器打开 GUI，`window.__DSH_BOOT__.entries` 含 `dsh-api-master`
- 页面 DOM 有 `[data-dsh-api-master="entry"]`，输入框旁入口文字「API 池」，侧栏含「模型池设置」
- 进程日志 `[api-master] state=…` 恰出现 1 行（无双实例）

### 回滚后的后果

| 项 | 状态 |
|---|---|
| 0.2.2-rc.5 下的面板、路由、i18n、重启续跑 | **保留**（均为 1.0.7 已有能力） |
| 0.3.x（cordis 4.2.0）下切换信号与工具台账挂载 | **退回**：1.0.7 读取 `.root` 会触发访问异常，0.3.x 上 `session/event` 订阅挂载失败 |
| 生效预览未入池目录组合口径 | **退回**：未入池尾部占位项按 `enabled: true` 显示 |
| `learnFromError` 区间报错解析 | **退回**：遇 `max_tokens (N) exceeds limit [min, max]` 会误取首数字 `N` |

## 四、时限一览

| 动作 | 时限 | 逾期后果 |
|---|---|---|
| `npm unpublish dsh-api-master@1.0.8` | 发布后 **72 小时内** | 逾期只能 deprecate + dist-tag，版本号永久占用 |
| `npm dist-tag add … latest` | 无时限 | — |
| GitHub force-push `main` | 无时限 | — |

## 五、已知边界

- 状态数据文件位于 `<DSH_HOME>/data/plugins/api-master/`，1.0.8 与 1.0.7 的 JSON schema 完全兼容，回滚无需迁移数据文件。
- 若使用 `dsh plugin --profile web add dsh-api-master@1.0.7` 替代 `pnpm add`，仍须在装后复核 `dsh.profile.bundles` 与页面级 DOM。
- 整包下架后 24 小时内同名包无法重新发布，非必要不执行整包 unpublish。
