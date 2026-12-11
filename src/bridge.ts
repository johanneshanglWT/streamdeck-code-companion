/**
 * Embedded HTTP listener that turns Claude Code hook events into key repaints.
 *
 * The notifier script (see hooks/notify-streamdeck.sh) POSTs the raw hook JSON
 * to /event, with the session name carried in the `X-Claude-Button` header
 * (because the hook payload itself does not include env vars like CLAUDE_BUTTON).
 *
 * Contract:
 *   POST /event
 *     header  X-Claude-Button: <name>        (optional; falls back to basename cwd)
 *     header  X-Bridge-Token:  <secret>      (required only if a token is configured)
 *     body    <raw Claude Code hook JSON on stdin>
 *   GET  /health -> { ok, watching: [...names] }
 */

import { exec } from "node:child_process";
import { readdirSync, readFileSync, realpathSync, watch } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { homedir, hostname } from "node:os";
import { basename, join } from "node:path";

import streamDeck from "@elgato/streamdeck";

import { type BridgeConfig, loadConfig } from "./config";
import { getHostCwd, hostApps, setHostApp, setHostCwd, type SessionState, setState, subagentStart, subagentStop, watchedNames } from "./keys";

const log = streamDeck.logger.createScope("bridge");

const MAX_BODY = 256 * 1024;

type HookPayload = {
	hook_event_name?: string;
	session_id?: string;
	cwd?: string;
	message?: string;
	tool_name?: string;
	tool_input?: { command?: unknown; run_in_background?: unknown; [key: string]: unknown };
	tool_response?: unknown;
	/** Set on SubagentStart/SubagentStop, and on hook events fired from inside a subagent. */
	agent_id?: string;
	agent_type?: string;
	// Notification subtype may arrive under one of these keys; confirmed via logs.
	subtype?: string;
	notification_type?: string;
	type?: string;
	[key: string]: unknown;
};

/** States that may be set explicitly via the X-Claude-State header. */
const VALID_STATES = ["busy", "question", "idle", "offline", "error", "sleep", "shell", "factory"] as const;

/** Tools whose command line decides between the "shell" and "factory" states. */
const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);

/** Compiled `factoryPatterns` from bridge.json (set in startBridge). */
let factoryRes: RegExp[] = [];

/** The command a shell tool is running, or null when the payload isn't a shell tool call. */
function shellCommand(p: HookPayload): string | null {
	if (!p.tool_name || !SHELL_TOOLS.has(p.tool_name)) return null;
	return typeof p.tool_input?.command === "string" ? p.tool_input.command : "";
}

const isFactoryCommand = (cmd: string): boolean => factoryRes.some((re) => re.test(cmd));

/**
 * An explicit state from the `X-Claude-State` header, bypassing event mapping.
 * Lets any script drive a key directly, e.g. show "error" on a failed build:
 *   mycmd || curl -s localhost:8765/event -H 'X-Claude-Button: Luc' -H 'X-Claude-State: error' -d '{}'
 * (Claude Code's hook payloads don't expose tool exit status, so errors can't be
 * auto-detected — this is the reliable way to flag one.)
 */
function explicitState(req: IncomingMessage): SessionState | null {
	const h = req.headers["x-claude-state"];
	const v = (Array.isArray(h) ? h[0] : h)?.trim().toLowerCase();
	return v && (VALID_STATES as readonly string[]).includes(v) ? (v as SessionState) : null;
}

