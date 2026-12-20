# dsh-api-master 1.0.6 回滚预案

> **registry 现状**：`latest` 为 1.0.8；1.0.4–1.0.8 均已发布且全部带弃用标记 `This version has known issues. Please upgrade to the latest version.`。本档是 1.0.6 发布当时的历史回滚预案，现行回滚见 `ROLLBACK_1.0.9.md`。

## 适用

本档适用于 **1.0.6**（i18n 版：面板文案接入 DSH locale 机制）。回滚目标是 **1.0.4**——它在 registry 上仍存在，且是当时的上一个稳定版。**按 registry 现状**：1.0.4 现已带弃用标记（见文首），回滚装回前须先清除：`npm deprecate dsh-api-master@1.0.4 ""`。

> 与 `ROLLBACK_1.0.4.md` 的区别：那份是 1.0.4 **首发**场景的预案（当时 npm 上没有可指回的旧版本）。1.0.6 发布当时不同——**latest 可以直接指回 1.0.4**；registry 现状下 `latest` 已是 1.0.8，下文「把 latest 指回 1.0.4」仅作历史参考。

## 一、npm 面

```bash
# 1. 标记 1.0.6 已废弃（用户装到会看到提示）
npm deprecate dsh-api-master@1.0.6 "1.0.6 已撤回，请使用 1.0.4：npm i dsh-api-master@1.0.4"

# 2. 把 latest 指回 1.0.4
npm dist-tag add dsh-api-master@1.0.4 latest

# 3. （可选）发布 72 小时内可撤下 1.0.6 本体：
#    npm unpublish dsh-api-master@1.0.6
#    注意：Granular 绕 2FA 的 token 执行 unpublish 会被 npm 拒绝（403），
#    需在 npmjs.com 网页由包主操作。
```

**生效确认**（不要看 CLI 退出码，npm CLI 会把失败吞成 0）：

```bash
# 带时间戳绕过缓存。返回 JSON 的 dist-tags.latest 应为 "1.0.4"。
curl "https://registry.npmjs.org/dsh-api-master?t=$(date +%s)"
```

## 二、GitHub 面

```bash
# 在仓库目录
git push https://github.com/hrsong/dsh-api-master.git b4056651787868b5e15171ebc57dbe272071dea6:main --force
git tag -d v1.0.6 && git push https://github.com/hrsong/dsh-api-master.git :refs/tags/v1.0.6
```

**生效确认**：`git ls-remote --tags origin v1.0.6` 应无输出；`main` 指向 1.0.4 的提交 `b4056651787868b5e15171ebc57dbe272071dea6`（即 tag `v1.0.4`）。

## 三、生产部署面（web profile）

### 升级前备份（已在 1.0.6 实装时做）

`~/.dsh/backups/pre-1.0.6-<时间戳>/`：`package.json`、`cordis.patch.yml`、`pnpm-lock.yaml`、`dsh-api-master-1.0.4.tgz`。

### 回滚步骤

```powershell
# 0. 记下当前 profile 配置里 dsh.profile.bundles 的原文（稍后比对）
# 1. 停止运行中的 DSH web 实例
# 2. 从 profile 目录装回 1.0.4
cd <DSH_HOME>\profiles\web
pnpm add dsh-api-master@1.0.4
# 若使用本地缓存包，可改为：pnpm add file:<DSH_HOME>/installed/dsh-api-master-1.0.4.tgz
# 3. 【必做】核 dsh.profile.bundles 仍含 dsh-api-master —— pnpm 重装可能抹掉，
#    抹掉后面板整层消失。缺失则按第 0 步原文补回。
# 4. 重新启动 DSH web 实例
```

**生效确认**（页面级）：
- 浏览器打开 GUI，`__DSH_BOOT__.entries` 含 `dsh-api-master`
- DOM 有 `[data-dsh-api-master="entry"]`，入口文字「API 池」
- **面板文案回到纯中文**（1.0.4 无 i18n），设置→语言切 English 后 api-master 面板**不再**跟随（这是预期，不是故障）

### 回滚后的后果

| 项 | 状态 |
|---|---|
| 面板语言 | 固定中文，不随宿主语言切换 |
| 三档滑块 / 红绿灯 / 开关解耦 / 父链兜底 | **保留**（这些都是 1.0.4 已有的功能，1.0.6 只加了 i18n）|
| 服务端提示 | 中文（两版相同）|

## 四、时限一览

| 动作 | 时限 | 逾期后果 |
|---|---|---|
| `npm unpublish dsh-api-master@1.0.6` | 发布后 **72 小时内** | 逾期只能 deprecate + dist-tag，版本号永久占用 |
| `npm dist-tag add … latest` | 无时限 | — |
| GitHub force-push main | 无时限 | — |

## 五、1.0.6 已知边界

- 英文偏好已存盘时，页面重载首帧约 54ms 先出中文再切英文（宿主 locale 偏好异步收养，插件侧无法消除）。
- 只有 zh/en 字典，其余 6 种语言回退英文。
- 服务端错误信息（宿主设置同步失败、时段校验）仍为中文，英文界面下会中英混排。
- 进程日志行不随语言切换。
