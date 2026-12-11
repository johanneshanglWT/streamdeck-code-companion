#!/usr/bin/env bash
#
# Forward a Claude Code hook event to the Stream Deck Claude Companion bridge.
#
# Wired into ~/.claude/settings.json for UserPromptSubmit / PreToolUse /
# PostToolUse / PostToolUseFailure / Notification / Stop / StopFailure /
# SessionStart / SessionEnd. The raw hook JSON arrives on stdin and is forwarded
# unchanged; the session name + host app ride along as HTTP headers (the hook
# payload itself carries neither env vars nor the host terminal).
#
# Host-app auto-detection: the hook runs as a descendant of the Claude process,
# which lives inside the terminal/editor. We walk the process tree up to the
# first GUI app bundle so the Stream Deck key can focus the right app on press
# without any per-user configuration. Result is cached per session.
#
# Fire-and-forget: short timeouts, all output discarded, always exits 0 so a slow
# or absent bridge never blocks Claude Code.
#
# Environment:
#   CLAUDE_BUTTON            session name -> X-Claude-Button (falls back to cwd basename in the bridge)
#   STREAMDECK_BRIDGE_URL    bridge endpoint (default http://127.0.0.1:8765/event)
#   STREAMDECK_BRIDGE_TOKEN  shared secret -> X-Bridge-Token (only if the bridge requires one)
#
set -u

# Walk up from this script's parent until we hit a *.app bundle; print its name.
detect_host_app() {
	local pid="${PPID}" comm app hop=0
	while [ "$pid" -gt 1 ] && [ "$hop" -lt 15 ]; do
		comm=$(ps -o comm= -p "$pid" 2>/dev/null) || break
		case "$comm" in
			*.app/*)
				app="${comm%%.app/*}.app"   # strip from the first .app/ onward
				app="${app##*/}"            # basename: "Visual Studio Code.app"
				printf '%s' "${app%.app}"   # -> "Visual Studio Code"
				return 0 ;;
		esac
		pid=$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d '[:space:]') || break
		hop=$((hop + 1))
	done
	return 1
}

payload="$(cat)"
url="${STREAMDECK_BRIDGE_URL:-http://127.0.0.1:8765/event}"

# Cache the (somewhat costly) tree walk per session so only the first hook pays.
sid="$(printf '%s' "$payload" | sed -n 's/.*"session_id"[^"]*"\([^"]*\)".*/\1/p' | head -1)"
cache="${TMPDIR:-/tmp}/sd-claude-host-${sid:-none}"
case "$(uname -s 2>/dev/null)" in MINGW*|MSYS*|CYGWIN*) is_windows=1 ;; *) is_windows= ;; esac
if [ -n "$is_windows" ]; then
	# Windows: no .app bundles to walk to; the env tells us the host instead.
	host_app=""
	case "${CLAUDE_CODE_ENTRYPOINT:-}" in *vscode*) host_app="vscode" ;; esac
	[ -z "$host_app" ] && [ "${TERM_PROGRAM:-}" = "vscode" ] && host_app="vscode"
	[ -z "$host_app" ] && [ -n "${WT_SESSION:-}" ] && host_app="WindowsTerminal"
elif [ -n "$sid" ] && [ -f "$cache" ]; then
	host_app="$(cat "$cache" 2>/dev/null)"
else
	host_app="$(detect_host_app || printf '')"
	[ -n "$sid" ] && printf '%s' "$host_app" >"$cache" 2>/dev/null
fi

args=(-s --connect-timeout 1 -m 2 -X POST "$url" -H "Content-Type: application/json")
[ -n "${CLAUDE_BUTTON:-}" ] && args+=(-H "X-Claude-Button: ${CLAUDE_BUTTON}")
[ -n "${STREAMDECK_BRIDGE_TOKEN:-}" ] && args+=(-H "X-Bridge-Token: ${STREAMDECK_BRIDGE_TOKEN}")
[ -n "$host_app" ] && args+=(-H "X-Claude-Host-App: ${host_app}")
args+=(-H "X-Claude-Host: $(hostname -s 2>/dev/null)")

curl "${args[@]}" --data-binary "$payload" >/dev/null 2>&1 || true
exit 0
