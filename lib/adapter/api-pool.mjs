/**
 * dsh-api-master — DSH 宿主插件：全局模型池 + 每对话 API 权限池 + LLM 请求前置钩子
 *
 * Copyright (c) 2026 hrsong
 * SPDX-License-Identifier: MIT
 * License text: see LICENSE in the package root.
 */
/**
 * lib/adapter/api-pool.mjs — 钩子侧池消费面（进程内直读 store）。
 *
 * 钩子与面板在同一插件同一进程，池数据直接走 lib/pool.mjs 的 poolStore.get()（内存缓存、零文件 IO）。
 * config 键 poolsPath / apiMasterStateDir 不再使用；旧环境变量 API_MASTER_POOLS_FILE 若仍被设置，
 * 只打一行 WARN 提示已忽略，不读文件。
 *
 * 候选计算语义：
 * · 全局池（modelPool.pools[taskKind]，有序）决定可用与顺序：一个 API 必须在对应任务类型的全局池里才可用，池内顺序即优先级。
 * · 对话池（per-session，lib/pool.mjs）在全局池范围内进一步剔除：池内候选 = 全局池[taskKind] ∩ 对话池对应列，保持全局池顺序。
 * 粒度＝API：勾选值写 `provider::model` 键，精确命中；不含 `::` 的行值＝裸 provider（provider 级，命中该 provider 下任何 model），向后兼容（sessionPoolAllows）。
 * 身份→列映射（teammate→team、subagent→task、其余→main），槽缺失 / useSystem===true → null＝不限制（fail-open 第一层）；
 * 列全不勾 → 空 Set＝显式全禁。
 * · 任务类型判定 taskKindOf({ payload, identityKey, presetTaskMap, presetDefaults })：
 * 请求 content 含 type==='image' 块 → 'multimodal'（身份优先、带图改走多模态）；否则按
 * presetTaskMap[identityKey]（用户改过的，'logic'|'normal'|'multimodal'）；identityKey 本身是规范类型词时直接生效；
 * 再否则在册预设按特征词现算的默认 presetDefaults[identityKey]（只含非普通项）；未命中 → 'normal'；子代理/团队席的预设名在系统注册表查无 → 'logic'（resolveTaskKindOf 兜底）。
 * identityKey 优先取 payload.messages[0] 里的 `[api-master:identity <key>]` 标记行（identityKeyFromPayload），payload 无标记时
 * 回落 identityKeyOf(identity)（团队角色名覆盖 preset 名）。该类型池未配置（空）＝池内候选为空：子代理直接走兜底，主对话只有手选。
 * 队列维护每次（含等待段每 3 秒）重新读取映射表、全局池与开关表现算，不按请求缓存。
 * · apiSwitches（与 lib/model-pool.mjs computeCandidates 同口径）：
 * 表为空或缺省（apiSwitches 缺失/空数组）→ 全放行；表外（未登记）provider 自动可用——
 * 视为 enabled:true 且无禁用段，仅表内明确 enabled:false（或落在禁用段内）才不可用；
 * 表外 reason='unregistered-auto-on'。
 * 自动候选（allowlist/model-current/legacy-state）与池内候选都要过总开关；
 * 被剔除项记入 plan.excludedBySwitch[{provider, model, source, reason}]，
 * reason ∈ unregistered-auto-on|unmanaged|disabled|outside-window|invalid-window。
 * · 兜底（团队席/任务席）：仅当池内候选为空时才追加允许清单、本请求自带 API、会话当前模型、旧状态；
  * 兜底项不受必须在全局池约束（池空时无路可走），但仍过对话池与总开关。
 * 池内候选非空时允许清单与回落值不再入队，被全局池排除的项记入
 * plan.excludedByPool[{provider, model, source, reason:'not-in-task-pool'}]。
 * · 手选优先：带手选标识的 provider（来源 leader-slot / request-payload）跳过池过滤，
 * 并 override apiSwitches 的手动取消勾选（disabled；未登记 provider 本就自动可用）。
 * leader-slot 承载主对话手选结果，仍排第一且不受全局池约束。
 * 但不 override 禁用时段：手选 provider 落在禁用段（outside-window / invalid-window）
 * → 在队列全量 all 里仍占首位但 available=false，可用项 items 自动顺位到池内下一个有效项。
 * 判定函数 manualPickAvailability。
 *
 * 本模块为纯函数集合（无模块级可变状态）：池读取经 poolReader 注入（setPoolReader），未注入＝fail-open。
 */

import { switchTimeVerdict, presetDefaultsOf } from '../model-pool.mjs';
import { weekendAwareTimeVerdict, effectiveAvailabilityOf, effectiveWindowsInheritedOf, dayForNow } from '../weekend.mjs'; // 周末/默认双配置：时段、可用性、API 级继承三面均分套（1.0.11）

/** 池过滤只约束的「自动候选」来源（leader-slot/request-payload 属手选豁免面，不滤）。 */
const POOL_AUTO_SOURCES = new Set(['allowlist', 'model-current', 'legacy-state']);
export function isPoolAutoSource(source) { return POOL_AUTO_SOURCES.has(source); }
/** 手选豁免来源：跳过 apiSwitches 与池过滤。 */
export const MANUAL_SOURCES = Object.freeze(['leader-slot', 'request-payload']);
export function isManualSource(source) { return MANUAL_SOURCES.includes(source); }

// —— poolReader 注入（plugin-shell attach 时注入；测试可直调；未注入＝fail-open） ——
let poolReader = null;
/** 注入池读取器：{ sessionAllowSet(sessionId, kind): Set|null, modelCandidates(kind, opts): {rows,excluded}|null,
 * presetTaskMap(): Object, nowMinute(): number|null, seatRole(sessionId): {main?,team?,task?}|null }。传 null 清除。
 * seatRole（席位定位覆盖）：按会话 id 读 seatRoles 覆盖；消费方＝seatRoleOverrideOf。 */
export function setPoolReader(reader) { poolReader = reader && typeof reader === 'object' ? reader : null; }
export function getPoolReader() { return poolReader; }

/**
 * 钩子身份 → 会话池列。
 * 'teammate'→'team'；'subagent'→'task'；'lead'→'main'（主对话池 main 列＝手选 provider 失败后的
 * 兜底候选集，不参与过滤——hook-core 建队 leader 分支只 add 不过滤）；其余（unknown/cron/auto-review）
 * →'main'（未知身份回落 main 列）。
 */
export function poolColumnOf(kind) {
  if (kind === 'teammate') return 'team';
  if (kind === 'subagent') return 'task';
  return 'main';
}

