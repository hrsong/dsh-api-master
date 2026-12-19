# dsh-api-master 1.0.10 回滚预案

## 适用

本档适用于 **1.0.10**（「一打开就能用」：首次打开模型池设置时，逻辑型 / 普通 / 多模态三个任务池里宿主当前可用的 API 默认全部勾选；服务端路由语义未变）。回滚目标是 **1.0.9**（commit `1e264d1976a2b0d83fad2c76ac4467f054d4564e`，即当前 npm `latest`）——它在 npm registry 上存在、无弃用标记，回滚无需额外清除步骤。

## 一、npm 面

```bash
# 1. 标记 1.0.10 已废弃（用户装到会看到提示）
npm deprecate dsh-api-master@1.0.10 "1.0.10 已撤回，请使用 1.0.9：npm i dsh-api-master@1.0.9"

# 2. 把 latest 指回 1.0.9（1.0.9 无弃用标记，无需清除）
npm dist-tag add dsh-api-master@1.0.9 latest

# 3. （可选）发布 72 小时内可撤下 1.0.10 本体：
#    npm unpublish dsh-api-master@1.0.10
#    注意：Granular 绕 2FA 的 token 执行 unpublish 会被 npm 拒绝（403），
#    需在 npmjs.com 网页由包主操作。
```

**生效确认**（不要看 CLI 退出码，npm CLI 会把部分失败吞成 0）：

```bash
# 带时间戳绕过缓存。返回 JSON 的 dist-tags.latest 应为 "1.0.9"。
curl "https://registry.npmjs.org/dsh-api-master?t=$(date +%s)"
```

## 二、GitHub 面

> 远端仓库为公开仓库 `git@github.com:hrsong/dsh-api-master.git`（`origin`）。发布 1.0.10 后，远端 `main` 与 tag `v1.0.10` 指向 1.0.10 的单提交发布提交（orphan，无历史）；旧分支与旧 tag 不在远端。
> 回滚目标 1.0.9 的发布提交 `1e264d1976a2b0d83fad2c76ac4467f054d4564e` 在本地 `tag v1.0.9` 可达；远端 `main` 为单提交历史——远端回退需强推该提交。

```bash
# 在仓库目录（origin 指向 git@github.com:hrsong/dsh-api-master.git）
git push origin 1e264d1976a2b0d83fad2c76ac4467f054d4564e:main --force
git tag -d v1.0.10 && git push origin :refs/tags/v1.0.10
# 需要时重推 v1.0.9 tag：git push origin refs/tags/v1.0.9
```

**生效确认**：`git ls-remote --tags origin v1.0.10` 应无输出；`git ls-remote origin main` 指向 `1e264d1976a2b0d83fad2c76ac4467f054d4564e`（1.0.9 发布提交；本地 tag `v1.0.9` 同指）。

## 三、生产部署面（web profile）

### 升级前备份

`<DSH_HOME>/backups/pre-1.0.10-<时间戳>/`：`package.json`、`cordis.patch.yml`、`pnpm-lock.yaml`、`dsh-api-master-1.0.9.tgz`（若留有本地包）。

### 回滚步骤

```powershell
# 0. 记下当前 profile 配置里 dsh.profile.bundles 的原文（稍后比对）
# 1. 停止运行中的 DSH web 实例
# 2. 从 profile 目录装回 1.0.9
cd <DSH_HOME>\profiles\web
pnpm add dsh-api-master@1.0.9
# 若使用本地备份包，可改为：pnpm add file:<path>/dsh-api-master-1.0.9.tgz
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
| 1.0.9 的功能（面板、路由、i18n、三档滑块、红绿灯、重启续跑、自动切换）| **保留**（均在 1.0.9 中） |
| 首次打开默认全勾 | **退回**：回滚至 1.0.9 后，首次打开模型池设置时逻辑型 / 多模态两池为「未勾选」（0/N），普通池按宿主允许清单显示（清单可读时其中模型已勾选、其余未勾），通常需手动勾选；空池语义仍是不限制（走宿主兜底），功能可用 |
| 状态数据文件 schema | **无变化**：1.0.10 未改任何状态 schema、未改服务端路由文件（`git diff 1e264d19 54cd0c5 -- lib/adapter lib/model-pool.mjs lib/pool.mjs lib/index.js` 0 行），回滚无需迁移数据 |

## 四、时限一览

| 动作 | 时限 | 逾期后果 |
|---|---|---|
| `npm unpublish dsh-api-master@1.0.10` | 发布后 **72 小时内** | 逾期只能 deprecate + dist-tag，版本号永久占用 |
| `npm dist-tag add … latest` | 无时限 | — |
| GitHub force-push `main` | 无时限 | — |

## 五、已知边界

- 状态数据文件位于 `<DSH_HOME>/data/plugins/api-master/`，1.0.10 与 1.0.9 的持久化 schema 完全一致，回滚无需迁移数据文件。
- 1.0.10 只在 `lib/client.js` 改展示默认（`expandPoolList` 的 `defaultEnabled` 参、`initModelPoolState` 的 `firstOpen` 判据），服务端行为零变化；回滚后已保存的池数据原样可读。
- 整包下架后 24 小时内同名包无法重新发布，非必要不执行整包 unpublish。
