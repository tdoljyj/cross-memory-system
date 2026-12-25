// B7-4b (PLAN-489152fa-B7-4b sections 2.2 A, 3.1, 3.2 and 3.5): the shared half of the new-install rename. The machine
// names (services, tasks, firewall rules, executables, Linux units) are Whimwren literals in the code and the old Clued
// name is derived by one rule, nodeName(name, brand); the brand is read from the node's install root (brandOfRoot), never
// from a switch. Written before the change: every test below is red on the tree before it (see the report).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { removeTestDirectory } from '../../../scripts/ci/test-temp-cleanup.mjs';

const WORK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(WORK, rel), "utf8");

// ---- 1. the one rule and the brand read from the root ----
test("node names: nodeName derives the old name in three cases and brandOfRoot reads the install root", async () => {
  const { brandOfRoot, nodeName } = await import("../src/node-names.mjs");
  // whimwren brand: the literal as written, nothing is rewritten.
  for (const name of ["WhimwrenCIResident", "WhimwrenRunnerSlots", "WhimwrenCompanionJobHost.exe",
    "whimwren-ci-worker@.service", "WHIMWREN_RUNNER_HOOK_TOKEN", "WhimwrenCIResident-BlockOutbound", "no-brand-word"]) {
    assert.equal(nodeName(name, "whimwren"), name, `whimwren brand keeps ${name}`);
  }
  // clued brand: the three case forms become their old name, anything else is untouched.
  assert.equal(nodeName("WhimwrenCIResident", "clued"), "CluedCIResident");
  assert.equal(nodeName("WhimwrenCISwapBroker", "clued"), "CluedCISwapBroker");
  assert.equal(nodeName("WhimwrenRunnerSlots", "clued"), "CluedRunnerSlots");
  assert.equal(nodeName("WhimwrenCompanionJobHost.exe", "clued"), "CluedCompanionJobHost.exe");
  assert.equal(nodeName("whimwren-ci-worker@.service", "clued"), "clued-ci-worker@.service");
  assert.equal(nodeName("whimwren-ci-wsprep@.service", "clued"), "clued-ci-wsprep@.service");
  assert.equal(nodeName("whimwren-ci-archive@.service", "clued"), "clued-ci-archive@.service");
  assert.equal(nodeName("WHIMWREN_RUNNER_HOOK_TOKEN", "clued"), "CLUED_RUNNER_HOOK_TOKEN");
  assert.equal(nodeName("WhimwrenCIResident-BlockOutbound", "clued"), "CluedCIResident-BlockOutbound");
  // a name with no brand word is the same under both brands, and the old name fed back in comes out unchanged.
  assert.equal(nodeName("no-brand-word", "clued"), "no-brand-word");
  assert.equal(nodeName("CluedCIResident", "clued"), "CluedCIResident");
  assert.equal(nodeName("CluedCIResident", "whimwren"), "CluedCIResident");
  // the old name is not rewritten a second time
  for (const name of ["WhimwrenCIResident", "whimwren-ci-worker@.service", "WHIMWREN_TOKEN"]) {
    assert.equal(nodeName(nodeName(name, "clued"), "whimwren"), nodeName(name, "clued"), `${name}: clued is not rewritten again`);
  }
  // the brand is the install root, both spellings of the Whimwren root and the old Clued root.
  assert.equal(brandOfRoot("C:\\ProgramData\\WhimwrenIndependentCI\\resident"), "whimwren");
  assert.equal(brandOfRoot("C:\\ProgramData\\WhimwrenIndependentCI"), "whimwren");
  assert.equal(brandOfRoot("/opt/whimwren-independent-ci/resident-v1"), "whimwren");
  assert.equal(brandOfRoot("/opt/whimwren-independent-ci/upgrade-v2/bin/clued-ci-upgrade-linux"), "whimwren");
  assert.equal(brandOfRoot("C:\\ProgramData\\CluedIndependentCI\\resident"), "clued");
  assert.equal(brandOfRoot("/opt/clued-independent-ci/resident-v1"), "clued");
  assert.equal(brandOfRoot(""), "clued");
  assert.equal(brandOfRoot(undefined), "clued");
});

