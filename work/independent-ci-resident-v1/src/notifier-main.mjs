#!/usr/bin/env node
// The notifier task's entry, now empty (Owner 12-10, framework revision 27, PLAN-notify-delivery-20261210): node alerts ride the
// companion's heartbeat to the cloud, which pushes them to the Owner, and nothing writes the Owner's notification queue any more. Its
// self-checks (log-on failures, no companion heartbeat, repeated restarts) are covered by the cloud's "node silent".
// The frozen channel (windows/upgrade-apply.ps1, install-resident.ps1) still registers \Whimwren\WhimwrenCIResidentNotifier with this file,
// so it stays and ends at once with 0 until a reinstall needed for another reason drops the registration (framework revision 27); the toast code is gone (d324c74e).
// Empty on purpose: no process.exit here, since the package check imports every module of a generation in one process and an exit
// on import would end that check before it reports (d324c74e, PR #1602 affected-tests).
export {};
