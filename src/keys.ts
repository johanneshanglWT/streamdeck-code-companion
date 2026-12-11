/**
 * Registry that maps a session **name** to the Stream Deck key(s) watching it,
 * and paints those keys as session state changes.
 *
 * State lives per session name; keys are just displays. Several keys may watch the
 * same name, and each key picks its own animation per state (Disconnected, Idle,
 * Busy, Attention, Error, Sleep) — built-in or a drop-in custom animation.
 *
 * One interval per name drives everything at ~17fps. Each tick computes the image
 * for every key from the elapsed time and that key's chosen style, then repaints
 * **only when the image actually changed** (see {@link lastImgById}). That dedup is
 * what keeps static styles (a dot, a still custom frame) from spamming `setImage`,
 * and lets slow built-ins (the idle blink, the attention pulse) share the same
 * fast loop as the busy animation without extra bookkeeping.
 */

import streamDeck, { type KeyAction } from "@elgato/streamdeck";

import {
	BUSY_FRAME_COUNT,
	busyCodeFrame,
	busyFrame,
	busyRainFrame,
	busySlotFrame,
	errorFrame,
	errorSlotFrame,
	factoryFrame,
	idleSlotFrame,
	idleSvg,
	neutralSvg,
	questionPulseFrame,
	questionSlotFrame,
	questionSvg,
	questionWiggleFrame,
	randomCodeToken,
	robotOutlineSvg,
	shellFrame,
	SLEEP_FRAME_COUNT,
	sleepFrame,
	unconfiguredSvg,
	withSubagentBadge
} from "./render";
import { customFrameCount, customImage, isCustom } from "./animations";

export type SessionState = "busy" | "question" | "idle" | "offline" | "error" | "sleep" | "shell" | "factory";

/** Per-key animation choice for each state: a built-in style id or `custom:<dir>`. */
export type KeyStyles = {
	disconnected: string;
	idle: string;
	busy: string;
	attention: string;
	error: string;
	sleep: string;
	shell: string;
	factory: string;
};

/** Per-key options carried in from the Property Inspector. */
export type KeyOptions = Partial<KeyStyles> & {
	/** Minutes of idle before the key falls asleep; 0/blank = never. */
	sleepAfterMin?: number;
	/** Minutes a key may stay busy with no new activity before reverting to idle; 0/blank = never. */
	busyTimeoutMin?: number;
};

const DEFAULT_STYLES: KeyStyles = {
	disconnected: "robot",
	idle: "face",
	busy: "scope",
	attention: "pulse",
	error: "smoke",
	sleep: "zzz",
	shell: "prompt",
	factory: "belt"
};

/**
 * A shell command that finishes within this long keeps showing the busy animation —
 * most Bash calls are sub-second (`git status`), and flashing the prompt for each one
 * would just flicker. Only a command that has been running a moment shows as "shell".
 */
const SHELL_GRACE_MS = 800;

/** ~17 fps base tick. Per-key repaints are de-duped, so a slow style costs nothing extra. */
const FRAME_MS = 60;

const log = streamDeck.logger.createScope("keys");

/**
 * Stream Deck renders SVG most reliably from a base64 data URI; a bare `<svg>`
 * string can silently no-op on some app builds. Encode every image this way.
 */
function toImage(svg: string): string {
	return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}

const actionsByName = new Map<string, Map<string, KeyAction>>();
const nameById = new Map<string, string>();
const stylesById = new Map<string, KeyStyles>();
const stateByName = new Map<string, SessionState>();
const timerByName = new Map<string, NodeJS.Timeout>();
const startedAtByName = new Map<string, number>();
const sleepAfterMsByName = new Map<string, number>();
const busyTimeoutMsByName = new Map<string, number>();
const lastImgById = new Map<string, string>();
/** Sub-agents currently running per session name (ids from SubagentStart/SubagentStop). */
const subagentsByName = new Map<string, Set<string>>();
let anonSubagent = 0;

