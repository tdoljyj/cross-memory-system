#!/bin/sh
# Run a Claude Code hook script with the first working Python 3 interpreter.
#
# .claude/settings.json used to call `python3` directly. On Windows `python3`
# is often the Microsoft Store App Execution Alias stub: it exits 49 (9009)
# without running anything, so every hook failed as a silent non-blocking
# error. Each candidate is probed before use. The hook replaces this shell
# (exec), so its stdin, output and exit status pass through unchanged.
#
# Usage: sh run_python.sh <script.py> [args...]
# WHIMWREN_HOOK_PYTHON names an interpreter to use instead of probing.
# WHIMWREN_HOOK_QUIET=1: without a working interpreter, exit 0 and say nothing. The plugin
# sets it on hooks that run every message or tool call; its SessionStart hook says it once.
# Version: 1.0.4

probe() {
  "$@" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)' </dev/null >/dev/null 2>&1
}

# Whimwren rename B7: the old CLUED_ name is still read; removed in the final clean-up batch.
given=${WHIMWREN_HOOK_PYTHON:-${CLUED_HOOK_PYTHON:-}}
if [ -n "$given" ]; then
  [ -z "${WHIMWREN_HOOK_QUIET:-}" ] || probe "$given" || exit 0
  exec "$given" "$@"
fi

case "$(uname -s 2>/dev/null)" in
  MINGW*|MSYS*|CYGWIN*) candidates="py python python3" ;;
  *) candidates="python3 python" ;;
esac

for candidate in $candidates; do
  command -v "$candidate" >/dev/null 2>&1 || continue
  if [ "$candidate" = py ]; then
    probe py -3 && exec py -3 "$@"
  else
    probe "$candidate" && exec "$candidate" "$@"
  fi
done

[ -z "${WHIMWREN_HOOK_QUIET:-}" ] || exit 0
echo "Whimwren hook: no working Python 3.8+ interpreter (tried: $candidates); $1 did not run." >&2
exit 1
