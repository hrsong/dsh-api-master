# dsh-api-master 1.0.4 回滚预案

> **registry 现状**：`latest` 为 1.0.8；1.0.4–1.0.8 均已发布且全部带弃用标记 `This version has known issues. Please upgrade to the latest version.`。本档是 1.0.4 首发当时的历史回滚预案，现行回滚见 `ROLLBACK_1.0.9.md`。

## 适用

已发布 npm 1.0.4 后发现问题，需要撤回或降级。三面各自独立，可单面回滚。每面都带「怎么确认回滚生效」——命令退出码为 0 不等于生效。

## 一、npm 面

本包在此前的版本已下架；写本档时 npm 上没有可指回的旧版本，1.0.4 首发后的回退目标就是 1.0.4 自己。**按 registry 现状**：1.0.5–1.0.8 已在位且均带弃用标记（见文首），回退到其中任一版本前须先清除该版本的弃用标记（`npm deprecate dsh-api-master@<版本> ""`）。

| 动作 | 命令 | 时限 |
|---|---|---|
| 彻底撤下 1.0.4（回到 0 版本） | `npm unpublish dsh-api-master@1.0.4` | **发布后 72 小时内**，且无其它包依赖它 |
| 保留版本但标记废弃（安装时看到提示） | `npm deprecate dsh-api-master@1.0.4 "<原因>"` | 随时 |
| 超 72 小时的回退 | `npm deprecate` ＋ 发修复版 ＋ `npm dist-tag add dsh-api-master@<修复版> latest` | 超 72 小时只能走这条 |

**写本档时的前提**：不要把 `latest` 指向任何旧版本——当时旧版本已不在 registry，命令要么失败，要么把用户引到一个装上即崩的版本。**按 registry 现状**：旧版本（1.0.5–1.0.8）均在位但全部带弃用标记，指向它们前须先清除弃用标记。

**怎么确认生效**：直连 registry 查版本清单，不要看 CLI 退出码——`npm unpublish` 可能把「版本不存在（404）」吞成成功。

```bash
# 带时间戳绕过缓存。返回的 JSON 里 versions 不应再有 "1.0.4"；
# 若这是 registry 上唯一的版本，整个包撤下后该请求返回 404，同样算生效。
curl -s "https://registry.npmjs.org/dsh-api-master?t=$(date +%s)"
```

## 二、GitHub 面

| 动作 | 命令 | 可逆性 |
|---|---|---|
| 删 release tag | `git push origin --delete v1.0.4` | 可逆（重新打 tag） |
| 删 GitHub Release | 网页删除或 `gh release delete v1.0.4` | 可逆 |
| 强推回退 main | `git push --force origin main` | **不可逆**：已 clone 的人本地仍有；协作者需重新 clone |

推荐只删 tag/release，不 force-push——提交历史留着，回滚信息更清楚。

**怎么确认生效**：

```bash
git fetch origin --tags --prune --prune-tags
git ls-remote --tags origin v1.0.4      # 应无输出
git log -1 --oneline v1.0.4 2>/dev/null  # 应报错（本地 tag 也已删时）
```

若选择保留 tag 但回退分支，则核 tag 指向：`git rev-parse v1.0.4^{commit}` 应等于期望保留的那个提交。

## 三、生产部署面（web profile）

### 升级前必须做的备份（本版特有）

**1.0.4 把状态文件从安装包目录和用户主目录迁到了 `$DSH_HOME/data/plugins/api-master/`**（`DSH_HOME` 未设时即 `~/.dsh`）。其中有几类不会被自动迁移，升级前必须手动复制出来，否则 `pnpm add` 重建 `node_modules` 时会被删：

```powershell
# 1. 建新目录
New-Item -ItemType Directory "$env:USERPROFILE\.dsh\data\plugins\api-master" -Force

# 2. 复制旧台账（不删旧文件，保留回退余地）
Copy-Item "$env:USERPROFILE\.dsh\profiles\web\node_modules\dsh-api-master\state\evidence\api-master.jsonl" `
          "$env:USERPROFILE\.dsh\data\plugins\api-master\api-master.jsonl" -ErrorAction SilentlyContinue