// ---- 2. F5: the companion's embedded quiescence probe sees a whimwren-ci unit ----
// The probe is the python snippet in src/companion.mjs (LINUX_QUIESCENCE_PROBE). It is run for real here: a local
// subprocess.py stub (in the child's cwd, so it shadows the stdlib module) answers systemctl list-jobs with an active
// whimwren-ci-worker@... unit, and the root tool with a quiet proof. A unit of the new name must count, so the answer
// is "not quiet" (pendingJobsQuiet false); before the change the prefix was clued-ci- only, the probe saw no unit, went
// on to the root tool and answered pendingJobsQuiet true.
const SYSTEMCTL_STUB = String.raw`import json,sys
class R:
    def __init__(self, returncode, stdout, stderr=''):
        self.returncode=returncode; self.stdout=stdout; self.stderr=stderr
def run(argv, **kw):
    if argv and argv[0]=='/usr/bin/systemctl':
        return R(0, '1 whimwren-ci-worker@0a1b2c3d4e5f6a7b.service start running\n')
    if len(argv)>3 and argv[1]=='quiescence' and argv[2]=='--batch':
        return R(0, json.dumps({'linuxUnitsInactive':True,'containersZero':True}))
    return R(1,'','unexpected argv '+repr(argv))
`;
function probeSnippet() {
  const text = read("src/companion.mjs");
  const at = text.indexOf("const LINUX_QUIESCENCE_PROBE = String.raw`");
  assert.ok(at >= 0, "src/companion.mjs carries the embedded quiescence probe");
  const start = text.indexOf("`", at) + 1;
  const end = text.indexOf("`;", start);
  assert.ok(end > start, "the embedded probe is one template literal");
  return text.slice(start, end);
}
test("F5: the embedded quiescence probe counts an active whimwren-ci-worker unit (and a clued-ci one too)", async () => {
  const snippet = probeSnippet();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "whimwren-probe-"));
  try {
    const argv = ["-c", snippet, "quiescence", "--batch", "0123456789abcdef-0123456789ab"];
    fs.writeFileSync(path.join(dir, "subprocess.py"), SYSTEMCTL_STUB);
    const child = spawnSync("python", argv, { cwd: dir, encoding: "utf8" });
    assert.equal(child.error, undefined, `python must run the embedded probe: ${child.error}`);
    const answer = JSON.parse(String(child.stdout).trim());
    assert.equal(answer.pendingJobsQuiet, false, `an active whimwren-ci-worker unit is a pending job, got ${child.stdout}`);
    // the same stub with the old unit name still counts (both prefixes are accepted, F5)
    fs.writeFileSync(path.join(dir, "subprocess.py"), SYSTEMCTL_STUB.replace("whimwren-ci-worker@", "clued-ci-worker@"));
    const old = spawnSync("python", argv, { cwd: dir, encoding: "utf8" });
    assert.equal(JSON.parse(String(old.stdout).trim()).pendingJobsQuiet, false, `an active clued-ci-worker unit still counts, got ${old.stdout}`);
    // no job at all: the probe goes to the root tool and reports quiet
    fs.writeFileSync(path.join(dir, "subprocess.py"), SYSTEMCTL_STUB.replace("1 whimwren-ci-worker@0a1b2c3d4e5f6a7b.service start running", ""));
    const quiet = spawnSync("python", argv, { cwd: dir, encoding: "utf8" });
    assert.equal(JSON.parse(String(quiet.stdout).trim()).pendingJobsQuiet, true, `no job is quiet, got ${quiet.stdout}`);
  } finally { await removeTestDirectory(dir); }
});

// ---- 3. fleet install: the Linux external pins' units come from the node's brand ----
// install.mjs:480 held the three unit names as literals. They are now derived from the root (linuxUnits(root)); the
// old Clued root gives the three old names byte for byte, a Whimwren root gives the three Whimwren names.
test("fleet install: the Linux pins' unit names are whimwren-ci-* under the Whimwren root and clued-ci-* under the Clued root", async () => {
  const mod = await import("../rollout/fleet/install.mjs");
  assert.equal(typeof mod.linuxUnits, "function", "install.mjs exports linuxUnits(root)");
  assert.deepEqual(mod.linuxUnits("C:\\ProgramData\\WhimwrenIndependentCI\\resident"),
    ["whimwren-ci-worker@.service", "whimwren-ci-wsprep@.service", "whimwren-ci-archive@.service"]);
  assert.deepEqual(mod.linuxUnits("C:\\ProgramData\\CluedIndependentCI\\resident"),
    ["clued-ci-worker@.service", "clued-ci-wsprep@.service", "clued-ci-archive@.service"]);
  // the default root is still the old one in this PR (it moves with the root switch), so the default brand is whimwren
  assert.deepEqual(mod.linuxUnits(mod.DEFAULT_ROOT), ["clued-ci-worker@.service", "clued-ci-wsprep@.service", "clued-ci-archive@.service"]);
});

