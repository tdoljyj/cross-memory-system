// B7-4: node identity names (services, scheduled tasks, firewall rule, install dirs, local accounts, Linux units /
// hook folders, distro) are Whimwren names; the uninstall clean-up enumerates the old Clued names AND the new
// Whimwren names, so a host of either name is cleaned completely ("cannot upgrade, delete it all and reinstall").
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const WORK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(WORK, "..", "..");
const read = (rel) => fs.readFileSync(path.join(WORK, rel), "utf8");
const readRoot = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

test("uninstall clean-up: both the Clued and the Whimwren names are enumerated and removed", () => {
  const uninstall = read("windows/uninstall-resident.ps1");
  for (const oldName of ["CluedCIResident", "CluedCISwapBroker", "CluedCIUpgrader", "CluedRunnerSlots", "CluedCIResidentCompanion", "CluedCIResidentCompanionStart", "CluedCIResidentNotifier", "CluedCIResidentCompanionFallback", "CluedCIFleetReinstall", "CluedCIResident-BlockOutbound", "C:\\ProgramData\\CluedIndependentCI", "C:\\clued-ci", "C:\\ProgramData\\CluedControl", "C:\\ProgramData\\CluedRunnerHook", "clued-runner"]) {
    assert.ok(uninstall.includes(oldName), `uninstall must still remove the old item ${oldName}`);
  }
  for (const newName of ["WhimwrenCIResident", "WhimwrenCISwapBroker", "WhimwrenCIUpgrader", "WhimwrenRunnerSlots", "WhimwrenCIResidentCompanion", "WhimwrenCIResidentCompanionStart", "WhimwrenCIResidentNotifier", "WhimwrenCIResidentCompanionFallback", "WhimwrenCIFleetReinstall", "WhimwrenCIResident-BlockOutbound", "C:\\ProgramData\\WhimwrenIndependentCI", "C:\\whimwren-ci", "C:\\ProgramData\\WhimwrenControl", "C:\\ProgramData\\WhimwrenRunnerHook", "whimwren-runner"]) {
    assert.ok(uninstall.includes(newName), `uninstall must remove the new item ${newName}`);
  }
  // The task folders are enumerated as both names, not one.
  assert.match(uninstall, /\\Clued\\/);
  assert.match(uninstall, /\\Whimwren\\/);
  // Linux clean-up: old systemd units, old binaries and the old distro names go with the new ones.
  const linuxUninstall = read("linux/uninstall-resident-linux.sh");
  for (const oldName of ["clued-ci-worker@", "clued-ci-wsprep@", "clued-ci-archive@", "clued-ci-resident-linux", "clued-ci-upgrade-linux", "clued-ci-install-source-v2", "clued-runner-slots", "CluedCI-Linux", "CluedResident-Linux"]) {
    assert.ok(linuxUninstall.includes(oldName), `Linux uninstall must still remove the old item ${oldName}`);
  }
  for (const newName of ["whimwren-ci-worker@", "whimwren-ci-wsprep@", "whimwren-ci-archive@", "whimwren-ci-resident-linux", "whimwren-ci-upgrade-linux", "whimwren-ci-install-source-v2", "whimwren-runner-slots", "WhimwrenCI-Linux", "WhimwrenResident-Linux"]) {
    assert.ok(linuxUninstall.includes(newName), `Linux uninstall must remove the new item ${newName}`);
  }
});

test("Linux clean-up: the unit patterns and the hook folders of both names are enumerated", () => {
  const uninstall = read("linux/uninstall-resident-linux.sh");
  assert.match(uninstall, /UNIT_PATTERNS="clued-ci-\*@\*\.service whimwren-ci-\*@\*\.service"/);
  assert.match(uninstall, /HOOK_DIRS="\/opt\/whimwren-runner-hook \/opt\/clued-runner-hook"/);
  // The two patterns reach systemctl and the unit move loop; the hook folders are moved into the kept directory.
  assert.match(uninstall, /systemctl list-units[^\n]*\$UNIT_PATTERNS/);
  assert.match(uninstall, /for d in \$HOOK_DIRS; do/);
});

test("hook loader: the install dir is the Whimwren name, the old Clued dir is still read for an old host", async () => {
  const { HOOK_DIRS, LEGACY_HOOK_DIRS } = await import("../../../scripts/runner/install-hook-loader.mjs");
  assert.deepEqual(HOOK_DIRS, { linux: "/opt/whimwren-runner-hook", win32: "C:\\ProgramData\\WhimwrenRunnerHook" });
  assert.deepEqual(LEGACY_HOOK_DIRS, { linux: "/opt/clued-runner-hook", win32: "C:\\ProgramData\\CluedRunnerHook" });
  const loaderTest = readRoot("scripts/runner/install-hook-loader.test.mjs");
  assert.match(loaderTest, /WhimwrenRunnerHook/);
});
