/**
 * lib/locales/en.mjs — dsh-api-master browser-side copy (English), namespace `api-master`.
 *
 * This file and lib/locales/zh.mjs are the only readable sources of the dictionary. The browser-side
 * module table only resolves synchronous `require` for platform seed words, materialized modules and
 * registered package factories (data files cannot be imported), so lib/client.js embeds a generated copy
 * (ASCII-escaped, between markers). The repo locale sync script keeps the two in step key by key. Edit copy
 * here only, then run:
 *
 * Run the repo locale sync script to regenerate lib/client.js
 *
 * Rules: dotted lowercase keys; interpolation placeholders are written {name} (word characters only)
 * and use the same names on both sides; no U+200B or U+FEFF; identifiers (API, provider, agentPreset,
 * Preset, HH:MM, Home/End, ...) and arrow/math symbols stay as they are; server-side reason enums and
 * raw server error text are not translated here (the front end only shows them as interpolation values).
 * Keys are missing from another language fall back to English (host mechanism).
 */
export const en = Object.freeze({
	// —— Shared vocabulary: task kinds (the three model pool tiers), task pools, seats
	"kind.logic": "Logic",
	"kind.normal": "General",
	"kind.multimodal": "Multimodal",
	"pool.logic": "Logic tasks",
	"pool.normal": "General tasks",
	"pool.multimodal": "Multimodal tasks",
	"seat.main": "Main chat",
	"seat.team": "Team seat",
	"seat.task": "Task seat",

	// —— Entry type label (right of the chat input box)
	"identity.unset": "Click to set",
	"identity.unknown": "Undetermined",
	"identity.manualSuffix": " · manual",
	"identity.roleKind": "{role} · {kind}",
	"identity.hint.unknownSeat": "Type of the current seat (this seat only; other seats are not affected) — the seat of this chat cannot be determined yet, so it cannot be set for now. Send a message and click \"Type\" again",
	"identity.hint.unset": "Click to set the type of the current seat (this seat only; other seats are not affected. A new chat can be set before its first message; it applies to requests sent afterwards)",

	// —— Tabs
	"tab.mapping": "Agent type mapping",
	"switch.title": "API master switch",
	"tab.preview": "Effective preview",

	// —— Shared sentences and fragments
	"common.close": "Close",
	"common.cancel": "Cancel",
	"common.save": "Save",
	"common.loading": "Loading…",
	"common.refreshModels": "Refresh model list",
	"common.actionFailed": "Operation failed: {error}",
	"common.listSep": "; ",
	"common.stale": " (stale)",
	"common.noModel": " (no models)",
	"common.dirty": "Unsaved changes",
	"common.catalogStale": "The model catalog changed; save or discard your edits to refresh",
	"common.confirmClose": "There are unsaved changes. Close anyway?",
	"name.noModel": "{name} (no models)",

	// —— Request layer
	"api.noFetch": "No fetch in this environment; cannot call the api-master endpoint",
	"api.requestFailed": "Request failed: {message}",
	"api.badResponse": "Invalid response format",
	"api.unknownError": "Unknown error",

	// —— General pool / host sync hints
	"sync.settings": "The general pool is synced with the host's subagent-model-selection-settings (saving writes back to the host)",
	"sync.profile": "The general pool comes from the profile config; the host settings service is unavailable, so saving only stores it in this plugin and it must be synced by hand",
	"sync.none": "No host general-pool config was read (the general pool stored in this plugin will be used)",

	// —— Time windows: typed-input validation and "all day"
	"time.allDay": "All day",
	"bound.format": "Format HH:MM",
	"bound.same": "Start and end must differ",

	// —— Entry buttons (right of the chat input box)
	"entry.apiPool": "API pool",
	"entry.typeLabel": "Type: {label}",
	"entry.noSession": "No session id; cannot determine the type",

	// —— API permissions panel for this chat
	"perm.title": "API permissions for this chat …{tail}",
	"perm.subtitle": "Control which APIs this chat can use (by seat): main chat, team seat, task seat. Takes effect for new requests after saving: the request hook filters candidates by this chat's allow list, no restart needed.",
	"perm.saveBlocked": "Keep at least one usable API: unchecking everything would leave this chat unable to send requests",
	"perm.useSystem": "Use system default",
	"perm.inheritHint": "When on, this chat follows the global \"General\" pool; the three columns below show the inherited result (main chat ← global general pool, team seat ← main chat, task seat ← team seat) — changing any column breaks the inheritance. If the global general pool has never been saved, the main chat column follows the host allow list — an empty pool really means \"unrestricted\", not \"all blocked\" (same rule as the model pool tab and the effective preview)",
	"perm.unlockedHint": "Unlocked: this chat configures API permissions on its own",
	"perm.configureTeam": "Team seat: configure separately",
	"perm.configureTask": "Task seat: configure separately",
	"perm.configureHint": "When unticked, the seat inherits from the level above (team seat ← main chat, task seat ← team seat, read-only mirror); tick to edit it independently",
	"perm.colName": "API name",
	"perm.empty": "No APIs with configured credentials yet",
	"perm.staleProvider": "This provider is no longer in the current providers list (stale entry)",
	"perm.staleApi": "This API is no longer in the current providers list (stale entry)",
	"perm.legacyTag": " (legacy provider-level: ticking any column converts it — all of this provider's old ticks are kept as per-API ticks)",
	"perm.legacyTitle": "{provider} {seat} (legacy provider-level: all models of this provider)",
	"perm.legacyAria": "{provider} {seat} (legacy provider-level)",
	"perm.colTitle": "{name} {seat}",
	"perm.inheritSuffix": " (inherits the global general pool; an unsaved pool means unrestricted)",
	"perm.reset": "Reset to default",
	"perm.save.done": "Saved ({time}) — effective for new requests",

	// —— Current seat type panel
	"seatType.title": "Seat type …{tail}",
	"seatType.reading": "Reading…",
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
	"seatType.hintKnown": "The type decides which of \"Logic / General / Multimodal\" this seat draws APIs from (same names and meaning as the three model pool types): use the buttons above to pick directly. You can also type a role name to locate it through the \"Agent type mapping\" tab — unmapped roles count as general. Leave blank = automatic detection; applies to new requests after saving.",
	"seatType.hintUnknown": "The current seat cannot be determined yet (this chat's information is unavailable, or the identity is not main chat / team seat / task seat), so it cannot be set for now. Send a message and click \"Type\" again.",
	"seatType.clear": "Clear (back to auto)",
	"seatType.cleared": "Cleared: back to automatic detection, effective for new requests",
	"seatType.saved": "Saved: {kind} (manual), effective for new requests",

	// —— Status badges / last-call dot / three-step availability slider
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
	"avail.readOnlyTitle": "{owner} availability: {value} (read-only — mirrors the provider / master switch step; change it on the row above)",
	"avail.title": "{owner} availability, three steps: × hard-disabled / blank unavailable / ✓ available. Click a step to switch to it; dragging the handle works too; keyboard ←/→ one step, Home/End to the ends",
	"avail.aria": "{owner} availability (three-step slider)",

	// —— Sidebar entry and model pool panel shell
	"settings.title": "Model pool settings",
	"settings.entryNarrow": "Pool",
	"settings.subtitle": "agents without a mapping count as general tasks",
	"tablist.aria": "Model pool settings sections",
	"kill.label": "Disable plugin",
	"kill.checkboxTitle": "When disabled, every request goes straight to the native stream (pool/switch settings are not applied for now); click again to restore",
	"kill.banner": "Plugin disabled — requests go straight to the native stream; pool/switch settings are not applied for now",
	"kill.toggleFailed": "Failed to toggle the disable switch: {error}",
	"kill.disabledToast": "Plugin disabled: every request goes straight to the native stream and pool/switch settings are not applied for now; switch back to restore",
	"kill.enabledToast": "Plugin restored: the hook intercepts requests by the model pool settings again",
	"silent.label": "Silent retry notices",
	"silent.checkboxTitle": "On by default: attempt and failure notices during API retries are not shown in the chat; untick to show them (does not affect pool/switch features or saving settings)",
	"silent.hint": "On by default; after unticking, attempt and failure notices during API retries are shown in the chat",
	"silent.toggleFailed": "Failed to toggle silent retry notices: {error}",
	"silent.onToast": "Silenced: API attempt notices during retries are no longer shown in the chat",
	"silent.offToast": "Shown again: API attempt notices during retries are back in the chat",

	// —— Save and load results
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

	// —— Time window controls: sliders, typed inputs, window chips, add/remove
	"seg.side.start": "start",
	"seg.side.end": "end",
	"seg.sliderTitle": "Drag to adjust disabled window {index} {side} ({time}); keyboard: ←/→ 5 min, PgUp/PgDn 1 hour",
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

	// —— API master switch tab
	"switch.count": "{count} providers",
	"switch.hint": "Lists every registered API, one row per provider, ticked by default; newly added providers appear at the end. Ticked = enabled, unticked = disabled, and only rows you changed are written. Time bar: green = available, grey hatch = disabled; click \"+ Disabled window\" to add one and drag both ends to move its bounds — several windows are allowed and may cross midnight; no disabled windows = available all day.",
	"switch.empty": "No registered APIs yet",
	"switch.collapseTitle": "Collapse {provider}'s API list",
	"switch.expandTitle": "Expand {provider}'s API list ({count} APIs)",
	"switch.collapseAria": "{provider} {action} API list",
	"switch.actionCollapse": "Collapse",
	"switch.actionExpand": "Expand",

	// —— API rows inside the master switch tab
  "api.availIndep": "Own availability",
  "api.availIndepTitle": "Own availability: tick to set this model's availability separately (unticked = follows the provider master switch)",
  "api.availIndepAria": "{name} own availability (ticking unlocks the slider)",
  "api.windowsIndep": "Own windows",
  "api.windowsIndepTitle": "Own windows: tick to set disabled time windows for this model separately (unticked = follows the provider's windows)",
  "api.windowsIndepAria": "{name} own windows (ticking shows the time bar)",
  "api.sectionCollapseTitle": "Collapse the window editor for {name}",
  "api.sectionExpandTitle": "Expand the window editor for {name}",
  "api.sectionToggleAria": "{name} {action} the window editor",

	// —— Task pool tabs
	"pool.sectionTitle": "APIs for {pool} (fixed positions; drag ⋮⋮ to reorder across providers; ticked = in the pool and in the queue, the row does not move)",
	"pool.countEmpty": "Fixed positions, flat list",
	"pool.count": "{checked} ticked / {total} total (fixed positions: ticking does not move rows; drag ⋮⋮ to reorder across providers)",
	"pool.dragHandle": "Drag to reorder {name}",
	"pool.handleGrabbedTitle": "Picked up (keyboard: ↑/↓ move one place, Enter/Space/Esc put down; the mouse can still drag the whole row)",
	"pool.handleTitle": "Drag to reorder (keyboard: pick up with Enter/Space, then ↑/↓ to move one place and Enter to put down; or Alt+↑/↓ to move one place directly)",
	"pool.checkboxStaleTitle": "{name} (model delisted; cannot be ticked or reordered)",
	"pool.checkboxNoModelTitle": "{provider} lists no models; cannot be ticked",
	"pool.checkedTitle": "Enabled in {pool} (untick to keep its place but leave the queue)",
	"pool.uncheckedTitle": "Not enabled in {pool} (tick to enable in place and join the queue; the row does not move)",
	"pool.checkboxAria": "{name} enabled in {pool}",
	"pool.modelDelisted": " (model delisted)",
	"pool.badgeTitle": "Master switch verdict: {verdict} (change it on the API master switch tab)",
	"pool.badgeUncheckedTitle": "Unticked on the pool tab: this row stays out of the queue (after ticking, the master switch must also be available)",

	// —— Agent type mapping tab (one row per preset in the host registry; defaults follow feature words, users only change them)
	"preset.heading": "How agents map to task types",
	"preset.hint": "Every agent registered with the system gets a default task type from the feature words in its name (vision/multimodal → multimodal; review, analysis, planning, testing and guard roles → logic; everything else → general). Only the rows you change are saved, and changing a row back to its default restores the automatic choice; requests with images automatically count as multimodal",
	"preset.unloaded": "The mapping has not loaded from the server yet (see the notice above); saving without changes to this section will not overwrite the server's existing mapping",
	"preset.empty": "The system has no registered agents and no changed mappings; newly installed agents show up here automatically",
	"preset.candidateNamed": "{name} ({id})",
	"preset.candidateBroken": "{name} (unavailable)",
	"preset.brokenTitle": "This preset failed to mount in the host and cannot be dispatched right now; the mapping still applies once it recovers",
	"preset.staleTitle": "This agent is no longer in the host registry (it may have been uninstalled); this row is a mapping you changed and can be deleted",
	"preset.groupAria": "{name} task type",
	"preset.removeAria": "Delete the mapping for {name}",

	// —— Effective preview
	"preview.hint": "This is the computed result of the current settings, read-only. Change settings on the matching tab.",
	"preview.chatLabel": "Chat",
	"preview.chatTitle": "Pick a chat that has a chat pool configured to see how the chat pool narrows the candidates",
	"preview.chatAria": "Preview chat",
	"preview.noChat": "None (global pool only; {count} chats configured)",
	"preview.seatTitle": "Which chat pool column to use for the seat",
	"preview.seatAria": "Preview seat",
	"preview.count": "{usable} available / {total} total",
	"preview.countFiltered": "{base} available in pool → {usable} after the chat pool",
	"preview.emptyGlobal": "No API is currently available for this task type",
	"preview.emptyChat": "No API is available for this task type in this chat (the chat pool narrows the candidates to nothing)"
});
