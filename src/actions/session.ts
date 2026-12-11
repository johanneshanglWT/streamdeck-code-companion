import { spawn } from "node:child_process";
import { win32 } from "node:path";
import { fileURLToPath } from "node:url";

import streamDeck, { action, type DidReceiveSettingsEvent, type KeyDownEvent, type SendToPluginEvent, SingletonAction, type WillAppearEvent, type WillDisappearEvent } from "@elgato/streamdeck";

import { attach, detach, getHostApp, getHostCwd, type KeyOptions } from "../keys";
import { DATASOURCE, ensureAnimationsDir, menuItems, refresh } from "../animations";

/** Reveal a folder in the OS file manager (Finder / Explorer / xdg). */
function openFolder(dir: string): void {
	const log = streamDeck.logger.createScope("animations");
	let cmd: string;
	if (process.platform === "win32") cmd = "explorer";
	else if (process.platform === "darwin") cmd = "/usr/bin/open";
	else cmd = "xdg-open";
	try {
		const child = spawn(cmd, [dir], { stdio: "ignore" });
		child.on("error", (err) => log.error(`failed to open ${dir}: ${err}`));
	} catch (err) {
		log.error(`failed to open ${dir}`, err);
	}
}

type Log = ReturnType<typeof streamDeck.logger.createScope>;

function run(cmd: string, args: string[], log: Log): void {
	try {
		const child = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
		let stderr = "";
		child.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
		child.on("error", (err) => log.error(`${cmd} spawn error: ${err}`));
		child.on("exit", (code) => log.debug(`${cmd} exited code=${code}${stderr ? ` stderr=${stderr.trim()}` : ""}`));
	} catch (err) {
		log.error(`failed to run ${cmd}`, err);
	}
}

/**
 * Windows press-to-focus.
 * - VS Code sessions (or any session whose folder we know and whose host is
 *   unknown): `code <folder>` brings forward the VS Code window that has that
 *   folder open, or opens it.
 * - Anything else (Windows Terminal, or the Focus-on-press override, taken as a
 *   process name): activate that process's main window.
 */
function focusWindows(name: string, override: string, log: Log): void {
	const app = (override || (name ? getHostApp(name) : "") || "").trim();
	const cwd = name ? getHostCwd(name) : undefined;
	const isCode = /^(vscode|code|visual studio code)$/i.test(app);
	const script = fileURLToPath(new URL("../focus-window.ps1", import.meta.url));
	const ps = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script];

	if (isCode || !app) {
		// Match the open VS Code window by workspace name: the session folder first,
		// then its parents (the window may have a parent folder open), then the key name.
		const titles: string[] = [];
		if (cwd) {
			let dir = cwd.replace(/[\\/]+$/, "");
			for (let i = 0; i < 4 && dir; i++) {
				const base = win32.basename(dir);
				if (base && !base.endsWith(":")) titles.push(base);
				const parent = win32.dirname(dir);
				if (parent === dir) break;
				dir = parent;
			}
		}
		if (name) titles.push(name);
		log.debug(`onKeyDown(win): focus VS Code window matching ${JSON.stringify(titles)}`);
		run("powershell.exe", [...ps, "-Process", "Code", "-Titles", titles.join("|")], log);
		return;
	}
	if (!app) {
		log.debug(`onKeyDown(win): no focus target yet for "${name}"`);
		return;
	}
	const proc = app.replace(/\.exe$/i, "");
	log.debug(`onKeyDown(win): focus first window of "${proc}"`);
	run("powershell.exe", [...ps, "-Process", proc, "-AnyWindow"], log);
}

/**
 * Per-key settings, configured in the Property Inspector. Each state has its own
 * animation choice (a built-in style id, or `custom:<dir>` for a drop-in animation).
 */
export type SessionSettings = {
	/** The session name this key watches; matched against the hook's CLAUDE_BUTTON (or cwd basename). */
	name?: string;
	/** Optional override for the app to focus on press; blank = use the auto-detected host app. */
	focusApp?: string;
	disconnectedStyle?: string;
	idleStyle?: string;
	busyStyle?: string;
	attentionStyle?: string;
	errorStyle?: string;
	sleepStyle?: string;
	shellStyle?: string;
	factoryStyle?: string;
	/** Minutes idle before the key sleeps (string from the PI field); blank/0 = never. */
	sleepAfter?: string;
	/** Minutes busy with no activity before reverting to idle (string from the PI field); blank/0 = never. */
	busyTimeout?: string;
	/** Legacy keys from v0.1 (pre per-state dropdowns); read as fallbacks. */
	offlineStyle?: string;
	questionStyle?: string;
};