// Per-name schedules for the time-derived built-ins.
const codeByName = new Map<string, { beat: number; word: string; color: string }>();
const blinkByName = new Map<string, { next: number }>();
const wiggleByName = new Map<string, { start: number }>();

function bucket(name: string): Map<string, KeyAction> {
	let b = actionsByName.get(name);
	if (!b) {
		b = new Map();
		actionsByName.set(name, b);
	}
	return b;
}

function stopTimer(name: string): void {
	const t = timerByName.get(name);
	if (t) {
		clearInterval(t);
		timerByName.delete(name);
	}
}

const rand = (min: number, max: number): number => min + Math.random() * (max - min);

// --- time-derived built-in schedules --------------------------------------

// Code-busy: a token shown for 360ms then blanked for 120ms, regenerated each beat.
const CODE_BEAT_MS = 480;
const CODE_SHOW_MS = 360;
function codeFlash(name: string, elapsed: number): { word: string; color: string } {
	const beat = Math.floor(elapsed / CODE_BEAT_MS);
	let c = codeByName.get(name);
	if (!c || c.beat !== beat) {
		const t = randomCodeToken();
		c = { beat, word: t.word, color: t.color };
		codeByName.set(name, c);
	}
	const within = elapsed - beat * CODE_BEAT_MS;
	return { word: within < CODE_SHOW_MS ? c.word : "", color: c.color };
}

// Idle: a brief eye-blink every 1-3 minutes (a rare easter egg).
const BLINK_MS = 170;
function idleBlinkClosed(name: string, elapsed: number): boolean {
	let b = blinkByName.get(name);
	if (!b) {
		b = { next: elapsed + rand(60_000, 180_000) };
		blinkByName.set(name, b);
	}
	if (elapsed >= b.next + BLINK_MS) b.next = elapsed + rand(60_000, 180_000);
	return elapsed >= b.next && elapsed < b.next + BLINK_MS;
}

// Attention wiggle: a short, exaggerated shake (with a slight grow) about every 5s.
const WIGGLE_MS = 720;
function wiggleParams(name: string, elapsed: number): { deg: number; scale: number } {
	let w = wiggleByName.get(name);
	if (!w) {
		w = { start: elapsed + rand(4500, 5500) };
		wiggleByName.set(name, w);
	}
	const into = elapsed - w.start;
	if (into >= WIGGLE_MS) {
		w.start = elapsed + rand(4500, 5500);
		return { deg: 0, scale: 1 };
	}
	if (into < 0) return { deg: 0, scale: 1 };
	const prog = into / WIGGLE_MS;
	return { deg: 20 * Math.sin(prog * Math.PI * 2 * 3), scale: 1 + 0.25 * Math.sin(prog * Math.PI) };
}

// Slot settle (attention/error): a one-shot transition out of the busy spin. The phase
// rises 0→1 over SLOT_SETTLE_MS and then clamps, so the reels coast to a stop on the
// result and hold it (the dedup in paintTick means the held frame costs no repaints).
// Because elapsed resets on each setState, it replays only when the state is re-entered.
const SLOT_SETTLE_MS = 1800;
const slotSettlePhase = (elapsed: number): number => Math.min(1, elapsed / SLOT_SETTLE_MS);
// ms since the reels finished landing — drives the fade-others/blink-result flourish.
const slotHeldMs = (elapsed: number): number => Math.max(0, elapsed - SLOT_SETTLE_MS);

// --- per-key image resolution ---------------------------------------------