/** 会话池单槽解析（纯函数）：pool=null → null（不限制）；
 * 否则 Set<行值>。继承链：全局普通池 → 主对话 → 团队席 → 任务席——
 * useSystem=true → null（不限制，由全局池兜底，等价于继承全局普通池）；
 * 团队席未单独配置 → 取 main；任务席未单独配置 → 取团队席有效列。
 * 集合元素＝勾选行值原样：新 UI 写 `provider::model` 键（与全局池 keyOf 同形），
 * 旧行值＝裸 provider（provider 级，保留不强转）。
 * 空候选槽位（1.0.23 存量保护）：有效列收集不到任何行值（含 apis 空数组、旧行全空）→ null
 * （等价未配置，fail-open）——面板「全不勾」错误继承被照实保存后不得把整个会话打成零候选死会话；
 * 面板侧已有「至少保留一个」保存守卫，新写入不再产生空候选形态，本判定只兜存量旧槽。 */
export function sessionAllowSetOf(pool, kind) {
  if (!pool || typeof pool !== 'object' || Array.isArray(pool)) return null;
  if (pool.useSystem === true) return null;
  const column = poolColumnOf(kind);
  let effective = column;
  if (column === 'team' && pool.configureTeam !== true) effective = 'main';
  if (column === 'task' && pool.configureTask !== true) effective = pool.configureTeam === true ? 'team' : 'main';
  const rows = Array.isArray(pool.apis) ? pool.apis : [];
  const set = new Set();
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const ticked = row[effective];
    if (typeof row.name === 'string' && row.name.trim() !== '' && typeof ticked === 'string' && ticked !== '') {
      set.add(ticked); // 行值原样（provider::model 键或裸 provider），不取 name（name 是显示标签）
    }
  }
  if (set.size === 0) return null; // 空候选槽位＝未配置口径（fail-open），不判显式全禁
  return set;
}

/**
 * 解析某会话某身份的会话池允许集（经注入的 poolReader；未注入 → null＝不限制）。
 * @returns {Set<string>|null} provider id 集合；null＝不限制。
 */
export function resolvePoolAllowSet(sessionId, kind) {
  const reader = poolReader;
  if (!reader || typeof reader.sessionAllowSet !== 'function') return null;
  try { return reader.sessionAllowSet(sessionId, kind); } catch { return null; }
}

/**
 * 席位定位覆盖：经注入的 poolReader.seatRole(sessionId) 读
 * 该会话的覆盖 { main?, team?, task? }，按身份所属席位（poolColumnOf：lead→main、teammate→team、
 * subagent→task、其余→main）取该席位的覆盖值。
 * 语义：
 * · 用户手选最高优先——有覆盖时覆盖值直接作为 identityKey（压过 payload 标记与角色名/preset 名）；
 * · 范围＝当前席位：键按会话自身 sessionId 存储，主对话的覆盖不传给子代理（子代理用自己的
 * sessionId 查不到父的覆盖）；席位列也互不串（main 覆盖不影响 team/task 席）；
 * · 覆盖值即使不在 presetTaskMap 里也生效（未命中→normal；拿不到标识的子代理/团队席→logic 兜底，见 resolveTaskKindOf），仅影响任务类型判定；
 * 带图仍走 multimodal（payloadHasImage 在 taskKindOf 内先行，不受本覆盖影响）。
 * @param {{sessionId?: string, kind?: string}|null} identity resolveIdentity 产物（或同形对象）。
 * @returns {string|null} 覆盖的定位标识；无覆盖/无 reader/无 sessionId → null（自动判定）。
 */
export function seatRoleOverrideOf(identity) {
  const reader = poolReader;
  if (!reader || typeof reader.seatRole !== 'function') return null;
  const sessionId = identity?.sessionId;
  if (typeof sessionId !== 'string' || sessionId === '') return null;
  let entry;
  try { entry = reader.seatRole(sessionId); } catch { return null; }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const seat = poolColumnOf(typeof identity?.kind === 'string' ? identity.kind : '');
  const role = entry[seat];
  return typeof role === 'string' && role.trim() !== '' ? role.trim() : null;
}

/**
 * 会话池允许集命中判定（纯函数；服务端与会话池粒度同为 API，两处消费方共用）：
 * set null → 恒 true（不限制）；
 * 命中规则 ＝ 精确 API 键（`provider::model`）∨ 裸 provider（provider 级行值，向后兼容）。
 * 客户端预览侧（lib/client.js sessionPoolAllows）与本函数同规则镜像（面板不能 import 服务端模块）。
 * @param {Set<string>|null} set sessionAllowSetOf 产物（元素＝行值原样）。
 * @param {string} provider 候选 provider。
 * @param {string|undefined} model 候选 model（缺省按空串成键 `provider::`）。
 * @returns {boolean}
 */
export function sessionPoolAllows(set, provider, model) {
  if (!set) return true;
  const key = `${provider}::${model ?? ''}`;
  return set.has(key) || set.has(provider);
}

/** 单候选会话池判定：set null → 恒 true；非自动候选来源 → 恒 true；否则按 sessionPoolAllows 双键判定。 */
export function poolAllowsCandidate(set, api, source) {
  if (!set) return true;
  if (!isPoolAutoSource(source)) return true;
  return sessionPoolAllows(set, api?.provider, api?.model ?? '');
}

// —— 身份标识（每个 agent 一个身份标识，可放在 system 中，身份标识与全局 API 策略绑定，
// 据此确定应读取哪个池的顺序；标识取值约定：preset 名为主，团队角色名覆盖） ——

/** system 身份标记行前缀；完整格式 `[api-master:identity <key>]`，独立一行，追加在发送拷贝的 messages[0].content 末尾。 */
export const IDENTITY_MARK_PREFIX = '[api-master:identity ';
/** 标记行整行匹配（key＝不含 `]` 的非空串）。 */
const IDENTITY_MARK_LINE_RE = /^\[api-master:identity ([^\]]+)\]$/;

/** 由 key 生成标记行文本；key 非非空字符串 → null。 */
export function identityMarkOf(key) {
  return typeof key === 'string' && key.trim() !== '' ? `${IDENTITY_MARK_PREFIX}${key}]` : null;
}

/**
 * 身份标识（纯函数）：identity.name（团队角色名）非空字符串 → 用它（角色名覆盖）；否则 identity.agentPreset 非空 → 用它
 * （preset 名为主）；都没有 → null（无标识＝normal 池）。入参是 hook-core resolveIdentity 的产物：teammate 的 name 为席位名，
 * 其余身份 name 为空串、agentPreset 取自 session.header。
 */
export function identityKeyOf(identity) {
  const name = identity?.name;
  if (typeof name === 'string' && name.trim() !== '') return name;
  const preset = identity?.agentPreset;
  if (typeof preset === 'string' && preset.trim() !== '') return preset;
  return null;
}

/** 从一段文本里取最后一个标记行的 key（逐行整行匹配）；无 → null。 */
function identityKeyOfText(text) {
  if (typeof text !== 'string' || text === '') return null;
  let hit = null;
  for (const line of text.split('\n')) {
    const m = line.match(IDENTITY_MARK_LINE_RE);
    if (m) hit = m[1].trim();
  }
  return hit;
}

