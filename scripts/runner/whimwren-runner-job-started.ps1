# Windows runner wrapper for the installed hook loader (see README.md): whimwren-runner-job-started.mjs, or on a host
# installed before the Whimwren rename (B7) clued-runner-job-started.mjs, next to this wrapper.
$node = if ($env:CLUED_RUNNER_HOOK_NODE) { $env:CLUED_RUNNER_HOOK_NODE } else { "node" }
$hook = Join-Path $PSScriptRoot "whimwren-runner-job-started.mjs"
if (-not (Test-Path -LiteralPath $hook -PathType Leaf)) { $hook = Join-Path $PSScriptRoot "clued-runner-job-started.mjs" }
& $node $hook
exit $LASTEXITCODE
