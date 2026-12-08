/**
 * state-path.mjs — 状态文件路径解析与旧路径自动迁移
 *
 * 设计决定（2026-12-08）：
 *   状态文件默认放 **$DSH_HOME/data/plugins/api-master/ 下**（DSH 插件状态的标准位置），
 *   并与 lib/model-pool.mjs 的 resolveProfileYml 同一用户主目录范式（DSH_HOME 优先）。
 *
 * 修复的缺陷：此前三处默认值均硬编码 os.homedir()，完全不读 DSH_HOME，
 *   导致独立 DSH_HOME 的 testkit 实例把状态写到真实用户主目录、多实例互踩。
 *
 * 路径形态：
 *   目标  = $DSH_HOME/data/plugins/api-master/<fileName>   （DSH_HOME 缺省='~/.dsh'，故缺省为 ~/.dsh/data/plugins/api-master/）
 *   旧版  = ~/<fileName>                                    （历史行为：直接落在用户主目录根）
 *
 * 迁移语义（关键：不丢数据）：
 *   - 仅当「目标不存在 且 旧版存在」时，把旧文件复制到目标目录（目录不存在则先创建）。
 *   - 用 COPY 不用 MOVE：旧文件保留，回退（切回旧版本）仍可用。
 *   - 目标已有数据 → 不覆盖（以目标为准）。
 *   - 复制失败只告警不抛错，且**返回目标路径**（宁可状态落新位置首次写入，也不让宿主启动失败）。
 *     注：此处语义为「失败也走新路径」，与「落旧路径」相反——旧注释写反了，已按实现校正（2026-12-08 复核 P2-1）。
 *
 * 迁移边界（2026-12-08 修复，用户实测发现、lead 复现）：
 *   迁移**只在 DSH_HOME 未设置（缺省或空白）时触发**，即只服务于「从旧版升级的默认安装用户」。
 *   显式设置 DSH_HOME 的实例是独立安装：~ 下的 .dsh_rule_*.json 不是它的历史，不查 legacy、不复制——
 *   否则任何全新独立实例启动即被真实用户主目录的生产配置（apiSwitches、pools 等）污染。
 *   判定口径与 resolveHome 一致：DSH_HOME 为非空白字符串才算「已设置」。
 */

import os from 'node:os';
import path from 'node:path';
import nodeFs from 'node:fs';

/** 插件状态目录相对 DSH_HOME 的子路径（DSH 约定：data/plugins/<plugin-id>/）。 */
const STATE_SUBDIR = path.join('data', 'plugins', 'api-master');

/** 解析用户主目录：DSH_HOME 优先，否则 ~/.dsh（与 resolveProfileYml 同范式）。 */
export function resolveHome(env = process.env) {
  const byEnv = env && typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : '';
  return byEnv !== '' ? path.resolve(byEnv) : path.join(os.homedir(), '.dsh');
}

/** 旧版路径（历史行为：直接落在用户主目录根）。@param {string} fileName @param {object} [env] 支持注入 legacyHome 供测试隔离 */
export function legacyPath(fileName, env = process.env) {
  const byEnv = env && typeof env.API_MASTER_LEGACY_HOME === 'string' ? env.API_MASTER_LEGACY_HOME.trim() : '';
  return path.join(byEnv !== '' ? path.resolve(byEnv) : os.homedir(), fileName);
}

/** 目标路径（标准位置）：$DSH_HOME/data/plugins/api-master/<fileName>。 */
export function targetPath(fileName, env = process.env) {
  return path.join(resolveHome(env), STATE_SUBDIR, fileName);
}

/**
 * 解析状态文件路径并做旧路径迁移。
 * @param {string} fileName 目标文件名（如 'api-master-pools.json'）
 * @param {{env?: object, fs?: object, onDebug?: Function, legacyFileName?: string}} opts
 *        legacyFileName：旧版文件名（旧版用的是带点前缀的另一套名），缺省与 fileName 相同
 * @returns {string} 解析后的绝对路径
 */
export function resolveStatePath(fileName, { env = process.env, fs = nodeFs, onDebug = null, legacyFileName = fileName } = {}) {
  const target = targetPath(fileName, env);
  // 迁移边界（2026-12-08 修复）：显式 DSH_HOME（非空白）＝独立实例，跳过整个迁移块——
  // 不查 legacy、不复制，直接用 <DSH_HOME>/data/plugins/api-master/ 的全新状态。
  // （判定口径与 resolveHome 一致：DSH_HOME 为非空白字符串才算「已设置」。）
  const explicitHome = env && typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim() !== '';
  if (explicitHome) return target;
  const legacy = legacyPath(legacyFileName, env);
  const log = typeof onDebug === 'function' ? onDebug : null;
  // 同一位置：无需迁移
  if (path.resolve(target) === path.resolve(legacy)) return target;
  try {
    if (fs.existsSync(target)) return target; // 目标已有数据：以目标为准，不覆盖
    if (!fs.existsSync(legacy)) return target; // 旧版也没有：用目标（首次写入时创建）
    fs.mkdirSync(path.dirname(target), { recursive: true }); // 确保目标目录存在
    fs.copyFileSync(legacy, target); // 旧有新无 → 复制（不删旧，保可回退）
    if (log) log(`[api-master] 状态迁移：${legacy} → ${target}`);
    return target;
  } catch (err) {
    if (log) log(`[api-master] 状态迁移失败（继续用新位置）：${String(err && err.message ? err.message : err).slice(0, 120)}`);
    return target;
  }
}
