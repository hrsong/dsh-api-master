/**
 * lib/client.js — 本对话 API 权限面板的浏览器端插件（api-master 第一阶段）
 *
 * 契约来源（只照抄加载与注册写法，业务内容本仓自写）：
 *   - `__ModuleLoader__.load({id, factory})` 样板与 factory 签名（`factory: (require) => …`、
 *     `var module/exports`、`Symbol.toStringTag`、末尾 `exports.apply`/`exports.inject`）：
 *     @deepseek-ai/dsh-client-ui-settings-session-log/lib/client.js:1-9、222-226；
 *     本工作区先例 dsh-super-manager/lib/client.js:33-43、504-505。
 *   - `Modal` props（open/title/closeLabel/onClose/footer/children）：
 *     @deepseek-ai/dsh-client-ui-message-feedback/lib/client.js:95-124。
 *   - `Switch` props（checked/label/disabled/onChange）、`Button` props（variant/size/onClick/children）：
 *     dsh-super-manager/lib/client.js:302-309、391-397。
 *   - `Checkbox` props（checked/label/disabled/onChange(checked)/title）：
 *     @deepseek-ai/dsh-client-ui-settings-models/lib/client.js:246-252。
 *   - 槽位注册：`conversation.input.right`（list、scope=session、standardProps 含 sessionId，
 *     槽位目录 dsh-cordis-client-runner/lib/client.js:4036-4091）与 `conversation.input.overlay`
 *     （list、scope=session，目录 :3896-3955；先例 message-feedback/lib/client.js:985-1009）。
 *     per-session 实例管理照抄 message-feedback 的 surfaceFor 懒建＋effect 统一 dispose（:943-955）。
 *
 * 面板内容（用户裁决，逐条落实）：
 *   - 顶部开关「使用系统值」（默认勾选）——勾选时下方全部灰显禁用（opacity .45＋
 *     pointer-events none）；取消后解锁；
 *   - 解锁后两个选项行：「团队席 单独配置」「任务席 单独配置」（各带勾选框，默认不勾）；
 *   - 表格：每行＝API 名称列＋三列勾选框（主对话｜团队席｜任务席；行高 32px、名称列左对齐、
 *     三列居中）；勾选框内部 label 传空串（列头已表意），语义放 title（悬停提示）——primitives.Checkbox
 *     会把 label 可见渲染成 span，长文本会撑破 72px 列而跨列外溢；
 *   - 继承语义：configureTeam 不勾 → 团队席列灰显（镜像主对话列勾选状态，只读）；勾选 →
 *     可独立编辑。任务席同构；
 *   - 底部：「重置为默认」（调 pool.clear）＋「保存」（调 pool.set）＋「取消」；保存成功面板内
 *     toast 提示（含生效口径：当前仅存储，路由接入为后续迭代）。
 *
 * 徽标口径：按钮小徽标＝当前会话非系统默认（存储槽位存在且 useSystem=false）时显示。
 * 生效口径：当前版本仅提供设置面板与按会话存储；保存不改变实际请求的 provider/model。
 *
 * 【第二阶段：模型池设置面板】（用户裁决 2026-11-30，含需求变更）
 *   - 入口改/加：`sidebar.footer.action` 槽（list、scope=root，槽位目录 dsh-cordis-client-runner
 *     lib/client.js:1914-1926）——侧栏底部「模型池设置」按钮（root 作用域、无 sessionId）；
 *   - 点开全局面板（自绘独立浮层，同本插件一阶段形态：createPortal+fixed+遮罩+min(560px,92vw)）；
 *   - 顶部「API 总开关」表：每行 provider·勾选可用（不勾变灰 opacity .45）·时段窗（两个
 *     `<input type="time">`），按 provider 一条，唯一权威；
 *   - 下方三类任务池（逻辑任务/普通任务/多模态任务，纵向三节）：每行只显示 provider/model＋
 *     只读状态徽标（读总开关，不可在此编辑—避免两处编辑）＋上/下箭头排序＋删除；
 *   - 「添加模型」：provider 下拉（providers.list 有凭据）＋model 文本输入（接口可取到该
 *     provider 模型列表则下拉，此处实现取''提示；宿主 discoverModels 面不暴露给面板调用方，
 *     留文本输入为默认，下拉留待路由迭代接 llm.discoverModels）→ 追加到目标池末尾；
 *   - 「添加 API 开关」：provider 下拉 → 默认 enabled=true 追加进总开关表；
 *   - 普通任务池双向同步：加载时普通池＝宿主 subagent-model-selection-settings 的 allowedModels
 *     （经服务端 allowedModels.get，真源优先；settings 缺席回退读 profile 段）；保存时普通池
 *     导出为 allowedModels 写回（新池为真源）；写回不可用如实提示「仅本插件存储＋需手动同步」。
 *   - 判定语义（写进 README）：最终可用 ＝ 任务池顺序 ∩ 会话池 ∩ (总开关 enabled && 时段内)。
 *
 * 【合并新增：Preset 任务类型映射节】（模型池设置弹层第四节，服务端链已在）
 *   - 服务端：`presetTaskMap.get`（lib/index.js:463，返回 { map, taskKinds }）、`presetTaskMap.set`
 *     （:468，整表覆盖写 `{ map: { "<preset>": logic|normal|multimodal } }`，校验失败 400）、
 *     `presets.list`（:479，宿主 agentPreset 候选 `{ source:'host'|'unavailable', presets:string[] }`）；
 *     钩子读取 hook-core.mjs:1294 `reader.presetTaskMap()`，判定 api-pool.mjs:126 `taskKindOf`。
 *   - 面板：一行一条映射（preset 名＋三选一 radiogroup「逻辑型／普通／多模态」＋删除）；添加行＝
 *     preset 名输入（必填、trim、重复拒绝并就地提示）＋默认类型下拉＋「添加映射」；候选来自
 *     presets.list（source='host' 时挂 datalist 可选可手输，否则纯文本输入）。
 *   - 语义提示（节标题下小字）：请求含图片时一律走多模态池；未映射的 preset 按普通任务处理。
 *   - 加载：弹层打开时与三法并行拉 presetTaskMap.get＋presets.list 回填。
 *   - 保存：沿用弹层保存按钮，并行追加 presetTaskMap.set（参数 `{ map }`）；失败走弹层 error（role=alert）。
 *     防误覆盖：get 未成功且用户未改动本节时不发 set（避免用空表覆盖服务端映射）。
 *   - 三选一控件：primitives 包在宿主 62 个 UI 插件的实际用法里无 Select，按任务书回落为三个带
 *     aria 的按钮（role=radiogroup/radio＋aria-checked），视觉沿用池行（MP.poolRow/MP.delBtn）。
 */