/** The image a key should show right now, given the name's state and elapsed time. */
function imageFor(name: string, id: string, state: SessionState, elapsed: number): string {
	const st = stylesById.get(id) ?? DEFAULT_STYLES;
	const sleepMs = sleepAfterMsByName.get(name) ?? 0;
	// Sleep is reached two ways: an explicit "sleep" state (Claude's idle_prompt), or
	// the per-key idle timer expiring. Restart the sleep animation from frame 0 either way.
	// A just-started shell command still reads as plain busy (see SHELL_GRACE_MS).
	if (state === "shell" && elapsed < SHELL_GRACE_MS) return imageFor(name, id, "busy", elapsed);

	const fromTimeout = state === "idle" && sleepMs > 0 && elapsed >= sleepMs;
	const asleep = state === "sleep" || fromTimeout;
	const sleepElapsed = fromTimeout ? elapsed - sleepMs : elapsed;

	// Which of the six per-key styles applies, and the SVG fallback when a custom one is chosen.
	let style: string;
	let builtin: () => string;
	if (state === "offline") {
		style = st.disconnected;
		builtin = () => (st.disconnected === "robot" ? robotOutlineSvg(name) : neutralSvg(name));
	} else if (asleep) {
		style = st.sleep;
		builtin = () => sleepFrame(name, Math.floor(sleepElapsed / 200) % SLEEP_FRAME_COUNT);
	} else if (state === "idle") {
		style = st.idle;
		builtin = () => (st.idle === "slot" ? idleSlotFrame(name) : idleSvg(name, idleBlinkClosed(name, elapsed)));
	} else if (state === "busy") {
		style = st.busy;
		builtin = () => {
			if (st.busy === "code") {
				const c = codeFlash(name, elapsed);
				return busyCodeFrame(name, c.word, c.color);
			}
			const f = Math.floor(elapsed / FRAME_MS) % BUSY_FRAME_COUNT;
			if (st.busy === "rain") return busyRainFrame(name, f);
			if (st.busy === "slot") return busySlotFrame(name, f);
			return busyFrame(name, f);
		};
	} else if (state === "question") {
		style = st.attention;
		builtin = () => {
			if (st.attention === "static") return questionSvg(name);
			if (st.attention === "slot") return questionSlotFrame(name, slotSettlePhase(elapsed), slotHeldMs(elapsed));
			if (st.attention === "wiggle") {
				const w = wiggleParams(name, elapsed);
				return questionWiggleFrame(name, w.deg, w.scale);
			}
			return questionPulseFrame(name, Math.floor(elapsed / 850) % 2 === 1);
		};
	} else if (state === "shell") {
		style = st.shell;
		builtin = () => shellFrame(name, Math.floor(elapsed / FRAME_MS) % BUSY_FRAME_COUNT);
	} else if (state === "factory") {
		style = st.factory;
		builtin = () => factoryFrame(name, Math.floor(elapsed / FRAME_MS) % BUSY_FRAME_COUNT);
	} else {
		style = st.error;
		builtin = () =>
			st.error === "slot"
				? errorSlotFrame(name, slotSettlePhase(elapsed), slotHeldMs(elapsed))
				: errorFrame(name, Math.floor(elapsed / FRAME_MS) % BUSY_FRAME_COUNT);
	}

	if (isCustom(style)) {
		const img = customImage(style, name, asleep ? sleepElapsed : elapsed);
		if (img) return img; // else the folder vanished — fall through to the built-in
	}
	const subagents = state === "offline" ? 0 : (subagentsByName.get(name)?.size ?? 0);
	return toImage(withSubagentBadge(builtin(), subagents));
}

/** Whether a key's current style changes over time (so the name needs a ticking timer). */
function animates(state: SessionState, st: KeyStyles, sleepMs: number): boolean {
	switch (state) {
		case "busy":
		case "error":
			return true;
		case "shell": // the grace period shows busy first, so always tick
			return true;
		case "factory":
			return isCustom(st.factory) ? customFrameCount(st.factory) > 1 : true;
		case "sleep":
			return isCustom(st.sleep) ? customFrameCount(st.sleep) > 1 : true; // built-in z's animate
		case "idle":
			if (sleepMs > 0) return true; // need to tick to cross into sleep
			return isCustom(st.idle) ? customFrameCount(st.idle) > 1 : true; // built-in face blinks
		case "question":
			return isCustom(st.attention) ? customFrameCount(st.attention) > 1 : st.attention !== "static";
		case "offline":
			return isCustom(st.disconnected) ? customFrameCount(st.disconnected) > 1 : false;
	}
}

