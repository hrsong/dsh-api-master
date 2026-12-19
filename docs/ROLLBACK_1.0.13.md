# dsh-api-master 1.0.13 回滚预案

## 适用

本档适用于 **1.0.13**（「API 总开关」页 UI 改版：每个模型行两个独立勾选「独立可用性 / 独立时段」，三档滑块把手随档位变色，去掉行内 API 计数）。回滚目标是 **1.0.11**（tag `v1.0.11`，commit `2b6e1e98a4c4fc605645f8f0a5faf6442919b483`）——它在 npm registry 上存在、无弃用标记，回滚无需额外清除步骤。

## 一、npm 面

```bash
# 1. 标记 1.0.13 已废弃（用户装到会看到提示）
npm deprecate dsh-api-master@1.0.13 "1.0.13 已撤回，请使用 1.0.11：npm i dsh-api-master@1.0.11"

# 2. 把 latest 指回 1.0.11（1.0.11 无弃用标记，无需清除）
npm dist-tag add dsh-api-master@1.0.11 latest

# 3. （可选）发布 72 小时内可撤下 1.0.13 本体：
#    npm unpublish dsh-api-master@1.0.13
#    注意：Granular 绕 2FA 的 token 执行 unpublish 会被 npm 拒绝（403），
#    需在 npmjs.com 网页由包主操作。
```

**生效确认**（不要看 CLI 退出码，npm CLI 会把部分失败吞成 0）：

```bash
# 带时间戳绕过缓存。返回 JSON 的 dist-tags.latest 应为 "1.0.11"。
# bash / Git Bash：
curl "https://registry.npmjs.org/dsh-api-master?t=$(date +%s)"
# PowerShell（上面那行是 bash 写法，在 PowerShell 里照抄会报 Get-Date 参数错）：
curl.exe "https://registry.npmjs.org/dsh-api-master?t=$([DateTimeOffset]::UtcNow.ToUnixTimeSeconds())"
```

## 二、GitHub 面

> 远端仓库为公开仓库 `git@github.com:hrsong/dsh-api-master.git`（`origin`）。发布 1.0.13 后，远端 `main` 与 tag `v1.0.13` 指向 1.0.13 的单提交发布提交（orphan，无历史）。
> 回滚目标 1.0.11 的发布提交 `2b6e1e98a4c4fc605645f8f0a5faf6442919b483` 是一个单提交（无父）。**仓库经过重建的情况下（新仓只有 `main` 与 `v1.0.13`），远端没有 `v1.0.11` 这个 tag，旧提交 `2b6e1e98…` 在新仓不可达（API 404）**——回滚时才从本地保留的对象补推：先 `git cat-file -t 2b6e1e98…` 确认本地有对象（应为 commit），推到新仓的 `refs/tags/v1.0.11`，再强推 `main`。

```bash
# 在仓库目录（origin 指向 git@github.com:hrsong/dsh-api-master.git）
# 0. 先确认本地有回滚目标对象；没有则换一台留有该对象的机器，或跳过此面（npm 面回滚不受影响）
git cat-file -t 2b6e1e98a4c4fc605645f8f0a5faf6442919b483   # 期望输出 commit
# 1. 远端缺 v1.0.11 tag 时先补推（本地有对象 → 远端可恢复）
git push origin 2b6e1e98a4c4fc605645f8f0a5faf6442919b483:refs/tags/v1.0.11
# 2. 强推 main 回 1.0.11 的发布提交
git push origin 2b6e1e98a4c4fc605645f8f0a5faf6442919b483:main --force
# 3. 删远端 v1.0.13 标签
git push origin :refs/tags/v1.0.13
git tag -d v1.0.13                    # 可选：删本地标签，本地没有时会报错，可忽略
```

**生效确认**：`git ls-remote --tags origin v1.0.13` 应无输出；`git ls-remote origin main` 指向 `2b6e1e98a4c4fc605645f8f0a5faf6442919b483`（1.0.11 发布提交）；`git ls-remote --tags origin v1.0.11` 指向同一提交。

## 三、生产部署面（web profile）

### 升级前备份

`<DSH_HOME>/backups/pre-1.0.13-<时间戳>/`：`package.json`、`cordis.patch.yml`、`pnpm-lock.yaml`、`dsh-api-master-1.0.11.tgz`（若留有本地包）。

### 回滚步骤

