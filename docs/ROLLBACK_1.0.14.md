# dsh-api-master 1.0.14 回滚预案

## 适用

本档适用于 **1.0.14**（启动点火扫描日志修复：只有原进程已退出留下的待恢复残留才计数并打印「扫描到 N 条残留」；正在运行的记录单独显示为「在飞 M 条跳过」，无残留时这一拍不打印）。回滚目标是 **1.0.13**（tag `v1.0.13`，commit `a28ca817a0ebb4002fe529536dfa78a657b54d27`）——它在 npm registry 上存在、无弃用标记，回滚无需额外清除步骤。

本版改动只在 `lib/adapter/active-comm.mjs`（`kickRecoveredSessions` 的日志与计数）与对应测试，无状态文件 schema 变化、无面板 UI 变化、无路由变化。

## 一、npm 面

```bash
# 1. 标记 1.0.14 已废弃（用户装到会看到提示）
npm deprecate dsh-api-master@1.0.14 "1.0.14 已撤回，请使用 1.0.13：npm i dsh-api-master@1.0.13"

# 2. 把 latest 指回 1.0.13（1.0.13 无弃用标记，无需清除）
npm dist-tag add dsh-api-master@1.0.13 latest

# 3. （可选）发布 72 小时内可撤下 1.0.14 本体：
#    npm unpublish dsh-api-master@1.0.14
#    注意：Granular 绕 2FA 的 token 执行 unpublish 会被 npm 拒绝（403），
#    需在 npmjs.com 网页由包主操作。
```

**生效确认**（不要看 CLI 退出码，npm CLI 会把部分失败吞成 0）：

```bash
# 带时间戳绕过缓存。返回 JSON 的 dist-tags.latest 应为 "1.0.13"。
# PowerShell：
curl.exe "https://registry.npmjs.org/dsh-api-master?t=$([DateTimeOffset]::UtcNow.ToUnixTimeSeconds())"
```

## 二、GitHub 面

> 远端仓库为公开仓库 `git@github.com:hrsong/dsh-api-master.git`（`origin`）。发布 1.0.14 后，远端 `main` 与 tag `v1.0.14` 指向 1.0.14 的发布提交（父提交为 1.0.13 的发布提交 `a28ca817a0ebb4002fe529536dfa78a657b54d27`）；`v1.0.13` 标签仍指向该提交（本版发布不复建仓库）。

```bash
# 在仓库目录（origin 指向 git@github.com:hrsong/dsh-api-master.git）
# 1. 确认本地有回滚目标对象（应为 commit）
git cat-file -t a28ca817a0ebb4002fe529536dfa78a657b54d27
# 2. 强推 main 回 1.0.13 的发布提交
git push origin a28ca817a0ebb4002fe529536dfa78a657b54d27:main --force
# 3. 删远端 v1.0.14 标签
git push origin :refs/tags/v1.0.14
git tag -d v1.0.14                    # 可选：删本地标签，本地没有时会报错，可忽略
```

**生效确认**：`git ls-remote --tags origin v1.0.14` 应无输出；`git ls-remote origin main` 指向 `a28ca817a0ebb4002fe529536dfa78a657b54d27`；`git ls-remote --tags origin v1.0.13` 指向同一提交。

## 三、生产部署面（web profile）

### 升级前备份

`<DSH_HOME>/backups/pre-1.0.14-<时间戳>/`：`package.json`、`cordis.patch.yml`、`pnpm-lock.yaml`。

### 回滚步骤

```powershell
# 0. 记下当前 profile 配置里 dsh.profile.bundles 的原文（稍后比对）
# 1. 停止运行中的 DSH web 实例
# 2. 从 profile 目录装回 1.0.13
cd <DSH_HOME>\profiles\web
# 【必做】先确认进对了目录：这里的 package.json 必须已含 dsh-api-master。
# 进错目录时 pnpm 不会报错，仍显示成功，并在当前目录新建一份 package.json。
if (-not ((Test-Path package.json) -and (Select-String -Path package.json -Pattern 'dsh-api-master' -Quiet))) { throw "目录不对：这里的 package.json 里没有 dsh-api-master" }
pnpm add dsh-api-master@1.0.13
# 核对：输出里应有 "- 1.0.14 + 1.0.13"，且 node_modules\dsh-api-master\package.json 的 version 为 1.0.13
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
| 1.0.13 的功能（总开关页只显示系统模型库在册项、子代理预设缺失/损坏换缺省预设、自动默认映射、类型标签跟随预设、周末配置等）| **保留**（均在 1.0.13 中） |
| 1.0.14 的日志修复（只有真残留才打印扫描行；在飞单列）| **退回**：回滚至 1.0.13 后，宿主控制台恢复每 30 秒一行「扫描到 N 条残留」（N 含在飞记录）——纯日志显示，不影响点火与恢复行为 |
| 状态数据文件 schema | 无变化（1.0.14 不碰任何状态文件） |

## 四、时限一览

| 动作 | 时限 | 逾期后果 |
|---|---|---|
| `npm unpublish dsh-api-master@1.0.14` | 发布后 **72 小时内** | 逾期只能 deprecate + dist-tag，版本号永久占用 |
| `npm dist-tag add … latest` | 无时限 | — |
| GitHub force-push `main` | 无时限 | — |
| 已部署环境装回 1.0.13（第三节步骤 0–4） | 无时限（npm 上 1.0.13 一直在） | 不回退则该环境继续跑 1.0.14；回退后须核 `dsh.profile.bundles` 仍含 `dsh-api-master` |

## 五、已知边界

- 状态数据文件位于 `<DSH_HOME>/data/plugins/api-master/`，1.0.14 不读写任何新字段。
- 1.0.14 的改动在 `lib/adapter/active-comm.mjs`（`kickRecoveredSessions` 扫描计数与日志）与 `tests/adapter/active-comm.test.mjs`。语义未变：活进程（在飞）记录照旧跳过，不点火、不删、不改。
- 整包下架后 24 小时内同名包无法重新发布，非必要不执行整包 unpublish。