function paintTick(name: string): void {
	const b = actionsByName.get(name);
	if (!b) return;
	const state = stateByName.get(name) ?? "offline";
	const elapsed = Date.now() - (startedAtByName.get(name) ?? Date.now());

	// Busy watchdog: an interrupted/abandoned turn fires no hook, so a key can sit
	// busy forever. If the user configured a timeout, fall back to idle once the busy
	// state has gone quiet that long. `startedAtByName` resets on every busy event, so
	// this only trips after genuine silence. Off (0) by default — opt-in, because a
	// single long-running tool would otherwise false-trip to idle. Not applied to
	// "question": a pending prompt may legitimately wait a long time, and reverting it
	// to idle would hide that something needs you.
	// A shell command is covered too: an interrupted one fires no hook either. Not "factory" —
	// a software-factory run legitimately takes hours.
	if (state === "busy" || state === "shell") {
		const t = busyTimeoutMsByName.get(name) ?? 0;
		if (t > 0 && elapsed >= t) {
			setState(name, "idle");
			return;
		}
	}

	for (const [id, a] of b) {
		const img = imageFor(name, id, state, elapsed);
		if (lastImgById.get(id) !== img) {
			lastImgById.set(id, img);
			void a.setImage(img);
		}
	}
}

/** Start the per-name interval if any watching key has a style that animates in this state. */
function startTimerIfNeeded(name: string): void {
	stopTimer(name);
	const b = actionsByName.get(name);
	if (!b || b.size === 0) return;
	const state = stateByName.get(name) ?? "offline";
	const sleepMs = sleepAfterMsByName.get(name) ?? 0;
	let animated = false;
	for (const id of b.keys()) {
		if (animates(state, stylesById.get(id) ?? DEFAULT_STYLES, sleepMs)) {
			animated = true;
			break;
		}
	}
	if (!animated) return;
	timerByName.set(
		name,
		setInterval(() => {
			const bb = actionsByName.get(name);
			if (!bb || bb.size === 0) {
				stopTimer(name);
				return;
			}
			paintTick(name);
		}, FRAME_MS)
	);
}

/** Bind (or rebind, on rename/settings change) a key action to a session name and paint it. */
export function attach(action: KeyAction, rawName: string, opts: KeyOptions = {}): void {
	const name = rawName.trim();
	const id = action.id;
	const prev = nameById.get(id);

	if (prev && prev !== name) detach(id);

	if (!name) {
		nameById.delete(id);
		stylesById.delete(id);
		lastImgById.delete(id);
		void action.setImage(toImage(unconfiguredSvg()));
		return;
	}

	const styles: KeyStyles = {
		disconnected: opts.disconnected ?? DEFAULT_STYLES.disconnected,
		idle: opts.idle ?? DEFAULT_STYLES.idle,
		busy: opts.busy ?? DEFAULT_STYLES.busy,
		attention: opts.attention ?? DEFAULT_STYLES.attention,
		error: opts.error ?? DEFAULT_STYLES.error,
		sleep: opts.sleep ?? DEFAULT_STYLES.sleep,
		shell: opts.shell ?? DEFAULT_STYLES.shell,
		factory: opts.factory ?? DEFAULT_STYLES.factory
	};

	bucket(name).set(id, action);
	nameById.set(id, name);
	stylesById.set(id, styles);
	sleepAfterMsByName.set(name, opts.sleepAfterMin && opts.sleepAfterMin > 0 ? opts.sleepAfterMin * 60_000 : 0);
	busyTimeoutMsByName.set(name, opts.busyTimeoutMin && opts.busyTimeoutMin > 0 ? opts.busyTimeoutMin * 60_000 : 0);
	if (!startedAtByName.has(name)) startedAtByName.set(name, Date.now());

	// Paint this key immediately (don't disturb the shared clock for keys already running).
	const state = stateByName.get(name) ?? "offline";
	const img = imageFor(name, id, state, Date.now() - (startedAtByName.get(name) ?? Date.now()));
	lastImgById.set(id, img);
	void action.setImage(img);
	startTimerIfNeeded(name);

	log.debug(`attached key ${id} -> "${name}" (state=${state}, busy=${styles.busy}, attention=${styles.attention})`);
}

