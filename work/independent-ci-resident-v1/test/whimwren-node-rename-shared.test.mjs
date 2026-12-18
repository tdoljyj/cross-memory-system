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
test("F5: the embedded quiescence probe counts an active whimwren-ci-worker unit (and a clued-ci one too)", () => {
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
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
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
  // the default root is still the old one in this PR (it moves with the root switch), so the default brand is clued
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

