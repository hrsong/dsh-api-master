# dsh-api-master

dsh-api-master is a plugin for DeepSeek Harness (DSH, an AI coding assistant). It turns the several model APIs you already have configured (different vendors, quotas, strengths) into ordered candidate lists: which API a request uses first and which it falls back to is chosen in a panel.

> [中文](./README.md) | English

## What it does for you

DSH's own model picker selects one provider (the company or platform offering a model API) and one model at a time. With dsh-api-master you can:

| What you want | How it helps |
| --- | --- |
| Keep a conversation going when an API runs out of quota, gets rate-limited, or its key is revoked | Candidates are ordered; when the current one is unavailable the next is tried automatically. The one that succeeds is preferred afterwards in that conversation |
| Use a strong model for reasoning, a cheap one for everyday chat, a vision model for images | Three task types (Logic / General / Multimodal) each have their own candidate list; requests are routed by type |
| Give long-running subagents a cheap model while you chat with an expensive one | Each conversation picks which APIs it may use, independently |
| Use a certain API only when its quota is cheap at night | Add a disabled time window; it is skipped during those hours |
| Have running subagents continue after DSH restarts | On startup the plugin sends a short resume message to interrupted conversations, which carry on from where they stopped |

## How to use it

### Install

One command:

```bash
dsh plugin --profile web add dsh-api-master
```

It installs the package into DSH's web profile (a profile is one DSH runtime configuration) and registers it as a plugin layer. That is all the install does: it does not change DSH settings, your existing provider logins or keys, or DSH's own model picker. The plugin itself has zero dependencies.

### Language

The panel copy follows DSH's interface language and starts out in Chinese; for English, switch DSH to English under "Settings → General → Language" and the panels change immediately (no restart). The switch is live: open panels re-render once, and notices, validation messages and save results change with the rest. Identifiers (provider names, API names, agentPreset names, the `HH:MM` time notation, the `Home`/`End` key names) stay as they are and are not translated.

The plugin ships complete copy for two languages (Chinese and English); in any other language DSH supports, missing entries fall back to English through DSH's own mechanism. Messages produced by the server (for example "the host settings service is unavailable") and the give-up ledger stay in Chinese — this release covers the panel display layer only.

### Start

Start DSH the way you usually do; on the command line that is:

```bash
dsh web
```

### First configuration

Click 「模型池设置」 (Model pool settings) at the bottom of the sidebar. The panel has six tabs across its top row — three task pools, one type mapping, one master-switch list, one preview:

| Tab | What it is and what it does for you |
| --- | --- |
| 逻辑型 / 普通 / 多模态 (Logic / General / Multimodal) | The candidate list for each task type. Only models currently available in DSH settings are listed (a provider you are not logged into, or with no key, does not appear). **If no provider credentials are configured in DSH yet, this page is empty** — configure your providers in DSH settings first, then reopen this panel. Tick to add, drag to reorder. Reasoning goes to Logic, everyday work to General, requests with images go to Multimodal automatically |
| agent 类型映射 (Agent type mapping) | Assign an agent kind (a subagent with a preset role in DSH) to a task type. Unassigned agents are treated as General. You can also change it per conversation: click the type label by the input box, and the panel that opens manages **the current seat only** — use the three "直接指定类型" buttons (same names as the three pool tabs) or type a role; it takes effect on save, and clearing restores automatic determination |
| API 总开关 (API master switches) | Grouped by provider, one row per API. Untick to switch one off entirely; add a 「禁用时段」 (disabled time window) so it is available only at certain hours. Each window has its own disable switch (off means skipped but kept), and a disabled window is drawn as green with diagonal stripes; when you add a new window for the same model its start/end are pre-filled by position from the last values you used |
| 生效预览 (Effective preview) | Read-only. Pick a conversation and a seat (see below) to see which APIs take part and in what order |

Click save when done. To restrict the APIs of one conversation, use the 「本对话 API 权限」 (API permissions for this conversation) entry to the right of the message input box and tick per seat. A seat is one of the three roles in a DSH conversation: the main conversation (you talking to the assistant), the team seat (subagents dispatched by the main conversation), and the task seat (subagents dispatched by other subagents). The entry button also shows which category this conversation currently falls under (逻辑型 / 普通 / 多模态, i.e. logic / general / multimodal), and that label comes from the same classification the actual routing uses.

