#!/bin/sh
# Linux runner wrapper for the installed hook loader (see README.md): whimwren-runner-job-started.mjs next to this wrapper.
# Node: WHIMWREN_RUNNER_HOOK_NODE, else node.
d=$(dirname "$0"); f="$d/whimwren-runner-job-started.mjs"
exec "${WHIMWREN_RUNNER_HOOK_NODE:-node}" "$f"