/**
 * 读 payload 里的身份标识（纯函数，不抛错）：扫 messages[0].content 的文本块（块数组的 text 字段，或裸字符串），
 * 返回最后一个匹配 `[api-master:identity <key>]` 的行的 key；messages 缺失 / 首条非对象 / 无标记 → null。
 * 与 appendIdentityMark 互为读写两端。
 */
export function identityKeyFromPayload(payload) {
  const first = Array.isArray(payload?.messages) ? payload.messages[0] : null;
  if (!first || typeof first !== 'object') return null;
  const content = first.content;
  if (typeof content === 'string') return identityKeyOfText(content);
  if (!Array.isArray(content)) return null;
  let hit = null;
  for (const block of content) {
    const k = block && typeof block === 'object' ? identityKeyOfText(block.text) : null;
    if (k !== null) hit = k;
  }
  return hit;
}

/**
 * 给发送拷贝写入身份标记（纯函数，不改原对象——原 payload 经宿主 deepFreeze）：浅拷贝 payload、messages 数组、首条消息
 * 及其 content 数组后，在首条消息 content 末尾追加一个新的 `{ type:'text', text:'[api-master:identity <key>]' }` 块；
 * 其余消息与首条消息的其他字段保持引用不变。只动发送拷贝（agent-loop 投影读 session 里的消息，不读发送拷贝，故不污染会话记录）。
 * key 为 null → 原样返回；payload 最后一条标记已等于 key → 原样返回（幂等）；messages 缺失或首条非对象 → 原样返回。
 * content 为裸字符串 → 转成 [原文本块, 标记块]；content 缺失 → [标记块]。
 */
export function appendIdentityMark(payload, key) {
  const mark = identityMarkOf(key);
  if (!mark || !payload || typeof payload !== 'object') return payload;
  if (identityKeyFromPayload(payload) === key) return payload;
  const messages = Array.isArray(payload.messages) ? payload.messages : null;
  const first = messages?.[0];
  if (!first || typeof first !== 'object') return payload;
  let content;
  if (typeof first.content === 'string') content = [{ type: 'text', text: first.content }, { type: 'text', text: mark }];
  else if (Array.isArray(first.content)) content = [...first.content, { type: 'text', text: mark }];
  else content = [{ type: 'text', text: mark }];
  return { ...payload, messages: [{ ...first, content }, ...messages.slice(1)] };
}

// —— 任务类型判定（身份优先，带图改走多模态；标识查 presetTaskMap 得池） ——

/** 请求 content 是否含 type==='image' 块（dsh-llm/srcon/content.ts:127 contentHasImage 同款语义）。
 * content 形态：string | 块数组 | 嵌套数组；块 { type:'image', ... } 即命中。保守遍历，不抛错。 */
export function contentHasImage(content) {
  const stack = [content];
  const seen = new Set();
  while (stack.length) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    if (seen.has(cur)) continue;
    seen.add(cur);
    if (Array.isArray(cur)) { for (const it of cur) stack.push(it); continue; }
    if (cur.type === 'image') return true;
    if (Array.isArray(cur.content)) stack.push(cur.content);
  }
  return false;
}

/** 请求 payload 是否含 image（messages[].content 或顶层 content）。 */
export function payloadHasImage(payload) {
  if (!payload || typeof payload !== 'object') return false;
  const msgs = Array.isArray(payload.messages) ? payload.messages : [];
  for (const m of msgs) {
    if (m && typeof m === 'object' && contentHasImage(m.content)) return true;
  }
  return contentHasImage(payload.content);
}

/** 规范任务类型词（与 lib/model-pool.mjs TASK_KINDS 同值集；本模块零依赖拷贝常量，避免循环引用）。
 * 席位类型面板直接指定的类型就是这三个词：identityKey 命中类型词时直接作为任务类型，
 * 不要求映射表里有同名条目（否则选择逻辑型时 identityKey='logic' 查映射表未命中会落入普通池）。 */
const CANONICAL_TASK_KINDS = new Set(['logic', 'normal', 'multimodal']);

/**
 * 任务类型判定（纯函数；身份优先，带图改走多模态）：请求含 image → 'multimodal'（请求级优先，
 * 覆盖标识映射）；否则 presetTaskMap[identityKey] ∈ {logic, normal, multimodal}（用户改过的）；
 * identityKey 本身是规范类型词（logic/normal/multimodal，席位类型直选）→ 直接作为类型；
 * 再否则该标识是在册预设且按特征词现算的默认不是普通（presetDefaults[identityKey]，见 model-pool.mjs
 * defaultPresetTaskKind）→ 用默认；都未命中 → 'normal'。查表顺序＝用户数据 > 现算默认 > normal。
 * 注意「未命中」的两种含义由调用方区分，本函数不区分：① 有身份标识但用户没改、特征词也不中
 * （认不出的预设）→ normal 是对的；② 身份标识本身拿不到（子代理/团队席的预设名为空或已注销——其他插件
 * 没正确注册 agent 类型）→ 属异常，调用方（hook-core queuePlanOf 的 resolveTaskKindOf）兜底到 logic。
 * identityKey 由调用方按 identityKeyFromPayload(payload) ?? identityKeyOf(identity) 得到。
 * presetDefaults 由调用方给（路由＝异步入口查宿主注册表现算后挂 reqCtx.presetDefaults；缺省 null＝查不到
 * 注册表就不算默认，与映射页「登记表不可读则无在册行」同一口径）。
 * @param {{payload?: object, identityKey?: string|null, presetTaskMap?: Object, presetDefaults?: Object|null}} input
 * @returns {'logic'|'normal'|'multimodal'}
 */
export function taskKindOf({ payload = null, identityKey = null, presetTaskMap = null, presetDefaults = null, manual = false } = {}) {
  const map = presetTaskMap && typeof presetTaskMap === 'object' ? presetTaskMap : {};
  const hasKey = typeof identityKey === 'string' && identityKey !== '';
  const hit = hasKey ? map[identityKey] : undefined;
  // 在册预设的现算默认（只含非普通项；查不到注册表 → 空表 → 不参与）。
  const dflt = hasKey && presetDefaults && typeof presetDefaults === 'object' ? presetDefaults[identityKey] : undefined;
  const defaultHit = (dflt === 'logic' || dflt === 'multimodal') ? dflt : null;
  // 规范类型词直接生效：映射表同名条目优先（命中即用它），否则类型词自身即类型。
  // 手选席位定位＝判定依据本身：手选命中（映射表、类型词或现算默认）即以此为准，带图不越过；
  // 手选了但都不命中 → 仍按带图/缺省走（让人知道设了个查不到的角色）。
  const mapped = (hit === 'logic' || hit === 'normal' || hit === 'multimodal') ? hit
    : (hasKey && CANONICAL_TASK_KINDS.has(identityKey) ? identityKey : defaultHit);
  if (manual && mapped) return mapped;
  if (payloadHasImage(payload)) return 'multimodal';
  return mapped ?? 'normal';
}