Copy-Item "$env:USERPROFILE\.dsh\profiles\web\node_modules\dsh-api-master\state\evidence\model-switch-signal.jsonl" `
          "$env:USERPROFILE\.dsh\data\plugins\api-master\model-switch-signal.jsonl" -ErrorAction SilentlyContinue

# 3. 复制旧主目录状态（旧版写在这里，新版读 DSH_HOME，不自动搬）
Copy-Item "$env:USERPROFILE\.dsh_rule_hook_state.json" `
          "$env:USERPROFILE\.dsh\data\plugins\api-master\.dsh_rule_hook_state.json" -ErrorAction SilentlyContinue
Copy-Item "$env:USERPROFILE\.dsh_api_master_registry.json" `
          "$env:USERPROFILE\.dsh\data\plugins\api-master\.dsh_api_master_registry.json" -ErrorAction SilentlyContinue
Copy-Item "$env:USERPROFILE\.dsh_api_master_limits.json" `
          "$env:USERPROFILE\.dsh\data\plugins\api-master\.dsh_api_master_limits.json" -ErrorAction SilentlyContinue

# 4. 备份 profile 配置
$bak = "$env:USERPROFILE\.dsh\backups\pre-1.0.4-$(Get-Date -Format yyyyMMdd-HHmmss)"
New-Item -ItemType Directory $bak -Force
Copy-Item "$env:USERPROFILE\.dsh\profiles\web\package.json" $bak
Copy-Item "$env:USERPROFILE\.dsh\profiles\web\cordis.patch.yml" $bak
Copy-Item "$env:USERPROFILE\.dsh\profiles\web\pnpm-lock.yaml" $bak -ErrorAction SilentlyContinue

# 5. 记下升级前的 bundles 清单（回滚后要比对）
Select-String -Path "$env:USERPROFILE\.dsh\profiles\web\cordis.patch.yml" -Pattern "bundles" -Context 0,6 | Out-File "$bak\bundles-before.txt"
```

### 回滚步骤

```powershell
# 0. 回滚前核一次：profile 配置里 dsh.profile.bundles 含本插件条目（记下它的原文，稍后比对）
Select-String -Path "$env:USERPROFILE\.dsh\profiles\web\cordis.patch.yml" -Pattern "bundles" -Context 0,6

# 1. 停生产
Stop-Process -Id <DSH web 进程的 PID> -Force

# 2. 从 profile 目录装回旧版（文件留在 ~/.dsh/installed/）
cd "$env:USERPROFILE\.dsh\profiles\web"
pnpm add "$env:USERPROFILE\.dsh\installed\dsh-api-master-1.0.3.tgz"

# 3. 【必做】pnpm add 之后再核 dsh.profile.bundles —— pnpm 重装依赖时可能把这条抹掉，
#    抹掉后服务端钩子还在、但面板整层消失（界面入口按钮不见）。缺失则按第 0 步记下的原文补回。
Select-String -Path "$env:USERPROFILE\.dsh\profiles\web\cordis.patch.yml" -Pattern "bundles" -Context 0,6

# 4. 恢复 profile 配置（若升级时改过）
Copy-Item "<备份目录>\package.json" "$env:USERPROFILE\.dsh\profiles\web\package.json"
Copy-Item "<备份目录>\cordis.patch.yml" "$env:USERPROFILE\.dsh\profiles\web\cordis.patch.yml"

# 5. 重启
dsh web
```

**怎么确认生效（页面级，重启后必做）**：装回成功、进程起来都不算数，要在浏览器里核到插件的两层都在。用浏览器调试协议（CDP）对已打开的 DSH 页面执行：

```js
// ① 启动清单里有本插件（服务端层已加载）
Object.keys((window.__DSH_BOOT__?.entries ?? {})).includes('dsh-api-master')
   || JSON.stringify(window.__DSH_BOOT__?.entries ?? []).includes('dsh-api-master')   // 应为 true

