# dsh-api-master 1.0.4 回滚预案

## 适用

已发布 npm 1.0.4 后发现问题，需要撤回或降级。三面各自独立，可单面回滚。

## 一、npm 面

| 动作 | 命令 | 时限 |
|---|---|---|
| 把 `latest` 指回 1.0.2 | `npm dist-tag add dsh-api-master@1.0.2 latest` | 随时 |
| 标记 1.0.4 废弃（用户安装时看到提示） | `npm deprecate dsh-api-master@1.0.4 "<原因>"` | 随时 |
| 彻底撤下 1.0.4 | `npm unpublish dsh-api-master@1.0.4` | **发布后 72 小时内**，且无其它包依赖它；超时只能 deprecate |

注意：`latest` 回退目标只有 1.0.2（1.0.3 从未发布到 npm）。1.0.2 有已知缺陷（安装即崩、无 dsh.bundle）——若必须回退 latest，应同时 deprecate 1.0.2 并指向修复版。

## 二、GitHub 面

| 动作 | 命令 | 可逆性 |
|---|---|---|
| 删 release tag | `git push origin --delete v1.0.4` | 可逆（重新打 tag） |
| 删 GitHub Release | 网页删除或 `gh release delete v1.0.4` | 可逆 |
| 强推回退 main | `git push --force origin main` | **不可逆**：已 clone 的人本地仍有；协作者需重新 clone |

推荐只删 tag/release，不 force-push——提交历史留着，回滚信息更清楚。

## 三、生产部署面（本机 web profile）

### 升级前必须做的备份（本版特有）

**1.0.4 把状态文件从安装包目录迁到了 `$DSH_HOME/data/plugins/api-master/`。** 升级前必须手动把旧台账复制出来，否则 `pnpm add` 重建 `node_modules` 时会被删：

```powershell
# 1. 建新目录
New-Item -ItemType Directory "$env:USERPROFILE\.dsh\data\plugins\api-master" -Force

# 2. 复制旧台账（不删旧文件，保留回退余地）
Copy-Item "$env:USERPROFILE\.dsh\profiles\web\node_modules\dsh-api-master\state\evidence\api-master.jsonl" `
          "$env:USERPROFILE\.dsh\data\plugins\api-master\api-master.jsonl" -ErrorAction SilentlyContinue
Copy-Item "$env:USERPROFILE\.dsh\profiles\web\node_modules\dsh-api-master\state\evidence\model-switch-signal.jsonl" `
          "$env:USERPROFILE\.dsh\data\plugins\api-master\model-switch-signal.jsonl" -ErrorAction SilentlyContinue

# 3. 复制旧主目录状态（旧版写在这里，新版读 DSH_HOME）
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
```

### 回滚步骤

```powershell
# 1. 停生产
Stop-Process -Id <3080 的 PID> -Force

# 2. 从 profile 目录装回旧版（文件留在 ~/.dsh/installed/）
cd "$env:USERPROFILE\.dsh\profiles\web"
pnpm add "$env:USERPROFILE\.dsh\installed\dsh-api-master-1.0.3.tgz"

# 3. 恢复 profile 配置（若升级时改过）
Copy-Item "<备份目录>\package.json" "$env:USERPROFILE\.dsh\profiles\web\package.json"
Copy-Item "<备份目录>\cordis.patch.yml" "$env:USERPROFILE\.dsh\profiles\web\cordis.patch.yml"

# 4. 重启
dsh web
```

### 回滚后的状态文件

1.0.4 新增的存储键（`seatRoles`、`disabledWindowCache`、`silentNotices`）对 1.0.3 是**未知键**——1.0.3 读到会忽略，不报错。所以状态文件不用回退。

1.0.4 迁到 DSH_HOME 的文件，1.0.3 读不到（它还读旧位置）——回滚后旧位置文件仍在（升级时是复制不是移动），1.0.3 继续用旧位置。

## 四、时限一览

| 面 | 可完全撤回 | 只能标记 |
|---|---|---|
| npm | 72 小时内 unpublish | 超 72 小时只能 deprecate + 改 latest |
| GitHub | 删 tag/release 随时 | force-push 不可逆 |
| 生产 | 随时回装旧 tgz | — |

## 五、1.0.4 已知边界（发布说明应提）

- 从 1.0.2 升级：1.0.2 的 README 和加载声明有缺陷，升级会一并修正。
- 台账迁移是**手动**的（见第三节）：不迁移不报错，只是丢失历史放弃记录。
- `ptc` 等自定义预设首次进入逻辑池——若之前依赖它走默认池，升级后路由会变。