/**
 * 身份标识「异常缺失」时的兜底任务类型。触发条件只有一条：子代理/团队席带了预设名，但这个名字在宿主
 * agentPresets 注册表里查无（见 resolveTaskKindOf 的 presetUnregistered）——其他插件没正确注册 agent 类型时会落到这里。
 * 以下情形都**不**兜底，按 normal：主对话（本就没有角色名）；子代理没带预设名（老会话头/老宿主的常态）；
 * 预设在系统里正常存在、只是用户没设映射（新用户就是这样）。
 */
export const UNKNOWN_TASK_KIND = 'logic';

/**
 * 路由用的任务类型判定（taskKindOf 之上加一层「异常形态兜底」）：
 * · 有身份标识（payload 标记 / 角色名 / 预设名 / 手选定位）→ 原样走 taskKindOf（命中映射按映射；没命中 normal；带图 multimodal）；
 * · **presetUnregistered=true 且是子代理或团队席** → 逻辑型兜底（taskKindSource='unknown-fallback'）。
 *   presetUnregistered 由调用方查宿主注册表得出：该请求的 agentPreset 非空、且注册表（在场时）里没有这个 id。
 *   注册表缺席/旧宿主无此服务 → 传 false（查不了就不当异常处理，不误伤）。
 *   为什么兜底是逻辑型不是普通：预设名查无＝这个子代理「设置的代理类型未知」，宁可用更强的模型，
 *   也不能让一个推理任务因为注册缺失被悄悄降到普通池。
 * 带图请求在任何情况下都是多模态（请求级事实优先于兜底）。
 * 在册预设的现算默认命中记 taskKindSource='preset-default'（用户改过的记 'map'；两者都不会与
 * presetUnregistered 同时成立——查无的预设不在默认表里）。
 * @param {{payload?: object, identityKey?: string|null, identityKind?: string|null, presetTaskMap?: Object, presetDefaults?: Object|null, manual?: boolean, presetUnregistered?: boolean}} input
 * @returns {{taskKind: 'logic'|'normal'|'multimodal', taskKindSource: 'image'|'map'|'canonical'|'preset-default'|'default'|'unknown-fallback'}}
 */
export function resolveTaskKindOf({ payload = null, identityKey = null, identityKind = null, presetTaskMap = null, presetDefaults = null, manual = false, presetUnregistered = false } = {}) {
  const hasKey = typeof identityKey === 'string' && identityKey.trim() !== '';
  const kind = taskKindOf({ payload, identityKey, presetTaskMap, presetDefaults, manual });
  const map = presetTaskMap && typeof presetTaskMap === 'object' ? presetTaskMap : {};
  const hit = hasKey ? map[identityKey] : undefined;
  const mappedHit = (hit === 'logic' || hit === 'normal' || hit === 'multimodal') ? hit : null;
  const canonical = hasKey && CANONICAL_TASK_KINDS.has(identityKey);
  const dflt = hasKey && presetDefaults && typeof presetDefaults === 'object' ? presetDefaults[identityKey] : undefined;
  const defaultHit = (dflt === 'logic' || dflt === 'multimodal') ? dflt : null;
  if (manual && (mappedHit || canonical || defaultHit)) return { taskKind: kind, taskKindSource: mappedHit ? 'map' : canonical ? 'canonical' : 'preset-default' };
  if (payloadHasImage(payload)) return { taskKind: kind, taskKindSource: 'image' };
  if (mappedHit) return { taskKind: kind, taskKindSource: 'map' };
  if (canonical) return { taskKind: kind, taskKindSource: 'canonical' };
  if (defaultHit) return { taskKind: kind, taskKindSource: 'preset-default' };
  // 异常形态兜底：子代理/团队席带了预设名、且该名字在系统注册表查无（presetUnregistered）。
  // 没有身份标识（连预设名都没有）不兜底——那是老会话头/老宿主的常态，不是异常；判定不依赖调用方是否误传。
  if (presetUnregistered === true && hasKey && (identityKind === 'subagent' || identityKind === 'teammate')) {
    return { taskKind: UNKNOWN_TASK_KIND, taskKindSource: 'unknown-fallback' };
  }
  return { taskKind: kind, taskKindSource: 'default' };
}

/**
 * 该请求的 agentPreset 是否「带了名字但系统注册表里查无」（异常形态的判定，供 resolveTaskKindOf 的 presetUnregistered）。
 * 宿主注册表没有同步读名单的公开方法（list() 内部要 await 挂载诊断），而路由 queuePlanOf 是同步的——
 * 所以本函数是 async，由异步入口（intercept）在进路由**之前**调用，结果挂到 reqCtx.presetUnregistered，queuePlanOf 只读不算。
 * 返回 false 的情形：预设名为空（常态，不判异常）；注册表服务缺席/旧宿主无 list/查询抛错（查不了就不当异常，不误伤）；
 * 注册表里有这个 id（正常）。只读查表，永不抛。
 * @param {object} identity resolveIdentity 的产物（读 identity.agentPreset）。
 * @param {{get?: Function}} ctx 插件 ctx（经 ctx.get('agentPresets') 现取服务）。
 * @returns {Promise<boolean>}
 */
export async function isPresetUnregistered(identity, ctx) {
  return (await presetRegistryFacts(identity, ctx)).unregistered;
}

/** presetRegistryFacts 的返回构造：creationUnregistered 挂非枚举自有属性（读取照常，可枚举形状仍 { unregistered, defaults }）。 */
function presetFactsOf(unregistered, defaults, creationUnregistered) {
  const facts = { unregistered, defaults };
  Object.defineProperty(facts, 'creationUnregistered', { value: creationUnregistered, enumerable: false, writable: false, configurable: true });
  return facts;
}
/** 注册表查不了/两者预设名都空时的空事实（不兜底、不算默认）。 */
const EMPTY_PRESET_FACTS = () => presetFactsOf(false, null, false);