/** Map a hook event to a display state, or null when it should be ignored. */
function classify(payload: HookPayload): SessionState | null {
	switch (payload.hook_event_name) {
		case "SessionStart": // a terminal connected — light the key up as ready
			return "idle";
		case "SessionEnd": // session closed — dim the key
			return "offline";
		case "UserPromptSubmit": // turn started — go busy immediately, before any tool runs
			return "busy";
		case "PreToolUse": {
			// These tools stop and wait for the user: a question dialog, or plan approval.
			if (payload.tool_name === "AskUserQuestion" || payload.tool_name === "ExitPlanMode") return "question";
			// A command line is running: "factory" for a software-factory run, else plain "shell".
			// (Sub-second commands never show it — keys.ts holds busy for a short grace period.)
			const cmd = shellCommand(payload);
			if (cmd === null) return "busy";
			return isFactoryCommand(cmd) ? "factory" : "shell";
		}
		case "PostToolUse": {
			// A factory run launched in the background outlives its tool call, so keep showing it
			// until the next tool call or the end of the turn.
			const cmd = shellCommand(payload);
			if (cmd !== null && payload.tool_input?.run_in_background === true && isFactoryCommand(cmd)) return "factory";
			return "busy";
		}
		case "Stop":
			return "idle";
		// Failures don't get a state of their own: a key is working, finished, or asking.
		case "StopFailure": // the turn ended on an API error — it's finished
			return "idle";
		case "PostToolUseFailure": // a tool failed; Claude keeps working
			return "busy";
		case "Notification":
			return classifyNotification(payload);
		default:
			// PreCompact, etc. (SubagentStart/SubagentStop are handled by applyEvent.)
			return null;
	}
}

/**
 * Notification covers "needs permission", "idle / waiting", and a few non-state
 * events. The carrying field was confirmed against live payloads (LOG 01) to be
 * `notification_type`, with values `permission_prompt` / `idle_prompt` (and
 * `auth_success`, `elicitation_dialog`). We switch on it directly and fall back
 * to message-text sniffing only for unknown/older builds.
 */
function classifyNotification(p: HookPayload): SessionState | null {
	const type = `${p.notification_type ?? p.subtype ?? p.type ?? ""}`.toLowerCase();
	switch (type) {
		case "permission_prompt":
		case "elicitation_dialog":
			return "question";
		case "idle_prompt":
			return "idle"; // waiting a while is still just "finished"
		case "auth_success":
			return null; // not a session state
	}

	// Fallback for builds that don't send notification_type.
	const msg = `${p.message ?? ""}`.toLowerCase();
	if (/permission|elicit|approve|confirm|allow/.test(msg)) return "question";
	if (/waiting for your input|idle/.test(msg)) return "idle";
	return "question";
}

/**
 * Record the GUI app hosting this session (sent by the notifier after walking the
 * process tree), so pressing the key can focus it. Only for local sessions — a
 * remote session's host app can't be focused on this Mac.
 */
function captureHostApp(req: IncomingMessage, button: string, cwd?: string): void {
	const hostHeader = req.headers["x-claude-host"];
	const host = (Array.isArray(hostHeader) ? hostHeader[0] : hostHeader)?.trim().toLowerCase();
	const local = hostname().split(".")[0].toLowerCase();
	if (host && host !== local) return;

	if (cwd) setHostCwd(button, cwd);

	const appHeader = req.headers["x-claude-host-app"];
	const app = (Array.isArray(appHeader) ? appHeader[0] : appHeader)?.trim();
	if (app) setHostApp(button, app);
}

// --- subagent tracking -----------------------------------------------------
// A session can finish its own turn while subagents (e.g. background agents) keep
// working. Track the running subagents per key so the key stays "working" until
// the last one stops, instead of showing "finished" as soon as the main turn ends.

/** Forget a subagent we have heard nothing from in this long (missed SubagentStop). */
const SUBAGENT_STALE_MS = 15 * 60_000;

/** key name -> (agent_id -> last time we heard from it) */
const subagentsByButton = new Map<string, Map<string, number>>();
/** key name -> the state the main session itself is in (ignoring subagents) */
const mainStateByButton = new Map<string, SessionState>();

function runningSubagents(button: string): number {
	const agents = subagentsByButton.get(button);
	if (!agents) return 0;
	const now = Date.now();
	for (const [id, seen] of agents) if (now - seen > SUBAGENT_STALE_MS) agents.delete(id);
	return agents.size;
}

/**
 * What the key shows: a question always wins, then running subagents keep it busy. A key
 * with nothing of its own going on (finished, or no session at all) shows "factory" while
 * a software-factory run is live for its repository, else "shell" while the session still
 * has a background shell running.
 */
function displayState(button: string): SessionState | null {
	// No hook event seen yet (e.g. the plugin just restarted): go by Claude Code's own record.
	const main = mainStateByButton.get(button) ?? recordedState(button);
	if (main === "question") return main;
	if (main !== "offline" && runningSubagents(button) > 0) return "busy";
	const resting = main === undefined || main === "idle" || main === "sleep" || main === "offline";
	if (resting && factoryLive(button)) return "factory";
	if (resting && main !== "offline" && backgroundShell(button)) return "shell";
	return main ?? null;
}