A few things to know:

- The only models that can appear in a candidate list are those currently available in DSH settings. Remove a model or log out of a provider in DSH and it disappears from the list.
- When nothing is ticked for a task type, requests of that type are sent using DSH's own selection; the plugin stays out of the way.
- A model you pick by hand in a conversation overrides an unticked box, but not a disabled time window.
- On save, the General list is also written to DSH's allowed-models list for subagents (allowedModels), so the two stay consistent.
- The 「停用插件」 (Disable plugin) switch in the top-right corner of the panel: when on, every request is sent the way DSH sends it natively; the panel stays viewable and editable and shows a banner saying the configuration is not in effect.

To place the files by hand, override the config keys (all optional) in your profile's `cordis.patch.yml`:

```yaml
- id: api-master
  config:
    statePath: '<custom>/api-master-pools.json'               # APIs ticked per conversation
    modelPoolStatePath: '<custom>/api-master-model-pools.json' # task candidate lists and switches
    presetTaskMapStatePath: '<custom>/api-master-preset-task-map.json' # agent type mapping
    disableMarkerPath: '<custom>/api-master.disabled'         # disable marker file
    activeLedgerPath: '<custom>/api-master-active-llm'         # ledger of in-flight requests
```

## How to verify it works

1. Start DSH and look for these two lines in the process output: `[api-master] state=<path> exists=<true|false>` and `[api-master] model-pool state=<path> exists=<true|false>`. Seeing them means the plugin loaded, and the path is where its data file lives.
2. Open 「模型池设置」, tick two models on the 「普通」 (General) tab, drag them into an order, and save. After a successful save the process output shows a line `[api-pool] sessions=... modelPool=configured`.
3. Switch to 「生效预览」, pick a conversation and the main-conversation seat; the order shown should match what you dragged.
4. Start a new conversation and send a message; the request is tried in candidate-list order.
5. Click 「停用插件」 in the top-right corner; a red banner 「插件已停用——请求直通原生流」 appears. Click again to re-enable.
6. Look at the type label next to the "API 池" button to the right of the input box: it shows this conversation's role name and the task type it maps to (Logic / General / Multimodal). A brand-new conversation that has not sent any message yet reads "点此设定" (click to set) — click it to assign a type or role to this conversation directly, with no need to send a message first; once saved, the label immediately reads "<type> · 手动" (manual) and applies to the first request this conversation sends. If you leave it unset, the label shows the actual determination after the first message. (In the rare case where the conversation's seat cannot be determined, the panel says so and setting is unavailable; try sending a message and clicking "类型" again.)

The plugin also exposes one HTTP endpoint, `POST /api/api-master/api`, with a body such as `{"method": "...", "params": {...}}`; the panel reads and writes its configuration through it. The method list is in the [design document](https://github.com/hrsong/dsh-api-master/blob/main/docs/DESIGN.md).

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

## Compatibility

- DSH `>= 0.2.2-rc.1`
- Node.js `>= 20`
- DSH's web profile (browser UI)

## More

| Document | Contents |
| --- | --- |
| [Route resolution](./docs/ROUTE_RESOLUTION.md) | The main conversation chooses candidates fresh each time; subagents keep the API that last worked |
| [Design and full HTTP API table](https://github.com/hrsong/dsh-api-master/blob/main/docs/DESIGN.md) | Module responsibilities, method list, full config-key table |
| [Unattended recovery](https://github.com/hrsong/dsh-api-master/blob/main/docs/UNATTENDED_RECOVERY.md) | In-flight request ledger, resume after restart, subagent recovery |
| [Test layout](https://github.com/hrsong/dsh-api-master/blob/main/docs/TESTING.md) | Test suite description |
| [Changelog](./CHANGELOG.md) | Changes per version |
| [Issues](https://github.com/hrsong/dsh-api-master/issues) | Bug reports and feature requests |

## How it was built

This project was developed with AI coding agents: the author defined the requirements, design and acceptance criteria; the implementation and tests were written by AI agents.

## Acknowledgements

Part of the model API credits used during development were sponsored by the Large Model Public Service Platform of the University of Science and Technology of China.

## License

MIT © 2026 hrsong