window.__ModuleLoader__.load({
	id: "@local/api-master",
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
		 *  transform（position:fixed 的包含块被限制成窄带），宿主 Modal 的 dialog 又固定
		 *  width:min(380px,100%)，两者叠加即实测的面板塌陷。portal 到 body 后 fixed 相对视口，
		 *  居中＋遮罩不再受槽位布局约束（用户裁决 2026-11-30：独立浮层）。 */
		const createPortal = react_dom.createPortal;

		/** 服务端端点（lib/index.js API_PATH 同值）。宿主围栏要求精确路由以 /api/ 开头，浏览器
		 *  fetch 用同一绝对路径（相对形态会落到静态句柄 405——先例 PLUGTEST_RUN1 §④）。 */
		const API_PATH = "/api/api-master/api";
		/** 方法名清单（仅供测试与调用方做拼写校验）——一阶段四法＋第二阶段四法＋Preset 映射三法。 */
		const METHODS = Object.freeze([
			"pool.get",
			"pool.set",
			"providers.list",
			"pool.clear",
			"pool.list",
			"modelPool.get",
			"modelPool.set",
			"allowedModels.get",
			"allowedModels.set",
			"presetTaskMap.get",
			"presetTaskMap.set",
			"presets.list",
		]);
		/** 槽位注册 id：入口（conversation.input.right）与面板（conversation.input.overlay）。 */
		const ENTRY_SLOT = "conversation.input.right";
		const OVERLAY_SLOT = "conversation.input.overlay";
		const ENTRY_ID = "api-pool-entry";
		const OVERLAY_ID = "api-pool-dialog";
		/** 第二阶段：模型池设置（sidebar.footer.action，root 作用域，无 sessionId）。 */
		const SETTINGS_SLOT = "sidebar.footer.action";
		const SETTINGS_ENTRY_ID = "model-pool-entry";
		const SETTINGS_DIALOG_ID = "model-pool-dialog";
		/** 三类任务池（顺序即面板纵向三节顺序，与服务端 POOL_KINDS 同源）。 */
		const POOL_KINDS = Object.freeze(["logic", "normal", "multimodal"]);
		const POOL_LABELS = Object.freeze({ logic: "逻辑型任务", normal: "普通任务", multimodal: "多模态任务" });
	/** Preset 映射三选一的短标签（任务书：逻辑型／普通／多模态；键为 POOL_KINDS 之一）。 */
	const PRESET_KIND_LABELS = Object.freeze({ logic: "逻辑型", normal: "普通", multimodal: "多模态" });
	/** 模型池设置弹层的五个选项卡（用户 2026-12-01 裁决：按任务类型分，每页只做一件事；另加总开关与生效预览）。 */
	const TAB_ITEMS = Object.freeze([
		{ id: "logic", label: "逻辑型" },
		{ id: "normal", label: "普通" },
		{ id: "multimodal", label: "多模态" },
		{ id: "switches", label: "API 总开关" },
		{ id: "preview", label: "生效预览" }
	]);
	/** datalist 元素 id（presets.list source='host' 时挂到 preset 名输入框：可选可手输）。 */
	const PRESET_CANDIDATES_ID = "dsh-model-pool-preset-candidates";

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
			if (!doFetch) return { ok: false, error: "当前环境没有 fetch，无法调用 api-master 端点" };
			const request = buildRequest(method, params);
			let payload;
			try {
				const response = await doFetch(request.url, request.init);
				payload = await response.json();
			} catch (error) {
				return { ok: false, error: `请求失败：${String(error?.message ?? error)}` };
			}
			if (!payload || typeof payload !== "object") return { ok: false, error: "响应格式非法" };
			if (payload.ok !== true) return { ok: false, error: String(payload.error ?? "未知错误") };
			return { ok: true, data: payload.data };
		}

		/* ---------- 跨槽面板状态（入口按钮与面板分属两个槽组件，共享 per-session 状态） ---------- */

		/**
		 * 每 sessionId 一个面板状态（照 message-feedback surfaceFor 懒建＋ctx.effect 统一 dispose）：
		 *   - open：面板开关（入口按钮置 true；面板「取消」/遮罩关闭置 false）；
		 *   - badge：入口徽标（null=未拉取；false=系统默认；true=非系统默认）。
		 * 两个槽组件各自订阅渲染，避免在模块级保存 React state。
		 */
		const surfaces = new Map();
		function surfaceFor(sessionId) {
			let surface = surfaces.get(sessionId);
			if (surface === undefined) {
				surface = {
					sessionId,
					open: false,
					openListeners: new Set(),
					badge: null,
					badgeListeners: new Set(),
					setOpen(open) {
						this.open = open === true;
						for (const listener of this.openListeners) listener(this.open);
					},
					setBadge(badge) {
						this.badge = badge === true;
						for (const listener of this.badgeListeners) listener(this.badge);
					}
				};
				surfaces.set(sessionId, surface);
			}
			return surface;
		}

		/** 第二阶段全局模型池面板状态（sidebar.footer.action 为 root 作用域、无 sessionId，单一 surface）。
		 *  打开/关闭经模块级 surface 广播，入口按钮与面板组件各自订阅渲染。 */
		const modelSurface = {
			open: false,
			openListeners: new Set(),
			/** 值未变直接返回：订阅回调里会再调 setOpen 同步状态，无短路则同步通知无限递归
			 *  （实测关闭弹层抛 RangeError: Maximum call stack size exceeded）。 */
			setOpen(open) {
				const next = open === true;
				if (this.open === next) return;
				this.open = next;
				for (const listener of this.openListeners) listener(this.open);
			}
		};

		/**
		 * 表格行初始化（纯函数，导出供测试）：providers 清单建行，存储槽位覆盖勾选态；
		 * 槽位里的 name 在 providers 清单找不到 → 仍显示该行并标 stale（设计稿 §6 风险 3：
		 * 面板侧对照 providers.list 标黄失效条目，本阶段先存不改）。
		 * @param {object|null} stored 存储槽位（pool.get 的 data；null=系统默认走全默认值）。
		 * @param {Array<{id: string, name: string}>} providerRows providers.list 的 data。
		 * @returns {{useSystem, configureTeam, configureTask, rows: Array<{name, label, main, team, task, stale}>}}
		 */
		function initEditState(stored, providerRows) {
			const providers = Array.isArray(providerRows) ? providerRows : [];
			const useSystem = stored && typeof stored === "object" ? stored.useSystem !== false : true;
			const configureTeam = stored && typeof stored === "object" ? stored.configureTeam === true : false;
			const configureTask = stored && typeof stored === "object" ? stored.configureTask === true : false;
			const byName = new Map();
			const rows = providers.map((provider) => {
				const row = { name: provider.id, label: provider.name ?? provider.id, main: false, team: false, task: false, stale: false };
				byName.set(provider.id, row);
				return row;
			});
			const storedApis = stored && Array.isArray(stored.apis) ? stored.apis : [];
			for (const entry of storedApis) {
				if (!entry || typeof entry.name !== "string") continue;
				let row = byName.get(entry.name);
				if (!row) {
					row = { name: entry.name, label: entry.name, main: false, team: false, task: false, stale: true };
					byName.set(entry.name, row);
					rows.push(row);
				}
				row.main = typeof entry.main === "string" && entry.main !== "";
				row.team = typeof entry.team === "string" && entry.team !== "";
				row.task = typeof entry.task === "string" && entry.task !== "";
			}
			return { useSystem, configureTeam, configureTask, rows };
		}

		/* ---------- 第二阶段：模型池设置 纯函数（导出供测试，不依赖 React/DOM） ---------- */

		/**
		 * 模型池编辑态初始化（面板打开时调用）。
		 * @param {object|null} stored modelPool.get 的 data（含 apiSwitches/pools；null=未配置）。
		 * @param {object|null} allowedView allowedModels.get 的 data（含 source/enabled/allowedModels/revision）。
		 * @param {Array<{id:string, name:string}>} providerRows providers.list 的 data。
		 * @returns {{apiSwitches:Array, pools:Object, allowedSource:string, allowedEnabled:boolean,
		 *           allowedRevision:(number|undefined), syncHint:string}}
		 */
		function initModelPoolState(stored, allowedView, providerRows) {
			const st = stored && typeof stored === "object" ? stored : null;
			const providers = Array.isArray(providerRows) ? providerRows : [];
			const providerIds = new Set(providers.map((p) => p.id).filter((id) => typeof id === "string" && id !== ""));
			const sv = allowedView && typeof allowedView === "object" ? allowedView : null;
			const allowedSource = sv && typeof sv.source === "string" ? sv.source : "none";
			const allowedEnabled = sv ? sv.enabled === true : false;
			const allowedRevision = sv && Number.isFinite(sv.revision) ? sv.revision : undefined;

			// 总开关表：stored 的行原样保留（含 providers 外已失效的，标 stale 不删——用户已配即保留）
			const apiSwitches = (Array.isArray(st?.apiSwitches) ? st.apiSwitches : []).map((sw) => ({
				provider: sw.provider,
				enabled: sw.enabled === true,
				window: typeof sw.window === "string" && sw.window !== "" ? sw.window : null,
				stale: providerIds.size > 0 && !providerIds.has(sw.provider),
			}));

			const poolsOf = (kind) => (Array.isArray(st?.pools?.[kind]) ? st.pools[kind] : []);
			// 普通池:宿主 allowedModels 为主（双向同步真源；settings/profile 任一来源都算）；
			// source='none'（宿主未登记）→ 用本地持久普通池。
			const hostReadable = allowedSource !== "none" && Array.isArray(sv?.allowedModels);
			const normal = hostReadable ? sv.allowedModels.map((e) => ({ provider: e.provider, model: e.model })) : poolsOf("normal");
			const pools = {
				logic: poolsOf("logic"),
				normal,
				multimodal: poolsOf("multimodal"),
			};
			const syncHint = allowedSource === "settings"
				? "普通池已与宿主 subagent-model-selection-settings 同步（保存将写回宿主）"
				: allowedSource === "profile"
					? "普通池取自 profile 配置段；宿主 settings 服务不可用，保存仅存本插件，需手动同步"
					: "未读取到宿主普通池配置（将使用本插件存储的普通池）";
			return { apiSwitches, pools, allowedSource, allowedEnabled, allowedRevision, syncHint };
		}

		/** 构建保存 payload（modelPool.set 的 body）。表单态 → 存储形态：window 归一、无 stale 字段。 */
		function buildModelPoolPayload(state) {
			const apiSwitches = (Array.isArray(state?.apiSwitches) ? state.apiSwitches : []).map((sw) => ({
				provider: sw.provider,
				enabled: sw.enabled === true,
				window: typeof sw.window === "string" && sw.window !== "" ? sw.window : null,
			}));
			const mkPool = (kind) => (Array.isArray(state?.pools?.[kind]) ? state.pools[kind] : [])
				.filter((e) => e && typeof e.provider === "string" && e.provider !== "" && typeof e.model === "string" && e.model !== "")
				.map((e) => ({ provider: e.provider, model: e.model, enabled: e.enabled !== false }));
			return {
				apiSwitches: apiSwitches.filter((sw) => typeof sw.provider === "string" && sw.provider !== ""),
				pools: { logic: mkPool("logic"), normal: mkPool("normal"), multimodal: mkPool("multimodal") },
			};
		}

		/** 总开关单行翻转（纯函数，返回新数组）。 */
		function toggleApiSwitch(apiSwitches, provider, checked) {
			return apiSwitches.map((sw) => (sw.provider === provider ? { ...sw, enabled: checked === true } : sw));
		}

		/** 总开关时段窗写入：from/to 为 time input 值（"HH:MM"）或空串；都填则归一 "HH:MM-HH:MM"，
		 *  任一为空 → null（留空＝全天）。time input 的 value 必然合法（浏览器约束），此处仅拼接。 */
		function setApiWindow(apiSwitches, provider, from, to) {
			const valid = typeof from === "string" && from !== "" && typeof to === "string" && to !== "";
			return apiSwitches.map((sw) => (sw.provider === provider ? { ...sw, window: valid ? `${from}-${to}` : null } : sw));
		}

		/** 追加一条总开关（唯一权威：provider 已存在则忽略，不去重删除既有）。 */
		function addApiSwitch(apiSwitches, provider) {
			if (typeof provider !== "string" || provider === "" || apiSwitches.some((sw) => sw.provider === provider)) {
				return apiSwitches;
			}
			return [...apiSwitches, { provider, enabled: true, window: null }];
		}

		/** 追加一条任务池行到该池末尾（复合重复拒绝）。 */
		function addPoolEntry(pools, kind, entry) {
			const list = Array.isArray(pools?.[kind]) ? pools[kind] : [];
			const route = Array.isArray(pools) ? (entry && typeof entry.provider === "string" ? `${entry.provider}\u0000${entry.model}` : null) : null;
			if (!entry || typeof entry.provider !== "string" || entry.provider === "" || typeof entry.model !== "string" || entry.model === "") {
				return pools;
			}
			if (list.some((e) => e.provider === entry.provider && e.model === entry.model)) return pools;
			return { ...pools, [kind]: [...list, { provider: entry.provider, model: entry.model, enabled: true }] };
		}

		/** 池行勾选翻转（纯函数）：enabled=false 时该行保留在原位但变灰、不参与队列（用户 2026-12-02）。 */
		function togglePoolEntry(pools, kind, index, checked) {
			const list = Array.isArray(pools?.[kind]) ? [...pools[kind]] : [];
			if (!Number.isInteger(index) || index < 0 || index >= list.length) return pools;
			list[index] = { ...list[index], enabled: checked === true };
			return { ...pools, [kind]: list };
		}

		/** 上移/下移：dir=-1 上移、dir=+1 下移；越界不变。返回新 pools。 */
		function movePoolEntry(pools, kind, index, dir) {
			const list = Array.isArray(pools?.[kind]) ? [...pools[kind]] : [];
			const target = index + dir;
			if (target < 0 || target >= list.length || index < 0 || index >= list.length) return pools;
			const [moved] = list.splice(index, 1);
			list.splice(target, 0, moved);
			return { ...pools, [kind]: list };
		}

		/** 数组重排（纯函数，导出供测试与 dropPoolEntry）：把下标 from 的元素移到下标 to 处。
		 *  越界/非整数/同位置/长度 ≤1 → 原引用返回（不动作）。阵列顺序即任务池优先级。 */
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
		 *  返回新 pools 对象，未动池保持原引用（三池互不影响）。 */
		function dropPoolEntry(pools, kind, from, to) {
			const list = Array.isArray(pools?.[kind]) ? pools[kind] : [];
			const next = arrayMove(list, from, to);
			if (next === list) return pools;
			return { ...pools, [kind]: next };
		}

		/** 删除池行。 */
		function removePoolEntry(pools, kind, index) {
			const list = Array.isArray(pools?.[kind]) ? pools[kind].filter((_, i) => i !== index) : [];
			return { ...pools, [kind]: list };
		}

		/** 普通池 → allowedModels 导出（写回宿主用，顺序即普通池顺序）。 */
		function exportAllowedModelsFromPool(normalPool) {
			return (Array.isArray(normalPool) ? normalPool : [])
				.filter((e) => e && typeof e.provider === "string" && e.provider !== "" && typeof e.model === "string" && e.model !== "")
				.map((e) => ({ provider: e.provider, model: e.model }));
		}

		/** 总开关表的状态徽标（只读，普通/逻辑/多模态池行尾展示用）：'on'|'off'|'window'|'unmanaged'。 */
		function apiSwitchState(apiSwitches, provider, now = new Date()) {
			const list = Array.isArray(apiSwitches) ? apiSwitches : [];
			/** 空开关表＝全放行（与服务端 lib/model-pool.mjs 的 computeCandidates 同口径）：一个开关都没登记时
			 *  所有 provider 视为可用。若此处返回 "unmanaged"，预览页会与实际路由结论相反（预览说全废、实际全放行）。 */
			if (list.length === 0) return "on";
			const sw = list.find((s) => s.provider === provider);
			if (!sw) return "unmanaged";
			if (sw.enabled !== true) return "off";
			if (sw.window === null || sw.window === "") return "on";
			const m = /^(\d{1,2}):(\d{2})[-\u2013](\d{1,2}):(\d{2})$/.exec(sw.window);
			if (!m) return "on";
			const nowMin = now.getHours() * 60 + now.getMinutes();
			const start = Number(m[1]) * 60 + Number(m[2]);
			const end = Number(m[3]) * 60 + Number(m[4]);
			const inside = start === end ? true : start < end ? (nowMin >= start && nowMin < end) : (nowMin >= start || nowMin < end);
			return inside ? "on" : "window";
		}

		/* ---------- Preset 任务类型映射 纯函数（导出供测试，不依赖 React/DOM） ---------- */

	/** presetTaskMap.get 的 data → 编辑态 map：只收合法键值（键非空、值 ∈ POOL_KINDS），键 trim。
	 *  服务端已校验，此处为防御性归一（data 形状异常 → {}）。 */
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

	/** 追加一条映射：名必填（trim）、重复拒绝；kind 须 ∈ POOL_KINDS。
	 *  @returns {{ok:boolean, error?:string, map?:object}} ok=false 时不带 map（调用方据 error 就地提示）。 */
	function addPresetMapping(map, name, kind) {
		const base = map && typeof map === "object" && !Array.isArray(map) ? map : {};
		const key = typeof name === "string" ? name.trim() : "";
		if (key === "") return { ok: false, error: "agentPreset 名不能为空" };
		if (Object.prototype.hasOwnProperty.call(base, key)) return { ok: false, error: `「${key}」已在映射中` };
		if (!POOL_KINDS.includes(kind)) return { ok: false, error: `任务类型须为 ${POOL_KINDS.map((k) => PRESET_KIND_LABELS[k]).join("／")}` };
		return { ok: true, map: { ...base, [key]: kind } };
	}

	/** 三选一变更（纯函数）：name 不在表内 / kind 非法 / 值未变 → 原引用返回。 */
	function setPresetMappingKind(map, name, kind) {
		if (!map || typeof map !== "object" || !Object.prototype.hasOwnProperty.call(map, name) || !POOL_KINDS.includes(kind)) return map;
		if (map[name] === kind) return map;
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

	/** presets.list 的 data → 候选态 { source:'host'|'unavailable', list:string[] }（trim、去空、去重）。 */
	function initPresetCandidates(data) {
		const host = data && typeof data === "object" && data.source === "host" && Array.isArray(data.presets);
		const list = host ? [...new Set(data.presets.map((p) => (typeof p === "string" ? p.trim() : "")).filter((p) => p !== ""))] : [];
		return { source: host ? "host" : "unavailable", list };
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
			entryLabel: { whiteSpace: "nowrap" },
			subtitle: { fontSize: "12px", opacity: 0.7, marginTop: "2px" },
			row: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px" },
			optionRow: { display: "flex", alignItems: "center", gap: "10px", padding: "2px 0" },
			/** 禁用态灰显（任务书 §8）：opacity .45＋pointer-events none，容器整体接管。 */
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
			footer: { display: "flex", alignItems: "center", justifyContent: "flex-end", gap: "8px" },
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
			/** 键盘焦点环（B 席审查中危 #6/#7）：宿主 primitives 的 Checkbox 与 time input 聚焦后 outline none，无任何可见提示。
			 *  通过注入一段全局样式给弹层内可聚焦元素加 :focus-visible 环，不逐元素改内联 style。 */
			focusRingStyleText: `[data-dsh-model-pool="dialog"] :focus-visible, [data-dsh-model-pool="dialog"] button:focus-visible, [data-dsh-model-pool="dialog"] input:focus-visible, [data-dsh-model-pool="dialog"] select:focus-visible { outline: 2px solid #27ae60 !important; outline-offset: 1px; }`
		};

		/**
		 * 入口按钮（conversation.input.right 槽；渲染在模型选择器同一行左侧紧邻位——宿主
		 * composer 既有行为，dsh-client-ui-conversation/lib/client.js:22107-22111）。
		 * props 由宿主 standardProps 注入 sessionId（槽位目录 :4079）。
		 * 徽标：挂载时拉一次 pool.get——槽位存在且 useSystem=false（非系统默认）显示小圆点。
		 */
		function ApiPoolButton({ sessionId }) {
			const life = useLife();
			const surface = surfaceFor(sessionId);
			const [open, setOpen] = react.useState(surface.open);
			const [badge, setBadge] = react.useState(surface.badge === true);
			react.useEffect(() => {
				const offOpen = subscribeSet(surface.openListeners, setOpen);
				const offBadge = subscribeSet(surface.badgeListeners, setBadge);
				return () => { offOpen(); offBadge(); };
			}, [surface]);
			react.useEffect(() => {
				let active = true;
				(async () => {
					const result = await callApi("pool.get", { sessionId });
					if (!active || life.cancelled) return;
					const hasBadge = result.ok === true && result.data && typeof result.data === "object" && result.data.useSystem === false;
					surface.setBadge(hasBadge);
				})();
				return () => { active = false; };
			}, [sessionId, surface, life]);
			return jsxs(_deepseek_ai_dsh_client_ui_primitives.Button, {
				variant: "ghost",
				size: "sm",
				onClick: () => { surface.setOpen(true); },
				children: [
					jsx("span", { style: S.entryLabel, "data-dsh-api-master": "entry", children: "API 池" }),
					badge ? jsx("span", { style: S.badgeDot, "data-dsh-api-master": "badge", "aria-hidden": "true" }) : null
				]
			});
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
		function ApiPoolDialog({ sessionId }) {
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
			/** 全局「普通」池的 provider 集合（用户裁决 2026-12-02 继承链：全局普通池 → 主对话 → 团队席 → 任务席）。
			 *  useSystem=true 时主对话列勾选镜像它；用户在会话池改过任一列才脱离继承。 */
			const [globalNormal, setGlobalNormal] = react.useState([]);

			react.useEffect(() => {
				const off = subscribeSet(surface.openListeners, (next) => {
					setOpen(next);
					if (next === false) surface.setOpen(false);
				});
				return off;
			}, [surface]);

			/** 打开时拉 pool.get＋providers.list 并初始化编辑态（存储槽位 null → 全默认值）。 */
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
					const stored = poolResult.ok === true ? poolResult.data : null;
					if (!poolResult.ok) setError(poolResult.error);
					if (!providersResult.ok) setError((prev) => prev ?? providersResult.error);
					setGlobalNormal(modelPoolResult.ok === true && Array.isArray(modelPoolResult.data?.pools?.normal)
						? modelPoolResult.data.pools.normal.map((e) => e?.provider).filter((p) => typeof p === "string" && p !== "")
						: []);
					const next = initEditState(stored, providersResult.ok === true ? providersResult.data : []);
					setUseSystem(next.useSystem);
					setConfigureTeam(next.configureTeam);
					setConfigureTask(next.configureTask);
					setRows(next.rows);
					surface.setBadge(stored && typeof stored === "object" && stored.useSystem === false);
				})();
				return () => { active = false; };
			}, [open, sessionId, surface, life]);

			const close = () => { surface.setOpen(false); };

			/** 单行勾选翻转（seat ∈ main/team/task；继承列灰显时不可达，Checkbox disabled 拦截）。 */
			/** 行有效值（用户裁决 2026-12-02 继承链：全局普通池 → 主对话 → 团队席 → 任务席）。
			 *  useSystem=true 时主对话取全局普通池；团队席未单独配置取主对话有效值；任务席未单独配置取团队席有效值。 */
			const effectiveOf = (row) => {
				const main = useSystem === true ? globalNormal.includes(row.name) : row.main === true;
				const team = configureTeam === true ? row.team === true : main;
				const task = configureTask === true ? row.task === true : team;
				return { main, team, task };
			};
			const toggleRow = (name, seat, checked) => {
				// 继承态下改任意列即脱离继承：先把当前镜像态固化到 rows，再改目标列，最后解锁 useSystem（用户裁决 2026-12-02）。
				const snapshot = (row) => { const e = effectiveOf(row); return { main: e.main, team: e.team, task: e.task }; };
				setRows((prev) => prev.map((row) => (row.name === name ? { ...row, ...snapshot(row), [seat]: checked } : { ...row, ...snapshot(row) })));
				if (useSystem === true) setUseSystem(false);
			};

			/** 保存（任务书：调 pool.set）。成功后面板内 toast＋徽标同步；失败面板内显示错误。 */
			const onSave = async () => {
				if (life.inflight || life.cancelled) return;
				life.inflight = true;
				setBusy(true);
				setError(null);
				const pool = {
					useSystem: useSystem === true,
					configureTeam: configureTeam === true,
					configureTask: configureTask === true,
					apis: rows.map((row) => ({
						name: row.name,
						main: row.main ? row.name : "",
						team: row.team ? row.name : "",
						task: row.task ? row.name : ""
					}))
				};
				const result = await callApi("pool.set", { sessionId, pool });
				life.inflight = false;
				if (life.cancelled) return;
				setBusy(false);
				if (!result.ok) {
					setError(result.error);
					return;
				}
				surface.setBadge(useSystem !== true);
				setToast(`已保存（${new Date(result.data?.updatedAt ?? Date.now()).toLocaleTimeString()}）——当前仅存储，路由接入为后续迭代`);
				setTimeout(() => { if (!life.cancelled) setToast(null); }, 6000);
			};

			/** 重置为默认（任务书：调 pool.clear）。成功后编辑态回到默认值（可见反馈），徽标熄灭。 */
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
					setError(result.error);
					return;
				}
				const next = initEditState(null, rows.filter((row) => row.stale !== true).map((row) => ({ id: row.name, name: row.label })));
				setUseSystem(next.useSystem);
				setConfigureTeam(next.configureTeam);
				setConfigureTask(next.configureTask);
				setRows(next.rows);
				surface.setBadge(false);
			};

			const tail = typeof sessionId === "string" && sessionId.length >= 4 ? sessionId.slice(-4) : String(sessionId ?? "");
			const disabled = busy || loading;

			const title = `本对话 API 权限 …${tail}`;
			/** 独立浮层：portal 到 body（fixed 相对视口），遮罩点击自身关闭；面板定宽居中。 */
			const dialog = jsxs("div", {
				style: S.mask,
				"data-dsh-api-master": "mask",
				onClick: (event) => { if (event.target === event.currentTarget) close(); },
				children: jsxs("div", {
					style: S.panel,
					role: "dialog",
					"aria-modal": "true",
					"aria-label": title,
					"data-dsh-api-master": "dialog",
					children: [
						jsxs("div", { style: S.header, children: [
							jsx("h2", { style: S.title, children: title }),
							jsx("button", { type: "button", style: S.close, "aria-label": "关闭", onClick: close, children: "×" })
						] }),
						jsxs("div", { style: S.body, children: [
							jsx("div", { style: S.subtitle, children: "控制本对话可用的 API（按席位）：主对话、团队席、任务席。保存只落存储，不改变实际请求路由（第一阶段）。" }),
							toast ? jsx("div", { style: S.toast, role: "status", "data-dsh-api-master": "toast", children: toast }) : null,
							error ? jsx("div", { style: S.error, role: "alert", children: `操作失败：${error}` }) : null,
							jsxs("div", { style: S.card, children: [
								jsxs("div", { style: S.row, children: [
									jsx("div", { style: S.cellName, children: "使用系统值" }),
									jsx(_deepseek_ai_dsh_client_ui_primitives.Switch, {
										checked: useSystem === true,
										label: "使用系统值",
										disabled,
										onChange: (enabled) => { setUseSystem(enabled === true); }
									})
								] }),
								jsx("div", { style: S.hint, children: useSystem === true ? "勾选时本对话跟随全局「普通」池；下方三列勾选为继承结果（主对话 ← 全局普通池，团队席 ← 主对话，任务席 ← 团队席），改动任一列即脱离继承" : "已解锁：本对话独立配置 API 权限" })
							] }),
							jsx("div", { style: undefined, "data-dsh-api-master": "body", children: jsxs("div", { style: { display: "flex", flexDirection: "column", gap: "12px" }, children: [
								jsxs("div", { style: S.card, children: [
									jsxs("div", { style: S.optionRow, children: [
										jsx(_deepseek_ai_dsh_client_ui_primitives.Checkbox, {
											checked: configureTeam === true,
											label: "团队席 单独配置",
											disabled,
											onChange: (checked) => { if (checked === true && useSystem === true) { setRows((prev) => prev.map((row) => ({ ...row, ...effectiveOf(row) }))); setUseSystem(false); } setConfigureTeam(checked === true); } // SG-1：继承态下勾单独配置先固化镜像再解锁
										})
									] }),
									jsxs("div", { style: S.optionRow, children: [
										jsx(_deepseek_ai_dsh_client_ui_primitives.Checkbox, {
											checked: configureTask === true,
											label: "任务席 单独配置",
											disabled,
											onChange: (checked) => { if (checked === true && useSystem === true) { setRows((prev) => prev.map((row) => ({ ...row, ...effectiveOf(row) }))); setUseSystem(false); } setConfigureTask(checked === true); } // SG-1：继承态下勾单独配置先固化镜像再解锁
										})
									] }),
									jsx("div", { style: S.hint, children: "不勾选时对应席位继承上一级（团队席 ← 主对话，任务席 ← 团队席，只读镜像）；勾选后可独立编辑" })
								] }),
								jsx("div", { style: S.tableWrap, "data-dsh-api-master": "table", children: [
									jsxs("div", { style: S.tableHead, "data-dsh-api-master": "thead", children: [
										jsx("div", { style: S.cellName, children: "API 名称" }),
										jsx("div", { style: S.cellCenter, children: "主对话" }),
										jsx("div", { style: S.cellCenter, children: "团队席" }),
										jsx("div", { style: S.cellCenter, children: "任务席" })
									] }),
									...(loading === true
										? [jsx("div", { style: S.loading, children: "加载中…" })]
										: rows.length === 0
											? [jsx("div", { style: S.hint, "data-dsh-api-master": "empty-state", children: "当前没有已配置凭据的 API" })]
											: rows.map((row) => jsxs("div", { style: S.tableRow, "data-dsh-api-master": "row", "data-api": row.name, children: [
												jsx("div", { style: row.stale ? { ...S.cellName, ...S.staleName } : S.cellName, title: row.stale ? "该 API 已不在当前 providers 清单中（失效条目）" : row.label, children: [
													row.label,
													row.stale ? jsx("span", { style: S.staleTag, children: "（已失效）" }) : null
												] }),
												jsx("div", { style: S.cellCenter, children: jsx(_deepseek_ai_dsh_client_ui_primitives.Checkbox, {
													checked: effectiveOf(row).main, // 继承全局普通池（用户裁决 2026-12-02）
													label: "", title: `${row.name} 主对话${useSystem === true ? "（继承全局普通池）" : ""}`,
													"aria-label": `${row.name} 主对话`,
													disabled,
													onChange: (checked) => { toggleRow(row.name, "main", checked); }
												}) }),
												jsx("div", { style: S.cellCenter, children: jsx(_deepseek_ai_dsh_client_ui_primitives.Checkbox, {
													checked: effectiveOf(row).team, // 团队席默认继承主对话（用户裁决 2026-12-02）
													label: "", title: `${row.name} 团队席`,
													disabled: disabled || configureTeam !== true,
													onChange: (checked) => { toggleRow(row.name, "team", checked); }
												}) }),
												jsx("div", { style: S.cellCenter, children: jsx(_deepseek_ai_dsh_client_ui_primitives.Checkbox, {
													checked: effectiveOf(row).task, // 任务席默认继承团队席（用户裁决 2026-12-02）
													label: "", title: `${row.name} 任务席`,
													disabled: disabled || configureTask !== true,
													onChange: (checked) => { toggleRow(row.name, "task", checked); }
												}) })
											] }, row.name)))
								] })
							] }) })
						] }),
						jsxs("div", { style: S.footer, children: [
							jsx(_deepseek_ai_dsh_client_ui_primitives.Button, { variant: "ghost", size: "sm", disabled, onClick: onReset, children: "重置为默认" }),
							jsx(_deepseek_ai_dsh_client_ui_primitives.Button, { variant: "ghost", size: "sm", disabled, onClick: close, children: "取消" }),
							jsx(_deepseek_ai_dsh_client_ui_primitives.Button, { variant: "primary", size: "sm", disabled, onClick: onSave, children: "保存" })
						] })
					]
				})
			});
			return open === true ? createPortal(dialog, document.body) : null;
		}

		/* ---------- 第二阶段：模型池设置（sidebar.footer.action，root 作用域） ---------- */

		/** 模型池面板专用样式（一阶段 S 已有 mask/panel/header/title/close/body/footer/card/row/hint 等）。 */
		const MP = {
			sectionHead: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", marginBottom: "6px" },
			sectionTitle: { margin: 0, fontSize: "13px", fontWeight: 600 },
			/** 总开关行：不勾＝整行灰（用户原话「可用性采用打勾变灰」：勾选实色、不勾变灰 opacity .45）。 */
			switchRowOn: { display: "flex", alignItems: "center", gap: "8px", padding: "4px 0" },
			switchRowOff: { display: "flex", alignItems: "center", gap: "8px", padding: "4px 0", opacity: "0.45" },
			timeInput: { width: "92px", minWidth: 0, padding: "2px 4px", borderRadius: "4px", border: "1px solid rgba(127,127,127,0.35)", backgroundColor: "transparent", color: "inherit", fontSize: "12px" },
			poolRow: { display: "flex", alignItems: "center", gap: "8px", padding: "4px 0" },
			poolName: { flex: "1 1 auto", minWidth: 0, fontSize: "13px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
			arrowBtn: { flex: "none", width: "24px", height: "24px", borderRadius: "5px", border: "none", backgroundColor: "transparent", color: "inherit", cursor: "pointer", fontSize: "13px", lineHeight: "1", opacity: 0.75 },
			delBtn: { flex: "none", width: "24px", height: "24px", borderRadius: "5px", border: "none", backgroundColor: "transparent", color: "inherit", cursor: "pointer", fontSize: "14px", lineHeight: "1", opacity: 0.7 },
			badge: { flex: "none", fontSize: "11px", padding: "1px 6px", borderRadius: "9px", border: "1px solid rgba(127,127,127,0.3)", whiteSpace: "nowrap" },
			addRow: { display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" },
			select: { padding: "2px 4px", borderRadius: "4px", border: "1px solid rgba(127,127,127,0.35)", backgroundColor: "transparent", color: "inherit", fontSize: "12px", maxWidth: "180px" },
			textInput: { padding: "2px 6px", borderRadius: "4px", border: "1px solid rgba(127,127,127,0.35)", backgroundColor: "transparent", color: "inherit", fontSize: "12px", minWidth: "120px" },
		/** Preset 映射行三选一：分段按钮组（role=radiogroup），外框与 select/textInput 同色边。 */
		kindGroup: { flex: "none", display: "flex", alignItems: "center", border: "1px solid rgba(127,127,127,0.35)", borderRadius: "6px", overflow: "hidden" },
		kindBtn: { padding: "2px 9px", border: "none", backgroundColor: "transparent", color: "inherit", fontSize: "12px", lineHeight: "18px", cursor: "pointer", opacity: 0.7 },
		kindBtnOn: { padding: "2px 9px", border: "none", backgroundColor: "rgba(127,127,127,0.18)", color: "inherit", fontSize: "12px", lineHeight: "18px", cursor: "pointer", opacity: 1, fontWeight: 600 },
		kindBtnDivider: { borderLeft: "1px solid rgba(127,127,127,0.28)" },
		/** 添加行就地校验提示（空名／重复名；红字，同 S.error 色）。 */
		inlineError: { fontSize: "12px", color: "#c0392b" },
		};

		/** 只读状态徽标文案/颜色映射（pool 行尾展示总开关的当前判定，只读不可编辑——避免两处编辑）。 */
		function switchBadgeColor(state) {
			switch (state) {
				case "on": return { color: "#27ae60", borderColor: "rgba(39,174,96,0.5)" };
				case "off": return { color: "#c0392b", borderColor: "rgba(192,57,43,0.5)" };
				case "window": return { color: "#b8860b", borderColor: "rgba(184,134,11,0.5)" };
				case "pool-unchecked": return { color: "inherit", borderColor: "rgba(127,127,127,0.3)" };
				default: return { color: "inherit", borderColor: "rgba(127,127,127,0.3)" };
			}
		}
		function switchBadgeText(state) {
			switch (state) {
				case "on": return "可用";
				case "off": return "已关闭";
				case "window": return "非时段";
				case "pool-unchecked": return "未勾选";
				default: return "未登记";
			}
		}

		/** 侧栏底部入口按钮（sidebar.footer.action，root 作用域；ownerProps 只有 wide）。 */
		function ModelPoolButton(props) {
			const [open, setOpen] = react.useState(modelSurface.open);
			react.useEffect(() => subscribeSet(modelSurface.openListeners, setOpen), []);
			return jsxs(_deepseek_ai_dsh_client_ui_primitives.Button, {
				variant: "ghost",
				size: "sm",
				title: "模型池设置",
				onClick: () => { modelSurface.setOpen(true); },
				"data-dsh-model-pool": "entry",
				children: props && props.wide === true
					? [jsx("span", { style: { whiteSpace: "nowrap" }, children: "模型池设置" })]
					: [jsx("span", { style: { whiteSpace: "nowrap" }, children: "池" })]
			});
		}

		/**
		 * 模型池设置面板（全局面板，独立浮层：portal 到 body，照一阶段 mask/panel 形态）。
		 * hook 顺序（供测试 cells 索引）：life/open/loading/error/toast/apiSwitches/pools/
		 * allowedSource/allowedRevision/syncHint/busy/addKind/addProvider/addModel/switchProvider/
		 * providers/dragFrom/dragOver/presetMap/presetLoaded/presetDirty/presetAddName/presetAddKind/
		 * presetNotice/presetCandidates（19-25；新增 hook 一律追加在尾部以保既有索引）。
		 */
		function ModelPoolDialog() {
			const life = useLife();
			const [open, setOpen] = react.useState(modelSurface.open);
			const [loading, setLoading] = react.useState(false);
			const [error, setError] = react.useState(null);
			const [toast, setToast] = react.useState(null);
			const [apiSwitches, setApiSwitches] = react.useState([]);
			const [pools, setPools] = react.useState({ logic: [], normal: [], multimodal: [] });
			const [allowedSource, setAllowedSource] = react.useState("none");
			const [allowedRevision, setAllowedRevision] = react.useState(undefined);
			const [syncHint, setSyncHint] = react.useState("");
			const [busy, setBusy] = react.useState(false);
			const [addKind, setAddKind] = react.useState("logic");
			const [addProvider, setAddProvider] = react.useState("");
			const [addModel, setAddModel] = react.useState("");
			const [switchProvider, setSwitchProvider] = react.useState("");
			const [providers, setProviders] = react.useState([]);
			/** HTML5 拖放会话态：dragFrom=源行 {kind,index}（拖动中被拖行透明度 .5）；dragOver=当前落点行
			 *  {kind,index}（顶部 2px 高亮线＋浅底色）。三池以 kind 隔离，跨池不承接。 */
			const [dragFrom, setDragFrom] = react.useState(null);
			const [dragOver, setDragOver] = react.useState(null);
			/** Preset 任务类型映射节编辑态（新增 hook 一律排在 dragOver 之后，保持既有 cells 索引 0-18 不变）。 */
			const [presetMap, setPresetMap] = react.useState({});
			/** presetTaskMap.get 成功过（编辑态是服务端镜像，保存时整表写回）。 */
			const [presetLoaded, setPresetLoaded] = react.useState(false);
			/** 用户改过本节（true 时即使未加载成功也写回——用户意图优先；未加载且未改动则不发 set，防空表覆盖）。 */
			const [presetDirty, setPresetDirty] = react.useState(false);
			const [presetAddName, setPresetAddName] = react.useState("");
			/** 新映射默认类型（逻辑型：用户裁决 2「逻辑型按 agentPreset 映射」为主用例）。 */
			const [presetAddKind, setPresetAddKind] = react.useState(POOL_KINDS[0]);
			/** 添加行就地校验提示（空名／重复名）；null=无。 */
			const [presetNotice, setPresetNotice] = react.useState(null);
			/** agentPreset 候选（presets.list）：source='host' 时挂 datalist 可选可手输，否则纯文本输入。 */
			const [presetCandidates, setPresetCandidates] = react.useState({ source: "unavailable", list: [] });
			/** 当前选项卡（TAB_ITEMS 的 id）：默认逻辑型。切换时不卸载弹层状态，草稿因此不丢。 */
			const [activeTab, setActiveTab] = react.useState(TAB_ITEMS[0].id);
			/** 有未保存改动：任一池、开关表或映射被改过即置 true；底部显示提示，关闭时二次确认。 */
			const [dirty, setDirty] = react.useState(false);
			/** 弹层容器 ref（B 席审查高危 #1/#2 修复：打开时接管焦点、Tab 焦点陷阱、ESC 关闭）。 */
			const dialogRef = react.useRef(null);
			/** 关闭前的焦点归还目标：打开时记下 activeElement，关闭时还回去（键盘用户不丢位置）。 */
			const returnFocusRef = react.useRef(null);
			/** 生效预览用：已配会话池的对话清单、选中的对话、选中的席位列（main/team/task）。 */
			const [sessionPools, setSessionPools] = react.useState([]);
			const [previewSessionId, setPreviewSessionId] = react.useState("");
			const [previewSeat, setPreviewSeat] = react.useState("main");

			react.useEffect(() => {
				const off = subscribeSet(modelSurface.openListeners, (next) => {
					setOpen(next);
					if (next === false) modelSurface.setOpen(false);
				});
				return off;
			}, []);

			/** 焦点管理（B 席审查高危 #1/#2）：打开时把焦点移进弹层（落在选中的选项卡），关闭时还回原处；
			 *  弹层内 Tab/Shift+Tab 在可聚焦元素间循环（焦点陷阱，不逃逸到背景页）；Esc 触发 close（走脏状态确认）。 */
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
			}, [open, dirty]); // QA FAIL #3 修复：依赖加 dirty，每次脏状态变化重新注册监听，闭包读到最新 close

			/** 打开时并行拉 modelPool.get＋allowedModels.get＋providers.list＋presetTaskMap.get＋presets.list 并初始化编辑态。 */
			react.useEffect(() => {
				if (open !== true) return undefined;
				let active = true;
				(async () => {
					setLoading(true);
					setError(null);
					setToast(null);
					const [poolResult, allowedResult, providersResult, presetResult, candidatesResult, sessionsResult] = await Promise.all([
						callApi("modelPool.get", {}),
						callApi("allowedModels.get", {}),
						callApi("providers.list", {}),
						callApi("presetTaskMap.get", {}),
						callApi("presets.list", {}),
						callApi("pool.list", {})
					]);
					if (!active || life.cancelled) return;
					setLoading(false);
					const stored = poolResult.ok === true ? poolResult.data : null;
					const allowedView = allowedResult.ok === true ? allowedResult.data : null;
					const providerRows = providersResult.ok === true && Array.isArray(providersResult.data) ? providersResult.data : [];
					if (!poolResult.ok) setError((prev) => prev ?? poolResult.error);
					if (!allowedResult.ok) setError((prev) => prev ?? allowedResult.error);
					if (!providersResult.ok) setError((prev) => prev ?? providersResult.error);
					if (!presetResult.ok) setError((prev) => prev ?? `Preset 任务类型映射加载失败：${presetResult.error}`);
					setPresetMap(initPresetTaskMap(presetResult.ok === true ? presetResult.data : null));
					setPresetLoaded(presetResult.ok === true);
					setPresetDirty(false);
					setDirty(false);
					setPresetNotice(null);
					setPresetCandidates(initPresetCandidates(candidatesResult.ok === true ? candidatesResult.data : null));
					setSessionPools(sessionsResult.ok === true && Array.isArray(sessionsResult.data) ? sessionsResult.data : []);
					setProviders(providerRows);
					const next = initModelPoolState(stored, allowedView, providerRows);
					setApiSwitches(next.apiSwitches);
					setPools(next.pools);
					setAllowedSource(next.allowedSource);
					setAllowedRevision(next.allowedRevision);
					setSyncHint(next.syncHint);
					if (providerRows.length > 0) {
						if (!providerRows.some((p) => p.id === addProvider) && addProvider === "") setAddProvider(providerRows[0].id);
						if (!providerRows.some((p) => p.id === switchProvider) && switchProvider === "") setSwitchProvider(providerRows[0].id);
					}
				})();
				return () => { active = false; };
			}, [open, life]); // eslint-disable-line react-hooks/exhaustive-deps

			const close = () => {
				/** 有未保存改动时二次确认：防误触关闭丢掉刚配的池或映射。 */
				if (dirty === true && typeof window !== "undefined" && typeof window.confirm === "function") {
					if (window.confirm("有未保存的改动，确定关闭？") !== true) return;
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
				const payload = buildModelPoolPayload({ apiSwitches, pools });
				/** Preset 映射：加载成功（编辑态是服务端镜像）或用户改过本节才写回；两者皆否不发 set——
				 *  get 失败时编辑态为空表，盲写会用空表覆盖服务端映射。用户改过本节（dirty）且 get 失败时，
				 *  拒绝保存映射并明示原因（2026-12-02 语义审查 C#4：原实现会以「空表＋新增」覆盖服务端全量映射）。 */
				const presetUnsafeOverwrite = presetLoaded !== true && presetDirty === true;
				const savePreset = presetLoaded === true || (presetDirty === true && presetUnsafeOverwrite !== true);
				const [savedPool, savedAllowed, savedPreset] = await Promise.all([
					callApi("modelPool.set", { apiSwitches: payload.apiSwitches, pools: payload.pools }),
					callApi("allowedModels.set", {
						allowedModels: exportAllowedModelsFromPool(payload.pools.normal),
						enabled: true,
						revision: allowedRevision,
					}),
					savePreset ? callApi("presetTaskMap.set", buildPresetTaskMapPayload(presetMap)) : Promise.resolve(null)
				]);
				life.inflight = false;
				if (life.cancelled) return;
				setBusy(false);
				if (!savedPool.ok) {
					const parts = [`模型池未保存：${savedPool.error}`];
					if (savedAllowed && savedAllowed.ok === true) parts.push("普通池已写回宿主（allowedModels.set 成功）");
					if (savedAllowed && savedAllowed.ok !== true) parts.push(`普通池写回失败：${savedAllowed.error}`);
					if (savedPreset && savedPreset.ok === true) parts.push("Preset 映射已保存");
					if (savedPreset && savedPreset.ok !== true) parts.push(`Preset 映射未保存：${savedPreset.error}`);
					setError(parts.join("；"));
					return;
				}
				if (presetUnsafeOverwrite === true) {
					/** get 失败＋用户改了映射：模型池照存，映射拒存并讲清后果与出路（重开面板加载成功后再保存）。 */
					const parts = [`Preset 任务类型映射未保存：服务端读取失败时保存会以当前编辑态覆盖服务端全量映射。`];
					if (savedAllowed && savedAllowed.ok !== true) parts.push(`普通池写回失败：${savedAllowed.error}`);
					setError(parts.join("") + " 其他改动已保存。重新打开面板待映射加载成功后再改映射。");
					return;
				}
				if (savedPreset && !savedPreset.ok) {
					const parts = [`Preset 任务类型映射未保存：${savedPreset.error}`];
					if (savedAllowed && savedAllowed.ok === true) parts.push("模型池已保存；普通池已写回宿主");
					if (savedAllowed && savedAllowed.ok !== true) parts.push(`模型池已保存；普通池写回失败：${savedAllowed.error}`);
					setError(parts.join("；"));
					return;
				}
				if (savedAllowed && savedAllowed.ok !== true) {
					/** 模型池与映射都成功、仅宿主写回失败：明示已保存范围与失败项，不给「全成功」假象。 */
					setError(`普通池写回宿主失败：${savedAllowed.error}（模型池与 Preset 映射已保存在本插件存储）`);
					return;
				}
				if (savedPreset && savedPreset.ok) {
					setPresetDirty(false);
					setPresetLoaded(true);
				}
				const t = `已保存（${new Date(savedPool.data?.updatedAt ?? Date.now()).toLocaleTimeString()}）。`;
				const presetNote = savedPreset && savedPreset.ok ? "；Preset 任务类型映射已保存" : "";
				if (savedAllowed.ok === true && savedAllowed.data?.written === true) {
					setToast(`${t} 普通池已写回宿主 subagent-model-selection-settings（双向同步）${presetNote}`);
				} else {
					const reason = savedAllowed.ok === true && savedAllowed.data?.message
						? savedAllowed.data.message
						: (savedAllowed.error ?? "宿主 settings 端点不可用");
					setToast(`${t} ${reason}（仅本插件存储，需手动同步）${presetNote}`);
				}
				setDirty(false);
				setTimeout(() => { if (!life.cancelled) setToast(null); }, 7000);
			};

			const onAddSwitch = () => {
				setApiSwitches((prev) => addApiSwitch(prev, switchProvider));
				setDirty(true);
			};
			const onAddModel = (kind) => {
				const entry = { provider: addProvider, model: addModel.trim() };
				setPools((prev) => addPoolEntry(prev, kind, entry));
				if (addModel.trim() !== "") setAddModel("");
				setDirty(true);
			};
			const onMove = (kind, index, dir) => { setPools((prev) => movePoolEntry(prev, kind, index, dir)); setDirty(true); };
			const onRemove = (kind, index) => { setPools((prev) => removePoolEntry(prev, kind, index)); setDirty(true); };
			const onTogglePool = (kind, index, checked) => { setPools((prev) => togglePoolEntry(prev, kind, index, checked)); setDirty(true); };
			/** Preset 映射：三选一变更／删除（纯函数产新表；标 dirty 以便保存时写回）。 */
			const onPresetKind = (name, kind) => {
				if (disabled) return;
				setPresetMap((prev) => setPresetMappingKind(prev, name, kind));
				setPresetDirty(true);
				setDirty(true);
			};
			const onRemovePreset = (name) => {
				if (disabled) return;
				setPresetMap((prev) => removePresetMapping(prev, name));
				setPresetDirty(true);
				setDirty(true);
			};
			/** Preset 映射：添加（空名／重复名拒绝并就地提示；成功清空输入与提示）。 */
			const onAddPreset = (kind) => {
				if (disabled) return;
				const result = addPresetMapping(presetMap, presetAddName, kind);
				if (!result.ok) {
					setPresetNotice(result.error);
					return;
				}
				setPresetMap(result.map);
				setPresetDirty(true);
				setDirty(true);
				setPresetNotice(null);
				setPresetAddName("");
			};

			/** HTML5 拖放：系统拖拽自带 dragstart 图像，行内状态仅做 UI 反馈（源行透明度 .5、
			 *  落点行顶部高亮线）；落点执行 dropPoolEntry（arrayMove）。跨 kind 不承接（互不影响）。 */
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
			const switchRow = (sw) => {
				const range = typeof sw.window === "string" && sw.window !== "" ? sw.window.split(/[-–]/) : [];
				const from = range.length === 2 ? range[0] : "";
				const to = range.length === 2 ? range[1] : "";
				return jsxs("div", {
					style: sw.enabled === true ? MP.switchRowOn : MP.switchRowOff,
					"data-dsh-model-pool": "switch-row",
					"data-provider": sw.provider,
					key: sw.provider,
					children: [
						jsx("span", { style: { ...MP.poolName, opacity: sw.stale === true ? 0.6 : undefined }, title: sw.provider, children: sw.provider }),
						// QA 实测 FAIL #6 修复：宿主 primitives.Checkbox 把 aria-label 吞掉（只把 title 放到 <label>，input 上 aria-label=null），
						// 读屏软件读不出是哪个 provider。改用原生 checkbox，aria-label 直落 input。
						jsx("input", {
							type: "checkbox",
							checked: sw.enabled === true,
							title: `${sw.provider} 可用性`,
							"aria-label": `${sw.provider} 可用性`,
							disabled: disabled,
							"data-dsh-model-pool": "switch-checkbox",
							onChange: (event) => { setApiSwitches((prev) => toggleApiSwitch(prev, sw.provider, event.target.checked === true)); setDirty(true); }
						}),
						jsx("input", { type: "time", style: MP.timeInput, value: from, title: "起始时刻（留空＝全天）", "aria-label": `${sw.provider} 可用起始时刻`, onChange: (e) => { setApiSwitches((prev) => setApiWindow(prev, sw.provider, e.target.value, to)); setDirty(true); }, disabled: disabled }),
						jsx("span", { style: { opacity: 0.6 }, children: "–" }),
						jsx("input", { type: "time", style: MP.timeInput, value: to, title: "结束时刻（留空＝全天）", "aria-label": `${sw.provider} 可用结束时刻`, onChange: (e) => { setApiSwitches((prev) => setApiWindow(prev, sw.provider, from, e.target.value)); setDirty(true); }, disabled: disabled })
					]
				});
			};

			/** 任务池行（provider · model ＋ 只读状态徽标 ＋ ▲▼ ＋ 删除；可鼠标拖拽重排，▲▼ 保留作键盘/触屏替代）。 */
			const poolRow = (kind, entry, index) => {
				const state = apiSwitchState(apiSwitches, entry.provider);
				/** 亮/灰口径（用户 2026-12-02）：池页勾选 ∧ 总开关当前可用，两者都满足才算可用；否则整行变灰。 */
				const checked = entry.enabled !== false;
				const lit = checked && state === "on";
				const badgeState = checked ? state : "pool-unchecked";
				const badgeStyle = { ...MP.badge, ...switchBadgeColor(badgeState) };
				const draggingThis = dragFrom != null && dragFrom.kind === kind && dragFrom.index === index;
				const dropOnThis = dragOver != null && dragOver.kind === kind && dragOver.index === index && !draggingThis;
				const rowStyle = {
					...MP.poolRow,
					...(lit ? null : { opacity: 0.5 }),
					...(draggingThis ? { opacity: 0.4 } : null),
					...(dropOnThis ? { boxShadow: "inset 0 2px 0 0 rgba(39,174,96,0.95)", backgroundColor: "rgba(39,174,96,0.06)" } : null),
				};
				const rowProps = {
					draggable: disabled ? false : true,
					onDragStart: onDragStart(kind, index),
					onDragOver: onDragOver(kind, index),
					onDrop: onDrop(kind, index),
					onDragEnd,
					...(draggingThis ? { "data-dragging": "true" } : null),
					...(dropOnThis ? { "data-drop-target": "true" } : null),
				};
				return jsxs("div", {
					...rowProps,
					style: rowStyle,
					"data-dsh-model-pool": "pool-row",
					"data-kind": kind,
					"data-index": index,
					key: `${kind}:${index}:${entry.provider}:${entry.model}`,
					children: [
						jsx(_deepseek_ai_dsh_client_ui_primitives.Checkbox, {
							checked,
							label: "",
							title: checked
								? `已在${POOL_LABELS[kind]}启用（取消勾选则保留顺序但不参与队列）`
								: `未在${POOL_LABELS[kind]}启用（勾选后参与队列）`,
							disabled: disabled,
							onChange: (next) => { onTogglePool(kind, index, next); }
						}),
						jsx("span", { style: MP.poolName, title: `${entry.provider} · ${entry.model}`, children: `${entry.provider} · ${entry.model}` }),
						jsx("span", { style: badgeStyle, title: checked ? `总开关判定：${switchBadgeText(state)}（在 API 总开关页修改）` : "池页未勾选：本行不参与队列（勾选后还需总开关可用）", children: switchBadgeText(badgeState) }),
						jsx("button", { type: "button", style: MP.arrowBtn, title: "上移", "aria-label": `上移 ${entry.provider} · ${entry.model}`, disabled: disabled || index === 0, onClick: () => onMove(kind, index, -1), children: "▲" }),
						jsx("button", { type: "button", style: MP.arrowBtn, title: "下移", "aria-label": `下移 ${entry.provider} · ${entry.model}`, disabled: disabled || index === (Array.isArray(pools?.[kind]) ? pools[kind].length : 0) - 1, onClick: () => onMove(kind, index, +1), children: "▼" }),
						jsx("button", { type: "button", style: MP.delBtn, title: "删除该行", "aria-label": `从${POOL_LABELS[kind]}删除 ${entry.provider} · ${entry.model}`, disabled: disabled, onClick: () => onRemove(kind, index), children: "×" })
					]
				});
			};

			/** Preset 映射行（preset 名＋三选一 radiogroup＋删除）。primitives 无 Select（宿主 62 个 UI 插件用法里
			 *  未见 primitives.Select），按任务书回落为三个带 aria 的按钮（role=radio＋aria-checked），视觉沿用池行。 */
			const presetMapRow = (name, kind) => jsxs("div", {
				style: MP.poolRow,
				"data-dsh-model-pool": "preset-row",
				"data-preset": name,
				key: name,
				children: [
					jsx("span", { style: MP.poolName, title: name, children: name }),
					jsxs("div", { role: "radiogroup", "aria-label": `${name} 任务类型`, style: MP.kindGroup, "data-dsh-model-pool": "preset-kind-group", children: POOL_KINDS.map((k, i) => jsx("button", {
						type: "button",
						role: "radio",
						"aria-checked": kind === k,
						"aria-label": `${name} ${PRESET_KIND_LABELS[k]}`,
						style: { ...(kind === k ? MP.kindBtnOn : MP.kindBtn), ...(i > 0 ? MP.kindBtnDivider : null) },
						title: `${name} → ${POOL_LABELS[k]}`,
						disabled: disabled,
						"data-kind": k,
						onClick: () => onPresetKind(name, k),
						children: PRESET_KIND_LABELS[k]
					})) }),
					jsx("button", { type: "button", style: MP.delBtn, title: "删除该映射", "aria-label": `删除 ${name} 的映射`, disabled: disabled, onClick: () => onRemovePreset(name), children: "×" })
				]
			});
			const presetEntries = Object.entries(presetMap && typeof presetMap === "object" ? presetMap : {});
			/** 候选下拉只列尚未映射的 preset（已映射者再添会被拒绝，直接不列以免误导）。 */
			const candidateOptions = (Array.isArray(presetCandidates?.list) ? presetCandidates.list : []).filter((p) => !Object.prototype.hasOwnProperty.call(presetMap, p));
			const hasCandidates = presetCandidates?.source === "host" && candidateOptions.length > 0;

			/** 选项卡栏（role=tablist）：左右方向键循环切换；未保存的改动留在弹层状态里，切页不丢。 */
			const tabBar = jsx("div", {
				role: "tablist",
				"aria-label": "模型池设置分区",
				style: S.tabBar,
				"data-dsh-model-pool": "tablist",
				children: TAB_ITEMS.map((item) => jsx("button", {
					key: item.id,
					type: "button",
					role: "tab",
					id: `mp-tab-${item.id}`,
					"aria-selected": activeTab === item.id,
					"aria-controls": `mp-panel-${item.id}`,
					tabIndex: activeTab === item.id ? 0 : -1,
					style: activeTab === item.id ? S.tabOn : S.tab,
					"data-dsh-model-pool": "tab",
					"data-tab": item.id,
					onClick: () => { setActiveTab(item.id); },
					onKeyDown: (event) => {
						if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
						event.preventDefault();
						const order = TAB_ITEMS.map((t) => t.id);
						const at = order.indexOf(activeTab);
						const next = event.key === "ArrowRight" ? (at + 1) % order.length : (at - 1 + order.length) % order.length;
						setActiveTab(order[next]);
						// B 席审查高危 #3：方向键切换后焦点跟随到新选项卡（原实现焦点滞留在 tabIndex=-1 的旧按钮，再按 Tab 跳回文档顶）
						const target = event.currentTarget.parentElement?.querySelector(`[data-tab="${order[next]}"]`);
						if (target && typeof target.focus === "function") target.focus();
					},
					children: item.label
				}))
			});
			/** 选中对话+席位后的会话池允许集：null＝不限制；Set＝仅这些 provider 允许（空 Set＝该列显式全禁）。
			 *  口径与服务端 pool.resolveEffectiveApis 一致：未单独启用 team/task 配置时回落 main 列；
			 *  useSystem=true（使用系统默认）→ 不限制。 */
			const previewAllowSetOf = () => {
				if (previewSessionId === "") return null;
				const row = sessionPools.find((s) => s && s.sessionId === previewSessionId);
				if (!row || row.useSystem === true) return null;
				// 继承链（用户裁决 2026-12-02）：任务席默认继承团队席，团队席默认继承主对话。
				const col = previewSeat === "team" ? (row.configureTeam === true ? "team" : "main")
					: previewSeat === "task" ? (row.configureTask === true ? "task" : row.configureTeam === true ? "team" : "main")
					: "main";
				const set = new Set();
				for (const api of Array.isArray(row.apis) ? row.apis : []) {
					const v = api?.[col];
					if (typeof v === "string" && v !== "") set.add(api.name);
				}
				return set;
			};
			/** 生效预览（只读）：全局池(按序) ∩ 池页勾选 ∩ 总开关 ∩ 会话池列（选定对话与席位时）。 */
			const previewPanel = jsxs("div", { style: S.tabPanel, "data-dsh-model-pool": "preview-panel", children: [
				jsx("div", { style: S.hint, "data-dsh-model-pool": "preview-hint", children: "这是当前配置的计算结果，只读。改配置请到对应选项卡。" }),
				jsxs("div", { style: MP.addRow, "data-dsh-model-pool": "preview-select", children: [
					jsx("span", { style: S.hint, children: "查看对话" }),
					jsx("select", {
						style: MP.select,
						value: previewSessionId,
						onChange: (event) => { setPreviewSessionId(event.target.value); },
						title: "选择一个已配会话池的对话，看会话池把候选收窄成什么",
						"aria-label": "预览对话",
						"data-dsh-model-pool": "preview-session",
						children: [
							jsx("option", { value: "", children: `不选（只看全局池；已配对话 ${sessionPools.length} 个）` }),
							...sessionPools.map((s) => jsx("option", { key: s.sessionId, value: s.sessionId, children: `${String(s.sessionId).slice(0, 8)}…${String(s.sessionId).slice(-4)}` }))
						]
					}),
					jsx("select", {
						style: MP.select,
						value: previewSeat,
						onChange: (event) => { setPreviewSeat(event.target.value); },
						title: "按席位取会话池的哪一列",
						"aria-label": "预览席位",
						"data-dsh-model-pool": "preview-seat",
						children: [
							jsx("option", { value: "main", children: "主对话" }),
							jsx("option", { value: "team", children: "团队席" }),
							jsx("option", { value: "task", children: "任务席" })
						]
					})
				] }),
				...POOL_KINDS.map((kind) => {
					const list = Array.isArray(pools?.[kind]) ? pools[kind] : [];
					const baseUsable = list.filter((entry) => entry.enabled !== false && apiSwitchState(apiSwitches, entry.provider) === "on");
					const allow = previewAllowSetOf();
					const usable = allow === null ? baseUsable : baseUsable.filter((entry) => allow.has(entry.provider));
					const countText = allow === null
						? `可用 ${usable.length} / 共 ${list.length}`
						: `池内可用 ${baseUsable.length} → 过会话池后 ${usable.length}`;
					return jsxs("div", { key: kind, style: S.card, "data-dsh-model-pool": "preview-card", "data-kind": kind, children: [
						jsxs("div", { style: MP.sectionHead, children: [
							jsx("h3", { style: MP.sectionTitle, children: POOL_LABELS[kind] }),
							jsx("span", { style: S.hint, "data-dsh-model-pool": "preview-count", children: countText })
						] }),
						usable.length === 0
							? jsx("div", { style: { ...S.hint, color: "#c0392b" }, role: "alert", "data-dsh-model-pool": "preview-empty", children: allow === null ? "该类任务当前无可用 API" : "该对话下这类任务无可用 API（会话池把候选收窄为空）" })
							: null,
						...usable.map((entry, index) => jsxs("div", { key: `${kind}:${index}:${entry.provider}:${entry.model}`, style: MP.poolRow, "data-dsh-model-pool": "preview-row", children: [
							jsx("span", { style: { ...S.hint, minWidth: "22px" }, children: `#${index + 1}` }),
							jsx("span", { style: MP.poolName, title: `${entry.provider} · ${entry.model}`, children: `${entry.provider} · ${entry.model}` })
						] }))
					] });
				})
			] });

			const title = "模型池设置";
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
							jsx("button", { type: "button", style: S.close, "aria-label": "关闭", onClick: close, children: "×" })
						] }),
						jsxs("div", { style: S.body, children: [
							jsx("div", { style: S.subtitle, children: "最终可用 = 任务池顺序 ∩ 会话池 ∩ 总开关（开启且在时段内）；未映射的 agent 按普通任务处理" }),
							tabBar,
							jsx("div", {
								role: "tabpanel",
								id: `mp-panel-${activeTab}`,
								"aria-labelledby": `mp-tab-${activeTab}`,
								style: S.tabPanel,
								"data-dsh-model-pool": "tabpanel",
								"data-tab": activeTab,
								children: [
							syncHint && (activeTab === "normal" || activeTab === "preview") ? jsx("div", { style: S.hint, "data-dsh-model-pool": "sync-hint", children: syncHint }) : null,
							toast ? jsx("div", { style: S.toast, role: "status", "data-dsh-model-pool": "toast", children: toast }) : null,
							error ? jsx("div", { style: S.error, role: "alert", children: `操作失败：${error}` }) : null,
							activeTab === "switches" ? jsxs("div", { style: S.card, "data-dsh-model-pool": "switches", children: [
								jsxs("div", { style: MP.sectionHead, children: [
									jsx("h3", { style: MP.sectionTitle, children: "API 总开关" }),
								] }),
								jsx("div", { style: S.hint, "data-dsh-model-pool": "switch-hint", children: "必须在这里登记才能用：表非空时，未登记的 provider 一律不可用。勾选＝启用，取消后该类 API 在三类任务池同时失效（主对话手选仍可用）。时段留空＝全天，可跨零点（如 22:00 到 08:00）。" }),
								loading === true
									? jsx("div", { style: S.loading, children: "加载中…" })
									: null,
								!Array.isArray(apiSwitches) || apiSwitches.length === 0
									? jsx("div", { style: S.hint, children: "暂无总开关。先从下方「添加 API 开关」登记 provider。" })
									: null,
								...(Array.isArray(apiSwitches) ? apiSwitches.map(switchRow) : []),
								jsxs("div", { style: MP.addRow, children: [
									jsx("select", { style: MP.select, value: switchProvider, disabled: disabled, onChange: (e) => { setSwitchProvider(e.target.value); }, "data-dsh-model-pool": "add-switch-select", children: Array.isArray(providers) ? providers.map((p) => jsx("option", { key: p.id, value: p.id, children: p.name ?? p.id })) : [] }),
									jsx(_deepseek_ai_dsh_client_ui_primitives.Button, { variant: "ghost", size: "sm", disabled: disabled || switchProvider === "", onClick: onAddSwitch, children: "添加 API 开关" })
								] })
							] }) : null,
							activeTab !== "switches" && activeTab !== "preview" ? jsxs("div", { style: S.card, "data-dsh-model-pool": "pools", children: [
								jsx("h3", { style: MP.sectionTitle, children: `${POOL_LABELS[activeTab]}用的 API（按顺序尝试；可用性由总开关统一管理）` }),
								...POOL_KINDS.filter((kind) => kind === activeTab).map((kind) => {
									const list = Array.isArray(pools?.[kind]) ? pools[kind] : [];
									return jsxs("div", { key: kind, style: { display: "flex", flexDirection: "column", gap: "2px", marginTop: "6px" }, "data-dsh-model-pool": "pool-section", "data-kind": kind, children: [
										jsx("div", { style: { fontSize: "12px", opacity: 0.75, marginBottom: "2px" }, children: list.length === 0 ? "按顺序尝试" : `按顺序尝试，共 ${list.length} 项` }),
										list.length === 0
											? jsx("div", { style: S.hint, children: "暂无模型" })
											: null,
										...list.map((entry, index) => poolRow(kind, entry, index))
									] });
								})
							] }) : null,
							activeTab !== "switches" && activeTab !== "preview" ? jsxs("div", { style: S.card, "data-dsh-model-pool": "add", children: [
								jsx("h3", { style: MP.sectionTitle, children: "添加 API" }),
								jsxs("div", { style: MP.addRow, children: [
									jsx("select", { style: MP.select, value: addProvider, disabled: disabled, onChange: (e) => { setAddProvider(e.target.value); }, title: "选择 provider", children: providers.map((p) => jsx("option", { key: p.id, value: p.id, children: p.name ?? p.id })) }),
									jsx("input", { type: "text", style: MP.textInput, value: addModel, disabled: disabled, placeholder: "模型 id（如 glm-5）", onChange: (e) => { setAddModel(e.target.value); }, "data-dsh-model-pool": "add-model-input" }),
									jsx(_deepseek_ai_dsh_client_ui_primitives.Button, { variant: "ghost", size: "sm", disabled: disabled || addProvider === "" || addModel.trim() === "", onClick: () => { onAddModel(activeTab); }, children: "加入列表末尾" })
								] })
							] }) : null,
							activeTab !== "switches" && activeTab !== "preview" ? jsxs("div", { style: S.card, "data-dsh-model-pool": "preset-map", children: [
								jsx("h3", { style: MP.sectionTitle, children: `哪些 agent 算${POOL_LABELS[activeTab]}` }),
								jsx("div", { style: S.hint, "data-dsh-model-pool": "preset-map-hint", children: activeTab === "multimodal" ? "多模态按请求内容触发：请求含图片时自动走这个池，通常不需要单独配角色。" : "按 agentPreset 名归类；未列出的 agent 按普通任务处理。" }),
								loading === true
									? jsx("div", { style: S.loading, children: "加载中…" })
									: null,
								loading !== true && presetLoaded !== true
									? jsx("div", { style: S.hint, "data-dsh-model-pool": "preset-map-unloaded", children: "映射尚未从服务端加载成功（原因见上方提示）；未改动本节时保存不会覆盖服务端已有映射" })
									: null,
								loading !== true && presetLoaded === true && presetEntries.filter(([, k]) => k === activeTab).length === 0
									? jsx("div", { style: S.hint, "data-dsh-model-pool": "preset-map-empty", children: `暂无 agent 归到${POOL_LABELS[activeTab]}` })
									: null,
								...presetEntries.filter(([, k]) => k === activeTab).map(([name, kind]) => presetMapRow(name, kind)),
								jsxs("div", { style: MP.addRow, children: [
									jsx("input", {
										type: "text", style: MP.textInput, value: presetAddName, disabled: disabled,
										placeholder: "agentPreset 名", title: "agentPreset 名（如 reviewer），必填；presets.list 可给出候选时可从下拉选",
										...(hasCandidates ? { list: PRESET_CANDIDATES_ID } : null),
										onChange: (e) => { setPresetAddName(e.target.value); setPresetNotice(null); },
										"aria-label": "agentPreset 名",
										"data-dsh-model-pool": "preset-name-input"
									}),
									jsx("select", {
										style: MP.select, value: "", disabled: disabled, title: "从宿主已注册的 agentPreset 里选一个填入左边输入框",
										"aria-label": "选择 agentPreset", "data-dsh-model-pool": "preset-picker",
										onChange: (e) => { const v = e.target.value; if (v !== "") { setPresetAddName(v); setPresetNotice(null); } e.target.value = ""; },
										children: [
											jsx("option", { value: "", children: hasCandidates ? "— 选一个已注册的 agentPreset —" : "（宿主未提供候选列表，直接输入名字）" }),
											...(hasCandidates ? presetCandidates.list.map((p) => { const mapped = Object.prototype.hasOwnProperty.call(presetMap, p); return jsx("option", { key: p, value: p, disabled: mapped, children: mapped ? p + "（已归" + PRESET_KIND_LABELS[presetMap[p]] + "）" : p }); }) : [])
										]
									}),
									jsx(_deepseek_ai_dsh_client_ui_primitives.Button, { variant: "ghost", size: "sm", disabled: disabled, onClick: () => { onAddPreset(activeTab); }, children: "添加映射" })
								] }),
								presetNotice
									? jsx("div", { style: MP.inlineError, role: "alert", "data-dsh-model-pool": "preset-map-notice", children: presetNotice })
									: null
							] }) : null,
							activeTab === "preview" ? previewPanel : null
						]
							})
						] }),
						jsxs("div", { style: S.footer, children: [
							jsx("span", { style: { ...S.footerLeft, ...(dirty === true ? { color: "#b8860b" } : null) }, role: "status", "data-dsh-model-pool": "dirty-hint", children: dirty === true ? "有未保存的改动" : "" }),
							jsx(_deepseek_ai_dsh_client_ui_primitives.Button, { variant: "ghost", size: "sm", disabled, onClick: close, children: "取消" }),
							jsx(_deepseek_ai_dsh_client_ui_primitives.Button, { variant: "primary", size: "sm", disabled, onClick: onSave, children: "保存" })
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
		 * 注册三槽：一阶段两槽（conversation.input.right 入口 + conversation.input.overlay 面板）＋
		 * 二阶段 sidebar.footer.action（模型池设置，root 作用域）。apply 成功即写激活标记。
		 * @param {object} ctx 客户端 cordis ctx（只需 slots）。
		 */
		function apply(ctx) {
			injectFocusRingStyle();
			ctx.slots.inject(ENTRY_SLOT, () => ctx.slots.register({
				name: ENTRY_SLOT,
				id: ENTRY_ID,
				order: 10
			}, ApiPoolButton));
			ctx.slots.inject(OVERLAY_SLOT, () => ctx.slots.register({
				name: OVERLAY_SLOT,
				id: OVERLAY_ID,
				order: 3
			}, ApiPoolDialog));
			ctx.slots.inject(SETTINGS_SLOT, () => ctx.slots.register({
				name: SETTINGS_SLOT,
				id: SETTINGS_ENTRY_ID,
				order: 20,
				label: () => "模型池设置"
			}, ModelPoolButton));
			// 面板挂载点：sidebar.footer.action 是 root 作用域唯一常驻的 list 槽（无 sessionId 依赖）。
			// 面板经 createPortal 渲染到 body（fixed 相对视口），此处内联部分在关闭时返回 null，
			// 不占侧栏布局（与按钮同槽不同 id，互不替换）。
			ctx.slots.inject(SETTINGS_SLOT, () => ctx.slots.register({
				name: SETTINGS_SLOT,
				id: SETTINGS_DIALOG_ID,
				order: 21
			}, ModelPoolDialog));			// per-session surface 生命周期：随插件 fiber 卸载统一清空（照 message-feedback :943-955）
			try {
				ctx.effect?.(() => () => { surfaces.clear(); modelSurface.openListeners.clear(); });
			} catch { /* effect 挂不上不影响槽位注册 */ }
			document.documentElement.dataset.dshApiMaster = "active";
		}

		exports.apply = apply;
		exports.inject = ["slots"];
		exports.buildRequest = buildRequest;
		exports.callApi = callApi;
		exports.ApiPoolButton = ApiPoolButton;
		exports.ApiPoolDialog = ApiPoolDialog;
		exports.ModelPoolButton = ModelPoolButton;
		exports.ModelPoolDialog = ModelPoolDialog;
		exports.initEditState = initEditState;
		exports.initModelPoolState = initModelPoolState;
		exports.buildModelPoolPayload = buildModelPoolPayload;
		exports.toggleApiSwitch = toggleApiSwitch;
		exports.setApiWindow = setApiWindow;
		exports.addApiSwitch = addApiSwitch;
		exports.addPoolEntry = addPoolEntry;
		exports.movePoolEntry = movePoolEntry;
		exports.togglePoolEntry = togglePoolEntry;
		exports.arrayMove = arrayMove;
		exports.dropPoolEntry = dropPoolEntry;
		exports.removePoolEntry = removePoolEntry;
		exports.exportAllowedModelsFromPool = exportAllowedModelsFromPool;
		exports.apiSwitchState = apiSwitchState;
		exports.PRESET_KIND_LABELS = PRESET_KIND_LABELS;
		exports.initPresetTaskMap = initPresetTaskMap;
		exports.addPresetMapping = addPresetMapping;
		exports.setPresetMappingKind = setPresetMappingKind;
		exports.removePresetMapping = removePresetMapping;
		exports.buildPresetTaskMapPayload = buildPresetTaskMapPayload;
		exports.initPresetCandidates = initPresetCandidates;
		exports.surfaceFor = surfaceFor;
		exports.modelSurface = modelSurface;
		exports.API_PATH = API_PATH;
		exports.METHODS = METHODS;
		exports.POOL_KINDS = POOL_KINDS;
		return module.exports;
	}
});