// ② 界面上有本插件渲染出的元素（面板层已加载）：
//    对话输入框右侧应有「API 池」入口按钮
!!document.querySelector('[data-dsh-api-master="entry"]')                             // 应为 true
```

两条都为 `true` 才是回滚生效。只有 ① 为 `true` 说明 `dsh.profile.bundles` 丢了（回到第 3 步）；两条都为 `false` 说明包没装上或宿主没加载（看启动日志的 `failed to import` / `did not activate`）。

### 回滚后的状态文件

状态分两类，迁不迁不一样：

**A. 1.0.4 会自动迁移的三份（会话池 / 模型池 / 类型映射）——升级时不用手动迁，回滚后也不用迁回。**

| 状态 | 旧位置（用户主目录根） | 1.0.4 位置 |
|---|---|---|
| 会话池 | `~/.dsh_rule_api_master_pools.json` | `$DSH_HOME/data/plugins/api-master/api-master-pools.json` |
| 模型池 | `~/.dsh_rule_api_master_model_pools.json` | `$DSH_HOME/data/plugins/api-master/api-master-model-pools.json` |
| 类型映射 | `~/.dsh_rule_api_master_preset_task_map.json` | `$DSH_HOME/data/plugins/api-master/api-master-preset-task-map.json` |

1.0.4 首次用到这三份时，只要满足「`DSH_HOME` 未设置」且「新位置尚无同名文件」，就自动把旧文件**复制**过去（`lib/state-path.mjs:60-81`，调用点 `lib/index.js:245-258`）。因为是复制，旧文件一直在原位。

**唯一例外**：设置了 `DSH_HOME` 的实例不做这个自动迁移，它按全新安装处理（`lib/state-path.mjs:62-66`）。这种实例本来就没有旧位置的历史，无物可迁。

回滚到 1.0.3 后，它继续读旧位置（`~/.dsh_rule_api_master_*.json`），内容是升级那一刻的版本。**在 1.0.4 期间改过的池配置不会自动带回旧位置**；需要保留就手动复制回去并改回旧文件名（上表左列）。不需要保留则不动。

**B. 1.0.4 不自动迁移的五份（两份台账 ＋ 三份钩子状态）——升级前必须手动复制，见上文备份节。** 1.0.4 对这五份只读新位置（`lib/adapter/hook-core.mjs:447,467`、`lib/adapter/plugin-shell.mjs:160,172`），旧位置有文件它也不看。回滚后 1.0.3 读旧位置，旧文件因升级时是复制而非移动而仍在，直接可用；同理，1.0.4 期间新增的台账行留在新位置，不会自动合并回旧台账。

1.0.4 新增的存储键（`seatRoles`、`disabledWindowCache`、`silentNotices`）对 1.0.3 是**未知键**——1.0.3 读到会忽略，不报错。

## 四、时限一览

| 面 | 可完全撤回 | 只能标记 | 生效确认 |
|---|---|---|---|
| npm | 72 小时内 unpublish（回到 0 版本） | 超 72 小时只能 deprecate ＋ 修复版改 latest | 直连 registry 查版本清单，不看 CLI 退出码 |
| GitHub | 删 tag/release 随时 | force-push 不可逆 | `git ls-remote --tags origin v1.0.4` 无输出 |
| 生产 | 随时回装旧 tgz | — | `__DSH_BOOT__.entries` 含本插件 ＋ DOM 有 `[data-dsh-api-master="entry"]` |

## 五、1.0.4 已知边界（发布说明应提）

- 从更早的本地安装升级：旧版的 README 和加载声明有缺陷，升级会一并修正。
- 台账与钩子状态的迁移是**手动**的（见第三节 B 类）：不迁移不报错，只是丢失历史记录与自学习上限，并从空注册表重新开始。
- 自定义预设（如 `ptc`）首次进入逻辑池——若之前依赖它走默认池，升级后路由会变。
