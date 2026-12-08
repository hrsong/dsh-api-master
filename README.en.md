# dsh-api-master

Give your DeepSeek Harness an **API dispatch hub**: each conversation gets its own allow-list of APIs, three global task pools decide who goes first, and when one API dies the next one takes over automatically — all of it picked in a sidebar panel, no file editing.

> [中文](./README.md) | English

## What it does for you

DSH natively lets you pick one provider/model at a time. With dsh-api-master you can:

| What you want | How it helps |
| --- | --- |
| Keep a conversation going when an API runs out of quota or gets rate-limited | Switches to the next working API in the order you set; once one succeeds it is remembered and used first next time in that conversation |
| Use a strong reasoner for coding, something cheap for bulk edits, a vision model for images | Three task pools (Logic / Normal / Multimodal) configured separately; requests land in the right one by type |
| Give long-running subagents a cheap model while you chat with an expensive one | Each conversation picks which APIs it may use |
| Have running subagents continue after DSH restarts | They are resumed automatically from where they stopped, not from scratch |

## Getting started

Install with one command:

```bash
dsh plugin --profile web add dsh-api-master
```

DSH has to reload its plugins after that. Restart it the way you usually do; on the command line that is:

```bash
dsh web
```

Then click 「模型池设置」 (Model pool settings) at the bottom of the sidebar. The panel has six tabs, three of which are task pools:

| Tab | What it is — what it does for you |
| --- | --- |
| 逻辑型 / 普通 / 多模态 (Logic / Normal / Multimodal) | One model pool per task type. Each tab lists only the models the gear currently offers (the gear is DSH's own model picker; a provider you are not logged into, or with no credentials, does not show up). Tick to include, drag to reorder. Reasoning goes to Logic, everyday work to Normal, requests with images go to Multimodal automatically |
| agent 类型映射 (Agent type mapping) | Bind a specific agent preset to a pool. Unmapped agents are treated as Normal tasks |
| API 总开关 (API master switches) | Grouped by provider, one row per API; untick to switch the whole API off. Add a 「禁用时段」 (disabled time window) to make it available only at certain hours |
| 生效预览 (Effective preview) | Read-only. Pick a conversation and a seat to see which APIs take part and in what order |

**The gear is the single source of truth.** The only models that can appear in a pool are the ones the gear currently offers. Remove a model from the gear, or log out of a provider, or let its credentials lapse — and it drops out of the pool, with nothing left behind. When no model is ticked in a pool, requests fall through to DSH's own native selection untouched.

Effective set = available in the gear ∩ task-pool order ∩ what that conversation ticked ∩ master switches (on and inside their allowed hours). Everything is clickable; you never have to edit a file.

If you do want to hand-edit, override the config keys in your profile's `cordis.patch.yml`:

```yaml
- id: api-master
  config:
    statePath: '<custom>/api-master-pools.json'              # per-conversation pools
    modelPoolStatePath: '<custom>/api-master-model-pools.json' # global model pools
    disableMarkerPath: '<custom>/api-master.disabled'        # emergency stop marker
```

## How to verify it works

1. After a restart, look for a `[api-master] state=<path> exists=<true|false>` line in the DSH process output — it tells you where the state file lives.
2. Tick a model on any of the 逻辑型 / 普通 / 多模态 tabs, then start a new conversation and send a message — that conversation's requests go through the pool candidates.
3. To see auto-resume: restart DSH; a conversation that had a subagent running receives a `[api-master] 继续` kick message.

The HTTP endpoint is `POST /api/api-master/api` with body `{"method": "...", "params": {...}}`. The full method list is in the [design doc](https://github.com/hrsong/dsh-api-master/blob/main/docs/DESIGN.md).

## What it does not do

- **Does not touch DSH's native model picker** — the panel is a separate entry point; the host's own dropdown is left alone.
- **No cross-conversation load balancing** — each conversation picks its own pool independently.
- **Does not alter request content** — it only decides which API a request goes to; the messages are never touched.
- **No network calls** — routing only, no extra requests to any upstream; zero npm dependencies, Node built-ins only.

## Where the data lives

Three JSON files, all under `$DSH_HOME/data/plugins/api-master/` by default (`~/.dsh` when `DSH_HOME` is not set):

| File | Contents |
| --- | --- |
| `api-master-pools.json` | The APIs ticked for each conversation |
| `api-master-model-pools.json` | The three task pools plus the API master switches and disabled time windows |
| `api-master-preset-task-map.json` | The agent type mapping |

If you run several DSH instances with separate `DSH_HOME`s, each one is a fully independent install: its state lives under its own `$DSH_HOME`, and instances never step on each other. To put them somewhere else, set the `statePath` config keys shown above.

The emergency-stop marker lives at `~/.dsh/api-master.disabled` by default (it does not follow `DSH_HOME`).

## Compatibility

- DSH `>= 0.2.2-rc.1`, Node `>= 20`, web profile.

## More

| Document | Contents |
| --- | --- |
| [Design principles: a restart is a pause, not death](./docs/PRINCIPLES_UNENDING_RUN.md) | The non-negotiable bottom lines of this project |
| [Route resolution chain](./docs/ROUTE_RESOLUTION.md) | The main conversation decides fresh every time; subagents stick to their own last-winning API |
| [Architecture and full HTTP API table](https://github.com/hrsong/dsh-api-master/blob/main/docs/DESIGN.md) | What each lib file is for, method list, full config-key table |
| [Deployment procedure](https://github.com/hrsong/dsh-api-master/blob/main/docs/DEPLOYMENT.md) | Four-gate acceptance and rollback |
| [Unattended recovery](https://github.com/hrsong/dsh-api-master/blob/main/docs/UNATTENDED_RECOVERY.md) | Active-communication ledger, resume after restart, cold recovery of subagents |
| [Test layout](https://github.com/hrsong/dsh-api-master/blob/main/docs/TESTING.md) | Suite descriptions and known infrastructure debt |
| [Changelog](./CHANGELOG.md) | Version history |

## License

MIT © 2026 hrsong
