# Code Companion — developer notes

Architecture and internals. For installation and usage, see [`README.md`](README.md).

> Design docs live in the Obsidian vault: `Projects/Stream Deck Code Companion`
> (PRD / DES / REF / RFC 01 / LOG 01). This repo implements RFC 01.

## How it works

```
CLAUDE_BUTTON=frontend claude
   └─ hook fires ─> notify-streamdeck.sh  (reads $CLAUDE_BUTTON, forwards raw hook JSON)
        └─ POST 127.0.0.1:8765/event ─> Bridge (embedded in the plugin's Node process)
             └─ resolves the key whose name == "frontend" ─> setImage(state)
```

The bridge is **not** a separate process — it's an HTTP listener that boots inside
the plugin's Node backend. One artifact. The session name rides in the
`X-Claude-Button` HTTP header because the raw hook payload doesn't carry env vars.

## State mapping

`src/bridge.ts` turns hook events into display states (`busy | question | idle |
sleep | offline | error`):

| Hook event | State |
|------------|-------|
| `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure` | `busy` |
| `PreToolUse` for `AskUserQuestion` / `ExitPlanMode` | `question` |
| `PreToolUse` on `Bash`/`PowerShell` | `shell`, or `factory` if the command matches `factoryPatterns` |
| `PostToolUse` on a *background* factory command | stays `factory` (otherwise `busy`) |
| `Notification` (`permission_prompt` / `elicitation_dialog`) | `question` |
| `Stop`, `StopFailure`, `SessionStart`, `Notification` (`idle_prompt`) | `idle` |
| `SessionEnd` | `offline` |

`shell` renders as plain busy for its first `SHELL_GRACE_MS` (800 ms, `keys.ts`) so
the many sub-second Bash calls don't flicker the prompt. The busy-timeout watchdog
covers `shell` but deliberately not `factory` (factory runs take hours).

