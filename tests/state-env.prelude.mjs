/**
 * tests/state-env.prelude.mjs — 测试态状态文件路径隔离（副作用模块，必须排在所有会加载
 * hook-core / lib/index.js 的 import 之前）。
 *
 * 为什么必须是单独的模块：ESM 静态 import 先于导入它的模块体求值——写在测试文件正文里的
 * `process.env.API_MASTER_STATE_FILE = …` 来不及；lib/adapter/hook-core.mjs 的 STATE_FILE /
 * REGISTRY_FILE / LIMITS_FILE 与 lib/index.js 的 DEFAULT_DISABLE_MARKER 都在模块加载期按 env 求值。
 * 若不隔离：进程里 shell 继承的 DSH_HOME（真实 ~/.dsh）会让 queuePlanOf 的 lead 身份分支
 * （writeMainApiSlot → writeState）把测试会话名写进用户真实的 .dsh_rule_hook_state.json。
 *
 * 做法与 tests/adapter/api-pool.test.mjs / plugin-shell.test.mjs 的既有前奏一致：
 * USERPROFILE/HOME 指全新临目录（os.homedir() 认它们）、三个 API_MASTER_* 状态路径指临目录、
 * 清掉继承的 DSH_HOME 与停用开关 env。不设 DSH_HOME：DEFAULT_DISABLE_MARKER 的缺省形态断言
 * （api.test.mjs 里按 DSH_HOME 未设分支）仍走 os.homedir() 重定向后的临目录，不触真实家目录。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ISOL_HOME = fs.mkdtempSync(path.join(os.tmpdir(), `api-master-prelude-${process.pid}-`));
process.env.USERPROFILE = ISOL_HOME;
process.env.HOME = ISOL_HOME;
delete process.env.DSH_HOME;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), `api-master-prelude-state-${process.pid}-`));
process.env.API_MASTER_STATE_FILE = path.join(TMP, 'hook-state.json');
process.env.API_MASTER_REGISTRY_FILE = path.join(TMP, 'registry.json');
process.env.API_MASTER_LIMITS_FILE = path.join(TMP, 'limits.json');
delete process.env.API_MASTER_DISABLE;
delete process.env.LLM_PRE_SEND_DISABLE;
delete process.env.API_MASTER_DEV;
delete process.env.LLM_PRE_SEND_DEV;
