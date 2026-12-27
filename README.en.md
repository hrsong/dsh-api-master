# dsh-api-master

dsh-api-master is a plugin for DeepSeek Harness (DSH, an AI coding assistant). It turns the several model APIs you already have configured (different vendors, quotas, strengths) into ordered candidate lists: which API a request uses first and which it falls back to is chosen in a panel.

> [中文](./README.md) | English

## What it does for you

DSH's own model picker selects one provider (the company or platform offering a model API) and one model at a time. With dsh-api-master you can:

| What you want | How it helps |
| --- | --- |
| Keep a conversation going when an API runs out of quota, gets rate-limited, or its key is revoked | Candidates are ordered; when the current one is unavailable the next is tried automatically. Subagent conversations keep using the last API that succeeded; the main conversation chooses independently each turn |
| Use a strong model for reasoning, a cheap one for everyday chat, a vision model for images | Three task types (Logic / General / Multimodal) each have their own candidate list; requests are routed by type |
| Give long-running subagents a cheap model while you chat with an expensive one | Each conversation picks which APIs it may use, independently |
| Use a certain API only when its quota is cheap at night | Add a disabled time window; it is skipped during those hours. The window can be paused without deleting it; its start/end times are remembered per slot, so adding a new window fills in the previous values |
| Have running subagents continue after DSH restarts | On startup the plugin sends a short resume message to interrupted conversations, which carry on from where they stopped |
| Keep in-progress goals going after DSH restarts without resuming them by hand | On startup each in-progress goal is checked and re-armed, so the goal loop carries on by itself |

## How to use it

### Install

One command:

```bash
dsh plugin --profile web add dsh-api-master
```

It installs the package into DSH's web profile (a profile is one DSH runtime configuration) and registers it as a plugin layer. That is all the install does: it does not change DSH settings, your existing provider logins or keys, or DSH's own model picker. The plugin itself has zero dependencies.

### Compatibility

The maintainer installed the plugin on each version below and exercised its features one by one (tested on 2026-12-14):

| Version | Tested on | What was tested |
| --- | --- | --- |
| DSH 0.2.2-rc.5 (native) | 2026-12-14 | Install & load, panel, automatic switching, language switching, save & read-back, model-switch records, subagent resume after restart — all verified working |
| DSH 0.2.3-alpha.4 (native) | 2026-12-14 | Install & load, panel, automatic switching, save & read-back, model-switch records, subagent resume after restart — all verified working |
| DSH 0.3.0-rc.1 (native) | 2026-12-14 | Install & load, panel, automatic switching, language switching, save & read-back, model-switch records, subagent resume after restart — all verified working |
| DSH 0.3.0-rc.2 (native) | 2026-12-14 | Install & load, panel, automatic switching, language switching, save & read-back, model-switch records, subagent resume after restart — all verified working |
| USTC TokenWorks 0.3.1 (bundles DSH 0.3.0-rc.1) | 2026-12-16 | Install & load, panel, default-all-ticked on first open, save & read-back, real logged-in model call routed through the pool, automatic switch to the next pool entry when the first is unavailable, subagent resume after restart — tested; weekend schedule: tick/tabs, independent weekday/weekend windows and availability, save & read-back, untick back to default — tested (1.0.11); language switching not verified on TokenWorks |

DSH versions newer than the ones in this table can be installed (the plugin sets no upper version bound), but the maintainer has not tested them yet and makes no compatibility guarantee; the table is updated as each new version passes testing.

### Versions known not to work

| Version | What happens |
| --- | --- |
| DSH 0.2.2-rc.1 through 0.2.2-rc.4 | Everyday features (install, panel, save & read-back) work, but "subagents pick up where they left off after a DSH restart" does not: these DSH versions lack the subagent-resume channel the plugin depends on, and the resume request after a restart is rejected by DSH (it shows in logs as `subagent/delivery-unavailable`). Use DSH 0.2.2-rc.5 or newer |
| DSH 0.2.3-alpha.1 | This DSH version is broken on its own and crashes at startup (even printing its version fails) — unrelated to the plugin; DSH itself is unusable, so the plugin cannot be installed |
| DSH 0.0.1-rc.1 | This DSH version is missing a dependency (it no longer exists on npm), so DSH itself cannot be installed — unrelated to the plugin |

### Installing on USTC TokenWorks