/**
 * 该请求身份在宿主预设注册表里的事实（异步入口调用，结果挂 reqCtx 供同步的 queuePlanOf 只读）：
 * · unregistered＝该请求的 agentPreset 非空且注册表里查无（isPresetUnregistered 的判定，口径不变）；
 * · defaults＝注册表全部在册预设的现算默认表 { "<id>": 'logic'|'multimodal' }（model-pool.mjs presetDefaultsOf，
 *   只含非普通项；与映射页面板同一纯函数 defaultPresetTaskKind）——路由按「用户数据 > 现算默认 > normal」查。
 * · creationUnregistered＝创建头预设（identity.presetAtCreation，创建时冻结的原预设名）非空且在注册表里**失效**。
 *   「失效」与预设兜底 retargetPresetToDefault 的健康判据对齐（active-comm.mjs:1210-1215）：rows 里找到同名行时，
 *   仅当 `typeof row === 'string' || row.broken === undefined` 才算在册健康；查无或 broken !== undefined 都算失效。
 *   预设兜底把子代理/队友的预设换成在册的缺省预设后，当前预设名不再是「查无」，但创建头仍留着失效的原预设名——
 *   这一项就是「这个会话的原预设已失效、被兜底换过」的事实（queuePlanOf 据此按原预设名判类型）。
 *   注：unregistered（当前预设）的判据保持既有「查无」口径不动（不含 broken，另案）。
 *   identity.presetAtCreation 缺席/非字符串/空串 → false（兼容旧调用方）。
 * 当前预设为空但创建头预设非空时仍查注册表（要算 creationUnregistered 与 defaults）；两者都空才早退不查。
 * creationUnregistered 挂成非枚举自有属性：读取（facts.creationUnregistered）照常，返回对象的可枚举形状仍是
 * { unregistered, defaults }（既有调用方/测试的 deepEqual 契约不变）。
 * 注册表缺席/无 list/查询抛错/返回非数组 → { unregistered:false, defaults:null }（查不了就不当异常，也不算默认）。
 * @param {object} identity resolveIdentity 的产物（读 identity.agentPreset）。
 * @param {{get?: Function}} ctx 插件 ctx（经 ctx.get('agentPresets') 现取服务）。
 * @returns {Promise<{unregistered: boolean, defaults: Object|null, creationUnregistered: boolean}>}
 */
export async function presetRegistryFacts(identity, ctx) {
  const preset = typeof identity?.agentPreset === 'string' ? identity.agentPreset.trim() : '';
  const creationPreset = typeof identity?.presetAtCreation === 'string' ? identity.presetAtCreation.trim() : '';
  if (preset === '' && creationPreset === '') return EMPTY_PRESET_FACTS();
  let svc;
  try { svc = typeof ctx?.get === 'function' ? ctx.get('agentPresets') : undefined; } catch { return EMPTY_PRESET_FACTS(); }
  if (typeof svc?.list !== 'function') return EMPTY_PRESET_FACTS();
  let rows;
  try { rows = await svc.list(); } catch { return EMPTY_PRESET_FACTS(); }
  if (!Array.isArray(rows)) return EMPTY_PRESET_FACTS();
  const ids = rows.map((r) => (typeof r === 'string' ? r : r?.id));
  // 创建头预设的健康判据＝retargetPresetToDefault 同款（active-comm.mjs:1210-1215）：同名行存在且（字符串行或 broken === undefined）才算健康；
  // 查无或带 broken 字段（含 broken:null）都算失效 → creationUnregistered=true。当前预设 unregistered 仍只判「查无」，不在此改。
  const creationRow = creationPreset === '' ? undefined : rows.find((r) => (typeof r === 'string' ? r : r?.id) === creationPreset);
  const creationHealthy = creationRow !== undefined && (typeof creationRow === 'string' || creationRow.broken === undefined);
  return presetFactsOf(preset !== '' && !ids.includes(preset), presetDefaultsOf(rows), creationPreset !== '' && !creationHealthy);
}

// —— apiSwitches 判定（总开关＋时段窗；手选优先） ——

/** 由 apiSwitches 表建 Map<provider, sw>。 */
export function switchTableOf(modelPool) {
  const list = modelPool && Array.isArray(modelPool.apiSwitches) ? modelPool.apiSwitches : [];
  return new Map(list.map((sw) => [sw.provider, sw]));
}

/**
 * provider 是否被总开关放行（自动候选口径）。三种情形：
 * · 无表（switchTable 为 null / 非 Map，开关面缺席：reader 未注入或模型池从未配置）→ 放行 fail-open；
 * · 空表（Map 且 size===0，apiSwitches 缺失或为空数组）→ 全放行；
 * · 表外（provider 未登记）→ 放行（reason='unregistered-auto-on'：无登记＝自动可用，视为 enabled:true 且无禁用段）。
 * 登记且 enabled && 不在禁用段内 → 放行；否则剔除。
 * nowMinute 缺省取当前本地分钟。
 * reason 区分：'unregistered-auto-on'（表外未登记，自动可用）／'unmanaged'（表空或无表时无从关闭）／
 * 'disabled'（中档 enabled:false 且 now 不在其禁用段内——手选可救；或其他非 true/false/'blocked' 值）／
 * 'hard-disabled'（enabled==='blocked'，左档彻底禁用，先于时段短路）／
 * 'invalid-window'（时段字段非法，switchTimeVerdict 判不可用）／
 * 'outside-window'（时段合法但 now 落在禁用段内；中档同样适用，落禁用段内即 outside-window，手选不可救）。
 * 时段口径（disabledWindows 数组——元素 string | {start,end,enabled?} 双形态，enabled:false 的停用段当不存在
 * （停用效果＝删除但数据保留）——加上旧字段 window 兼容读）全部委托 lib/model-pool.mjs
 * switchTimeVerdict——与 computeCandidates 同一函数，队列实际消费方与面板预览不会出现两套判定。
 * 供 plan.excludedBySwitch 可观测记录。
 * @returns {{allowed: boolean, reason: 'unregistered-auto-on'|'unmanaged'|'on'|'disabled'|'outside-window'|'invalid-window'}}
 */
export function switchVerdictOf(switchTable, provider, nowMinute = null) {
  if (!switchTable || !(switchTable instanceof Map)) return { allowed: true, reason: 'unmanaged' };
  if (switchTable.size === 0) return { allowed: true, reason: 'unmanaged' };
  const sw = switchTable.get(provider);
  if (sw === undefined) return { allowed: true, reason: 'unregistered-auto-on' }; // 表外自动可用
  // 可用性分套（1.0.11）：周末生效且 weekend.availability 已配 → 用周末档；否则默认档。
  const eff = effectiveAvailabilityOf(sw, dayForNow(nowMinute));
  if (eff === 'blocked') return { allowed: false, reason: 'hard-disabled' }; // 左档彻底禁用：自动候选与手选都排除；先于时段短路——时段与左档正交
  if (eff === false) {
    // 中档（三档）：继续时段判定
    // 落在禁用段内 → outside-window（手选不可救：禁用时段是独立于手选的硬约束）；
    // 段外/无段/全停用段 → disabled（维持手选可救 manual-override:disabled）；时段字段非法 → invalid-window（与右档同映射）。
    const t = weekendAwareTimeVerdict(switchTimeVerdict, sw, nowMinute);
    if (!t.within) return { allowed: false, reason: t.reason === 'invalid-window' ? 'invalid-window' : 'outside-window' };
    return { allowed: false, reason: 'disabled' };
  }
  if (eff !== true) return { allowed: false, reason: 'disabled' }; // 其他非 true/false/'blocked' 值（历史数据防御）按 disabled 处理
  const t = weekendAwareTimeVerdict(switchTimeVerdict, sw, nowMinute);
  if (!t.within) return { allowed: false, reason: t.reason === 'invalid-window' ? 'invalid-window' : 'outside-window' };
  return { allowed: true, reason: 'on' };
}