/** The state last painted per key by the bridge, so background checks repaint only on a change. */
const shownByButton = new Map<string, SessionState>();

/** Repaint every key whose state moved without a hook event (factory run, background shell). */
function settleKeys(why: string): void {
	const buttons = new Set([...watchedNames(), ...mainStateByButton.keys(), ...shownByButton.keys(), ...recordedByButton.keys()]);
	for (const button of buttons) {
		const state = displayState(button) ?? "offline";
		if ((shownByButton.get(button) ?? "offline") === state) continue;
		shownByButton.set(button, state);
		if (setState(button, state)) log.debug(`${why} -> "${button}" = ${state}`);
	}
}

/**
 * Fold an event into the per-key main/subagent bookkeeping and return the state
 * to paint, or null to leave the key as it is.
 */
function applyEvent(button: string, payload: HookPayload): SessionState | null {
	const event = payload.hook_event_name;
	const agentId = typeof payload.agent_id === "string" && payload.agent_id ? payload.agent_id : "";

	if (event === "SessionStart" || event === "SessionEnd") subagentsByButton.delete(button);

	if (event === "SubagentStart" || event === "SubagentStop") {
		if (!agentId) return null;
		let agents = subagentsByButton.get(button);
		if (event === "SubagentStart") {
			if (!agents) subagentsByButton.set(button, (agents = new Map()));
			agents.set(agentId, Date.now());
			subagentStart(button, agentId); // the count badge
		} else {
			agents?.delete(agentId);
			subagentStop(button, agentId);
		}
		log.debug(`${event} ${payload.agent_type ?? ""} -> "${button}" has ${runningSubagents(button)} subagent(s)`);
		return displayState(button);
	}

	const state = classify(payload);

	// An event from inside a subagent: it is alive, but it says nothing about
	// whether the main session is waiting on the user.
	if (agentId && event !== "Notification") {
		const agents = subagentsByButton.get(button);
		if (agents?.has(agentId)) agents.set(agentId, Date.now());
		return displayState(button);
	}

	if (!state) return null;
	mainStateByButton.set(button, state);
	return displayState(button);
}

/** Drop subagents whose SubagentStop never arrived, and let their keys settle. */
function pruneStaleSubagents(): void {
	for (const button of [...subagentsByButton.keys()]) {
		const before = subagentsByButton.get(button)?.size ?? 0;
		if (runningSubagents(button) === before) continue;
		const state = displayState(button);
		if (state) {
			shownByButton.set(button, state);
			setState(button, state);
		}
	}
}

// --- factory watcher -------------------------------------------------------
// A software-factory run is started by the factory's own scheduler (or in the background)
// and outlives any tool call or turn, so no hook says "still running". Ask the factory
// itself instead: poll `factoryStatusCommand` and remember which repositories have a live run.

type FactoryRun = { status?: unknown; codebase_name?: unknown; output_root?: unknown };

const FACTORY_BACKOFF_MS = 5 * 60_000;

/**
 * A factory item is a chain of short runs (order, stage-build, land, ...) with gaps of a
 * few seconds between them. Keep a repository "live" this long after its last running
 * run was seen, so the key doesn't flicker to idle and back between steps.
 */
const FACTORY_LINGER_MS = 45_000;

/** Repository names (lower-case) with a live factory run -> when it was last seen running. */
const factoryNames = new Map<string, number>();
/** Their source checkouts (normalised paths), for keys whose name isn't the folder name. */
const factoryPaths = new Map<string, number>();
let factoryFailures = 0;

const normPath = (p: string): string => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

function factoryLive(button: string): boolean {
	if (factoryNames.has(button.toLowerCase())) return true;
	const cwd = getHostCwd(button);
	return cwd !== undefined && factoryPaths.has(normPath(cwd));
}

/** Stamp the repositories seen running just now and drop the ones gone for a while. */
function rememberFactory(seen: Map<string, number>, running: Set<string>): void {
	const now = Date.now();
	for (const k of running) seen.set(k, now);
	for (const [k, at] of seen) if (now - at > FACTORY_LINGER_MS) seen.delete(k);
}

