# Windows runner wrapper for the installed hook loader (see README.md): whimwren-runner-job-started.mjs next to this wrapper.
# Node: WHIMWREN_RUNNER_HOOK_NODE, else node.
$node = if ($env:WHIMWREN_RUNNER_HOOK_NODE) { $env:WHIMWREN_RUNNER_HOOK_NODE } else { "node" }
$hook = Join-Path $PSScriptRoot "whimwren-runner-job-started.mjs"
& $node $hook
exit $LASTEXITCODE