/**
 * 单候选总开关判定（自动候选口径）：非手选来源按 switchVerdictOf 判定。
 * 手选来源在此函数里恒放行，仅供旧测试与自动候选路径；
 * 队列建队时手选项的真实可用性由 manualPickAvailability 判定（不 override 禁用时段）。
 */
export function switchAllowsCandidate(switchTable, api, source, nowMinute = null) {
  if (isManualSource(source)) return true;
  return switchVerdictOf(switchTable, api?.provider, nowMinute).allowed;
}

/**
 * 手选可用性（手选模型可以 override 手动取消勾选，但不能 override 禁用时段）：
 * · 开关放行（on、表外 unregistered-auto-on、或空表/无表的 unmanaged 放行）→ available=true，reason 透传 switchVerdictOf 的 reason；
 * · 手动取消勾选（disabled，且不在禁用段内）→ available=true，
 * reason=`manual-override:disabled`（表外 unregistered-auto-on 已自动可用，无 manual-override 分支）；
 * · 落在禁用段（outside-window）或时段字段非法（invalid-window）→ available=false，reason 原样透传——手选不 override。
 * · 左档彻底禁用（hard-disabled）→ available=false——手选同样不可 override（自动候选与手选都排除，
 * 手选菜单仍可见可选，判定不可用：队列占位稳定、循环跳过、可用项顺位）。
 * 消费方：hook-core queuePlanOf 三处手选 add（主对话 request-payload/model-current、子代理 leader-slot/request-payload、直调）。
 * @param {Map|null} switchTable switchTableOf 产物；null＝开关面缺席。
 * @param {{provider: string, model?: string}|null} api 手选 API。
 * @param {number|null} nowMinute 当日分钟；null＝当前本地分钟（与 switchVerdictOf 同口径）。
 * @returns {{available: boolean, reason: 'on'|'unregistered-auto-on'|'unmanaged'|'manual-override:disabled'|'hard-disabled'|'outside-window'|'invalid-window'}}
 */
export function manualPickAvailability(switchTable, api, nowMinute = null) {
  const v = apiSwitchVerdictOf(switchTable, api, nowMinute);
  if (v.allowed) return { available: true, reason: v.reason };
  if (v.reason === 'hard-disabled') return { available: false, reason: 'hard-disabled' }; // 左档彻底禁用：手选不可 override（与 outside-window 同级）
  if (v.reason === 'outside-window' || v.reason === 'invalid-window') return { available: false, reason: v.reason };
  return { available: true, reason: `manual-override:${v.reason}` };
}

/**
 * 某 provider 下某 model 的 API 级覆盖条目（纯函数，从开关表解析）。无覆盖（apis 缺失/空/该 model 无条目）→ null（＝继承 provider）。
 * @param {Map|null} switchTable switchTableOf 产物；null＝开关面缺席。
 * @param {string} provider
 * @param {string|null} model
 * @returns {{inherit:boolean, enabled?:boolean, availIndependent?:boolean, windowsInherited?:boolean, disabledWindows?:Array}|null} null＝继承 provider。
 * 语义解耦（可用性 ⊥ 时段来源）：inherit=false 条目带 windowsInherited 标志——
 * 优先读存储的显式布尔 windowsInherited 标记（1.0.13：true 且带 disabledWindows＝时段继承 provider、已配段仅保留不生效）；
 * 无标记（旧数据）按 disabledWindows 字段推断：**缺省**＝时段继承 provider（windowsInherited:true）；字段**存在**
 * （含空数组＝独立且无自有时段）＝windowsInherited:false。归一层（model-pool.mjs normalizeApiOverrides）保真这个区分。
 * availIndependent=false（1.0.13）＝可用性跟随 provider（条目保留仅用于时段/保留数据）；缺省或 true＝沿用旧语义（可用性独立覆盖）。
 */
export function apiEntryOf(switchTable, provider, model, nowMinute = null) {
  if (!switchTable || !(switchTable instanceof Map)) return null;
  if (typeof model !== 'string' || model === '') return null; // 无 model 的候选只按 provider 判
  const sw = switchTable.get(provider);
  const apis = sw && Array.isArray(sw.apis) ? sw.apis : null;
  if (!apis || apis.length === 0) return null;
  const entry = apis.find((a) => a && a.model === model);
  if (!entry) return null; // 无该 model 条目 → 继承 provider
  if (entry.inherit === true || entry.inherit === undefined) return { inherit: true };
  // 可用性/继承分套（1.0.11）：按当天星期选周末或默认档（dayForNow：Date→星期；整数分钟/null→真实时钟）
  const day = dayForNow(nowMinute);
  const availIndependent = entry.availIndependent !== false;
  const enabled = effectiveAvailabilityOf({ enabled: entry.enabled === 'blocked' ? 'blocked' : entry.enabled !== false, weekend: entry.weekend }, day);
  const rawInherited = entry.disabledWindows === undefined || entry.disabledWindows === null;
  const windowsInherited = effectiveWindowsInheritedOf({ windowsInherited: typeof entry.windowsInherited === 'boolean' ? entry.windowsInherited : (!rawInherited ? false : undefined), weekend: entry.weekend }, day);
  return { inherit: false, enabled, availIndependent, windowsInherited, disabledWindows: Array.isArray(entry.disabledWindows) ? entry.disabledWindows : [], weekend: entry.weekend && typeof entry.weekend === 'object' ? entry.weekend : null };
}

/**
 * API 总开关判定（可用性与时段来源解耦）——按 provider+model 两层判定：
 * · 先查 provider 级 switchVerdictOf：provider 不可用（disabled/outside-window/invalid-window；表外 unregistered-auto-on
 * 自动可用）→ 直接不可用——总闸：provider 关（即使某 API 独立设为可用）→ 该 provider 下所有 API 全不可用，
 * provider 禁用时段对其下所有行（含独立行）一律先挡；
 * · provider 可用 → 查该 model 的 API 级覆盖 apiEntryOf：无条目或 inherit:true → 跟 provider（用 provider 判定结果）；
 * · inherit:false → availIndependent=false（1.0.13）＝可用性跟随 provider：总闸判定结果即可用性（pv 已含 provider
 * enabled+时段）；自有独立时段仍生效（窗口约束与可用性来源无关）。availIndependent 缺省/true → 用自己的 enabled 判可用性（独立覆盖）。
 * 时段来源按以下规则：
 * - windowsInherited=true（显式标记，或旧数据 disabledWindows 字段**缺省**）→ 时段继承 provider（直接沿用 pv——pv 已含
 * provider enabled+时段判定，防偷跑：不得判「全天」，否则独立行会绕开 provider 禁用段）；已配时段仅保留不生效；
 * - windowsInherited=false（显式标记，或旧数据字段**存在**含空数组）→ 用自己的时段判（独立且无自有时段＝自己层面无追加限制，
 * provider 总闸时段仍由上方 pv 先挡——即 provider 时段对独立行同样适用）。
 * · 独立中档（enabled:false）不再短路掉时段判定：按上述时段来源继续判——
 * 落在自己生效禁用段内 → outside-window（手选不可救）；段外/无段 → disabled（手选可救）；
 * 继承态在 pv 放行后无段可挡 → disabled。左档仍先于时段短路（hard-disabled）。
 * reason 沿用 switchVerdictOf 的枚举（on/unregistered-auto-on/unmanaged/disabled/hard-disabled/outside-window/invalid-window）。
 * @param {Map|null} switchTable switchTableOf 产物；null＝开关面缺席。
 * @param {{provider: string, model?: string}|null} api 候选 API。
 * @param {number|null} nowMinute 当日分钟；null＝当前本地分钟。
 * @returns {{allowed: boolean, reason: 'on'|'unregistered-auto-on'|'unmanaged'|'disabled'|'outside-window'|'invalid-window'}}
 */