function parseFactoryRuns(stdout: string): void {
	const start = stdout.indexOf("{");
	const parsed = JSON.parse(start > 0 ? stdout.slice(start) : stdout) as { runs?: FactoryRun[] };
	const names = new Set<string>();
	const paths = new Set<string>();
	for (const run of parsed.runs ?? []) {
		if (run.status !== "running") continue;
		if (typeof run.codebase_name === "string" && run.codebase_name) {
			names.add(run.codebase_name.split("/").pop()!.toLowerCase());
		}
		if (typeof run.output_root === "string" && run.output_root) {
			try {
				const src = realpathSync(join(run.output_root, "source"));
				paths.add(normPath(src));
				names.add(basename(src).toLowerCase());
			} catch {
				// no source link (or not a factory workspace) — the codebase name has to do
			}
		}
	}
	rememberFactory(factoryNames, names);
	rememberFactory(factoryPaths, paths);
}

function pollFactory(cfg: BridgeConfig): void {
	exec(cfg.factoryStatusCommand, { timeout: 30_000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
		try {
			if (err) throw new Error(`${err.message.split("\n")[0]} ${stderr.trim().slice(0, 200)}`);
			parseFactoryRuns(stdout);
			if (factoryFailures > 0) log.info("factory status command is answering again");
			factoryFailures = 0;
		} catch (e) {
			// Keep the last known answer; say so once, and once more when backing off.
			factoryFailures++;
			if (factoryFailures === 1 || factoryFailures === 3) {
				log.warn(`factory status command failed (${factoryFailures}x${factoryFailures === 3 ? ", now checking every 5 min" : ""}): ${e}`);
			}
		}
		settleKeys("factory status");
		const wait = factoryFailures >= 3 ? FACTORY_BACKOFF_MS : cfg.factoryPollSec * 1000;
		setTimeout(() => pollFactory(cfg), wait).unref();
	});
}

// --- Claude Code's session registry ----------------------------------------
// A shell started in the background outlives the turn, and no hook fires while it runs or
// when it exits. Claude Code keeps one small file per live session in ~/.claude/sessions
// (`<pid>.json`: sessionId, cwd, status = busy | idle | shell). "shell" is exactly "the turn
// is over but a background shell is still running", so watch that folder instead of
// polling processes: it costs nothing until a file changes. The format is Claude Code's
// own and undocumented — if it ever changes, this quietly reports nothing.

type SessionFile = { pid?: unknown; sessionId?: unknown; cwd?: unknown; status?: unknown };

/** session_id -> key name, learned from hook events (covers CLAUDE_BUTTON names). */
const buttonBySession = new Map<string, string>();
/** key name -> statuses of its live sessions, as last read from the registry. */
let recordedByButton = new Map<string, Set<string>>();

function backgroundShell(button: string): boolean {
	return recordedByButton.get(button)?.has("shell") ?? false;
}

function recordedState(button: string): SessionState | undefined {
	const seen = recordedByButton.get(button);
	if (!seen) return undefined;
	if (seen.has("busy")) return "busy";
	if (seen.has("idle") || seen.has("shell")) return "idle";
	return undefined;
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "EPERM";
	}
}

function readSessions(dir: string): void {
	const next = new Map<string, Set<string>>();
	let files: string[] = [];
	try {
		files = readdirSync(dir).filter((f) => f.endsWith(".json"));
	} catch {
		// folder gone — nothing recorded
	}
	for (const f of files) {
		try {
			const d = JSON.parse(readFileSync(join(dir, f), "utf8")) as SessionFile;
			if (typeof d.status !== "string" || typeof d.pid !== "number" || !alive(d.pid)) continue;
			const button =
				(typeof d.sessionId === "string" && buttonBySession.get(d.sessionId)) || (typeof d.cwd === "string" ? basename(d.cwd) : "");
			if (!button) continue;
			let seen = next.get(button);
			if (!seen) next.set(button, (seen = new Set()));
			seen.add(d.status);
		} catch {
			// half-written or foreign file — the next change event reads it again
		}
	}
	recordedByButton = next;
	settleKeys("session registry");
}