USTC TokenWorks (科大词元工坊) is USTC's custom DeepSeek Harness distribution. Installing the plugin works exactly as on native DSH; either way below:

- From the UI: enter `dsh-api-master` on the sidebar "Plugins" page.
- From the command line: run `dsh.cmd plugin --profile web add dsh-api-master`; `dsh.cmd` lives in the TokenWorks install folder under `resources\runtime\cli\bin\`.

After installing you must **fully quit and restart TokenWorks** before the plugin's panel and background service take effect.

> To create an isolated profile from a template with `--from-default-profile`, the target name must not be a shipped name such as `web` (for example `dsh --profile web --from-default-profile web` is rejected; DSH 0.2.2 and 0.3.x both check this). Omit the flag to let DSH initialize from the template, or pick a custom name, e.g. `dsh --profile myweb --from-default-profile web`.

### Language

The panel copy follows DSH's interface language and starts out in Chinese; for English, switch DSH to English under "Settings → General → Language" and the panels change immediately (no restart). The switch is live: open panels re-render once, and notices, validation messages and save results change with the rest. Identifiers (provider names, API names, agentPreset names, the `HH:MM` time notation, the `Home`/`End` key names) stay as they are and are not translated.

The plugin ships complete copy for two languages (Chinese and English); in any other language DSH supports, missing entries fall back to English through DSH's own mechanism. Messages produced by the server (for example "the host settings service is unavailable") and the give-up ledger stay in Chinese — this release covers the panel display layer only.

### Start

Start DSH the way you usually do; on the command line that is:

```bash
dsh web
```

### First configuration

On first open, every currently available API in the three task pools is ticked by default — it works without any setup; untick the ones you want to exclude and save.

Click 「模型池设置」 (Model pool settings) at the bottom of the sidebar. The panel has six tabs across its top row — three task pools, one type mapping, one master-switch list, one preview:

| Tab | What it is and what it does for you |
| --- | --- |
| 逻辑型 / 普通 / 多模态 (Logic / General / Multimodal) | The candidate list for each task type. Only models currently available in DSH settings are listed (a provider you are not logged into, or with no key, does not appear). **If no provider credentials are configured in DSH yet, this page is empty** — configure your providers in DSH settings first, then reopen this panel. Tick to add, drag to reorder. Reasoning goes to Logic, everyday work to General, requests with images go to Multimodal automatically |
| agent 类型映射 (Agent type mapping) | Assign an agent kind (a subagent with a preset role in DSH) to a task type. The rows on this page are exactly the agent presets currently registered with DSH (read from the system each time the panel opens, so presets added by a newly installed plugin show up on their own; ones that failed to mount are still listed and marked "unavailable") — this plugin keeps no roster of its own, and there is no "add mapping" row: you only change rows, you never add them. Every preset gets an automatic default task type from the feature words in its name (vision/visual/multimodal words → Multimodal; review, audit, analysis, planning, research, test, verification, critic, judge, guard words → Logic; everything else → General; the expert-team mode itself (expert-team) is Logic; only the preset id and system display name count, not the description), so each row has a type out of the box; only the rows you change are saved, and changing a row back to its default restores the automatic choice and removes that entry from the file. Rows of registered presets cannot be deleted; leftover entries for uninstalled presets stay listed and can be deleted. Routing and this page share one source: your change > automatic default > General. One fallback: when a subagent's preset name cannot be found in the system (usually a plugin that failed to register its agent type properly), it defaults to **Logic** instead of failing, and anything you mapped always wins. You can also change it per conversation: click the type label by the input box, and the panel that opens manages **the current seat only** — use the three "直接指定类型" buttons (same names as the three pool tabs) or type a role; it takes effect on save, and clearing restores automatic determination. The type label by the input box follows the agent preset the conversation is actually running right now (including presets switched mid-conversation); a type you assigned manually always wins |
| API 总开关 (API master switches) | Grouped by provider, one row per API, each with a **three-step slider**: left `×` (Hard-disabled — excluded from both automatic candidates and manual selection), middle blank (Unavailable — skipped by automatic candidates, still overridden by manual selection), right `✓` (Available); click any step, drag the handle, or use arrow keys to switch. The handle changes colour with its position (red on the left, yellow in the middle, green on the right) while the track stays neutral. Each model row has two checkboxes: 「独立可用性」 (ticked unlocks that model's slider) and 「独立时段」 (ticked shows that model's own time bar, where you can add disabled windows); both are unticked by default, following the provider. Unticking 「独立时段」 keeps the windows you configured but they stop taking effect, and ticking it again restores them. You can also add a 「禁用时段」 (disabled time window) so it is available only at certain hours. Each window has its own disable switch (off means skipped but kept), and a disabled window is drawn as green with diagonal stripes; when you add a new window for the same model its start/end are pre-filled by position from the last values you used |
| 生效预览 (Effective preview) | Read-only. Pick a conversation and a seat (see below) to see which APIs take part and in what order |

Click save when done. To restrict the APIs of one conversation, use the 本对话 API 权限 (API permissions for this conversation) entry to the right of the message input box and tick per seat. A seat is one of the three roles in a DSH conversation: the main conversation (you talking to the assistant), the team seat (subagents dispatched by the main conversation), and the task seat (subagents dispatched by other subagents). The entry button also shows which category this conversation currently falls under (逻辑型 / 普通 / 多模态, i.e. logic / general / multimodal), and that label comes from the same classification the actual routing uses.

A few things to know:

- The only models that can appear in a candidate list are those currently available in DSH settings. Remove a model or log out of a provider in DSH and it disappears from the list.
- When nothing is ticked for a task type, requests of that type are sent using DSH's own selection; the plugin stays out of the way.
- A model you pick by hand in a conversation overrides the middle "Unavailable" step, but not the left "Hard-disabled" step or a disabled time window.
- On save, when the General list is non-empty it is also written to DSH's allowed-models list for subagents (allowedModels), so the two stay consistent; when the General list is empty, syncing to the host is skipped so creating new sessions is not affected.
- The 「停用插件」 (Disable plugin) switch in the top-right corner of the panel: when on, every request is sent the way DSH sends it natively; the panel stays viewable and editable and shows a banner saying the configuration is not in effect.

### Weekend schedule (optional)

Tick **「启用周末配置」 (Enable weekend schedule)** on the API master switches tab to reveal two tabs — 「默认配置」 (Default) and 「周末配置」 (Weekend). The default schedule applies Monday–Friday; the weekend schedule applies Saturday and Sunday. Ticking the box copies the current default schedule as the starting point for the weekend; afterwards the two sets are edited independently (availability slider, disabled time windows, and each model row's "own availability" / "own windows" checkboxes all have separate weekday/weekend settings). Switching tabs does not affect the other set. Unticking returns to a single default schedule. When the box is not ticked, every request uses the default schedule (identical to the previous release).

To place the files by hand, override the config keys (all optional) in your profile's `cordis.patch.yml`:

```yaml
- id: api-master
  config:
    statePath: '<custom>/api-master-pools.json'               # APIs ticked per conversation
    modelPoolStatePath: '<custom>/api-master-model-pools.json' # task candidate lists and switches
    presetTaskMapStatePath: '<custom>/api-master-preset-task-map.json' # agent type mapping
    disableMarkerPath: '<custom>/api-master.disabled'         # disable marker file
    activeLedgerPath: '<custom>/api-master-active-llm'         # ledger of in-flight requests
    goalLedgerPath: '<custom>/api-master-goals.jsonl'         # ledger of in-progress goals (used to re-arm them after a restart)
