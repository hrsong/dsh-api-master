# DEPLOYMENT — api-master 部署运维

> 台账源：`<internal-doc>`（三轮实装全记录）、`FREEZE_PROTECT.md`、
> `GATE0_APIMASTER_A775A68.md`；入口源码 `dev/deploy-gate/bin/deploy.mjs`。以下路径均实测过。

## 1. 总则：现役/开发分离与四闸

现役＝`~/.dsh/installed/` 冻结副本＋`~/.dsh/profiles/web/`；开发＝`.worktrees/api-master-cc`（改动只在此，测试只对
开发副本）。部署是独立动作，顺序＝**闸零（行为级证据档）→ 闸一（建冻结副本）→ 闸二（经 D05 入口改依赖）→
闸三（重启＋真实请求冒烟）→ 闸四（a–h 核验）**，任一闸失败即回滚（<修订号>/<修订号>/<修订号>；2026-11-22 决定 D11）。

## 2. 冻结副本机制（FREEZE_PROTECT）

- 目标目录 `~/.dsh/installed/<plugin>-<短哈希>`（如 `api-master-c98bf0b`），字节级复制（pwsh
  `ReadAllBytes/WriteAllBytes` 断硬链接），排除 `.git/node_modules/reports/tests`；`lib/client.js` 目标哈希必须等于
  源哈希（APIMASTER_DEPLOY.md 闸一）。
- 三重保护（FREEZE_PROTECT.md §2）：文件 `IsReadOnly`＋目录 `attrib +R`＋目录根拒绝写 ACL
  `icacls /deny <user>:(OI)(CI)(WD,AD,DE,DC,WDAC,WO)`；写/新建探针均须 DENIED 才算 PASS。
- 冻结脚本防覆盖：目标已存在即 `REFUSE` 退出 3（freeze-plugins.ps1:80-105），改用新短哈希目录名。
- 临时撤权：按 `FREEZE_MANIFEST.json` `icacls /remove:d`＋`attrib -R`（FREEZE_PROTECT §5），撤权是临时动作，
  做完必须复保；禁止原地改旧目录，更新＝新哈希新目录。

## 3. D05 部署入口三步（`dev/deploy-gate/bin/deploy.mjs`）

revisions 部署登记行仅本入口可写（形态 A 写权隔离，deploy.mjs:4-6）。**`<ENTRY_TOKEN>` 由入口执行者自铸
（`randomBytes(32).hex`），不是用户持有的秘密**——第一轮实装曾因此误解被阻塞，第二轮纠正（APIMASTER_DEPLOY.md
第二轮引言；deploy.mjs:18-21）。

| 步 | 命令 | 要点 |
| --- | --- | --- |
| 登记 | `$env:<ENTRY_TOKEN>=<自铸>`；`deploy.mjs --register "<json>"` | 登记行只存 `sha256(token)`（原始通证不落台账，防重放，deploy.mjs:45-52） |
| 回查 | `deploy.mjs --verify <evidenceDoc.json>` | 判定①-④；判定①（实锚三要素）可走豁免通道：`$env:DEPLOY_J1_WAIVER_DOC=<闸零证据档>`，以「人工核验替代」放行——先例 cuthot-20261130 / autoresume-20261201 / apimaster-20261202（设计决定「批豁免走 gate」；deploy.mjs:55-58），豁免留痕写回 evidenceDoc＋部署台账行，写不进＝整体拒（fail-closed） |
| 部署 | `deploy.mjs --deploy <evidenceDoc.json>` | 过判定后入口**自铸**短时通证（marker {token,pid,expires=+15min}，用后即焚）；逐文件 备份→原子替换→哈希复核→登记 deploy-done→闸三冒烟→失败自动回滚（deploy.mjs:12-14） |

退出码：0 成功／1 参数异常／2 判定未过／3 冒烟未过（已回滚）。闸三冒烟默认 equivalent 模式（spawn 新进程加载
部署后副本，<修订号> 口径）；live-host 需 `D05_LIVE_SMOKE_APPROVED=1`（设计决定后由 维护者 设置）。

## 4. 杀开关与紧急停用（热加载型生产插件必带）

- 生产标志文件：`$DSH_HOME/data/plugins/api-master/api-master.disabled`（`DSH_HOME` 未设时即
  `~/.dsh/data/plugins/api-master/api-master.disabled`；可经 config `disableMarkerPath` 指定。2026-12-08 起缺省
  随 `DSH_HOME`、与状态文件同目录，旧位置 `~/.dsh/api-master.disabled` 不再是缺省也不被继承/回落）——**标志存在即
  钩子直通原生流，零副作用，无需重启；端点数据方法照常 200（2026-12-03 设计决定移除「命中即 403」）**
  （`lib/index.js:1020-1035`；端点停用态照常 200 见 `tests/api.test.mjs:550`，钩子直通见 `tests/adapter/hook-core.test.mjs:2368-2382`）。