`SubagentStart` / `SubagentStop` are counted per key in `bridge.ts`: while any subagent
is running the key shows `busy` even after the main turn's `Stop`, unless the main
session is waiting on a `question`. A subagent with no events for 15 minutes is
dropped. The same events feed the count badge in `keys.ts`, overlaid on any built-in
image by `withSubagentBadge()` (custom animations don't get the badge).

The factory watcher (`pollFactory` in `bridge.ts`) runs `factoryStatusCommand` every
`factoryPollSec` seconds and keeps the set of repositories with a `running` run, matched
to a key by name (last segment of `codebase_name`, or the folder behind
`output_root/source`) or by the session's cwd. `displayState()` returns `factory` for a
key whose own state is idle, sleep, offline or unknown while its repository is in that
set. A repository stays in the set for 45 s after its last running run was seen
(`FACTORY_LINGER_MS`), because a factory item is a chain of short runs with gaps
between them. After three failed checks it backs off to one every 5 minutes.

Background shells come from Claude Code's session registry: `watchSessions()` puts an
`fs.watch` on `~/.claude/sessions` (`<pid>.json` with `sessionId`, `cwd`, `status` =
`busy | idle | shell`) and re-reads the folder 250 ms after a change. A session is mapped
to a key by the `session_id` seen in hook events, else by the basename of its `cwd`.
`displayState()` returns `shell` for an idle or sleeping key whose session is recorded as
`shell` (factory wins over it), and uses the recorded `busy`/`idle` for a key with no
hook event yet. The file format is undocumented; anything unreadable is skipped.

Both background sources repaint through `settleKeys()`, which compares against the state
the bridge last painted (`shownByButton`) and touches a key only when it changed.

`setState()` remembers the state of a name no key watches yet, so a key bound later
shows the session as it is.

`error` is also settable directly via the `X-Claude-State` header, bypassing event
mapping (see "Flagging errors" in the user README) — useful because a plain tool
*exit code* isn't exposed; only `PostToolUseFailure` is. Notification subtypes are
read from `notification_type` with message-text sniffing as a fallback for older
builds.

`sleep` can arrive two ways: explicitly from the `idle_prompt` notification (above),
or as a client-side decoration when a key in `idle` sits past its configured sleep
timer — both render the per-key Sleep style (see `imageFor` in `keys.ts`).

> Caveat: `PostToolUseFailure` fires on *every* failed tool call, and Claude
> routinely recovers from those, so the error bot can flash during normal work and
> clear on the next `busy` event. Demote it to `busy` (or drop it) in `classify()`
> if that's too noisy.

> There is no hook for a user **interrupt** (Esc) — verified empirically (a tool
> interrupt produces no event at all), and `idle_prompt` only fires after a clean
> `Stop`, so it does not reliably catch interrupts. Immediate detection would require
> the transcript file, which is intentionally avoided (internal, unsupported format).
> The only mitigation is the opt-in **Busy timeout** (`busyTimeoutMin`): if set, a key
> busy with no new activity for that long reverts to idle (watchdog in `paintTick`).
> It's off by default because it can't tell an abandoned turn from a single
> long-running tool, so a too-low value false-trips to idle mid-build.

## Rendering & animation system

Stream Deck's `setImage` can't play GIFs, so animation = the plugin pushing one
image per tick. Three modules:

- **`src/render.ts`** — pure SVG renderers. No Node imports, so it also bundles to
  the browser preview. Each state is a function returning an SVG string, authored on
  a 144×144 canvas (scales cleanly to the 72×72 Mini). Animated states take a frame
  index / phase (`busyFrame`, `busyRainFrame`, `busyCodeFrame`, `sleepFrame`,
  `errorFrame`, `shellFrame`, `factoryFrame`, `questionPulseFrame`,
  `questionWiggleFrame`); static ones don't
  (`idleSvg`, `questionSvg`, `neutralSvg`, `robotOutlineSvg`, `unconfiguredSvg`).
- **`src/keys.ts`** — the painter and the name→keys registry.
- **`src/animations.ts`** — loads user-authored custom animations (Node-only; kept
  out of `render.ts` so the preview bundle stays filesystem-free).

### The painter (`keys.ts`)

State lives **per session name**; keys are just displays, and each key chooses its
own animation per state (built-in id, or `custom:<dir>`). One `setInterval` per name
runs at `FRAME_MS` (60 ms ≈ 17 fps). Each tick:

1. `paintTick` computes, for every key watching the name, the image for the current
   state and that key's chosen style (`imageFor`), derived from elapsed wall-clock
   time.
2. It repaints **only when the image actually changed** (`lastImgById`).

That dedup is the load-bearing idea: a static dot, a still custom frame, the slow
idle blink, and the busy animation all share one fast loop with no `setImage` spam —
slow/static styles simply emit the same string and get skipped. Built-in cadences
(code-flash beat, idle blink, attention pulse/wiggle, sleep/error frames) are all
derived from elapsed time, so there's no per-state timer bookkeeping. The interval
is only started when at least one watching key has a style that animates in the
current state (`animates()`).

### Custom animations (`animations.ts`)

Folders under `~/.config/streamdeck-code-companion/animations/<dir>/` with an
`animation.json` (`{ label, fps }`) and sorted `.svg`/`.png` frames. Frames are read
once and cached; SVG frames support a `{{label}}` token replaced with the session
name at paint time. `customImage()` picks the current frame from elapsed time and
fps; `refresh()` drops the cache. User-facing format docs:
[`docs/custom-animations.md`](docs/custom-animations.md).

### Property Inspector wiring (`actions/session.ts`)

The PI dropdowns are populated dynamically. Each `<sdpi-select datasource="…">`
asks the plugin for its options on open; `onSendToPlugin` maps the datasource name
to a state (`DATASOURCE`), builds the list (`menuItems` = built-ins + customs), and
replies via `streamDeck.ui.sendToPropertyInspector`. The **Open animations folder**
button sends `{ event: "openAnimations" }`, handled by `ensureAnimationsDir()` +
`openFolder()`.

## Adding a built-in animation

For example, a new busy style:

1. **`render.ts`** — add a frame function, e.g. `busyFooFrame(label, i)` (keep loops
   seamless: frame `N` should flow back into frame `0`).
2. **`animations.ts`** — add `{ value: "foo", label: "Foo" }` to `BUILTIN.busy`.
3. **`keys.ts`** — handle `style === "foo"` in the `busy` branch of `imageFor`. If it
   has unusual timing, derive it from `elapsed` like the code-flash beat does.

Static states need no `animates()` change; if your style moves and isn't covered by
the existing always-animated states, make sure `animates()` returns `true` for it.

## Preview workflow

Iterate on `render.ts` without touching hardware:

```bash
npm run preview      # bundles render.ts -> opens preview/index.html
```

The page renders any state at real 72 px and 144 px with a live FPS slider. Edit
`render.ts`, re-run, refresh. (`rollup.preview.mjs` builds the pure renderers as an
IIFE global so the page works over `file://` with no server.)

## Dev commands

```bash
npm run watch     # rebuild on change + restart the plugin
npm run preview   # build + open the render preview
npm run pack      # produce a distributable .streamDeckPlugin
npm run validate  # validate the bundle
```

## Layout

```
io.dmetr.code-companion.sdPlugin/   plugin bundle (manifest, built bin, imgs, PI)
  ui/session.html        Property Inspector (per-state dropdowns + folder button)
src/
  plugin.ts              entry: register action, connect, start bridge
  actions/session.ts     the "Session" key action + PI datasource handler
  keys.ts                name -> key registry; per-name ticker that paints state
  render.ts              pure SVG renderers for each state (bundles to the preview)
  animations.ts          custom drop-in animation loading + dropdown menus
  bridge.ts              embedded HTTP listener + hook-event classification
  config.ts              loads ~/.config/streamdeck-code-companion/bridge.json
docs/custom-animations.md   user guide + LLM prompt for authoring animations
hooks/notify-streamdeck.sh  the hook notifier (also installed to ~/.claude/hooks)
preview/                    render.ts preview harness (dev only)
```

## Non-goals (MVP)

- The plugin does **not** type answers — use native Stream Deck Hotkey/Text actions.
- Press focuses the app's frontmost window, not the exact terminal tab/split.
- No TUI scraping for real option labels (hooks don't expose menu text).
- No cross-machine session discovery beyond name matching.
