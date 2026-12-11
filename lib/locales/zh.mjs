/**
 * lib/locales/zh.mjs — dsh-api-master 浏览器端文案（简体中文），命名空间 `api-master`。
 *
 * 本文件与 lib/locales/en.mjs 是字典的唯一可读源。宿主浏览器端模块表只认「平台种子词／已物化模块／已登记包工厂」
 * 三类同步 require（数据文件进不来），所以 lib/client.js 内联了一份由本文件生成的副本（ASCII 转义、带标记）；
 * 两边是否一致由 tests/client.test.mjs 逐键比对守住。改文案只改这里，然后运行：
 *
 *   node tests/client.test.mjs --sync-locales
 *
 * 约定：
 *   - 键用点分小写；插值占位符写作 {name}（名字只含字母数字下划线），zh/en 两边同名同数；
 *   - 不放零宽空格（U+200B）与 BOM（U+FEFF）；
 *   - 英文标识（API、provider、agentPreset、Preset、HH:MM、Home/End 等）与方向键/数学符号原样保留；
 *   - 服务端返回的 reason 枚举与错误原文不在这里翻译（前端只把原文当作插值显示）。
 */
export const zh = Object.freeze({
	// —— 共用词：任务类型（模型池三档）、任务池、席位
	"kind.logic": "逻辑型",
	"kind.normal": "普通",
	"kind.multimodal": "多模态",
	"pool.logic": "逻辑型任务",
	"pool.normal": "普通任务",
	"pool.multimodal": "多模态任务",
	"seat.main": "主对话",
	"seat.team": "团队席",
	"seat.task": "任务席",

	// —— 入口（对话输入框右侧）类型标签
	"identity.unset": "点此设定",
	"identity.unknown": "未判定",
	"identity.manualSuffix": " · 手动",
	"identity.roleKind": "{role} · {kind}",
	"identity.hint.unknownSeat": "当前席位的类型（只管本席位，不影响其它席位）——这个会话的席位还判定不了，暂时不能设定；发出一条消息后再点「类型」试试",
	"identity.hint.unset": "点此设定当前席位的类型（只管本席位，不影响其它席位；新会话还没发消息也能先设定，对之后发出的请求生效）",

	// —— 选项卡
	"tab.mapping": "agent 类型映射",
	"switch.title": "API 总开关",
	"tab.preview": "生效预览",

	// —— 共用句与共用片段
	"common.close": "关闭",
	"common.cancel": "取消",
	"common.save": "保存",
	"common.loading": "加载中…",
	"common.refreshModels": "刷新模型清单",
	"common.actionFailed": "操作失败：{error}",
	"common.listSep": "；",
	"common.stale": "（已失效）",
	"common.noModel": "（无模型）",
	"common.dirty": "有未保存的改动",
	"common.catalogStale": "模型库已变化，保存或放弃当前编辑后刷新",
	"common.confirmClose": "有未保存的改动，确定关闭？",
	"name.noModel": "{name}（无模型）",

	// —— 请求层
	"api.noFetch": "当前环境没有 fetch，无法调用 api-master 端点",
	"api.requestFailed": "请求失败：{message}",
	"api.badResponse": "响应格式非法",
	"api.unknownError": "未知错误",

	// —— 普通池与宿主同步提示
	"sync.settings": "普通池已与宿主 subagent-model-selection-settings 同步（保存将写回宿主）",
	"sync.profile": "普通池取自 profile 配置段；宿主 settings 服务不可用，保存仅存本插件，需手动同步",
	"sync.none": "未读取到宿主普通池配置（将使用本插件存储的普通池）",

	// —— 时段：手输校验与「全天」
	"time.allDay": "全天",
	"bound.format": "格式 HH:MM",
	"bound.same": "起止不能相同",

	// —— agent 类型映射：纯函数错误
	"preset.error.nameRequired": "agentPreset 名不能为空",
	"preset.error.duplicate": "「{name}」已在映射中",
	"preset.error.kindInvalid": "任务类型须为 {kinds}",
	"preset.kindSeparator": "／",

	// —— 对话输入框右侧入口
	"entry.apiPool": "API 池",
	"entry.typeLabel": "类型：{label}",
	"entry.noSession": "拿不到会话 id，无法判定类型",

	// —— 本对话 API 权限面板
	"perm.title": "本对话 API 权限 …{tail}",
	"perm.subtitle": "控制本对话可用的 API（按席位）：主对话、团队席、任务席。保存后对新请求生效：请求钩子按本对话允许集过滤候选，无需重启。",
	"perm.useSystem": "使用系统值",
	"perm.inheritHint": "勾选时本对话跟随全局「普通」池；下方三列勾选为继承结果（主对话 ← 全局普通池，团队席 ← 主对话，任务席 ← 团队席），改动任一列即脱离继承。全局普通池尚未保存过时，主对话列按宿主允许清单显示——空池的真实语义是「不限」而不是「全禁」（与模型池页、生效预览同一口径，2026-12-10 修 D1）",
	"perm.unlockedHint": "已解锁：本对话独立配置 API 权限",
	"perm.configureTeam": "团队席 单独配置",
	"perm.configureTask": "任务席 单独配置",
	"perm.configureHint": "不勾选时对应席位继承上一级（团队席 ← 主对话，任务席 ← 团队席，只读镜像）；勾选后可独立编辑",
	"perm.colName": "API 名称",
	"perm.empty": "当前没有已配置凭据的 API",
	"perm.staleProvider": "该 provider 已不在当前 providers 清单中（失效条目）",
	"perm.staleApi": "该 API 已不在当前 providers 清单中（失效条目）",
	"perm.legacyTag": "（旧版 provider 级，勾选任一列即转换：该 provider 旧勾选全部保留为逐 API 勾选）",
	"perm.legacyTitle": "{provider} {seat}（旧版 provider 级：该 provider 全部模型）",
	"perm.legacyAria": "{provider} {seat}（旧版 provider 级）",
	"perm.colTitle": "{name} {seat}",
	"perm.inheritSuffix": "（继承全局普通池；池未配置时＝不限）",
	"perm.reset": "重置为默认",
	"perm.save.done": "已保存（{time}）——已对新请求生效",

	// —— 当前席位类型面板
	"seatType.title": "当前席位类型 …{tail}",
	"seatType.reading": "读取中…",
	"seatType.noVerdict": "暂无判定",
	"seatType.notYet": "尚未判定（本会话还没有发出过请求）",
	"seatType.verdictLine": "{core}（{mode}）",
	"seatType.mode.manual": "手动",
	"seatType.mode.auto": "自动",
	"seatType.currentSeat": "当前席位：{seat}",
	"seatType.seatUnknown": "当前席位未知",
	"seatType.currentVerdict": "当前判定：{verdict}",
	"seatType.pickCaption": "直接指定类型（与模型池三档一致）：",
	"seatType.placeholder": "自动",
	"seatType.inputTitle": "留空＝自动判定；填写＝按角色定位（可从候选下拉选，也可自由输入）。三类型直选请用上方按钮。",
	"seatType.inputAria": "按角色定位当前席位",
	"seatType.hintKnown": "类型决定本席位按「逻辑型／普通／多模态」哪一档取用 API（与模型池设置三档同名同义）：点上方按钮直接指定。也可填角色名按「agent 类型映射」页的映射定位——未映射的角色按普通处理。留空＝自动判定；保存后对新请求生效。",
	"seatType.hintUnknown": "当前席位还判定不了（拿不到这个会话的信息，或身份不属于主对话／团队席／任务席），暂时不能设定；发出一条消息后再点「类型」试试。",
	"seatType.clear": "清空（恢复自动）",
	"seatType.cleared": "已清空：恢复自动判定，对新请求生效",
	"seatType.saved": "已保存：{kind}（手动），对新请求生效",

	// —— 状态徽标 / 最近调用红绿灯 / 三档可用性滑块
	"badge.on": "可用",
	"badge.off": "已关闭",
	"badge.blocked": "彻底禁用",
	"badge.window": "非时段",
	"badge.poolUnchecked": "未勾选",
	"badge.unregistered": "未登记",
	"status.success": "成功",
	"status.error": "失败",
	"status.unknown": "未知（尚未调用）",
	"status.aria": "{name} 最近调用：{state}{time}",
	"status.timeParen": "（{time}）",
	"avail.blocked": "彻底禁用",
	"avail.off": "不可用",
	"avail.on": "可用",
	"avail.readOnlyTitle": "{owner} 可用性：{value}（只读——镜像 provider / 总闸档位；总闸在上一行修改）",
	"avail.title": "{owner} 可用性三档：× 彻底禁用／空 不可用／✓ 可用。点击刻度即切到该档；拖把手亦可；键盘 ←/→ 逐档、Home/End 两端",
	"avail.aria": "{owner} 可用性（三档滑块）",

	// —— 侧栏入口与模型池面板外壳
	"settings.title": "模型池设置",
	"settings.entryNarrow": "池",
	"settings.subtitle": "最终可用 = 任务池顺序 ∩ 会话池 ∩ 总开关（开启且在时段内）；未映射的 agent 按普通任务处理",
	"tablist.aria": "模型池设置分区",
	"kill.label": "停用插件",
	"kill.checkboxTitle": "停用后所有请求直通原生流（池/开关配置暂不生效）；再次点击恢复",
	"kill.banner": "插件已停用——请求直通原生流，池/开关配置暂不生效",
	"kill.toggleFailed": "停用开关切换失败：{error}",
	"kill.disabledToast": "插件已停用：所有请求直通原生流，池/开关配置暂不生效；恢复请再切回",
	"kill.enabledToast": "插件已恢复：钩子恢复按模型池配置拦截请求",
	"silent.label": "静默重试提示",
	"silent.checkboxTitle": "默认开启：API 重试过程中的尝试与失败提示不显示在对话里；取消勾选后这些提示会显示在对话里（不影响池/开关功能与配置保存）",
	"silent.hint": "默认开启；取消勾选后，API 重试过程中的尝试与失败提示会显示在对话里",
	"silent.toggleFailed": "静默重试提示切换失败：{error}",
	"silent.onToast": "已静默：重试过程中的 API 尝试提示不再显示在对话里",
	"silent.offToast": "已恢复显示：重试过程中的 API 尝试提示重新显示在对话里",

	// —— 保存与加载结果
	"save.cleaned": "已清理 {count} 个已下架条目。",
	"save.doneAt": "已保存（{time}）。",
	"save.poolFailed": "模型池未保存：{error}",
	"save.allowedWritten": "普通池已写回宿主（allowedModels.set 成功）",
	"save.allowedFailed": "普通池写回失败：{error}",
	"save.presetSaved": "Preset 映射已保存",
	"save.presetFailed": "Preset 映射未保存：{error}",
	"save.presetMapFailed": "Preset 任务类型映射未保存：{error}",
	"save.presetUnsafe": "Preset 任务类型映射未保存：服务端读取失败时保存会以当前编辑态覆盖服务端全量映射。",
	"save.otherChangesSaved": "其他改动已保存。重新打开面板待映射加载成功后再改映射。",
	"save.poolSavedAllowedWritten": "模型池已保存；普通池已写回宿主",
	"save.poolSavedAllowedFailed": "模型池已保存；普通池写回失败：{error}",
	"save.allowedWriteFailed": "普通池写回宿主失败：{error}（模型池与 Preset 映射已保存在本插件存储）",
	"save.presetNote": "Preset 任务类型映射已保存",
	"save.allowedSynced": "普通池已写回宿主 subagent-model-selection-settings（双向同步）",
	"save.pluginOnly": "{reason}（仅本插件存储，需手动同步）",
	"save.settingsUnavailable": "宿主 settings 端点不可用",
	"preset.loadFailed": "Preset 任务类型映射加载失败：{error}",

	// —— 时段控件：滑块、手输框、段芯片、增删
	"seg.side.start": "起点",
	"seg.side.end": "终点",
	"seg.sliderTitle": "拖动调整禁用段 {index} {side}（{time}）；键盘：←/→ 5 分钟，PgUp/PgDn 1 小时",
	"seg.providerSliderAria": "{provider} 禁用段 {index} {side}（{time}）",
	"seg.apiSliderAria": "{name} 禁用段 {index} {side}（{time}）",
	"seg.boundAria": "禁用段 {index} {side}",
	"seg.boundTitle": "直接输入时刻 HH:MM（输全即生效；回车或离开输入框做校验）",
	"seg.toggleStopped": "该时段已停用（勾选恢复生效）",
	"seg.toggleActive": "停用该时段（不删除，可再勾回）",
	"seg.toggleAria": "{owner} 禁用段 {index} 停用",
	"seg.chipLabel": "禁用段 {index}",
	"seg.stoppedTitle": "已停用：不参与判定（不生效，效果等同删除但数据保留；勾选左侧复选框恢复）",
	"seg.stoppedTag": "已停用",
	"seg.removeTitle": "删除该禁用时段",
	"seg.removeAria": "{owner} 删除禁用段 {index}（{range}）",
	"seg.addTitle": "新增一个禁用时段（默认落在最空的 4 小时）",
	"seg.addAria": "{provider} 新增禁用时段",
	"seg.addApiAria": "{name} 新增禁用时段",
	"seg.addButton": "+ 禁用时段",
	"time.providerAvailable": "{provider} 可用时段：{ranges}",
	"time.apiInherited": "{name} 时段继承自 provider：{ranges}",
	"time.apiAvailable": "{name} 可用时段：{ranges}",

	// —— API 总开关页
	"switch.count": "共 {count} 个 provider",
	"switch.hint": "完整列出所有已注册的 API，每个 provider 一行、默认勾选；新加的 provider 自动出现在末尾。打勾＝启用，取消勾选＝禁用，只写你改过的行。时间条：绿＝可用、灰斜纹＝禁用；点「+ 禁用时段」加一段并拖两端滑块改边界，可多段、可跨零点；无禁用段＝全天可用。",
	"switch.empty": "当前没有已注册的 API",
	"switch.collapseTitle": "折叠 {provider} 的 API 列表",
	"switch.expandTitle": "展开 {provider} 的 API 列表（{count} 个 API）",
	"switch.collapseAria": "{provider} {action} API 列表",
	"switch.actionCollapse": "折叠",
	"switch.actionExpand": "展开",
	"switch.apiCountTitle": "{count} 个 API，其中 {independent} 个独立设置",
	"switch.apiCount": "{count} 个 API，{independent} 个独立",

	// —— 总开关页里的 API 行
	"api.modelStaleSuffix": "（模型已失效）",
	"api.windows": "时段",
	"api.windowsInheritedTitle": "时段：继承 provider 禁用时段（点按切为独立设置）",
	"api.windowsOwnTitle": "时段：独立设置（点按切回继承 provider；不影响可用性）",
	"api.windowsAria": "{name} 时段{mode}（切换）",
	"api.windowsModeInherited": "继承 provider",
	"api.windowsModeOwn": "独立设置",

	// —— 三池页
	"pool.sectionTitle": "{pool}用的 API（固定位置平铺；拖动 ⋮⋮ 调整 API 顺序，可跨 provider；勾选＝入池参与队列且不移动行）",
	"pool.countEmpty": "固定位置平铺展示",
	"pool.count": "已勾选 {checked} / 共 {total} 项（固定位置平铺：勾选不移动行；拖动 ⋮⋮ 调整 API 顺序，可跨 provider）",
	"pool.dragHandle": "拖动排序 {name}",
	"pool.handleGrabbedTitle": "已拿起（键盘：↑/↓ 移动一位，Enter/Space/Esc 放下；鼠标仍可直接拖整行）",
	"pool.handleTitle": "拖动排序（键盘：Enter/Space 拿起后 ↑/↓ 移动一位、Enter 放下；或直接 Alt+↑/↓ 移动一位）",
	"pool.checkboxStaleTitle": "{name}（模型已下架，不可勾选与排序）",
	"pool.checkboxNoModelTitle": "{provider} 未列出任何模型，无法勾选",
	"pool.checkedTitle": "已在{pool}启用（取消勾选保留原位但不参与队列）",
	"pool.uncheckedTitle": "未在{pool}启用（勾选原位启用并参与队列，行不移动）",
	"pool.checkboxAria": "{name} {pool}启用",
	"pool.modelDelisted": "（模型已下架）",
	"pool.badgeTitle": "总开关判定：{verdict}（在 API 总开关页修改）",
	"pool.badgeUncheckedTitle": "池页未勾选：本行不参与队列（勾选后还需总开关可用）",

	// —— agent 类型映射页
	"preset.heading": "agent 与任务类型的对应关系",
	"preset.hint": "未列出的 agent 按普通任务处理；带图片的请求自动按多模态处理",
	"preset.unloaded": "映射尚未从服务端加载成功（原因见上方提示）；未改动本节时保存不会覆盖服务端已有映射",
	"preset.empty": "尚无映射；未列出的 agent 按普通任务处理",
	"preset.namePlaceholder": "agentPreset 名",
	"preset.nameTitle": "agentPreset 名（如 reviewer），必填；presets.list 可给出候选时可从下拉选",
	"preset.pickerTitle": "从宿主已注册的 agentPreset 里选一个填入左边输入框",
	"preset.pickerAria": "选择 agentPreset",
	"preset.pickerPlaceholder": "— 选 agentPreset —",
	"preset.pickerUnavailable": "（宿主未提供候选列表，直接输入名字）",
	"preset.mappedOption": "{name}（已归{kind}）",
	"preset.addKindTitle": "新映射归入哪一类任务",
	"preset.addKindAria": "新映射的任务类型",
	"preset.addButton": "添加映射",
	"preset.groupAria": "{name} 任务类型",
	"preset.removeTitle": "删除该映射",
	"preset.removeAria": "删除 {name} 的映射",

	// —— 生效预览
	"preview.hint": "这是当前配置的计算结果，只读。改配置请到对应选项卡。",
	"preview.chatLabel": "查看对话",
	"preview.chatTitle": "选择一个已配会话池的对话，看会话池把候选收窄成什么",
	"preview.chatAria": "预览对话",
	"preview.noChat": "不选（只看全局池；已配对话 {count} 个）",
	"preview.seatTitle": "按席位取会话池的哪一列",
	"preview.seatAria": "预览席位",
	"preview.count": "可用 {usable} / 共 {total}",
	"preview.countFiltered": "池内可用 {base} → 过会话池后 {usable}",
	"preview.emptyGlobal": "该类任务当前无可用 API",
	"preview.emptyChat": "该对话下这类任务无可用 API（会话池把候选收窄为空）"
});
