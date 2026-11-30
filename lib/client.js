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
		/** 方法名清单（仅供测试与调用方做拼写校验）。 */
		const METHODS = Object.freeze(["pool.get", "pool.set", "providers.list", "pool.clear"]);
		/** 槽位注册 id：入口（conversation.input.right）与面板（conversation.input.overlay）。 */
		const ENTRY_SLOT = "conversation.input.right";
		const OVERLAY_SLOT = "conversation.input.overlay";
		const ENTRY_ID = "api-pool-entry";
		const OVERLAY_ID = "api-pool-dialog";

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
			panel: { position: "relative", display: "flex", flexDirection: "column", width: "min(560px, 92vw)", minWidth: "480px", maxHeight: "84vh", overflow: "hidden", borderRadius: "12px", backgroundColor: "var(--dsw-alias-bg-layer-2, #fff)", color: "var(--dsw-alias-label-primary, inherit)", boxShadow: "0 12px 40px rgba(0,0,0,0.32)" },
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
			loading: { fontSize: "12px", opacity: 0.7 }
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
					const [poolResult, providersResult] = await Promise.all([
						callApi("pool.get", { sessionId }),
						callApi("providers.list", {})
					]);
					if (!active || life.cancelled) return;
					setLoading(false);
					const stored = poolResult.ok === true ? poolResult.data : null;
					if (!poolResult.ok) setError(poolResult.error);
					if (!providersResult.ok) setError((prev) => prev ?? providersResult.error);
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
			const toggleRow = (name, seat, checked) => {
				setRows((prev) => prev.map((row) => (row.name === name ? { ...row, [seat]: checked } : row)));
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
								jsx("div", { style: S.hint, children: useSystem === true ? "勾选时本对话跟随系统默认；下方设置灰显禁用" : "已解锁：可单独配置本对话的 API 权限" })
							] }),
							jsx("div", { style: useSystem === true ? S.disabledBlock : undefined, "data-dsh-api-master": "body", children: jsxs("div", { style: { display: "flex", flexDirection: "column", gap: "12px" }, children: [
								jsxs("div", { style: S.card, children: [
									jsxs("div", { style: S.optionRow, children: [
										jsx(_deepseek_ai_dsh_client_ui_primitives.Checkbox, {
											checked: configureTeam === true,
											label: "团队席 单独配置",
											disabled,
											onChange: (checked) => { setConfigureTeam(checked === true); }
										})
									] }),
									jsxs("div", { style: S.optionRow, children: [
										jsx(_deepseek_ai_dsh_client_ui_primitives.Checkbox, {
											checked: configureTask === true,
											label: "任务席 单独配置",
											disabled,
											onChange: (checked) => { setConfigureTask(checked === true); }
										})
									] }),
									jsx("div", { style: S.hint, children: "不勾选时对应席位继承主对话列（只读镜像）；勾选后可独立编辑" })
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
													checked: row.main === true,
													label: "", title: `${row.name} 主对话`,
													disabled,
													onChange: (checked) => { toggleRow(row.name, "main", checked); }
												}) }),
												jsx("div", { style: S.cellCenter, children: jsx(_deepseek_ai_dsh_client_ui_primitives.Checkbox, {
													checked: configureTeam === true ? row.team === true : row.main === true,
													label: "", title: `${row.name} 团队席`,
													disabled: disabled || configureTeam !== true,
													onChange: (checked) => { toggleRow(row.name, "team", checked); }
												}) }),
												jsx("div", { style: S.cellCenter, children: jsx(_deepseek_ai_dsh_client_ui_primitives.Checkbox, {
													checked: configureTask === true ? row.task === true : row.main === true,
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

		/**
		 * 注册两槽（任务书 §1/§2）：入口按钮进 conversation.input.right，面板进
		 * conversation.input.overlay（primitives.Modal 先例）。apply 成功即写激活标记
		 * document.documentElement.dataset.dshApiMaster="active"（照 super-manager 口径，
		 * 供页面端断言「真的激活了」）。
		 * @param {object} ctx 客户端 cordis ctx（只需 slots）。
		 */
		function apply(ctx) {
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
			// per-session surface 生命周期：随插件 fiber 卸载统一清空（照 message-feedback :943-955）
			try {
				ctx.effect?.(() => () => { surfaces.clear(); });
			} catch { /* effect 挂不上不影响槽位注册 */ }
			document.documentElement.dataset.dshApiMaster = "active";
		}

		exports.apply = apply;
		exports.inject = ["slots"];
		exports.buildRequest = buildRequest;
		exports.callApi = callApi;
		exports.ApiPoolButton = ApiPoolButton;
		exports.ApiPoolDialog = ApiPoolDialog;
		exports.initEditState = initEditState;
		exports.surfaceFor = surfaceFor;
		exports.API_PATH = API_PATH;
		exports.METHODS = METHODS;
		return module.exports;
	}
});