// ---- 4. whitelist: no hand-written old node name in the shared tree ----
// Old node names (the install-time service, task, firewall, executable and unit names) may appear only as the package's
// own internal paths (C class, not renamed: the frozen Linux upgrader's whitelist), as the install root, or as the old
// name of something this PR must not touch. Everything else comes from nodeName.
const SCAN = [
  ["src", (rel) => rel.endsWith(".mjs")],
  ["rollout/fleet", (rel) => /\.(?:mjs|ps1|json)$/.test(rel)],
  ["reinstall/launcher", () => true],
  ["reinstall", (rel) => /^reinstall\/[^/]+\.ps1$/.test(rel)],
  ["drill", (rel) => /\.(?:json|ps1|mjs)$/.test(rel)],
];
const OLD_NAME = /CluedCIResident|CluedCISwapBroker|CluedCIUpgrader|CluedRunnerSlots|CluedCompanion[A-Za-z0-9]*|CluedNotifier|\\Clued\\|clued-ci-(?:worker|wsprep|archive)@/;
// C class (PLAN 2.2 C): never renamed by this PR.
const EXCEPTIONS = [
  /systemd[/\\]clued-ci-(?:worker|wsprep|archive)@\.service/,                        // package-internal path
  /linux[/\\]bin[/\\]clued-ci-(?:resident-linux|runner-slots)/,                      // package-internal path
  /(?:upgrade-v2|linux-pkg)[/\\]bin[/\\]clued-ci-/,                                  // package-internal path
  /tools[/\\]clued-ci-install-source-v2/,                                            // package-internal path
  /clued-ci-upgrade-linux/,                                                          // frozen Linux upgrade tool
  /CluedControl/,                                                                    // Source v2 control plane
  /CluedResident-Linux|CluedCI-Linux/,                                               // WSL distro
  /C:\\clued-ci\b/,                                                                  // runner slot root
  /clued-runner\b/,                                                                  // runner account
  /clued-ci-\$\{/,                                                                   // runner name template
  /clued-ci-[a-z0-9-]*-win-[0-9]{2}/,                                                // runner name
  /clued-ci-\*/i,                                                                    // runner service pattern
];
function walk(dir, accept, out = []) {
  const abs = path.join(WORK, dir);
  if (!fs.existsSync(abs)) return out;
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) { walk(rel, accept, out); continue; }
    if (/\.test\.mjs$|\.md$|\.txt$/.test(rel) || rel.startsWith("rollout/fleet/test/") || rel.includes("/fixtures/")) continue;
    if (accept(rel)) out.push(rel);
  }
  return out;
}
test("whitelist: old node names appear only in the C-class exception list or in src/node-names.mjs", () => {
  const files = [...new Set(SCAN.flatMap(([dir, accept]) => walk(dir, accept)))].sort();
  assert.ok(files.length > 20, `the scan must cover the shared tree, got ${files.length} files`);
  const offending = [];
  for (const rel of files) {
    if (rel === "src/node-names.mjs") continue;
    const lines = read(rel).split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!OLD_NAME.test(line)) continue;
      if (EXCEPTIONS.some((re) => re.test(line))) continue;
      // a comment (prose about the rename) is not a name the code writes
      if (/^\s*(?:\/\/|#|\*)/.test(line)) continue;
      offending.push(`${rel}:${i + 1}: ${line.trim().slice(0, 160)}`);
    }
  }
  assert.deepEqual(offending, [], `old node names written by hand (${offending.length}):\n${offending.join("\n")}`);
});

