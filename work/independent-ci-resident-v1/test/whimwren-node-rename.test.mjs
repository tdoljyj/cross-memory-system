// B7-4: node identity names (services, scheduled tasks, firewall rule, install dir, runner slot helper, the resident's
// own WSL distro, Linux units) are Whimwren names; the uninstall clean-up enumerates the old Clued names AND the new
// Whimwren names, so a host of either name is cleaned completely ("cannot upgrade, delete it all and reinstall").
// It removes only what the resident itself installed: the host's GitHub runner (hook folder, local accounts, shared
// runner distro CluedCI-Linux) is never touched (DESIGN.md:927 "runner 保持原样"). Every assertion below names the
// line that performs the action, not just a string somewhere in the file.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const WORK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(WORK, "..", "..");
const read = (rel) => fs.readFileSync(path.join(WORK, rel), "utf8");
const readRoot = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

// A PowerShell line with its trailing comment cut and whole-line comments dropped: the negative assertions below look
// for what the script DOES, not for a word in a comment.
const psCode = (text) => text.split("\n").filter((l) => !/^\s*#/.test(l)).map((l) => l.replace(/\s#.*$/, "")).join("\n");
const psLine = (text, needle) => {
  const found = text.split("\n").find((l) => l.includes(needle));
  assert.ok(found, `no line with ${needle}`);
  return found;
};

test("Windows uninstall: the resident's own items are enumerated under both names and the names reach the removing line", () => {
  const uninstall = read("windows/uninstall-resident.ps1");
  // Services: both name sets in $ServiceNames, the one list the sc.exe stop/delete loops walk.
  const services = psLine(uninstall, "$ServiceNames = @(");
  for (const name of ["WhimwrenCIResident", "WhimwrenCISwapBroker", "WhimwrenCIUpgrader", "WhimwrenRunnerSlots", "CluedCIResident", "CluedCISwapBroker", "CluedCIUpgrader", "CluedRunnerSlots"]) {
    assert.ok(services.includes(`'${name}'`), `$ServiceNames must hold ${name}`);
  }
  assert.match(uninstall, /foreach \(\$name in \$ServiceNames\) \{\n\s+if \(\$name -like '\*Upgrader' -and -not \$plan\.upgraderService\) \{ continue \}\n\s+if \(Get-Service -Name \$name -ErrorAction SilentlyContinue\) \{ & \$Sc delete \$name \| Out-Null \}/);
  // Tasks: both folders (\Whimwren\ and the old \Clued\) and both name sets, walked by the stop/unregister loop.
  assert.match(psLine(uninstall, "$TaskFolders = @("), /'\\Whimwren\\', '\\Clued\\'/);
  const tasks = psLine(uninstall, "$TaskNames = @(");
  for (const name of ["WhimwrenCIResidentCompanionStart", "WhimwrenCIResidentCompanion", "WhimwrenCIResidentCompanionFallback", "WhimwrenCIResidentNotifier", "WhimwrenCIFleetReinstall", "CluedCIResidentCompanionStart", "CluedCIResidentCompanion", "CluedCIResidentCompanionFallback", "CluedCIResidentNotifier", "CluedCIFleetReinstall"]) {
    assert.ok(tasks.includes(`'${name}'`), `$TaskNames must hold ${name}`);
  }
  assert.match(uninstall, /foreach \(\$folder in \$TaskFolders\) \{\n\s+foreach \(\$task in \$TaskNames\) \{\n\s+if \(-not \(Get-ScheduledTask -TaskPath \$folder -TaskName \$task -ErrorAction SilentlyContinue\)\) \{ continue \}\n\s+try \{ Stop-ScheduledTask -TaskPath \$folder -TaskName \$task -ErrorAction Stop \} catch \{ \}\n\s+if \(\$task -like '\*FleetReinstall'\) \{ Disable-ScheduledTask -TaskPath \$folder -TaskName \$task \| Out-Null \}\n\s+Unregister-ScheduledTask -TaskPath \$folder -TaskName \$task -Confirm:\$false/);
  // Firewall rule: both names in the list the Remove-NetFirewallRule loop walks.
  assert.match(psLine(uninstall, "$FirewallRuleNames = @("), /'WhimwrenCIResident-BlockOutbound', 'CluedCIResident-BlockOutbound'/);
  assert.match(uninstall, /foreach \(\$rule in \$FirewallRuleNames\) \{ Get-NetFirewallRule -Name \$rule -ErrorAction SilentlyContinue \| Remove-NetFirewallRule \}/);
  // The runner slot services under both names: stopped, then deleted, and the delete follows the stop inside that loop.
  const slotsLoop = uninstall.indexOf("foreach ($name in @('WhimwrenRunnerSlots', 'CluedRunnerSlots')) {");
  const slotsStop = uninstall.indexOf("& $Sc stop $name | Out-Null", slotsLoop);
  const slotsDelete = uninstall.indexOf("& $Sc delete $name | Out-Null", slotsStop);
  assert.ok(slotsLoop > 0 && slotsStop > slotsLoop && slotsDelete > slotsStop, "both runner slot service names are stopped and deleted by one loop");
  // The runner slot helper binary is probed under both names; both paths are in the process list waited for before the rename.
  const slotsProbe = psLine(uninstall, "$slotsExes = @(");
  assert.ok(slotsProbe.includes("(Join-Path $Root 'bin\\WhimwrenRunnerSlots.exe')") && slotsProbe.includes("(Join-Path $Root 'bin\\CluedRunnerSlots.exe')"), "the helper is probed under the new and the old name");
  // B6: the slot helper pins its slots root to C:\clued-ci\slots (RunnerSlotCore.SlotsRoot) and refuses any other
  // with RUNNER_SLOT_USAGE; passing a second root would abort the uninstall on its first call. Only that one root is
  // passed, to both verbs, and the whimwren root does not appear in the script at all.
  const slotsLoopLine = psLine(uninstall, "foreach ($slotsExe in $slotsExes) {");
  assert.ok(slotsLoopLine.length > 0, "the helper is still probed per detected binary");
  const oldServiceCall = psLine(uninstall, "& $slotsExe --old-service ");
  assert.ok(/& \$slotsExe --old-service 'C:\\clued-ci\\slots'/.test(oldServiceCall), `--old-service must pass only the root the helper accepts, got: ${oldServiceCall.trim()}`);
  const oldServiceRestoreCall = psLine(uninstall, "& $slotsExe --old-service-restore ");
  assert.ok(/& \$slotsExe --old-service-restore 'C:\\clued-ci\\slots'/.test(oldServiceRestoreCall), `--old-service-restore must pass only the root the helper accepts, got: ${oldServiceRestoreCall.trim()}`);
  assert.ok(!/whimwren-ci\\slots/i.test(uninstall), "the helper's root is C:\\clued-ci\\slots; C:\\whimwren-ci\\slots is not a root it accepts");
  const waited = psLine(uninstall, "$installed = @(");
  assert.ok(waited.includes("(Join-Path $Root 'bin\\WhimwrenRunnerSlots.exe')") && waited.includes("(Join-Path $Root 'bin\\CluedRunnerSlots.exe')"), "$installed must hold both helper paths");
  // N1: both helper exe names must sit in the same Win32_Process filter line; no branch lets one name alone satisfy this.
  const procFilter = psLine(uninstall, "Get-CimInstance -ClassName Win32_Process");
  assert.ok(procFilter.includes("Name='WhimwrenRunnerSlots.exe'") && procFilter.includes("Name='CluedRunnerSlots.exe'"), "the process filter names both helper executables on the same line");
  // The resident's own WSL distro under its old and its new name only, with the NULs of wsl.exe --list --quiet removed first.
  assert.match(psLine(uninstall, "$WslDistros = @("), /\$WslDistros = @\('WhimwrenResident-Linux', 'CluedResident-Linux'\)/);
  assert.match(uninstall, /foreach \(\$distro in \$WslDistros\) \{\n\s+\$have = @\(& wsl\.exe --list --quiet 2>\$null \| ForEach-Object \{ \(\(\[string\]\$_\) -replace "`0", ''\)\.Trim\(\) \}\)\n\s+if \(\$have -ccontains \$distro\) \{ & wsl\.exe --unregister \$distro \| Out-Null \}/);
});

test("Windows uninstall: the host's GitHub runner is left alone (no hook folder, no local account, no shared distro, no plan entry for what is not done)", () => {
  const text = read("windows/uninstall-resident.ps1");
  const code = psCode(text);
  // B2/B3/B4: the hook folder, the runner accounts and the shared runner distro CluedCI-Linux are the host runner's.
  for (const forbidden of ["RunnerHook", "Remove-LocalUser", "Get-LocalUser", "clued-runner", "whimwren-runner", "CluedCI-Linux", "WhimwrenCI-Linux", "HookDirs", "RunnerAccounts", "ControlDirs"]) {
    assert.ok(!code.includes(forbidden), `the uninstall code must not touch ${forbidden} (host runner stays untouched)`);
  }
  // F3: the plan lists only what the script does: no controlDirs/hookDirs, the resident's distro stays.
  const plan = text.slice(text.indexOf("$plan = [ordered]@{"), text.indexOf("$sha = Sha256Text"));
  for (const stale of ["controlDirs", "hookDirs", "runnerAccounts"]) assert.ok(!plan.includes(stale), `the plan must not carry ${stale}`);
  assert.ok(plan.includes("wslDistros = $WslDistros"), "the plan keeps the distro it unregisters");
  // B1: the upgrader probe wraps its pipeline in @(...) so .Count never reads a bare pipeline under StrictMode 2.0.
  assert.match(text, /upgraderService = \[bool\]\(@\(\$ServiceNames \| Where-Object \{ \$_ -like '\*Upgrader' \}[^\n]*\)\.Count\)/);
});

test("Linux uninstall: the units and the resident's own binary directories of both name sets are moved (never deleted)", () => {
  const uninstall = read("linux/uninstall-resident-linux.sh");
  // F2: the unit list names both sets and is what the plan and the move loop walk; a declaration no line uses cannot pass this.
  const units = psLine(uninstall, "UNITS=\"");
  for (const unit of ["whimwren-ci-worker@.service", "whimwren-ci-wsprep@.service", "whimwren-ci-archive@.service", "clued-ci-worker@.service", "clued-ci-wsprep@.service", "clued-ci-archive@.service"]) {
    assert.ok(units.includes(unit), `UNITS must hold ${unit}`);
  }
  assert.match(uninstall, /\$\(cd \$UNIT_DIR && ls \$UNITS 2>\/dev\/null \| tr '\\n' ' '\)/);
  assert.match(uninstall, /for u in \$UNITS; do\n\s+if \[ -e "\$UNIT_DIR\/\$u" \]; then mv -n "\$UNIT_DIR\/\$u" "\$keep\/units\/\$u"; fi\n\s+done/);
  // Both unit patterns reach systemctl list-units, so an active unit of either name is refused.
  assert.match(uninstall, /UNIT_PATTERNS="clued-ci-\*@\*\.service whimwren-ci-\*@\*\.service"/);
  assert.match(uninstall, /systemctl list-units[^\n]*\$UNIT_PATTERNS/);
  // The resident's own binaries live inside these two directories (resident-v1/bin, upgrade-v2/bin); moving the directories
  // moves whatever names they carry, old or new.
  assert.match(uninstall, /if \[ -e "\$OPT" \]; then mv -n "\$OPT" "\$keep\/resident-v1"; fi/);
  assert.match(uninstall, /if \[ -e "\$UPG" \]; then mv -n "\$UPG" "\$keep\/upgrade-v2"; fi/);
  // B2/F2: nothing declared-but-unused is left behind, and the host runner's hook folder is not moved.
  assert.ok(!/^BINARIES=/m.test(uninstall), "no BINARIES list that no line uses");
  assert.ok(!uninstall.includes("HOOK_DIRS") && !uninstall.includes("runner-hook"), "the host runner's hook folder is not touched");
});

test("hook loader: the install dir is the Whimwren name, the old Clued dir is still read for an old host", async () => {
  const { HOOK_DIRS, LEGACY_HOOK_DIRS } = await import("../../../scripts/runner/install-hook-loader.mjs");
  assert.deepEqual(HOOK_DIRS, { linux: "/opt/whimwren-runner-hook", win32: "C:\\ProgramData\\WhimwrenRunnerHook" });
  assert.deepEqual(LEGACY_HOOK_DIRS, { linux: "/opt/clued-runner-hook", win32: "C:\\ProgramData\\CluedRunnerHook" });
  const loaderTest = readRoot("scripts/runner/install-hook-loader.test.mjs");
  assert.match(loaderTest, /WhimwrenRunnerHook/);
});