- 环境变量 `API_MASTER_DISABLE=1` 同效；钩子入口另认旧名 `LLM_PRE_SEND_DISABLE`（env，兼容一版）；
  旧标志文件 `~/.dsh_llm_pre_send_disable` 的回落已删（2026-12-08，不继承旧位置）
  （`hook-core.mjs:2321-2334`）；外部总闸 `hooksKillswitch.isDisabled('api-master')`（`plugin-shell.mjs:280-293`）。
- 紧急例外仅限停用开关与回滚两项（设计决定（2026-11-22）），其余改动一律走四闸。

## 5. 回滚

四件配置各留 `.bak-<日期>-apimaster[-<hash>]`（package.json / cordis.patch.yml / package-lock.json / pnpm-lock.yaml）：
恢复 `.bak` → `pnpm install` → 重启 3080 → 核验 llm-pre-send 回来；冻结目录保留不删。D05 `--deploy` 冒烟失败
自动回滚（N3 哈希绑定）并写 `deploy-rollback` 台账行。回滚日志命名 `apimaster-rollback-<hash>.log`
（APIMASTER_DEPLOY.md 闸二 2.1、回滚预案节）。

## 6. 旧登记表迁移（dsh_llm_pre_send_* → api-master 名）

- 旧默认 `~/.dsh_llm_pre_send_registry.json` / `~/.dsh_llm_pre_send_limits.json` → 新默认
  `~/.dsh_api_master_registry.json` / `~/.dsh_api_master_limits.json`（`hook-core.mjs:427-429`）。
- 插件侧发现旧名而新名不存在只打 WARN、不自动搬文件（`hook-core.mjs:430-437`）；迁移由部署方做。
- 第三轮实测（APIMASTER_DEPLOY.md 迁移节）：GATE2 已以 copy 形态迁移、新旧 SHA256 逐一相同、旧件原位留存；
  代码每请求现读（`loadRegistry`/`getLimits` 无缓存，`hook-core.mjs:1258-1259,1492`）→ **运行中落新名即生效，
  无需重启**；registry 实盘 19 条（含 3 条测试残条），任务书「18 项」与实盘差异如实入档。

## 7. 生产实例备忘（3080）

- 进程：3080＝生产 web profile（`~/.dsh/profiles/web`），托管前台拉起（`cmd.exe /c dsh web`）；插件安装形态
  `@local/api-master@file:../../installed/api-master-<hash>`（pnpm `file:` 硬链接到冻结目录，与开发目录零硬链接，
  APIMASTER_DEPLOY 闸二 2.4）。web token 机制：每进程新生成仅打印 stdout（Temp 档 `dsh-web-official*-*.out.log`），
  鉴权＝launch-token 换签名 cookie，Bearer 直带 401（第三轮 token 节）。
- **双重拦截疑问与实测结论**：宿主 `@deepseek-ai/dsh-llm` 注入点存在硬编码绝对路径加载桌面 dev 单文件
  `plugin/llm-pre-send/index.mjs`（`dsh-llm/lib/index.js:2423`，mtime 缓存旁路动态 import）——api-master 并入后
  是否与之双钩并存？**实测结论＝未拦截**：部署后冒烟前后，桌面单文件台账
  `plugin/llm-pre-send/state/evidence/llm-pre-send.jsonl` 均不存在（目录无 state 子目录），且 profiles/web 全扫
  llm-pre-send 在役残留=0（仅 .bak 与注释）→ 3080 无双钩并存（APIMASTER_DEPLOY 第三轮 h/f 项）。
- **宿主 isMarked 机制解释**：注入点仅当 `!isMarked(options)` 才调钩子 `intercept`（`dsh-llm/lib/index.js:2321`、
  `:2473-2474`）；isMarked 是 WeakSet **对象级**标记（`hook-core.mjs:396-398`），只挡「同一请求对象」的重复拦截——
  宿主重跑/重建请求是**新对象**，会再次进入拦截。因此「台账零新增」是「该路径未发生拦截」的行为级判据
  （队内直透成功本就不落台账，台账只在 round/aborted 等事件落行）。
- 状态文件落点：钩子观察记忆 `~/.dsh_rule_hook_state.json`；预配目录 `~/.dsh/data/plugins/api-master/`
  （model-pools/preset-task-map 两件预配与 3081 逐字节一致后复制）。