// ---- 5. scripts/runner: the hook loader's folders are already the Whimwren ones and stay so ----
test("scripts/runner: the hook loader keeps the Whimwren install folders and the old ones as the legacy read", async () => {
  const { HOOK_DIRS, LEGACY_HOOK_DIRS, hookDirFor } = await import("../../../scripts/runner/install-hook-loader.mjs");
  assert.deepEqual(HOOK_DIRS, { linux: "/opt/whimwren-runner-hook", win32: "C:\\ProgramData\\WhimwrenRunnerHook" });
  assert.deepEqual(LEGACY_HOOK_DIRS, { linux: "/opt/clued-runner-hook", win32: "C:\\ProgramData\\CluedRunnerHook" });
  const has = (...present) => (p) => present.includes(p);
  assert.equal(hookDirFor("linux", has("/opt/clued-runner-hook")), "/opt/clued-runner-hook");
  assert.equal(hookDirFor("win32", has()), "C:\\ProgramData\\WhimwrenRunnerHook");
});

// ---- 6. B7-delta1 (task 489152fa): the installed root and the target root are two answers ----
// Platform-independent half of rollout/fleet/test/delta-root-switch.test.mjs and reinstall/test/test_delta_root.py: those two run in the
// Windows fleet suite and the reinstall-python suite; these assertions run everywhere.
test("delta1: the target root is still the old root and resolveInstalledRoot answers new, old or null", async () => {
  const { CI_ROOT, DEFAULT_ROOT, INSTALLED_ROOT_CANDIDATES, NEW_ROOT, resolveInstalledRoot, planRootsOf } = await import("../rollout/fleet/install.mjs");
  const OLD = "C:\\ProgramData\\CluedIndependentCI\\resident";
  assert.equal(DEFAULT_ROOT, OLD, "DEFAULT_ROOT keeps its value");
  assert.equal(CI_ROOT, "C:\\ProgramData\\CluedIndependentCI", "CI_ROOT keeps its value");
  assert.equal(NEW_ROOT, "C:\\ProgramData\\WhimwrenIndependentCI\\resident");
  assert.deepEqual([...INSTALLED_ROOT_CANDIDATES], [NEW_ROOT, OLD]);
  const receiptAt = (...rs) => (f) => rs.some((r) => f === path.join(r, "install", "install-receipt.json"));
  assert.equal(resolveInstalledRoot(receiptAt(NEW_ROOT, OLD)), NEW_ROOT, "new root with a receipt wins");
  assert.equal(resolveInstalledRoot(receiptAt(OLD)), OLD, "only the old root has one: the old root");
  assert.equal(resolveInstalledRoot(receiptAt()), null, "neither: first install");
  assert.equal(resolveInstalledRoot(receiptAt("C:\\ProgramData\\OtherIndependentCI\\resident")), null, "a third root is not a resident");
  assert.deepEqual(planRootsOf({ installedRoot: OLD, targetRoot: OLD }), { installedRoot: OLD, targetRoot: OLD }, "today both are the same root");
  assert.deepEqual(planRootsOf({ installedRoot: NEW_ROOT, targetRoot: OLD }), { installedRoot: NEW_ROOT, targetRoot: OLD });
  assert.throws(() => planRootsOf({ installedRoot: "C:\\ProgramData\\OtherIndependentCI\\resident", targetRoot: OLD }), (e) => e.code === "PLAN_INSTALLED_ROOT_REFUSED");
  assert.throws(() => planRootsOf({ installedRoot: null, targetRoot: NEW_ROOT }), (e) => e.code === "PLAN_TARGET_ROOT_REFUSED");
});