export function apiSwitchVerdictOf(switchTable, api, nowMinute = null) {
  const pv = switchVerdictOf(switchTable, api?.provider, nowMinute);
  if (!pv.allowed) return pv; // provider 总闸关（含 provider 禁用时段）→ 全不可用（独立设置不能 override 总闸）
  const e = apiEntryOf(switchTable, api?.provider, api?.model, nowMinute);
  if (!e || e.inherit) return pv; // 继承 → 跟 provider
  if (e.availIndependent === false) {
    // 可用性跟随 provider（1.0.13 未勾「独立可用性」）：pv 已判总闸与 provider 时段；自有独立时段仍生效
    if (e.windowsInherited) return pv;
    const t = weekendAwareTimeVerdict(switchTimeVerdict, { disabledWindows: e.disabledWindows, weekend: e.weekend }, nowMinute);
    if (!t.within) return { allowed: false, reason: t.reason === 'invalid-window' ? 'invalid-window' : 'outside-window' };
    return pv;
  }
  if (e.enabled === 'blocked') return { allowed: false, reason: 'hard-disabled' }; // API 独立左档：彻底禁用；先于时段短路
  if (e.enabled === false) {
    // API 独立中档：继续时段判定——时段来源规则：
    // windowsInherited:true（显式标记，或旧数据 disabledWindows 字段缺省）＝继承 provider；走到这里 pv 必已放行（provider 总闸含其时段判定已过），
    // 即 provider 禁用段此刻不挡 → 无段可挡 → disabled（手选可救）；windowsInherited:false ＝用自己的 disabledWindows 判
    // （段内 → outside-window 手选不可救；段外/无段 → disabled 手选可救；非法 → invalid-window 与右档同映射）。
    if (e.windowsInherited) return { allowed: false, reason: 'disabled' };
    // API 级独立时段同样走周末感知判定（apis[i].weekend 同构）
    const t = weekendAwareTimeVerdict(switchTimeVerdict, { disabledWindows: e.disabledWindows, weekend: e.weekend }, nowMinute);
    if (!t.within) return { allowed: false, reason: t.reason === 'invalid-window' ? 'invalid-window' : 'outside-window' };
    return { allowed: false, reason: 'disabled' };
  }
  if (e.enabled !== true) return { allowed: false, reason: 'disabled' }; // 其他非 true/false/'blocked' 值（防御）按 disabled 处理
  if (e.windowsInherited) return pv; // 时段继承 provider（字段缺省；pv 已含 provider 时段判定，防偷跑不判全天）
  const t = weekendAwareTimeVerdict(switchTimeVerdict, { disabledWindows: e.disabledWindows, weekend: e.weekend }, nowMinute);
  if (!t.within) return { allowed: false, reason: t.reason === 'invalid-window' ? 'invalid-window' : 'outside-window' };
  return { allowed: true, reason: 'on' };
}

/** 全局池某任务类型的原始条目（未过滤、保序；非法行跳过，缺 model 补空串）。池未配置 → []。
 * enabled 一并带出：池页勾选 false 的行仍占位（顺序不变）但不参与队列（池页与总开关都要勾才亮）。 */
function taskPoolEntries(modelPool, kind) {
  const mp = modelPool && typeof modelPool === 'object' ? modelPool : {};
  const pools = mp.pools && typeof mp.pools === 'object' ? mp.pools : {};
  const list = kind && Array.isArray(pools[kind]) ? pools[kind] : [];
  const rows = [];
  for (const entry of list) {
    if (!entry || typeof entry.provider !== 'string' || entry.provider === '') continue;
    rows.push({
      provider: entry.provider,
      model: typeof entry.model === 'string' ? entry.model : '',
      enabled: entry.enabled !== false,
    });
  }
  return rows;
}

/**
 * 任务类型池候选（有序）：取 modelPool.pools[kind] 按 apiSwitches 过滤，保持池顺序。
 * 表外（apiSwitches 未登记某 provider）→ 该行保留（表外自动可用）；仅表内 enabled:false / 禁用段内剔除。
 * modelPool 为 null → 表缺席 → 无条目可滤，返回空。
 * @returns {{ rows: Array<{provider,model}>, excluded: Array<{provider, model, source, reason}> }}
 * excluded 每项带 source='model-pool'，可直接并入 plan.excludedBySwitch。
 */
export function taskPoolCandidates(modelPool, kind, nowMinute = null) {
  const mp = modelPool && typeof modelPool === 'object' ? modelPool : {};
  const table = switchTableOf(mp);
  const rows = [];
  const excluded = [];
  for (const entry of taskPoolEntries(modelPool, kind)) {
    /** 池页未勾选：该行占位但不进队列（reason='pool-unchecked'，与总开关的 disabled 区分）。 */
    if (entry.enabled === false) {
      excluded.push({ provider: entry.provider, model: entry.model, source: 'model-pool', reason: 'pool-unchecked' });
      continue;
    }
    const v = switchVerdictOf(table, entry.provider, nowMinute);
    if (v.allowed) rows.push({ provider: entry.provider, model: entry.model });
    else excluded.push({ provider: entry.provider, model: entry.model, source: 'model-pool', reason: v.reason });
  }
  return { rows, excluded };
}

// —— 候选规划（全局池决定可用与顺序；池全不可用才兜底） ——