function toOptions(s: SessionSettings): KeyOptions {
	return {
		disconnected: s.disconnectedStyle ?? s.offlineStyle,
		idle: s.idleStyle,
		busy: s.busyStyle,
		attention: s.attentionStyle ?? s.questionStyle,
		error: s.errorStyle,
		sleep: s.sleepStyle,
		shell: s.shellStyle,
		factory: s.factoryStyle,
		sleepAfterMin: Number(s.sleepAfter) || 0,
		busyTimeoutMin: Number(s.busyTimeout) || 0
	};
}

/**
 * One key = one watched Claude Code session. Placed up to 6 times on a Mini;
 * each placement is an independent instance with its own settings. The bridge
 * paints state onto the key; pressing it brings the session's app forward so you
 * can see and answer the prompt (focus-first — answering blind is useless).
 */
@action({ UUID: "io.dmetr.code-companion.session" })
export class ClaudeSession extends SingletonAction<SessionSettings> {
	override onWillAppear(ev: WillAppearEvent<SessionSettings>): void {
		const s = ev.payload.settings;
		if (ev.action.isKey()) attach(ev.action, s.name ?? "", toOptions(s));
	}

	override onDidReceiveSettings(ev: DidReceiveSettingsEvent<SessionSettings>): void {
		const s = ev.payload.settings;
		if (ev.action.isKey()) attach(ev.action, s.name ?? "", toOptions(s));
	}

	override onWillDisappear(ev: WillDisappearEvent<SessionSettings>): void {
		detach(ev.action.id);
	}

	/**
	 * Populate the per-state animation dropdowns. Each `<sdpi-select datasource="…">`
	 * asks for its list when the Property Inspector opens; we reply with the built-in
	 * options for that state plus any drop-in custom animations. A refresh request
	 * (the user hit the dropdown's refresh button) re-reads the animations folder so
	 * newly added animations appear without restarting the plugin.
	 */
	override onSendToPlugin(ev: SendToPluginEvent<{ event?: string; isRefresh?: boolean }, SessionSettings>): void {
		const event = ev.payload?.event;
		if (!event) return;

		// "Open animations folder" button: create it if missing, then reveal it.
		if (event === "openAnimations") {
			openFolder(ensureAnimationsDir());
			return;
		}

		const state = DATASOURCE[event];
		if (!state) return;
		if (ev.payload?.isRefresh) refresh();
		void streamDeck.ui.sendToPropertyInspector({ event, items: menuItems(state) });
	}

	override onKeyDown(ev: KeyDownEvent<SessionSettings>): void {
		const log = streamDeck.logger.createScope("focus");
		const { name, focusApp } = ev.payload.settings;
		// Manual override wins; otherwise use the app auto-detected from hook events.
		const override = (focusApp ?? "").trim();
		if (process.platform === "win32") {
			focusWindows(name?.trim() ?? "", override, log);
			return;
		}
		const app = override || (name ? getHostApp(name.trim()) : undefined);
		if (!app) {
			log.debug(`onKeyDown: no focus target yet for "${name ?? ""}" (no override, host app not learned)`);
			return;
		}
		// `open -a <App>` activates the app and brings its frontmost window forward;
		// it needs no accessibility/automation permission. We capture the exit code
		// and stderr so failures are visible instead of silently swallowed.
		log.debug(`onKeyDown: /usr/bin/open -a "${app}"`);
		try {
			const child = spawn("/usr/bin/open", ["-a", app], { stdio: ["ignore", "ignore", "pipe"] });
			let stderr = "";
			child.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
			child.on("error", (err) => log.error(`open spawn error for "${app}": ${err}`));
			child.on("exit", (code) => log.debug(`open "${app}" exited code=${code}${stderr ? ` stderr=${stderr.trim()}` : ""}`));
		} catch (err) {
			log.error(`failed to focus "${app}"`, err);
		}
	}
}