```powershell
# 0. 记下当前 profile 配置里 dsh.profile.bundles 的原文（稍后比对）
# 1. 停止运行中的 DSH web 实例
# 2. 从 profile 目录装回 1.0.11
cd <DSH_HOME>\profiles\web
# 【必做】先确认进对了目录：这里的 package.json 必须已含 dsh-api-master。
# 进错目录时 pnpm 不会报错，仍显示成功，并在当前目录新建一份 package.json。
if (-not ((Test-Path package.json) -and (Select-String -Path package.json -Pattern 'dsh-api-master' -Quiet))) { throw "目录不对：这里的 package.json 里没有 dsh-api-master" }
pnpm add dsh-api-master@1.0.11
# 核对：输出里应有 "- 1.0.13 + 1.0.11"，且 node_modules\dsh-api-master\package.json 的 version 为 1.0.11
# 若使用本地备份包，可改为：pnpm add file:<path>/dsh-api-master-1.0.11.tgz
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
| 1.0.11 的功能（周末/默认双配置、面板、路由、i18n、三档滑块、红绿灯、重启续跑、自动切换）| **保留**（均在 1.0.11 中） |
| 1.0.13 的 UI 改版（两个独立勾选、把手变色、去计数）| **退回**：回滚至 1.0.11 后恢复 1.0.11 的面板形态（单个「时段」继承/独立勾选框、滑块无位置色、行内显示 API 计数） |
| 状态数据文件 schema | **向后兼容但非无损**：1.0.13 在 `apis` 条目上新增两个可选布尔标记 `availIndependent`（可用性是否独立）与 `windowsInherited`（时段是否继承服务商）；1.0.11 读入时忽略未知键并按旧规则推断（有 `disabledWindows` 即视为独立时段、`inherit:false` 即视为独立可用性）。因此 1.0.11 打开 1.0.13 数据不会报错，但「取消『独立时段』但保留的时段」在 1.0.11 下会被当作生效时段，「只保留可用性跟随服务商条目」在 1.0.11 下会被当作独立可用性 |
| 1.0.13 的代理类型改动（名单读系统、去掉内置映射、类型标签同步、查无预设兜底逻辑型）| **退回**：1.0.11 恢复代码内置的 15 条专家团角色映射与 13 条预填映射（读取侧与用户数据合并），1.0.13 期间在面板里设过的映射存在同一个映射文件里，1.0.11 照常读取——回滚不会丢用户设置。1.0.11 的类型标签回到 15 秒刷新、且只认会话创建时的预设；预设查无的子代理回到按普通处理 |

## 四、时限一览

| 动作 | 时限 | 逾期后果 |
|---|---|---|
| `npm unpublish dsh-api-master@1.0.13` | 发布后 **72 小时内** | 逾期只能 deprecate + dist-tag，版本号永久占用 |
| `npm dist-tag add … latest` | 无时限 | — |
| GitHub force-push `main` | 无时限 | — |
| 已部署环境装回 1.0.11（第三节步骤 0–4） | 无时限（npm 上 1.0.11 一直在） | 不回退则该环境继续跑 1.0.13；回退后须核 `dsh.profile.bundles` 仍含 `dsh-api-master` |

## 五、已知边界

- 状态数据文件位于 `<DSH_HOME>/data/plugins/api-master/`。1.0.13 新增两个可选键（`apis[].availIndependent`、`apis[].windowsInherited`），会话池、preset 映射、停用标志不变；旧数据（无这两个键）按旧规则推断，零漂移。回滚到 1.0.11 后，1.0.13 期间保存的「取消独立时段但保留时段」条目会被 1.0.11 按旧规则当作独立时段生效，需要时在 1.0.11 面板里手动改回。
- 1.0.13 的改动在 `lib/client.js`（面板 UI）、`lib/model-pool.mjs`（校验与归一新增两个可选布尔标记；移除内置映射表）、`lib/adapter/api-pool.mjs`（判定读显式标记，缺标记沿用旧推断）、`lib/adapter/hook-core.mjs`（会话当前预设读取、预设变更即时重算）、`lib/adapter/plugin-shell.mjs`（预设变更监听）、`lib/index.js`（候选名单透传元数据）、`lib/locales/{zh,en}.mjs`（文案键）及对应测试与文档。
- 整包下架后 24 小时内同名包无法重新发布，非必要不执行整包 unpublish。