/** Remove a key action (key disappeared, page/folder change, settings rename). */
export function detach(id: string): void {
	const name = nameById.get(id);
	nameById.delete(id);
	stylesById.delete(id);
	lastImgById.delete(id);
	if (!name) return;
	const b = actionsByName.get(name);
	b?.delete(id);
	if (b && b.size === 0) {
		stopTimer(name);
		actionsByName.delete(name);
		startedAtByName.delete(name);
		codeByName.delete(name);
		blinkByName.delete(name);
		wiggleByName.delete(name);
		subagentsByName.delete(name);
		// stateByName / sleepAfterMsByName kept: a key reappearing restores its last state.
	}
}

/**
 * Apply a session state to every key watching `name`.
 * @returns `true` when at least one key was repainted, `false` when no key watches the name.
 */
export function setState(name: string, state: SessionState): boolean {
	const b = actionsByName.get(name);
	if (!b || b.size === 0) {
		// Nobody is watching yet, but remember it: a key bound to this name later then
		// shows the session as it is, instead of as disconnected.
		stateByName.set(name, state);
		startedAtByName.set(name, Date.now());
		return false;
	}

	// Once the turn is over (or the session gone) no sub-agent can still be running; this
	// also self-heals the count if a SubagentStop was ever missed.
	if (state === "idle" || state === "sleep" || state === "offline") subagentsByName.delete(name);

	stateByName.set(name, state);
	startedAtByName.set(name, Date.now());
	codeByName.delete(name);
	blinkByName.delete(name);
	wiggleByName.delete(name);
	for (const id of b.keys()) lastImgById.delete(id);

	paintTick(name);
	startTimerIfNeeded(name);
	return true;
}

/** Repaint every key watching `name` right now (state unchanged), e.g. after the badge count moves. */
function repaint(name: string): boolean {
	const b = actionsByName.get(name);
	if (!b || b.size === 0) return false;
	for (const id of b.keys()) lastImgById.delete(id);
	paintTick(name);
	return true;
}

/**
 * A sub-agent started for session `name`. `id` is the hook's `agent_id` (may be empty on
 * older builds, in which case a synthetic id keeps the count right).
 * @returns `true` when a key watches the name.
 */
export function subagentStart(name: string, id: string): boolean {
	let set = subagentsByName.get(name);
	if (!set) {
		set = new Set();
		subagentsByName.set(name, set);
	}
	set.add(id || `anon-${++anonSubagent}`);
	return repaint(name);
}

/** A sub-agent finished. With no id, retire the oldest one so the count still falls. */
export function subagentStop(name: string, id: string): boolean {
	const set = subagentsByName.get(name);
	if (set) {
		if (id && set.has(id)) set.delete(id);
		else {
			const first = set.values().next();
			if (!first.done) set.delete(first.value);
		}
		if (set.size === 0) subagentsByName.delete(name);
	}
	return repaint(name);
}

/** Names currently watched by at least one key (for /health and logging). */
export function watchedNames(): string[] {
	return [...actionsByName.keys()];
}

// --- host-app registry (for click-to-focus) -------------------------------
// The GUI app hosting each session, learned from hook events (notifier-detected).
const hostAppByName = new Map<string, string>();

/** Record the app hosting the session named `name` (called by the bridge). */
export function setHostApp(name: string, app: string): void {
	if (app) hostAppByName.set(name, app);
}

/** The auto-detected host app for `name`, if one has been learned. */
export function getHostApp(name: string): string | undefined {
	return hostAppByName.get(name);
}

// The session's working directory (local sessions only), so a press can open the
// exact VS Code window for that folder on Windows.
const cwdByName = new Map<string, string>();

export function setHostCwd(name: string, cwd: string): void {
	if (cwd) cwdByName.set(name, cwd);
}

export function getHostCwd(name: string): string | undefined {
	return cwdByName.get(name);
}

/** Snapshot of learned host apps (for /health). */
export function hostApps(): Record<string, string> {
	return Object.fromEntries(hostAppByName);
}