/**
 * 候选规划（纯函数；供 hook-core queuePlanOf 三个分支调用）。
 *
 * poolItems ＝ 全局池[taskKind]（有序）∩ 对话池列（poolSet，null＝不限制）∩ apiSwitches，**保持全局池顺序**；按 provider::model 去重。
 * 总开关判定用 apiSwitchVerdictOf（provider+model 两层；可用性与时段来源解耦）
 * ——provider 总闸关 → 全不可用；provider 开 → 该 model 无覆盖/inherit 跟 provider，inherit=false 用自身 enabled 判可用性，
 * 时段按字段区分：disabledWindows 缺省＝继承 provider 时段，存在（含空数组）＝用自己的时段。
 * fallbackItems ＝ 仅当 poolItems 为空时非空：对 fallbackRequests 逐项过对话池（poolAllowsCandidate）∧ apiSwitches（apiSwitchVerdictOf），
  * **不受必须在全局池约束**（池空时无路可走）；按 provider::model 去重。poolItems 非空 → fallbackItems 恒为 []
 * （允许清单与回落值不再入队）。
 * excludedBySwitch ＝ 任务池候选与兜底候选中被总开关剔除的项 [{provider, model, source, reason}]
 * （reason ∈ unregistered-auto-on|unmanaged|disabled|outside-window|invalid-window；表外自动可用不改判断）；
 * 同 provider+model+source 只记一次。
 * excludedByPool ＝ poolItems 非空时，fallbackRequests 中不在全局池[taskKind]（原始条目，未过滤）的项
 * [{provider, model, source, reason:'not-in-task-pool'}]，同 provider+model+source 只记一次；池空走兜底时不记（兜底本就不受池约束）。
 * excludedBySessionPool ＝ 任务池候选过了开关但被对话池列剔除的行（source='model-pool'）；仅供排障日志，不入可观测决策表
 * （对话池剔除只在 devlog 记一行）。
 *
 * 手选豁免面（leader-slot / request-payload）不经过本函数——由 queuePlanOf 直接 add，恒不过池过滤；开关面按
 * manualPickAvailability（override disabled，不 override 禁用时段；表外 unregistered-auto-on
 * 自动可用，无 override 分支）。
 *
 * @param {{taskKind?: string, modelPool?: object|null, poolSet?: Set<string>|null, switchTable?: Map|null,
 * nowMinute?: number|null, fallbackRequests?: Array<{api: {provider: string, model?: string}, source: string}>}} input
 * @returns {{poolItems: Array<{provider: string, model: string}>, fallbackItems: Array<{api: {provider: string, model: string}, source: string}>,
 * excludedBySwitch: Array<{provider: string, model: string, source: string, reason: string}>,
 * excludedByPool: Array<{provider: string, model: string, source: string, reason: string}>,
 * excludedBySessionPool: Array<{provider: string, model: string, source: string}>}}
 */
export function planCandidates({ taskKind = 'normal', modelPool = null, poolSet = null, switchTable = null, nowMinute = null, fallbackRequests = [] } = {}) {
  const keyOfRow = (r) => `${r.provider}::${r.model ?? ''}`;
  const entries = taskPoolEntries(modelPool, taskKind);
  const excludedBySwitch = [];
  const pushSwitchExcluded = (e) => {
    if (excludedBySwitch.some((x) => x.provider === e.provider && x.model === e.model && x.source === e.source)) return;
    excludedBySwitch.push({ provider: e.provider, model: e.model, source: e.source, reason: e.reason });
  };
  // ① 队列是全的：全局池每一行都进队列，只标有效/无效。
  // 有效＝池页勾选 ∧ 总开关（登记+启用+时段内）；会话池在下一步只把有效改无效，不增条目。
  const excludedBySessionPool = [];
  const poolAll = [];
  const seenPool = new Set();
  for (const entry of entries) {
    const key = keyOfRow(entry);
    if (seenPool.has(key)) continue; // 同 provider::model 只留第一行
    seenPool.add(key);
    let available = true;
    let reason = null;
    if (entry.enabled === false) {
      available = false; reason = 'pool-unchecked';
    } else {
      const v = apiSwitchVerdictOf(switchTable, entry, nowMinute);
      if (!v.allowed) {
        available = false; reason = v.reason;
        pushSwitchExcluded({ provider: entry.provider, model: entry.model, source: 'model-pool', reason: v.reason });
      } else if (!sessionPoolAllows(poolSet, entry.provider, entry.model)) {
        available = false; reason = 'session-pool';
        excludedBySessionPool.push({ provider: entry.provider, model: entry.model, source: 'model-pool' });
      }
    }
    poolAll.push({ api: { provider: entry.provider, model: entry.model }, available, reason });
  }
  const poolKeys = new Set(entries.map(keyOfRow));
  const hasAvailable = poolAll.some((it) => it.available);
  const reqs = Array.isArray(fallbackRequests) ? fallbackRequests : [];
  const fallbackItems = [];
  const excludedByPool = [];
  // ② 池内有有效项：允许清单与回落值不入队；不在全局池的记 not-in-task-pool
  if (hasAvailable) {
    for (const req of reqs) {
      const api = req?.api;
      if (!api?.provider) continue;
      const source = typeof req?.source === 'string' ? req.source : 'allowlist';
      const model = api.model ?? '';
      if (poolKeys.has(`${api.provider}::${model}`)) continue;
      if (excludedByPool.some((e) => e.provider === api.provider && e.model === model && e.source === source)) continue;
      excludedByPool.push({ provider: api.provider, model, source, reason: 'not-in-task-pool' });
    }
    return { poolAll, hasAvailable: true, fallbackItems, excludedBySwitch, excludedByPool, excludedBySessionPool };
  }
  // ③ 池内无有效项：兜底——不受全局池约束，但过对话池与总开关
  const seenFb = new Set();
  for (const req of reqs) {
    const api = req?.api;
    if (!api?.provider) continue;
    const source = typeof req?.source === 'string' ? req.source : 'allowlist';
    if (!poolAllowsCandidate(poolSet, api, source)) continue;
    const v = apiSwitchVerdictOf(switchTable, api, nowMinute);
    if (!v.allowed) { pushSwitchExcluded({ provider: api.provider, model: api.model ?? '', source, reason: v.reason }); continue; }
    const key = keyOfRow(api);
    if (seenFb.has(key)) continue;
    seenFb.add(key);
    fallbackItems.push({ api: { provider: api.provider, model: api.model ?? '' }, source });
  }
  return { poolAll, hasAvailable: false, fallbackItems, excludedBySwitch, excludedByPool, excludedBySessionPool };
}

// —— 池横幅（读 store） ——

/**
 * 启动横幅（plugin attach 时打一次）：`[api-pool] sessions=<n> modelPool=<configured|empty> `；
 * 会话池为空时追加 WARN 明示会话池未配置、过滤 fail-open。返回 { lines } 供测试断言。
 */
export function logPoolsBanner({ sessionCount = 0, modelPoolConfigured = false, log = console.log, warn = console.warn } = {}) {
  const lines = [`[api-pool] sessions=${sessionCount} modelPool=${modelPoolConfigured ? 'configured' : 'empty'}`];
  try { log(lines[0]); } catch { /* 无 console 的极端宿主 */ }
  if (sessionCount === 0) {
    const w = `${lines[0]} WARN: 会话池未配置，过滤 fail-open（会话池不限制任何候选；面板保存后即生成）`;
    lines.push(w);
    try { warn(w); } catch { /* 同上 */ }
  }
  return { lines };
}
