# dsh-api-master 1.0.11 回滚预案

## 适用

本档适用于 **1.0.11**（周末 / 默认双配置：可用性三档、禁用时段、API 级时段继承/独立均可按默认与周末两套分别配置；不启用时与 1.0.10 行为完全一致）。回滚目标是 **1.0.10**（tag `v1.0.10`，commit `e224fdc37b0a2bd34de2c20b4b56f8aaef9bf3eb`）——它在 npm registry 上存在、无弃用标记，回滚无需额外清除步骤。

## 一、npm 面

```bash
# 1. 标记 1.0.11 已废弃（用户装到会看到提示）
npm deprecate dsh-api-master@1.0.11 "1.0.11 已撤回，请使用 1.0.10：npm i dsh-api-master@1.0.10"

# 2. 把 latest 指回 1.0.10（1.0.10 无弃用标记，无需清除）
npm dist-tag add dsh-api-master@1.0.10 latest

# 3. （可选）发布 72 小时内可撤下 1.0.11 本体：
#    npm unpublish dsh-api-master@1.0.11
#    注意：Granular 绕 2FA 的 token 执行 unpublish 会被 npm 拒绝（403），
#    需在 npmjs.com 网页由包主操作。
```

**生效确认**（不要看 CLI 退出码，npm CLI 会把部分失败吞成 0）：

```bash
# 带时间戳绕过缓存。返回 JSON 的 dist-tags.latest 应为 "1.0.10"。
curl "https://registry.npmjs.org/dsh-api-master?t=$(date +%s)"
```

## 二、GitHub 面

> 远端仓库为公开仓库 `git@github.com:hrsong/dsh-api-master.git`（`origin`）。发布 1.0.11 后，远端 `main` 与 tag `v1.0.11` 指向 1.0.11 的单提交发布提交（orphan，无历史）。
> 回滚目标 1.0.10 的发布提交 `e224fdc37b0a2bd34de2c20b4b56f8aaef9bf3eb` 在远端 tag `v1.0.10` 上；本地仓库需先 `git fetch origin tag v1.0.10` 取回该对象（本地可能尚未包含），远端 `main` 为单提交历史——远端回退需强推该提交。

```bash
# 在仓库目录（origin 指向 git@github.com:hrsong/dsh-api-master.git）
git fetch origin tag v1.0.10            # 先取回回滚目标对象（本地缺失时必做）
git push origin e224fdc37b0a2bd34de2c20b4b56f8aaef9bf3eb:main --force
git tag -d v1.0.11 && git push origin :refs/tags/v1.0.11
# 需要时重推 v1.0.10 tag：git push origin refs/tags/v1.0.10
```

**生效确认**：`git ls-remote --tags origin v1.0.11` 应无输出；`git ls-remote origin main` 指向 `e224fdc37b0a2bd34de2c20b4b56f8aaef9bf3eb`（1.0.10 发布提交，即远端 tag `v1.0.10`）。

## 三、生产部署面（web profile）

### 升级前备份

`<DSH_HOME>/backups/pre-1.0.11-<时间戳>/`：`package.json`、`cordis.patch.yml`、`pnpm-lock.yaml`、`dsh-api-master-1.0.10.tgz`（若留有本地包）。

### 回滚步骤

```powershell
# 0. 记下当前 profile 配置里 dsh.profile.bundles 的原文（稍后比对）
# 1. 停止运行中的 DSH web 实例
# 2. 从 profile 目录装回 1.0.10
cd <DSH_HOME>\profiles\web
pnpm add dsh-api-master@1.0.10
# 若使用本地备份包，可改为：pnpm add file:<path>/dsh-api-master-1.0.10.tgz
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
| 1.0.10 的功能（面板、路由、i18n、三档滑块、红绿灯、重启续跑、自动切换、首次打开默认全勾）| **保留**（均在 1.0.10 中） |
| 周末 / 默认双配置（1.0.11 新增）| **退回**：回滚至 1.0.10 后不再有「启用周末配置」勾选与「默认配置 / 周末配置」页签；模型池数据文件里已保存的 `weekend` 键对 1.0.10 不生效（加载时保留、在 1.0.10 下保存一次后丢弃），周末配置不生效、默认配置照常生效 |
| 状态数据文件 schema | **向后兼容**：1.0.11 只是在既有 `apiSwitches[i]` 上加了可选 `weekend` 键（及其子键 availability / inherit / disabledWindows）；1.0.10 加载时保留未知键，但在 1.0.10 下保存一次后丢弃；回滚无需迁移数据，已配置的周末设置在 1.0.10 下首次保存后丢失（再升级回来不保留） |

## 四、时限一览

| 动作 | 时限 | 逾期后果 |
|---|---|---|
| `npm unpublish dsh-api-master@1.0.11` | 发布后 **72 小时内** | 逾期只能 deprecate + dist-tag，版本号永久占用 |
| `npm dist-tag add … latest` | 无时限 | — |
| GitHub force-push `main` | 无时限 | — |

## 五、已知边界

- 状态数据文件位于 `<DSH_HOME>/data/plugins/api-master/`。1.0.11 未改其它 schema（会话池、preset 映射、停用标志不变）。
- 1.0.11 的改动集中在 `lib/weekend.mjs`（新增）、`lib/model-pool.mjs`（校验/归一 weekend）、`lib/adapter/api-pool.mjs`（判定选套）、`lib/client.js`（面板与 payload）。
- 发布 tarball（sha1 `b25c402e1e841836e378454009ed5e4872136f89`）与 GitHub 树逐位相同的**唯一前提**是仓库里 4 个文件保留 CRLF 行尾（`lib/adapter/active-comm.mjs`、`lib/adapter/hook-core.mjs`、`lib/client.js`、`lib/model-pool.mjs`）；干净检出后直接 `npm pack` 得 `b9403c86…`，把这 4 个文件转回 CRLF 再 pack 才得 `b25c402e…`。功能与校验不受影响；核对 sha1 时按此口径。
- 整包下架后 24 小时内同名包无法重新发布，非必要不执行整包 unpublish。