test("delta1: the launcher names both root pairs, sweeps both CI parents and takes both evidence prefixes", () => {
  const T = read("reinstall/launcher/template.ps1");
  assert.match(T, /^\$InstalledRoot = 'C:\\ProgramData\\CluedIndependentCI\\resident'$/m);
  assert.match(T, /^\$TargetRoot = 'C:\\ProgramData\\CluedIndependentCI\\resident'$/m);
  assert.match(T, /^\$InstalledCiRoot = 'C:\\ProgramData\\CluedIndependentCI'$/m);
  assert.match(T, /^\$TargetCiRoot = 'C:\\ProgramData\\CluedIndependentCI'$/m);
  assert.equal(/\$ResidentRoot/.test(T), false, "the single root variable is gone");
  const parents = /\$CiSweepParents = ([^\n]+)/.exec(T);
  assert.ok(parents && parents[1].includes("$InstalledCiRoot") && parents[1].includes("$TargetCiRoot"), "the sweep parent list names both CI roots");
  for (const leaf of ["reinstall-carry-*", "reinstall-linux-out-*", "linux-run-*", "reinstall-progress-*"]) {
    assert.match(T, new RegExp(`GetDirectories\\(\\$sweepParent, '${leaf.replace(/[-*]/g, "\\$&")}'\\)`), `${leaf} is swept under both parents`);
  }
  assert.equal(/GetDirectories\(\$(?:CarryParent|InstalledCiRoot|TargetCiRoot|InstalledRoot|TargetRoot)/.test(T), false, "no sweep reads a single parent");
  // the kept-root evidence pattern: both CI prefixes, nothing else
  const lines = T.split(/\r?\n/).filter((l) => l.includes("resident-uninstalled-") && l.includes("[0-9a-f]{12}"));
  const quoted = lines.flatMap((l) => [...l.matchAll(/'([^']*resident-uninstalled-[^']*)'/g)].map((m) => m[1]));
  const accepts = quoted.map((p) => new RegExp(p)).filter((r) => r.test("C:\\ProgramData\\CluedIndependentCI\\resident-uninstalled-20261219T010203Z-0123456789ab"));
  assert.ok(accepts.length >= 1, "a pattern takes the old prefix");
  const rx = accepts[0];
  assert.equal(rx.test("C:\\ProgramData\\WhimwrenIndependentCI\\resident-uninstalled-20261219T010203Z-0123456789ab"), true);
  assert.equal(rx.test("C:\\ProgramData\\ThirdIndependentCI\\resident-uninstalled-20261219T010203Z-0123456789ab"), false);
  assert.equal(rx.test("C:\\ProgramData\\CluedIndependentCI\\resident"), false);
});

test("delta1: ci-admission is carried only across two different roots, the baseline comes before staging, the out directory is the target CI root's", () => {
  const T = read("reinstall/launcher/template.ps1");
  const step = /function Step-CarryCiAdmission[\s\S]*?\n}/.exec(T);
  assert.ok(step, "Step-CarryCiAdmission exists");
  assert.match(step[0], /\$InstalledRoot -cne \$TargetRoot -and \$InstalledCiRoot -cne \$TargetCiRoot/, "only when the two roots differ");
  assert.ok(step[0].includes("'secrets\\ci-admission.token'") && step[0].includes("'secrets\\ci-admission.connection.json'"));
  assert.match(step[0], /Get-CiAdmissionTokenPin/);
  assert.ok(T.includes("Step-TargetRootBaseline") && T.includes("Get-CiRootBaselineSddl"), "the target root's baseline step exists");
  assert.ok(T.indexOf("$null = Step-TargetRootBaseline") > 0 && T.indexOf("$null = Step-TargetRootBaseline") < T.indexOf("$Stage = Step-Stage"), "before staging");
  assert.ok(T.includes("(Split-Path -Parent $FleetOutDir) -cne $TargetCiRoot"), "the Linux out directory is under the target CI root");
  assert.ok(!T.includes("(Split-Path -Parent $FleetOutDir) -cne $CarryParent"));
});

test("delta1: the spool baseline is the target CI root's, the installed spool the installed CI root's", () => {
  const T = read("reinstall/launcher/template.ps1");
  assert.match(T, /^\$InstalledSpool = Join-Path \$InstalledCiRoot 'formal-spool'$/m, "the installed node's spool is under the installed CI root");
  assert.match(T, /^\$Spool = Join-Path \$TargetCiRoot 'formal-spool'$/m, "the new node's spool is under the target CI root");
  const calls = (T.match(/Get-SpoolBaseline[^\n]*/g) ?? []).filter((l) => !l.startsWith("Get-SpoolBaseline([string]"));
  assert.equal(calls.length, 1, "Get-SpoolBaseline has one caller");
  assert.ok(calls[0].startsWith("Get-SpoolBaseline (Join-Path $Stage 'acl-model.json') $TargetCiRoot "), `given the target CI root (the new node's baseline): ${calls[0]}`);
  const before = T.slice(T.indexOf("function Step-UninstallPreflight"), T.indexOf("function Step-Uninstall {"));
  assert.ok(before.includes("Get-SpoolLeftovers $InstalledSpool") && before.includes("Get-SpoolRemainder $InstalledSpool $found"), "before the uninstall the installed spool is read");
  assert.equal(before.includes("Get-SpoolLeftovers $Spool"), false, "the pre-uninstall inventory is not the target root's");
});

