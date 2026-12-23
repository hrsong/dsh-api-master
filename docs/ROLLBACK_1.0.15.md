# dsh-api-master 1.0.15 回滚预案

## 适用

本档适用于 **1.0.15**（预设失效兜底扩面：自动续跑的主对话残留与子代理树根也会检查预设；用户在旧对话发消息遇到预设失效时自动换缺省预设并重试一次；续跑失败首次打日志；被换预设的子代理恢复提示注明工具面已变）。回滚目标是 **1.0.14**（tag `v1.0.14`，GitHub 上 main 的父提交 `861f804fe9fdda722fb32282098df59ce5539742` 的父 `a28ca817…`——即 1.0.14 发布提交 `861f804f…`）——它在 npm registry 上存在、无弃用标记。

本版改动只在 `lib/adapter/active-comm.mjs`（检查扩面、失败日志、恢复消息变体、发消息入口包装）与 `lib/index.js`（兜底安装/卸载）及测试文档，无状态文件 schema 变化、无面板 UI 变化、无路由变化。

## 一、npm 面

```bash
# 1. 标记 1.0.15 已废弃（用户装到会看到提示）
npm deprecate dsh-api-master@1.0.15 "1.0.15 已撤回，请使用 1.0.14：npm i dsh-api-master@1.0.14"

# 2. 把 latest 指回 1.0.14（1.0.14 无弃用标记，无需清除）
npm dist-tag add dsh-api-master@1.0.14 latest

# 3. （可选）发布 72 小时内可撤下 1.0.15 本体：
#    npm unpublish dsh-api-master@1.0.15
#    注意：Granular 绕 2FA 的 token 执行 unpublish 会被 npm 拒绝（403），
#    需在 npmjs.com 网页由包主操作。
```

**生效确认**（不要看 CLI 退出码）：

```powershell
curl.exe "https://registry.npmjs.org/dsh-api-master?t=$([DateTimeOffset]::UtcNow.ToUnixTimeSeconds())"
# 返回 JSON 的 dist-tags.latest 应为 "1.0.14"
```

## 二、GitHub 面

> 发布 1.0.15 后，远端 `main` 指向 1.0.15 的发布提交（父提交为 1.0.14 的发布提交 `861f804f…`）；tag `v1.0.15` 指向它。`v1.0.14` 标签与 `861f804f…` 仍在。

```bash
# 1. 强推 main 回 1.0.14 的发布提交
git push origin 861f804fe9fdda722fb32282098df59ce5539742:main --force
# 2. 删远端 v1.0.15 标签
git push origin :refs/tags/v1.0.15
git tag -d v1.0.15                    # 可选：删本地标签，本地没有时会报错，可忽略
```

**生效确认**：`git ls-remote --tags origin v1.0.15` 应无输出；`git ls-remote origin main` 指向 `861f804f…`。

## 三、生产部署面（web profile）

### 升级前备份

`<DSH_HOME>/backups/pre-1.0.15-<时间戳>/`：`package.json`、`pnpm-lock.yaml`。

### 回滚步骤

```powershell
# 0. 记下当前 profile 配置里 dsh.profile.bundles 的原文（稍后比对）
# 1. 停止运行中的 DSH web 实例
# 2. 从 profile 目录装回 1.0.14
cd <DSH_HOME>\profiles\web
if (-not ((Test-Path package.json) -and (Select-String -Path package.json -Pattern 'dsh-api-master' -Quiet))) { throw "目录不对：这里的 package.json 里没有 dsh-api-master" }
pnpm add dsh-api-master@1.0.14
# 核对：node_modules\dsh-api-master\package.json 的 version 为 1.0.14
# 3. 核对 package.json 中 dsh.profile.bundles 仍含 dsh-api-master（pnpm 重装可能抹掉该条目）
# 4. 重新启动 DSH web 实例
```

**生效确认**（页面级）：浏览器打开 GUI，`window.__DSH_BOOT__.entries` 含 `dsh-api-master`；页面 DOM 有 `[data-dsh-api-master="entry"]`；「模型池设置」面板打开、保存回读正常。

### 回滚后的后果

| 项 | 状态 |
|---|---|
| 1.0.14 的功能（扫描日志修复、总开关页只显示在册项、子代理预设缺失换缺省预设、自动默认映射、周末配置等）| **保留**（均在 1.0.14 中） |
| 1.0.15 的兜底扩面（发消息入口、主对话残留、树根）| **退回**：预设失效且无子代理残留的旧对话恢复为「发消息报找不到预设」；主对话残留与树根恢复为「不做预设检查」 |
| 续跑失败日志、恢复提示工具面提示 | **退回**（恢复 1.0.14 行为：失败只进内存、恢复消息不带提示） |
| 状态数据文件 schema | 无变化（1.0.15 不碰任何状态文件） |

## 四、时限一览

| 动作 | 时限 | 逾期后果 |
|---|---|---|
| `npm unpublish dsh-api-master@1.0.15` | 发布后 **72 小时内** | 逾期只能 deprecate + dist-tag，版本号永久占用 |
| `npm dist-tag add … latest` | 无时限 | — |
| GitHub force-push `main` | 无时限 | — |
| 已部署环境装回 1.0.14 | 无时限（npm 上 1.0.14 一直在） | 不回退则该环境继续跑 1.0.15；回退后须核 `dsh.profile.bundles` 仍含 `dsh-api-master` |

## 五、已知边界

- 状态数据文件位于 `<DSH_HOME>/data/plugins/api-master/`，1.0.15 不读写任何新字段。
- 1.0.15 的改动在 `lib/adapter/active-comm.mjs`、`lib/index.js` 与对应测试/文档。已核过的宿主接口面不变：发消息入口包装只替换 `sessionController.agents.resolveAgent` 一个方法（cordis 代理 `set` 落到实例自有属性，`cordis\lib\index.js:151-158`），插件卸载即还原。
- 已被 1.0.15 换成缺省预设的会话，回滚到 1.0.14 后**保持缺省预设**（换预设是写进会话日志的事实，不随插件版本回退）；该预设恢复安装后也不会自动切回，需要时在会话日志按 `ROLLBACK_1.0.14.md` 三节的判定口径手工改回（或等宿主未来提供切换面）。
- 整包下架后 24 小时内同名包无法重新发布，非必要不执行整包 unpublish。