function watchSessions(): void {
	const dir = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "sessions");
	let timer: NodeJS.Timeout | undefined;
	const refresh = (): void => {
		if (timer) clearTimeout(timer);
		timer = setTimeout(() => readSessions(dir), 250); // one read per burst of writes
	};
	try {
		watch(dir, refresh).on("error", (err) => log.warn(`session registry watch stopped: ${err}`));
		log.info(`watching ${dir} for background shells`);
	} catch (err) {
		log.info(`no session registry at ${dir}; background shells won't be shown (${err})`);
		return;
	}
	readSessions(dir);
}

function resolveButton(req: IncomingMessage, payload: HookPayload): string {
	const header = req.headers["x-claude-button"];
	const fromHeader = (Array.isArray(header) ? header[0] : header)?.trim();
	if (fromHeader) return fromHeader;
	if (payload.cwd) return basename(payload.cwd);
	return "";
}

function handleEvent(req: IncomingMessage, body: string): void {
	let payload: HookPayload = {};
	if (body.trim().length) {
		try {
			payload = JSON.parse(body) as HookPayload;
		} catch {
			log.warn(`non-JSON body ignored: ${body.slice(0, 200)}`);
		}
	}

	const event = payload.hook_event_name ?? "(none)";

	// Notification subtypes are confirmed (notification_type); keep raw payloads
	// at debug for the occasional unknown subtype.
	if (event === "Notification") {
		log.debug(`Notification raw payload: ${JSON.stringify(payload)}`);
	}

	const button = resolveButton(req, payload);
	if (!button) {
		log.warn(`event ${event}: no X-Claude-Button and no cwd to fall back on; ignored`);
		return;
	}

	captureHostApp(req, button, payload.cwd);
	if (payload.session_id) buttonBySession.set(payload.session_id, button);

	const explicit = explicitState(req);
	if (explicit) mainStateByButton.set(button, explicit);
	const state = explicit ?? applyEvent(button, payload);
	if (!state) {
		log.debug(`event ${event} (button "${button}"): no state mapping; ignored`);
		return;
	}

	shownByButton.set(button, state);
	const painted = setState(button, state);
	if (painted) {
		log.debug(`${event} -> "${button}" = ${state}`);
	} else {
		log.info(`event ${event} for "${button}" -> ${state}, but no key watches "${button}"; ignored`);
	}
}

export function startBridge(): void {
	const cfg = loadConfig();
	factoryRes = cfg.factoryPatterns.flatMap((p) => {
		try {
			return [new RegExp(p, "i")];
		} catch {
			log.warn(`ignoring invalid factoryPatterns entry: ${p}`);
			return [];
		}
	});

	const server = createServer((req, res) => {
		const path = (req.url ?? "").split("?")[0];

		if (req.method === "GET" && path === "/health") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ ok: true, watching: watchedNames(), hostApps: hostApps() }));
			return;
		}

		if (req.method !== "POST" || path !== "/event") {
			res.writeHead(404).end();
			return;
		}

		if (cfg.token) {
			const got = req.headers["x-bridge-token"];
			if ((Array.isArray(got) ? got[0] : got) !== cfg.token) {
				log.warn("rejected /event: missing or wrong X-Bridge-Token");
				res.writeHead(401).end();
				return;
			}
		}

		const chunks: Buffer[] = [];
		let size = 0;
		req.on("data", (c: Buffer) => {
			size += c.length;
			if (size > MAX_BODY) {
				req.destroy();
				return;
			}
			chunks.push(c);
		});
		req.on("end", () => {
			// Acknowledge immediately; painting is fire-and-forget so we never
			// hold up the hook (and therefore Claude Code) on a slow repaint.
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ ok: true }));
			try {
				handleEvent(req, Buffer.concat(chunks).toString("utf8"));
			} catch (err) {
				log.error("failed to handle event", err);
			}
		});
		req.on("error", (err) => log.error("request error", err));
	});

	setInterval(pruneStaleSubagents, 60_000).unref();
	if (cfg.factoryStatusCommand) pollFactory(cfg);
	if (cfg.backgroundShells) watchSessions();

	server.on("error", (err) => log.error(`bridge error on ${cfg.host}:${cfg.port}`, err));
	server.listen(cfg.port, cfg.host, () => {
		log.info(`bridge listening on http://${cfg.host}:${cfg.port}/event — token ${cfg.token ? "required" : "disabled"}`);
	});
}