test("delta1: the registration and the equality tools take the new root beside the old one and name no third", async () => {
  const { WINDOWS_SOURCE_MANIFESTS, WINDOWS_SOURCE_MANIFEST_NEW, WINDOWS_SOURCE_MANIFEST_OLD, resolveWindowsSourceManifest } =
    await import("../registration/export-node-registration.mjs");
  assert.deepEqual([...WINDOWS_SOURCE_MANIFESTS], [WINDOWS_SOURCE_MANIFEST_NEW, WINDOWS_SOURCE_MANIFEST_OLD]);
  assert.equal(WINDOWS_SOURCE_MANIFEST_NEW, "C:\\ProgramData\\WhimwrenIndependentCI\\resident\\record\\source-manifest.json");
  assert.equal(resolveWindowsSourceManifest((f) => f === WINDOWS_SOURCE_MANIFEST_NEW), WINDOWS_SOURCE_MANIFEST_NEW);
  assert.equal(resolveWindowsSourceManifest((f) => f === WINDOWS_SOURCE_MANIFEST_OLD), WINDOWS_SOURCE_MANIFEST_OLD);
  assert.equal(resolveWindowsSourceManifest((f) => f.includes("ThirdIndependentCI")), null);
  for (const rel of ["reinstall/tools/file-locks.ps1", "reinstall/tools/upgrader-config.py",
    "reinstall/linux/finish-archive-import.py", "reinstall/launcher/finish-uninstall.ps1",
    "registration/export-node-registration.ps1", "registration/export-node-registration.mjs"]) {
    const text = read(rel);
    assert.ok(text.includes("WhimwrenIndependentCI"), `${rel} knows the new root`);
    assert.ok(text.includes("CluedIndependentCI"), `${rel} still knows the old root`);
    assert.equal(/OtherIndependentCI|ThirdIndependentCI/.test(text), false, `${rel} names no third root`);
  }
});

// delta1 r5 (review finding 3): the tools that name the old CI root only. Their "installed node under either CI root" constants were read
// by nothing; the constants are gone and each file says that dual acceptance of the new root is left to delta2. The export tool is here
// on purpose: it exports for the node installed under the old CI root and gives the template functions it dot-sources that same root.
test("delta1 r5: the old-root-only tools say the new root is left to delta2 and carry no constant of it", () => {
  const tools = {
    "reinstall/tools/pause-old-resident.py": /^ROOTS\s*=/m,
    "reinstall/rehearse.py": /^ROOTS\s*=/m,
    "reinstall/linux/tools/check-reinstall-history.py": /^WINDOWS_ROOTS\s*=/m,
    "reinstall/launcher/expected-plan.ps1": /^\$roots\s*=/m,
    "rollout/fleet/package-lifecycle.ps1": /^\$FleetCiRootCandidates\s*=/m,
    "rollout/fleet/install.mjs": /\bKEPT_ROOT_PATH\b/
  };
  for (const [rel, dead] of Object.entries(tools)) {
    const text = read(rel);
    assert.ok(text.includes("CluedIndependentCI"), `${rel} knows the old root`);
    assert.match(text, /delta2/, `${rel} says that the new root is left to delta2`);
    assert.equal(dead.test(text), false, `${rel} carries no constant of a second root that nothing reads`);
    assert.equal(/OtherIndependentCI|ThirdIndependentCI/.test(text), false, `${rel} names no third root`);
  }
  const tool = read("reinstall/tools/export-role-image.ps1");
  assert.equal(/WhimwrenIndependentCI/.test(tool), false, "the export tool names one root only");
  assert.equal(/^\$CiRoots\s*=/m.test(tool), false, "the export tool carries no constant of a second root that nothing reads");
  assert.ok(tool.includes("$InstalledRoot = $ResidentRoot; $InstalledCiRoot = $CarryParent; $TargetCiRoot = $CarryParent"), "the template functions' target root is the installed one");
  assert.ok(tool.includes("$FleetFirstInstall = $false") && tool.includes("$CiSweepParents = @($InstalledCiRoot)") && tool.includes("$InstalledSpool = Join-Path $InstalledCiRoot 'formal-spool'"));
});

