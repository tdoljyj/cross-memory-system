#!/bin/sh
# Linux runner wrapper for the installed hook loader (see README.md): whimwren-runner-job-started.mjs, or on a host
# installed before the Whimwren rename (B7) clued-runner-job-started.mjs, next to this wrapper.
d=$(dirname "$0"); f="$d/whimwren-runner-job-started.mjs"; [ -f "$f" ] || f="$d/clued-runner-job-started.mjs"
exec "${CLUED_RUNNER_HOOK_NODE:-node}" "$f"