```

## How to verify it works

1. Start DSH and look for these two lines in the process output: `[api-master] state=<path> exists=<true|false>` and `[api-master] model-pool state=<path> exists=<true|false>`. Seeing them means the plugin loaded, and the path is where its data file lives.
2. Open 「模型池设置」, tick two models on the 「普通」 (General) tab, drag them into an order, and save. After saving, restart DSH: the process output shows a line `[api-pool] sessions=... modelPool=configured` (printed once at startup attach).
3. Switch to 「生效预览」, pick a conversation and the main-conversation seat; the order shown should match what you dragged.
4. Start a new conversation and send a message; the request is tried in candidate-list order.
5. Click 停用插件 in the top-right corner; a red banner 插件已停用——请求直通原生流 appears. Click again to re-enable.
6. Create a goal in a conversation, then restart DSH: the process output shows `[api-master] 目标续轮：N 个 active 目标已重新武装`, and the goal carries on in that conversation without clicking resume by hand.
7. Look at the type label next to the "API 池" button to the right of the input box: it shows this conversation's role name and the task type it maps to (Logic / General / Multimodal). A brand-new conversation that has not sent any message yet shows the type derived from its current agent preset (the mapped type if the preset has a mapping, otherwise General), and the label follows within seconds when the preset is switched mid-conversation. Click the label to assign a type or role to this conversation directly, with no need to send a message first; once saved, the label immediately reads "<type> · 手动" (manual) and applies to the first request this conversation sends. If you leave it unset, the label shows the actual determination after the first message. (In the rare case where the conversation's seat cannot be determined, the panel says so and setting is unavailable; try sending a message and clicking "类型" again.)

The plugin also exposes one HTTP endpoint, `POST /api/api-master/api`, with a body such as `{"method": "...", "params": {...}}`; the panel reads and writes its configuration through it.

## What it does not do

- It does not change DSH's own model picker; the two are independent.
- No cross-conversation load balancing: each conversation tries its list in order on its own; APIs are not rotated across conversations.
- It does not alter what you write. The only changes it makes to a request are four: ① it decides which API the request goes to; ② it appends a short identity mark (like `[api-master:identity <role>]`) to the end of the first message so that dispatched subagents keep following the same pool rules; ③ it caps `maxTokens` by the limit you set for that API in the panel, and drops `reasoningEffort` when that API does not support the current level (so the upstream does not reject the call); ④ after a DSH restart it adds a resume note to the system prompt of an interrupted conversation. None of these touches your message text or affects the answer.
- It does not manage logins or keys: it only uses providers you have already configured in DSH.
- It makes no network calls of its own: no extra requests, no data sent anywhere.

## When it is not for you

If you have a single model API, or do not need automatic switching between several, this plugin adds nothing for you.

## Where the data lives

Everything is stored in local files, by default under `$DSH_HOME/data/plugins/api-master/` (`DSH_HOME` is the environment variable for DSH's data directory; when unset it is `~/.dsh` in your home directory):

| File or directory | Contents |
| --- | --- |
| `api-master-pools.json` | The APIs ticked for each conversation |
| `api-master-model-pools.json` | The three task candidate lists, the API master switches, disabled time windows |
| `api-master-preset-task-map.json` | The agent type mapping |
| `api-master-pools-active-llm/` | Ledger of in-flight requests, used to resume after a restart |
| `api-master-goals.jsonl` | Ledger of in-progress goals (goal id, round count and process id only — never the objective text), used to re-arm goals after a restart |
| `.dsh_rule_hook_state.json` | Which API the main conversation used (decides what to reuse next time) |
| `.dsh_api_master_registry.json` | Registry of APIs that have been used (per-API availability record) |
| `.dsh_api_master_limits.json` | Self-learned per-API limits |
| `api-master.jsonl` | Abandon ledger (which API was tried and why it was given up) |
| `model-switch-signal.jsonl` | Model-switch signal ledger (when a panel change took effect) |

The disable marker file is `$DSH_HOME/data/plugins/api-master/api-master.disabled` by default, in the same directory as the files above.

When you run several DSH instances with different `DSH_HOME` values, each instance keeps its data in its own directory and they do not affect each other.

### Disable and uninstall

- Temporary disable: the 「停用插件」 switch in the panel, or the environment variable `API_MASTER_DISABLE=1`, or the marker file above. Any one of them disables routing; requests are sent the way DSH sends them natively.
- Uninstall: `dsh plugin --profile web remove dsh-api-master`, then restart DSH. Data files stay where they were; delete them yourself if you do not need them.

## Runtime requirements

- DSH `>= 0.2.2-rc.5` (see Compatibility above for tested versions)
- Node.js `>= 20`
- DSH's web profile (browser UI)

## More

| Document | Contents |
| --- | --- |
| [Route resolution](./docs/ROUTE_RESOLUTION.md) | The main conversation chooses candidates fresh each time; subagents keep the API that last worked |
| [Goal re-arm design](./docs/DESIGN_1.0.20_GOAL_RESUME.md) | How in-progress goals are tracked and re-armed after a restart |
| [Changelog](./CHANGELOG.md) | Changes per version |

## How it was built

This project was developed with AI coding agents: the author defined the requirements, design and acceptance criteria; the implementation and tests were written by AI agents.

## Acknowledgements

Part of the model API credits used during development were sponsored by the Large Model Public Service Platform of the University of Science and Technology of China.

## License

MIT © 2026 hrsong
