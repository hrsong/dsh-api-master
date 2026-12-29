/**
 * dsh-api-master — DSH 宿主插件：全局模型池 + 每对话 API 权限池 + LLM 请求前置钩子
 *
 * Copyright (c) 2026 hrsong
 * SPDX-License-Identifier: MIT
 * License text: see LICENSE in the package root.
 */
/**
 * lib/client.js — 本对话 API 权限面板与模型池设置面板的浏览器端插件。
 *
 * 面板一：本对话 API 权限（conversation.input.right / conversation.input.overlay 槽位）
 * - 顶部开关 使用系统值（默认勾选）：勾选时下方全部灰显禁用（opacity .45＋pointer-events none）；取消后解锁。
 * - 解锁后两个选项行：团队席 单独配置、任务席 单独配置（各带勾选框，默认不勾）。
 * - 表格：每行＝API 名称列＋三列勾选框（主对话｜团队席｜任务席；行高 32px、名称列左对齐、三列居中）；
 * 勾选框内部 label 传空串（列头已表意），语义放 title；避免长 label 撑破 72px 列。
 * - 勾选粒度为 API：行＝全量 provider×model（providers[].models），按 provider 分组——provider 名做组头，
 * 组内每 model 一行、显示 `provider · model`；勾选值写 `provider::model` 键（name 字段为显示标签，不参与匹配）；
 * useSystem=true 时主对话列按 provider::model 镜像全局普通池条目；
 * - provider 级旧行（存储行值不含 `::`）＝组头级勾选：组头三列勾选框值＝裸 provider（语义＝该 provider 全部 model，
 * 匹配层向后兼容），组头标注旧版 provider 级、保存后转换为逐 API 勾选；
 * 用户点组头勾选框即把该 provider 全部 model 行固化为此状态（touched），保存不再写旧行；
 * 未触碰直接保存则旧行原样保留（服务端 normalize 不改写）；
 * - 继承语义：configureTeam 不勾 → 团队席列灰显（镜像主对话列勾选状态，只读）；勾选 → 可独立编辑。
 * - 底部：重置为默认（调 pool.clear）＋保存（调 pool.set）＋取消；保存成功面板内 toast 提示。
 *
 * 徽标与生效：按钮小徽标＝当前会话非系统默认（存储槽位存在且 useSystem=false）时显示。
 * 保存落存储后，请求钩子在每次队列维护时现读会话池，候选＝任务池∩会话池∩开关；对新请求生效、无需重启。
 *
 * 面板二：模型池设置（sidebar.footer.action 槽位，独立浮层 createPortal+fixed+遮罩+min(720px,94vw)）
 * - API 总开关页（provider 分块两层）：完整列出所有已注册 provider（providers.list 原序，不排序），
 * 每 provider 一个可折叠块——块头 [▶/▼] [勾选] [provider] [计数 N 个 API，M 个独立] [provider 级 24h 时间条]，
 * 块内列出该 provider 全部 model 的 API 行（来自 providers[].models，未在池也列出）：[继承/独立 checkbox] [model 名]
 * [勾选] [API 级时间条]。继承态＝勾选与时间条显示 provider 的值但只读（disabled、opacity .6，title 继承自 provider）；
 * 独立态＝可编辑该 API 自己的 enabled/disabledWindows。provider 勾选＝总闸：取消勾选 → 其下所有 API 全不可用
 * （独立设置只能 override 时段，不能 override provider 总闸）；provider 未勾时 API 行整块灰显。折叠默认＝勾选展开、未勾
 * 折叠；用户手动展开/折叠记 expandedOverrides，不随勾选状态被顶回。
 * provider 级时间条绿＝可用、灰斜纹＝禁用段；+ 禁用时段成对滑块（role=slider，键盘可调）改边界，可多段可跨零点，
 * 存 `disabledWindows` 列表；段标签芯片里的起止时刻为两枚可手输文本框（允许手动输入起止时刻，精度更高；
 * 文本构成完整合法 HH:MM 即刻写回，时间条灰块与滑块把手当场跟随；输到一半不写回，blur/Enter 做最终校验与归一，
 * 与滑块同一数据源、互相跟随）；
 * API 级覆盖存 `apis: [{model, inherit, enabled?, disabledWindows?}]`（服务端 validate/normalize 同口径）。
 * - 时段停用：每条段标签芯片带一个开关（取消勾选＝停用，不删除、数据保留；勾回＝恢复生效）；
 * 停用段判定时当不存在（与服务端 enabled:false 同口径）。配色＝绿底＋斜杠（叠斜杠纹理与纯绿可用段区分、
 * 与灰斜纹禁用段靠底色区分）；芯片另有已停用文字标签＋aria-disabled，不只靠颜色。
 * 存储形态：启用的段仍写 "HH:MM-HH:MM" 字符串（旧版本可读），停用的段写 {start,end,enabled:false} 对象。
 * - 时段按序号缓存：服务端在每次保存后按 cacheKey＝provider::model（provider 级＝provider::_provider_）逐槽位记下
 * 每个序号上出现过的时段，随 modelPool.get 下发（可选键 disabledWindowCache）；面板加载时读入，并把
 * 当前在表时段补进同序号槽；点 + 禁用时段时新段落在第 N 个序号，缓存有第 N 槽则预填（用户可改），
 * 没有才落默认 02:00-06:00。编辑过程中每次写入时段都同步记进本地缓存（删了在本次编辑内再加也能回填）；
 * 缓存不随保存提交，由服务端自推导（面板提交的 disabledWindowCache 一律忽略）。
 * - 三类任务池页（逻辑型/普通/多模态，池名可改、可勾选、可拖动排序）：完整展示所有已注册 provider × model
 * （providers[].models，服务端 collectProviders 经 llm.listModels 取），每行 [⋮⋮ 手柄] [勾选] [provider · model] [状态徽标]；
 * 勾选＝入池（不在池追加到末尾，取消置 enabled=false 保留顺序）；已勾选项按池顺序排上方、整行 draggable 拖动排序
 * （手柄为可见示意），未勾选项灰显在下方按名称序；
 * 添加 API 表单、▲▼ 箭头、× 删除均已移除；
 * - 普通任务池双向同步：加载时普通池＝宿主 subagent-model-selection-settings 的 allowedModels
 * （经服务端 allowedModels.get，真源优先；settings 缺席回退读 profile 段）；保存时普通池
 * 导出为 allowedModels 写回（新池为真源）；写回不可用如实提示仅本插件存储、需手动同步。
 * - 判定语义：最终可用 ＝ 任务池顺序 ∩ 会话池 ∩ (总开关 enabled && 不在禁用段内)。
 *
 * 面板三：Preset 任务类型映射页（模型池设置弹层独立选项卡 agent 类型映射）
 * - 服务端：presetTaskMap.get（返回 { map, taskKinds }，map 只有用户改过的键）、presetTaskMap.set
 * （整表覆盖写 `{ map: { "<preset>": logic|normal|multimodal } }`，校验失败 400；登记表里没有的新键 400）、
 * presets.list（宿主预设登记表 `{ source:'host'|'unavailable', presets:[{ id, name?, description?, broken?, kind, source, defaultKind }] }`）；
 * 钩子读取 hook-core.mjs reader.presetTaskMap()＋reqCtx.presetDefaults，判定 api-pool.mjs taskKindOf。
 * - 页面：行＝登记表全部在册预设 ∪ 用户文件已有键（presetMapRows），按 agent 名码点序，一行一条
 * （preset 名＋三选一 radiogroup 逻辑型／普通／多模态＋仅旧键出删除）；没有「添加映射」行。
 * - 默认类型由服务端按特征词现算（kind/source/defaultKind），前端不另算；用户改过的才进 map 落盘，
 * 改回默认值＝该键移除（setPresetMappingKind）；在册预设的行不可删。
 * - 语义提示（页标题下小字）：每个已注册 agent 都有自动默认；改过的才保存；带图片的请求自动按多模态处理。
 * - 加载：弹层打开时与三法并行拉 presetTaskMap.get＋presets.list 回填。
 * - 保存：沿用弹层保存按钮，并行追加 presetTaskMap.set（参数 `{ map }`）；失败走弹层 error（role=alert）。
 * 防误覆盖：get 未成功且用户未改动本节时不发 set（避免用空表覆盖服务端映射）。
 * - 三选一控件：primitives 包无 Select，按宿主惯例回落为三个带 aria 的按钮（role=radiogroup/radio＋aria-checked），
 * 视觉沿用池行（MP.poolRow/MP.delBtn）。
 */
window.__ModuleLoader__.load({
	id: "dsh-api-master",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		let react_dom = require("react-dom");
		let react_jsx_runtime = require("react/jsx-runtime");
		let _deepseek_ai_dsh_client_ui_primitives = require("@deepseek-ai/dsh-client-ui-primitives");
		const jsx = react_jsx_runtime.jsx;
		const jsxs = react_jsx_runtime.jsxs;
		/** 面板独立浮层：portal 到 document.body——槽位容器在 composer 内部、祖先可能带
 * transform（position:fixed 的包含块被限制成窄带），宿主 Modal 的 dialog 又固定
 * width:min(380px,100%)，两者叠加会使面板被压窄。portal 到 body 后 fixed 相对视口，
 * 居中＋遮罩不再受槽位布局约束（独立浮层）。 */
		const createPortal = react_dom.createPortal;

		/* ---------- 多语言：接入 DSH 内置 locale 机制，命名空间 api-master ----------
 * 字典唯一可读源＝lib/locales/zh.mjs ＋ lib/locales/en.mjs。浏览器端模块表只认「平台种子词／已物化模块／
 * 已登记包工厂」三类同步 require（宿主 dsh-client-modules src/client/system.ts makeRequire），数据文件进不来，
 * 故这里内联一份由字典生成的 ASCII 转义副本（官方带 locale 的插件同为内联字典）。两份是否一致由
 * 由仓库内的 locale 同步脚本逐键比对守住；改文案只改 lib/locales/*.mjs 再重新生成本段。
 * 取词一律经 t(key, params)：
 * - 槽位组件由宿主合成 t 标准席（槽位登记带 locale: NS；语言切换时出口按 locale 版本号重绘）；
 * - 槽位外的代码用模块级 defaultT（apply 后＝ctx.locale.bind(NS)，每次调用现读宿主当前语言）；
 * - React state 里只存消息描述符（msg）或字典键，不存已翻译的字符串——已挂载的面板才会跟着语言切换重绘。 */
		/* locales:inline-begin - generated from lib/locales/zh.mjs + lib/locales/en.mjs (ASCII-escaped); do not edit by hand; regenerate via the repo locale sync script */
		const NS = "api-master";
		const zh = Object.freeze({
			"kind.logic": "\u903b\u8f91\u578b",
			"kind.normal": "\u666e\u901a",
			"kind.multimodal": "\u591a\u6a21\u6001",
			"pool.logic": "\u903b\u8f91\u578b\u4efb\u52a1",
			"pool.normal": "\u666e\u901a\u4efb\u52a1",
			"pool.multimodal": "\u591a\u6a21\u6001\u4efb\u52a1",
			"seat.main": "\u4e3b\u5bf9\u8bdd",
			"seat.team": "\u56e2\u961f\u5e2d",
			"seat.task": "\u4efb\u52a1\u5e2d",
			"identity.unset": "\u70b9\u6b64\u8bbe\u5b9a",
			"identity.unknown": "\u672a\u5224\u5b9a",
			"identity.manualSuffix": " \u00b7 \u624b\u52a8",
			"identity.roleKind": "{role} \u00b7 {kind}",
			"identity.hint.unknownSeat": "\u5f53\u524d\u5e2d\u4f4d\u7684\u7c7b\u578b\uff08\u53ea\u7ba1\u672c\u5e2d\u4f4d\uff0c\u4e0d\u5f71\u54cd\u5176\u5b83\u5e2d\u4f4d\uff09\u2014\u2014\u8fd9\u4e2a\u4f1a\u8bdd\u7684\u5e2d\u4f4d\u8fd8\u5224\u5b9a\u4e0d\u4e86\uff0c\u6682\u65f6\u4e0d\u80fd\u8bbe\u5b9a\uff1b\u53d1\u51fa\u4e00\u6761\u6d88\u606f\u540e\u518d\u70b9\u300c\u7c7b\u578b\u300d\u8bd5\u8bd5",
			"identity.hint.unset": "\u70b9\u6b64\u8bbe\u5b9a\u5f53\u524d\u5e2d\u4f4d\u7684\u7c7b\u578b\uff08\u53ea\u7ba1\u672c\u5e2d\u4f4d\uff0c\u4e0d\u5f71\u54cd\u5176\u5b83\u5e2d\u4f4d\uff1b\u65b0\u4f1a\u8bdd\u8fd8\u6ca1\u53d1\u6d88\u606f\u4e5f\u80fd\u5148\u8bbe\u5b9a\uff0c\u5bf9\u4e4b\u540e\u53d1\u51fa\u7684\u8bf7\u6c42\u751f\u6548\uff09",
			"tab.mapping": "agent \u7c7b\u578b\u6620\u5c04",
			"switch.title": "API \u603b\u5f00\u5173",
			"tab.preview": "\u751f\u6548\u9884\u89c8",
			"common.close": "\u5173\u95ed",
			"common.cancel": "\u53d6\u6d88",
			"common.save": "\u4fdd\u5b58",
			"common.loading": "\u52a0\u8f7d\u4e2d\u2026",
			"common.refreshModels": "\u5237\u65b0\u6a21\u578b\u6e05\u5355",
			"common.actionFailed": "\u64cd\u4f5c\u5931\u8d25\uff1a{error}",
			"common.listSep": "\uff1b",
			"common.stale": "\uff08\u5df2\u5931\u6548\uff09",
			"common.noModel": "\uff08\u65e0\u6a21\u578b\uff09",
			"common.dirty": "\u6709\u672a\u4fdd\u5b58\u7684\u6539\u52a8",
			"common.catalogStale": "\u6a21\u578b\u5e93\u5df2\u53d8\u5316\uff0c\u4fdd\u5b58\u6216\u653e\u5f03\u5f53\u524d\u7f16\u8f91\u540e\u5237\u65b0",
			"common.confirmClose": "\u6709\u672a\u4fdd\u5b58\u7684\u6539\u52a8\uff0c\u786e\u5b9a\u5173\u95ed\uff1f",
			"name.noModel": "{name}\uff08\u65e0\u6a21\u578b\uff09",
			"api.noFetch": "\u5f53\u524d\u73af\u5883\u6ca1\u6709 fetch\uff0c\u65e0\u6cd5\u8c03\u7528 api-master \u7aef\u70b9",
			"api.requestFailed": "\u8bf7\u6c42\u5931\u8d25\uff1a{message}",
			"api.badResponse": "\u54cd\u5e94\u683c\u5f0f\u975e\u6cd5",
			"api.unknownError": "\u672a\u77e5\u9519\u8bef",
			"sync.settings": "\u666e\u901a\u6c60\u5df2\u4e0e\u5bbf\u4e3b subagent-model-selection-settings \u540c\u6b65\uff08\u4fdd\u5b58\u5c06\u5199\u56de\u5bbf\u4e3b\uff09",
			"sync.profile": "\u666e\u901a\u6c60\u53d6\u81ea profile \u914d\u7f6e\u6bb5\uff1b\u5bbf\u4e3b settings \u670d\u52a1\u4e0d\u53ef\u7528\uff0c\u4fdd\u5b58\u4ec5\u5b58\u672c\u63d2\u4ef6\uff0c\u9700\u624b\u52a8\u540c\u6b65",
			"sync.none": "\u672a\u8bfb\u53d6\u5230\u5bbf\u4e3b\u666e\u901a\u6c60\u914d\u7f6e\uff08\u5c06\u4f7f\u7528\u672c\u63d2\u4ef6\u5b58\u50a8\u7684\u666e\u901a\u6c60\uff09",
			"time.allDay": "\u5168\u5929",
			"bound.format": "\u683c\u5f0f HH:MM",
			"bound.same": "\u8d77\u6b62\u4e0d\u80fd\u76f8\u540c",
			"entry.apiPool": "API \u6c60",
			"entry.typeLabel": "\u7c7b\u578b\uff1a{label}",
			"entry.noSession": "\u62ff\u4e0d\u5230\u4f1a\u8bdd id\uff0c\u65e0\u6cd5\u5224\u5b9a\u7c7b\u578b",
			"perm.title": "\u672c\u5bf9\u8bdd API \u6743\u9650 \u2026{tail}",
			"perm.subtitle": "\u63a7\u5236\u672c\u5bf9\u8bdd\u53ef\u7528\u7684 API\uff08\u6309\u5e2d\u4f4d\uff09\uff1a\u4e3b\u5bf9\u8bdd\u3001\u56e2\u961f\u5e2d\u3001\u4efb\u52a1\u5e2d\u3002\u4fdd\u5b58\u540e\u5bf9\u65b0\u8bf7\u6c42\u751f\u6548\uff1a\u8bf7\u6c42\u94a9\u5b50\u6309\u672c\u5bf9\u8bdd\u5141\u8bb8\u96c6\u8fc7\u6ee4\u5019\u9009\uff0c\u65e0\u9700\u91cd\u542f\u3002",
			"perm.saveBlocked": "\u81f3\u5c11\u4fdd\u7559\u4e00\u4e2a\u53ef\u7528\u7684 API\uff1a\u5168\u90e8\u53d6\u6d88\u4f1a\u5bfc\u81f4\u672c\u5bf9\u8bdd\u65e0\u6cd5\u53d1\u9001\u8bf7\u6c42",
			"perm.useSystem": "\u4f7f\u7528\u7cfb\u7edf\u503c",
			"perm.inheritHint": "\u52fe\u9009\u65f6\u672c\u5bf9\u8bdd\u8ddf\u968f\u5168\u5c40\u300c\u666e\u901a\u300d\u6c60\uff1b\u4e0b\u65b9\u4e09\u5217\u52fe\u9009\u4e3a\u7ee7\u627f\u7ed3\u679c\uff08\u4e3b\u5bf9\u8bdd \u2190 \u5168\u5c40\u666e\u901a\u6c60\uff0c\u56e2\u961f\u5e2d \u2190 \u4e3b\u5bf9\u8bdd\uff0c\u4efb\u52a1\u5e2d \u2190 \u56e2\u961f\u5e2d\uff09\uff0c\u6539\u52a8\u4efb\u4e00\u5217\u5373\u8131\u79bb\u7ee7\u627f\u3002\u5168\u5c40\u666e\u901a\u6c60\u5c1a\u672a\u4fdd\u5b58\u8fc7\u65f6\uff0c\u4e3b\u5bf9\u8bdd\u5217\u6309\u5bbf\u4e3b\u5141\u8bb8\u6e05\u5355\u663e\u793a\u2014\u2014\u7a7a\u6c60\u7684\u771f\u5b9e\u8bed\u4e49\u662f\u300c\u4e0d\u9650\u300d\u800c\u4e0d\u662f\u300c\u5168\u7981\u300d\uff08\u4e0e\u6a21\u578b\u6c60\u9875\u3001\u751f\u6548\u9884\u89c8\u540c\u4e00\u53e3\u5f84\uff09",
			"perm.unlockedHint": "\u5df2\u89e3\u9501\uff1a\u672c\u5bf9\u8bdd\u72ec\u7acb\u914d\u7f6e API \u6743\u9650",
			"perm.configureTeam": "\u56e2\u961f\u5e2d \u5355\u72ec\u914d\u7f6e",
			"perm.configureTask": "\u4efb\u52a1\u5e2d \u5355\u72ec\u914d\u7f6e",
			"perm.configureHint": "\u4e0d\u52fe\u9009\u65f6\u5bf9\u5e94\u5e2d\u4f4d\u7ee7\u627f\u4e0a\u4e00\u7ea7\uff08\u56e2\u961f\u5e2d \u2190 \u4e3b\u5bf9\u8bdd\uff0c\u4efb\u52a1\u5e2d \u2190 \u56e2\u961f\u5e2d\uff0c\u53ea\u8bfb\u955c\u50cf\uff09\uff1b\u52fe\u9009\u540e\u53ef\u72ec\u7acb\u7f16\u8f91",
			"perm.colName": "API \u540d\u79f0",
			"perm.empty": "\u5f53\u524d\u6ca1\u6709\u5df2\u914d\u7f6e\u51ed\u636e\u7684 API",
			"perm.staleProvider": "\u8be5 provider \u5df2\u4e0d\u5728\u5f53\u524d providers \u6e05\u5355\u4e2d\uff08\u5931\u6548\u6761\u76ee\uff09",
			"perm.staleApi": "\u8be5 API \u5df2\u4e0d\u5728\u5f53\u524d providers \u6e05\u5355\u4e2d\uff08\u5931\u6548\u6761\u76ee\uff09",
			"perm.legacyTag": "\uff08\u65e7\u7248 provider \u7ea7\uff0c\u52fe\u9009\u4efb\u4e00\u5217\u5373\u8f6c\u6362\uff1a\u8be5 provider \u65e7\u52fe\u9009\u5168\u90e8\u4fdd\u7559\u4e3a\u9010 API \u52fe\u9009\uff09",
			"perm.legacyTitle": "{provider} {seat}\uff08\u65e7\u7248 provider \u7ea7\uff1a\u8be5 provider \u5168\u90e8\u6a21\u578b\uff09",
			"perm.legacyAria": "{provider} {seat}\uff08\u65e7\u7248 provider \u7ea7\uff09",
			"perm.colTitle": "{name} {seat}",
			"perm.inheritSuffix": "\uff08\u7ee7\u627f\u5168\u5c40\u666e\u901a\u6c60\uff1b\u6c60\u672a\u914d\u7f6e\u65f6\uff1d\u4e0d\u9650\uff09",
			"perm.reset": "\u91cd\u7f6e\u4e3a\u9ed8\u8ba4",
			"perm.save.done": "\u5df2\u4fdd\u5b58\uff08{time}\uff09\u2014\u2014\u5df2\u5bf9\u65b0\u8bf7\u6c42\u751f\u6548",
			"seatType.title": "\u5f53\u524d\u5e2d\u4f4d\u7c7b\u578b \u2026{tail}",
			"seatType.reading": "\u8bfb\u53d6\u4e2d\u2026",
			"seatType.noVerdict": "\u6682\u65e0\u5224\u5b9a",
			"seatType.notYet": "\u5c1a\u672a\u5224\u5b9a\uff08\u672c\u4f1a\u8bdd\u8fd8\u6ca1\u6709\u53d1\u51fa\u8fc7\u8bf7\u6c42\uff09",
			"seatType.verdictLine": "{core}\uff08{mode}\uff09",
			"seatType.mode.manual": "\u624b\u52a8",
			"seatType.mode.auto": "\u81ea\u52a8",
			"seatType.currentSeat": "\u5f53\u524d\u5e2d\u4f4d\uff1a{seat}",
			"seatType.seatUnknown": "\u5f53\u524d\u5e2d\u4f4d\u672a\u77e5",
			"seatType.currentVerdict": "\u5f53\u524d\u5224\u5b9a\uff1a{verdict}",
			"seatType.pickCaption": "\u76f4\u63a5\u6307\u5b9a\u7c7b\u578b\uff08\u4e0e\u6a21\u578b\u6c60\u4e09\u6863\u4e00\u81f4\uff09\uff1a",
			"seatType.placeholder": "\u81ea\u52a8",
			"seatType.inputTitle": "\u7559\u7a7a\uff1d\u81ea\u52a8\u5224\u5b9a\uff1b\u586b\u5199\uff1d\u6309\u89d2\u8272\u5b9a\u4f4d\uff08\u53ef\u4ece\u5019\u9009\u4e0b\u62c9\u9009\uff0c\u4e5f\u53ef\u81ea\u7531\u8f93\u5165\uff09\u3002\u4e09\u7c7b\u578b\u76f4\u9009\u8bf7\u7528\u4e0a\u65b9\u6309\u94ae\u3002",
			"seatType.inputAria": "\u6309\u89d2\u8272\u5b9a\u4f4d\u5f53\u524d\u5e2d\u4f4d",
			"seatType.hintKnown": "\u7c7b\u578b\u51b3\u5b9a\u672c\u5e2d\u4f4d\u6309\u300c\u903b\u8f91\u578b\uff0f\u666e\u901a\uff0f\u591a\u6a21\u6001\u300d\u54ea\u4e00\u6863\u53d6\u7528 API\uff08\u4e0e\u6a21\u578b\u6c60\u8bbe\u7f6e\u4e09\u6863\u540c\u540d\u540c\u4e49\uff09\uff1a\u70b9\u4e0a\u65b9\u6309\u94ae\u76f4\u63a5\u6307\u5b9a\u3002\u4e5f\u53ef\u586b\u89d2\u8272\u540d\u6309\u300cagent \u7c7b\u578b\u6620\u5c04\u300d\u9875\u7684\u6620\u5c04\u5b9a\u4f4d\u2014\u2014\u672a\u6620\u5c04\u7684\u89d2\u8272\u6309\u666e\u901a\u5904\u7406\u3002\u7559\u7a7a\uff1d\u81ea\u52a8\u5224\u5b9a\uff1b\u4fdd\u5b58\u540e\u5bf9\u65b0\u8bf7\u6c42\u751f\u6548\u3002",
			"seatType.hintUnknown": "\u5f53\u524d\u5e2d\u4f4d\u8fd8\u5224\u5b9a\u4e0d\u4e86\uff08\u62ff\u4e0d\u5230\u8fd9\u4e2a\u4f1a\u8bdd\u7684\u4fe1\u606f\uff0c\u6216\u8eab\u4efd\u4e0d\u5c5e\u4e8e\u4e3b\u5bf9\u8bdd\uff0f\u56e2\u961f\u5e2d\uff0f\u4efb\u52a1\u5e2d\uff09\uff0c\u6682\u65f6\u4e0d\u80fd\u8bbe\u5b9a\uff1b\u53d1\u51fa\u4e00\u6761\u6d88\u606f\u540e\u518d\u70b9\u300c\u7c7b\u578b\u300d\u8bd5\u8bd5\u3002",
			"seatType.clear": "\u6e05\u7a7a\uff08\u6062\u590d\u81ea\u52a8\uff09",
			"seatType.cleared": "\u5df2\u6e05\u7a7a\uff1a\u6062\u590d\u81ea\u52a8\u5224\u5b9a\uff0c\u5bf9\u65b0\u8bf7\u6c42\u751f\u6548",
			"seatType.saved": "\u5df2\u4fdd\u5b58\uff1a{kind}\uff08\u624b\u52a8\uff09\uff0c\u5bf9\u65b0\u8bf7\u6c42\u751f\u6548",
			"badge.on": "\u53ef\u7528",
			"badge.off": "\u5df2\u5173\u95ed",
			"badge.blocked": "\u5f7b\u5e95\u7981\u7528",
			"badge.window": "\u975e\u65f6\u6bb5",
			"badge.poolUnchecked": "\u672a\u52fe\u9009",
			"badge.unregistered": "\u672a\u767b\u8bb0",
			"status.success": "\u6210\u529f",
			"status.error": "\u5931\u8d25",
			"status.unknown": "\u672a\u77e5\uff08\u5c1a\u672a\u8c03\u7528\uff09",
			"status.aria": "{name} \u6700\u8fd1\u8c03\u7528\uff1a{state}{time}",
			"status.timeParen": "\uff08{time}\uff09",
			"avail.blocked": "\u5f7b\u5e95\u7981\u7528",
			"avail.off": "\u4e0d\u53ef\u7528",
			"avail.on": "\u53ef\u7528",
			"avail.readOnlyTitle": "{owner} \u53ef\u7528\u6027\uff1a{value}\uff08\u53ea\u8bfb\u2014\u2014\u955c\u50cf provider / \u603b\u95f8\u6863\u4f4d\uff1b\u603b\u95f8\u5728\u4e0a\u4e00\u884c\u4fee\u6539\uff09",
			"avail.title": "{owner} \u53ef\u7528\u6027\u4e09\u6863\uff1a\u00d7 \u5f7b\u5e95\u7981\u7528\uff0f\u7a7a \u4e0d\u53ef\u7528\uff0f\u2713 \u53ef\u7528\u3002\u70b9\u51fb\u523b\u5ea6\u5373\u5207\u5230\u8be5\u6863\uff1b\u62d6\u628a\u624b\u4ea6\u53ef\uff1b\u952e\u76d8 \u2190/\u2192 \u9010\u6863\u3001Home/End \u4e24\u7aef",
			"avail.aria": "{owner} \u53ef\u7528\u6027\uff08\u4e09\u6863\u6ed1\u5757\uff09",
			"settings.title": "\u6a21\u578b\u6c60\u8bbe\u7f6e",
			"settings.entryNarrow": "\u6c60",
			"settings.subtitle": "\u6ca1\u8bbe\u6620\u5c04\u7684 agent \u6309\u666e\u901a\u4efb\u52a1\u5904\u7406",
			"tablist.aria": "\u6a21\u578b\u6c60\u8bbe\u7f6e\u5206\u533a",
			"kill.label": "\u505c\u7528\u63d2\u4ef6",
			"kill.checkboxTitle": "\u505c\u7528\u540e\u6240\u6709\u8bf7\u6c42\u76f4\u901a\u539f\u751f\u6d41\uff08\u6c60/\u5f00\u5173\u914d\u7f6e\u6682\u4e0d\u751f\u6548\uff09\uff1b\u518d\u6b21\u70b9\u51fb\u6062\u590d",
			"kill.banner": "\u63d2\u4ef6\u5df2\u505c\u7528\u2014\u2014\u8bf7\u6c42\u76f4\u901a\u539f\u751f\u6d41\uff0c\u6c60/\u5f00\u5173\u914d\u7f6e\u6682\u4e0d\u751f\u6548",
			"kill.toggleFailed": "\u505c\u7528\u5f00\u5173\u5207\u6362\u5931\u8d25\uff1a{error}",
			"kill.disabledToast": "\u63d2\u4ef6\u5df2\u505c\u7528\uff1a\u6240\u6709\u8bf7\u6c42\u76f4\u901a\u539f\u751f\u6d41\uff0c\u6c60/\u5f00\u5173\u914d\u7f6e\u6682\u4e0d\u751f\u6548\uff1b\u6062\u590d\u8bf7\u518d\u5207\u56de",
			"kill.enabledToast": "\u63d2\u4ef6\u5df2\u6062\u590d\uff1a\u94a9\u5b50\u6062\u590d\u6309\u6a21\u578b\u6c60\u914d\u7f6e\u62e6\u622a\u8bf7\u6c42",
			"silent.label": "\u9759\u9ed8\u91cd\u8bd5\u63d0\u793a",
			"silent.checkboxTitle": "\u9ed8\u8ba4\u5f00\u542f\uff1aAPI \u91cd\u8bd5\u8fc7\u7a0b\u4e2d\u7684\u5c1d\u8bd5\u4e0e\u5931\u8d25\u63d0\u793a\u4e0d\u663e\u793a\u5728\u5bf9\u8bdd\u91cc\uff1b\u53d6\u6d88\u52fe\u9009\u540e\u8fd9\u4e9b\u63d0\u793a\u4f1a\u663e\u793a\u5728\u5bf9\u8bdd\u91cc\uff08\u4e0d\u5f71\u54cd\u6c60/\u5f00\u5173\u529f\u80fd\u4e0e\u914d\u7f6e\u4fdd\u5b58\uff09",
			"silent.hint": "\u9ed8\u8ba4\u5f00\u542f\uff1b\u53d6\u6d88\u52fe\u9009\u540e\uff0cAPI \u91cd\u8bd5\u8fc7\u7a0b\u4e2d\u7684\u5c1d\u8bd5\u4e0e\u5931\u8d25\u63d0\u793a\u4f1a\u663e\u793a\u5728\u5bf9\u8bdd\u91cc",
			"silent.toggleFailed": "\u9759\u9ed8\u91cd\u8bd5\u63d0\u793a\u5207\u6362\u5931\u8d25\uff1a{error}",
			"silent.onToast": "\u5df2\u9759\u9ed8\uff1a\u91cd\u8bd5\u8fc7\u7a0b\u4e2d\u7684 API \u5c1d\u8bd5\u63d0\u793a\u4e0d\u518d\u663e\u793a\u5728\u5bf9\u8bdd\u91cc",
			"silent.offToast": "\u5df2\u6062\u590d\u663e\u793a\uff1a\u91cd\u8bd5\u8fc7\u7a0b\u4e2d\u7684 API \u5c1d\u8bd5\u63d0\u793a\u91cd\u65b0\u663e\u793a\u5728\u5bf9\u8bdd\u91cc",
			"save.cleaned": "\u5df2\u6e05\u7406 {count} \u4e2a\u5df2\u4e0b\u67b6\u6761\u76ee\u3002",
			"save.doneAt": "\u5df2\u4fdd\u5b58\uff08{time}\uff09\u3002",
			"save.poolFailed": "\u6a21\u578b\u6c60\u672a\u4fdd\u5b58\uff1a{error}",
			"save.allowedWritten": "\u666e\u901a\u6c60\u5df2\u5199\u56de\u5bbf\u4e3b\uff08allowedModels.set \u6210\u529f\uff09",
			"save.allowedFailed": "\u666e\u901a\u6c60\u5199\u56de\u5931\u8d25\uff1a{error}",
			"save.presetSaved": "Preset \u6620\u5c04\u5df2\u4fdd\u5b58",
			"save.presetFailed": "Preset \u6620\u5c04\u672a\u4fdd\u5b58\uff1a{error}",
			"save.presetMapFailed": "Preset \u4efb\u52a1\u7c7b\u578b\u6620\u5c04\u672a\u4fdd\u5b58\uff1a{error}",
			"save.presetUnsafe": "Preset \u4efb\u52a1\u7c7b\u578b\u6620\u5c04\u672a\u4fdd\u5b58\uff1a\u670d\u52a1\u7aef\u8bfb\u53d6\u5931\u8d25\u65f6\u4fdd\u5b58\u4f1a\u4ee5\u5f53\u524d\u7f16\u8f91\u6001\u8986\u76d6\u670d\u52a1\u7aef\u5168\u91cf\u6620\u5c04\u3002",
			"save.otherChangesSaved": "\u5176\u4ed6\u6539\u52a8\u5df2\u4fdd\u5b58\u3002\u91cd\u65b0\u6253\u5f00\u9762\u677f\u5f85\u6620\u5c04\u52a0\u8f7d\u6210\u529f\u540e\u518d\u6539\u6620\u5c04\u3002",
			"save.poolSavedAllowedWritten": "\u6a21\u578b\u6c60\u5df2\u4fdd\u5b58\uff1b\u666e\u901a\u6c60\u5df2\u5199\u56de\u5bbf\u4e3b",
			"save.poolSavedAllowedFailed": "\u6a21\u578b\u6c60\u5df2\u4fdd\u5b58\uff1b\u666e\u901a\u6c60\u5199\u56de\u5931\u8d25\uff1a{error}",
			"save.allowedWriteFailed": "\u666e\u901a\u6c60\u5199\u56de\u5bbf\u4e3b\u5931\u8d25\uff1a{error}\uff08\u6a21\u578b\u6c60\u4e0e Preset \u6620\u5c04\u5df2\u4fdd\u5b58\u5728\u672c\u63d2\u4ef6\u5b58\u50a8\uff09",
			"save.presetNote": "Preset \u4efb\u52a1\u7c7b\u578b\u6620\u5c04\u5df2\u4fdd\u5b58",
			"save.allowedSynced": "\u666e\u901a\u6c60\u5df2\u5199\u56de\u5bbf\u4e3b subagent-model-selection-settings\uff08\u53cc\u5411\u540c\u6b65\uff09",
			"save.emptyPoolNotSynced": "\u666e\u901a\u5217\u8868\u4e3a\u7a7a\uff0c\u672a\u540c\u6b65\u5230\u5bbf\u4e3b",
			"save.pluginOnly": "{reason}\uff08\u4ec5\u672c\u63d2\u4ef6\u5b58\u50a8\uff0c\u9700\u624b\u52a8\u540c\u6b65\uff09",
			"save.settingsUnavailable": "\u5bbf\u4e3b settings \u7aef\u70b9\u4e0d\u53ef\u7528",
			"preset.loadFailed": "Preset \u4efb\u52a1\u7c7b\u578b\u6620\u5c04\u52a0\u8f7d\u5931\u8d25\uff1a{error}",
			"seg.side.start": "\u8d77\u70b9",
			"seg.side.end": "\u7ec8\u70b9",
			"seg.sliderTitle": "\u62d6\u52a8\u8c03\u6574\u7981\u7528\u6bb5 {index} {side}\uff08{time}\uff09\uff1b\u952e\u76d8\uff1a\u2190/\u2192 5 \u5206\u949f\uff0cPgUp/PgDn 1 \u5c0f\u65f6",
			"seg.providerSliderAria": "{provider} \u7981\u7528\u6bb5 {index} {side}\uff08{time}\uff09",
			"seg.dayTabsAria": "\u9ed8\u8ba4\u914d\u7f6e / \u5468\u672b\u914d\u7f6e \u9875\u7b7e",
			"seg.weekendTab": "\u5468\u672b\u914d\u7f6e",
			"seg.defaultTab": "\u9ed8\u8ba4\u914d\u7f6e",
			"seg.weekendEnableLabel": "\u542f\u7528\u5468\u672b\u914d\u7f6e",
			"seg.apiSliderAria": "{name} \u7981\u7528\u6bb5 {index} {side}\uff08{time}\uff09",
			"seg.boundAria": "\u7981\u7528\u6bb5 {index} {side}",
			"seg.boundTitle": "\u76f4\u63a5\u8f93\u5165\u65f6\u523b HH:MM\uff08\u8f93\u5168\u5373\u751f\u6548\uff1b\u56de\u8f66\u6216\u79bb\u5f00\u8f93\u5165\u6846\u505a\u6821\u9a8c\uff09",
			"seg.toggleStopped": "\u8be5\u65f6\u6bb5\u5df2\u505c\u7528\uff08\u52fe\u9009\u6062\u590d\u751f\u6548\uff09",
			"seg.toggleActive": "\u505c\u7528\u8be5\u65f6\u6bb5\uff08\u4e0d\u5220\u9664\uff0c\u53ef\u518d\u52fe\u56de\uff09",
			"seg.toggleAria": "{owner} \u7981\u7528\u6bb5 {index} \u505c\u7528",
			"seg.chipLabel": "\u7981\u7528\u6bb5 {index}",
			"seg.stoppedTitle": "\u5df2\u505c\u7528\uff1a\u4e0d\u53c2\u4e0e\u5224\u5b9a\uff08\u4e0d\u751f\u6548\uff0c\u6548\u679c\u7b49\u540c\u5220\u9664\u4f46\u6570\u636e\u4fdd\u7559\uff1b\u52fe\u9009\u5de6\u4fa7\u590d\u9009\u6846\u6062\u590d\uff09",
			"seg.stoppedTag": "\u5df2\u505c\u7528",
			"seg.removeTitle": "\u5220\u9664\u8be5\u7981\u7528\u65f6\u6bb5",
			"seg.removeAria": "{owner} \u5220\u9664\u7981\u7528\u6bb5 {index}\uff08{range}\uff09",
			"seg.addTitle": "\u65b0\u589e\u4e00\u4e2a\u7981\u7528\u65f6\u6bb5\uff08\u9ed8\u8ba4\u843d\u5728\u6700\u7a7a\u7684 4 \u5c0f\u65f6\uff09",
			"seg.addAria": "{provider} \u65b0\u589e\u7981\u7528\u65f6\u6bb5",
			"seg.addApiAria": "{name} \u65b0\u589e\u7981\u7528\u65f6\u6bb5",
			"seg.addButton": "+ \u7981\u7528\u65f6\u6bb5",
			"time.providerAvailable": "{provider} \u53ef\u7528\u65f6\u6bb5\uff1a{ranges}",
			"time.apiInherited": "{name} \u65f6\u6bb5\u7ee7\u627f\u81ea provider\uff1a{ranges}",
			"time.apiAvailable": "{name} \u53ef\u7528\u65f6\u6bb5\uff1a{ranges}",
			"switch.count": "\u5171 {count} \u4e2a provider",
			"switch.hint": "\u5b8c\u6574\u5217\u51fa\u6240\u6709\u5df2\u6ce8\u518c\u7684 API\uff0c\u6bcf\u4e2a provider \u4e00\u884c\u3001\u9ed8\u8ba4\u52fe\u9009\uff1b\u65b0\u52a0\u7684 provider \u81ea\u52a8\u51fa\u73b0\u5728\u672b\u5c3e\u3002\u6253\u52fe\uff1d\u542f\u7528\uff0c\u53d6\u6d88\u52fe\u9009\uff1d\u7981\u7528\uff0c\u53ea\u5199\u4f60\u6539\u8fc7\u7684\u884c\u3002\u65f6\u95f4\u6761\uff1a\u7eff\uff1d\u53ef\u7528\u3001\u7070\u659c\u7eb9\uff1d\u7981\u7528\uff1b\u70b9\u300c+ \u7981\u7528\u65f6\u6bb5\u300d\u52a0\u4e00\u6bb5\u5e76\u62d6\u4e24\u7aef\u6ed1\u5757\u6539\u8fb9\u754c\uff0c\u53ef\u591a\u6bb5\u3001\u53ef\u8de8\u96f6\u70b9\uff1b\u65e0\u7981\u7528\u6bb5\uff1d\u5168\u5929\u53ef\u7528\u3002",
			"switch.empty": "\u5f53\u524d\u6ca1\u6709\u5df2\u6ce8\u518c\u7684 API",
			"switch.collapseTitle": "\u6298\u53e0 {provider} \u7684 API \u5217\u8868",
			"switch.expandTitle": "\u5c55\u5f00 {provider} \u7684 API \u5217\u8868\uff08{count} \u4e2a API\uff09",
			"switch.collapseAria": "{provider} {action} API \u5217\u8868",
			"switch.actionCollapse": "\u6298\u53e0",
			"switch.actionExpand": "\u5c55\u5f00",
			"api.availIndep": "\u72ec\u7acb\u53ef\u7528\u6027",
			"api.availIndepTitle": "\u72ec\u7acb\u53ef\u7528\u6027\uff1a\u52fe\u4e0a\u540e\u53ef\u5355\u72ec\u8bbe\u7f6e\u8fd9\u4e2a\u6a21\u578b\u7684\u53ef\u7528\u6027\uff08\u4e0d\u52fe\uff1d\u8ddf\u968f provider \u603b\u5f00\u5173\uff09",
			"api.availIndepAria": "{name} \u72ec\u7acb\u53ef\u7528\u6027\uff08\u52fe\u9009\u540e\u89e3\u9501\u6ed1\u5757\uff09",
			"api.windowsIndep": "\u72ec\u7acb\u65f6\u6bb5",
			"api.windowsIndepTitle": "\u72ec\u7acb\u65f6\u6bb5\uff1a\u52fe\u4e0a\u540e\u53ef\u4e3a\u8fd9\u4e2a\u6a21\u578b\u5355\u72ec\u8bbe\u7f6e\u7981\u7528\u65f6\u6bb5\uff08\u4e0d\u52fe\uff1d\u8ddf\u968f provider \u7684\u65f6\u6bb5\uff09",
			"api.windowsIndepAria": "{name} \u72ec\u7acb\u65f6\u6bb5\uff08\u52fe\u9009\u540e\u663e\u793a\u65f6\u95f4\u6761\uff09",
			"api.sectionCollapseTitle": "\u6298\u53e0 {name} \u7684\u65f6\u6bb5\u7f16\u8f91\u533a",
			"api.sectionExpandTitle": "\u5c55\u5f00 {name} \u7684\u65f6\u6bb5\u7f16\u8f91\u533a",
			"api.sectionToggleAria": "{name} {action} \u65f6\u6bb5\u7f16\u8f91\u533a",
			"pool.sectionTitle": "{pool}\u7528\u7684 API\uff08\u56fa\u5b9a\u4f4d\u7f6e\u5e73\u94fa\uff1b\u62d6\u52a8 \u22ee\u22ee \u8c03\u6574 API \u987a\u5e8f\uff0c\u53ef\u8de8 provider\uff1b\u52fe\u9009\uff1d\u5165\u6c60\u53c2\u4e0e\u961f\u5217\u4e14\u4e0d\u79fb\u52a8\u884c\uff09",
			"pool.countEmpty": "\u56fa\u5b9a\u4f4d\u7f6e\u5e73\u94fa\u5c55\u793a",
			"pool.count": "\u5df2\u52fe\u9009 {checked} / \u5171 {total} \u9879\uff08\u56fa\u5b9a\u4f4d\u7f6e\u5e73\u94fa\uff1a\u52fe\u9009\u4e0d\u79fb\u52a8\u884c\uff1b\u62d6\u52a8 \u22ee\u22ee \u8c03\u6574 API \u987a\u5e8f\uff0c\u53ef\u8de8 provider\uff09",
			"pool.dragHandle": "\u62d6\u52a8\u6392\u5e8f {name}",
			"pool.handleGrabbedTitle": "\u5df2\u62ff\u8d77\uff08\u952e\u76d8\uff1a\u2191/\u2193 \u79fb\u52a8\u4e00\u4f4d\uff0cEnter/Space/Esc \u653e\u4e0b\uff1b\u9f20\u6807\u4ecd\u53ef\u76f4\u63a5\u62d6\u6574\u884c\uff09",
			"pool.handleTitle": "\u62d6\u52a8\u6392\u5e8f\uff08\u952e\u76d8\uff1aEnter/Space \u62ff\u8d77\u540e \u2191/\u2193 \u79fb\u52a8\u4e00\u4f4d\u3001Enter \u653e\u4e0b\uff1b\u6216\u76f4\u63a5 Alt+\u2191/\u2193 \u79fb\u52a8\u4e00\u4f4d\uff09",
			"pool.checkboxStaleTitle": "{name}\uff08\u6a21\u578b\u5df2\u4e0b\u67b6\uff0c\u4e0d\u53ef\u52fe\u9009\u4e0e\u6392\u5e8f\uff09",
			"pool.checkboxNoModelTitle": "{provider} \u672a\u5217\u51fa\u4efb\u4f55\u6a21\u578b\uff0c\u65e0\u6cd5\u52fe\u9009",
			"pool.checkedTitle": "\u5df2\u5728{pool}\u542f\u7528\uff08\u53d6\u6d88\u52fe\u9009\u4fdd\u7559\u539f\u4f4d\u4f46\u4e0d\u53c2\u4e0e\u961f\u5217\uff09",
			"pool.uncheckedTitle": "\u672a\u5728{pool}\u542f\u7528\uff08\u52fe\u9009\u539f\u4f4d\u542f\u7528\u5e76\u53c2\u4e0e\u961f\u5217\uff0c\u884c\u4e0d\u79fb\u52a8\uff09",
			"pool.checkboxAria": "{name} {pool}\u542f\u7528",
			"pool.modelDelisted": "\uff08\u6a21\u578b\u5df2\u4e0b\u67b6\uff09",
			"pool.badgeTitle": "\u603b\u5f00\u5173\u5224\u5b9a\uff1a{verdict}\uff08\u5728 API \u603b\u5f00\u5173\u9875\u4fee\u6539\uff09",
			"pool.badgeUncheckedTitle": "\u6c60\u9875\u672a\u52fe\u9009\uff1a\u672c\u884c\u4e0d\u53c2\u4e0e\u961f\u5217\uff08\u52fe\u9009\u540e\u8fd8\u9700\u603b\u5f00\u5173\u53ef\u7528\uff09",
			"preset.heading": "agent \u4e0e\u4efb\u52a1\u7c7b\u578b\u7684\u5bf9\u5e94\u5173\u7cfb",
			"preset.hint": "\u6bcf\u4e2a\u7cfb\u7edf\u5df2\u6ce8\u518c\u7684 agent \u90fd\u6309\u540d\u5b57\u91cc\u7684\u7279\u5f81\u8bcd\u81ea\u52a8\u7ed9\u4e86\u4e00\u4e2a\u9ed8\u8ba4\u7c7b\u578b\uff08\u8bc6\u56fe\uff0f\u591a\u6a21\u6001 \u2192 \u591a\u6a21\u6001\uff1b\u5ba1\u67e5\u3001\u5206\u6790\u3001\u89c4\u5212\u3001\u6d4b\u8bd5\u3001\u5b88\u62a4\u7c7b \u2192 \u903b\u8f91\u578b\uff1b\u5176\u4f59 \u2192 \u666e\u901a\uff09\u3002\u6539\u8fc7\u7684\u624d\u4f1a\u4fdd\u5b58\uff0c\u6539\u56de\u9ed8\u8ba4\u503c\u5373\u6062\u590d\u81ea\u52a8\uff1b\u5e26\u56fe\u7247\u7684\u8bf7\u6c42\u81ea\u52a8\u6309\u591a\u6a21\u6001\u5904\u7406",
			"preset.unloaded": "\u6620\u5c04\u5c1a\u672a\u4ece\u670d\u52a1\u7aef\u52a0\u8f7d\u6210\u529f\uff08\u539f\u56e0\u89c1\u4e0a\u65b9\u63d0\u793a\uff09\uff1b\u672a\u6539\u52a8\u672c\u8282\u65f6\u4fdd\u5b58\u4e0d\u4f1a\u8986\u76d6\u670d\u52a1\u7aef\u5df2\u6709\u6620\u5c04",
			"preset.empty": "\u7cfb\u7edf\u91cc\u6ca1\u6709\u5df2\u6ce8\u518c\u7684 agent\uff0c\u4e5f\u6ca1\u6709\u6539\u8fc7\u7684\u6620\u5c04\uff1b\u65b0\u88c5\u7684 agent \u4f1a\u81ea\u52a8\u51fa\u73b0\u5728\u8fd9\u91cc",
			"preset.candidateNamed": "{name}\uff08{id}\uff09",
			"preset.candidateBroken": "{name}\uff08\u4e0d\u53ef\u7528\uff09",
			"preset.brokenTitle": "\u8be5\u9884\u8bbe\u5728\u5bbf\u4e3b\u91cc\u6302\u8f7d\u5931\u8d25\uff0c\u5f53\u524d\u4e0d\u53ef\u6d3e\u53d1\uff1b\u6620\u5c04\u7167\u5e38\u751f\u6548\uff0c\u6062\u590d\u540e\u5373\u7528",
			"preset.staleTitle": "\u8fd9\u4e2a agent \u5df2\u4e0d\u5728\u7cfb\u7edf\u767b\u8bb0\u8868\u91cc\uff08\u53ef\u80fd\u5df2\u5378\u8f7d\uff09\uff1b\u8fd9\u4e00\u884c\u662f\u4f60\u6539\u8fc7\u7684\u6620\u5c04\uff0c\u53ef\u5220\u9664",
			"preset.groupAria": "{name} \u4efb\u52a1\u7c7b\u578b",
			"preset.removeAria": "\u5220\u9664 {name} \u7684\u6620\u5c04",
			"preview.hint": "\u8fd9\u662f\u5f53\u524d\u914d\u7f6e\u7684\u8ba1\u7b97\u7ed3\u679c\uff0c\u53ea\u8bfb\u3002\u6539\u914d\u7f6e\u8bf7\u5230\u5bf9\u5e94\u9009\u9879\u5361\u3002",
			"preview.chatLabel": "\u67e5\u770b\u5bf9\u8bdd",
			"preview.chatTitle": "\u9009\u62e9\u4e00\u4e2a\u5df2\u914d\u4f1a\u8bdd\u6c60\u7684\u5bf9\u8bdd\uff0c\u770b\u4f1a\u8bdd\u6c60\u628a\u5019\u9009\u6536\u7a84\u6210\u4ec0\u4e48",
			"preview.chatAria": "\u9884\u89c8\u5bf9\u8bdd",
			"preview.noChat": "\u4e0d\u9009\uff08\u53ea\u770b\u5168\u5c40\u6c60\uff1b\u5df2\u914d\u5bf9\u8bdd {count} \u4e2a\uff09",
			"preview.seatTitle": "\u6309\u5e2d\u4f4d\u53d6\u4f1a\u8bdd\u6c60\u7684\u54ea\u4e00\u5217",
			"preview.seatAria": "\u9884\u89c8\u5e2d\u4f4d",
			"preview.count": "\u53ef\u7528 {usable} / \u5171 {total}",
			"preview.countFiltered": "\u6c60\u5185\u53ef\u7528 {base} \u2192 \u8fc7\u4f1a\u8bdd\u6c60\u540e {usable}",
			"preview.emptyGlobal": "\u8be5\u7c7b\u4efb\u52a1\u5f53\u524d\u65e0\u53ef\u7528 API",
			"preview.emptyChat": "\u8be5\u5bf9\u8bdd\u4e0b\u8fd9\u7c7b\u4efb\u52a1\u65e0\u53ef\u7528 API\uff08\u4f1a\u8bdd\u6c60\u628a\u5019\u9009\u6536\u7a84\u4e3a\u7a7a\uff09",
		});
		const en = Object.freeze({
			"kind.logic": "Logic",
			"kind.normal": "General",
			"kind.multimodal": "Multimodal",
			"pool.logic": "Logic tasks",
			"pool.normal": "General tasks",
			"pool.multimodal": "Multimodal tasks",
			"seat.main": "Main chat",
			"seat.team": "Team seat",
			"seat.task": "Task seat",
			"identity.unset": "Click to set",
			"identity.unknown": "Undetermined",
			"identity.manualSuffix": " \u00b7 manual",
			"identity.roleKind": "{role} \u00b7 {kind}",
			"identity.hint.unknownSeat": "Type of the current seat (this seat only; other seats are not affected) \u2014 the seat of this chat cannot be determined yet, so it cannot be set for now. Send a message and click \"Type\" again",
			"identity.hint.unset": "Click to set the type of the current seat (this seat only; other seats are not affected. A new chat can be set before its first message; it applies to requests sent afterwards)",
			"tab.mapping": "Agent type mapping",
			"switch.title": "API master switch",
			"tab.preview": "Effective preview",
			"common.close": "Close",
			"common.cancel": "Cancel",
			"common.save": "Save",
			"common.loading": "Loading\u2026",
			"common.refreshModels": "Refresh model list",
			"common.actionFailed": "Operation failed: {error}",
			"common.listSep": "; ",
			"common.stale": " (stale)",
			"common.noModel": " (no models)",
			"common.dirty": "Unsaved changes",
			"common.catalogStale": "The model catalog changed; save or discard your edits to refresh",
			"common.confirmClose": "There are unsaved changes. Close anyway?",
			"name.noModel": "{name} (no models)",
			"api.noFetch": "No fetch in this environment; cannot call the api-master endpoint",
			"api.requestFailed": "Request failed: {message}",
			"api.badResponse": "Invalid response format",
			"api.unknownError": "Unknown error",
			"sync.settings": "The general pool is synced with the host's subagent-model-selection-settings (saving writes back to the host)",
			"sync.profile": "The general pool comes from the profile config; the host settings service is unavailable, so saving only stores it in this plugin and it must be synced by hand",
			"sync.none": "No host general-pool config was read (the general pool stored in this plugin will be used)",
			"time.allDay": "All day",
			"bound.format": "Format HH:MM",
			"bound.same": "Start and end must differ",
			"entry.apiPool": "API pool",
			"entry.typeLabel": "Type: {label}",
			"entry.noSession": "No session id; cannot determine the type",
			"perm.title": "API permissions for this chat \u2026{tail}",
			"perm.subtitle": "Control which APIs this chat can use (by seat): main chat, team seat, task seat. Takes effect for new requests after saving: the request hook filters candidates by this chat's allow list, no restart needed.",
			"perm.saveBlocked": "Keep at least one usable API: unchecking everything would leave this chat unable to send requests",
			"perm.useSystem": "Use system default",
			"perm.inheritHint": "When on, this chat follows the global \"General\" pool; the three columns below show the inherited result (main chat \u2190 global general pool, team seat \u2190 main chat, task seat \u2190 team seat) \u2014 changing any column breaks the inheritance. If the global general pool has never been saved, the main chat column follows the host allow list \u2014 an empty pool really means \"unrestricted\", not \"all blocked\" (same rule as the model pool tab and the effective preview)",
			"perm.unlockedHint": "Unlocked: this chat configures API permissions on its own",
			"perm.configureTeam": "Team seat: configure separately",
			"perm.configureTask": "Task seat: configure separately",
			"perm.configureHint": "When unticked, the seat inherits from the level above (team seat \u2190 main chat, task seat \u2190 team seat, read-only mirror); tick to edit it independently",
			"perm.colName": "API name",
			"perm.empty": "No APIs with configured credentials yet",
			"perm.staleProvider": "This provider is no longer in the current providers list (stale entry)",
			"perm.staleApi": "This API is no longer in the current providers list (stale entry)",
			"perm.legacyTag": " (legacy provider-level: ticking any column converts it \u2014 all of this provider's old ticks are kept as per-API ticks)",
			"perm.legacyTitle": "{provider} {seat} (legacy provider-level: all models of this provider)",
			"perm.legacyAria": "{provider} {seat} (legacy provider-level)",
			"perm.colTitle": "{name} {seat}",
			"perm.inheritSuffix": " (inherits the global general pool; an unsaved pool means unrestricted)",
			"perm.reset": "Reset to default",
			"perm.save.done": "Saved ({time}) \u2014 effective for new requests",
			"seatType.title": "Seat type \u2026{tail}",
			"seatType.reading": "Reading\u2026",
			"seatType.noVerdict": "No verdict yet",
			"seatType.notYet": "Not determined yet (no request has been sent in this chat)",
			"seatType.verdictLine": "{core} ({mode})",
			"seatType.mode.manual": "Manual",
			"seatType.mode.auto": "Auto",
			"seatType.currentSeat": "Current seat: {seat}",
			"seatType.seatUnknown": "Current seat unknown",
			"seatType.currentVerdict": "Current verdict: {verdict}",
			"seatType.pickCaption": "Pick a type directly (the same three as the model pool):",
			"seatType.placeholder": "Auto",
			"seatType.inputTitle": "Leave blank = automatic detection; fill in = locate by role (pick from the candidates or type freely). Use the buttons above to pick one of the three types directly.",
			"seatType.inputAria": "Locate the current seat by role",
			"seatType.hintKnown": "The type decides which of \"Logic / General / Multimodal\" this seat draws APIs from (same names and meaning as the three model pool types): use the buttons above to pick directly. You can also type a role name to locate it through the \"Agent type mapping\" tab \u2014 unmapped roles count as general. Leave blank = automatic detection; applies to new requests after saving.",
			"seatType.hintUnknown": "The current seat cannot be determined yet (this chat's information is unavailable, or the identity is not main chat / team seat / task seat), so it cannot be set for now. Send a message and click \"Type\" again.",
			"seatType.clear": "Clear (back to auto)",
			"seatType.cleared": "Cleared: back to automatic detection, effective for new requests",
			"seatType.saved": "Saved: {kind} (manual), effective for new requests",
			"badge.on": "Available",
			"badge.off": "Off",
			"badge.blocked": "Hard-disabled",
			"badge.window": "Outside window",
			"badge.poolUnchecked": "Unchecked",
			"badge.unregistered": "Unregistered",
			"status.success": "Success",
			"status.error": "Failed",
			"status.unknown": "Unknown (not called yet)",
			"status.aria": "{name} last call: {state}{time}",
			"status.timeParen": " ({time})",
			"avail.blocked": "Hard-disabled",
			"avail.off": "Unavailable",
			"avail.on": "Available",
			"avail.readOnlyTitle": "{owner} availability: {value} (read-only \u2014 mirrors the provider / master switch step; change it on the row above)",
			"avail.title": "{owner} availability, three steps: \u00d7 hard-disabled / blank unavailable / \u2713 available. Click a step to switch to it; dragging the handle works too; keyboard \u2190/\u2192 one step, Home/End to the ends",
			"avail.aria": "{owner} availability (three-step slider)",
			"settings.title": "Model pool settings",
			"settings.entryNarrow": "Pool",
			"settings.subtitle": "agents without a mapping count as general tasks",
			"tablist.aria": "Model pool settings sections",
			"kill.label": "Disable plugin",
			"kill.checkboxTitle": "When disabled, every request goes straight to the native stream (pool/switch settings are not applied for now); click again to restore",
			"kill.banner": "Plugin disabled \u2014 requests go straight to the native stream; pool/switch settings are not applied for now",
			"kill.toggleFailed": "Failed to toggle the disable switch: {error}",
			"kill.disabledToast": "Plugin disabled: every request goes straight to the native stream and pool/switch settings are not applied for now; switch back to restore",
			"kill.enabledToast": "Plugin restored: the hook intercepts requests by the model pool settings again",
			"silent.label": "Silent retry notices",
			"silent.checkboxTitle": "On by default: attempt and failure notices during API retries are not shown in the chat; untick to show them (does not affect pool/switch features or saving settings)",
			"silent.hint": "On by default; after unticking, attempt and failure notices during API retries are shown in the chat",
			"silent.toggleFailed": "Failed to toggle silent retry notices: {error}",
			"silent.onToast": "Silenced: API attempt notices during retries are no longer shown in the chat",
			"silent.offToast": "Shown again: API attempt notices during retries are back in the chat",
			"save.cleaned": "Removed {count} delisted entries.",
			"save.doneAt": "Saved ({time}).",
			"save.poolFailed": "Model pool not saved: {error}",
			"save.allowedWritten": "The general pool was written back to the host (allowedModels.set succeeded)",
			"save.allowedFailed": "Failed to write the general pool back: {error}",
			"save.presetSaved": "Preset mapping saved",
			"save.presetFailed": "Preset mapping not saved: {error}",
			"save.presetMapFailed": "Preset task type mapping not saved: {error}",
			"save.presetUnsafe": "Preset task type mapping not saved: while the server read is failing, saving would overwrite the server's whole mapping with the current edits.",
			"save.otherChangesSaved": "Other changes were saved. Reopen the panel and edit the mapping once it has loaded successfully.",
			"save.poolSavedAllowedWritten": "Model pool saved; the general pool was written back to the host",
			"save.poolSavedAllowedFailed": "Model pool saved; failed to write the general pool back: {error}",
			"save.allowedWriteFailed": "Failed to write the general pool back to the host: {error} (the model pool and the Preset mapping are stored in this plugin)",
			"save.presetNote": "Preset task type mapping saved",
			"save.allowedSynced": "The general pool was written back to the host's subagent-model-selection-settings (two-way sync)",
			"save.emptyPoolNotSynced": "The general list is empty; not synced to the host",
			"save.pluginOnly": "{reason} (stored in this plugin only; sync it by hand)",
			"save.settingsUnavailable": "Host settings endpoint unavailable",
			"preset.loadFailed": "Failed to load the preset task type mapping: {error}",
			"seg.side.start": "start",
			"seg.side.end": "end",
			"seg.sliderTitle": "Drag to adjust disabled window {index} {side} ({time}); keyboard: \u2190/\u2192 5 min, PgUp/PgDn 1 hour",
			"seg.providerSliderAria": "{provider} disabled window {index} {side} ({time})",
			"seg.dayTabsAria": "Default / weekend schedule tabs",
			"seg.weekendTab": "Weekend schedule",
			"seg.defaultTab": "Default",
			"seg.weekendEnableLabel": "Enable weekend schedule",
			"seg.apiSliderAria": "{name} disabled window {index} {side} ({time})",
			"seg.boundAria": "Disabled window {index} {side}",
			"seg.boundTitle": "Type the time directly as HH:MM (applies once complete; Enter or leaving the field validates it)",
			"seg.toggleStopped": "This window is stopped (tick to make it apply again)",
			"seg.toggleActive": "Stop this window (not deleted; tick again to restore)",
			"seg.toggleAria": "{owner} disabled window {index} stop toggle",
			"seg.chipLabel": "Disabled window {index}",
			"seg.stoppedTitle": "Stopped: does not take part in checks (has no effect, same as deleting but the data is kept; tick the checkbox on the left to restore)",
			"seg.stoppedTag": "Stopped",
			"seg.removeTitle": "Delete this disabled window",
			"seg.removeAria": "{owner} delete disabled window {index} ({range})",
			"seg.addTitle": "Add a disabled window (placed in the emptiest 4 hours by default)",
			"seg.addAria": "{provider} add disabled window",
			"seg.addApiAria": "{name} add disabled window",
			"seg.addButton": "+ Disabled window",
			"time.providerAvailable": "{provider} available: {ranges}",
			"time.apiInherited": "{name} windows inherit from provider: {ranges}",
			"time.apiAvailable": "{name} available: {ranges}",
			"switch.count": "{count} providers",
			"switch.hint": "Lists every registered API, one row per provider, ticked by default; newly added providers appear at the end. Ticked = enabled, unticked = disabled, and only rows you changed are written. Time bar: green = available, grey hatch = disabled; click \"+ Disabled window\" to add one and drag both ends to move its bounds \u2014 several windows are allowed and may cross midnight; no disabled windows = available all day.",
			"switch.empty": "No registered APIs yet",
			"switch.collapseTitle": "Collapse {provider}'s API list",
			"switch.expandTitle": "Expand {provider}'s API list ({count} APIs)",
			"switch.collapseAria": "{provider} {action} API list",
			"switch.actionCollapse": "Collapse",
			"switch.actionExpand": "Expand",
			"api.availIndep": "Own availability",
			"api.availIndepTitle": "Own availability: tick to set this model's availability separately (unticked = follows the provider master switch)",
			"api.availIndepAria": "{name} own availability (ticking unlocks the slider)",
			"api.windowsIndep": "Own windows",
			"api.windowsIndepTitle": "Own windows: tick to set disabled time windows for this model separately (unticked = follows the provider's windows)",
			"api.windowsIndepAria": "{name} own windows (ticking shows the time bar)",
			"api.sectionCollapseTitle": "Collapse the window editor for {name}",
			"api.sectionExpandTitle": "Expand the window editor for {name}",
			"api.sectionToggleAria": "{name} {action} the window editor",
			"pool.sectionTitle": "APIs for {pool} (fixed positions; drag \u22ee\u22ee to reorder across providers; ticked = in the pool and in the queue, the row does not move)",
			"pool.countEmpty": "Fixed positions, flat list",
			"pool.count": "{checked} ticked / {total} total (fixed positions: ticking does not move rows; drag \u22ee\u22ee to reorder across providers)",
			"pool.dragHandle": "Drag to reorder {name}",
			"pool.handleGrabbedTitle": "Picked up (keyboard: \u2191/\u2193 move one place, Enter/Space/Esc put down; the mouse can still drag the whole row)",
			"pool.handleTitle": "Drag to reorder (keyboard: pick up with Enter/Space, then \u2191/\u2193 to move one place and Enter to put down; or Alt+\u2191/\u2193 to move one place directly)",
			"pool.checkboxStaleTitle": "{name} (model delisted; cannot be ticked or reordered)",
			"pool.checkboxNoModelTitle": "{provider} lists no models; cannot be ticked",
			"pool.checkedTitle": "Enabled in {pool} (untick to keep its place but leave the queue)",
			"pool.uncheckedTitle": "Not enabled in {pool} (tick to enable in place and join the queue; the row does not move)",
			"pool.checkboxAria": "{name} enabled in {pool}",
			"pool.modelDelisted": " (model delisted)",
			"pool.badgeTitle": "Master switch verdict: {verdict} (change it on the API master switch tab)",
			"pool.badgeUncheckedTitle": "Unticked on the pool tab: this row stays out of the queue (after ticking, the master switch must also be available)",
			"preset.heading": "How agents map to task types",
			"preset.hint": "Every agent registered with the system gets a default task type from the feature words in its name (vision/multimodal \u2192 multimodal; review, analysis, planning, testing and guard roles \u2192 logic; everything else \u2192 general). Only the rows you change are saved, and changing a row back to its default restores the automatic choice; requests with images automatically count as multimodal",
			"preset.unloaded": "The mapping has not loaded from the server yet (see the notice above); saving without changes to this section will not overwrite the server's existing mapping",
			"preset.empty": "The system has no registered agents and no changed mappings; newly installed agents show up here automatically",
			"preset.candidateNamed": "{name} ({id})",
			"preset.candidateBroken": "{name} (unavailable)",
			"preset.brokenTitle": "This preset failed to mount in the host and cannot be dispatched right now; the mapping still applies once it recovers",
			"preset.staleTitle": "This agent is no longer in the host registry (it may have been uninstalled); this row is a mapping you changed and can be deleted",
			"preset.groupAria": "{name} task type",
			"preset.removeAria": "Delete the mapping for {name}",
			"preview.hint": "This is the computed result of the current settings, read-only. Change settings on the matching tab.",
			"preview.chatLabel": "Chat",
			"preview.chatTitle": "Pick a chat that has a chat pool configured to see how the chat pool narrows the candidates",
			"preview.chatAria": "Preview chat",
			"preview.noChat": "None (global pool only; {count} chats configured)",
			"preview.seatTitle": "Which chat pool column to use for the seat",
			"preview.seatAria": "Preview seat",
			"preview.count": "{usable} available / {total} total",
			"preview.countFiltered": "{base} available in pool \u2192 {usable} after the chat pool",
			"preview.emptyGlobal": "No API is currently available for this task type",
			"preview.emptyChat": "No API is available for this task type in this chat (the chat pool narrows the candidates to nothing)",
		});
		/* locales:inline-end */
		const DICTS = Object.freeze({ zh, en });
		/** 与宿主 translate 同算法：按语言回退链查本命名空间字典→缺键回原键；插值 {name}（占位名只认 \w，未传的占位符原样保留）。 */
		function translateWith(locale, key, params) {
			const chain = locale === "zh" ? ["zh", "en"] : [locale, "en"];
			let template = key;
			for (const id of chain) {
				const hit = DICTS[id]?.[key];
				if (hit !== undefined) { template = hit; break; }
			}
			if (params === undefined || params === null) return template;
			return template.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match));
		}
		/** 本地纯翻译器：localT("zh") → (key, params) => string。宿主 locale 服务缺席时的回退，也是测试取中文文案的入口。 */
		function localT(locale) {
			return (key, params) => translateWith(locale, key, params);
		}
		/** 模块级缺省翻译：apply 之前（或宿主无 locale 服务）＝本地 zh；apply 后换成 ctx.locale.bind(NS)。 */
		let defaultT = localT("zh");
		/** 消息描述符（state 里只存它，渲染时经 t 取当下语言）：{ key, params? }＝字典文案；字符串＝服务端/既有原文；sep＝与上一条的连接方式。 */
		function msg(key, params) {
			return params === undefined ? { key } : { key, params };
		}
		function msgText(t, message) {
			if (message === null || message === undefined) return "";
			if (typeof message === "string") return message;
			return t(message.key, message.params);
		}
		/** 多条消息拼接：每条可用 sep 指定与上一条的连接（list＝分号、space＝空格、none＝不隔；缺省 list）；空条跳过。 */
		function msgsText(t, list) {
			let out = "";
			for (const item of Array.isArray(list) ? list : [list]) {
				if (item === null || item === undefined) continue;
				const text = msgText(t, item);
				if (text === "") continue;
				const sep = out === "" || item.sep === "none" ? "" : item.sep === "space" ? " " : t("common.listSep");
				out += sep + text;
			}
			return out;
		}
		/** 任务类型／任务池／席位的显示名（显式逐键，便于静态核对键集与占位符）。 */
		function kindLabelOf(kind, t = defaultT) {
			return kind === "logic" ? t("kind.logic") : kind === "normal" ? t("kind.normal") : kind === "multimodal" ? t("kind.multimodal") : kind;
		}
		function poolLabelOf(kind, t = defaultT) {
			return kind === "logic" ? t("pool.logic") : kind === "normal" ? t("pool.normal") : kind === "multimodal" ? t("pool.multimodal") : kind;
		}
		function seatLabelOf(seat, t = defaultT) {
			return seat === "main" ? t("seat.main") : seat === "team" ? t("seat.team") : seat === "task" ? t("seat.task") : seat;
		}

		/** 服务端端点（lib/index.js API_PATH 同值）。宿主围栏要求精确路由以 /api/ 开头，浏览器
 * fetch 用同一绝对路径（相对形态会落到静态句柄 405）。 */
		const API_PATH = "/api/api-master/api";
	/** 方法名清单（仅供测试与调用方做拼写校验）——权限池四法＋模型池四法＋Preset 映射三法＋杀开关两法＋配置版本＋静默重试提示单键写＋当前智能体类型只读 identity.current＋席位定位覆盖两法＋API 最近调用状态 apiStatus.list（红绿灯）。 */
	const METHODS = Object.freeze([
		"pool.get",
		"pool.set",
		"providers.list",
		"pool.clear",
		"pool.list",
		"modelPool.get",
		"modelPool.set",
		"modelPool.silentNotices.set",
		"allowedModels.get",
		"allowedModels.set",
		"presetTaskMap.get",
		"presetTaskMap.set",
		"identity.current",
		"presets.list",
		"seatRole.get",
		"seatRole.set",
		"killswitch.get",
		"killswitch.set",
		"config.version",
		"apiStatus.list",
	]);
		/** 槽位注册 id：入口（conversation.input.right）与面板（conversation.input.overlay）。 */
		const ENTRY_SLOT = "conversation.input.right";
		const OVERLAY_SLOT = "conversation.input.overlay";
		const ENTRY_ID = "api-pool-entry";
		const OVERLAY_ID = "api-pool-dialog";
		/** 当前席位类型面板的槽位注册 id：与 API 池面板同槽（conversation.input.overlay）不同 id，独立 open 状态。 */
		const SEAT_TYPE_DIALOG_ID = "api-seat-type-dialog";
		/** 模型池设置（sidebar.footer.action，root 作用域，无 sessionId）。 */
		const SETTINGS_SLOT = "sidebar.footer.action";
		const SETTINGS_ENTRY_ID = "model-pool-entry";
		const SETTINGS_DIALOG_ID = "model-pool-dialog";
		/** 三类任务池（顺序即面板纵向三节顺序，与服务端 POOL_KINDS 同源）。 */
		const POOL_KINDS = Object.freeze(["logic", "normal", "multimodal"]);
		/** 三池显示名＝字典 pool.*（lib/locales），经 poolLabelOf(kind, t) 取，不再内置词表。 */
	/** 面板打开期间模型库跟随版本号轻轮询间隔（毫秒）：系统模型库变化后模型池及时跟随。
 * 拉 `config.version`（单整数比对，极轻）；版本与上次不同才重拉 providers.list。版本号由服务端 config-signal
 * 前进，三个来源：宿主 `llm/adapters-updated` 事件订阅（index.js apply）／providers.list 返回集哈希变化／
 * 模型目录指纹变化（补：config.version 每次调用现算 yml 的 provider→models 指纹，改 yml 的 models
 * 即使不发事件、也即使没人调 providers.list，版本照样前进——否则面板只读版本号就读不到变化，
 * 模型库变化后三个池需及时跟随，不必等用户手动刷新模型清单。
 * 前端无服务端推送通道（HTTP 拉模式），3s 是「第一时间」与
 * 请求量的折中：每 3s 一个数十字节的 POST。 */
	const MODEL_CATALOG_POLL_MS = 3000;
	/** 入口类型标签的轻轮询间隔：服务端在会话预设变更（agent-preset/selected）与每次 LLM 请求时更新观测，
 * 前端无服务端推送通道（HTTP 拉模式），3s 是「及时同步」与请求量的折中（与模型目录跟随同档）。
 * 纯内存读，无磁盘 IO。 */
	const IDENTITY_TYPE_POLL_MS = 3000;
	const PRESET_KIND_LABELS = Object.freeze({ logic: zh["kind.logic"], normal: zh["kind.normal"], multimodal: zh["kind.multimodal"] }); // zh 参照词表（兼容既有导出）；渲染走 kindLabelOf(kind, t)
	/** 规范任务类型词集合（与服务端 TASK_KINDS / POOL_KINDS 同值集）：席位类型面板的直接指定类型
 * 写的就是这三个词（否则面板只能填角色名，
 * 与模型池三档类型对不上；类型词作为席位覆盖值时服务端 taskKindOf 直接按类型生效）。 */
	const CANONICAL_KINDS = new Set(["logic", "normal", "multimodal"]);
	/** 类型标签的两种没有结论文案：
 * - 点此设定：会话在、但还没有判定结论（identity.current 返回 unknown——会话刚建、还没发过请求）。标签本身可点，
 * 点开的是当前席位类型面板，所以文案是邀请用户去点，不是未判定；
 * - 未判定：真拿不到结论——调用方没有 sessionId、identity.current 调用失败、返回形状异常、归类不在三类内。 */
	const IDENTITY_TYPE_UNSET = zh["identity.unset"]; // zh 参照值（兼容既有导出）；渲染走 t("identity.unset")
	const IDENTITY_TYPE_UNKNOWN = zh["identity.unknown"]; // zh 参照值（兼容既有导出）；渲染走 t("identity.unknown")
	/** identityKind → 席位键（lead→main、teammate→team、subagent→task；服务端 hook-core.mjs seatOfIdentityKind 同表，
 * api-pool.mjs poolColumnOf 对这三类同值）。
 * 只认三类：其余身份（unknown、cron…）不回落 main——设类型是写动作，席位不明时不猜（面板显示当前席位未知）。
 * 起席位优先取服务端 identity.current 的 seat 字段（观测身份映射；会话还没发过请求时服务端按会话注册表
 * 推断），旧服务端不带 seat 才用本表按 identityKind 映射。 */
	const SEAT_OF_IDENTITY_KIND = Object.freeze({ lead: "main", teammate: "team", subagent: "task" });
	/** 席位键 → 规范术语（与服务端 SEATS 同词）。 */
	const SEAT_LABELS = Object.freeze({ main: zh["seat.main"], team: zh["seat.team"], task: zh["seat.task"] }); // zh 参照词表（兼容既有导出）；渲染走 seatLabelOf(seat, t)
		/** 三个席位键（与服务端 SEATS 同词）。 */
		const SEATS = Object.freeze(["main", "team", "task"]);
	/** identity.current 的 data → 标签文字：`角色名 · 归类`（如 expert-team-architect · 逻辑型、ptc · 逻辑型）；
 * 手动指定类型时（override=true）追加「 · 手动」——让人一眼看出这个类型是谁定的；
 * 拿不到角色名时只显示归类（如 普通）；unknown →「点此设定」（见 IDENTITY_TYPE_UNSET）；字段缺失、未知 kind
 * 一律「未判定」（不猜）。
 * 归类只做 kind→中文映射——判定在服务端 queuePlanOf 同一次算，UI 不另造。
 * 角色名取原名不翻译（标签要显示的是 agentPreset 角色名，不是只显示大类）。
 * 取名顺序（有手选角色时优先显示手选的）：手选 → overrideRole 优先；自动 → identityKey
 * 优先，缺席才用 agentPreset。identityKey 就是路由实际拿来查映射表的那个身份标识（api-pool.mjs identityKeyOf：
 * 团队席位名覆盖 preset 名；席位类型覆盖时＝用户设的类型），所以角色名与归类恒同源。
 * 专家团席位会话（source=role-name）的 agentPreset 是会话头里的宿主 preset（如 standard），席位名只在
 * identityKey——若按 agentPreset 优先，席位会被显示成 standard 而不是 expert-team-backend。 */
	function identityTypeLabel(data, t = defaultT) {
		if (!data || typeof data !== "object" || Array.isArray(data)) return t("identity.unknown");
		if (data.unknown === true) return t("identity.unset");
		const kind = typeof data.taskKind === "string" ? data.taskKind : "";
		if (!POOL_KINDS.includes(kind)) return t("identity.unknown"); // 只认三类
		const roleText = (value) => (typeof value === "string" && value.trim() !== "" ? value.trim() : "");
		const manual = data.override === true;
		const rawRole = manual
			? (roleText(data.overrideRole) || roleText(data.identityKey) || roleText(data.agentPreset))
			: (roleText(data.identityKey) || roleText(data.agentPreset));
		// 规范类型词显示为中文类型名（席位类型直选存的就是 logic/normal/multimodal——
		// 原样显示英文键会让人以为又是一套词表；与模型池三档同名同义）。
		const role = CANONICAL_KINDS.has(rawRole) ? kindLabelOf(rawRole, t) : rawRole;
		const kindLabel = kindLabelOf(kind, t);
		const core = role === "" || role === kindLabel ? kindLabel : t("identity.roleKind", { role, kind: kindLabel });
		return manual ? `${core}${t("identity.manualSuffix")}` : core;
	}
	/** identity.current 的 data → 类型面板的「当前席位」判定（纯函数，导出供测试）：
 * - seat：席位键。优先取服务端 seat（观测身份映射，或会话还没发过请求时按会话注册表推断——此时
 * unknown:true、不带 identityKind，只有 seat 说明席位）；服务端没给 seat 再按 identityKind 映射。
 * 都拿不到或不在三类 → null（面板显示当前席位未知、不允许保存）；
 * - known：有没有类型判定结论（unknown → false）。注意它只说明「还没有结论」，不代表席位未知——新会话
 * known=false 但 seat 已推出，面板照常可设定；
 * - manual／role：是否手选（override=true）与当前生效的角色名（取名顺序同 identityTypeLabel：手选优先 overrideRole）；
 * - kindLabel：归类的中文（逻辑型／普通／多模态；拿不到 → 空串）。 */
	function seatTypeOf(data, t = defaultT) {
		const obj = data && typeof data === "object" && !Array.isArray(data) ? data : null;
		const known = obj !== null && obj.unknown !== true;
		const identityKind = known && typeof obj.identityKind === "string" ? obj.identityKind : "";
		const serverSeat = obj !== null && typeof obj.seat === "string" ? obj.seat : "";
		const seat = SEATS.includes(serverSeat)
			? serverSeat
			: (Object.hasOwn(SEAT_OF_IDENTITY_KIND, identityKind) ? SEAT_OF_IDENTITY_KIND[identityKind] : null);
		const roleText = (value) => (typeof value === "string" && value.trim() !== "" ? value.trim() : "");
		const manual = known && obj.override === true;
		const role = manual
			? (roleText(obj.overrideRole) || roleText(obj.identityKey) || roleText(obj.agentPreset))
			: (roleText(obj?.identityKey) || roleText(obj?.agentPreset));
		const kind = known && typeof obj.taskKind === "string" ? obj.taskKind : "";
		// roleDisplay：规范类型词的显示名（逻辑型/普通/多模态）——「当前判定」行不再出现 logic · 逻辑型 双词表叠写
		// （席位类型直选后 overrideRole 存的就是类型词）。role 保持原值（回填角色输入框用）。
		const roleDisplay = CANONICAL_KINDS.has(role) ? kindLabelOf(role, t) : role;
		return { seat, known, manual, role, roleDisplay, kindLabel: POOL_KINDS.includes(kind) ? kindLabelOf(kind, t) : "" };
	}
	/** 把一份 identity.current 数据落到入口 surface：标签文字（identityTypeLabel）＋席位是否判定得出（seatTypeOf）。
 * 入口轮询、类型面板拉取、保存后刷新三处共用，标签与悬停提示不会各看各的。调用失败不调本函数（调用方置「未判定」）。 */
	function applyIdentityToSurface(surface, data, t = defaultT) {
		// 标签字符串照旧写入（兼容读 surface.identityType 的调用方）；同时记下原始 data——入口渲染时按当下语言现算标签。
		surface.setIdentityType(identityTypeLabel(data, t), seatTypeOf(data, t).seat !== null, data);
	}
	/** 入口类型标签的悬停提示（与面板行为同步）：席位判定得出 → 邀请设定，并说明新会话也能先设；
 * 席位推不出 → 如实说暂时不能设定（不发「点此设定」的空邀请）；未拉取 → 按可设定写（拉取完成后按实际状态刷新）。 */
	function identityTypeHint(seatKnown, t = defaultT) {
		if (seatKnown === false) return t("identity.hint.unknownSeat");
		return t("identity.hint.unset");
	}
	/** 模型池设置弹层的六个选项卡（按任务类型分，每页只做一件事；独立的 mapping 页承接全部 agent 类型映射，三池页只剩 API 列表；
 * 另加总开关与生效预览）。 */
	const TAB_ITEMS = Object.freeze([
		"logic",
		"normal",
		"multimodal",
		"mapping",
		"switches",
		"preview"
	]);
		/** 选项卡显示名（字典）：三池页用任务类型名，其余三页各自一条。 */
		function tabLabelOf(id, t = defaultT) {
			return id === "logic" ? t("kind.logic") : id === "normal" ? t("kind.normal") : id === "multimodal" ? t("kind.multimodal")
				: id === "mapping" ? t("tab.mapping") : id === "switches" ? t("switch.title") : id === "preview" ? t("tab.preview") : id;
		}

		/**
 * 生成一次端点请求（URL + fetch init）。统一 POST + JSON 体 `{method, params}`。
 * @param {string} method 四法之一。
 * @param {object} [params] 参数对象；缺省补 `{}`。
 * @returns {{url: string, init: {method: string, headers: object, body: string}}}
 */
		function buildRequest(method, params) {
			return {
				url: API_PATH,
				init: {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ method, params: params && typeof params === "object" ? params : {} })
				}
			};
		}

		/**
 * 调一次端点并归一成 `{ok, data}` / `{ok:false, error}`。传输层异常也折成 `{ok:false}`。
 * @param {typeof fetch} [fetchImpl] 注入点，默认全局 fetch（测试用替身）。
 */
		async function callApi(method, params, fetchImpl) {
			const doFetch = fetchImpl ?? (typeof fetch === "function" ? fetch : null);
			if (!doFetch) return { ok: false, error: defaultT("api.noFetch") };
			const request = buildRequest(method, params);
			let payload;
			try {
				const response = await doFetch(request.url, request.init);
				payload = await response.json();
			} catch (error) {
				return { ok: false, error: defaultT("api.requestFailed", { message: String(error?.message ?? error) }) };
			}
			if (!payload || typeof payload !== "object") return { ok: false, error: defaultT("api.badResponse") };
			if (payload.ok !== true) return { ok: false, error: String(payload.error ?? defaultT("api.unknownError")) };
			return { ok: true, data: payload.data };
		}

		/* ---------- 跨槽面板状态（入口按钮与面板分属两个槽组件，共享 per-session 状态） ---------- */

		/**
 * 每 sessionId 一个面板状态（照 message-feedback surfaceFor 懒建＋ctx.effect 统一 dispose）：
 * - open：API 池面板开关（入口按钮置 true；面板「取消」/遮罩关闭置 false）；
 * - seatOpen：当前席位类型面板开关（两个面板分开：入口旁的类型标签置 true；
 * 与 open 互不相干，两个面板各自开合）；
 * - badge：入口徽标（null=未拉取；false=系统默认；true=非系统默认）；
 * - identityType：入口类型标签（null=未拉取；字符串=逻辑型/普通/多模态/点此设定/未判定）。
 * 各槽组件各自订阅渲染，避免在模块级保存 React state。
 */
		const surfaces = new Map();
		function surfaceFor(sessionId) {
			let surface = surfaces.get(sessionId);
			if (surface === undefined) {
				surface = {
					sessionId,
					open: false,
					openListeners: new Set(),
					seatOpen: false,
					seatOpenListeners: new Set(),
					badge: null,
					badgeListeners: new Set(),
					setBadge(badge) {
						this.badge = badge === true;
						for (const listener of this.badgeListeners) listener(this.badge);
					},
					/** 当前智能体类型标签：null＝未拉取；字符串＝逻辑型/普通/多模态/点此设定/未判定。 */
					identityType: null,
					identityTypeListeners: new Set(),
					/** 席位是否判定得出（入口悬停提示用；与 identityType 同一份 identity.current 现算）：
 * null＝未拉取；true＝面板可直接设定；false＝席位推不出（面板显示当前席位未知，提示如实说不能设定）。 */
					seatKnown: null,
					/** 最近一次 identity.current 的 data（undefined＝未拉取过；null＝拉取失败或拿不到会话；对象＝成功）——入口标签渲染时据它按当下语言现算。 */
					identityRaw: undefined,
					setIdentityType(label, seatKnown = null, raw = undefined) {
						this.identityType = typeof label === "string" && label !== "" ? label : defaultT("identity.unknown");
						if (seatKnown === true || seatKnown === false) this.seatKnown = seatKnown;
						if (raw !== undefined) this.identityRaw = raw;
						for (const listener of this.identityTypeListeners) listener(this.identityType);
					},
					// 值未变直接返回：焦点管理 Esc→close→订阅回调里会再调 setOpen 同步状态，
					// 无短路则同步通知无限递归（会话池面板补焦点后同样暴露）
					setOpen(open) {
						const next = open === true;
						if (this.open === next) return;
						this.open = next;
						for (const listener of this.openListeners) listener(this.open);
					},
					/** 当前席位类型面板开关：与 setOpen 同形（值未变直接返回，防订阅回调同步递归）。 */
					setSeatOpen(open) {
						const next = open === true;
						if (this.seatOpen === next) return;
						this.seatOpen = next;
						for (const listener of this.seatOpenListeners) listener(this.seatOpen);
					},
				};
				surfaces.set(sessionId, surface);
			}
			return surface;
		}

		/** 全局模型池面板状态（sidebar.footer.action 为 root 作用域、无 sessionId，单一 surface）。
 * 打开/关闭经模块级 surface 广播，入口按钮与面板组件各自订阅渲染。 */
		const modelSurface = {
			open: false,
			openListeners: new Set(),
			/** 值未变直接返回：订阅回调里会再调 setOpen 同步状态，无短路则同步通知无限递归
 * （避免关闭弹层时抛 RangeError: Maximum call stack size exceeded）。 */
			setOpen(open) {
				const next = open === true;
				if (this.open === next) return;
				this.open = next;
				for (const listener of this.openListeners) listener(this.open);
			}
		};

		/**
 * 表格行初始化（纯函数，导出供测试）：providers 清单建行，存储槽位覆盖勾选态；
 * 槽位里的 name 在 providers 清单找不到 → 仍显示该行并标 stale（风险 3：
 * 面板侧对照 providers.list 标黄失效条目，先存不改）。
 * 会话池勾选粒度为 API：行＝全量 provider×model（同全局池页数据源），
 * 行键 name=`provider::model`（保存写入 main/team/task 的勾选键），label=`provider · model` 显示标签。
 * 存储旧行（勾选值不含 `::`）＝provider 级行 → 不落组内行，归入返回值 groups（渲染为组头级勾选，
 * 语义＝该 provider 全部 model；用户重新保存即固化为逐 API 行）。行匹配键＝勾选值本身（main/team/task
 * 的非空值），name 仅作显示标签与 stale 行兜底。`provider::model` 键在清单里找不到 →
 * stale API 行追加保数据。
 * @param {object|null} stored 存储槽位（pool.get 的 data；null=系统默认走全默认值）。
 * @param {Array<{id: string, name: string, models?: Array<{id: string}>}>} providerRows providers.list 的 data。
 * @returns {{useSystem, configureTeam, configureTask, rows: Array, groups: Array}}
 * rows 项：{ name(键), label, provider, providerLabel, model, main, team, task, stale, noModel? }
 * groups 项（旧 provider 级行，touched=false＝未被转换）：{ provider, main, team, task, touched, stale }
 */
		function initEditState(stored, providerRows, t = defaultT) {
			const providers = Array.isArray(providerRows) ? providerRows : [];
			const useSystem = stored && typeof stored === "object" ? stored.useSystem !== false : true;
			const configureTeam = stored && typeof stored === "object" ? stored.configureTeam === true : false;
			const configureTask = stored && typeof stored === "object" ? stored.configureTask === true : false;
			const byKey = new Map();
			const rows = [];
			const seenLabels = new Set(); // label＝保存后的 name（唯一约束）；显示名相撞时退 provider id 兜底
			// 「新增即默认选中」（1.0.23）：存储槽位里从没出现过的行（新增 API）默认勾选；
			// 存储里出现过（勾选键或全空记录）的行保持 false 初值、由精确命中覆盖——
			// 全空记录（name=显示标签，三列空串）＝用户明确取消，绝不能翻回勾选。
			// 旧 provider 级形态（值＝裸 provider，或全空行 name=provider id）记录的是 provider 整体
			// → 该 provider 的目录行都算「已记录」（初值 false，组头携带状态）。
			const storedApis = stored && Array.isArray(stored.apis) ? stored.apis : [];
			const recordedKeys = new Set(); // 显式勾选键（provider::model 或裸 provider）
			const explicitEmptyNames = new Set(); // 全空记录行的 name（显示标签或 provider id）
			for (const entry of storedApis) {
				if (!entry || typeof entry !== "object") continue;
				const keys = [...new Set([entry.main, entry.team, entry.task].filter((v) => typeof v === "string" && v !== ""))];
				for (const key of keys) recordedKeys.add(key);
				if (keys.length === 0 && typeof entry.name === "string" && entry.name !== "") explicitEmptyNames.add(entry.name);
			}
			const isRecorded = (provider, model, label) =>
				recordedKeys.has(`${provider}::${model}`) || recordedKeys.has(provider)
				|| explicitEmptyNames.has(label) || explicitEmptyNames.has(provider);
			for (const p of providers) {
				if (!p || typeof p.id !== "string" || p.id === "") continue;
				const pLabel = p.name ?? p.id;
				const models = Array.isArray(p.models) ? p.models : [];
				if (models.length > 0) {
					for (const m of models) {
						if (!m || typeof m.id !== "string" || m.id === "") continue;
						let providerLabel = pLabel;
						let label = `${pLabel} · ${m.id}`;
						if (seenLabels.has(label)) { providerLabel = p.id; label = `${p.id} · ${m.id}`; }
						seenLabels.add(label);
						const unchecked = stored != null && isRecorded(p.id, m.id, label);
						const row = { name: `${p.id}::${m.id}`, label, provider: p.id, providerLabel, model: m.id, main: !unchecked, team: !unchecked, task: !unchecked, stale: false };
						byKey.set(row.name, row);
						rows.push(row);
					}
				} else {
					// 无模型的 provider：退一行「（无模型）」灰显（同全局池页 poolViewRows 的 noModel 口径，不可勾、不落盘）
					rows.push({ name: `${p.id}::`, label: t("name.noModel", { name: pLabel }), provider: p.id, providerLabel: pLabel, model: "", noModel: true, main: false, team: false, task: false, stale: false });
				}
			}
			const providerIds = new Set(providers.filter((p) => p && typeof p.id === "string" && p.id !== "").map((p) => p.id));
	/** provider → 该 provider 在宿主 providers 清单里的 model 集合（宿主清单是唯一依据，用于剔除清单外条目）。 */
	const modelsOf = new Map(providers.filter((p) => p && typeof p.id === "string" && p.id !== "").map((p) => [p.id, new Set((Array.isArray(p.models) ? p.models : []).filter((m) => m && typeof m.id === "string" && m.id !== "").map((m) => m.id))]));
			const legacyGroups = new Map();
			const seatValuesOf = (entry) => ({
				main: typeof entry.main === "string" && entry.main !== "",
				team: typeof entry.team === "string" && entry.team !== "",
				task: typeof entry.task === "string" && entry.task !== "",
			});
			for (const entry of storedApis) {
				if (!entry || typeof entry !== "object") continue;
				const seats = seatValuesOf(entry);
				// 行键＝勾选值本身（main/team/task 三列勾选时写的键）：新格式 `provider::model`，旧格式裸 provider。
				// name 字段自 起是显示标签，不参与匹配（仅作 stale 行的标签兜底）。
				const keys = [...new Set([entry.main, entry.team, entry.task].filter((v) => typeof v === "string" && v !== ""))];
				if (keys.length === 0) {
					// 三列全空的旧 provider 级行也建组，给 UI 入口（组头三列勾选框初始全不勾，
					// 值＝裸 provider；勾选任一列＝按 convertLegacyGroup 的固化语义写入；语义等价：不勾＝无权限）。
					// 判定：name＝当前 providers 清单里的裸 provider id（旧版 name 字段即 provider）——
					// 新格式全空行的 name＝显示标签（provider · model 形），不在 provider 清单，不误建组。
					const legacyName = typeof entry.name === "string" && entry.name !== "" && providerIds.size > 0 && providerIds.has(entry.name)
						? entry.name
						: null;
					if (legacyName !== null && !legacyGroups.has(legacyName)) {
						// name 已过 providerIds.has 判定 → 必在清单内，stale 恒 false
						legacyGroups.set(legacyName, { provider: legacyName, main: false, team: false, task: false, touched: false, stale: false });
					}
					continue;
				}
				for (const key of keys) {
					if (key.includes("::")) {
						// 新键行：精确覆盖组内行的勾选态。
						// 宿主 providers 清单是唯一依据：清单外（provider 删除 / model 下架）的条目直接跳过，不追加 stale 行。
						// 不在宿主清单里的条目不应显示在对话池里（与全局池同源缺陷）。
						const cut = key.indexOf("::");
						const provider = key.slice(0, cut);
						const model = key.slice(cut + 2);
						const inGear = providerIds.has(provider) && (modelsOf.get(provider)?.has(model) ?? false);
						if (!inGear) continue;
						let row = byKey.get(key);
						if (!row) {
							const label = typeof entry.name === "string" && entry.name !== "" && !seenLabels.has(entry.name)
								? entry.name
								: (model === "" ? t("name.noModel", { name: provider }) : `${provider} · ${model}`);
							row = { name: key, label, provider, providerLabel: provider, model, main: false, team: false, task: false, stale: false };
							seenLabels.add(label);
							rows.push(row);
						}
						Object.assign(row, seats);
					} else {
						// 旧 provider 级行：值＝裸 provider，归组头（不落组内行；匹配层命中该 provider 全部 model）
						// 宿主清单无此 provider → 同样不显示。
						if (!providerIds.has(key)) continue;
						let group = legacyGroups.get(key);
						if (!group) {
							group = { provider: key, main: false, team: false, task: false, touched: false, stale: false };
							legacyGroups.set(key, group);
						}
						Object.assign(group, seats);
					}
				}
			}
			return { useSystem, configureTeam, configureTask, rows, groups: [...legacyGroups.values()] };
		}

		/** 会话池行随 providers 清单刷新（纯函数，导出供测试，反馈项）：
 * 打开期间宿主增减模型后重拉 providers.list 时调用——只更新 stale 判定与补缺失行，不动用户勾选态：
 * 1) 既有行（含 noModel 行）重判 stale（provider::model 不在清单 → stale:true；noModel 行按 provider 判）；
 * 2) 清单里有、rows 没有的组合追加为默认勾选行（1.0.23 新增即默认选中：新 API 三列 true）；
 * 3) 无 models 的 provider 在 rows 里无行时追加「（无模型）」行。
 * 返回新 rows 数组；行结构与 initEditState 产出一致（name=`provider::model`、label=provider · model）。 */
		function mergeRowsWithProviders(rows, providers, t = defaultT) {
			const providersList = Array.isArray(providers) ? providers : [];
			const byName = new Map();
			const seenLabels = new Set();
			for (const row of Array.isArray(rows) ? rows : []) {
				if (!row) continue;
				if (typeof row.name === "string") byName.set(row.name, row);
				if (typeof row.label === "string") seenLabels.add(row.label);
			}
			const next = (Array.isArray(rows) ? rows : []).map((row) => {
				if (!row) return row;
				if (row.noModel === true) {
					const invalid = !providerRegistered(providersList, row.provider);
					return row.stale === invalid ? row : { ...row, stale: invalid };
				}
				const invalid = !routeExists(providersList, row.provider, row.model);
				return row.stale === invalid ? row : { ...row, stale: invalid };
			});
			const out = [...next];
			const existingNames = new Set(byName.keys());
			for (const p of providersList) {
				if (!p || typeof p.id !== "string" || p.id === "") continue;
				const pLabel = p.name ?? p.id;
				const models = Array.isArray(p.models) ? p.models : [];
				if (models.length > 0) {
					for (const m of models) {
						if (!m || typeof m.id !== "string" || m.id === "") continue;
						const key = `${p.id}::${m.id}`;
						if (existingNames.has(key)) continue;
						let label = `${pLabel} · ${m.id}`;
						if (seenLabels.has(label)) label = `${p.id} · ${m.id}`;
						seenLabels.add(label);
						// 1.0.23 新增即默认选中：打开期间新出现的 API 默认三列勾选（保存即按当前值落盘）
						const row = { name: key, label, provider: p.id, providerLabel: pLabel, model: m.id, main: true, team: true, task: true, stale: false };
						byName.set(key, row);
						existingNames.add(key);
						out.push(row);
					}
				} else {
					const key = `${p.id}::`;
					if (existingNames.has(key)) continue;
					const label = t("name.noModel", { name: pLabel });
					seenLabels.add(label);
					const row = { name: key, label, provider: p.id, providerLabel: pLabel, model: "", noModel: true, main: false, team: false, task: false, stale: false };
					byName.set(key, row);
					existingNames.add(key);
					out.push(row);
				}
			}
			return out;
		}

		/* ---------- 模型池设置 纯函数（导出供测试，不依赖 React/DOM） ---------- */

		/**
 * 会话池允许集命中（纯函数，导出供测试）：`provider::model` 精确命中 ∨ 裸 provider（旧 provider 级行值）命中。
 * 与服务端 lib/adapter/api-pool.mjs sessionPoolAllows 同规则镜像（面板不能 import 服务端模块，
 * 同 parseTimeSegment 系列的镜像先例）；预览页用它按新键语义过滤全局池条目。
 * @param {Set<string>|null} set 预览允许集（元素＝行值原样）；null＝不限制。
 * @param {string} provider @param {string|undefined} model
 */
		function sessionPoolAllows(set, provider, model) {
			if (!set) return true;
			const key = `${provider}::${model ?? ""}`;
			return set.has(key) || set.has(provider);
		}

		/**
 * 模型池编辑态初始化（面板打开时调用）。
 * @param {object|null} stored modelPool.get 的 data（含 apiSwitches/pools；null=未配置）。
 * @param {object|null} allowedView allowedModels.get 的 data（含 source/enabled/allowedModels/revision）。
 * @param {Array<{id:string, name:string}>} providerRows providers.list 的 data。
 * @returns {{apiSwitches:Array, pools:Object, allowedSource:string, allowedEnabled:boolean,
 * allowedRevision:(number|undefined), syncHint:string}}
 */
		function initModelPoolState(stored, allowedView, providerRows, t = defaultT) {
			const st = stored && typeof stored === "object" ? stored : null;
			const providers = Array.isArray(providerRows) ? providerRows : [];
			const providerIds = new Set(providers.map((p) => p.id).filter((id) => typeof id === "string" && id !== ""));
			const sv = allowedView && typeof allowedView === "object" ? allowedView : null;
			const allowedSource = sv && typeof sv.source === "string" ? sv.source : "none";
			const allowedEnabled = sv ? sv.enabled === true : false;
			const allowedRevision = sv && Number.isFinite(sv.revision) ? sv.revision : undefined;

			// 总开关表：stored 的行原样保留（含 providers 外已失效的，标 stale 不删——用户已配即保留）。
			// 时段：新字段 disabledWindows（禁用段列表）优先，旧字段 window（可用时段）取补集转入（与服务端
			// lib/model-pool.mjs disabledSegmentsOf 同口径）；编辑态里 disabledWindows 存段对象 [{start,end,enabled}]（分钟，
			// enabled=false＝停用）；缓存（disabledWindowCache）一并读入编辑态（客户端「建过即记」补槽）。
			// 所有 provider 一视同仁自动登记：providers 里每个 provider
			// 都有勾选行——存储已有行原样保留（含用户已取消的 enabled:false），缺失的追加 {enabled:true} 于末尾。
			// 未登记概念移除：不再给未入表 provider 发未登记（自动可用）徽标与无勾选框的不可管理形态（设不了
			// 时段、取消不了）。污染防护由保存只写用户改动的行承担
			// （buildModelPoolPayload 逐行合并，未动行不写回）。
			const storedSwitches = (Array.isArray(st?.apiSwitches) ? st.apiSwitches : []).map((sw) => ({
				provider: sw.provider,
				enabled: sw.enabled === "blocked" ? "blocked" : sw.enabled === true, // 三档带出：'blocked' 编辑态原样，不降级成布尔
				// 双形态读入：新字段带停用标志原样保留；旧行只有 window 字段 → 补集段（启用态）
				disabledWindows: sw.disabledWindows !== undefined && sw.disabledWindows !== null
					? windowsOfSwitch(sw.disabledWindows)
					: mergeDisabledSegments(legacyWindowToDisabled(sw?.window)).map((s) => ({ start: s.start, end: s.end, enabled: true })),
				// 周末配置（1.0.11）：编辑态镜像 enabled 与段列表；无键＝未启用（weekendEnabled:false）
				weekendEnabled: sw.weekend && typeof sw.weekend === "object" && sw.weekend.enabled === true,
				weekendWindows: sw.weekend && typeof sw.weekend === "object" && Array.isArray(sw.weekend.disabledWindows)
					? windowsOfSwitch(sw.weekend.disabledWindows)
					: [],
				weekendAvailability: sw.weekend && typeof sw.weekend === "object" && sw.weekend.availability !== undefined ? sw.weekend.availability : undefined,
				weekendInherit: sw.weekend && typeof sw.weekend === "object" && typeof sw.weekend.inherit === "boolean" ? sw.weekend.inherit : undefined,
				apis: initSwitchApis(sw.apis),
				stale: providerIds.size > 0 && !providerIds.has(sw.provider),
			}));
			// 时段按序号缓存：服务端缓存（清洗）＋「建过即记」——在表时段按序号补进同 cacheKey 槽位
			const windowCache = initDisabledWindowCache(st?.disabledWindowCache, storedSwitches);
			const apiSwitches = expandSwitchList(storedSwitches, providers);

			// 一打开就能用；新增即默认选中（1.0.23）：无论是否保存过，宿主目录里存储没记录的组合一律默认勾选——
			// 存储条目的 enabled 原样保留（用户显式取消过的 enabled:false 不会被翻回，expandPoolList 只对「缺失组合」用 defaultEnabled）。
			// 注意：服务端 modelPool.get 未保存时可能用宿主 allowedModels 补齐 pools.normal（并附 defaults.normal），
			// 那不是用户保存——判据只看 updatedAt，不能把服务端补齐当成「已保存过」。
			// 普通池走宿主 allowedModels 真源时，stored 普通池里 enabled:false 的组合是用户取消名单：
			// 它们不在 allowedModels（导出时被过滤），若不保留名单就会被当成「新增组合」误勾——必须保留未勾。
			const keepDisabledNormal = new Set(
				(Array.isArray(st?.pools?.normal) ? st.pools.normal : [])
					.filter((e) => e && typeof e.provider === "string" && typeof e.model === "string" && e.enabled === false)
					.map((e) => `${e.provider}\u0000${e.model}`)
			);
			const poolOpts = { defaultEnabled: true };
			const poolsOf = (kind) => expandPoolList(Array.isArray(st?.pools?.[kind]) ? st.pools[kind] : [], providers, poolOpts);
			// 普通池:宿主 allowedModels 为主（双向同步真源；settings/profile 任一来源都算）；
			// source='none'（宿主未登记）→ 用本地持久普通池。
			// 三池均经 expandPoolList 全量展开（20:03 固定位置；22:38 起平铺排序）：
			// 数组＝存储条目（保序保 enabled）在前＋缺失组合按 providers 序追加在后（勾选态见 expandPoolList）。
			const hostReadable = allowedSource !== "none" && Array.isArray(sv?.allowedModels);
			const normal = hostReadable ? expandPoolList(sv.allowedModels.map((e) => ({ provider: e.provider, model: e.model })), providers, { defaultEnabled: true, keepDisabled: keepDisabledNormal }) : poolsOf("normal");
			const pools = {
				logic: poolsOf("logic"),
				normal,
				multimodal: poolsOf("multimodal"),
			};
			const syncHintKey = allowedSource === "settings" ? "sync.settings" : allowedSource === "profile" ? "sync.profile" : "sync.none";
		const syncHint = t(syncHintKey);
			return { apiSwitches, pools, allowedSource, allowedEnabled, allowedRevision, syncHint, syncHintKey, disabledWindowCache: windowCache };
		}

		/** 构建保存 payload（modelPool.set 的 body）。表单态 → 存储形态：disabledWindows 启用段对象经 mergeDisabledSegments
 * 归一（重叠/相邻合并、跨零点接回、按起点序）后格式化成 "HH:MM-HH:MM" 串（旧存储形态不变），停用段保留
 * {start,end,enabled:false} 对象排在启用段之后（服务端 normalize 同口径）；无 stale 字段；不再写旧字段 window；
 * API 级覆盖 apis 字典 → 数组（apiOverridesOf：inherit:true 只存 model+inherit；inherit:false 带 enabled，
 * 时段字段按 windowsInherited 写——继承不写字段，独立（含 []）写字段， 语义解耦）。
 * 第二参 providers（可选，纯函数供测试直调）：非空时池条目写 payload 前剔除 stale（provider 不在清单或 model
 * 已下架的不进 pools——杜绝已删模型挂回池存储，反馈项）；清单为空不过滤（保数据取向）。 */
		function buildModelPoolPayload(state, providers) {
			const apiSwitches = (Array.isArray(state?.apiSwitches) ? state.apiSwitches : []).map((sw) => {
				const overrides = apiOverridesOf(sw.apis);
				return {
					provider: sw.provider,
					enabled: sw.enabled === "blocked" ? "blocked" : sw.enabled === true, // 三档写穿：'blocked' 不折叠成 false
					disabledWindows: windowsPayloadOf(sw.disabledWindows),
					// 周末配置（1.0.11）：启用才写键（缺省＝未启用）；段列表经 windowsPayloadOf 归一；停用键不写（回到单套语义）
					...(sw.weekendEnabled === true ? { weekend: { enabled: true, disabledWindows: windowsPayloadOf(sw.weekendWindows), ...(sw.weekendAvailability !== undefined ? { availability: sw.weekendAvailability } : {}), ...(sw.weekendInherit !== undefined ? { inherit: sw.weekendInherit } : {}) } } : {}),
					...(overrides.length > 0 ? { apis: overrides } : {}),
				};
			});
			const providersKnown = Array.isArray(providers) && providers.length > 0;
			const mkPool = (kind) => (Array.isArray(state?.pools?.[kind]) ? state.pools[kind] : [])
				.filter((e) => e && typeof e.provider === "string" && e.provider !== "" && typeof e.model === "string" && e.model !== "")
				.filter((e) => !providersKnown || routeExists(providers, e.provider, e.model))
				.map((e) => ({ provider: e.provider, model: e.model, enabled: e.enabled !== false }));
			return {
				apiSwitches: apiSwitches.filter((sw) => typeof sw.provider === "string" && sw.provider !== ""),
				pools: { logic: mkPool("logic"), normal: mkPool("normal"), multimodal: mkPool("multimodal") },
			};
		}

		/** 编辑态时段列表 → 存储形态（buildModelPoolPayload 用）：启用段合并排序为字符串在前，停用段（enabled:false）
 * 对象 {start:"HH:MM",end:"HH:MM",enabled:false} 按原相对顺序在后——与 normalizeModelPool 同口径。 */
		function windowsPayloadOf(segments) {
			const all = parseSegmentsLoose(segments);
			const active = all.filter((s) => s.enabled !== false);
			const stopped = all.filter((s) => s.enabled === false);
			return [
				...mergeDisabledSegments(active).map(formatTimeSegment),
				...stopped.map((s) => ({ start: formatMinute(s.start), end: formatMinute(s.end), enabled: false })),
			];
		}

		/** 总开关单行翻转（纯函数，返回新数组）。checked 兼容三档：true|false|'blocked'。 */
		function toggleApiSwitch(apiSwitches, provider, checked) {
			const value = checked === "blocked" ? "blocked" : checked === true;
			return apiSwitches.map((sw) => (sw.provider === provider ? { ...sw, enabled: value } : sw));
		}

		/** 总开关禁用段写入（纯函数）：segments 为段对象 [{start,end}]（分钟，面板滑块态，未归一）；provider 不在表 → 原引用。 */
		function setDisabledWindows(apiSwitches, provider, segments) {
			if (!apiSwitches.some((sw) => sw.provider === provider)) return apiSwitches;
			const next = Array.isArray(segments) ? segments : [];
			return apiSwitches.map((sw) => (sw.provider === provider ? { ...sw, disabledWindows: next } : sw));
		}

		/* ---------- 周末/工作日双时段（1.0.11）---------- */

		/** 启用/停用某 provider 的周末配置（纯函数）：启用时把当前工作日套复制为周末初值（开放即复制）；
		 * 停用只翻 weekendEnabled（weekendWindows 保留，再次启用不覆盖用户上次编辑？——启用即复制当下默认配置：停用即弃，再启用重新复制）。 */
		function setWeekendEnabled(apiSwitches, provider, enable) {
			if (!apiSwitches.some((sw) => sw.provider === provider)) return apiSwitches;
			return apiSwitches.map((sw) => {
				if (sw.provider !== provider) return sw;
				if (enable !== true) return { ...sw, weekendEnabled: false, weekendWindows: [] };
				const copied = Array.isArray(sw.disabledWindows) ? sw.disabledWindows.map((s) => ({ ...s })) : [];
				return { ...sw, weekendEnabled: true, weekendWindows: copied };
			});
		}

		/** 周末套禁用段写入（纯函数；provider 不在表或未启用周末 → 原引用）。 */
		function setWeekendWindows(apiSwitches, provider, segments) {
			if (!apiSwitches.some((sw) => sw.provider === provider && sw.weekendEnabled === true)) return apiSwitches;
			const next = Array.isArray(segments) ? segments : [];
			return apiSwitches.map((sw) => (sw.provider === provider ? { ...sw, weekendWindows: next } : sw));
		}

		/** 总开关三档滑块（纯函数； 取代布尔勾选语义，布尔调用行为不变）：provider 不在表 →
 * 非 off 档即追加 {provider, enabled:<value>, disabledWindows:[]}；在表 → 写该档；不在表且 off → 原引用。 */
		function setApiSwitchChecked(apiSwitches, provider, checked) {
			const value = checked === "blocked" ? "blocked" : checked === true;
			if (!apiSwitches.some((sw) => sw.provider === provider)) {
				return value === false ? apiSwitches : addApiSwitch(apiSwitches, provider, value);
			}
			return toggleApiSwitch(apiSwitches, provider, value);
		}

		/** 追加一条总开关（唯一权威：provider 已存在则忽略，不去重删除既有）；默认右档、无禁用段；enabled 兼容三档。 */
		function addApiSwitch(apiSwitches, provider, enabled = true) {
			if (typeof provider !== "string" || provider === "" || apiSwitches.some((sw) => sw.provider === provider)) {
				return apiSwitches;
			}
			return [...apiSwitches, { provider, enabled: enabled === "blocked" ? "blocked" : enabled === true, disabledWindows: [] }];
		}

		/* ---------- API 级覆盖（provider 分块两层：API 可继承 provider 或独立设置） ----------
 * 编辑态里 apiSwitches[].apis 为 model → 配置的字典：{ model: { inherit, enabled, windowsInherited, disabledWindows(段对象|null), stale } }。
 * 缺省＝该 model 继承 provider（apis 字典里没有该 model，或该 model inherit:true）。
 * 语义解耦：可用性（enabled）与时段来源（windowsInherited + disabledWindows）是两个独立开关。 */

		/** 存储态 sw.apis 数组 → 编辑态字典（model → 配置）。非法项跳过。
 * 语义解耦（可用性 ⊥ 时段来源）：inherit:false 条目带 windowsInherited 标志——
 * disabledWindows 字段缺省＝时段继承 provider（windowsInherited:true，编辑态时段置 []）；字段存在
 * （含空数组＝独立且无自有时段）＝windowsInherited:false。与存储层 normalizeApiOverrides / 判定层
 * api-pool.mjs apiSwitchVerdictOf 同口径。 */
		function initSwitchApis(swApis) {
			const map = {};
			for (const ae of Array.isArray(swApis) ? swApis : []) {
				if (!ae || typeof ae !== "object" || typeof ae.model !== "string" || ae.model === "") continue;
				if (ae.inherit === false) {
					// 显式 windowsInherited 标记优先（1.0.13：true 且带 disabledWindows＝时段继承但保留已配段）；旧数据按字段是否存在推断
					const hasWindows = ae.disabledWindows !== undefined && ae.disabledWindows !== null;
					const windowsInherited = typeof ae.windowsInherited === "boolean" ? ae.windowsInherited : !hasWindows;
					map[ae.model] = {
						model: ae.model,
						inherit: false,
						enabled: ae.enabled === "blocked" ? "blocked" : ae.enabled === true, // 三档带出
						windowsInherited,
						disabledWindows: windowsOfSwitch(ae.disabledWindows),
						// 周末配置（1.0.11）：API 级同构；enabled=false/无键＝未启用
						weekendEnabled: ae.weekend?.enabled === true,
						weekendWindows: Array.isArray(ae.weekend?.disabledWindows)
							? windowsOfSwitch(ae.weekend.disabledWindows)
							: [],
						weekendAvailability: ae.weekend?.availability !== undefined ? ae.weekend.availability : undefined,
						weekendInherit: typeof ae.weekend?.inherit === "boolean" ? ae.weekend.inherit : undefined,
						// 「独立可用性」勾选态（1.0.13）：显式布尔标记优先；旧数据无标记（继承语义条目）沿用旧推断＝已接管
						availIndependent: ae.availIndependent !== false,
					};
				} else {
					map[ae.model] = { model: ae.model, inherit: true, enabled: true, windowsInherited: true, disabledWindows: [], weekendEnabled: false, weekendWindows: [], weekendAvailability: undefined, weekendInherit: undefined, availIndependent: false };
				}
			}
			return map;
		}

		/** 编辑态字典 → 存储态 apis 数组（buildModelPoolPayload 用）：按 model 码点序；inherit:true 只存 model+inherit。
 * inherit:false 存 model+inherit+enabled；显式布尔标记 availIndependent / windowsInherited 原样带出（1.0.13：
 * 勾选态跨保存/重载保真，取消勾选后已配时段仍写 disabledWindows 字段但 windowsInherited:true 保留不生效）；
 * 旧态缺标记时不写该键（服务端 normalizeApiOverrides 同口径：缺键按旧规则推断）。 */
		function apiOverridesOf(apis) {
			const out = [];
			for (const model of Object.keys(apis || {}).sort(cmpText)) {
				const e = apis[model];
				if (!e || e.stale === true) continue; // 已失效的 provider 模型覆盖不写回
				if (e.inherit === false) {
					const hasArray = e.disabledWindows !== undefined && e.disabledWindows !== null;
					const retainedData = hasArray && Array.isArray(e.disabledWindows) && e.disabledWindows.length > 0;
					// 空壳条目（可用性跟随 provider、时段继承且无保留段数据、周末未启用）＝语义等同无覆盖 → 不写残留条目
					if (e.availIndependent === false && e.windowsInherited !== false && !retainedData && e.weekendEnabled !== true) continue;
					const item = { model, inherit: false, enabled: e.enabled === "blocked" ? "blocked" : e.enabled === true };
					if (typeof e.availIndependent === "boolean") item.availIndependent = e.availIndependent;
					if (hasArray) item.disabledWindows = windowsPayloadOf(e.disabledWindows); // 含继承态保留的段（windowsInherited:true 时仅保留不生效）
					if (typeof e.windowsInherited === "boolean") item.windowsInherited = e.windowsInherited;
					// 周末配置（1.0.11）：API 级同构；启用才写键
					if (e.weekendEnabled === true) item.weekend = { enabled: true, disabledWindows: windowsPayloadOf(e.weekendWindows), ...(e.weekendAvailability !== undefined ? { availability: e.weekendAvailability } : {}), ...(e.weekendInherit !== undefined ? { inherit: e.weekendInherit } : {}) };
					out.push(item);
				} else {
					out.push({ model, inherit: true });
				}
			}
			return out;
		}

		/** API 覆盖：时段来源切换（语义解耦：只管时段继承 provider / 独立设置，与可用性脱钩）。
 * 切独立：无既有覆盖则新建 {enabled:true, windowsInherited:false, disabledWindows:null}——**不写时段字段**，
 * 时段继承 provider 直至用户添加（防切独立即全天偷跑）；有覆盖则只翻 windowsInherited 标志，
 * 保留既有 enabled 与 disabledWindows（不清空）。切继承：windowsInherited:true——可用性覆盖保留（两开关独立）。 */
		function setApiOverrideWindowsSource(apiSwitches, provider, model, independent) {
			if (!apiSwitches.some((sw) => sw.provider === provider)) return apiSwitches;
			return apiSwitches.map((sw) => {
				if (sw.provider !== provider) return sw;
				const apis = { ...(sw.apis || {}) };
				const cur = apis[model];
				if (independent === true) {
					if (cur && cur.inherit === false) {
						if (cur.windowsInherited === false) return sw; // 已是独立，原引用
						apis[model] = { ...cur, windowsInherited: false };
					} else {
						// 新建覆盖行（1.0.11）：provider 已启用周末 → 同步启用并复制默认时段为周末初值（否则该行两套会共用一份）
						const wkOn = sw.weekendEnabled === true;
						apis[model] = { model, inherit: false, enabled: true, windowsInherited: false, disabledWindows: null, weekendEnabled: wkOn, weekendWindows: wkOn ? [] : [], weekendAvailability: wkOn ? sw.enabled : undefined, weekendInherit: wkOn ? false : undefined, availIndependent: false };
					}
				} else {
					if (!cur || cur.inherit !== false || cur.windowsInherited !== false) return sw; // 时段本就继承，原引用
					apis[model] = { ...cur, windowsInherited: true };
				}
				return { ...sw, apis };
			});
		}

		/** API 覆盖：可用性三档滑块写回（取代布尔勾选；checked ∈ true|false|'blocked'）。
 * 与时段来源脱钩不变：无条目时新建可用性覆盖——时段继承 provider（windowsInherited:true，保存不写时段字段）；
 * 有覆盖则只写 enabled，时段不牵动。布尔调用（旧 onApiEnabled 路径）行为不变。 */
		function setApiOverrideEnabled(apiSwitches, provider, model, checked) {
			const value = checked === "blocked" ? "blocked" : checked === true;
			if (!apiSwitches.some((sw) => sw.provider === provider)) return apiSwitches;
			return apiSwitches.map((s) => {
				if (s.provider !== provider) return s;
				const apis = { ...(s.apis || {}) };
				const cur = apis[model];
				if (cur && cur.inherit === false) apis[model] = { ...cur, enabled: value };
				else apis[model] = { model, inherit: false, enabled: value, windowsInherited: true, disabledWindows: null, weekendEnabled: s.weekendEnabled === true, weekendWindows: [], weekendAvailability: s.weekendEnabled === true ? value : undefined, weekendInherit: s.weekendEnabled === true ? true : undefined, availIndependent: true };
				return { ...s, apis };
			});
		}

		/** API 覆盖：独立时段内容写入（滑块/输入/增删/停用；UI 只在时段独立时可达，此处对无条目/时段继承条目
 * 兜底创建独立覆盖——enabled 保持缺省 true）。数组恒写（含 []＝独立且无自有时段，保真区分）。 */
		function setApiOverrideWindows(apiSwitches, provider, model, segments) {
			if (!apiSwitches.some((sw) => sw.provider === provider)) return apiSwitches;
			return apiSwitches.map((s) => {
				if (s.provider !== provider) return s;
				const apis = { ...(s.apis || {}) };
				const cur = apis[model];
				const nextWindows = Array.isArray(segments) ? segments : [];
				if (cur && cur.inherit === false) apis[model] = { ...cur, windowsInherited: false, disabledWindows: nextWindows };
				else apis[model] = { model, inherit: false, enabled: true, windowsInherited: false, disabledWindows: nextWindows, weekendEnabled: s.weekendEnabled === true, weekendWindows: [], weekendAvailability: s.weekendEnabled === true ? true : undefined, weekendInherit: s.weekendEnabled === true ? false : undefined, availIndependent: false };
				return { ...s, apis };
			});
		}

		/* ---------- 时段停用开关（不必每次删除再重建）与按序号缓存 ---------- */

		/** 段停用/恢复开关（纯函数，返回新段数组；index 越界 → 原引用）。停用只翻 enabled 标志，起止与位置都不动。 */
		function setSegmentEnabled(segments, index, enabled) {
			const list = Array.isArray(segments) ? segments : [];
			if (!Number.isInteger(index) || index < 0 || index >= list.length) return segments;
			const next = [...list];
			next[index] = { ...list[index], enabled: enabled === true };
			return next;
		}

		/** 追加一条任务池行到该池末尾（复合重复拒绝；未知 kind 拒绝）。 */
		function addPoolEntry(pools, kind, entry) {
			if (!POOL_KINDS.includes(kind)) return pools;
			const list = Array.isArray(pools?.[kind]) ? pools[kind] : [];
			const route = Array.isArray(pools) ? (entry && typeof entry.provider === "string" ? `${entry.provider}\u0000${entry.model}` : null) : null;
			if (!entry || typeof entry.provider !== "string" || entry.provider === "" || typeof entry.model !== "string" || entry.model === "") {
				return pools;
			}
			if (list.some((e) => e.provider === entry.provider && e.model === entry.model)) return pools;
			return { ...pools, [kind]: [...list, { provider: entry.provider, model: entry.model, enabled: true }] };
		}

		/** 池行勾选翻转（纯函数）：enabled=false 时该行保留在原位但变灰、不参与队列。 */
		function togglePoolEntry(pools, kind, index, checked) {
			const list = Array.isArray(pools?.[kind]) ? [...pools[kind]] : [];
			if (!Number.isInteger(index) || index < 0 || index >= list.length) return pools;
			list[index] = { ...list[index], enabled: checked === true };
			return { ...pools, [kind]: list };
		}

		/** 池页勾选（纯函数，「打勾生效」）：按 provider+model 定位（不依赖显示序）。
 * 不在池 → 勾选即追加到末尾 {provider, model, enabled:true}，取消 → 原引用；
 * 在池 → 置 enabled=checked（取消保留顺序不删行，重新勾选回到原位）。 */
		function setPoolEntryChecked(pools, kind, provider, model, checked) {
			if (!validRoute(provider, model)) return pools;
			const list = Array.isArray(pools?.[kind]) ? pools[kind] : [];
			const index = list.findIndex((e) => e && e.provider === provider && e.model === model);
			if (index < 0) return checked === true ? addPoolEntry(pools, kind, { provider, model }) : pools;
			if ((list[index].enabled !== false) === (checked === true)) return pools;
			return togglePoolEntry(pools, kind, index, checked);
		}
		/** 宿主模型库清单判定（总开关页展示面的唯一依据）：providers.list 里的 provider 与 model 才算「在系统清单内」。
		 * 服务商级只传 provider；模型级传 provider+model。开关表（sw / sw.apis）只作台账，不参与显隐。 */
		function catalogEntryOf(providers, provider, model) {
			if (typeof provider !== "string" || provider === "") return false;
			const row = (Array.isArray(providers) ? providers : []).find((p) => p && p.id === provider);
			if (!row) return false;
			if (model === undefined) return true;
			if (typeof model !== "string" || model === "") return false;
			return (Array.isArray(row.models) ? row.models : []).some((m) => m && m.id === model);
		}

		function validRoute(provider, model) {
			return typeof provider === "string" && provider !== "" && typeof model === "string" && model !== "";
		}

		/** 模型级注册判定（纯函数，导出供测试）：provider 在 providers 清单 且 model 在该 provider.models 里。
 * 清单为空（拉取失败）→ 返回 false（调用方按不可判定处变通：保存过滤等一律以清单非空才过滤兜底）。 */
		function routeExists(providers, provider, model) {
			if (!Array.isArray(providers) || providers.length === 0) return false;
			if (!validRoute(provider, model)) return false;
			for (const p of providers) {
				if (!p || p.id !== provider) continue;
				return Array.isArray(p.models) && p.models.some((m) => m && typeof m.id === "string" && m.id === model);
			}
			return false;
		}

		/** provider 注册判定（纯函数，导出供测试）：provider 在 providers 清单（模型级判定的 provider 维度）。 */
		function providerRegistered(providers, provider) {
			if (!Array.isArray(providers) || providers.length === 0) return false;
			return typeof provider === "string" && provider !== "" && providers.some((p) => p && p.id === provider);
		}

		/** 字典序比较（码点序，与环境 locale 无关，测试可复现）。 */
		function cmpText(a, b) {
			const x = String(a); const y = String(b);
			return x < y ? -1 : x > y ? 1 : 0;
		}

		/** 池数组全量展开（纯函数，20:03 固定位置；22:38 起平铺排序）：
 * 数组＝全量有序列表（含未勾选）。加载时构建＝既有存储条目（保持顺序与 enabled）在前＋
 * 缺失的 provider×model 组合按 providers.list 顺序追加在后（同 provider 内按 models 顺序，
 * 追加项默认 enabled:false 未勾选）。此后顺序只随拖动（arrayMove/dropPoolEntry）变化；
 * 保存 payload 写全量（勾选 enabled:true、未勾 enabled:false），固定位置跨会话稳定。
 * 非法条目（空 provider/model）剥除、复合键去重（首个保留——服务端 normalizeModelPool 同拒重复路由）；
 * providers 清单外的 stale 条目原位保留（不丢数据）；无 models 的 provider 不追加（无组合可加）。 */
	/** 总开关表全量展开（所有 provider 一视同仁，均有勾选行）：
 * 存储行保序原样保留（含用户已取消的 enabled:false、含 providers 外的 stale 行）；
 * providers 里尚未入表的 provider 按 providers 顺序追加 {enabled:true, disabledWindows:[]} 于末尾。
 * 与 expandPoolList 同构（池行追加语义一致）。纯函数：入参不变，返回新数组。 */
		function expandSwitchList(stored, providers) {
			const list = Array.isArray(stored) ? stored : [];
			const have = new Set(list.map((sw) => sw.provider));
			const out = [...list];
			for (const p of Array.isArray(providers) ? providers : []) {
				const id = p && typeof p === "object" ? p.id : (typeof p === "string" ? p : "");
				if (typeof id !== "string" || id === "" || have.has(id)) continue;
				have.add(id);
				out.push({ provider: id, enabled: true, disabledWindows: [], weekendEnabled: false, weekendWindows: [], weekendAvailability: undefined, weekendInherit: undefined, apis: {}, stale: false });
			}
			return out;
		}

	/** 池数组展开（存储条目在前保序保 enabled，宿主目录里缺失的组合追加在后）。
	 * @param {Array} list 存储的池条目
	 * @param {Array} providers providers.list
	 * @param {{defaultEnabled?: boolean, keepDisabled?: Set<string>}} [opts] 追加项的勾选缺省：false＝未勾（旧调用方兼容）；
	 * true＝已勾（1.0.23 新增即默认选中：目录里存储没记录的组合默认可用，用户取消哪个排除哪个）。
	 * keepDisabled（普通池宿主 allowedModels 真源路径专用）＝「保持未勾名单」（`provider\0model` 键集合，
	 * 来自 stored 普通池 enabled:false 条目）：命中名单的组合（含出现在传入 list 里的）保留未勾——
	 * 显式取消永远不因「新增即默认选中」复活。缺省 false。 */
		function expandPoolList(list, providers, opts) {
			const defaultEnabled = opts?.defaultEnabled === true;
			const keepDisabled = opts?.keepDisabled instanceof Set ? opts.keepDisabled : null;
			const out = [];
			const seen = new Set();
			// 自动移除（宿主模型库删了的模型，池里同步移除）：仅当 provider 在清单中
			// 且明确给出了 models 数组（宿主返回了该 provider 的目录）时，不在目录的存储条目剔除——宿主删模型后
			// 池立即跟随，不留永远路由不到的死条目。provider 缺席清单或未带 models 字段（目录不可得）时保留，
			// 防误删用户配置；providers 整体未知/空时也保留。
			const providerRows = Array.isArray(providers) ? providers : [];
			const catalogOf = new Map();
			for (const p of providerRows) {
				if (!p || typeof p.id !== "string" || p.id === "" || !Array.isArray(p.models)) continue;
				catalogOf.set(p.id, new Set(p.models.filter((m) => m && typeof m.id === "string").map((m) => m.id)));
			}
			for (const e of Array.isArray(list) ? list : []) {
				if (!e || !validRoute(e.provider, e.model)) continue;
				const key = `${e.provider}\u0000${e.model}`;
				if (seen.has(key)) continue;
				const catalog = catalogOf.get(e.provider);
				if (catalog !== undefined && !catalog.has(e.model)) continue; // 该 provider 目录已知且不含此模型 → 宿主已删
				seen.add(key);
				// keepDisabled 名单命中（仅真源覆盖路径可能出现）：显式取消优先于传入条目缺省
				out.push({ provider: e.provider, model: e.model, enabled: keepDisabled !== null && keepDisabled.has(key) ? false : e.enabled !== false });
			}
			for (const p of Array.isArray(providers) ? providers : []) {
				if (!p || typeof p.id !== "string" || p.id === "") continue;
				const models = Array.isArray(p.models) ? p.models : [];
				for (const m of models) {
					if (!m || typeof m.id !== "string" || m.id === "") continue;
					const key = `${p.id}\u0000${m.id}`;
					if (seen.has(key)) continue;
					seen.add(key);
					// 未入池的宿主目录组合追加于尾部作展示/排序占位，勾选态按 defaultEnabled（见函数注释）；
					// keepDisabled 名单命中 → 保留未勾（显式取消不复活）。
					out.push({ provider: p.id, model: m.id, enabled: defaultEnabled && !(keepDisabled !== null && keepDisabled.has(key)) });
				}
			}
			return out;
		}

		/** 池页显示行（纯函数，平铺排序；不再把已勾固定在上、未勾按名称序在下）：
 * 行序＝pools[kind] 数组序（固定位置：勾选/取消只翻 enabled 不移动行，顺序只随拖动变化）。
 * 行集＝池内条目中**宿主清单里仍存在的**（enabled:false 的也显示；宿主清单里已没有的直接剔除——以宿主清单为准）∪ 已注册但不在数组的组合
 * （防御性兜底：按 providers.list 序追加尾部、同 provider 内按 models 序——常态经
 * expandPoolList 构建后不会出现）∪ 无模型 provider 的「（无模型）」行（尾部、不可勾、不落盘）。
 * 每行 {provider, model, checked, poolIndex, noModel, stale}：checked＝在池且 enabled!==false；
 * poolIndex＝在 pools[kind] 的下标（兜底/无模型行为 -1）。stale 细化到模型级（反馈项）：
 * provider 不在清单 或 model 不在该 provider.models → stale:true（宿主删模型后仍展示、标模型已下架、
 * 禁勾禁拖，杜绝再写入宿主真源）；渲染层按数组序平铺呈现（组头已移除，跨 provider 自由拖动）。 */
		function poolViewRows(pools, kind, providers) {
			const list = Array.isArray(pools?.[kind]) ? pools[kind] : [];
			const rows = [];
			const seen = new Set();
			const providerRows = (Array.isArray(providers) ? providers : []).filter((p) => p && typeof p.id === "string" && p.id !== "");
			const registered = new Set(providerRows.map((p) => p.id));
			const modelsOf = new Map(providerRows.map((p) => [p.id, new Set((Array.isArray(p.models) ? p.models : []).filter((m) => m && typeof m.id === "string" && m.id !== "").map((m) => m.id))]));
			for (let i = 0; i < list.length; i += 1) {
				const e = list[i];
				if (!e || !validRoute(e.provider, e.model)) continue;
				// 宿主 providers 清单是唯一依据：池里存了但宿主清单没有的，直接不显示——不保留、不标 stale。
				// 不保留清单外条目，避免宿主清单为空时旧数据或别处写入的条目冒出来。
				if (!registered.has(e.provider) || modelsOf.get(e.provider)?.has(e.model) !== true) continue;
				const key = `${e.provider}\u0000${e.model}`;
				if (seen.has(key)) continue;
				seen.add(key);
				rows.push({ provider: e.provider, model: e.model, poolIndex: i, checked: e.enabled !== false, noModel: false, stale: false });
			}
			for (const p of providerRows) {
				const models = Array.isArray(p.models) ? p.models : [];
				for (const m of models) {
					if (!m || typeof m.id !== "string" || m.id === "") continue;
					const key = `${p.id}\u0000${m.id}`;
					if (seen.has(key)) continue;
					seen.add(key);
					rows.push({ provider: p.id, model: m.id, poolIndex: -1, checked: false, noModel: false, stale: false });
				}
			}
			for (const p of providerRows) {
				const models = Array.isArray(p.models) ? p.models : [];
				if (models.length > 0 || rows.some((r) => r.provider === p.id)) continue;
				rows.push({ provider: p.id, model: "", poolIndex: -1, checked: false, noModel: true, stale: false });
			}
			return rows;
		}

		/** 数组重排（纯函数，导出供测试与 dropPoolEntry）：把下标 from 的元素移到下标 to 处。
 * 越界/非整数/同位置/长度 ≤1 → 原引用返回（不动作）。阵列顺序即任务池优先级。 */
		function arrayMove(list, from, to) {
			if (!Array.isArray(list) || list.length <= 1) return list;
			if (!Number.isInteger(from) || !Number.isInteger(to)) return list;
			if (from < 0 || from >= list.length || to < 0 || to >= list.length) return list;
			if (from === to) return list;
			const next = [...list];
			const [moved] = next.splice(from, 1);
			next.splice(to, 0, moved);
			return next;
		}

		/** 拖动落点（纯函数，onDrop 处理器内核）：arrayMove 该 kind 池；无效 from/to 原引用返回。
 * 返回新 pools 对象，未动池保持原引用（三池互不影响）。 */
		function dropPoolEntry(pools, kind, from, to) {
			const list = Array.isArray(pools?.[kind]) ? pools[kind] : [];
			const next = arrayMove(list, from, to);
			if (next === list) return pools;
			return { ...pools, [kind]: next };
		}

		/** 普通池 → allowedModels 导出（写回宿主用，顺序保持池数组序）。
 * 只导出勾选条目（enabled!==false）：allowedModels＝宿主侧「允许列表」，未勾选（enabled:false）条目
 * 不允许进入宿主；否则取消勾选会被宿主重新视为允许、下次加载又勾上，双向同步死循环。
 * 第二参 providers（可选，纯函数供测试直调）：非空时再过滤模型已下架/stale 条目——
 * 防止宿主真源被污染：删掉模型后不得向 allowedModels 回写残留悬挂条目。
 * 清单为空（拉取失败）→ 不过滤，只按 enabled 导出（保数据取向，避免误删宿主既有 allow 列表）。 */
		function exportAllowedModelsFromPool(normalPool, providers) {
			return (Array.isArray(normalPool) ? normalPool : [])
				.filter((e) => e && typeof e.provider === "string" && e.provider !== "" && typeof e.model === "string" && e.model !== "" && e.enabled !== false)
				.filter((e) => !(Array.isArray(providers) && providers.length > 0) || routeExists(providers, e.provider, e.model))
				.map((e) => ({ provider: e.provider, model: e.model }));
		}

		/** 统计三池总的 stale 条目数（保存前清理提示用，纯函数导出供测试）：provider 不在清单 或 model 不再
 * 该 provider.models 的池内条目计数。providers 为空（不可判定）→ 0（不误报「已清理」）。 */
		function countStalePoolEntries(pools, providers) {
			if (!Array.isArray(providers) || providers.length === 0) return 0;
			let n = 0;
			for (const kind of Object.keys(pools ?? {})) {
				for (const e of Array.isArray(pools?.[kind]) ? pools[kind] : []) {
					if (e && validRoute(e.provider, e.model) && !routeExists(providers, e.provider, e.model)) n += 1;
				}
			}
			return n;
		}

		/* ---------- 禁用段（时间条＋成对滑块，；lib/model-pool.mjs 同算法的浏览器端镜像） ----------
 * 面板不能 import model-pool.mjs（浏览器经 __ModuleLoader__ 加载），以下纯函数逐条镜像服务端：
 * parseTimeSegment / formatTimeSegment / mergeDisabledSegments / isMinuteInSegments / availableSegmentsOf /
 * legacyWindowToDisabled；语义与跨零点判定（start<end 同日：start≤m<end；start>end 跨零点：m≥start || m<end）一致，
 * 测试用同一组用例双侧对照。服务端是校验闸（非法数据不落盘），客户端对非法项按丢弃处理。 */
		const MINUTES_PER_DAY = 1440;
		/** 滑块步进（分钟）。 */
		const SEGMENT_STEP = 5;
		/** 禁用段字面量（同服务端 TIME_SEGMENT_RE：HH/MM 可单位数；24:00 终点与零长段由 parseTimeSegment 判）。 */
		const TIME_SEGMENT_RE = /^(\d{1,2}):(\d{1,2})[-\u2013](\d{1,2}):(\d{1,2})$/;
		/** 旧字段 window 字面量（同服务端 TIME_WINDOW_RE）。 */
		const TIME_WINDOW_RE = /^(\d{1,2}):(\d{1,2})[-\u2013](\d{1,2}):(\d{1,2})$/;
		/** 手输时刻字面量（禁用段起/止输入框，允许手动输入起止时刻，精度更高）：
 * 小时可单位数、分钟两位；24:xx 能过正则，但 24 只接受 24:00 与起点上限由 parseBoundInput 按侧判。 */
		const TIME_INPUT_RE = /^([01]?\d|2[0-4]):([0-5]\d)$/;

		/** 解析 "HH:MM-HH:MM" → {start,end}（分钟）；非法/零长 → null。 */
		function parseTimeSegment(value) {
			if (typeof value !== "string") return null;
			const m = TIME_SEGMENT_RE.exec(value.trim());
			if (!m) return null;
			const sH = Number(m[1]); const sM = Number(m[2]); const eH = Number(m[3]); const eM = Number(m[4]);
			if (sH > 23 || sM > 59) return null;
			if (eH > 24 || eM > 59 || (eH === 24 && eM !== 0)) return null;
			const start = sH * 60 + sM;
			const end = eH * 60 + eM;
			return start === end ? null : { start, end };
		}
		/** 分钟 → "HH:MM"（1440 → "24:00"）。 */
		function formatMinute(minute) {
			return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
		}
		/** 段 → "HH:MM-HH:MM"。 */
		function formatTimeSegment(seg) {
			return `${formatMinute(seg.start)}-${formatMinute(seg.end)}`;
		}
		/** 编辑态段列表 → [{start,end}]（分钟；enabled 标志丢弃）。段对象带 enabled 标志也能解析（宽松形态），
 * parseSegmentsLoose 接受段对象或存储态字串；停用段靠 activeSegmentsOf / windowsPayloadOf 单独分流。 */
		function parseSegmentsLoose(value) {
			const out = [];
			for (const item of Array.isArray(value) ? value : []) {
				const seg = item && typeof item === "object" && Number.isInteger(item.start) && Number.isInteger(item.end) ? item : parseTimeSegment(item);
				if (seg && seg.start !== seg.end) out.push({ start: seg.start, end: seg.end, ...(item?.enabled === false ? { enabled: false } : {}) });
			}
			return out;
		}
		/** 合并禁用段（镜像服务端 mergeDisabledSegments）：拆跨零点 → 排序 → 重叠/相邻合并 → 首尾相接接回跨零点一段。
 * 只吃**生效段**（enabled!==false）——停用段不参与合并与判定（停用当不存在）。 */
		function mergeDisabledSegments(segments) {
			const spans = [];
			for (const seg of parseSegmentsLoose(segments)) {
				if (seg.enabled === false) continue;
				if (seg.start < seg.end) {
					spans.push([seg.start, seg.end]);
				} else {
					spans.push([seg.start, MINUTES_PER_DAY]);
					if (seg.end > 0) spans.push([0, seg.end]);
				}
			}
			spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
			const merged = [];
			for (const [s, e] of spans) {
				const last = merged[merged.length - 1];
				if (last && s <= last[1]) last[1] = Math.max(last[1], e);
				else merged.push([s, e]);
			}
			if (merged.length >= 2 && merged[0][0] === 0 && merged[merged.length - 1][1] === MINUTES_PER_DAY) {
				const first = merged.shift();
				const last = merged.pop();
				merged.push([last[0], first[1]]);
			}
			return merged.map(([start, end]) => ({ start, end }));
		}
		/** 分钟是否落在任一**生效**禁用段（enabled:false 不参与）。 */
		function isMinuteInSegments(segments, minute) {
			if (!Number.isInteger(minute)) return false;
			for (const seg of parseSegmentsLoose(segments)) {
				if (seg.enabled === false) continue;
				const hit = seg.start < seg.end ? minute >= seg.start && minute < seg.end : minute >= seg.start || minute < seg.end;
				if (hit) return true;
			}
			return false;
		}
		/** 可用段＝**生效**禁用段的线性补集（不接回跨零点，供时间条 aria 文案按 "00:00-02:00, 06:00-24:00" 读）。 */
		function availableSegmentsOf(disabled) {
			const segs = mergeDisabledSegments(parseSegmentsLoose(disabled).filter((s) => s.enabled !== false));
			if (segs.length === 0) return [{ start: 0, end: MINUTES_PER_DAY }];
			const spans = [];
			for (const s of segs) {
				if (s.start < s.end) {
					spans.push([s.start, s.end]);
				} else {
					spans.push([s.start, MINUTES_PER_DAY]);
					if (s.end > 0) spans.push([0, s.end]);
				}
			}
			spans.sort((a, b) => a[0] - b[0]);
			const gaps = [];
			let cursor = 0;
			for (const [s, e] of spans) {
				if (s > cursor) gaps.push([cursor, s]);
				cursor = Math.max(cursor, e);
			}
			if (cursor < MINUTES_PER_DAY) gaps.push([cursor, MINUTES_PER_DAY]);
			return gaps.map(([start, end]) => ({ start, end }));
		}
		/** 旧字段 window（可用时段）→ 禁用段补集（镜像服务端 legacyWindowToDisabled）；非法 → []。 */
		function legacyWindowToDisabled(window) {
			if (window === null || window === undefined || (typeof window === "string" && window.trim() === "")) return [];
			const m = TIME_WINDOW_RE.exec(String(window).trim());
			if (!m) return [];
			const s = Number(m[1]) * 60 + Number(m[2]);
			const e = Number(m[3]) * 60 + Number(m[4]);
			if (s > 1439 || e > 1439 || Number(m[2]) > 59 || Number(m[4]) > 59 || s === e) return [];
			return [{ start: e, end: s }];
		}
		/** 存储态开关行 → 编辑态禁用段（双形态 string|object）：disabledWindows 优先，旧 window 取补集。
 * 保留给「只吃生效段」的旧调用点（availableLabelOf 等）；面板初始化走 windowsOfSwitch（保留停用段标志）。 */
		function disabledSegmentsOfSwitch(sw) {
			if (!sw || typeof sw !== "object") return [];
			if (sw.disabledWindows !== undefined && sw.disabledWindows !== null) return activeSegmentsOf(windowsOfSwitch(sw.disabledWindows));
			return mergeDisabledSegments(legacyWindowToDisabled(sw.window));
		}
		/** 存储态时段列表（元素 string | {start,end,enabled?}， 双形态）→ 编辑态段对象 [{start,end,enabled}]：
 * 启用段（字符串／对象 enabled!==false）经合并排序；停用段（enabled:false）原样带上标志排在后。非法项丢弃。 */
		function windowsOfSwitch(value) {
			const list = Array.isArray(value) ? value : [];
			const active = [];
			const stopped = [];
			for (const item of list) {
				if (item && typeof item === "object" && !Array.isArray(item)) {
					const seg = parseTimeSegment(`${item.start}-${item.end}`);
					if (!seg) continue;
					if (item.enabled === false) stopped.push({ start: seg.start, end: seg.end, enabled: false });
					else active.push(seg);
				} else {
					const seg = parseTimeSegment(item);
					if (seg) active.push(seg);
				}
			}
			return [...mergeDisabledSegments(active).map((s) => ({ start: s.start, end: s.end, enabled: true })), ...stopped];
		}
		/** 缓存键（与服务端 disabledWindowCacheKey 同口径）：provider::model；provider 级 model 缺席 → provider::_provider_。
 * 每一条缓存独立、不同模型互不影响：键必含模型身份。 */
		function windowCacheKey(provider, model) {
			return `${provider}::${typeof model === "string" && model !== "" ? model : "_provider_"}`;
		}
		/** 取某键的槽位表副本（无 → {}）。 */
		function windowCacheSlots(cache, provider, model) {
			return { ...((cache && typeof cache === "object" ? cache[windowCacheKey(provider, model)] : undefined) ?? {}) };
		}
		/** 把一段时段记进缓存的指定槽位（纯函数）：cache 不变式——空表返回原引用；槽位非法忽略；超上限忽略。 */
		function rememberWindowCache(cache, provider, model, index, segment) {
			const slot = Number(index);
			if (!Number.isInteger(slot) || slot < 0 || slot >= 10) return cache;
			const text = formatTimeSegment(segment);
			const key = windowCacheKey(provider, model);
			const slots = { ...(cache?.[key] ?? {}) };
			const before = JSON.stringify(slots);
			slots[String(slot)] = text;
			if (JSON.stringify(slots) === before) return cache;
			return { ...(cache ?? {}), [key]: slots };
		}
		/** 批量记（list 的每个序号都记进该键的槽位），供「建过即记」与滑块/手输写回路径复用。 */
		function rememberWindowCacheList(cache, provider, model, list) {
			let out = cache ?? {};
			(Array.isArray(list) ? list : []).forEach((seg, index) => { out = rememberWindowCache(out, provider, model, index, seg); });
			return out;
		}
		/** 面板加载：服务端缓存（可选键 disabledWindowCache，形态损坏/超限的槽位丢弃）＋「建过即记」——
 * 当前在表时段（provider 级＋各 inherit=false 的 API 级）按序号补进同键槽位（上限 10）。
 * 补记只添新值，不覆盖服务端已有槽（同槽后写覆盖前写：此处先服务端后本表，本表在后面的编辑里自己刷新）。 */
		function initDisabledWindowCache(serverCache, apiSwitches) {
			const base = {};
			const src = serverCache && typeof serverCache === "object" && !Array.isArray(serverCache) ? serverCache : {};
			for (const [key, slots] of Object.entries(src)) {
				if (typeof key !== "string" || !key.includes("::")) continue;
				if (!slots || typeof slots !== "object" || Array.isArray(slots)) continue;
				const clean = {};
				for (const [slot, text] of Object.entries(slots)) {
					const n = Number(slot);
					if (!Number.isInteger(n) || n < 0 || n >= 10) continue;
					const seg = parseTimeSegment(text);
					if (seg) clean[String(n)] = formatTimeSegment(seg);
				}
				if (Object.keys(clean).length > 0) base[key] = clean;
			}
			let out = base;
			for (const sw of Array.isArray(apiSwitches) ? apiSwitches : []) {
				if (!sw || typeof sw.provider !== "string" || sw.provider === "") continue;
				out = rememberWindowCacheList(out, sw.provider, undefined, parseSegmentsLoose(sw.disabledWindows));
				for (const [model, cfg] of Object.entries(sw.apis || {})) {
					if (cfg && cfg.inherit === false) out = rememberWindowCacheList(out, sw.provider, model, parseSegmentsLoose(cfg.disabledWindows));
				}
			}
			return out;
		}
		/** 时段缓存回填（cachedSegmentAt 用）：新段将落在 index 序号；该键缓存有此槽 → 预填 {start,end,enabled:true}；无 → null。 */
		function cachedSegmentAt(cache, provider, model, index) {
			const slot = (cache ?? {})[windowCacheKey(provider, model)]?.[String(index)];
			if (typeof slot !== "string") return null;
			const seg = parseTimeSegment(slot);
			return seg ? { start: seg.start, end: seg.end, enabled: true } : null;
		}
		/** + 禁用时段新段落点（纯函数，onAddSegment / onApiAddSegment 共用）：同序号缓存槽非空且
 * **不与现存段重复**时预填，否则取默认最空 4 小时窗。
 * 场景：08:00-09:00 与 18:00-19:00 两段只删第一段后点 + 禁用时段，
 * 出现两枚都是 18:00-19:00 的芯片，再点一次才落默认）：缓存按**位置序号**记（「建过即记」，用户），
 * 删掉第 0 段后其余段左移，原第 1 槽仍是旧第 2 段的值——直接回填就与现存段重复。
 * 选法说明（不采用缓存键改用段稳定 id）：按 id 改键要动存储 schema 与旧文件兼容，且违背用户
 * 每个时段按序号缓存的设计口径；重复判定是纯前端一拍判定，不动存储、不动协议。
 * 重复按**段区间**判定（不看 enabled 标志：停用段也占位，回填同值仍是无意义重复）。 */
		function pickAddedSegment(list, cache, provider, model) {
			const segs = parseSegmentsLoose(list);
			const cached = cachedSegmentAt(cache, provider, model, segs.length);
			if (cached && !segs.some((s) => s.start === cached.start && s.end === cached.end)) return cached;
			return pickDefaultDisabledSegment(segs);
		}
		/** 时间条 aria 文案：「全天」或 "00:00-02:00, 06:00-24:00"（编辑态列表先滤停用段——停用当不存在）。 */
		function availableLabelOf(disabled, t = defaultT) {
			const segs = activeSegmentsOf(disabled);
			if (segs.length === 0) return t("time.allDay");
			return availableSegmentsOf(segs).map(formatTimeSegment).join(", ");
		}
		/** 编辑态段列表 → 生效段（判定侧口径，与服务端 enabled:false 当不存在一致）：
 * 滑块/芯片渲染、时间条、aria 文案、判定都只吃生效段；停用段由芯片的停用开关单独渲染。 */
		function activeSegmentsOf(segments) {
			return mergeDisabledSegments(parseSegmentsLoose(segments).filter((s) => s.enabled !== false));
		}
		/** + 禁用时段默认落点：无禁用段 → 02:00-06:00；否则取与现有**生效**禁用段重叠最少的 4 小时窗（5 分钟步进扫描，并列取最早）。 */
		function pickDefaultDisabledSegment(disabled, hours = 4) {
			const segs = activeSegmentsOf(disabled);
			if (segs.length === 0) return { start: 120, end: 360 };
			const width = hours * 60;
			let best = null;
			for (let s = 0; s + width <= MINUTES_PER_DAY; s += SEGMENT_STEP) {
				let overlap = 0;
				for (let m = s; m < s + width; m += SEGMENT_STEP) if (isMinuteInSegments(segs, m)) overlap += SEGMENT_STEP;
				if (best === null || overlap < best.overlap) best = { start: s, overlap };
			}
			return { start: best.start, end: best.start + width };
		}
		/** 滑块改边界（纯函数）：side='start'|'end'。起点钳到 [0,1439]；终点钳到 [5,1440]（终点 0 与 1440 同为午夜，
 * 统一用 1440 表达「到午夜」）。两端可互相越过——越过即成跨零点段（从起点顺时针到终点为禁用），与时间条的环形语义一致；
 * 恰好相撞时按段原方向退一步（5 分钟）保持 start≠end。返回新段数组（原数组不改）；index 越界 → 原引用。 */
		function setSegmentBound(segments, index, side, minute) {
			const list = Array.isArray(segments) ? segments : [];
			if (!Number.isInteger(index) || index < 0 || index >= list.length) return segments;
			const seg = list[index];
			let m = Number.isInteger(minute) ? minute : 0;
			if (side === "start") m = Math.max(0, Math.min(1439, m));
			else m = Math.max(SEGMENT_STEP, Math.min(1440, m));
			const other = side === "start" ? seg.end : seg.start;
			if (m === other) {
				const sameDay = seg.start < seg.end;
				const sign = side === "start" ? (sameDay ? -1 : 1) : (sameDay ? 1 : -1);
				m = Math.max(side === "start" ? 0 : SEGMENT_STEP, Math.min(side === "start" ? 1439 : 1440, other + sign * SEGMENT_STEP));
			}
			const next = [...list];
			next[index] = { ...seg, [side]: m };
			return next;
		}
		/** 手输时刻校验（纯函数；输入框 onBlur/Enter 时调用，与 setSegmentBound 同为改边界入口）。允许手动输入禁用段的两个时间点以提高精度。口径与服务端 validateTimeSegment 逐条相同：
 * · 格式 HH:MM（TIME_INPUT_RE：小时可单位数、分钟两位；服务端落盘经 formatMinute 补零，输入侧不必补）；
 * · 起点 00:00-23:59、终点 00:00-24:00（24 只接受 24:00）；
 * · 起===止拒绝——零长段服务端拒收；滑块路径由 setSegmentBound 退步避免，手输路径在此拦下并提示。
 * 返回 { ok:true, minute } 或 { ok:false, error }（error 即面板 role=alert 文案）。 */
		function parseBoundInput(text, side, other, t = defaultT) {
			const m = typeof text === "string" ? TIME_INPUT_RE.exec(text.trim()) : null;
			if (!m) return { ok: false, errorKey: "bound.format", error: t("bound.format") };
			const hour = Number(m[1]);
			const minute = Number(m[2]);
			if ((hour === 24 && minute !== 0) || (side === "start" && hour > 23)) return { ok: false, errorKey: "bound.format", error: t("bound.format") };
			const total = hour * 60 + minute;
			if (total === other) return { ok: false, errorKey: "bound.same", error: t("bound.same") };
			return { ok: true, minute: total };
		}
		/** 时间条横向比例（0..1）：分钟 / 1440；滑块中心与段边界共用同一映射，故对齐。 */
		function ratioOfMinute(minute) {
			return Math.max(0, Math.min(1, minute / MINUTES_PER_DAY));
		}
		/** 指针横坐标 → 分钟（5 分钟步进，钳到 [0, maxMinute]）。 */
		function minuteFromPointer(clientX, barLeft, barWidth, maxMinute = 1440) {
			const ratio = barWidth > 0 ? (clientX - barLeft) / barWidth : 0;
			const raw = Math.round((Math.max(0, Math.min(1, ratio)) * MINUTES_PER_DAY) / SEGMENT_STEP) * SEGMENT_STEP;
			return Math.max(0, Math.min(maxMinute, raw));
		}

		/** 总开关表的状态徽标（只读，普通/逻辑/多模态池行尾展示用）：'on'|'off'|'blocked'|'window'。
 * 与服务端 switchVerdictOf/computeCandidates 同口径（表外自动可用；三档）：
 * 未登记 provider 视为 enabled:true 且无禁用段 → 恒 "on"；表内 enabled:'blocked' → "blocked"（彻底禁用）；
 * 表内明确 false → "off"；表内启用但落禁用段 → "window"。 */
		function apiSwitchState(apiSwitches, provider, now = new Date()) {
			const list = Array.isArray(apiSwitches) ? apiSwitches : [];
			/** 空开关表与表外 provider 都视为可用（与服务端 lib/model-pool.mjs 的 computeCandidates 同口径）：
 * 未登记＝自动可用，不虚构「关闭」状态——否则预览页会与实际路由结论相反。 */
			if (list.length === 0) return "on";
			const sw = list.find((s) => s.provider === provider);
			if (!sw) return "on"; // 表外自动可用（旧 ：unmanaged 不可用）
			if (sw.enabled === "blocked") return "blocked"; // 左档彻底禁用（优先于时段——判定层可用性先于时段）
			if (sw.enabled !== true) return "off";
			const nowMin = now.getHours() * 60 + now.getMinutes();
			// 停用段（enabled:false）不参与判定（与服务端 switchTimeVerdict 停用当不存在同口径）
			return isMinuteInSegments(activeSegmentsOf(sw.disabledWindows), nowMin) ? "window" : "on";
		}

		/** API 级只读判定（生效预览过滤用。
 * 预览只按 provider 级 apiSwitchState 过滤时，API 级左档会被误列可用；本函数补上 API 级覆盖）：
 * 与服务端 lib/adapter/api-pool.mjs apiSwitchVerdictOf 同口径（provider 总闸 → API 级覆盖，两层）：
 * · provider 级 apiSwitchState 非 "on" → 沿用 provider 档（总闸：独立设置不能 override）；
 * · provider "on" → 查该 model 覆盖（编辑态 apis 字典／存储态 apis 数组双形态都认）：
 * 无覆盖或 inherit → 跟 provider 档；enabled:'blocked' → "blocked"（左档先于时段短路，与路由 hard-disabled 同级）；
 * 中档 false → 时段继承 provider（disabledWindows 字段缺省/null；总闸已过＝无段可挡）→ "off"，
 * 独立时段（字段存在）落段内 → "window"、段外/无段 → "off"（与服务端 outside-window|disabled 同映射）；
 * 右档 true → 独立时段落段内 → "window"，否则 → "on"。
 * 返回值复用 switchBadgeText/switchBadgeColor 的词汇：on|off|blocked|window。 */
		function apiSwitchStateForEntry(apiSwitches, entry, now = new Date()) {
			const providerState = apiSwitchState(apiSwitches, entry?.provider, now);
			if (providerState !== "on") return providerState;
			const model = entry?.model;
			if (typeof model !== "string" || model === "") return providerState; // 无 model 只按 provider 判（与服务端 apiEntryOf 同口径）
			const sw = (Array.isArray(apiSwitches) ? apiSwitches : []).find((s) => s.provider === entry.provider);
			const rawApis = sw && sw.apis && typeof sw.apis === "object" ? sw.apis : null;
			const list = Array.isArray(rawApis) ? rawApis : (rawApis ? Object.values(rawApis) : []);
			const item = list.find((a) => a && a.model === model);
			if (!item || item.inherit !== false) return providerState; // 无覆盖/继承 → 跟 provider
			const hasOwnWindows = Array.isArray(item.disabledWindows);
			const windowsInherited = typeof item.windowsInherited === "boolean" ? item.windowsInherited : !hasOwnWindows;
			const nowMin = now.getHours() * 60 + now.getMinutes();
			const inWindow = windowsInherited ? false : isMinuteInSegments(item.disabledWindows, nowMin);
			if (item.availIndependent === false) {
				// 可用性跟随 provider（1.0.13 未勾「独立可用性」）：总闸已过 → 自有独立时段仍生效，段外/继承 → provider 判定
				return inWindow ? "window" : providerState;
			}
			const enabled = item.enabled === "blocked" ? "blocked" : item.enabled !== false;
			if (enabled === "blocked") return "blocked";
			if (windowsInherited) return enabled === false ? "off" : "on"; // 时段继承 provider：总闸已过 → 无段可挡
			return enabled === false ? (inWindow ? "window" : "off") : (inWindow ? "window" : "on");
		}

		/** 总开关 provider 块折叠默认/覆盖（追加决定：右/中档 → 默认展开/折叠；左档同中档默认折叠；
 * 用户手动切换记 expandedOverrides）：
 * 用户在 overrides 里显式切换过 → 取覆盖值；未记录 → 按档位取默认（sw.enabled===true→展开，否则折叠）。 */
		function isProviderExpanded(apiSwitches, provider, overrides = {}) {
			if (overrides && typeof overrides[provider] === "boolean") return overrides[provider];
			const sw = apiSwitches.find((s) => s.provider === provider);
			return sw ? sw.enabled === true : false;
		}

		/* ---------- Preset 任务类型映射 纯函数（导出供测试，不依赖 React/DOM） ---------- */

	/** presetTaskMap.get 的 data → 编辑态 map：只收合法键值（键非空、值 ∈ POOL_KINDS），键 trim。
 * 编辑态只含用户改过的键（默认值不落盘，由 presets.list 按登记表现算带出）。
 * 服务端已校验，此处为防御性归一（data 形状异常 → {}）。 */
	function initPresetTaskMap(data) {
		const raw = data && typeof data === "object" && data.map && typeof data.map === "object" && !Array.isArray(data.map) ? data.map : {};
		const out = {};
		for (const [name, kind] of Object.entries(raw)) {
			const key = typeof name === "string" ? name.trim() : "";
			if (key === "" || !POOL_KINDS.includes(kind)) continue;
			out[key] = kind;
		}
		return out;
	}

	/** 三选一变更（纯函数）：name 不在表内 / kind 非法 / 值未变 → 原引用返回。
 * defaultKind＝该行按特征词现算的默认类型（服务端 presets.list 给出）：改回默认值＝撤销用户的改动 → 该键从表里移除
 * （回到现算默认，文件里不留与默认相同的键）；改成与默认不同的值 → 写入该键。 */
	function setPresetMappingKind(map, name, kind, defaultKind = null) {
		if (!map || typeof map !== "object" || !POOL_KINDS.includes(kind)) return map; // 在册预设行原本不在表里，允许写入
		if (map[name] === kind) return map;
		if (kind === defaultKind) return removePresetMapping(map, name);
		return { ...map, [name]: kind };
	}

	/** 删除一条映射（纯函数）：name 不在表内 → 原引用返回。 */
	function removePresetMapping(map, name) {
		if (!map || typeof map !== "object" || !Object.prototype.hasOwnProperty.call(map, name)) return map;
		const next = {};
		for (const [key, kind] of Object.entries(map)) if (key !== name) next[key] = kind;
		return next;
	}

	/** 构建 presetTaskMap.set 的 params：`{ map: { "<preset>": kind } }`，只含合法键值（保持插入序）。 */
	function buildPresetTaskMapPayload(map) {
		const out = {};
		for (const [name, kind] of Object.entries(map && typeof map === "object" ? map : {})) {
			const key = typeof name === "string" ? name.trim() : "";
			if (key !== "" && POOL_KINDS.includes(kind)) out[key] = kind;
		}
		return { map: out };
	}

	/** 映射页全量表的行集（纯函数）＝宿主预设登记表全部在册预设 ∪ 用户文件里已有的键，按 agent 名码点序。
 * 每行 { id, kind, source, defaultKind, removable, registered, name?, broken? }：
 * kind＝最终生效类型（用户改过的用用户值，否则服务端按特征词现算的默认——与路由同一来源，前端不另算特征词）；
 * source＝'user'（用户改过）｜'default'（现算默认）；removable＝该行是否出删除按钮（在册预设的行不可删——删了
 * 下次按默认补回；只有登记表里已经没有的旧键可删）；registered＝是否在册。
 * 登记表不可读（candidates.source!=='host'）→ 只列用户文件里的键（全部按旧键、可删）。入参形状异常 → []。 */
	function presetMapRows(map, candidates) {
		const base = map && typeof map === "object" && !Array.isArray(map) ? map : {};
		const host = candidates && typeof candidates === "object" && candidates.source === "host" && Array.isArray(candidates.list);
		const meta = host && candidates.meta && typeof candidates.meta === "object" ? candidates.meta : {};
		const rows = [];
		const seen = new Set();
		for (const id of host ? candidates.list : []) {
			if (typeof id !== "string" || id === "" || seen.has(id)) continue;
			seen.add(id);
			const userKind = Object.prototype.hasOwnProperty.call(base, id) ? base[id] : undefined;
			const hit = POOL_KINDS.includes(userKind) ? userKind : null;
			const m = meta[id] && typeof meta[id] === "object" ? meta[id] : {};
			const defaultKind = POOL_KINDS.includes(m.defaultKind) ? m.defaultKind : "normal";
			const row = { id, kind: hit ?? defaultKind, source: hit ? "user" : "default", defaultKind, removable: false, registered: true };
			if (typeof m.name === "string" && m.name !== "") row.name = m.name;
			if (typeof m.broken === "string" && m.broken !== "") row.broken = m.broken;
			rows.push(row);
		}
		for (const [id, kind] of Object.entries(base)) {
			if (seen.has(id) || !POOL_KINDS.includes(kind) || typeof id !== "string" || id === "") continue;
			seen.add(id);
			rows.push({ id, kind, source: "user", defaultKind: null, removable: true, registered: false });
		}
		return rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	}

	/** presets.list 的 data → 候选态 { source:'host'|'unavailable', list:string[], meta:Record<id,{name?,description?,broken?,defaultKind?}> }。
 * list＝id 列表（trim、去空、去重、保持注册表顺序）；meta＝按 id 的系统元数据（name 系统显示名、broken 挂载失败原因、
 * defaultKind 服务端按特征词现算的默认类型）。元素可为字符串（旧服务端）或 { id, name?, description?, broken?, defaultKind? }（现服务端）。 */
	function initPresetCandidates(data) {
		const host = data && typeof data === "object" && data.source === "host" && Array.isArray(data.presets);
		const list = [];
		const meta = {};
		if (host) {
			for (const p of data.presets) {
				const id = typeof p === "string" ? p.trim() : (p && typeof p === "object" && (typeof p.id === "string" || typeof p.name === "string") ? String(p.id ?? p.name).trim() : "");
				if (id === "" || list.includes(id)) continue;
				list.push(id);
				if (p && typeof p === "object") {
					const m = {};
					const shownName = typeof p.name === "string" ? p.name.trim() : "";
					if (shownName !== "" && shownName !== id) m.name = shownName;
					if (typeof p.description === "string" && p.description.trim() !== "") m.description = p.description.trim();
					if (typeof p.broken === "string" && p.broken !== "") m.broken = p.broken;
					if (typeof p.defaultKind === "string" && POOL_KINDS.includes(p.defaultKind)) m.defaultKind = p.defaultKind;
					meta[id] = m;
				}
			}
		}
		return { source: host ? "host" : "unavailable", list, meta };
	}
	/** 候选显示文字：系统名优先（name），否则 id；broken 项追加「（不可用）」标记（仍可选，保存后路由按 normal 落）。 */
	function presetCandidateLabel(id, candidates, t = defaultT) {
		const m = candidates?.meta?.[id];
		const shown = m?.name && m.name !== id ? t("preset.candidateNamed", { name: m.name, id }) : id;
		return m?.broken ? t("preset.candidateBroken", { name: shown }) : shown;
	}

	/** 组件内的可变态集合：卸载标志与单飞标志，避免用模块级变量串面板。 */
		function useLife() {
			const [life] = react.useState(() => ({ cancelled: false, inflight: false }));
			react.useEffect(() => () => {
				life.cancelled = true;
			}, [life]);
			return life;
		}

		/** 内联样式（照 super-manager 口径：继承色、rgba(127,127,127,…) 边框）。 */
		const S = {
			badgeDot: { display: "inline-block", width: "6px", height: "6px", borderRadius: "50%", backgroundColor: "currentColor", marginLeft: "6px", verticalAlign: "middle", flex: "0 0 auto" },
			/** 入口行容器：「API 池」按钮与「类型：…」按钮并排（类型标签本身可点，开独立面板，
 * 故从 API 池按钮里挪出来做成兄弟按钮——嵌在 <button> 里的可点元素键盘够不着）。 */
			entryWrap: { display: "inline-flex", alignItems: "center" },
			entryLabel: { whiteSpace: "nowrap" },
			identityType: { whiteSpace: "nowrap", fontSize: "12px", opacity: 0.65 },
			subtitle: { fontSize: "12px", opacity: 0.7, marginTop: "2px" },
			row: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px" },
			optionRow: { display: "flex", alignItems: "center", gap: "10px", padding: "2px 0" },
			/** 禁用态灰显：opacity .45＋pointer-events none，容器整体接管。 */
			disabledBlock: { opacity: "0.45", pointerEvents: "none" },
			card: { border: "1px solid rgba(127,127,127,0.28)", borderRadius: "8px", padding: "10px 12px", display: "flex", flexDirection: "column", gap: "6px" },
			/** 独立浮层：mask 铺满视口（fixed + 高 z-index），panel 居中且定宽。 */
			mask: { position: "fixed", inset: 0, zIndex: 1200, display: "flex", alignItems: "center", justifyContent: "center", padding: "24px", backgroundColor: "rgba(0,0,0,0.45)" },
			panel: { position: "relative", display: "flex", flexDirection: "column", width: "min(720px, 94vw)", minWidth: "560px", maxHeight: "84vh", overflow: "hidden", borderRadius: "12px", backgroundColor: "var(--dsw-alias-bg-layer-2, #fff)", color: "var(--dsw-alias-label-primary, inherit)", boxShadow: "0 12px 40px rgba(0,0,0,0.32)" },
			header: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", padding: "18px 20px 12px 24px" },
			title: { margin: 0, fontSize: "16px", lineHeight: "24px", fontWeight: 500 },
			close: { flex: "none", width: "28px", height: "28px", border: "none", borderRadius: "6px", backgroundColor: "transparent", color: "inherit", cursor: "pointer", fontSize: "16px", lineHeight: "1", opacity: 0.7 },
			/** 面板主体：纵向可滚（表格区内部再滚，表头 sticky）。 */
			body: { display: "flex", flexDirection: "column", gap: "12px", minHeight: 0, padding: "0 24px", overflowY: "auto" },
			footer: { display: "flex", alignItems: "center", justifyContent: "flex-end", gap: "8px", padding: "12px 24px 20px" },
			/** 表格：第一列弹性、三列各 72px；表头 sticky 固定在滚动容器顶部。 */
			tableWrap: { maxHeight: "60vh", overflowY: "auto", border: "1px solid rgba(127,127,127,0.28)", borderRadius: "8px" },
			tableHead: { position: "sticky", top: 0, zIndex: 1, display: "grid", gridTemplateColumns: "1fr 72px 72px 72px", alignItems: "center", height: "32px", backgroundColor: "var(--dsw-alias-bg-layer-2, #fff)", borderBottom: "1px solid rgba(127,127,127,0.28)", fontSize: "12px", opacity: 0.75 },
			tableRow: { display: "grid", gridTemplateColumns: "1fr 72px 72px 72px", alignItems: "center", height: "32px", borderBottom: "1px solid rgba(127,127,127,0.18)" },
			cellName: { fontSize: "13px", textAlign: "left", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", paddingLeft: "12px", paddingRight: "8px" },
			/** 三列勾选框居中（列宽 72px 固定，不压名称列）。 */
			cellCenter: { display: "flex", alignItems: "center", justifyContent: "center", whiteSpace: "nowrap" },
			staleName: { color: "#b8860b" },
			staleTag: { fontSize: "11px", opacity: 0.75, marginLeft: "6px", whiteSpace: "nowrap" },
			/** provider 组头行（会话池粒度改 API）：底色微差＋粗体；旧 provider 级行标注小字。 */
			groupRow: { display: "grid", gridTemplateColumns: "1fr 72px 72px 72px", alignItems: "center", height: "30px", borderBottom: "1px solid rgba(127,127,127,0.18)", backgroundColor: "rgba(127,127,127,0.08)" },
			groupName: { fontSize: "13px", fontWeight: 600, textAlign: "left", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", paddingLeft: "12px", paddingRight: "8px" },
			legacyTag: { fontSize: "11px", opacity: 0.75, marginLeft: "6px", whiteSpace: "nowrap" },
			footer: { display: "flex", alignItems: "center", justifyContent: "flex-end", gap: "8px", padding: "12px 24px 20px" },
			error: { fontSize: "12px", color: "#c0392b", border: "1px solid #c0392b", borderRadius: "6px", padding: "6px 8px" },
			/** 面板内 toast（保存成功提示）。 */
			toast: { fontSize: "12px", border: "1px solid rgba(127,127,127,0.35)", borderRadius: "6px", padding: "5px 8px" },
			hint: { fontSize: "12px", opacity: 0.65 },
			loading: { fontSize: "12px", opacity: 0.7 },
			/** 选项卡栏：底部细线分隔，选中项用绿色下划线标识（与徽标「可用」同色系）。 */
			tabBar: { display: "flex", alignItems: "stretch", gap: "2px", borderBottom: "1px solid rgba(127,127,127,0.28)", marginTop: "2px" },
			tab: { flex: "0 0 auto", padding: "7px 12px", border: "none", borderBottom: "2px solid transparent", background: "transparent", color: "inherit", cursor: "pointer", fontSize: "13px", lineHeight: "18px", opacity: 0.7 },
			tabOn: { flex: "0 0 auto", padding: "7px 12px", border: "none", borderBottom: "2px solid #27ae60", background: "transparent", color: "inherit", cursor: "pointer", fontSize: "13px", lineHeight: "18px", fontWeight: 500, opacity: 1 },
			/** 每个选项卡内的纵向容器（卡片之间留 12px）。 */
			tabPanel: { display: "flex", flexDirection: "column", gap: "12px", paddingBottom: "4px" },
			footerLeft: { marginRight: "auto", fontSize: "12px", opacity: 0.75 },
			/** 键盘焦点环（无障碍）：宿主 primitives 的 Checkbox 与 time input 聚焦后 outline none，无任何可见提示。
 * 通过注入一段全局样式给弹层内可聚焦元素加 :focus-visible 环，不逐元素改内联 style。
 * 选择器补 [data-dsh-api-master="dialog"]（会话池面板），与模型池面板同标准。 */
			focusRingStyleText: `[data-dsh-model-pool="dialog"] :focus-visible, [data-dsh-model-pool="dialog"] button:focus-visible, [data-dsh-model-pool="dialog"] input:focus-visible, [data-dsh-model-pool="dialog"] select:focus-visible, [data-dsh-api-master="dialog"] :focus-visible, [data-dsh-api-master="dialog"] button:focus-visible, [data-dsh-api-master="dialog"] input:focus-visible, [data-dsh-api-master="dialog"] select:focus-visible { outline: 2px solid #27ae60 !important; outline-offset: 1px; }`
		};

		/** 当前席位类型面板专用样式：面板比 API 池面板窄（只管一个席位）；
 * 输入行＝输入框（可下拉选 datalist、可自由输入）＋「手动／自动」标签。其余（mask/header/body/footer/card/hint…）复用 S。
 * kindRow／kindBtn（类型选择与模型池中的类型一致）：三类型直选行——
 * 按模型池三档（逻辑型/普通/多模态）直接指定，存规范类型词；按压态＝当前生效的手选类型。 */
		const ST = {
			panel: { ...S.panel, width: "min(480px, 94vw)", minWidth: "320px" },
			verdict: { fontSize: "14px", fontWeight: 500 },
			inputRow: { display: "flex", alignItems: "center", gap: "10px" },
			input: { flex: "1 1 auto", minWidth: "160px", padding: "4px 8px", borderRadius: "4px", border: "1px solid rgba(127,127,127,0.35)", backgroundColor: "transparent", color: "inherit", fontSize: "13px", boxSizing: "border-box" },
			tag: { flex: "none", fontSize: "11px", padding: "1px 6px", borderRadius: "9px", border: "1px solid rgba(127,127,127,0.3)", whiteSpace: "nowrap", opacity: 0.75 },
			kindRow: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", marginBottom: "8px" },
			kindCaption: { flex: "none", fontSize: "12px", opacity: 0.7 },
			kindBtn: { fontSize: "12px", padding: "3px 10px", borderRadius: "12px", border: "1px solid rgba(127,127,127,0.35)", backgroundColor: "transparent", color: "inherit", cursor: "pointer", whiteSpace: "nowrap" },
			kindBtnOn: { fontSize: "12px", padding: "3px 10px", borderRadius: "12px", border: "1px solid rgba(39,174,96,0.65)", backgroundColor: "rgba(39,174,96,0.12)", color: "inherit", cursor: "pointer", fontWeight: 600, whiteSpace: "nowrap" }
		};
		/** 类型面板候选 datalist id（与模型池设置面板的 PRESET_CANDIDATES_ID 分 id：两浮层可能同时在 DOM）。 */
		const SEAT_TYPE_CANDIDATES_ID = "dsh-api-master-seat-type-candidates";

		/**
 * 入口按钮（conversation.input.right 槽；渲染在模型选择器同一行左侧紧邻位——宿主
 * composer 既有行为，dsh-client-ui-conversation/lib/client.js:22107-22111）。
 * props 由宿主 standardProps 注入 sessionId（槽位目录 :4079）。
 * 徽标：挂载时拉一次 pool.get——槽位存在且 useSystem=false（非系统默认）显示小圆点。
 * 类型标签：与徽标同一次拉取并行取 identity.current，之后每 IDENTITY_TYPE_POLL_MS 轻轮询
 * （徽标随之一起刷新）；标签文字＝角色名 · 归类（identityTypeLabel），判定在服务端 queuePlanOf 同一次算，UI 不另造。
 * 类型标签本身可点：它是「API 池」按钮的兄弟按钮（不嵌在按钮里——嵌在 <button> 内的可点元素
 * 键盘够不着），点开当前席位类型面板（SeatTypeDialog，与 API 池面板的 open 状态互不相干）。
 * 没有 sessionId（真拿不到会话）→ 标签「未判定」且不可点；会话在但还没判定结论 → 「点此设定」。
 */
		function ApiPoolButton({ sessionId, t: tProp }) {
			const t = typeof tProp === "function" ? tProp : defaultT; // 槽位带 locale → 宿主合成 t 标准席；直调（测试）回落模块级缺省
			const life = useLife();
			const surface = surfaceFor(sessionId);
			const hasSession = typeof sessionId === "string" && sessionId.trim() !== "";
			const [open, setOpen] = react.useState(surface.open);
			const [badge, setBadge] = react.useState(surface.badge === true);
			const [identityRev, setIdentityRev] = react.useState(0); // 仅作重渲染触发器：标签文字在渲染时按 surface 现算（随语言切换实时跟随）
			react.useEffect(() => {
				const offOpen = subscribeSet(surface.openListeners, setOpen);
				const offBadge = subscribeSet(surface.badgeListeners, setBadge);
				const offIdentity = subscribeSet(surface.identityTypeListeners, () => setIdentityRev((n) => n + 1));
				return () => { offOpen(); offBadge(); offIdentity(); };
			}, [surface]);
			react.useEffect(() => {
				let active = true;
				const pull = async () => {
					if (hasSession !== true) {
						// 拿不到会话 id：无从判定，也不发请求（服务端只会回 sessionId required）
						surface.setBadge(false);
						surface.setIdentityType(t("identity.unknown"), null, null);
						return;
					}
					const [poolResult, identityResult] = await Promise.all([
						callApi("pool.get", { sessionId }),
						callApi("identity.current", { sessionId })
					]);
					if (!active || life.cancelled) return;
					const hasBadge = poolResult.ok === true && poolResult.data && typeof poolResult.data === "object" && poolResult.data.useSystem === false;
					surface.setBadge(hasBadge);
					// 调用失败＝真拿不到结论 → 未判定（席位也按推不出记，悬停提示如实说不能设定）；unknown（会话刚建）→ 点此设定（identityTypeLabel 内定）
					if (identityResult.ok === true) applyIdentityToSurface(surface, identityResult.data, t);
					else surface.setIdentityType(t("identity.unknown"), false, null);
				};
				pull();
				const timer = setInterval(pull, IDENTITY_TYPE_POLL_MS);
				return () => { active = false; clearInterval(timer); };
			}, [sessionId, surface, life]);
			// 未拉取时的占位：会话在 → 点此设定（不能显示「未判定」，那会让用户以为判不出来）；没有会话 → 未判定
			const labelText = hasSession !== true || surface.identityRaw === null
				? t("identity.unknown")
				: surface.identityRaw !== undefined ? identityTypeLabel(surface.identityRaw, t)
					: (surface.identityType ?? t("identity.unset"));
			return jsxs("span", { style: S.entryWrap, "data-dsh-api-master": "entry-wrap", children: [
				jsxs(_deepseek_ai_dsh_client_ui_primitives.Button, {
					variant: "ghost",
					size: "sm",
					onClick: () => { surface.setOpen(true); },
					children: [
						jsx("span", { style: S.entryLabel, "data-dsh-api-master": "entry", children: t("entry.apiPool") }),
						badge ? jsx("span", { style: S.badgeDot, "data-dsh-api-master": "badge", "aria-hidden": "true" }) : null
					]
				}),
				hasSession === true
					? jsx(_deepseek_ai_dsh_client_ui_primitives.Button, {
						variant: "ghost",
						size: "sm",
						onClick: () => { surface.setSeatOpen(true); },
						title: identityTypeHint(surface.seatKnown, t),
						"aria-haspopup": "dialog",
						"data-dsh-api-master": "identity-type-button",
						children: jsx("span", { style: S.identityType, "data-dsh-api-master": "identity-type", children: t("entry.typeLabel", { label: labelText }) })
					})
					: jsx("span", { style: S.identityType, "data-dsh-api-master": "identity-type", title: t("entry.noSession"), children: t("entry.typeLabel", { label: labelText }) })
			] });
		}

		/** Set<listener> 的订阅/退订 helper（surface 上未提供便捷方法时兜底）。 */
		function subscribeSet(set, listener) {
			set.add(listener);
			return () => { set.delete(listener); };
		}

		/**
 * 面板（conversation.input.overlay 槽；primitives.Modal，portal 到 body——先例
 * message-feedback）。props 由宿主 standardProps 注入 sessionId。
 */
		function ApiPoolDialog({ sessionId, t: tProp }) {
			const t = typeof tProp === "function" ? tProp : defaultT; // 宿主经槽位传入 t（locale: NS）；直调（测试）回落模块级缺省
			const life = useLife();
			const surface = surfaceFor(sessionId);
			const [open, setOpen] = react.useState(surface.open);
			const [loading, setLoading] = react.useState(false);
			const [error, setError] = react.useState(null);
			const [useSystem, setUseSystem] = react.useState(true);
			const [configureTeam, setConfigureTeam] = react.useState(false);
			const [configureTask, setConfigureTask] = react.useState(false);
			const [rows, setRows] = react.useState([]);
			const [busy, setBusy] = react.useState(false);
			const [toast, setToast] = react.useState(null);
			/** 全局「普通」池的条目集合（继承链：全局普通池 → 主对话 → 团队席 → 任务席）。
 * useSystem=true 时主对话列勾选镜像它；用户在会话池改过任一列才脱离继承。
 * 粒度改 API：镜像按 provider::model 级判定（条目 {provider, model}），不再是 provider 级。 */
			const [globalNormal, setGlobalNormal] = react.useState([]);
			/** 旧版 provider 级行（存储值不含 ::； 兼容）：渲染为组头级勾选，语义＝该 provider 全部 model。
 * 用户点组头勾选框即固化到组内逐 API 行（touched=true，保存不再写旧行）；未触碰保存则原样保留。 */
			const [groups, setGroups] = react.useState([]);

			react.useEffect(() => {
				const off = subscribeSet(surface.openListeners, (next) => {
					setOpen(next);
					if (next === false) surface.setOpen(false);
				});
				return off;
			}, [surface]);

			/** 打开时拉 pool.get＋providers.list＋modelPool.get 并初始化编辑态（存储槽位 null → 全默认值）。
 * 席位类型不在本面板设——seatRole.get 与 presets.list 拉取已移除，
 * 改由入口旁的类型标签点开独立面板（SeatTypeDialog），只管当前席位。 */
			react.useEffect(() => {
				if (open !== true) return undefined;
				let active = true;
				(async () => {
					setLoading(true);
					setError(null);
					setToast(null);
					const [poolResult, providersResult, modelPoolResult] = await Promise.all([
						callApi("pool.get", { sessionId }),
						callApi("providers.list", {}),
						callApi("modelPool.get", {})
					]);
					if (!active || life.cancelled) return;
					setLoading(false);
					const storedRaw = poolResult.ok === true ? poolResult.data : null;
					// 空候选槽位（1.0.23 存量保护）：useSystem:false 且 apis 空数组的旧槽＝未配置口径——
					// 编辑态按「从未保存」走（useSystem:true、行默认全选），路由侧 sessionAllowSetOf 同口径 fail-open。
					const stored = storedRaw && typeof storedRaw === "object" && storedRaw.useSystem !== true && Array.isArray(storedRaw.apis) && storedRaw.apis.length === 0
						? null
						: storedRaw;
					if (!poolResult.ok) setError(poolResult.error);
					if (!providersResult.ok) setError((prev) => prev ?? providersResult.error);
					const providerRows = providersResult.ok === true && Array.isArray(providersResult.data) ? providersResult.data : [];
					// 继承镜像源（1.0.23 新增即默认选中）：全局模型池从未保存（响应无数字 updatedAt，含服务端
					// defaults.normal 补齐视图）→ 镜像宿主目录全量（与会话未配置时路由 fail-open 同一语义，
					// 面板不再显示「全不勾」误导用户存出空候选）；已保存池仍忠实镜像 pools.normal。
					const mpData = modelPoolResult.ok === true && modelPoolResult.data && typeof modelPoolResult.data === "object" ? modelPoolResult.data : null;
					const globalPoolSaved = mpData !== null && typeof mpData.updatedAt === "number";
					setGlobalNormal(globalPoolSaved && Array.isArray(mpData.pools?.normal)
						? mpData.pools.normal.map((e) => ({ provider: e?.provider, model: typeof e?.model === "string" ? e.model : "" })).filter((e) => typeof e.provider === "string" && e.provider !== "")
						: providerRows.flatMap((p) => (Array.isArray(p?.models) ? p.models : [])
							.filter((m) => m && typeof m.id === "string" && m.id !== "")
							.map((m) => ({ provider: p.id, model: m.id })))
							.filter((e) => typeof e.provider === "string" && e.provider !== ""));
					const next = initEditState(stored, providerRows, t);
					setRuntimeProviders(providerRows);
					setUseSystem(next.useSystem);
					setConfigureTeam(next.configureTeam);
					setConfigureTask(next.configureTask);
					setRows(next.rows);
					setGroups(next.groups);
					surface.setBadge(stored && typeof stored === "object" && stored.useSystem === false);
				})();
				return () => { active = false; };
			}, [open, sessionId, surface, life]);

			/** 弹层容器 ref（对照 ModelPoolDialog 同形态）：打开接管焦点、Tab 陷阱、Esc 关闭。 */
			const dialogRef = react.useRef(null);
			/** 关闭前的焦点归还目标：打开时记下 activeElement，关闭时还回去（键盘用户不丢位置）。 */
			const returnFocusRef = react.useRef(null);

			/** 刷新模型清单：重拉 providers.list，mergeRowsWithProviders 只重判既有行 stale 并追补新模型/「无模型」行
 * （未勾选），不动用户勾选态（dirty 时不覆盖编辑）；不置脏、不改 toast。 */
			const refreshProviders = async () => {
				if (life.cancelled || busy === true) return;
				const result = await callApi("providers.list", {});
				if (!result.ok || !Array.isArray(result.data)) return;
				const nextProviders = result.data;
				setRuntimeProviders(nextProviders);
				setRows((prev) => mergeRowsWithProviders(prev, nextProviders, t));
			};
			/** 模型库跟随（选型见 MODEL_CATALOG_POLL_MS 注释）：打开期间每 MODEL_CATALOG_POLL_MS 拉
 * `config.version`（极轻），版本与上次不同才 refreshProviders()（重拉 providers.list 并 mergeRowsWithProviders——
 * 只重判 stale、尾部补新模型行，不动用户勾选态，故本面板无需 dirty 守卫）。首次打开先取一次版本作基线，
 * 不触发重拉（打开拉取本就带 providers.list）。失败（端点不可达/旧版服务端无此方法）静默：下轮再试。
 * cleanup 清 interval；关闭面板/卸载即停。 */
			react.useEffect(() => {
				if (open !== true) return undefined;
				let active = true;
				callApi("config.version", {}).then((result) => {
					if (!active || result.ok !== true || typeof result.data?.version !== "number") return;
					// 只在尚无基线时记：effect 因依赖 busy 翻转重注册时不得覆盖 ref
					if (catalogVersionRef.current === null) catalogVersionRef.current = result.data.version;
				});
				const timer = setInterval(async () => {
					const result = await callApi("config.version", {});
					if (!active || result.ok !== true || !result.data || typeof result.data.version !== "number") return;
					const seen = catalogVersionRef.current;
					if (seen === null) { catalogVersionRef.current = result.data.version; return; }
					if (result.data.version === seen) return;
					catalogVersionRef.current = result.data.version;
					refreshProviders();
				}, MODEL_CATALOG_POLL_MS);
				return () => { active = false; clearInterval(timer); };
			}, [open, life, busy]);


			/** 焦点管理（QA /SG-a11y，照 ModelPoolDialog client.js 同款三件）：打开时把焦点移进弹层首个
 * 可聚焦元素，关闭时还焦原处；document 级 capture keydown——Esc 触发 close（本面板 close 无脏状态
 * 确认，保持直接关闭的既有行为）；Tab/Shift+Tab 在弹层可聚焦元素间循环（焦点陷阱，不逃逸到背景页）；
 * ↑/↓ 在表格相邻行间移动焦点（列位对齐、首/末行拦住不逃逸）。 */
			react.useEffect(() => {
				if (open !== true) return undefined;
				returnFocusRef.current = typeof document !== "undefined" ? document.activeElement : null;
				const node = dialogRef.current;
				if (node && typeof node.focus === "function") {
					const first = node.querySelector('button, input, select, [tabindex]:not([tabindex="-1"])');
					if (first && typeof first.focus === "function") first.focus();
					else node.focus();
				}
				const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
				const onKeyDown = (event) => {
					if (event.key === "Escape") { event.preventDefault(); close(); return; }
					if (event.key === "ArrowUp" || event.key === "ArrowDown") {
						// 方向键行间导航：焦点在表格行 r 列 c，↑/↓ 移到 r±1 行同列（越界列取该行末个可聚焦元素）；
						// 首/末行拦住（preventDefault），焦点不逃出表格。
						const root = dialogRef.current;
						const table = root && typeof root.querySelector === "function" ? root.querySelector('[data-dsh-api-master="table"]') : null;
						if (!table || typeof table.querySelectorAll !== "function") return;
						const active = document.activeElement;
						const grid = [...table.querySelectorAll('[data-dsh-api-master="row"], [data-dsh-api-master="group-head"]')]
							.map((rowEl) => (rowEl && typeof rowEl.querySelectorAll === "function" ? [...rowEl.querySelectorAll(FOCUSABLE)] : []))
							.filter((cellsOfRow) => cellsOfRow.length > 0);
						let at = null;
						for (let r = 0; r < grid.length && at === null; r += 1) {
							const c = grid[r].indexOf(active);
							if (c !== -1) at = { r, c };
						}
						if (at === null) return;
						event.preventDefault(); // 行间导航吃掉默认滚动；边界行（无相邻行）拦住焦点不逃逸
						const targetRow = grid[at.r + (event.key === "ArrowDown" ? 1 : -1)] ?? null;
						const next = targetRow ? targetRow[Math.min(at.c, targetRow.length - 1)] : null;
						if (next && typeof next.focus === "function") next.focus();
						return;
					}
					if (event.key !== "Tab") return;
					const root = dialogRef.current;
					if (!root) return;
					const items = [...root.querySelectorAll(FOCUSABLE)].filter((el) => el && el.isConnected !== false);
					if (items.length === 0) { event.preventDefault(); return; }
					const first = items[0];
					const last = items[items.length - 1];
					const active = document.activeElement;
					if (event.shiftKey) {
						if (active === first || !root.contains(active)) { event.preventDefault(); last.focus(); }
					} else if (active === last || !root.contains(active)) {
						event.preventDefault(); first.focus();
					}
				};
				document.addEventListener("keydown", onKeyDown, true);
				return () => {
					document.removeEventListener("keydown", onKeyDown, true);
					const back = returnFocusRef.current;
					if (back && typeof back.focus === "function" && back.isConnected === true) {
						try { back.focus(); } catch { /* 原元素已卸载则忽略 */ }
					}
				};
			}, [open]); // close 直关无脏确认（闭包每次渲染重建但 effect 仅依赖 open），新增 hook 一律追加尾部以保 cells 索引

			const close = () => { surface.setOpen(false); };

			/** 打开期间最近一次 providers.list 清单（保存滤 stale 键依据＋刷新 stale 判定依据；反馈项）。
 * 新增 hook 一律追加在组件 hook 序尾部（焦点管理 effect 之后、渲染 JSX 之前），保持既有 cells 索引
 * 不变（测试 dialogCells 已同步 runtimeProviders:18）。 */
			const [runtimeProviders, setRuntimeProviders] = react.useState([]);
		/** 模型库跟随：上次见过的 config.version（null=尚未取基线）。useRef 不触发重渲染；
 * 追加在组件尾部保既有 hook 索引（测试 dialogCells 同步 catalogVersionRef:19）。 */
		const catalogVersionRef = react.useRef(null);
		// 席位定位覆盖的三个 hook（presetCandidates/seatRoles/seatRolesDraft）与
		// SEAT_ROLE_ROWS 已从本组件移除——席位类型改由入口旁类型标签点开的独立面板（SeatTypeDialog）设置；本组件 hook 序尾部止于 catalogVersionRef。

			/** 单行勾选翻转（seat ∈ main/team/task；继承列灰显时不可达，Checkbox disabled 拦截）。 */
			/** 行有效值（继承链：全局普通池 → 主对话 → 团队席 → 任务席）。
 * useSystem=true 时主对话按 provider::model 镜像全局普通池条目（粒度改 API）；
 * 团队席未单独配置取主对话有效值；任务席未单独配置取团队席有效值。 */
			const effectiveOf = (row) => {
				const main = useSystem === true
					? globalNormal.some((e) => e && e.provider === row.provider && (e.model ?? "") === row.model)
					: row.main === true;
				const team = configureTeam === true ? row.team === true : main;
				const task = configureTask === true ? row.task === true : team;
				return { main, team, task };
			};
			/** 继承镜像态固化（改任一列前把当前镜像值写回 rows，作为独立配置的起点）。 */
			const solidified = (prev) => prev.map((row) => {
				const e = effectiveOf(row);
				return { ...row, main: e.main, team: e.team, task: e.task };
			});
			const toggleRow = (name, seat, checked) => {
				// 继承态下改任意列即脱离继承：先把当前镜像态固化到 rows，再改目标列，最后解锁 useSystem。
				setRows((prev) => solidified(prev).map((row) => (row.name === name ? { ...row, [seat]: checked } : row)));
				if (useSystem === true) setUseSystem(false);
			};
			/** 旧 provider 级组头勾选（兼容）：点组头任一列即「转换」——先把该 provider 旧行的
 * 全部非空列值固化为逐 API 行（旧 main="ustc" → 组内每行 main="ustc::<model>"，其余列同理，
 * 转换保留数据：未点击列的旧勾选不丢），再叠加本次点击的变更
 * （点击列覆盖固化值），组头标记 touched（保存不再写裸 provider 旧行），脱离继承同 toggleRow。 */
			const convertLegacyGroup = (provider, seat, checked) => {
				const legacy = groups.find((g) => g && g.provider === provider && g.touched !== true) ?? null;
				setRows((prev) => solidified(prev).map((row) => {
					if (row.provider !== provider || row.noModel === true) return row;
					const next = { ...row };
					if (legacy) {
						if (legacy.main === true) next.main = true;
						if (legacy.team === true) next.team = true;
						if (legacy.task === true) next.task = true;
					}
					next[seat] = checked;
					return next;
				}));
				setGroups((prev) => prev.map((g) => (g.provider === provider ? { ...g, [seat]: checked, touched: true } : g)));
				if (useSystem === true) setUseSystem(false);
			};

			/** 保存守卫（1.0.23）：独立配置形态（useSystem=false）下三列全空＝零候选，保存会打出死会话——禁用保存键。 */
			const saveBlocked = useSystem !== true
				&& !rows.some((row) => row && row.noModel !== true && (row.main === true || row.team === true || row.task === true))
				&& !groups.some((g) => g && (g.main === true || g.team === true || g.task === true));

			/** 保存（调 pool.set）。成功后面板内 toast＋徽标同步；失败面板内显示错误。
 * 写 apis 前剔除 stale 键（反馈项：会话池已失效行不写回存储，杜绝悬挂键）；
 * providers 清单为空（拉取失败）→ 不过滤保数据取向。 */
			const onSave = async () => {
				if (life.inflight || life.cancelled) return;
				// 保存守卫（1.0.23）：独立配置形态下不允许存出「零候选」槽位——全部行/组三列皆空，
				// 保存会把本对话打成零候选死会话（会话池空集把任务池候选全部剔除）。按钮已禁用，此处再拦一道。
				if (saveBlocked) return;
				life.inflight = true;
				setBusy(true);
				setError(null);
				const providersKnown = Array.isArray(runtimeProviders) && runtimeProviders.length > 0;
				const cleaned = providersKnown
					? rows.filter((row) => row.noModel !== true && !routeExists(runtimeProviders, row.provider, row.model)).length
						+ groups.filter((g) => g && g.touched !== true && !providerRegistered(runtimeProviders, g.provider)).length
					: 0;
				const pool = {
					useSystem: useSystem === true,
					configureTeam: configureTeam === true,
					configureTask: configureTask === true,
					apis: [
						// 旧 provider 级行（未被用户转换）原样保留：值＝裸 provider，服务端 normalize 不改写，
						// 匹配层按该 provider 全部 model 命中（兼容口径）；provider 已失效剔除
						...groups.filter((g) => g && g.touched !== true && (!providersKnown || providerRegistered(runtimeProviders, g.provider))).map((g) => ({
							name: g.provider,
							main: g.main ? g.provider : "",
							team: g.team ? g.provider : "",
							task: g.task ? g.provider : ""
						})),
						// 逐 API 行：勾选写 `provider::model` 键（粒度为 API）；name＝显示标签（不参与匹配）；
						// 无模型行不可勾、不落盘；模型已下架/失效行不写回
						...rows.filter((row) => row.noModel !== true && (!providersKnown || routeExists(runtimeProviders, row.provider, row.model))).map((row) => ({
							name: row.label,
							main: row.main ? row.name : "",
							team: row.team ? row.name : "",
							task: row.task ? row.name : ""
						}))
					]
				};
				const result = await callApi("pool.set", { sessionId, pool });
				life.inflight = false;
				if (life.cancelled) return;
				setBusy(false);
				if (!result.ok) {
					setError(msg("common.actionFailed", { error: result.error }));
					return;
				}
				surface.setBadge(useSystem !== true);
				const cleanedNote = cleaned > 0 ? msg("save.cleaned", { count: cleaned }) : null;
				setToast([cleanedNote, { ...msg("perm.save.done", { time: new Date(result.data?.updatedAt ?? Date.now()).toLocaleTimeString() }), sep: "none" }]);
				setTimeout(() => { if (!life.cancelled) setToast(null); }, 6000);
			};

			/** 重置为默认（调 pool.clear）。成功后编辑态回到默认值（可见反馈），徽标熄灭。 */
			const onReset = async () => {
				if (life.inflight || life.cancelled) return;
				life.inflight = true;
				setBusy(true);
				setError(null);
				const result = await callApi("pool.clear", { sessionId });
				life.inflight = false;
				if (life.cancelled) return;
				setBusy(false);
				if (!result.ok) {
					setError(msg("common.actionFailed", { error: result.error }));
					return;
				}
				const byProvider = new Map();
				for (const row of rows.filter((r) => r && r.stale !== true && r.noModel !== true)) {
					let p = byProvider.get(row.provider);
					if (!p) { p = { id: row.provider, name: row.providerLabel, models: [] }; byProvider.set(row.provider, p); }
					p.models.push({ id: row.model });
				}
				const next = initEditState(null, [...byProvider.values()], t);
				setUseSystem(next.useSystem);
				setConfigureTeam(next.configureTeam);
				setConfigureTask(next.configureTask);
				setRows(next.rows);
				setGroups(next.groups);
				surface.setBadge(false);
			};

			const tail = typeof sessionId === "string" && sessionId.length >= 4 ? sessionId.slice(-4) : String(sessionId ?? "");
			const disabled = busy || loading;

			/** 渲染分组（粒度改 API：可按 provider 分类，但勾选粒度必须是 API）：
 * 按 provider 聚合：组头＝provider 名（组内 API 行只显示 provider · model）；旧 provider 级行
 * 渲染为组头级勾选（值＝裸 provider，语义＝该 provider 全部 model），组头标注旧版提示。 */
			const rowNameOf = (row) => (row.noModel === true ? t("name.noModel", { name: row.providerLabel }) : row.label);
			const legacyOf = (provider) => groups.find((g) => g && g.provider === provider && g.touched !== true) ?? null;
			const sectionsOf = () => {
				const sections = [];
				const byProvider = new Map();
				for (const row of rows) {
					let sec = byProvider.get(row.provider);
					if (!sec) {
						sec = { provider: row.provider, providerLabel: row.providerLabel ?? row.provider, rows: [], stale: true, legacyOnly: null };
						byProvider.set(row.provider, sec);
						sections.push(sec);
					}
					if (row.stale !== true) sec.stale = false;
					sec.rows.push(row);
				}
				for (const g of groups) {
					if (byProvider.has(g.provider)) continue; // 组头勾选框并入已有 provider 组
					sections.push({ provider: g.provider, providerLabel: g.provider, rows: [], stale: g.stale === true, legacyOnly: g });
				}
				return sections;
			};
			const groupHeadRow = (sec) => {
				const legacy = sec.legacyOnly ?? legacyOf(sec.provider);
				const stale = sec.legacyOnly ? sec.stale : sec.rows.every((r) => r.stale === true);
				return jsxs("div", { style: S.groupRow, "data-dsh-api-master": "group-head", "data-provider": sec.provider, children: [
					jsx("div", { style: stale ? { ...S.groupName, ...S.staleName } : S.groupName, title: stale ? t("perm.staleProvider") : sec.providerLabel, children: [
						sec.providerLabel,
						stale ? jsx("span", { style: S.staleTag, children: t("common.stale") }) : null,
						legacy ? jsx("span", { style: S.legacyTag, children: t("perm.legacyTag") }) : null
					] }),
					jsx("div", { style: S.cellCenter, children: legacy ? jsx(_deepseek_ai_dsh_client_ui_primitives.Checkbox, {
						checked: legacy.main === true,
						label: "", title: t("perm.legacyTitle", { provider: sec.provider, seat: t("seat.main") }),
						"aria-label": t("perm.legacyAria", { provider: sec.provider, seat: t("seat.main") }),
						disabled: disabled || (stale === true), // 失效组头禁勾（反馈项：不把失效键写回）
						onChange: (checked) => { convertLegacyGroup(sec.provider, "main", checked); }
					}) : null }),
					jsx("div", { style: S.cellCenter, children: legacy ? jsx(_deepseek_ai_dsh_client_ui_primitives.Checkbox, {
						checked: legacy.team === true,
						label: "", title: t("perm.legacyTitle", { provider: sec.provider, seat: t("seat.team") }),
						disabled: disabled || configureTeam !== true || (stale === true),
						onChange: (checked) => { convertLegacyGroup(sec.provider, "team", checked); }
					}) : null }),
					jsx("div", { style: S.cellCenter, children: legacy ? jsx(_deepseek_ai_dsh_client_ui_primitives.Checkbox, {
						checked: legacy.task === true,
						label: "", title: t("perm.legacyTitle", { provider: sec.provider, seat: t("seat.task") }),
						disabled: disabled || configureTask !== true || (stale === true),
						onChange: (checked) => { convertLegacyGroup(sec.provider, "task", checked); }
					}) : null })
				] }, `group:${sec.provider}`);
			};

			const title = t("perm.title", { tail });
			/** 独立浮层：portal 到 body（fixed 相对视口），遮罩点击自身关闭；面板定宽居中。 */
			const dialog = jsxs("div", {
				style: S.mask,
				"data-dsh-api-master": "mask",
				onClick: (event) => { if (event.target === event.currentTarget) close(); },
				children: jsxs("div", {
					ref: dialogRef,
					style: S.panel,
					role: "dialog",
					"aria-modal": "true",
					"aria-label": title,
					"data-dsh-api-master": "dialog",
					children: [
						jsxs("div", { style: S.header, children: [
							jsx("h2", { style: S.title, children: title }),
							jsx("button", { type: "button", style: S.close, "aria-label": t("common.close"), onClick: close, children: "×" })
						] }),
						jsxs("div", { style: S.body, children: [
							jsx("div", { style: S.subtitle, children: t("perm.subtitle") }),
							saveBlocked === true ? jsx("div", { style: S.error, role: "alert", "data-dsh-api-master": "save-blocked", children: t("perm.saveBlocked") }) : null,
							toast ? jsx("div", { style: S.toast, role: "status", "data-dsh-api-master": "toast", children: msgsText(t, toast) }) : null,
							error ? jsx("div", { style: S.error, role: "alert", children: msgsText(t, error) }) : null,
							jsxs("div", { style: S.card, children: [
								jsxs("div", { style: S.row, children: [
									jsx("div", { style: S.cellName, children: t("perm.useSystem") }),
									jsx(_deepseek_ai_dsh_client_ui_primitives.Switch, {
										checked: useSystem === true,
										label: t("perm.useSystem"),
										disabled,
										onChange: (enabled) => { setUseSystem(enabled === true); }
									})
								] }),
								jsx("div", { style: S.hint, children: useSystem === true ? t("perm.inheritHint") : t("perm.unlockedHint") })
							] }),
							jsx("div", { style: undefined, "data-dsh-api-master": "body", children: jsxs("div", { style: { display: "flex", flexDirection: "column", gap: "12px" }, children: [
								jsxs("div", { style: S.card, children: [
									jsxs("div", { style: S.optionRow, children: [
										jsx(_deepseek_ai_dsh_client_ui_primitives.Checkbox, {
											checked: configureTeam === true,
											label: t("perm.configureTeam"),
											disabled,
											onChange: (checked) => { if (checked === true && useSystem === true) { setRows((prev) => prev.map((row) => ({ ...row, ...effectiveOf(row) }))); setUseSystem(false); } setConfigureTeam(checked === true); } // SG-1：继承态下勾单独配置先固化镜像再解锁
										})
									] }),
									jsxs("div", { style: S.optionRow, children: [
										jsx(_deepseek_ai_dsh_client_ui_primitives.Checkbox, {
											checked: configureTask === true,
											label: t("perm.configureTask"),
											disabled,
											onChange: (checked) => { if (checked === true && useSystem === true) { setRows((prev) => prev.map((row) => ({ ...row, ...effectiveOf(row) }))); setUseSystem(false); } setConfigureTask(checked === true); } // SG-1：继承态下勾单独配置先固化镜像再解锁
										})
									] }),
									jsx("div", { style: S.hint, children: t("perm.configureHint") }),
								] }),
								/* 席位类型不在这里设（两个面板分开）：
 * 由入口旁的类型标签点开独立面板（SeatTypeDialog），只管当前席位。 */
								jsx("div", { style: S.tableWrap, "data-dsh-api-master": "table", children: [
									jsxs("div", { style: S.tableHead, "data-dsh-api-master": "thead", children: [
										jsx("div", { style: S.cellName, children: t("perm.colName") }),
										jsx("div", { style: S.cellCenter, children: t("seat.main") }),
										jsx("div", { style: S.cellCenter, children: t("seat.team") }),
										jsx("div", { style: S.cellCenter, children: t("seat.task") })
									] }),
									...(loading === true
										? [jsx("div", { style: S.loading, children: t("common.loading") })]
										: rows.length === 0 && groups.length === 0
											? [jsx("div", { style: S.hint, "data-dsh-api-master": "empty-state", children: t("perm.empty") })]
											: sectionsOf().flatMap((sec) => [
												groupHeadRow(sec),
												...sec.rows.map((row) => jsxs("div", { style: S.tableRow, "data-dsh-api-master": "row", "data-api": row.name, children: [
													jsx("div", { style: row.stale ? { ...S.cellName, ...S.staleName } : S.cellName, title: row.stale ? t("perm.staleApi") : rowNameOf(row), children: [
														rowNameOf(row),
														row.stale ? jsx("span", { style: S.staleTag, children: t("common.stale") }) : null
													] }),
													jsx("div", { style: S.cellCenter, children: jsx(_deepseek_ai_dsh_client_ui_primitives.Checkbox, {
														checked: effectiveOf(row).main, // 继承全局普通池（按 provider::model 镜像）
														label: "", title: `${t("perm.colTitle", { name: rowNameOf(row), seat: t("seat.main") })}${useSystem === true ? t("perm.inheritSuffix") : ""}`,
														"aria-label": t("perm.colTitle", { name: rowNameOf(row), seat: t("seat.main") }),
														disabled: disabled || row.noModel === true || row.stale === true,
														onChange: (checked) => { toggleRow(row.name, "main", checked); }
													}) }),
													jsx("div", { style: S.cellCenter, children: jsx(_deepseek_ai_dsh_client_ui_primitives.Checkbox, {
														checked: effectiveOf(row).team, // 团队席默认继承主对话
														label: "", title: t("perm.colTitle", { name: rowNameOf(row), seat: t("seat.team") }),
														disabled: disabled || configureTeam !== true || row.noModel === true || row.stale === true,
														onChange: (checked) => { toggleRow(row.name, "team", checked); }
													}) }),
													jsx("div", { style: S.cellCenter, children: jsx(_deepseek_ai_dsh_client_ui_primitives.Checkbox, {
														checked: effectiveOf(row).task, // 任务席默认继承团队席
														label: "", title: t("perm.colTitle", { name: rowNameOf(row), seat: t("seat.task") }),
														disabled: disabled || configureTask !== true || row.noModel === true || row.stale === true,
														onChange: (checked) => { toggleRow(row.name, "task", checked); }
													}) })
												] }, row.name))
											]))
								] })
							] }) })
						] }),
						jsxs("div", { style: S.footer, children: [
							jsx(_deepseek_ai_dsh_client_ui_primitives.Button, { variant: "ghost", size: "sm", disabled, onClick: refreshProviders, "data-dsh": "refresh-providers", children: t("common.refreshModels") }),
							jsx(_deepseek_ai_dsh_client_ui_primitives.Button, { variant: "ghost", size: "sm", disabled, onClick: onReset, children: t("perm.reset") }),
							jsx(_deepseek_ai_dsh_client_ui_primitives.Button, { variant: "ghost", size: "sm", disabled, onClick: close, children: t("common.cancel") }),
							jsx(_deepseek_ai_dsh_client_ui_primitives.Button, { variant: "primary", size: "sm", disabled: disabled || saveBlocked, onClick: onSave, title: saveBlocked === true ? t("perm.saveBlocked") : undefined, children: t("common.save") })
						] })
					]
				})
			});
			return open === true ? createPortal(dialog, document.body) : null;
		}

		/* ---------- 当前席位类型面板（类型标签可点，点开独立面板，只管当前席位） ---------- */

		/**
 * 当前席位类型面板（conversation.input.overlay 槽，独立注册；与 API 池面板的 open 状态互不相干——
 * 两个面板分开）。只管当前席位，不知道也不列其它席位：
 * 顶部＝当前判定（角色名 · 归类；手选标「手动」，否则「自动」）；一个选择器（presets.list 候选，可自由输入）；
 * 保存／清空（清空＝恢复自动）。
 * 当前席位＝identity.current 的 seat（seatTypeOf：观测身份 lead→main、teammate→team、subagent→task；会话还没发过请求时
 * 服务端按会话注册表推断——所以新会话也能直接设定）；
 * 推不出（会话不在注册表／身份不在三类）→ 显示当前席位未知且不允许保存（不猜席位）。
 * 保存调 seatRole.set({ sessionId, seat, role })，成功后立刻拉 identity.current 刷新「当前判定」与入口标签。
 * hook 序（测试 seatTypeCells 同步；新增 hook 一律追加尾部以保索引；测试替身里 useState/useRef 占 cell、useEffect 占同一条 cursor）：
 * life(0)｜open(2)｜loading(3)｜busy(4)｜error(5)｜toast(6)｜identity(7)｜candidates(8)｜draft(9)｜
 * 订阅 effect(10)｜拉取 effect(11)｜dialogRef(12)｜returnFocus(13)｜焦点 effect(14)。
 */
		function SeatTypeDialog({ sessionId, t: tProp }) {
			const t = typeof tProp === "function" ? tProp : defaultT; // 宿主经槽位传入 t（locale: NS）；直调（测试）回落模块级缺省
			const life = useLife();
			const surface = surfaceFor(sessionId);
			const hasSession = typeof sessionId === "string" && sessionId.trim() !== "";
			const [open, setOpen] = react.useState(surface.seatOpen);
			const [loading, setLoading] = react.useState(false);
			const [busy, setBusy] = react.useState(false);
			const [error, setError] = react.useState(null);
			const [toast, setToast] = react.useState(null);
			/** identity.current 的 data（null＝未拉取）；当前席位与当前判定都从它现算（seatTypeOf），不另存一份。 */
			const [identity, setIdentity] = react.useState(null);
			const [candidates, setCandidates] = react.useState({ source: "unavailable", list: [] });
			/** 选择器草稿（原文；trim 在保存时做）。空串＝自动。 */
			const [draft, setDraft] = react.useState("");
			react.useEffect(() => {
				const off = subscribeSet(surface.seatOpenListeners, (next) => {
					setOpen(next);
					if (next === false) surface.setSeatOpen(false);
				});
				return off;
			}, [surface]);
			/** 打开时拉 identity.current＋presets.list：当前席位／判定按服务端最新值，草稿回填（重开＝丢弃未保存的输入），
 * 候选供选择器下拉（source!=='host' → 自由输入）；并用同一份数据刷新入口标签（标签与面板不漂移）。 */
			react.useEffect(() => {
				if (open !== true) return undefined;
				let active = true;
				(async () => {
					setLoading(true);
					setError(null);
					setToast(null);
					const [identityResult, presetsResult] = await Promise.all([
						callApi("identity.current", { sessionId }),
						callApi("presets.list", {})
					]);
					if (!active || life.cancelled) return;
					setLoading(false);
					const data = identityResult.ok === true && identityResult.data && typeof identityResult.data === "object" && !Array.isArray(identityResult.data) ? identityResult.data : null;
					if (!identityResult.ok) setError(identityResult.error);
					setIdentity(data);
					const current = seatTypeOf(data, t);
					// 规范类型词覆盖（三类型直选）不回填角色输入框——角色框只承载「按角色定位」；类型直选状态由类型按钮的按压态表达。
					setDraft(current.manual === true && !CANONICAL_KINDS.has(current.role) ? current.role : "");
					setCandidates(initPresetCandidates(presetsResult.ok === true ? presetsResult.data : null));
					if (identityResult.ok === true) applyIdentityToSurface(surface, data, t);
				})();
				return () => { active = false; };
			}, [open, sessionId, surface, life]);
			/** 弹层容器 ref 与关闭前焦点归还目标（照 ApiPoolDialog）。 */
			const dialogRef = react.useRef(null);
			const returnFocusRef = react.useRef(null);
			/** 焦点管理（照 ApiPoolDialog 同款）：打开把焦点移进弹层、关闭还焦原处；Esc 关闭；Tab/Shift+Tab 在弹层内循环。 */
			react.useEffect(() => {
				if (open !== true) return undefined;
				returnFocusRef.current = typeof document !== "undefined" ? document.activeElement : null;
				const node = dialogRef.current;
				if (node && typeof node.focus === "function") {
					const first = node.querySelector('button, input, select, [tabindex]:not([tabindex="-1"])');
					if (first && typeof first.focus === "function") first.focus();
					else node.focus();
				}
				const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
				const onKeyDown = (event) => {
					if (event.key === "Escape") { event.preventDefault(); close(); return; }
					if (event.key !== "Tab") return;
					const root = dialogRef.current;
					if (!root) return;
					const items = [...root.querySelectorAll(FOCUSABLE)].filter((el) => el && el.isConnected !== false);
					if (items.length === 0) { event.preventDefault(); return; }
					const first = items[0];
					const last = items[items.length - 1];
					const active = document.activeElement;
					if (event.shiftKey) {
						if (active === first || !root.contains(active)) { event.preventDefault(); last.focus(); }
					} else if (active === last || !root.contains(active)) {
						event.preventDefault(); first.focus();
					}
				};
				document.addEventListener("keydown", onKeyDown, true);
				return () => {
					document.removeEventListener("keydown", onKeyDown, true);
					const back = returnFocusRef.current;
					if (back && typeof back.focus === "function" && back.isConnected === true) {
						try { back.focus(); } catch { /* 原元素已卸载则忽略 */ }
					}
				};
			}, [open]);

			const close = () => { surface.setSeatOpen(false); };
			/** 写当前席位的类型：保存＝role 非空；清空＝role 空串（恢复自动判定）。当前席位未知 → 不发（不猜席位）。
 * 成功后拉 identity.current 刷新「当前判定」与入口标签；失败面板内显示错误、不刷新。 */
			const persist = async (role) => {
				const seat = seatTypeOf(identity, t).seat;
				const next = typeof role === "string" ? role.trim() : "";
				if (life.inflight || life.cancelled || seat === null) return;
				life.inflight = true;
				setBusy(true);
				setError(null);
				const result = await callApi("seatRole.set", { sessionId, seat, role: next });
				const identityResult = result.ok === true ? await callApi("identity.current", { sessionId }) : null;
				life.inflight = false;
				if (life.cancelled) return;
				setBusy(false);
				if (!result.ok) {
					setError(msg("common.actionFailed", { error: result.error }));
					return;
				}
				if (identityResult && identityResult.ok === true && identityResult.data && typeof identityResult.data === "object") {
					setIdentity(identityResult.data);
					applyIdentityToSurface(surface, identityResult.data, t);
				}
				// 三类型直选保存后角色框保持空（类型状态在按钮按压态）；按角色定位保存仍回填原文。
				setDraft(CANONICAL_KINDS.has(next) ? "" : next);
				setToast(next === "" ? msg("seatType.cleared") : msg("seatType.saved", { kind: CANONICAL_KINDS.has(next) ? kindLabelOf(next, t) : next }));
				setTimeout(() => { if (!life.cancelled) setToast(null); }, 6000);
			};

			if (hasSession !== true) return null; // 拿不到会话 id：无从设定（入口此时也不渲染可点的类型标签）
			const current = seatTypeOf(identity, t);
			const seatKnown = current.seat !== null;
			const disabled = busy || loading;
			/** 当前生效的手选类型（仅当手选值本身是规范类型词——三类型直选的按压态）。 */
			const activeKind = current.manual === true && CANONICAL_KINDS.has(current.role) ? current.role : null;
			const tail = sessionId.length >= 4 ? sessionId.slice(-4) : sessionId;
			const title = t("seatType.title", { tail });
			/** 顶部「当前判定」：角色名 · 归类（手动／自动）；规范类型词只显示一次中文（logic+logic 不叠写）；
 * 尚无观测 → 尚未判定；未拉取 → 读取中／暂无判定。 */
			const verdictCore = [...new Set([current.roleDisplay, current.kindLabel])].filter((part) => part !== "").join(" · ");
			const verdictText = identity === null
				? (loading === true ? t("seatType.reading") : t("seatType.noVerdict"))
				: current.known !== true
					? t("seatType.notYet")
					: t("seatType.verdictLine", { core: verdictCore === "" ? t("identity.unknown") : verdictCore, mode: current.manual === true ? t("seatType.mode.manual") : t("seatType.mode.auto") });
			/** 独立浮层：portal 到 body（fixed 相对视口），遮罩点击自身关闭；面板定宽居中。 */
			const dialog = jsxs("div", {
				style: S.mask,
				"data-dsh-api-master": "mask",
				onClick: (event) => { if (event.target === event.currentTarget) close(); },
				children: jsxs("div", {
					ref: dialogRef,
					style: ST.panel,
					role: "dialog",
					"aria-modal": "true",
					"aria-label": title,
					"data-dsh-api-master": "dialog",
					"data-dsh-api-master-panel": "seat-type",
					children: [
						jsxs("div", { style: S.header, children: [
							jsx("h2", { style: S.title, children: title }),
							jsx("button", { type: "button", style: S.close, "aria-label": t("common.close"), onClick: close, children: "×" })
						] }),
						jsxs("div", { style: S.body, children: [
							loading === true ? jsx("div", { style: S.loading, children: t("common.loading") }) : null,
							jsxs("div", { style: S.card, children: [
								jsx("div", { style: S.hint, "data-dsh-api-master": "seat-type-seat", "data-seat": current.seat ?? "", children: seatKnown === true ? t("seatType.currentSeat", { seat: seatLabelOf(current.seat, t) }) : t("seatType.seatUnknown") }),
								jsx("div", { style: ST.verdict, "data-dsh-api-master": "seat-type-verdict", "data-manual": current.manual === true ? "true" : "false", children: t("seatType.currentVerdict", { verdict: verdictText }) })
							] }),
							jsxs("div", { style: S.card, children: [
								jsxs("div", { style: ST.kindRow, "data-dsh-api-master": "seat-kind-row", children: [
									jsx("span", { style: ST.kindCaption, children: t("seatType.pickCaption") }),
									...POOL_KINDS.map((k) => jsx("button", {
										type: "button",
										style: activeKind === k ? ST.kindBtnOn : ST.kindBtn,
										"aria-pressed": activeKind === k ? "true" : "false",
										"data-dsh-api-master": "seat-kind",
										"data-kind": k,
										disabled: disabled || seatKnown !== true,
										onClick: () => { persist(k); },
										children: kindLabelOf(k, t)
									}))
								] }),
								jsxs("div", { style: ST.inputRow, children: [
									jsx("input", {
										style: ST.input,
										value: draft,
										placeholder: t("seatType.placeholder"),
										title: t("seatType.inputTitle"),
										"aria-label": t("seatType.inputAria"),
										list: candidates.source === "host" ? SEAT_TYPE_CANDIDATES_ID : undefined,
										disabled: disabled || seatKnown !== true,
										"data-dsh-api-master": "seat-type-input",
										onChange: (event) => {
											const v = event && typeof event === "object" && event.target && typeof event.target.value === "string" ? event.target.value : "";
											setDraft(v);
										}
									}),
									jsx("span", { style: ST.tag, "data-dsh-api-master": "seat-type-tag", children: draft.trim() !== "" ? t("seatType.mode.manual") : t("seatType.mode.auto") })
								] }),
								candidates.source === "host"
									? jsxs("datalist", { id: SEAT_TYPE_CANDIDATES_ID, "aria-hidden": "true", children: candidates.list.map((p) => jsx("option", { key: p, value: p, children: presetCandidateLabel(p, candidates, t) })) })
									: null,
								jsx("div", { style: S.hint, children: seatKnown === true
									? t("seatType.hintKnown")
									: t("seatType.hintUnknown") })
							] }),
							toast ? jsx("div", { style: S.toast, role: "status", "data-dsh-api-master": "toast", children: msgsText(t, toast) }) : null,
							error ? jsx("div", { style: S.error, role: "alert", children: msgsText(t, error) }) : null
						] }),
						jsxs("div", { style: S.footer, children: [
							jsx(_deepseek_ai_dsh_client_ui_primitives.Button, { variant: "ghost", size: "sm", onClick: close, children: t("common.close") }),
							jsx(_deepseek_ai_dsh_client_ui_primitives.Button, { variant: "ghost", size: "sm", disabled: disabled || seatKnown !== true, onClick: () => { persist(""); }, children: t("seatType.clear") }),
							jsx(_deepseek_ai_dsh_client_ui_primitives.Button, { variant: "primary", size: "sm", disabled: disabled || seatKnown !== true || draft.trim() === "", onClick: () => { persist(draft); }, children: t("common.save") })
						] })
					]
				})
			});
			return open === true ? createPortal(dialog, document.body) : null;
		}

		/* ---------- 模型池设置（sidebar.footer.action，root 作用域） ---------- */

		/** 模型池面板专用样式（复用会话池面板的 mask/panel/header/title/close/body/footer/card/row/hint 等）。 */
		const MP = {
			sectionHead: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", marginBottom: "6px" },
			sectionTitle: { margin: 0, fontSize: "13px", fontWeight: 600 },
			/** 总开关行（[可用性滑块] [provider] [时间条控件]）：中档 off＝整行灰 opacity .45（原口径保留）；
 * 左档 blocked＝更深一档 0.32——「彻底禁用」要比「不可用」更醒目。 */
			switchRowOn: { display: "flex", alignItems: "center", gap: "10px", padding: "6px 0" },
			switchRowOff: { display: "flex", alignItems: "center", gap: "10px", padding: "6px 0", opacity: "0.45" },
			switchRowBlocked: { display: "flex", alignItems: "center", gap: "10px", padding: "6px 0", opacity: "0.32" },
			/** 三档可用性滑块：行内 54px 宽（与时段区并存不撑行）；三档刻度全可见、当前档实色高亮、
 * 非当前档 0.5 透明；把手 ew-resize 可拖。左档 ×（红）右档 ✓（绿）字形，中档空。 */
			availSlider: { position: "relative", flex: "none", display: "inline-flex", alignItems: "stretch", width: "54px", height: "18px", borderRadius: "9px", border: "1px solid rgba(127,127,127,0.45)", overflow: "hidden", boxSizing: "border-box", userSelect: "none", outline: "none" },
			availTick: { flex: "1 1 0", display: "flex", alignItems: "center", justifyContent: "center", fontSize: "11px", lineHeight: "16px", cursor: "pointer", border: "none", backgroundColor: "transparent", color: "inherit", padding: "0", opacity: 0.5, fontFamily: "inherit" },
			availTickOn: { opacity: 1, fontWeight: 700 },
			/** 非当前档淡显（0.5），当前档实色加粗——最早一版设计。 */
			availTickOff: { opacity: 0.5 },
			availThumbBlocked: { backgroundColor: "#c0392b", borderColor: "#7a1f18", boxShadow: "0 0 0 2px rgba(192,57,43,0.35)" },
			availThumbOff: { backgroundColor: "#e6a817", borderColor: "#8a6410", boxShadow: "0 0 0 2px rgba(230,168,23,0.35)" },
			availThumbOn: { backgroundColor: "#1f7a47", borderColor: "#124a2b", boxShadow: "0 0 0 2px rgba(31,122,71,0.35)" },
			availThumb: { position: "absolute", top: "1px", bottom: "1px", width: "16px", marginLeft: "-8px", borderRadius: "7px", border: "1px solid #222", backgroundColor: "#fff", boxShadow: "0 0 2px rgba(0,0,0,0.35)", cursor: "ew-resize", touchAction: "none", boxSizing: "border-box" },
			availThumbLocked: { cursor: "default" },
	// 非独立（镜像 provider 档位，未勾「独立可用性」）→ 整条滑块淡化，与「自己设的三档」形成明显视觉区分；
	// disabled（保存中 busy）不淡化，只禁交互。无障碍不靠颜色：aria-readonly、title、data-readonly 三重冗余照旧。
	availSliderMirrored: { opacity: 0.4 },
			switchName: { flex: "0 0 128px", minWidth: 0, fontSize: "13px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
			/** 停用插件开关（标题栏）与停用横幅。 */
			killToggle: { display: "inline-flex", alignItems: "center", gap: "6px", marginLeft: "auto", fontSize: "12px", cursor: "pointer", userSelect: "none", whiteSpace: "nowrap" },
			killBanner: { background: "rgba(192,57,43,0.12)", border: "1px solid #c0392b", borderRadius: "6px", color: "#c0392b", fontSize: "12px", fontWeight: 600, padding: "6px 10px", marginBottom: "8px" },
			/** 静默重试提示：选项卡栏上方工具条行——开关（killToggle 去 marginLeft:auto）＋一句说明。 */
			silentRow: { display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap", margin: "0 0 8px" },
			silentToggle: { display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12px", cursor: "pointer", userSelect: "none", whiteSpace: "nowrap" },
			/** 总开关 provider 块（两层）新增控件样式。 */
			apiList: { marginLeft: "20px", paddingLeft: "12px", borderLeft: "1px solid rgba(127,127,127,0.25)" },
			collapseBtn: { flex: "none", width: "22px", textAlign: "center", border: "none", backgroundColor: "transparent", color: "inherit", cursor: "pointer", fontSize: "12px", lineHeight: "18px", padding: "0", opacity: 0.85 },
			apiRow: { display: "flex", alignItems: "center", gap: "8px", padding: "8px 0" },
			windowSourceRow: { display: "flex", alignItems: "center", gap: "6px" },
			windowSourceLabel: { fontSize: "12px", opacity: 0.8, whiteSpace: "nowrap" },
		/** 「独立可用性 / 独立时段」两个勾选的标签（1.0.13）：行内、可点、12px。 */
		indepLabel: { display: "inline-flex", alignItems: "center", gap: "3px", fontSize: "12px", opacity: 0.85, cursor: "pointer", userSelect: "none", whiteSpace: "nowrap" },
			/** 模型名弹性宽（1.0.24）：flex-basis 128px 但可收缩（0 1）——窄窗下面板宽度不足时模型名先让位，
			 * 时间条不再被压到极窄；超宽场景仍以 128px 为准（与 provider 名视觉一致）。 */
			apiModelName: { flex: "0 1 128px", minWidth: 0, fontSize: "12px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
			/** 时间条容器：条＋+ 禁用时段按钮一行；段标签（含 ×）另起一行。 */
			timeBarWrap: { flex: "1 1 auto", minWidth: 0, display: "flex", flexDirection: "column", gap: "8px" },
			timeBarLine: { display: "flex", alignItems: "center", gap: "6px" },
			/** 时间条：绿色＝可用（绿灰二色，不用红）；1px 深色边框勾出条的外沿。
 * 明度差配色（12:06：配色明度差更大）：可用绿 #1f7a47 ↔ 禁用灰 #d9d9d9，
 * WCAG 2.x 对比度实算 3.78:1（相对亮度 L=0.1467 / 0.6939；旧 #3fae6a↔#a6a6a6 仅 1.15:1）；
 * 绿↔斜纹 #c4c4c4 / #e6e6e6 = 3.06:1 / 4.28:1；灰↔条边 #444 = 6.90:1、灰↔手柄边 #222 = 11.27:1。 */
			timeBar: { position: "relative", flex: "1 1 auto", minWidth: 0, height: "20px", borderRadius: "4px", border: "1px solid #444", backgroundColor: "#1f7a47", userSelect: "none", boxSizing: "border-box" },
			/** 禁用段：浅灰底＋斜纹（色盲友好：不只靠颜色，叠加 repeating-linear-gradient 纹理与明度差），左右 1px 深色边界线；灰 #d9d9d9 与可用绿 #1f7a47 对比 3.78:1，斜纹 #c4c4c4/#e6e6e6 自身对比 1.40:1 只作纹理（明度差见 timeBar 注）。 */
			barDisabled: { position: "absolute", top: 0, bottom: 0, backgroundColor: "#d9d9d9", backgroundImage: "repeating-linear-gradient(135deg, #c4c4c4 0 3px, #e6e6e6 3px 6px)", borderLeft: "1px solid #333", borderRight: "1px solid #333", boxSizing: "border-box" },
			/** 停用时段段：绿底＝仍在体系里的「可用」色，斜杠纹理＝停用标记。
 * 与启用禁用段（灰斜纹）靠底色区分（绿 #1f7a47 vs 灰 #d9d9d9，对比 3.78:1），与纯绿可用段靠斜杠纹理区分；
 * 无障碍不只靠颜色：时间条 aria 文案、芯片「已停用」标签、开关 aria-disabled 三重冗余。 */
			barSegmentDisabled: { position: "absolute", top: 0, bottom: 0, backgroundColor: "#1f7a47", backgroundImage: "repeating-linear-gradient(135deg, rgba(255,255,255,0.75) 0 3px, transparent 3px 6px)", borderLeft: "1px dashed #f2f2f2", borderRight: "1px dashed #f2f2f2", boxSizing: "border-box" },
			/** 滑块手柄（role=slider）：深灰边框＋阴阳双色芯（配色见 sliderHandleStart / sliderHandleEnd），绝对定位在条上，中心对准边界。 */
			sliderHandle: { position: "absolute", top: "-3px", width: "10px", height: "26px", marginLeft: "-5px", borderRadius: "3px", border: "2px solid #222", boxSizing: "border-box", cursor: "ew-resize", touchAction: "none", zIndex: 2 },
			/** 阴阳配色（12:06：滑块采用阴阳配色，一眼可辨可用/禁用两侧）：
 * 手柄左右两半＝它面朝的那一侧——起点手柄左半绿（面朝左侧可用段）右半灰（面朝右侧禁用段），终点手柄镜像；
 * 单条 linear-gradient(90deg) 内嵌 1px #222 中缝（calc(50% ± 0.5px)，纯内联 style，不用伪元素），手柄边框 #222 与圆角不变；
 * 跨零点段拆成右端块＋左端块后，各块手柄仍按自身 start/end 取色，与普通段同一规则，无需特判。 */
			sliderHandleStart: { backgroundImage: "linear-gradient(90deg, #1f7a47 0 calc(50% - 0.5px), #222 calc(50% - 0.5px) calc(50% + 0.5px), #d9d9d9 calc(50% + 0.5px) 100%)" },
			sliderHandleEnd: { backgroundImage: "linear-gradient(90deg, #d9d9d9 0 calc(50% - 0.5px), #222 calc(50% - 0.5px) calc(50% + 0.5px), #1f7a47 calc(50% + 0.5px) 100%)" },
			/** 拖动中反馈：整枚压暗（gradient 芯铺满后会盖住 backgroundColor，故改用 filter 亮度）＋外圈深色光环。 */
			sliderHandleDrag: { filter: "brightness(0.8)", boxShadow: "0 0 0 2px rgba(34,34,34,0.25)" },
			/** 刻度行：00 / 06 / 12 / 18 / 24 五个刻度文字。 */
			barTicks: { display: "flex", justifyContent: "space-between", fontSize: "10px", opacity: 0.6, lineHeight: "12px" },
			segChips: { display: "flex", flexWrap: "wrap", gap: "6px" },
			/** 段标签芯片（允许手动输入禁用段的两个时间点以提高精度）：禁用段 1 [02:00] - [06:00] ×，
 * 起止各一枚文本输入框（受控：value 取段数据，滑块拖动实时跟随；输入中只存本地编辑态，blur/Enter 校验后写回）。
 * 灰底斜纹同禁用段，形状线索与颜色并存。纵向 flex-start 对齐：输入框外高 18px 与文字行同高，校验红字落输入框
 * 正下方时只把芯片向下撑高，标签/「-」/× 不位移。 */
			segChip: { display: "inline-flex", alignItems: "flex-start", gap: "4px", fontSize: "11px", padding: "1px 4px 1px 6px", borderRadius: "9px", border: "1px solid #333", backgroundColor: "#d9d9d9", backgroundImage: "repeating-linear-gradient(135deg, rgba(140,140,140,0.35) 0 3px, transparent 3px 6px)", whiteSpace: "nowrap" },
			/** 停用时段芯片（绿底斜杠）：绿底＋斜杠与时间条同形态；「已停用」文字标签（segChipDisabledTag）
 * ＋开关 aria-disabled 双冗余，不只靠颜色。 */
			segChipDisabled: { display: "inline-flex", alignItems: "flex-start", gap: "4px", fontSize: "11px", padding: "1px 4px 1px 6px", borderRadius: "9px", border: "1px dashed #1f7a47", backgroundColor: "rgba(31,122,71,0.12)", backgroundImage: "repeating-linear-gradient(135deg, rgba(31,122,71,0.3) 0 3px, transparent 3px 6px)", whiteSpace: "nowrap" },
			segChipDisabledTag: { lineHeight: "18px", fontWeight: 600, color: "#1f7a47", textDecoration: "line-through" },
			/** 芯片内文字（「禁用段 N」「-」）：行高与输入框外高 18px 对齐。 */
			segChipText: { lineHeight: "18px" },
			/** 工作日/周末切换 chip 的选中态（1.0.11）：实底描边加深＋加粗，与未选 chip 区分不只靠颜色（附 data-active 与 aria-pressed）。 */
			segChipActive: { border: "1px solid #666", backgroundColor: "#b8b8b8", fontWeight: 700 },
			/** 默认配置/周末配置页签按钮（1.0.11）：未选＝白底深字；选中＝实色深底白字＋加粗（不用灰斜纹，对比清晰）。 */
			dayTabBtn: { border: "none", background: "#fff", color: "#222", fontSize: "12px", lineHeight: "20px", padding: "2px 12px", cursor: "pointer" },
			dayTabBtnActive: { background: "#2563eb", color: "#fff", fontWeight: 600 },
			segChipX: { border: "none", backgroundColor: "transparent", color: "inherit", cursor: "pointer", fontSize: "13px", lineHeight: "18px", padding: "0 2px", opacity: 0.8 },
			/** 段停用开关（「停用按钮」）：芯片内一枚紧凑 checkbox，取消勾选＝停用（不删除，可勾回）。 */
			segToggle: { margin: 0, alignSelf: "center", cursor: "pointer" },
			/** 输入框外盒：纵向排布，红字提示落在输入框正下方。 */
			segBoundBox: { display: "inline-flex", flexDirection: "column", alignItems: "flex-start" },
			/** 时刻输入框：等宽字体、宽 58px（1.0.24 由 52px 加宽，HH:MM 不贴边；size=5 仅为无 CSS 回退）、白底压过芯片斜纹、文字居中；外高 18px（16 行高＋上下 1px 边）。 */
			segBoundInput: { width: "58px", boxSizing: "border-box", padding: "0 2px", border: "1px solid #333", borderRadius: "3px", backgroundColor: "#fff", color: "#111", fontSize: "11px", lineHeight: "16px", fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace", textAlign: "center" },
			/** 校验失败红字（role=alert）：同 inlineError 色 #c0392b。 */
			segBoundAlert: { fontSize: "10px", lineHeight: "12px", color: "#c0392b" },
			addSegBtn: { flex: "none", padding: "1px 8px", borderRadius: "4px", border: "1px solid rgba(127,127,127,0.35)", backgroundColor: "transparent", color: "inherit", fontSize: "12px", lineHeight: "18px", cursor: "pointer", whiteSpace: "nowrap" },
			poolRow: { display: "flex", alignItems: "center", gap: "8px", padding: "4px 0" },
			poolName: { flex: "1 1 auto", minWidth: 0, fontSize: "13px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
			/** 拖动手柄 ⋮⋮（参考子智能体池：每行 [手柄][勾选][名称]）；可拖行 grab，不可拖行淡显占位保持对齐。 */
			handle: { flex: "none", width: "18px", textAlign: "center", fontSize: "13px", lineHeight: "1", letterSpacing: "-1px", cursor: "grab", opacity: 0.8, userSelect: "none" },
			handleOff: { flex: "none", width: "18px", textAlign: "center", fontSize: "13px", lineHeight: "1", letterSpacing: "-1px", cursor: "default", opacity: 0.18, userSelect: "none" },
			/** 键盘拿起态（aria-pressed=true）：grabbing 光标＋绿底高亮，示意「正在移动」。 */
			handleGrabbed: { cursor: "grabbing", opacity: 1, backgroundColor: "rgba(39,174,96,0.28)", borderRadius: "3px" },
			staleTag: { fontSize: "11px", opacity: 0.75, marginLeft: "6px", whiteSpace: "nowrap" },
			delBtn: { flex: "none", width: "24px", height: "24px", borderRadius: "5px", border: "none", backgroundColor: "transparent", color: "inherit", cursor: "pointer", fontSize: "14px", lineHeight: "1", opacity: 0.7 },
			badge: { flex: "none", fontSize: "11px", padding: "1px 6px", borderRadius: "9px", border: "1px solid rgba(127,127,127,0.3)", whiteSpace: "nowrap" },
			addRow: { display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" },
			select: { padding: "2px 4px", borderRadius: "4px", border: "1px solid rgba(127,127,127,0.35)", backgroundColor: "transparent", color: "inherit", fontSize: "12px", maxWidth: "180px" },
		/** Preset 映射行三选一：分段按钮组（role=radiogroup），外框与 select 同色边。 */
		kindGroup: { flex: "none", display: "flex", alignItems: "center", border: "1px solid rgba(127,127,127,0.35)", borderRadius: "6px", overflow: "hidden" },
		kindBtn: { padding: "2px 9px", border: "none", backgroundColor: "transparent", color: "inherit", fontSize: "12px", lineHeight: "18px", cursor: "pointer", opacity: 0.7 },
		kindBtnOn: { padding: "2px 9px", border: "none", backgroundColor: "rgba(127,127,127,0.18)", color: "inherit", fontSize: "12px", lineHeight: "18px", cursor: "pointer", opacity: 1, fontWeight: 600 },
		kindBtnDivider: { borderLeft: "1px solid rgba(127,127,127,0.28)" },
		};

		/** 只读状态徽标文案/颜色映射（pool 行尾展示总开关的当前判定，只读不可编辑——避免两处编辑）。 */
		function switchBadgeColor(state) {
			switch (state) {
				case "on": return { color: "#27ae60", borderColor: "rgba(39,174,96,0.5)" };
				case "off": return { color: "#c0392b", borderColor: "rgba(192,57,43,0.5)" };
				case "blocked": return { color: "#8e1f1f", borderColor: "rgba(142,31,31,0.65)", fontWeight: 700 }; // 左档：比 off 更深的红
				case "window": return { color: "#b8860b", borderColor: "rgba(184,134,11,0.5)" };
				case "pool-unchecked": return { color: "inherit", borderColor: "rgba(127,127,127,0.3)" };
				default: return { color: "inherit", borderColor: "rgba(127,127,127,0.3)" };
			}
		}
		function switchBadgeText(state, t = defaultT) {
			switch (state) {
				case "on": return t("badge.on");
				case "off": return t("badge.off");
				case "blocked": return t("badge.blocked");
				case "window": return t("badge.window");
				case "pool-unchecked": return t("badge.poolUnchecked");
				default: return t("badge.unregistered");
			}
		}

		/* ---------- 红绿灯（行首圆点；「红=最近一次调用发生错误，悬停显示最新一条
 系统错误信息含时间戳；绿色即可用，不设悬停；重启后未调用显示灰色即未知」） ---------- */

		/** apiStatus.list 行数组 → 镜像对象（键 provider::model，与服务端 keyOf 同构）。防御性：缺 provider、
 * lastOutcome 非两态的行丢弃。 */
		function statusMapOfRows(rows) {
			const out = {};
			for (const r of Array.isArray(rows) ? rows : []) {
				if (!r || typeof r.provider !== "string" || r.provider === "") continue;
				if (r.lastOutcome !== "success" && r.lastOutcome !== "error") continue;
				out[`${r.provider}::${typeof r.model === "string" ? r.model : ""}`] = r;
			}
			return out;
		}
		/** 状态时间戳文案：MM-DD HH:mm（本地时；例如 12-10 09:41）。非法时刻返回 ''。 */
		function formatStatusTimestamp(at) {
			const d = new Date(at);
			if (Number.isNaN(d.getTime())) return "";
			const pad = (n) => String(n).padStart(2, "0");
			return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
		}
		/** 行首红绿灯圆点（只读 span，不参与交互）：
 * 红=最近 error：title=MM-DD HH:mm · HTTP nnn · 错误文本（服务端 sanitizeStatusErrorOf 已脱敏，前端原样展示）；
 * 绿=最近 success：无 title（C4「绿无悬停」）；灰=无记录：无 title（C1「灰=未知」）。
 * aria-label 三态都有（含状态与时间）；data-status/data-provider/data-model 供测试与 CDP 断言。 */
		function apiStatusDot(statusMap, provider, model, t = defaultT) {
			const key = `${provider}::${typeof model === "string" ? model : ""}`;
			const rec = statusMap && typeof statusMap === "object" ? statusMap[key] : null;
			const outcome = rec?.lastOutcome === "success" ? "success" : rec?.lastOutcome === "error" ? "error" : "unknown";
			const color = outcome === "success" ? "#27ae60" : outcome === "error" ? "#c0392b" : "rgba(127,127,127,0.45)";
			const stateLabel = outcome === "success" ? t("status.success") : outcome === "error" ? t("status.error") : t("status.unknown");
			const timeText = typeof rec?.at === "number" && Number.isFinite(rec.at) ? formatStatusTimestamp(rec.at) : "";
			const title = outcome === "error"
				? [timeText, rec?.error?.httpStatus !== undefined ? `HTTP ${rec.error.httpStatus}` : null, rec?.error?.message ?? rec?.error?.code ?? ""].filter(Boolean).join(" · ")
				: undefined;
			return jsx("span", {
				role: "img",
				"aria-label": t("status.aria", { name: `${provider} · ${typeof model === "string" && model !== "" ? model : t("common.noModel")}`, state: stateLabel, time: timeText ? t("status.timeParen", { time: timeText }) : "" }),
				style: { width: "10px", height: "10px", borderRadius: "50%", flex: "0 0 auto", display: "inline-block", backgroundColor: color },
				title,
				"data-dsh-model-pool": "api-status-dot",
				"data-provider": provider,
				"data-model": typeof model === "string" ? model : "",
				"data-status": outcome,
			});
		}

		/** 三档可用性滑块（兼容点击切换）：
 * 左档 'blocked'（× 彻底禁用：自动候选与手选都排除）｜中档 false（空 不可用：手选可 override）｜右档 true（✓ 可用）。
 * · 点击即切换：点任一刻度直接切到该档（不是点一下进下一档）；点当前档无动作；
 * · 拖动：按住把手拖到目标档释放，指针落点按三分区映射——与点击到达同一状态（buttons=1 才生效，悬停不误触）；
 * · 键盘（容器 role=slider tabIndex=0）：←/→ 逐档换、Home/End 直达两端；space 等其余键无动作；
 * · readOnly：镜像档位（继承态 / provider 总闸非可用）——不可点不可拖不可聚焦，data-readonly=true；
 * · value 三态：'blocked'|false|true；onChange 收同一三态值。
 * 无障碍：不只靠颜色——×/✓ 字形、aria-valuetext（彻底禁用/不可用/可用）、title 操作说明三重冗余。 */
		function availabilitySlider({ value, provider, model, readOnly, disabled, onChange, ownerLabel, style, t = defaultT }) {
			const tri = value === "blocked" ? "blocked" : (value === true ? "on" : "off");
			const posIndex = tri === "blocked" ? 0 : (tri === "off" ? 1 : 2);
			const ticks = [
				{ v: "blocked", glyph: "×", pos: "blocked", label: t("avail.blocked"), color: "#c0392b" },
				{ v: false, glyph: "", pos: "off", label: t("avail.off"), color: undefined },
				{ v: true, glyph: "✓", pos: "on", label: t("avail.on"), color: "#1f7a47" },
			];
			const locked = readOnly === true || disabled === true;
			const next = (v) => { if (!locked && v !== value) onChange(v); };
			return jsxs("span", {
				role: locked ? undefined : "slider",
				tabIndex: locked ? undefined : 0,
				style: { ...MP.availSlider, ...(style ?? {}), ...(locked ? { cursor: "default" } : null), ...(readOnly === true ? MP.availSliderMirrored : null) },
				title: locked
					? t("avail.readOnlyTitle", { owner: ownerLabel, value: ticks[posIndex].label })
					: t("avail.title", { owner: ownerLabel }),
				"aria-label": t("avail.aria", { owner: ownerLabel }),
				"aria-valuemin": 0,
				"aria-valuemax": 2,
				"aria-valuenow": posIndex,
				"aria-valuetext": ticks[posIndex].label,
				"aria-readonly": readOnly === true ? "true" : undefined,
				"data-dsh-model-pool": "availability-slider",
				"data-provider": provider,
				...(model !== undefined ? { "data-model": model } : {}),
				"data-value": tri,
				...(locked ? { "data-readonly": "true" } : {}), // readOnly（镜像）或 disabled（busy）都算只读交互面
				onKeyDown: (event) => {
					if (locked) return;
					let target = null;
					if (event.key === "ArrowLeft" || event.key === "ArrowDown") target = posIndex - 1;
					else if (event.key === "ArrowRight" || event.key === "ArrowUp") target = posIndex + 1;
					else if (event.key === "Home") target = 0;
					else if (event.key === "End") target = 2;
					if (target === null) return; // space 等其余键无动作
					const clamped = Math.max(0, Math.min(2, target));
					if (clamped === posIndex) return;
					event.preventDefault();
					onChange(ticks[clamped].v);
				},
				children: [
					...ticks.map((tick, i) => jsx("span", {
						key: tick.pos,
						"aria-hidden": "true",
						"data-dsh-model-pool": "availability-tick",
						"data-position": tick.pos,
						"data-current": i === posIndex ? "true" : "false",
						title: `${tick.glyph ? `${tick.glyph} ` : ""}${tick.label}`,
						style: { ...MP.availTick, color: tick.color, ...(i === posIndex ? MP.availTickOn : MP.availTickOff) },
						onClick: (event) => { event.stopPropagation?.(); next(tick.v); },
						children: tick.glyph,
					})),
					jsx("span", {
						"data-dsh-model-pool": "availability-thumb",
						style: { ...MP.availThumb, left: `${((posIndex + 0.5) / 3) * 100}%`, ...(tri === "blocked" ? MP.availThumbBlocked : tri === "off" ? MP.availThumbOff : MP.availThumbOn), ...(locked ? MP.availThumbLocked : null) },
						onClick: (event) => { event.stopPropagation?.(); }, // 点把手本身＝无档位动作（当前档不切换）
						onPointerDown: (event) => {
							if (locked) return;
							event.preventDefault();
							try { event.currentTarget.setPointerCapture?.(event.pointerId); } catch { /* 无 capture 环境仅走 move/up */ }
						},
						onPointerMove: (event) => {
							if (locked || !(event.buttons & 1)) return; // 仅按住左键时拖动生效
							const rect = event.currentTarget.parentElement?.getBoundingClientRect?.();
							if (!rect || !rect.width) return;
							const zone = Math.max(0, Math.min(2, Math.round(((event.clientX - rect.left) / rect.width) * 2)));
							next(ticks[zone].v);
						},
						onPointerUp: () => {},
						onPointerCancel: () => {},
					}),
				],
			});
		}

		/** 侧栏底部入口按钮（sidebar.footer.action，root 作用域；ownerProps 只有 wide）。 */
		function ModelPoolButton(props) {
			const t = typeof props?.t === "function" ? props.t : defaultT; // 宿主经槽位传入 t（locale: NS）；无 props（测试直调）回落模块级缺省
			const [open, setOpen] = react.useState(modelSurface.open);
			react.useEffect(() => subscribeSet(modelSurface.openListeners, setOpen), []);
			return jsxs(_deepseek_ai_dsh_client_ui_primitives.Button, {
				variant: "ghost",
				size: "sm",
				title: t("settings.title"),
				onClick: () => { modelSurface.setOpen(true); },
				"data-dsh-model-pool": "entry",
				children: props && props.wide === true
					? [jsx("span", { style: { whiteSpace: "nowrap" }, children: t("settings.title") })]
					: [jsx("span", { style: { whiteSpace: "nowrap" }, children: t("settings.entryNarrow") })]
			});
		}

		/**
 * 模型池设置面板（全局面板，独立浮层：portal 到 body，复用会话池面板 mask/panel 形态）。
 * hook 顺序（供测试 cells 索引， 重构后）：life(0)/useEffect(1)/open(2)/loading(3)/error(4)/toast(5)/
 * apiSwitches(6)/pools(7)/allowedSource(8)/allowedRevision(9)/syncHint(10)/busy(11)/providers(12)/
 * dragFrom(13)/dragOver(14)/presetMap(15)/presetLoaded(16)/presetDirty(17)/presetCandidates(18)/activeTab(19)/
 * dirty(20)/dialogRef(21)/returnFocus(22)/sessionPools(23)/previewSessionId(24)/previewSeat(25)/sliderDrag(26)/grabbed(27)/
 * boundDrafts(28)/expandedOverrides(29，总开关 provider 块折叠覆盖——用户手动展开/折叠偏好)（新增 hook 一律追加在尾部以保既有索引；
 * addKind/addProvider/addModel/switchProvider 四个 hook 随添加 API 表单删除而移除；
 * presetAddName/presetAddKind/presetNotice 三个 hook 随「添加映射」行取消而移除）。
 */
		function ModelPoolDialog(props) {
			const t = typeof props?.t === "function" ? props.t : defaultT; // 宿主经槽位传入 t（locale: NS）；无 props（测试直调）回落模块级缺省
			const life = useLife();
			const [open, setOpen] = react.useState(modelSurface.open);
			const [loading, setLoading] = react.useState(false);
			const [error, setError] = react.useState(null);
			const [toast, setToast] = react.useState(null);
			const [apiSwitches, setApiSwitches] = react.useState([]);
			const [pools, setPools] = react.useState({ logic: [], normal: [], multimodal: [] });
			const [allowedSource, setAllowedSource] = react.useState("none");
			const [allowedRevision, setAllowedRevision] = react.useState(undefined);
			const [syncHintKey, setSyncHintKey] = react.useState(""); // 普通池同步提示的字典键（渲染时经 t 取当下语言）
			const [busy, setBusy] = react.useState(false);
			const [providers, setProviders] = react.useState([]);
			/** HTML5 拖放会话态：dragFrom=源行 {kind,index}（拖动中被拖行透明度 .5）；dragOver=当前落点行
 * {kind,index}（顶部 2px 高亮线＋浅底色）。三池以 kind 隔离，跨池不承接。 */
			const [dragFrom, setDragFrom] = react.useState(null);
			const [dragOver, setDragOver] = react.useState(null);
			/** Preset 任务类型映射节编辑态（新增 hook 一律排在 dragOver 之后，保持既有 cells 索引 0-18 不变）。 */
			const [presetMap, setPresetMap] = react.useState({});
			/** presetTaskMap.get 成功过（编辑态是服务端镜像，保存时整表写回）。 */
			const [presetLoaded, setPresetLoaded] = react.useState(false);
			/** 用户改过本节（true 时即使未加载成功也写回——用户意图优先；未加载且未改动则不发 set，防空表覆盖）。 */
			const [presetDirty, setPresetDirty] = react.useState(false);
			/** 宿主预设登记表（presets.list）：source='host' 时映射页每个在册预设一行并带服务端现算的默认类型；否则只列用户文件里的键。 */
			const [presetCandidates, setPresetCandidates] = react.useState({ source: "unavailable", list: [] });
			/** 当前选项卡（TAB_ITEMS 的 id）：默认逻辑型。切换时不卸载弹层状态，草稿因此不丢。 */
			const [activeTab, setActiveTab] = react.useState(TAB_ITEMS[0]);
			/** 有未保存改动：任一池、开关表或映射被改过即置 true；底部显示提示，关闭时二次确认。 */
			const [dirty, setDirty] = react.useState(false);
			/** 弹层容器 ref（无障碍：打开时接管焦点、Tab 焦点陷阱、ESC 关闭）。 */
			const dialogRef = react.useRef(null);
			/** 关闭前的焦点归还目标：打开时记下 activeElement，关闭时还回去（键盘用户不丢位置）。 */
			const returnFocusRef = react.useRef(null);
			/** 生效预览用：已配会话池的对话清单、选中的对话、选中的席位列（main/team/task）。 */
			const [sessionPools, setSessionPools] = react.useState([]);
			const [previewSessionId, setPreviewSessionId] = react.useState("");
			const [previewSeat, setPreviewSeat] = react.useState("main");
			/** 时间条滑块拖动会话态（pointer capture 期间）：{owner, index, side} 或 null；pointermove 据此改边界。
 * owner 为控件 id：provider 头＝provider；API 行＝"<provider>\u0000<model>"（两层结构共用同一 ref，靠 owner 区分）。 */
			const sliderDrag = react.useRef(null);
			/** 键盘拖放会话态（ARIA 键盘拖放惯例：手柄 Enter 拿起 → ↑/↓ 移动 → Enter/Esc 放下）：{kind,index} 或 null。 */
			const [grabbed, setGrabbed] = react.useState(null);
			/** 禁用段时刻输入框的本地编辑态（允许手动输入起止时刻，精度更高）：
 * 键 "<provider>\0<index>\0<side>" → { text }（输入中，未写回）或 { error, at }（上次校验失败的提示＋当时的段值快照，
 * 段一变即失效——滑块改动/另一端写回/删段后提示不再张冠李戴）。无键＝显示段数据当前值。 */
			const [boundDrafts, setBoundDrafts] = react.useState({});
			/** 总开关 provider 块的折叠覆盖（追加决定）：{ [provider]: boolean }——记录用户手动展开/折叠的偏好，
 * 覆盖勾选→展开、取消→折叠的默认值。只记显式切换过（toggleExpanded 写入）的 provider；未记录的一律按勾选状态取默认。 */
			const [expandedOverrides, setExpandedOverrides] = react.useState({});
			/** 停用插件开关：killswitch.get 的镜像（disabled＝env 或标志文件任一命中）。
 * 停用只停钩子路由干预——面板照常渲染全部控件不禁用，仅顶部横幅提示配置暂不生效。 */
			const [killDisabled, setKillDisabled] = react.useState(false);
			/** 杀开关 set 请求在途（防双击重复写标志文件）。 */
			const [killBusy, setKillBusy] = react.useState(false);
			/** 模型库跟随：上次见过的 config.version（null=尚未取基线）。useRef 不触发重渲染；
 * 追加在组件尾部保既有 hook 索引（测试 modelDialogCells 同步 catalogVersionRef:35 / catalogStale:36）。 */
			const catalogVersionRef = react.useRef(null);
			/** 版本已变但因 dirty（有未保存改动）被暂缓的自动刷新：true 时 footer 显示模型库已变化提示；
 * dirty 回 false 后的下一轮轮询自然重拉并清掉；手动刷新模型清单亦清掉。 */
			const [catalogStale, setCatalogStale] = react.useState(false);

			react.useEffect(() => {
				const off = subscribeSet(modelSurface.openListeners, (next) => {
					setOpen(next);
					if (next === false) modelSurface.setOpen(false);
				});
				return off;
			}, []);

			/** 刷新模型清单（反馈项：宿主增减模型时池列表及时跟随）。
 * 重拉 providers.list，只更新 providers 清单与两件事：池数组按 expandPoolList 合并（新增模型追加
 * 末尾 enabled:false、已有条目保序保 enabled——不覆盖用户勾选/拖动），stale 判定由 poolViewRows 按
 * 新清单现算（模型已下架行当场标模型已下架、禁勾禁拖）。dirty 时不覆盖用户的 pools 编辑
 * （expandPoolList 复用既有 enabled 与顺序，仅在尾部补缺失组合）；不被刷新置脏/改 toast。
 * 位置：在 onSave 之后（ModelPoolDialog 全部既有 useState/useRef/useEffect 之后），保持 cells 索引不变。 */
			const refreshProviders = async () => {
				if (life.cancelled || busy === true) return;
				const result = await callApi("providers.list", {});
				if (!result.ok || !Array.isArray(result.data)) return;
				const nextProviders = result.data;
				setProviders(nextProviders);
				setPools((prev) => {
					const merge = (kind) => expandPoolList(Array.isArray(prev?.[kind]) ? prev[kind] : [], nextProviders);
					return { logic: merge("logic"), normal: merge("normal"), multimodal: merge("multimodal") };
				});
				// 刷新不写开关表（三原则）：未登记 provider 判层自动可用，编辑态只在用户勾/取消时登记；
				// 若此处把新 provider 追加进 apiSwitches 反而会在「未动面板」时污染保存 payload。
			};
			/** 红绿灯刷新：重拉 apiStatus.list 折进镜像。只读观测态——不受 dirty/busy 守卫（不碰任何编辑态，
 * 版本一变即刷新）；端点失败保持现镜像（观测态静默降级，下轮版本变化再试），不置 error 不打断主流程。 */
			const refreshApiStatus = async () => {
				if (life.cancelled) return;
				const result = await callApi("apiStatus.list", {});
				if (life.cancelled) return;
				if (result.ok === true && Array.isArray(result.data)) setApiStatus(statusMapOfRows(result.data));
			};
			/** 手动刷新模型清单按钮（用户显式动作，不受 dirty 守卫限制——expandPoolList 保序保 enabled 不丢编辑）；
 * 刷新后清掉模型库已变化暂缓提示，并把当前版本记为已见（下次自动轮询从新基线起）。 */
			const onManualRefresh = async () => {
				await refreshProviders();
				const result = await callApi("config.version", {});
				if (result.ok === true && result.data && typeof result.data.version === "number") catalogVersionRef.current = result.data.version;
				setCatalogStale(false);
			};

			/** 停用插件开关（在模型池设置里提供停用插件功能）：
 * 切 killswitch.set 即时写/删标志文件——钩子入口每请求现读（statSync），切换即时生效无需重启。
 * 停用语义＝只停钩子路由干预（请求直通原生流），面板照常可看可改（「插件 disable
 * 不应该影响 UI 显示」），仅横幅提示配置暂不生效。env API_MASTER_DISABLE=1 无法经 UI 解除
 * （set 只动标志文件；env 命中时 get 仍报 disabled——部署方控制，界面如实显示）。 */
			const onToggleKillswitch = async () => {
				if (killBusy === true || life.cancelled) return;
				const next = killDisabled !== true;
				setKillBusy(true);
				setError(null);
				const result = await callApi("killswitch.set", { disabled: next });
				if (life.cancelled) return;
				setKillBusy(false);
				if (result.ok !== true) {
					setError([msg("kill.toggleFailed", { error: result.error })]);
					return;
				}
				setKillDisabled(next);
				setToast(next === true
					? [msg("kill.disabledToast")]
					: [msg("kill.enabledToast")]);
			};
			/** 静默重试提示（默认开启）：
 * 切 modelPool.silentNotices.set 即时单键写（killswitch.set 同款「勾选即保存」形态：服务端读现值
 * 只翻一键，不携带池/开关数据——面板未保存的编辑不会被顺带写盘）。钩子侧每次播报现读存储
 * （hook-core silentNoticesEnabled 经 poolReader 直读），切换即时生效无需重启。存储只落显式 false
 * （取消勾选跨升级持久），勾选态＝键缺席＝缺省开。 */
			const onToggleSilentNotices = async () => {
				if (silentBusy === true || life.cancelled) return;
				const next = silentNotices !== true;
				setSilentBusy(true);
				setError(null);
				const result = await callApi("modelPool.silentNotices.set", { silentNotices: next });
				if (life.cancelled) return;
				setSilentBusy(false);
				if (result.ok !== true) {
					setError([msg("silent.toggleFailed", { error: result.error })]);
					return;
				}
				setSilentNotices(next);
				setToast(next === true
					? [msg("silent.onToast")]
					: [msg("silent.offToast")]);
			};
			/** 模型库跟随（选型见 MODEL_CATALOG_POLL_MS 注释）：打开期间每 MODEL_CATALOG_POLL_MS 拉
 * `config.version`（极轻），版本与上次不同才 refreshProviders()。首次打开先取一次版本作基线，不触发重拉
 * （打开拉取本就带 providers.list）。失败（端点不可达/旧版服务端无此方法）静默：下轮再试。
 * dirty 守卫（刷新不得覆盖用户正在编辑的行）：dirty=true 时跳过自动重拉、置 catalogStale
 * 让 footer 提示保存或放弃当前编辑后刷新；依赖含 dirty——翻转即重注册（闭包读到最新 dirty），
 * dirty 回 false 后下一轮若版本仍不同即重拉（expandPoolList 本身保序保 enabled，重拉不丢编辑）。
 * cleanup 清 interval；关闭面板/卸载即停。 */
			react.useEffect(() => {
				if (open !== true) return undefined;
				let active = true;
				callApi("config.version", {}).then((result) => {
					if (!active || result.ok !== true || typeof result.data?.version !== "number") return;
					// 只在尚无基线时记：effect 因依赖（dirty/busy）翻转重注册时不得覆盖 ref——否则待跟随的变更会被吞掉
					if (catalogVersionRef.current === null) catalogVersionRef.current = result.data.version;
				});
				const timer = setInterval(async () => {
					const result = await callApi("config.version", {});
					if (!active || result.ok !== true || !result.data || typeof result.data.version !== "number") return;
					const seen = catalogVersionRef.current;
					if (seen === null) { catalogVersionRef.current = result.data.version; return; }
					if (result.data.version === seen) return;
					refreshApiStatus(); // 红绿灯：版本变化（含服务端 api-status bump）即刷新观测态；只读不碰编辑态，不受 dirty 守卫
					if (dirty === true) { setCatalogStale(true); return; }
					catalogVersionRef.current = result.data.version;
					setCatalogStale(false);
					refreshProviders();
				}, MODEL_CATALOG_POLL_MS);
				return () => { active = false; clearInterval(timer); };
			}, [open, life, dirty, busy]);

			/** 焦点管理（无障碍项）：打开时把焦点移进弹层（落在选中的选项卡），关闭时还回原处；
 * 弹层内 Tab/Shift+Tab 在可聚焦元素间循环（焦点陷阱，不逃逸到背景页）；Esc 触发 close（走脏状态确认）。 */
			react.useEffect(() => {
				if (open !== true) return undefined;
				returnFocusRef.current = typeof document !== "undefined" ? document.activeElement : null;
				const node = dialogRef.current;
				if (node && typeof node.focus === "function") {
					const first = node.querySelector('[role="tab"][aria-selected="true"]') ?? node.querySelector('button, input, select, [tabindex]:not([tabindex="-1"])');
					if (first && typeof first.focus === "function") first.focus();
					else node.focus();
				}
				const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
				const onKeyDown = (event) => {
					if (event.key === "Escape") { event.preventDefault(); close(); return; }
					if (event.key !== "Tab") return;
					const root = dialogRef.current;
if (!root) return;
					const items = [...root.querySelectorAll(FOCUSABLE)].filter((el) => el && el.isConnected !== false);
					if (items.length === 0) { event.preventDefault(); return; }
					const first = items[0];
					const last = items[items.length - 1];
					const active = document.activeElement;
					if (event.shiftKey) {
						if (active === first || !root.contains(active)) { event.preventDefault(); last.focus(); }
					} else if (active === last || !root.contains(active)) {
						event.preventDefault(); first.focus();
					}
				};
				document.addEventListener("keydown", onKeyDown, true);
				return () => {
					document.removeEventListener("keydown", onKeyDown, true);
					const back = returnFocusRef.current;
					if (back && typeof back.focus === "function" && back.isConnected === true) {
						try { back.focus(); } catch { /* 原元素已卸载则忽略 */ }
					}
				};
			}, [open, dirty]); // 依赖加 dirty，每次脏状态变化重新注册监听，闭包读到最新 close

			/** 打开时并行拉 killswitch.get＋modelPool.get＋allowedModels.get＋providers.list＋presetTaskMap.get＋presets.list＋pool.list 并初始化编辑态（killswitch 只镜像停用态供横幅/开关显示）。 */
			react.useEffect(() => {
				if (open !== true) return undefined;
				let active = true;
				(async () => {
					setLoading(true);
					setError(null);
					setToast(null);
					const [killswitchResult, poolResult, allowedResult, providersResult, presetResult, candidatesResult, sessionsResult, statusResult] = await Promise.all([
						callApi("killswitch.get", {}),
						callApi("modelPool.get", {}),
						callApi("allowedModels.get", {}),
						callApi("providers.list", {}),
						callApi("presetTaskMap.get", {}),
						callApi("presets.list", {}),
						callApi("pool.list", {}),
						callApi("apiStatus.list", {}) // 红绿灯：打开拉一次全表（此后靠版本轮询跟随）
					]);
					if (!active || life.cancelled) return;
					setLoading(false);
					// 停用插件开关镜像（停用＝env 或标志文件任一命中；只影响横幅，控件不禁用）。
					if (killswitchResult.ok === true) setKillDisabled(killswitchResult.data?.disabled === true);
					const stored = poolResult.ok === true ? poolResult.data : null;
					const allowedView = allowedResult.ok === true ? allowedResult.data : null;
					const providerRows = providersResult.ok === true && Array.isArray(providersResult.data) ? providersResult.data : [];
					if (!poolResult.ok) setError((prev) => prev ?? poolResult.error);
					if (!allowedResult.ok) setError((prev) => prev ?? allowedResult.error);
					if (!providersResult.ok) setError((prev) => prev ?? providersResult.error);
					if (!presetResult.ok) setError((prev) => prev ?? [msg("preset.loadFailed", { error: presetResult.error })]);
					setPresetMap(initPresetTaskMap(presetResult.ok === true ? presetResult.data : null));
					setPresetLoaded(presetResult.ok === true);
					setPresetDirty(false);
					setDirty(false);
					setBoundDrafts({}); // 重开面板＝从存储重载：清掉上次残留的手输草稿/提示，输入框回到段数据当前值
					setPresetCandidates(initPresetCandidates(candidatesResult.ok === true ? candidatesResult.data : null));
					setSessionPools(sessionsResult.ok === true && Array.isArray(sessionsResult.data) ? sessionsResult.data : []);
					setProviders(providerRows);
					const next = initModelPoolState(stored, allowedView, providerRows, t);
					setApiSwitches(next.apiSwitches);
					setPools(next.pools);
					setAllowedSource(next.allowedSource);
					setAllowedRevision(next.allowedRevision);
					setSyncHintKey(next.syncHintKey);
					// 时段按序号缓存：服务端缓存＋「建过即记」补槽；重开面板从存储重载
					setDisabledWindowCacheState(next.disabledWindowCache ?? {});
					// 静默重试提示镜像（默认开启；存储缺键/null/未配置＝缺省开＝勾选；显式 false＝未勾）
					setSilentNotices(stored?.silentNotices !== false);
					// 红绿灯镜像：成功折进；端点缺席/失败置空表（重开面板不携带上次会话的旧状态——空=全灰如实）
					setApiStatus(statusResult.ok === true && Array.isArray(statusResult.data) ? statusMapOfRows(statusResult.data) : {});
				})();
				return () => { active = false; };
			}, [open, life]); // eslint-disable-line react-hooks/exhaustive-deps

			/** 静默重试提示开关（默认开启）：镜像缺省 true＋set 在途。追加在组件全部既有
 * hook（含载入 effect）之后，保既有 hook 索引不变（测试 modelDialogCells 同步 silentNotices:41 / silentBusy:42）。 */
			const [silentNotices, setSilentNotices] = react.useState(true);
			const [silentBusy, setSilentBusy] = react.useState(false);
			/** 禁用时段按序号缓存（避免每次都要重新设置；每个 cacheKey＝provider::model 独立互不影响）：
 * { cacheKey: { 槽位序号: "HH:MM-HH:MM" } }。编辑中随每次时段写入记本地槽（建过即记）；+ 禁用时段按
 * 新段序号回填；保存不提交（服务端自推导）。追加在全部既有 hook 之后＝真尾部（cells:43），保索引不变。 */
			const [disabledWindowCache, setDisabledWindowCacheState] = react.useState({});
			/** 红绿灯：apiStatus.list 镜像（键 provider::model → {lastOutcome, at, error?}）。只读观测态：
 * 不参与编辑/保存；打开拉取与版本轮询变化时刷新（服务端状态表仅在可见状态变化时 bump 一次）。
 * 追加在真尾部（cells:44）保既有 hook 索引不变。 */
			const [apiStatus, setApiStatus] = react.useState({});

			const close = () => {
				/** 有未保存改动时二次确认：防误触关闭丢掉刚配的池或映射。 */
				if (dirty === true && typeof window !== "undefined" && typeof window.confirm === "function") {
					if (window.confirm(t("common.confirmClose")) !== true) return;
				}
				setOpen(false);
				modelSurface.setOpen(false);
			};
			const disabled = busy || loading;

			const onSave = async () => {
				if (life.inflight || life.cancelled) return;
				life.inflight = true;
				setBusy(true);
				setError(null);
				setToast(null);
				const payload = buildModelPoolPayload({ apiSwitches, pools }, providers);
				/** 清理提示：保存时剔除了 stale 条目的数量（providers 清单外/模型已下架；providers 空＝不可判定不提示）。
 * 用户可见，不静默改数据。 */
				const cleaned = countStalePoolEntries(pools, providers);
				/** Preset 映射：加载成功（编辑态是服务端镜像）或用户改过本节才写回；两者皆否不发 set——
 * get 失败时编辑态为空表，盲写会用空表覆盖服务端映射。用户改过本节（dirty）且 get 失败时，
 * 拒绝保存映射并明示原因（避免以空表＋新增覆盖服务端全量映射）。 */
				const presetUnsafeOverwrite = presetLoaded !== true && presetDirty === true;
				const savePreset = presetLoaded === true || (presetDirty === true && presetUnsafeOverwrite !== true);
				const [savedPool, savedAllowed, savedPreset] = await Promise.all([
					callApi("modelPool.set", { apiSwitches: payload.apiSwitches, pools: payload.pools }),
					callApi("allowedModels.set", {
						allowedModels: exportAllowedModelsFromPool(payload.pools.normal, providers),
						enabled: true,
						revision: allowedRevision,
					}),
					savePreset ? callApi("presetTaskMap.set", buildPresetTaskMapPayload(presetMap)) : Promise.resolve(null)
				]);
				life.inflight = false;
				if (life.cancelled) return;
				setBusy(false);
				if (savedAllowed && savedAllowed.ok === true && savedAllowed.data?.written === true && Number.isFinite(savedAllowed.data.revision)) {
					setAllowedRevision(savedAllowed.data.revision);
				}
				if (!savedPool.ok) {
					const parts = [msg("save.poolFailed", { error: savedPool.error })];
					if (savedAllowed && savedAllowed.ok === true) parts.push(msg("save.allowedWritten"));
					if (savedAllowed && savedAllowed.ok !== true) parts.push(msg("save.allowedFailed", { error: savedAllowed.error }));
					if (savedPreset && savedPreset.ok === true) parts.push(msg("save.presetSaved"));
					if (savedPreset && savedPreset.ok !== true) parts.push(msg("save.presetFailed", { error: savedPreset.error }));
					setError(parts);
					return;
				}
				if (presetUnsafeOverwrite === true) {
					/** get 失败＋用户改了映射：模型池照存，映射拒存并讲清后果与出路（重开面板加载成功后再保存）。 */
					const parts = [msg("save.presetUnsafe")];
					if (savedAllowed && savedAllowed.ok !== true) parts.push({ ...msg("save.allowedFailed", { error: savedAllowed.error }), sep: "none" });
				setError([...parts, { ...msg("save.otherChangesSaved"), sep: "space" }]);
					return;
				}
				if (savedPreset && !savedPreset.ok) {
					const parts = [msg("save.presetMapFailed", { error: savedPreset.error })];
					if (savedAllowed && savedAllowed.ok === true) parts.push(msg("save.poolSavedAllowedWritten"));
					if (savedAllowed && savedAllowed.ok !== true) parts.push(msg("save.poolSavedAllowedFailed", { error: savedAllowed.error }));
					setError(parts);
					return;
				}
				if (savedAllowed && savedAllowed.ok !== true) {
					/** 模型池与映射都成功、仅宿主写回失败：明示已保存范围与失败项，不给「全成功」假象。 */
					setError([msg("save.allowedWriteFailed", { error: savedAllowed.error })]);
					return;
				}
				if (savedPreset && savedPreset.ok) {
					setPresetDirty(false);
					setPresetLoaded(true);
				}
				const savedAt = { ...msg("save.doneAt", { time: new Date(savedPool.data?.updatedAt ?? Date.now()).toLocaleTimeString() }), sep: "none" };
				const cleanedNote = cleaned > 0 ? msg("save.cleaned", { count: cleaned }) : null;
				const presetNote = savedPreset && savedPreset.ok ? msg("save.presetNote") : null;
				if (savedAllowed.ok === true && savedAllowed.data?.written === true) {
					setToast([cleanedNote, savedAt, { ...msg("save.allowedSynced"), sep: "space" }, presetNote]);
				} else if (savedAllowed.ok === true && savedAllowed.data?.reason === "empty-pool-not-synced") {
					setToast([cleanedNote, savedAt, { ...msg("save.emptyPoolNotSynced"), sep: "space" }, presetNote]);
				} else {
					const reason = savedAllowed.ok === true && savedAllowed.data?.message
						? savedAllowed.data.message
						: (savedAllowed.error ?? t("save.settingsUnavailable"));
					setToast([cleanedNote, savedAt, { ...msg("save.pluginOnly", { reason }), sep: "space" }, presetNote]);
				}
				setDirty(false);
				setTimeout(() => { if (!life.cancelled) setToast(null); }, 7000);
			};


			/** 总开关三档滑块事件（取代布尔勾选）：value ∈ true|false|'blocked'。 */
			const onSwitchChecked = (provider, value) => { setApiSwitches((prev) => setApiSwitchChecked(prev, provider, value)); setDirty(true); };
			/** 可用性三档写回（按页签选套，1.0.11）：周末页签 → 写该行 weekendAvailability；默认页签 → 写 enabled。 */
			const onAvailability = (provider, value) => {
				if (dayKind === "weekend") setApiSwitches((prev) => prev.map((sw) => (sw.provider === provider ? { ...sw, weekendAvailability: value } : sw)));
				else setApiSwitches((prev) => setApiSwitchChecked(prev, provider, value));
				setDirty(true);
			};
			/** 时间条：整组禁用段写入（滑块拖动、增删段、停用开关都走这里）；同时按序号记进本地缓存（「建过即记」）。 */
			const onDisabledWindows = (provider, segments) => {
				setApiSwitches((prev) => setDisabledWindows(prev, provider, segments));
				setDisabledWindowCacheState((prev) => rememberWindowCacheList(prev, provider, undefined, Array.isArray(segments) ? segments : []));
				setDirty(true);
			};
			/** + 禁用时段：新段先查同序号缓存槽（回填预填，用户可改），无缓存才落默认 02:00-06:00；
 * 缓存槽值与现存段重复（删首段后位置左移的残留）不预填，直接落默认。 */
			const onAddSegment = (provider) => {
				const sw = apiSwitches.find((s) => s.provider === provider);
				const list = parseSegmentsLoose(sw?.disabledWindows);
				const next = [...list, pickAddedSegment(list, disabledWindowCache, provider, undefined)];
				onDisabledWindows(provider, next);
			};
			const onSegmentBound = (provider, index, side, minute) => {
				const sw = apiSwitches.find((s) => s.provider === provider);
				if (!sw) return;
				onDisabledWindows(provider, setSegmentBound(parseSegmentsLoose(sw.disabledWindows), index, side, minute));
			};
			const onRemoveSegment = (provider, index) => {
				const sw = apiSwitches.find((s) => s.provider === provider);
				if (!sw) return;
				onDisabledWindows(provider, parseSegmentsLoose(sw.disabledWindows).filter((_, i) => i !== index));
			};
			/** 段停用开关（「停用按钮」）：只翻 enabled，不删数据；停用段不参与判定（服务端同口径）。 */
			const onSegmentEnabled = (provider, index, enabled) => {
				const sw = apiSwitches.find((s) => s.provider === provider);
				if (!sw) return;
				onDisabledWindows(provider, setSegmentEnabled(parseSegmentsLoose(sw.disabledWindows), index, enabled));
			};
			/** 周末配置（1.0.11）：启停（启用即复制平时配置）与周末套写入。 */
			/** 页级「启用周末配置」勾选（1.0.11）：勾上 → 所有 provider 行与 API 级独立覆盖行一律启用周末并把当前
			 * 默认配置复制为周末初值（开放即复制）；取消 → 一律停用周末（回到只有默认配置，判定按默认套）。 */
			const setWeekendForAll = (enable) => {
				const on = enable === true;
				setApiSwitches((prev) => prev.map((sw) => {
					const next = {
						...sw,
						weekendEnabled: on,
						weekendWindows: on
							? Array.isArray(sw.disabledWindows) ? sw.disabledWindows.map((s) => ({ ...s })) : []
							: [],
						weekendAvailability: on ? sw.enabled : undefined,
					};
					let apis = next.apis;
					if (apis && typeof apis === "object") {
						const out = { ...apis };
						for (const model of Object.keys(apis)) {
							const a = apis[model];
							if (!a || a.inherit !== false) continue;
							out[model] = {
								...a,
								weekendEnabled: on,
								weekendWindows: on ? (Array.isArray(a.disabledWindows) ? a.disabledWindows.map((s) => ({ ...s })) : []) : [],
								weekendAvailability: on ? a.enabled : undefined,
								weekendInherit: on ? (a.windowsInherited === true || a.disabledWindows === undefined || a.disabledWindows === null) : undefined,
							};
						}
						apis = out;
					}
					return { ...next, apis };
				}));
				setDirty(true);
			};
			/** 页级勾选态：所有行都启用了周末才视为「已勾选」（读存储镜像，不另存状态）。 */
			const weekendAllOn = apiSwitches.length > 0 && apiSwitches.every((sw) => sw.weekendEnabled === true);
			const onWeekendEnabled = (provider, enable) => { setApiSwitches((prev) => setWeekendEnabled(prev, provider, enable === true)); setDirty(true); };
			const onWeekendWindows = (provider, segments) => { setApiSwitches((prev) => setWeekendWindows(prev, provider, segments)); setDirty(true); };
			/** 切页签（仅勾选启用后可切）：切到「周末配置」不改数据（复制已在勾选时完成）；切回「默认配置」不改数据。 */
			const switchDayTab = (next) => {
				if (!weekendAllOn) return;
				setDayTab(next === "weekend" ? "weekend" : "weekday");
			};
			/** API 级 weekend 启停与写入（1.0.11，同 provider 级同构）。 */
			const onApiWeekendEnabled = (provider, model, enable) => {
				setApiSwitches((prev) => prev.map((sw) => {
					if (sw.provider !== provider) return sw;
					const apis = { ...(sw.apis || {}) };
					const cur = apis[model];
					if (!cur || cur.inherit !== false) return sw;
					if (enable !== true) { apis[model] = { ...cur, weekendEnabled: false, weekendWindows: [] }; return { ...sw, apis }; }
					const copied = Array.isArray(cur.disabledWindows) ? cur.disabledWindows.map((s) => ({ ...s })) : [];
					apis[model] = { ...cur, weekendEnabled: true, weekendWindows: copied, weekendAvailability: cur.enabled, weekendInherit: cur.windowsInherited === true || cur.disabledWindows === undefined || cur.disabledWindows === null };
					return { ...sw, apis };
				}));
				setDirty(true);
			};
			const onApiWeekendWindows = (provider, model, segments) => {
				setApiSwitches((prev) => prev.map((sw) => {
					if (sw.provider !== provider) return sw;
					const apis = { ...(sw.apis || {}) };
					const cur = apis[model];
					if (!cur || cur.inherit !== false || cur.weekendEnabled !== true) return sw;
					apis[model] = { ...cur, weekendWindows: Array.isArray(segments) ? segments : [] };
					return { ...sw, apis };
				}));
				setDirty(true);
			};
			const onWeekendSegmentBound = (provider, index, side, minute) => {
				const sw = apiSwitches.find((s) => s.provider === provider);
				if (!sw) return;
				onWeekendWindows(provider, setSegmentBound(parseSegmentsLoose(sw.weekendWindows), index, side, minute));
			};
			const onWeekendAddSegment = (provider) => {
				const sw = apiSwitches.find((s) => s.provider === provider);
				if (!sw) return;
				const list = parseSegmentsLoose(sw.weekendWindows);
				onWeekendWindows(provider, [...list, pickAddedSegment(list, disabledWindowCache, provider + "::weekend", undefined)]);
			};
			const onWeekendRemoveSegment = (provider, index) => {
				const sw = apiSwitches.find((s) => s.provider === provider);
				if (!sw) return;
				onWeekendWindows(provider, parseSegmentsLoose(sw.weekendWindows).filter((_, i) => i !== index));
			};
			const onWeekendSegmentEnabledToggle = (provider, index, enabled) => {
				const sw = apiSwitches.find((s) => s.provider === provider);
				if (!sw) return;
				onWeekendWindows(provider, setSegmentEnabled(parseSegmentsLoose(sw.weekendWindows), index, enabled));
			};
			/** 页面级编辑套选择（本地 UI 态）：总开关页整体在「平日 / 周末」两套之间切换（1.0.11）；
			 * 该页所有时段配置（provider 行 + API 级覆盖行）随页签编辑各自那套。 */
			const [dayTab, setDayTab] = react.useState("weekday");
			const dayKind = dayTab === "weekend" ? "weekend" : "weekday";
			/** API 时段编辑区次级折叠（1.0.24，纯 UI 态不落盘）：{ "<provider>\u0000<model>": boolean }。
			 * 只记显式点过折叠/展开的 API；未记录的一律默认展开（与勾「独立时段」即见条的现行为兼容）。
			 * 追加在真尾部（cells:43，dayTab:42 之后）保既有 hook 索引不变。 */
			const [apiSectionCollapsed, setApiSectionCollapsed] = react.useState({});
			/** API 级覆盖（语义解耦：可用性 ⊥ 时段来源）：时段来源切换、可用性勾选、时段写入（同样记缓存）。 */
			const onApiWindowsSource = (provider, model, independent) => { setApiSwitches((prev) => setApiOverrideWindowsSource(prev, provider, model, independent === true)); setDirty(true); };
			/** API 级时段来源写回（按页签选套，1.0.11）：周末页签 → 写该行 weekendInherit；默认页签 → windowsInherited。 */
			const onApiWindowsSourceSel = (provider, model, independent) => {
				if (dayKind === "weekend") setApiSwitches((prev) => prev.map((sw) => (sw.provider !== provider ? sw : (() => { const apis = { ...(sw.apis || {}) }; const cur = apis[model]; if (!cur || cur.inherit !== false) return sw; apis[model] = { ...cur, weekendInherit: independent !== true }; return { ...sw, apis }; })())));
				else setApiSwitches((prev) => setApiOverrideWindowsSource(prev, provider, model, independent === true));
				setDirty(true);
			};
			const onApiEnabled = (provider, model, value) => { setApiSwitches((prev) => setApiOverrideEnabled(prev, provider, model, value)); setDirty(true); }; // value 三态直传
			/** 「独立可用性」勾选（1.0.13）：勾上 → 新建覆盖条目（enabled 镜像 provider 当前档位，时段仍继承）→ 滑块解锁；
			 * 取消 → 可用性归回跟随 provider（默认页签 enabled:true + availIndependent:false；周末页签去掉 weekendAvailability
			 * 并记 availIndependent:false）；条目若既不独立时段、也没有保留的时段数据则删除（整行回跟随 provider），
			 * 否则保留（availIndependent:false），重新勾上即恢复。按页签选套：周末页签 → 写 weekendAvailability；默认页签 → 写 enabled。 */
			const onApiAvailIndependent = (provider, model, on) => {
				setApiSwitches((prev) => prev.map((sw) => {
					if (sw.provider !== provider) return sw;
					const apis = { ...(sw.apis || {}) };
					const cur = apis[model];
					if (on === true) {
						if (cur && cur.inherit === false) {
							// 已有覆盖（时段独立建的）：勾选态记 availIndependent:true（可用性由滑块接管），时段不动
							if (dayKind === "weekend") apis[model] = { ...cur, availIndependent: true, weekendAvailability: cur.weekendAvailability !== undefined ? cur.weekendAvailability : sw.enabled };
							else apis[model] = { ...cur, availIndependent: true };
							return { ...sw, apis };
						}
						const wkOn = sw.weekendEnabled === true;
						apis[model] = { model, inherit: false, enabled: sw.enabled, windowsInherited: true, disabledWindows: null, weekendEnabled: wkOn, weekendWindows: [], weekendAvailability: wkOn ? sw.enabled : undefined, weekendInherit: wkOn ? true : undefined, availIndependent: true };
						return { ...sw, apis };
					}
					// 取消独立可用性：可用性归回跟随服务商；时段仍独立、或有时段数据保留（含已取消勾选但保留的）→ 条目保留（availIndependent:false），否则删条目回全跟随
					if (!cur || cur.inherit !== false) return sw;
					const weekdayWindowsKept = cur.windowsInherited === false || (Array.isArray(cur.disabledWindows) && cur.disabledWindows.length > 0);
					const weekendWindowsKept = cur.weekendEnabled === true && (cur.weekendInherit === false || (Array.isArray(cur.weekendWindows) && cur.weekendWindows.length > 0));
					if (!weekdayWindowsKept && !weekendWindowsKept) { delete apis[model]; return { ...sw, apis }; }
					const { weekendAvailability, ...rest } = cur;
					if (dayKind === "weekend") apis[model] = { ...rest, availIndependent: false };
					else apis[model] = { ...rest, enabled: true, availIndependent: false };
					return { ...sw, apis };
				}));
				setDirty(true);
			};
			/** 「独立时段」勾选（1.0.13）：勾上 → 新建覆盖条目带 disabledWindows:[]（独立且暂无限制）→ 显示时间条；
			 * 取消 → 已配时段数据保留但不生效（windowsInherited:true / weekendInherit:true），重新勾上即恢复；
			 * 时段回跟随 provider。按页签选套：周末页签 → weekend.inherit / weekend.disabledWindows；
			 * 默认页签 → windowsInherited / disabledWindows。 */
			const onApiWindowsIndependent = (provider, model, on) => {
				setApiSwitches((prev) => prev.map((sw) => {
					if (sw.provider !== provider) return sw;
					const apis = { ...(sw.apis || {}) };
					const cur = apis[model];
					if (on === true) {
						const wkOn = sw.weekendEnabled === true;
						if (cur && cur.inherit === false) {
							if (dayKind === "weekend") apis[model] = { ...cur, weekendEnabled: true, weekendInherit: false, weekendWindows: Array.isArray(cur.weekendWindows) ? cur.weekendWindows : [] };
							else apis[model] = { ...cur, windowsInherited: false, disabledWindows: Array.isArray(cur.disabledWindows) ? cur.disabledWindows : [] };
							return { ...sw, apis };
						}
						apis[model] = { model, inherit: false, enabled: true, windowsInherited: dayKind !== "weekend" ? false : true, disabledWindows: dayKind === "weekend" ? null : [], weekendEnabled: wkOn, weekendWindows: [], weekendAvailability: undefined, weekendInherit: wkOn ? (dayKind === "weekend" ? false : true) : undefined, availIndependent: false };
						return { ...sw, apis };
					}
					if (!cur || cur.inherit !== false) return sw;
					// 取消「独立时段」→ 段数据保留（不生效），重新勾上恢复；时段回跟随 provider
					if (dayKind === "weekend") apis[model] = { ...cur, weekendInherit: true };
					else apis[model] = { ...cur, windowsInherited: true };
					return { ...sw, apis };
				}));
				setDirty(true);
			};
			/** API 级可用性写回（按页签选套，1.0.11）：周末页签 → 写该行 weekendAvailability；默认页签 → enabled。 */
			const onApiAvailability = (provider, model, value) => {
				if (dayKind === "weekend") setApiSwitches((prev) => prev.map((sw) => (sw.provider !== provider ? sw : (() => { const apis = { ...(sw.apis || {}) }; const cur = apis[model]; if (!cur || cur.inherit !== false) return sw; apis[model] = { ...cur, weekendAvailability: value }; return { ...sw, apis }; })())));
				else setApiSwitches((prev) => setApiOverrideEnabled(prev, provider, model, value));
				setDirty(true);
			};
			const onApiWindows = (provider, model, segments) => {
				setApiSwitches((prev) => setApiOverrideWindows(prev, provider, model, segments));
				setDisabledWindowCacheState((prev) => rememberWindowCacheList(prev, provider, model, Array.isArray(segments) ? segments : []));
				setDirty(true);
			};
			/** API 级写操作按页签选套（1.0.11）：weekend 页签且该行已启用周末→写 weekendWindows；否则写 disabledWindows。 */
			const apiWindowsOfRow = (cur) => (dayKind === "weekend" && cur?.weekendEnabled === true ? cur.weekendWindows : cur?.disabledWindows);
			const onApiSetWindows = (provider, model, segments) => {
				if (dayKind === "weekend") {
					const sw = apiSwitches.find((s) => s.provider === provider);
					const cur = sw?.apis?.[model];
					if (cur && cur.inherit === false && cur.weekendEnabled === true) { onApiWeekendWindows(provider, model, segments); return; }
				}
				onApiWindows(provider, model, segments);
			};
			const onApiAddSegment = (provider, model) => {
				const sw = apiSwitches.find((s) => s.provider === provider);
				const cur = sw?.apis?.[model];
				if (cur?.inherit !== false) return;
				const list = parseSegmentsLoose(apiWindowsOfRow(cur));
				const next = [...list, pickAddedSegment(list, disabledWindowCache, provider, model)];
				onApiSetWindows(provider, model, next);
			};
			const onApiRemoveSegment = (provider, model, index) => {
				const sw = apiSwitches.find((s) => s.provider === provider);
				const cur = sw?.apis?.[model];
				if (cur?.inherit !== false) return;
				onApiSetWindows(provider, model, parseSegmentsLoose(apiWindowsOfRow(cur)).filter((_, i) => i !== index));
			};
			const onApiSegmentBound = (provider, model, index, side, minute) => {
				const sw = apiSwitches.find((s) => s.provider === provider);
				const cur = sw?.apis?.[model];
				if (cur?.inherit !== false) return;
				onApiSetWindows(provider, model, setSegmentBound(parseSegmentsLoose(apiWindowsOfRow(cur)), index, side, minute));
			};
			/** API 行的段停用开关（同 onSegmentEnabled，作用在 inherit=false 条目上）。 */
			const onApiSegmentEnabled = (provider, model, index, enabled) => {
				const sw = apiSwitches.find((s) => s.provider === provider);
				const cur = sw?.apis?.[model];
				if (cur?.inherit !== false) return;
				onApiSetWindows(provider, model, setSegmentEnabled(parseSegmentsLoose(apiWindowsOfRow(cur)), index, enabled));
			};
			/** 折叠/展开（追加决定：取消勾选的 provider 默认折叠；用户手动切换记住）。 */
			const toggleExpanded = (provider) => {
				setExpandedOverrides((prev) => ({ ...prev, [provider]: !isProviderExpanded(apiSwitches, provider, prev) }));
			};
			/** 池页勾选（「打勾生效」；20:03 起行固定位置）：按 provider+model 定位、
 * 原位翻转 enabled——行位置零移动（常态经 expandPoolList 构建后所有组合都在数组，
 * 不再走追加路径）；不在池（防御）勾选 → 追加末尾，取消 → 原引用。 */
			const onTogglePool = (kind, provider, model, checked) => { setPools((prev) => setPoolEntryChecked(prev, kind, provider, model, checked)); setDirty(true); };
			/** 手柄键盘替代（▲▼ 已删）：返回同方向相邻数组行的下标（越界返回原下标）。
 * 平铺排序后全部数组行可拖。 */
			const nextPoolIndex = (kind, index, dir) => {
				const list = Array.isArray(pools?.[kind]) ? pools[kind] : [];
				const target = index + dir;
				return target >= 0 && target < list.length ? target : index;
			};
		/** Preset 映射：三选一变更／删除（纯函数产新表；标 dirty 以便保存时写回）。
 * 改回该行默认值＝撤销改动（键从表里移除，文件里不留）；只有登记表里已没有的旧键可删（在册预设的行不出删除按钮）。 */
			const onPresetKind = (name, kind) => {
				if (disabled) return;
				const defaultKind = presetCandidates?.meta?.[name]?.defaultKind ?? null;
				setPresetMap((prev) => setPresetMappingKind(prev, name, kind, defaultKind));
				setPresetDirty(true);
				setDirty(true);
			};
			const onRemovePreset = (name) => {
				if (disabled) return;
				setPresetMap((prev) => removePresetMapping(prev, name));
				setPresetDirty(true);
				setDirty(true);
			};

			/** HTML5 拖放：系统拖拽自带 dragstart 图像			/** HTML5 拖放：系统拖拽自带 dragstart 图像，行内状态仅做 UI 反馈（源行透明度 .5、
 * 落点行顶部高亮线）；落点执行 dropPoolEntry（arrayMove）。跨 kind 不承接（互不影响）。 */
			const onDragStart = (kind, index) => (event) => {
				if (disabled) return;
				try { event.dataTransfer.setData("text/plain", String(index)); event.dataTransfer.effectAllowed = "move"; } catch { /* 无 dataTransfer 环境仅走 state */ }
				setDragFrom({ kind, index });
			};
			const onDragOver = (kind, index) => (event) => {
				if (dragFrom == null || dragFrom.kind !== kind) return;
				event.preventDefault();
				try { event.dataTransfer.dropEffect = "move"; } catch { /* ignore */ }
				setDragOver((prev) => (prev != null && prev.kind === kind && prev.index === index ? prev : { kind, index }));
			};
			const onDrop = (kind, index) => (event) => {
				if (dragFrom == null || dragFrom.kind !== kind) return;
				event.preventDefault();
				setPools((prev) => dropPoolEntry(prev, dragFrom.kind, dragFrom.index, index));
				setDirty(true);
				setDragFrom(null);
				setDragOver(null);
			};
			const onDragEnd = () => { setDragFrom(null); setDragOver(null); };

			/** 总开关行（勾选可用 + 两个 time input）。 */
			const switchRow = (p) => {
				const provider = typeof p === "string" ? p : (p.provider ?? p.id);
				const sw = apiSwitches.find((s) => s.provider === provider);
				if (!sw) return null; // 理论不可达：expandSwitchList 已保证 providers 全量有行（防御）
				const enabled = sw.enabled === true;
				const blocked = sw.enabled === "blocked"; // 左档彻底禁用
				// 周末/平日双时段（1.0.11）：页面级页签 dayKind（全局 UI 态）；weekendEnabled 来自存储镜像。
				const weekendOn = sw.weekendEnabled === true;
				const segments = dayKind === "weekend" ? parseSegmentsLoose(sw.weekendWindows) : parseSegmentsLoose(sw.disabledWindows);
				const merged = activeSegmentsOf(segments); // 生效段画条；停用段由芯片开关表达
				const dragging = sliderDrag.current;
				/** 指针 → 分钟 → 改边界（pointerdown 与 capture 期间的 pointermove 共用）。 */
				const applyPointer = (event, index, side) => {
					const bar = event.currentTarget.parentElement;
					const rect = typeof bar?.getBoundingClientRect === "function" ? bar.getBoundingClientRect() : { left: 0, width: 0 };
					const maxMinute = side === "start" ? 1439 : 1440;
					(dayKind === "weekend" ? onWeekendSegmentBound : onSegmentBound)(provider, index, side, minuteFromPointer(event.clientX, rect.left, rect.width, maxMinute));
				};
				const sliderHandle = (index, side) => {
					const seg = segments[index];
					const value = seg[side];
					const time = formatMinute(value);
					const min = side === "start" ? 0 : 5;
					const max = side === "start" ? 1435 : 1440;
					const isDragging = dragging !== null && dragging.owner === provider && dragging.index === index && dragging.side === side;
					return jsx("span", {
						key: `slider:${index}:${side}`,
						role: "slider",
						tabIndex: 0,
						style: { ...MP.sliderHandle, ...(side === "start" ? MP.sliderHandleStart : MP.sliderHandleEnd), left: `${ratioOfMinute(value) * 100}%`, ...(isDragging ? MP.sliderHandleDrag : null) },
						title: t("seg.sliderTitle", { index: index + 1, side: side === "start" ? t("seg.side.start") : t("seg.side.end"), time }),
						"aria-label": t("seg.providerSliderAria", { provider, index: index + 1, side: side === "start" ? t("seg.side.start") : t("seg.side.end"), time }),
						"aria-valuemin": min,
						"aria-valuemax": max,
						"aria-valuenow": value,
						"aria-valuetext": time,
						"data-dsh-model-pool": "slider-handle",
						"data-provider": provider,
						"data-index": index,
						"data-side": side,
						onPointerDown: (event) => {
							if (disabled) return;
							event.preventDefault();
							sliderDrag.current = { owner: provider, index, side };
							try { event.currentTarget.setPointerCapture?.(event.pointerId); } catch { /* 无 capture 环境仅走 ref */ }
							applyPointer(event, index, side);
						},
						onPointerMove: (event) => {
							const d = sliderDrag.current;
							if (!d || d.owner !== provider || d.index !== index || d.side !== side) return;
							applyPointer(event, index, side);
						},
						onPointerUp: () => { sliderDrag.current = null; },
						onPointerCancel: () => { sliderDrag.current = null; },
						onKeyDown: (event) => {
							const step = event.shiftKey ? 60 : SEGMENT_STEP;
							let next = null;
							if (event.key === "ArrowLeft" || event.key === "ArrowDown") next = value - step;
							else if (event.key === "ArrowRight" || event.key === "ArrowUp") next = value + step;
							else if (event.key === "PageDown") next = value - 60;
							else if (event.key === "PageUp") next = value + 60;
							else if (event.key === "Home") next = min;
							else if (event.key === "End") next = max;
							if (next === null) return;
							event.preventDefault();
							(dayKind === "weekend" ? onWeekendSegmentBound : onSegmentBound)(provider, index, side, next);
						}
					});
				};
				/** 手输时刻输入框（受控；允许手动输入起止时刻，精度更高）：
 * value＝本地编辑态文本（输入中）否则取段数据 formatMinute（从数据算，不从滑块像素反推；滑块拖动时随之实时跟随）。
 * 写回时机：手输后时间条需跟随——输入框文本一旦构成**完整合法**时刻（HH:MM）
 * 即刻写回——与拖滑块同一数据源，时间条灰块与滑块把手当场跟随；输入到一半（"02:"、"2:0"）不写回。
 * onBlur 与 Enter 仍走 parseBoundInput 做最终校验与归一：合法且值有变才写回（幂等）；非法 → 清本地态
 * （恢复显示当前值）＋框下 role=alert 红字。无本地编辑（滑块路径改值、重复 blur）时直接返回。 */
				const boundInput = (index, side) => {
					const seg = segments[index];
					const other = side === "start" ? seg.end : seg.start;
					const key = `${provider}\u0000${index}\u0000${side}`;
					const draft = boundDrafts[key];
					const editing = typeof draft?.text === "string";
					const segKey = formatTimeSegment(seg);
					const note = !editing && draft?.errorKey && draft.at === segKey ? t(draft.errorKey) : null;
					/** 完整合法时刻 → 立即写回（值未变不重复写，避免无意义置脏/缓存刷新）。 */
					const writeBackIfComplete = (text) => {
						const result = parseBoundInput(text, side, other, t);
						if (!result.ok || result.minute === seg[side]) return;
						(dayKind === "weekend" ? onWeekendSegmentBound : onSegmentBound)(provider, index, side, result.minute);
					};
					const commit = () => {
						if (!editing) return;
						const result = parseBoundInput(draft.text, side, other, t);
						const next = { ...boundDrafts };
						delete next[key];
						setBoundDrafts(result.ok ? next : { ...next, [key]: { errorKey: result.errorKey, at: segKey } });
						if (result.ok && result.minute !== seg[side]) (dayKind === "weekend" ? onWeekendSegmentBound : onSegmentBound)(provider, index, side, result.minute);
					};
					return jsxs("span", {
						key: `bound-box:${index}:${side}`,
						style: MP.segBoundBox,
						"data-dsh-model-pool": "segment-bound-box",
						"data-provider": provider,
						"data-index": index,
						"data-side": side,
						children: [
							jsx("input", {
								key: `bound:${index}:${side}`,
								type: "text",
								value: editing ? draft.text : formatMinute(seg[side]),
								size: 5,
								inputMode: "text",
								autoComplete: "off",
								spellCheck: false,
								// aria-label 按既定字面 禁用段 N 起点/终点；provider 语境由同芯片滑块 aria
								// 与行首勾选框 <provider> 可用性 给出，行内 data-provider 属性供定位。
								"aria-label": t("seg.boundAria", { index: index + 1, side: side === "start" ? t("seg.side.start") : t("seg.side.end") }),
								"aria-invalid": note ? "true" : undefined,
								title: t("seg.boundTitle"),
								disabled: disabled,
								style: note ? { ...MP.segBoundInput, border: "1px solid #c0392b" } : MP.segBoundInput,
								"data-dsh-model-pool": "segment-bound",
								"data-provider": provider,
								"data-index": index,
								"data-side": side,
								onChange: (event) => {
									const text = event.target.value;
									setBoundDrafts((prev) => ({ ...prev, [key]: { text } }));
									if (event.nativeEvent?.isComposing) return; // IME 合成中不写回
									writeBackIfComplete(text);
								},
								onBlur: commit,
								onKeyDown: (event) => {
									if (event.key !== "Enter" || event.nativeEvent?.isComposing) return;
									event.preventDefault();
									commit();
								}
							}),
							note ? jsx("span", { role: "alert", style: MP.segBoundAlert, "data-dsh-model-pool": "segment-bound-alert", "data-provider": provider, "data-index": index, "data-side": side, children: note }) : null
						]
					});
				};
				/** API 行的手输输入框包装（segmentChip 复用 provider 级 boundInput 的本地草稿键格式：owner 前缀区分）。 */
				const boundInputFor = (segList, index, side, ownerLabel, chipProvider, chipModel) => {
					if (chipModel !== undefined) return apiBoundInput(index, side);
					return boundInput(index, side);
				};
				/** 段标签芯片（含停用开关）：[勾选] 禁用段 N [起] - [止] [×]。
 * 停用态＝绿底斜杠芯片＋「已停用」标签＋开关 aria-disabled；启用态＝灰底斜纹（原样）。
 * boundInputFn＝该行自己的手输输入框渲染函数（provider 级 boundInput / API 级 apiBoundInput，由调用方注入）。 */
				const segmentChip = ({ seg, index, ownerLabel, onToggle, onRemove, dataKey, provider, model, boundInputFn }, key) => {
					const segStopped = seg.enabled === false;
					return jsxs("span", {
						style: segStopped ? MP.segChipDisabled : MP.segChip,
						"data-dsh-model-pool": dataKey,
						"data-provider": provider,
						...(model !== undefined ? { "data-model": model } : {}),
						"data-index": index,
						"data-segment": formatTimeSegment(seg),
						"data-enabled": segStopped ? "false" : "true",
						"aria-disabled": segStopped ? "true" : undefined,
						children: [
							jsx("input", {
								type: "checkbox",
								checked: !segStopped,
								disabled: disabled,
								title: segStopped ? t("seg.toggleStopped") : t("seg.toggleActive"),
								"aria-label": t("seg.toggleAria", { owner: ownerLabel, index: index + 1 }),
								"aria-disabled": segStopped ? "true" : undefined,
								"data-dsh-model-pool": "segment-toggle",
								"data-provider": provider,
								...(model !== undefined ? { "data-model": model } : {}),
								"data-index": index,
								style: MP.segToggle,
								onChange: (event) => { onToggle(event.target.checked === true); }
							}),
							jsx("span", { style: segStopped ? { ...MP.segChipText, ...MP.segChipDisabledTag } : MP.segChipText, children: t("seg.chipLabel", { index: index + 1 }) }),
							segStopped ? jsx("span", { style: MP.segChipDisabledTag, "data-dsh-model-pool": "segment-disabled-tag", title: t("seg.stoppedTitle"), children: t("seg.stoppedTag") }) : null,
							segStopped ? null : boundInputFn(index, "start"),
							jsx("span", { style: MP.segChipText, "aria-hidden": "true", children: "-" }),
							segStopped ? jsx("span", { style: MP.segChipText, children: `${formatMinute(seg.start)}-${formatMinute(seg.end)}` }) : boundInputFn(index, "end"),
							jsx("button", { type: "button", style: MP.segChipX, disabled: disabled, title: t("seg.removeTitle"), "aria-label": t("seg.removeAria", { owner: ownerLabel, index: index + 1, range: formatTimeSegment(seg) }), "data-dsh-model-pool": dataKey === "segment-chip" ? "remove-segment" : "api-remove-segment", "data-provider": provider, ...(model !== undefined ? { "data-model": model } : {}), onClick: onRemove, children: "×" })
						]
					});
				};
			/** 三层堆叠（1.0.24 共享渲染）：时间条一行（条＋加段按钮）→ 刻度一行 → 段芯片全宽换行一行。
			 * provider 行与 API 行两个调用点共用同一函数，参数化差异（wrap 的 data 键、前置行、条/按钮/芯片节点），
			 * 防止两层结构再分叉——1.0.23 前 API 层曾把刻度/芯片塞进条行，与时间条争同一横排导致局促。 */
				const timeBarStack = ({ wrapKey, prelude, bar, addBtn, chips }) => jsxs("div", {
					style: MP.timeBarWrap,
					"data-dsh-model-pool": wrapKey,
					children: [
						prelude ?? null,
						jsxs("div", { style: MP.timeBarLine, children: [bar, addBtn] }),
						jsx("div", { style: MP.barTicks, "aria-hidden": "true", children: ["00", "06", "12", "18", "24"].map((label) => jsx("span", { key: `tick:${label}`, children: label })) }),
						chips ?? null
					]
				});
				const barLabel = t("time.providerAvailable", { provider, ranges: availableLabelOf(segments, t) });
				const expanded = isProviderExpanded(apiSwitches, provider, expandedOverrides);
				/** 该 provider 的 API 行：只列宿主清单内的模型（catalogEntryOf 判定；未在池也列）。开关表 sw.apis 只作台账，
				 * 不参与决定显隐——展示面与系统模型库一致（与池页 poolViewRows 同口径）。 */
				const apiRows = [];
				for (const m of Array.isArray(p?.models) ? p.models : []) {
					if (m && typeof m.id === "string" && m.id !== "" && catalogEntryOf(providers, provider, m.id)) apiRows.push({ model: m.id });
				}
				/** 总闸判定（provider 勾选＝总闸；provider 取消勾选 → 其下所有 API 全不可用）：
 * provider 未勾 → 该块内所有 API 行灰；API 独立设置只能 override 时段，不能 override provider 总闸。 */
				const apiRow = ({ model }) => {
					const a = sw?.apis?.[model];
					const hasOverride = !!(a && a.inherit === false); // 行存在覆盖（语义解耦：可用性 ⊥ 时段来源）
					const providerUsable = enabled === true; // provider 右档＝总闸放行；中/左档 → API 行可用性只读镜像（总闸不可 override）
					// 两个独立勾选（1.0.13）：可用性独立＝有覆盖条目且 availIndependent 非 false（旧数据无标记按旧语义＝独立）；
					// 时段独立＝按页签选套后的 windowsInherited 为 false
					const availIndependent = hasOverride && a.availIndependent !== false;
					// 可用性（前面的滑块，只管模型是否可用）：未独立＝镜像 provider 档位（只读）；独立＝自己的三档
					// 三态统一字符串口径：'on'|'off'|'blocked'
					const weekendAvailRaw = availIndependent ? (a.weekendAvailability !== undefined ? a.weekendAvailability : a.enabled) : undefined;
					const ownAvailability = dayKind === "weekend" && availIndependent && a.weekendEnabled === true
						? (weekendAvailRaw === "blocked" ? "blocked" : (weekendAvailRaw === true ? "on" : "off"))
						: availIndependent
						? (a.enabled === "blocked" ? "blocked" : (a.enabled === true ? "on" : "off"))
						: (sw.enabled === "blocked" ? "blocked" : (enabled ? "on" : "off"));
					// 时段来源（后面的开关，只管时段继承/独立）：显式 windowsInherited 标记优先；无覆盖、或标志 true、或旧态无标记且无字段 ＝ 继承 provider
					const windowsInherited = dayKind === "weekend" && hasOverride && a.weekendEnabled === true && typeof a.weekendInherit === "boolean"
						? a.weekendInherit
						: hasOverride
						? (typeof a.windowsInherited === "boolean" ? a.windowsInherited : (a.disabledWindows === undefined || a.disabledWindows === null))
						: true;
					// 周末/平日双时段（1.0.11）：API 级同构——按页签 dayKind 选套读写；weekendEnabled=false 时周末页签按「继承工作日」镜像（与 provider 同口径）。
					const apiWeekendOn = hasOverride && a.weekendEnabled === true;
				const windowsIndependent = hasOverride && windowsInherited === false;
					const ownSegments = windowsInherited ? [] : parseSegmentsLoose(dayKind === "weekend" ? (apiWeekendOn ? a.weekendWindows : a.disabledWindows) : a.disabledWindows); // 自己的段（编辑对象；停用段带标志）
					const apiOwner = `${provider}\u0000${model}`;
					// 时间条显示：继承态画 provider 段（镜像）；独立态只画自己的段（编辑对象）。
					// 判定层面 provider 总闸时段对独立行恒适用（apiSwitchVerdictOf 先挡）——条上不叠加 provider 灰块，
					// 以免 provider 段吞掉自段后 API 条对手输/拖动失去可视反馈（语义解耦保留原显示语义）。
					const barSegments = windowsInherited ? segments : ownSegments;
					const mergedApi = activeSegmentsOf(barSegments); // 生效段画条；停用段由芯片开关表达
					const apiDragging = sliderDrag.current;
					const apiApplyPointer = (event, index, side) => {
						const bar = event.currentTarget.parentElement;
						const rect = typeof bar?.getBoundingClientRect === "function" ? bar.getBoundingClientRect() : { left: 0, width: 0 };
						const maxMinute = side === "start" ? 1439 : 1440;
						onApiSegmentBound(provider, model, index, side, minuteFromPointer(event.clientX, rect.left, rect.width, maxMinute));
					};
					const apiSlider = (index, side) => {
						const seg = ownSegments[index];
						const value = seg[side];
						const time = formatMinute(value);
						const min = side === "start" ? 0 : 5;
						const max = side === "start" ? 1435 : 1440;
						const isDragging = apiDragging !== null && apiDragging.owner === apiOwner && apiDragging.index === index && apiDragging.side === side;
						const disabledNow = disabled;
						return jsx("span", {
							key: `slider:${index}:${side}`,
							role: "slider",
							tabIndex: 0,
							style: { ...MP.sliderHandle, ...(side === "start" ? MP.sliderHandleStart : MP.sliderHandleEnd), left: `${ratioOfMinute(value) * 100}%`, ...(isDragging ? MP.sliderHandleDrag : null) },
							title: t("seg.sliderTitle", { index: index + 1, side: side === "start" ? t("seg.side.start") : t("seg.side.end"), time }),
							"aria-label": t("seg.apiSliderAria", { name: `${provider} · ${model}`, index: index + 1, side: side === "start" ? t("seg.side.start") : t("seg.side.end"), time }),
							"aria-valuemin": min,
							"aria-valuemax": max,
							"aria-valuenow": value,
							"aria-valuetext": time,
							"data-dsh-model-pool": "api-slider-handle",
							"data-provider": provider,
							"data-model": model,
							"data-index": index,
							"data-side": side,
							onPointerDown: (event) => {
								if (disabledNow) return;
								event.preventDefault();
								sliderDrag.current = { owner: apiOwner, index, side };
								try { event.currentTarget.setPointerCapture?.(event.pointerId); } catch { /* 无 capture 环境仅走 ref */ }
								apiApplyPointer(event, index, side);
							},
							onPointerMove: (event) => {
								const d = sliderDrag.current;
								if (!d || d.owner !== apiOwner || d.index !== index || d.side !== side) return;
								apiApplyPointer(event, index, side);
							},
							onPointerUp: () => { sliderDrag.current = null; },
							onPointerCancel: () => { sliderDrag.current = null; },
							onKeyDown: (event) => {
								if (disabledNow) return;
								const step = event.shiftKey ? 60 : SEGMENT_STEP;
								let next = null;
								if (event.key === "ArrowLeft" || event.key === "ArrowDown") next = value - step;
								else if (event.key === "ArrowRight" || event.key === "ArrowUp") next = value + step;
								else if (event.key === "PageDown") next = value - 60;
								else if (event.key === "PageUp") next = value + 60;
								else if (event.key === "Home") next = min;
								else if (event.key === "End") next = max;
								if (next === null) return;
								event.preventDefault();
								onApiSegmentBound(provider, model, index, side, next);
							}
						});
					};
					const apiBoundInput = (index, side) => {
						const seg = ownSegments[index];
						const other = side === "start" ? seg.end : seg.start;
						const key = `${apiOwner}\u0000${index}\u0000${side}`;
						const draft = boundDrafts[key];
						const editing = typeof draft?.text === "string";
						const segKey = formatTimeSegment(seg);
						const note = !editing && draft?.errorKey && draft.at === segKey ? t(draft.errorKey) : null;
						const disabledNow = disabled;
						/** 完整合法时刻 → 立即写回（与 provider 级同口径）。 */
						const writeBackIfComplete = (text) => {
							const result = parseBoundInput(text, side, other, t);
							if (!result.ok || result.minute === seg[side]) return;
							onApiSegmentBound(provider, model, index, side, result.minute);
						};
						const commit = () => {
							if (!editing) return;
							const result = parseBoundInput(draft.text, side, other, t);
							const next = { ...boundDrafts };
							delete next[key];
							setBoundDrafts(result.ok ? next : { ...next, [key]: { errorKey: result.errorKey, at: segKey } });
							if (result.ok && result.minute !== seg[side]) onApiSegmentBound(provider, model, index, side, result.minute);
						};
						return jsxs("span", {
							key: `bound-box:${index}:${side}`,
							style: MP.segBoundBox,
							children: [
								jsx("input", {
									key: `bound:${index}:${side}`,
									type: "text",
									value: editing ? draft.text : formatMinute(seg[side]),
									size: 5,
									inputMode: "text",
									autoComplete: "off",
									spellCheck: false,
									"aria-label": t("seg.boundAria", { index: index + 1, side: side === "start" ? t("seg.side.start") : t("seg.side.end") }),
									"aria-invalid": note ? "true" : undefined,
									title: t("seg.boundTitle"),
									disabled: disabledNow,
									style: note ? { ...MP.segBoundInput, border: "1px solid #c0392b" } : MP.segBoundInput,
									"data-dsh-model-pool": "api-segment-bound",
									"data-provider": provider,
									"data-model": model,
									"data-index": index,
									"data-side": side,
									onChange: (event) => {
										const text = event.target.value;
										setBoundDrafts((prev) => ({ ...prev, [key]: { text } }));
										if (event.nativeEvent?.isComposing) return; // IME 合成中不写回
										writeBackIfComplete(text);
									},
									onBlur: commit,
									onKeyDown: (event) => {
										if (event.key !== "Enter" || event.nativeEvent?.isComposing) return;
										event.preventDefault();
										commit();
									}
								}),
								note ? jsx("span", { role: "alert", style: MP.segBoundAlert, children: note }) : null
							]
						});
					};
					const apiBarLabel = windowsIndependent
						? t("time.apiAvailable", { name: `${provider} · ${model}`, ranges: availableLabelOf(ownSegments, t) })
						: t("time.apiInherited", { name: `${provider} · ${model}`, ranges: availableLabelOf(segments, t) });
					/** API 时段编辑区（1.0.24）：勾选行＋三层堆叠（条行/刻度行/芯片全宽换行），与 provider 行共用 timeBarStack。
					 * 次级折叠：独立时段态给一枚折叠按钮（默认展开，与勾上即见条的现行为兼容）；折叠只藏条/刻度/芯片，勾选行保留。 */
					const apiSectionCollapsedNow = apiSectionCollapsed[apiOwner] === true;
					const apiWindowSourceRow = jsxs("div", { style: MP.windowSourceRow, "data-dsh-model-pool": "api-window-source-row", children: [
								// 两个独立勾选（1.0.13，正向语义，默认不勾）：
								// 「独立可用性」勾上 → 解锁前面的三档滑块（单独设这个模型的可用性）；
								// 「独立时段」勾上 → 显示自己的时间条（不勾不显示，跟随 provider 时段）。两者互不影响。
								jsx("label", { style: MP.indepLabel, children: [
									jsx("input", {
										type: "checkbox",
										checked: availIndependent,
										disabled: disabled,
										title: t("api.availIndepTitle"),
										"aria-label": t("api.availIndepAria", { name: `${provider} · ${model}` }),
										"data-dsh-model-pool": "api-avail-indep-checkbox",
										"data-provider": provider,
										"data-model": model,
										onChange: (event) => { onApiAvailIndependent(provider, model, event.target.checked === true); }
									}),
									jsx("span", { children: t("api.availIndep") })
								] }),
								jsx("label", { style: MP.indepLabel, children: [
									jsx("input", {
										type: "checkbox",
										checked: windowsIndependent,
										disabled: disabled,
										title: t("api.windowsIndepTitle"),
										"aria-label": t("api.windowsIndepAria", { name: `${provider} · ${model}` }),
										"data-dsh-model-pool": "api-windows-indep-checkbox",
										"data-provider": provider,
										"data-model": model,
										onChange: (event) => { onApiWindowsIndependent(provider, model, event.target.checked === true); }
									}),
									jsx("span", { children: t("api.windowsIndep") })
								] }),
								// 时段编辑区折叠按钮（仅独立时段态渲染）：纯 UI 态，不落盘
								!windowsIndependent ? null : jsx("button", {
									type: "button",
									style: MP.collapseBtn,
									title: apiSectionCollapsedNow ? t("api.sectionExpandTitle", { name: `${provider} · ${model}` }) : t("api.sectionCollapseTitle", { name: `${provider} · ${model}` }),
									"aria-expanded": apiSectionCollapsedNow ? "false" : "true",
									"aria-label": t("api.sectionToggleAria", { name: `${provider} · ${model}`, action: apiSectionCollapsedNow ? t("switch.actionExpand") : t("switch.actionCollapse") }),
									"data-dsh-model-pool": "api-windows-collapse",
									"data-provider": provider,
									"data-model": model,
									onClick: () => { setApiSectionCollapsed((prev) => ({ ...prev, [apiOwner]: !(prev?.[apiOwner] === true) })); },
									children: apiSectionCollapsedNow ? "▶" : "▼"
								})
							] });
					// 时间条区：仅「独立时段」勾上且未折叠时显示三层堆叠（不勾/折叠 → 只渲染勾选行）；
					// 刻度行与芯片容器由 timeBarStack 另起两行（不再与条同排）。
					const apiSectionNode = !windowsIndependent || apiSectionCollapsedNow
						? jsxs("div", { style: MP.timeBarWrap, "data-dsh-model-pool": "api-time-bar-wrap", children: [apiWindowSourceRow] })
						: timeBarStack({
									wrapKey: "api-time-bar-wrap",
									prelude: apiWindowSourceRow,
									bar: jsxs("div", {
										role: "img",
										"aria-label": apiBarLabel,
										style: MP.timeBar,
										"data-dsh-model-pool": "api-time-bar",
										"data-provider": provider,
										"data-model": model,
										"data-windows-inherit": windowsInherited ? "true" : "false",
										children: [
											...mergedApi.flatMap((s) => (s.start < s.end
												? [jsx("span", { key: `gray:${formatTimeSegment(s)}`, style: { ...MP.barDisabled, left: `${ratioOfMinute(s.start) * 100}%`, width: `${(ratioOfMinute(s.end) - ratioOfMinute(s.start)) * 100}%` }, "data-segment": formatTimeSegment(s) })]
												: [
													jsx("span", { key: `gray:${formatMinute(s.start)}-24:00`, style: { ...MP.barDisabled, left: `${ratioOfMinute(s.start) * 100}%`, right: 0 }, "data-segment": `${formatMinute(s.start)}-24:00` }),
													s.end > 0 ? jsx("span", { key: `gray:00:00-${formatMinute(s.end)}`, style: { ...MP.barDisabled, left: 0, width: `${ratioOfMinute(s.end) * 100}%` }, "data-segment": `00:00-${formatMinute(s.end)}` }) : null
												])),
											...(windowsInherited ? [] : ownSegments.flatMap((seg, index) => (seg.enabled === false ? [] : [apiSlider(index, "start"), apiSlider(index, "end")]))
											)
										]
									}),
									addBtn: jsx("button", { type: "button", style: MP.addSegBtn, disabled: disabled, title: t("seg.addTitle"), "aria-label": t("seg.addApiAria", { name: `${provider} · ${model}` }), "data-dsh-model-pool": "api-add-segment", "data-provider": provider, "data-model": model, onClick: () => { onApiAddSegment(provider, model); }, children: t("seg.addButton") }),
									chips: ownSegments.length > 0 ? jsxs("div", { style: MP.segChips, "data-dsh-model-pool": "api-segment-chips", children: ownSegments.map((seg, index) => segmentChip({
										seg, index, ownerLabel: `${provider} · ${model}`,
										onToggle: (nextEnabled) => { onApiSegmentEnabled(provider, model, index, nextEnabled); },
										onRemove: () => { onApiRemoveSegment(provider, model, index); },
										dataKey: "api-segment-chip", provider, model, boundInputFn: apiBoundInput,
									}, `api-chip:${index}`)) }) : null
						});
					return jsxs("div", {
						style: MP.apiRow,
						"data-dsh-model-pool": "api-row",
						"data-provider": provider,
						"data-model": model,
						"data-windows-inherit": windowsIndependent ? "false" : "true",
						"data-avail-indep": availIndependent ? "true" : "false",
						key: `api:${model}`,
						children: [
							// 红绿灯（行首圆点）：红=最近 error、绿=最近 success、灰=无记录（未知）；只读观测
							apiStatusDot(apiStatus, provider, model, t),
							// 可用性三档滑块（前面的滑块：只决定模型是否可用；无覆盖＝镜像 provider 档位只读（总闸在上一行改），
							// 有覆盖＝独立三档可编辑；与时段来源完全脱钩， ；三档形态）
							availabilitySlider({
								value: (availIndependent ? ownAvailability : (sw.enabled === "blocked" ? "blocked" : (enabled ? "on" : "off"))) === "on" ? true : ((availIndependent ? ownAvailability : (sw.enabled === "blocked" ? "blocked" : (enabled ? "on" : "off"))) === "blocked" ? "blocked" : false), // 未独立 → 镜像 provider 档位；独立 → 按页签选套
								provider, model,
								readOnly: !availIndependent, // 未勾「独立可用性」→ 只读镜像 provider 档位；勾上 → 可编辑——总闸（含左档）在上一行改
								disabled,
								onChange: (value) => { onApiAvailability(provider, model, value); },
								ownerLabel: `${provider} · ${model}`,
								style: (hasOverride && ownAvailability !== "on") ? { opacity: 0.75 } : undefined, t,
							}),
							jsx("span", { style: { ...MP.apiModelName, opacity: (!providerUsable || (hasOverride && ownAvailability !== "on") ? 0.45 : undefined) }, title: `${provider} · ${model}`, children: [model] }),
							apiSectionNode
						]
					});
				};
				return jsxs("div", {
					"data-dsh-model-pool": "switch-block",
					"data-provider": provider,
					key: provider,
					children: [
						jsxs("div", {
							style: blocked ? MP.switchRowBlocked : (enabled ? MP.switchRowOn : MP.switchRowOff), // 三档灰显：左 0.32 ＜ 中 0.45 ＜ 右不灰
							"data-dsh-model-pool": "switch-row",
							"data-provider": provider,
								"data-expanded": expanded ? "true" : "false",
							children: [
								jsx("button", {
									type: "button",
									style: MP.collapseBtn,
									title: expanded ? t("switch.collapseTitle", { provider }) : t("switch.expandTitle", { provider, count: apiRows.length }),
									"aria-expanded": expanded ? "true" : "false",
									"aria-controls": `api-list-${provider}`,
									"aria-label": t("switch.collapseAria", { provider, action: expanded ? t("switch.actionCollapse") : t("switch.actionExpand") }),
									"data-dsh-model-pool": "switch-collapse",
									"data-provider": provider,
									onClick: () => { toggleExpanded(provider); },
									children: `${expanded ? "▼" : "▶"}`
								}),
								// 三档可用性滑块（取代布尔勾选）：× 彻底禁用（含手选）／空 不可用（手选可 override）／✓ 可用；
								// 点击刻度即切档、拖把手同效、键盘 ←/→/Home/End；aria 直落容器（aria-label 含 provider 名，便于读屏）。
								availabilitySlider({
									value: (dayKind === "weekend" ? (sw.weekendAvailability !== undefined ? sw.weekendAvailability : (blocked ? "blocked" : enabled)) : (blocked ? "blocked" : enabled)),
									provider,
									readOnly: false,
									disabled,
									onChange: (value) => { onAvailability(provider, value); }, t,
									ownerLabel: provider,
								}),
								jsx("span", { style: MP.switchName, title: provider, children: [provider] }),
							// 页面级页签（平日/周末）在卡片头；行内不再放 chip。时间条按 dayKind 选套；
							// 三层堆叠走共享渲染 timeBarStack（1.0.24）：条行 → 刻度行 → 芯片全宽换行。
							timeBarStack({
								wrapKey: "time-bar-wrap",
								bar: jsxs("div", {
									role: "img",
									"aria-label": barLabel,
									style: MP.timeBar,
									"data-dsh-model-pool": "time-bar",
									"data-day-kind": weekendOn ? dayKind : "weekday",
									children: [
										...merged.flatMap((seg) => (seg.start < seg.end
											? [jsx("span", { key: `gray:${formatTimeSegment(seg)}`, style: { ...MP.barDisabled, left: `${ratioOfMinute(seg.start) * 100}%`, width: `${(ratioOfMinute(seg.end) - ratioOfMinute(seg.start)) * 100}%` }, "data-segment": formatTimeSegment(seg) })]
											: [
												jsx("span", { key: `gray:${formatMinute(seg.start)}-24:00`, style: { ...MP.barDisabled, left: `${ratioOfMinute(seg.start) * 100}%`, right: 0 }, "data-segment": `${formatMinute(seg.start)}-24:00` }),
												seg.end > 0 ? jsx("span", { key: `gray:00:00-${formatMinute(seg.end)}`, style: { ...MP.barDisabled, left: 0, width: `${ratioOfMinute(seg.end) * 100}%` }, "data-segment": `00:00-${formatMinute(seg.end)}` }) : null
											])),
										...segments.flatMap((seg, index) => (seg.enabled === false ? [] : [sliderHandle(index, "start"), sliderHandle(index, "end")]))
									]
								}),
								addBtn: jsx("button", { type: "button", style: MP.addSegBtn, disabled: disabled, title: t("seg.addTitle"), "aria-label": t("seg.addAria", { provider }), "data-dsh-model-pool": "add-segment", "data-day-kind": weekendOn ? dayKind : "weekday", onClick: () => { (dayKind === "weekend" ? onWeekendAddSegment : onAddSegment)(provider); }, children: t("seg.addButton") }),
								chips: segments.length === 0 ? null : jsxs("div", { style: MP.segChips, "data-dsh-model-pool": "segment-chips", children: segments.map((seg, index) => segmentChip({
									seg, index, ownerLabel: provider,
									onToggle: (nextEnabled) => { (dayKind === "weekend" ? onWeekendSegmentEnabledToggle : onSegmentEnabled)(provider, index, nextEnabled); },
									onRemove: () => { (dayKind === "weekend" ? onWeekendRemoveSegment : onRemoveSegment)(provider, index); },
									dataKey: "segment-chip", provider, boundInputFn: boundInput,
								}, `chip:${index}`)) })
							})
							]
						}),
						expanded ? jsx("div", { id: `api-list-${provider}`, style: MP.apiList, "data-dsh-model-pool": "api-list", "data-provider": provider, children: apiRows.map((r) => apiRow(r)) }) : null
					]
				});
			};

			/** 任务池行（20:03 固定位置；22:38 起平铺：全局池不按 provider 聚类分块，以便给 API 排顺序）：
 * [⋮⋮ 手柄] [勾选] [provider · model] [状态徽标]。数组内全部行可拖（含未勾选——固定位置：
 * 勾选/取消只翻 enabled 不移动行）；未勾选项不再固定灰显在下方按名称排序且不可拖；
 * ▲▼ 与 × 已删。整行保持 HTML5 draggable。 */
			const poolRow = (kind, row) => {
				const { provider, model, poolIndex: index, checked, noModel, stale } = row;
				const state = apiSwitchState(apiSwitches, provider);
				/** 亮/灰口径：池页勾选 ∧ 总开关当前可用，两者都满足才算可用；否则整行变灰。 */
				const lit = checked && state === "on";
				const badgeState = checked ? state : "pool-unchecked";
				const badgeStyle = { ...MP.badge, ...switchBadgeColor(badgeState) };
				const name = noModel ? `${provider} · ${t("common.noModel")}` : `${provider} · ${model}`;
				/** stale（模型已下架/provider 不在清单，反馈项）：保留展示但禁勾禁拖——杜绝把已删模型
 * 重新勾回池并写回宿主真源。 */
				const draggable = !disabled && !noModel && !stale && index >= 0;
				const draggingThis = draggable && dragFrom != null && dragFrom.kind === kind && dragFrom.index === index;
				const dropOnThis = draggable && dragOver != null && dragOver.kind === kind && dragOver.index === index && !draggingThis;
				const rowStyle = {
					...MP.poolRow,
					...(lit ? null : { opacity: 0.5 }),
					...(draggingThis ? { opacity: 0.4 } : null),
					...(dropOnThis ? { boxShadow: "inset 0 2px 0 0 rgba(39,174,96,0.95)", backgroundColor: "rgba(39,174,96,0.06)" } : null),
				};
				const rowProps = draggable
					? {
						draggable: true,
						onDragStart: onDragStart(kind, index),
						onDragOver: onDragOver(kind, index),
						onDrop: onDrop(kind, index),
						onDragEnd,
						...(draggingThis ? { "data-dragging": "true" } : null),
						...(dropOnThis ? { "data-drop-target": "true" } : null),
					}
					: { "data-draggable": "false" };
				const handleLabel = t("pool.dragHandle", { name: `${provider} · ${model}` });
				return jsxs("div", {
					...rowProps,
					style: rowStyle,
					"data-dsh-model-pool": "pool-row",
					"data-kind": kind,
					"data-provider": provider,
					"data-model": model,
					"data-index": index,
					"data-checked": checked ? "true" : "false",
					"data-stale": stale ? "true" : undefined,
					key: `${kind}:${provider}:${model}`,
					children: [
						// 红绿灯（行首圆点）：红=最近 error、绿=最近 success、灰=无记录（未知）；只读观测
						apiStatusDot(apiStatus, provider, model, t),
						draggable
							? jsx("span", {
								role: "button",
								tabIndex: 0,
								style: grabbed && grabbed.kind === kind && grabbed.index === index ? { ...MP.handle, ...MP.handleGrabbed } : MP.handle,
								title: grabbed && grabbed.kind === kind && grabbed.index === index
									? t("pool.handleGrabbedTitle")
									: t("pool.handleTitle"),
								"aria-label": handleLabel,
								"aria-pressed": grabbed && grabbed.kind === kind && grabbed.index === index ? "true" : "false",
								"data-dsh-model-pool": "drag-handle",
								onMouseDown: () => { /* 不做别的：整行 draggable，手柄只是可见示意 */ },
								onKeyDown: (event) => {
									const isGrabbed = grabbed !== null && grabbed.kind === kind && grabbed.index === index;
									if (event.key === "Enter" || event.key === " " || (isGrabbed && event.key === "Escape")) {
										event.preventDefault();
										setGrabbed(isGrabbed || event.key === "Escape" ? null : { kind, index });
										return;
									}
									if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
									if (!isGrabbed && !event.altKey) return;
									event.preventDefault();
									const dir = event.key === "ArrowUp" ? -1 : +1;
									const target = nextPoolIndex(kind, index, dir);
									if (target === index) return;
									setPools((prev) => dropPoolEntry(prev, kind, index, target));
									setDirty(true);
									if (isGrabbed) setGrabbed({ kind, index: target });
								},
								children: "⋮⋮"
							})
							: jsx("span", { style: MP.handleOff, "aria-hidden": "true", "data-dsh-model-pool": "drag-handle-off", children: "⋮⋮" }),
						// 原生 checkbox（同总开关页口径：aria-label 直落 input）
						jsx("input", {
							type: "checkbox",
							checked,
							disabled: disabled || noModel || stale,
							title: stale
								? t("pool.checkboxStaleTitle", { name: `${provider} · ${model}` })
								: noModel
									? t("pool.checkboxNoModelTitle", { provider })
									: checked ? t("pool.checkedTitle", { pool: poolLabelOf(kind, t) }) : t("pool.uncheckedTitle", { pool: poolLabelOf(kind, t) }),
							"aria-label": t("pool.checkboxAria", { name: `${provider} · ${noModel ? t("common.noModel") : model}`, pool: poolLabelOf(kind, t) }),
							"data-dsh-model-pool": "pool-checkbox",
							onChange: (event) => { onTogglePool(kind, provider, model, event.target.checked === true); }
						}),
						jsx("span", { style: MP.poolName, title: name, children: [name, stale ? jsx("span", { style: MP.staleTag, children: t("pool.modelDelisted") }) : null] }),
						jsx("span", { style: badgeStyle, title: checked ? t("pool.badgeTitle", { verdict: switchBadgeText(state, t) }) : t("pool.badgeUncheckedTitle"), children: switchBadgeText(badgeState, t) })
					]
				});
			};

		/** Preset 映射行（preset 名＋三选一 radiogroup＋仅旧键出删除）。primitives 无 Select（宿主 62 个 UI 插件用法里
 * 未见 primitives.Select），按宿主惯例回落为三个带 aria 的按钮（role=radio＋aria-checked），视觉沿用池行。
 * row＝presetMapRows 的一行：kind＝最终生效类型（用户改过用用户值，否则服务端现算默认）；broken 非空＝该预设
 * 挂载失败，名字后标「（不可用）」照列；removable=false（在册预设）不出删除按钮。 */
			const presetMapRow = (row) => {
				const name = row.id;
				const shown = presetCandidateLabel(name, presetCandidates, t);
				return jsxs("div", {
					style: MP.poolRow,
					"data-dsh-model-pool": "preset-row",
					"data-preset": name,
					"data-kind": row.kind,
					"data-source": row.source,
					"data-removable": row.removable ? "true" : "false",
					key: name,
					children: [
						jsx("span", { style: MP.poolName, title: row.broken ? `${t("preset.brokenTitle")}：${row.broken}` : name, children: shown }),
						jsxs("div", { role: "radiogroup", "aria-label": t("preset.groupAria", { name }), style: MP.kindGroup, "data-dsh-model-pool": "preset-kind-group", children: POOL_KINDS.map((k, i) => jsx("button", {
							type: "button",
							role: "radio",
							"aria-checked": row.kind === k,
							"aria-label": `${name} ${kindLabelOf(k, t)}`,
							style: { ...(row.kind === k ? MP.kindBtnOn : MP.kindBtn), ...(i > 0 ? MP.kindBtnDivider : null) },
							title: `${name} → ${poolLabelOf(k, t)}`,
							disabled: disabled,
							"data-kind": k,
							onClick: () => onPresetKind(name, k),
							children: kindLabelOf(k, t)
						})) }),
						row.removable
							? jsx("button", { type: "button", style: MP.delBtn, title: t("preset.staleTitle"), "aria-label": t("preset.removeAria", { name }), disabled: disabled, onClick: () => onRemovePreset(name), children: "×" })
							: null
					]
				});
			};
			/** 映射页行集：登记表全部在册预设 ∪ 用户文件已有键，按 agent 名码点序（presetMapRows；不改编辑态键序，保存仍按插入序写回）。 */
			const presetRows = presetMapRows(presetMap, presetCandidates);
			/** 总开关页服务商块：只列宿主清单内的 provider（catalogEntryOf 判定），按清单原序；页头「共 N 个 provider」即此长度。
			 * 开关表 apiSwitches 只作台账（编辑与写回），不参与决定显隐——展示面与系统模型库一致。 */
			const switchRows = (Array.isArray(providers) ? providers : []).filter((p) => p && typeof p.id === "string" && p.id !== "" && catalogEntryOf(providers, p.id));

			/** 选项卡栏（role=tablist）：左右方向键循环切换；未保存的改动留在弹层状态里，切页不丢。 */
			const tabBar = jsx("div", {
				role: "tablist",
				"aria-label": t("tablist.aria"),
				style: S.tabBar,
				"data-dsh-model-pool": "tablist",
				children: TAB_ITEMS.map((id) => jsx("button", {
					key: id,
					type: "button",
					role: "tab",
					id: `mp-tab-${id}`,
					"aria-selected": activeTab === id,
					"aria-controls": `mp-panel-${id}`,
					tabIndex: activeTab === id ? 0 : -1,
					style: activeTab === id ? S.tabOn : S.tab,
					"data-dsh-model-pool": "tab",
					"data-tab": id,
					onClick: () => { setActiveTab(id); },
					onKeyDown: (event) => {
						if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
						event.preventDefault();
						const order = TAB_ITEMS;
						const at = order.indexOf(activeTab);
						const next = event.key === "ArrowRight" ? (at + 1) % order.length : (at - 1 + order.length) % order.length;
						setActiveTab(order[next]);
						// 无障碍：方向键切换后焦点跟随到新选项卡（否则焦点滞留在 tabIndex=-1 的旧按钮，再按 Tab 跳回文档顶）
						const target = event.currentTarget.parentElement?.querySelector(`[data-tab="${order[next]}"]`);
						if (target && typeof target.focus === "function") target.focus();
					},
					children: tabLabelOf(id, t)
				}))
			});
			/** 选中对话+席位后的会话池允许集：null＝不限制；Set＝仅这些键允许（空 Set＝该列显式全禁）。
 * 口径与服务端 pool.resolveEffectiveApis 一致：未单独启用 team/task 配置时回落 main 列；
 * useSystem=true（使用系统默认）→ 不限制。
 * 粒度改 API：集合元素＝行值原样（provider::model 新键或旧裸 provider）。 */
			const previewAllowSetOf = () => {
				if (previewSessionId === "") return null;
				const row = sessionPools.find((s) => s && s.sessionId === previewSessionId);
				if (!row || row.useSystem === true) return null;
				// 继承链：任务席默认继承团队席，团队席默认继承主对话。
				const col = previewSeat === "team" ? (row.configureTeam === true ? "team" : "main")
					: previewSeat === "task" ? (row.configureTask === true ? "task" : row.configureTeam === true ? "team" : "main")
					: "main";
				const set = new Set();
				for (const api of Array.isArray(row.apis) ? row.apis : []) {
					const v = api?.[col];
					if (typeof v === "string" && v !== "") set.add(v);
				}
				return set;
			};
			/** 生效预览（只读）：全局池(按序) ∩ 池页勾选 ∩ 总开关 ∩ 会话池列（选定对话与席位时）。 */
			const previewPanel = jsxs("div", { style: S.tabPanel, "data-dsh-model-pool": "preview-panel", children: [
				jsx("div", { style: S.hint, "data-dsh-model-pool": "preview-hint", children: t("preview.hint") }),
				jsxs("div", { style: MP.addRow, "data-dsh-model-pool": "preview-select", children: [
					jsx("span", { style: S.hint, children: t("preview.chatLabel") }),
					jsx("select", {
						style: MP.select,
						value: previewSessionId,
						onChange: (event) => { setPreviewSessionId(event.target.value); },
						title: t("preview.chatTitle"),
						"aria-label": t("preview.chatAria"),
						"data-dsh-model-pool": "preview-session",
						children: [
							jsx("option", { value: "", children: t("preview.noChat", { count: sessionPools.length }) }),
							...sessionPools.map((s) => jsx("option", { key: s.sessionId, value: s.sessionId, children: `${String(s.sessionId).slice(0, 8)}…${String(s.sessionId).slice(-4)}` }))
						]
					}),
					jsx("select", {
						style: MP.select,
						value: previewSeat,
						onChange: (event) => { setPreviewSeat(event.target.value); },
						title: t("preview.seatTitle"),
						"aria-label": t("preview.seatAria"),
						"data-dsh-model-pool": "preview-seat",
						children: [
							jsx("option", { value: "main", children: t("seat.main") }),
							jsx("option", { value: "team", children: t("seat.team") }),
							jsx("option", { value: "task", children: t("seat.task") })
						]
					})
				] }),
				...POOL_KINDS.map((kind) => {
					const list = Array.isArray(pools?.[kind]) ? pools[kind] : [];
					// 只统计池内已启用条目（enabled !== false），与服务端 planCandidates 只认存储条目的口径一致；
					// expandPoolList 尾部补齐的未入池组合（enabled:false）不进入可用列表也不计入分母。
					const activeEntries = list.filter((entry) => entry.enabled !== false);
					// 生效预览过滤：按 API 级判定（provider 总闸 ∩ API 级覆盖，与服务端
					// apiSwitchVerdictOf 同口径）——只按 provider 级过滤时，API 级左档会被误列可用。
					const baseUsable = activeEntries.filter((entry) => apiSwitchStateForEntry(apiSwitches, entry) === "on");
					// 开关排除行（左档模型在生效预览页显示不可用）：可用清单语义不变（preview-row 仍是最终队列），
					// 但被总开关排除的行以灰显＋徽标补在清单尾部——让 可用 X / 共 N 的差值可见原因（彻底禁用/已关闭/非时段）。
					const excludedRows = activeEntries.filter((entry) => apiSwitchStateForEntry(apiSwitches, entry) !== "on");
					const allow = previewAllowSetOf();
					// 会话池命中＝provider::model 精确 ∨ 旧裸 provider（sessionPoolAllows，与服务端同口径）
					const usable = allow === null ? baseUsable : baseUsable.filter((entry) => sessionPoolAllows(allow, entry.provider, entry.model));
					const countText = allow === null
						? t("preview.count", { usable: usable.length, total: activeEntries.length })
						: t("preview.countFiltered", { base: baseUsable.length, usable: usable.length });
					return jsxs("div", { key: kind, style: S.card, "data-dsh-model-pool": "preview-card", "data-kind": kind, children: [
						jsxs("div", { style: MP.sectionHead, children: [
							jsx("h3", { style: MP.sectionTitle, children: poolLabelOf(kind, t) }),
							jsx("span", { style: S.hint, "data-dsh-model-pool": "preview-count", children: countText })
						] }),
						usable.length === 0
							? jsx("div", { style: { ...S.hint, color: "#c0392b" }, role: "alert", "data-dsh-model-pool": "preview-empty", children: allow === null ? t("preview.emptyGlobal") : t("preview.emptyChat") })
							: null,
						...usable.map((entry, index) => jsxs("div", { key: `${kind}:${index}:${entry.provider}:${entry.model}`, style: MP.poolRow, "data-dsh-model-pool": "preview-row", children: [
							jsx("span", { style: { ...S.hint, minWidth: "22px" }, children: `#${index + 1}` }),
							jsx("span", { style: MP.poolName, title: `${entry.provider} · ${entry.model}`, children: `${entry.provider} · ${entry.model}` })
						] })),
						...(allow === null ? excludedRows.map((entry) => {
							const state = apiSwitchStateForEntry(apiSwitches, entry); // 徽标同样按 API 级判定（API 级左档→彻底禁用）
							return jsxs("div", { key: `ex:${kind}:${entry.provider}:${entry.model}`, style: { ...MP.poolRow, opacity: 0.5 }, "data-dsh-model-pool": "preview-row-excluded", "data-provider": entry.provider, "data-model": entry.model, children: [
								jsx("span", { style: { ...S.hint, minWidth: "22px" }, children: "–" }),
								jsx("span", { style: MP.poolName, title: `${entry.provider} · ${entry.model}`, children: `${entry.provider} · ${entry.model}` }),
								jsx("span", { style: { ...MP.badge, ...switchBadgeColor(state) }, title: t("pool.badgeTitle", { verdict: switchBadgeText(state, t) }), children: switchBadgeText(state, t) })
							] });
						}) : [])
					] });
				})
			] });

			const title = t("settings.title");
			const dialog = jsxs("div", {
				style: S.mask,
				"data-dsh-model-pool": "mask",
				onClick: (event) => { if (event.target === event.currentTarget) close(); },
				children: jsxs("div", {
					ref: dialogRef,
					style: S.panel,
					role: "dialog",
					"aria-modal": "true",
					"aria-label": title,
					"data-dsh-model-pool": "dialog",
					children: [
						jsxs("div", { style: S.header, children: [
							jsx("h2", { style: S.title, children: title }),
							/** 停用插件开关：标题右侧、关闭按钮左侧；切 killswitch.set 即时生效。 */
							jsxs("label", { style: MP.killToggle, "data-dsh-model-pool": "killswitch-toggle", children: [
								jsx("input", {
									type: "checkbox",
									checked: killDisabled === true,
									disabled: killBusy === true,
									onChange: onToggleKillswitch,
									title: t("kill.checkboxTitle"),
									"aria-label": t("kill.label"),
									"data-dsh-model-pool": "killswitch-checkbox"
								}),
								jsx("span", { children: t("kill.label") })
							] }),
							jsx("button", { type: "button", style: S.close, "aria-label": t("common.close"), onClick: close, children: "×" })
						] }),
						jsxs("div", { style: S.body, children: [
							/** 停用横幅（停用不影响 UI，面板照常可操作，仅提示配置暂不生效）。 */
							killDisabled === true
								? jsx("div", { style: MP.killBanner, role: "alert", "data-dsh-model-pool": "killswitch-banner", children: t("kill.banner") })
								: null,
							jsx("div", { style: S.subtitle, children: t("settings.subtitle") }),
							/** 静默重试提示（默认开启）：选项卡栏上方工具条，所有页可见；切换即保存
 * （modelPool.silentNotices.set 单键写），说明句交代缺省态与取消后的行为。 */
							jsxs("div", { style: MP.silentRow, "data-dsh-model-pool": "silent-toggle", children: [
								jsxs("label", { style: MP.silentToggle, children: [
									jsx("input", {
										type: "checkbox",
										checked: silentNotices === true,
										disabled: silentBusy === true || loading === true,
										onChange: onToggleSilentNotices,
										title: t("silent.checkboxTitle"),
										"aria-label": t("silent.label"),
										"data-dsh-model-pool": "silent-checkbox"
									}),
									jsx("span", { children: t("silent.label") })
								] }),
								jsx("span", { style: S.hint, "data-dsh-model-pool": "silent-hint", children: t("silent.hint") })
							] }),
							tabBar,
							jsx("div", {
								role: "tabpanel",
								id: `mp-panel-${activeTab}`,
								"aria-labelledby": `mp-tab-${activeTab}`,
								style: S.tabPanel,
								"data-dsh-model-pool": "tabpanel",
								"data-tab": activeTab,
								children: [
							syncHintKey && (activeTab === "normal" || activeTab === "preview") ? jsx("div", { style: S.hint, "data-dsh-model-pool": "sync-hint", children: t(syncHintKey) }) : null,
							toast ? jsx("div", { style: S.toast, role: "status", "data-dsh-model-pool": "toast", children: msgsText(t, toast) }) : null,
							error ? jsx("div", { style: S.error, role: "alert", children: msgsText(t, error) }) : null,
							activeTab === "switches" ? jsxs("div", { style: S.card, "data-dsh-model-pool": "switches", children: [
								jsxs("div", { style: MP.sectionHead, children: [
									jsx("h3", { style: MP.sectionTitle, children: t("switch.title") }),
									jsx("span", { style: S.hint, children: t("switch.count", { count: switchRows.length }) })
								] }),
								// 页级「启用周末配置」+「默认配置 / 周末配置」页签（1.0.11），同一行，无说明文字。
								// 未勾选只有默认配置；勾上即把所有行默认配置复制为周末初值并显示两页签；取消则回到只有默认配置。
								jsxs("div", { style: { display: "flex", gap: "14px", alignItems: "center" }, "data-dsh-model-pool": "day-page-head", children: [
									jsx("label", { style: { display: "inline-flex", alignItems: "center", gap: "6px", cursor: disabled ? "default" : "pointer", fontSize: "12px" }, children: [
										jsx("input", {
											type: "checkbox",
											checked: weekendAllOn,
											disabled: disabled,
											"data-dsh-model-pool": "weekend-enabled-checkbox",
											onChange: (event) => { setWeekendForAll(event.target.checked === true); if (event.target.checked !== true) setDayTab("weekday"); },
										}),
										jsx("span", { children: t("seg.weekendEnableLabel") }),
									]}),
									weekendAllOn ? jsxs("div", { style: { display: "inline-flex", border: "1px solid #8a8a8a", borderRadius: "6px", overflow: "hidden" }, "data-dsh-model-pool": "day-page-tabs", role: "tablist", "aria-label": t("seg.dayTabsAria"), children: [
										jsx("button", { type: "button", role: "tab", "aria-selected": dayKind === "weekday" ? "true" : "false", style: { ...MP.dayTabBtn, ...(dayKind === "weekday" ? MP.dayTabBtnActive : null) }, "data-day-kind": "weekday", "data-active": dayKind === "weekday" ? "true" : "false", onClick: () => { switchDayTab("weekday"); }, children: t("seg.defaultTab") }),
										jsx("button", { type: "button", role: "tab", "aria-selected": dayKind === "weekend" ? "true" : "false", style: { ...MP.dayTabBtn, ...(dayKind === "weekend" ? MP.dayTabBtnActive : null) }, "data-day-kind": "weekend", "data-active": dayKind === "weekend" ? "true" : "false", onClick: () => { switchDayTab("weekend"); }, children: t("seg.weekendTab") }),
									] }) : null,
								] }),
								jsx("div", { style: S.hint, "data-dsh-model-pool": "switch-hint", children: t("switch.hint") }),
								loading === true
									? jsx("div", { style: S.loading, children: t("common.loading") })
									: null,
								loading !== true && switchRows.length === 0
									? jsx("div", { style: S.hint, "data-dsh-model-pool": "switch-empty", children: t("switch.empty") })
									: null,
								...switchRows.map(switchRow)
							] }) : null,
							POOL_KINDS.includes(activeTab) ? jsxs("div", { style: S.card, "data-dsh-model-pool": "pools", children: [
								jsx("h3", { style: MP.sectionTitle, children: t("pool.sectionTitle", { pool: poolLabelOf(activeTab, t) }) }),
								...POOL_KINDS.filter((kind) => kind === activeTab).map((kind) => {
									const rows = poolViewRows(pools, kind, providers);
									const checkedCount = rows.filter((r) => r.checked).length;
									return jsxs("div", { key: kind, style: { display: "flex", flexDirection: "column", gap: "2px", marginTop: "6px" }, "data-dsh-model-pool": "pool-section", "data-kind": kind, children: [
									jsx("div", { style: { fontSize: "12px", opacity: 0.75, marginBottom: "2px" }, "data-dsh-model-pool": "pool-count", children: rows.length === 0 ? t("pool.countEmpty") : t("pool.count", { checked: checkedCount, total: rows.length }) }),
									rows.length === 0
										? jsx("div", { style: S.hint, "data-dsh-model-pool": "pool-empty", children: t("switch.empty") })
										: null,
									...rows.map((row) => poolRow(kind, row))
									] });
								})
							] }) : null,
							activeTab === "mapping" ? jsxs("div", { style: S.card, "data-dsh-model-pool": "preset-map", children: [
								jsx("h3", { style: MP.sectionTitle, children: t("preset.heading") }),
								jsx("div", { style: S.hint, "data-dsh-model-pool": "preset-map-hint", children: t("preset.hint") }),
								loading === true
									? jsx("div", { style: S.loading, children: t("common.loading") })
									: null,
								loading !== true && presetLoaded !== true
									? jsx("div", { style: S.hint, "data-dsh-model-pool": "preset-map-unloaded", children: t("preset.unloaded") })
									: null,
								loading !== true && presetLoaded === true && presetRows.length === 0
									? jsx("div", { style: S.hint, "data-dsh-model-pool": "preset-map-empty", children: t("preset.empty") })
									: null,
								...presetRows.map(presetMapRow),
							] }) : null,
							activeTab === "preview" ? previewPanel : null
						]
							})
						] }),
						jsxs("div", { style: S.footer, children: [
							jsx("span", { style: { ...S.footerLeft, ...(dirty === true ? { color: "#b8860b" } : null) }, role: "status", "data-dsh-model-pool": "dirty-hint", children: dirty === true ? t("common.dirty") : "" }),
							catalogStale === true ? jsx("span", { style: { ...S.footerLeft, color: "#b8860b" }, role: "status", "data-dsh-model-pool": "catalog-stale-hint", children: t("common.catalogStale") }) : null,
							jsx(_deepseek_ai_dsh_client_ui_primitives.Button, { variant: "ghost", size: "sm", disabled, onClick: onManualRefresh, "data-dsh-model-pool": "refresh-providers", children: t("common.refreshModels") }),
							jsx(_deepseek_ai_dsh_client_ui_primitives.Button, { variant: "ghost", size: "sm", disabled, onClick: close, children: t("common.cancel") }),
							jsx(_deepseek_ai_dsh_client_ui_primitives.Button, { variant: "primary", size: "sm", disabled, onClick: onSave, children: t("common.save") })
						] })
					]
				})
			});
			return open === true ? createPortal(dialog, document.body) : null;
		}

		/** 注入键盘焦点环样式（幂等：按 id 查重，重复 apply 不叠加）。无 document 环境静默跳过。 */
		function injectFocusRingStyle() {
			if (typeof document === "undefined" || typeof document.createElement !== "function") return;
			const id = "dsh-model-pool-focus-ring";
			if (document.getElementById(id)) return;
			const style = document.createElement("style");
			style.id = id;
			style.textContent = S.focusRingStyleText;
			(document.head ?? document.documentElement)?.appendChild(style);
		}
		/**
 * 注册三槽：conversation.input.right 入口 + conversation.input.overlay 面板 +
 * sidebar.footer.action（模型池设置，root 作用域）。apply 成功即写激活标记。
 * @param {object} ctx 客户端 cordis ctx（需 slots 与 locale 两个服务；locale 缺席时字典不注册，文案走本地 zh 回退）。
 */
		function apply(ctx) {
			injectFocusRingStyle();
			// 字典注册必须挂 ctx.effect：插件重载时随 fiber 卸载注销，否则宿主对同 (ns, locale) 重复注册直接抛错
			// （dsh-client-locale register：already has locale）。无 locale 服务的环境（单测替身）跳过，走本地 zh 回退。
			const localeRuntime = ctx.locale;
			if (localeRuntime && typeof localeRuntime.register === "function") {
				ctx.effect(() => localeRuntime.register(NS, { zh, en }), "api-master: dictionaries");
				// 槽位外的代码（surface 标签、入口 label）用宿主绑定的翻译：每次调用现读宿主当前语言。
				if (typeof localeRuntime.bind === "function") defaultT = localeRuntime.bind(NS);
			} else defaultT = localT("zh"); // 无 locale 服务（或重载到没有该服务的宿主）：回到本地 zh，不残留上一次的绑定
			ctx.slots.inject(ENTRY_SLOT, () => ctx.slots.register({
				name: ENTRY_SLOT,
				id: ENTRY_ID,
				locale: NS,
				order: 10
			}, ApiPoolButton));
			ctx.slots.inject(OVERLAY_SLOT, () => ctx.slots.register({
				name: OVERLAY_SLOT,
				id: OVERLAY_ID,
				locale: NS,
				order: 3
			}, ApiPoolDialog));
			// 当前席位类型面板（两个面板分开）：同一 overlay 槽（宿主登记为 kind:list，可注册多项）、
			// 独立 id——与 API 池面板分属两个组件，各用各的 open 状态（surface.open / surface.seatOpen），互不复用。
			ctx.slots.inject(OVERLAY_SLOT, () => ctx.slots.register({
				name: OVERLAY_SLOT,
				id: SEAT_TYPE_DIALOG_ID,
				locale: NS,
				order: 4
			}, SeatTypeDialog));
			ctx.slots.inject(SETTINGS_SLOT, () => ctx.slots.register({
				name: SETTINGS_SLOT,
				id: SETTINGS_ENTRY_ID,
				locale: NS,
				order: 20,
				label: () => defaultT("settings.title")
			}, ModelPoolButton));
			// 面板挂载点：sidebar.footer.action 是 root 作用域唯一常驻的 list 槽（无 sessionId 依赖）。
			// 面板经 createPortal 渲染到 body（fixed 相对视口），此处内联部分在关闭时返回 null，
			// 不占侧栏布局（与按钮同槽不同 id，互不替换）。
			ctx.slots.inject(SETTINGS_SLOT, () => ctx.slots.register({
				name: SETTINGS_SLOT,
				id: SETTINGS_DIALOG_ID,
				locale: NS,
				order: 21
			}, ModelPoolDialog));			// per-session surface 生命周期：随插件 fiber 卸载统一清空（照 message-feedback :943-955）
			try {
				ctx.effect?.(() => () => { surfaces.clear(); modelSurface.openListeners.clear(); });
			} catch { /* effect 挂不上不影响槽位注册 */ }
			document.documentElement.dataset.dshApiMaster = "active";
		}

		exports.apply = apply;
		// 服务名（cordis inject）：slots＝槽位登记；locale＝宿主语言服务（字典注册与槽位 t 标准席的前提）。
		// 包名清单（模块到达顺序）写在 package.json 的 dsh.client.inject，不在这里。
		exports.inject = ["slots", "locale"];
		exports.buildRequest = buildRequest;
		exports.callApi = callApi;
		exports.ApiPoolButton = ApiPoolButton;
		exports.ApiPoolDialog = ApiPoolDialog;
		exports.SeatTypeDialog = SeatTypeDialog;
		exports.ModelPoolButton = ModelPoolButton;
		exports.ModelPoolDialog = ModelPoolDialog;
		exports.initEditState = initEditState;
		exports.mergeRowsWithProviders = mergeRowsWithProviders;
		exports.routeExists = routeExists;
		exports.providerRegistered = providerRegistered;
		exports.countStalePoolEntries = countStalePoolEntries;
		exports.sessionPoolAllows = sessionPoolAllows;
		exports.initModelPoolState = initModelPoolState;
		exports.buildModelPoolPayload = buildModelPoolPayload;
		exports.toggleApiSwitch = toggleApiSwitch;
		exports.setDisabledWindows = setDisabledWindows;
		exports.setApiSwitchChecked = setApiSwitchChecked;
		exports.addApiSwitch = addApiSwitch;
		exports.initSwitchApis = initSwitchApis;
		exports.apiOverridesOf = apiOverridesOf;
		exports.setApiOverrideWindowsSource = setApiOverrideWindowsSource;
		exports.setApiOverrideEnabled = setApiOverrideEnabled;
		exports.setApiOverrideWindows = setApiOverrideWindows;
		exports.isProviderExpanded = isProviderExpanded;
		exports.addPoolEntry = addPoolEntry;
		exports.togglePoolEntry = togglePoolEntry;
		exports.setPoolEntryChecked = setPoolEntryChecked;
		exports.poolViewRows = poolViewRows;
		exports.expandPoolList = expandPoolList;
		exports.arrayMove = arrayMove;
		exports.dropPoolEntry = dropPoolEntry;
		exports.parseTimeSegment = parseTimeSegment;
		exports.formatTimeSegment = formatTimeSegment;
		exports.mergeDisabledSegments = mergeDisabledSegments;
		exports.isMinuteInSegments = isMinuteInSegments;
		exports.availableSegmentsOf = availableSegmentsOf;
		exports.legacyWindowToDisabled = legacyWindowToDisabled;
		exports.disabledSegmentsOfSwitch = disabledSegmentsOfSwitch;
		exports.availableLabelOf = availableLabelOf;
		exports.pickDefaultDisabledSegment = pickDefaultDisabledSegment;
		exports.setSegmentBound = setSegmentBound;
		exports.parseBoundInput = parseBoundInput;
		exports.setSegmentEnabled = setSegmentEnabled;
		exports.activeSegmentsOf = activeSegmentsOf;
		exports.windowsPayloadOf = windowsPayloadOf;
		exports.windowsOfSwitch = windowsOfSwitch;
		exports.windowCacheKey = windowCacheKey;
		exports.rememberWindowCache = rememberWindowCache;
		exports.rememberWindowCacheList = rememberWindowCacheList;
		exports.initDisabledWindowCache = initDisabledWindowCache;
		exports.cachedSegmentAt = cachedSegmentAt;
		exports.pickAddedSegment = pickAddedSegment;
		exports.ratioOfMinute = ratioOfMinute;
		exports.minuteFromPointer = minuteFromPointer;
		exports.exportAllowedModelsFromPool = exportAllowedModelsFromPool;
		exports.catalogEntryOf = catalogEntryOf;
		exports.apiSwitchState = apiSwitchState;
		exports.apiSwitchStateForEntry = apiSwitchStateForEntry;
		exports.PRESET_KIND_LABELS = PRESET_KIND_LABELS;
		exports.identityTypeLabel = identityTypeLabel;
		exports.identityTypeHint = identityTypeHint;
		exports.initPresetTaskMap = initPresetTaskMap;
		exports.presetMapRows = presetMapRows;
		exports.setPresetMappingKind = setPresetMappingKind;
		exports.removePresetMapping = removePresetMapping;
		exports.buildPresetTaskMapPayload = buildPresetTaskMapPayload;
		exports.initPresetCandidates = initPresetCandidates;
	exports.presetCandidateLabel = presetCandidateLabel;
		exports.seatTypeOf = seatTypeOf;
		exports.SEAT_OF_IDENTITY_KIND = SEAT_OF_IDENTITY_KIND;
		exports.SEAT_LABELS = SEAT_LABELS;
		exports.IDENTITY_TYPE_UNSET = IDENTITY_TYPE_UNSET;
		exports.IDENTITY_TYPE_UNKNOWN = IDENTITY_TYPE_UNKNOWN;
		exports.surfaceFor = surfaceFor;
		exports.modelSurface = modelSurface;
		exports.API_PATH = API_PATH;
		exports.METHODS = METHODS;
		exports.NS = NS;
		exports.zh = zh;
		exports.en = en;
		/** 本地纯翻译器：api.t("zh") → (key, params) => string（测试取文案的入口；也是无 locale 服务时的回退）。 */
		exports.t = localT;
		exports.POOL_KINDS = POOL_KINDS;
		return module.exports;
	}
});
