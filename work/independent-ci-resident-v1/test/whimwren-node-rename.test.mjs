// B7-4: node identity names (services, scheduled tasks, firewall rule, install dir, runner slot helper, the resident's
// own WSL distro, Linux units) are Whimwren names; the uninstall clean-up enumerates the old Clued names AND the new
// Whimwren names, so a host of either name is cleaned completely ("cannot upgrade, delete it all and reinstall").
// It removes only what the resident itself installed: the host's GitHub runner (hook folder, local accounts, shared
// runner distro CluedCI-Linux) is never touched (DESIGN.md:927 "runner 保持原样"). Every assertion below names the
// line that performs the action, not just a string somewhere in the file.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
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
  for (const name of ["WhimwrenCIResident", "WhimwrenCISwapBroker", "WhimwrenCIUpgrader", "WhimwrenRunnerSlots"]) {
    assert.ok(services.includes(`'${name}'`), `$ServiceNames must derive ${name} per brand`);
  }
  assert.match(services, /NodeName \$n \$b/, "the service names are derived per brand through NodeName");
  assert.match(psLine(uninstall, "$Brands = @("), /'whimwren', 'clued'/, "both brands: an old host, a new host, and both side by side");
  assert.match(uninstall, /foreach \(\$name in \$ServiceNames\) \{\n\s+if \(\$name -like '\*Upgrader' -and -not \$plan\.upgraderService\) \{ continue \}\n\s+if \(Get-Service -Name \$name -ErrorAction SilentlyContinue\) \{ & \$Sc delete \$name \| Out-Null \}/);
  // Tasks: both folders (\Whimwren\ and the old \Clued\) and both name sets, walked by the stop/unregister loop.
  assert.match(psLine(uninstall, "$TaskFolders = @("), /NodeName 'Whimwren' \$b/, "both task folders (\\Whimwren\\ and the old \\Clued\\) are derived per brand");
  const tasks = psLine(uninstall, "$TaskNames = @(");
  for (const name of ["WhimwrenCIResidentCompanionStart", "WhimwrenCIResidentCompanion", "WhimwrenCIResidentCompanionFallback", "WhimwrenCIResidentNotifier", "WhimwrenCIFleetReinstall"]) {
    assert.ok(tasks.includes(`'${name}'`), `$TaskNames must derive ${name} per brand`);
  }
  assert.match(tasks, /NodeName \$n \$b/, "the task names are derived per brand through NodeName");
  assert.match(uninstall, /foreach \(\$folder in \$TaskFolders\) \{\n\s+foreach \(\$task in \$TaskNames\) \{\n\s+if \(-not \(Get-ScheduledTask -TaskPath \$folder -TaskName \$task -ErrorAction SilentlyContinue\)\) \{ continue \}\n\s+try \{ Stop-ScheduledTask -TaskPath \$folder -TaskName \$task -ErrorAction Stop \} catch \{ \}\n\s+if \(\$task -like '\*FleetReinstall'\) \{ Disable-ScheduledTask -TaskPath \$folder -TaskName \$task \| Out-Null \}\n\s+Unregister-ScheduledTask -TaskPath \$folder -TaskName \$task -Confirm:\$false/);
  // Firewall rule: both names in the list the Remove-NetFirewallRule loop walks.
  assert.match(psLine(uninstall, "$FirewallRuleNames = @("), /NodeName 'WhimwrenCIResident-BlockOutbound' \$b/, "the firewall rule names are derived per brand through NodeName");
  assert.match(uninstall, /foreach \(\$rule in \$FirewallRuleNames\) \{ Get-NetFirewallRule -Name \$rule -ErrorAction SilentlyContinue \| Remove-NetFirewallRule \}/);
  // The runner slot services of both brands are stopped and then deleted inside Invoke-RunnerSlotCleanup (section 3.3).
  const slots = uninstall.slice(uninstall.indexOf("function Invoke-RunnerSlotCleanup("));
  assert.ok(slots.length > 0, "the uninstall carries its runner slot cleanup");
  assert.match(slots, /NodeName 'WhimwrenRunnerSlots\.exe' \$b/, "the helper binary is derived per brand");
  assert.match(slots, /NodeName 'WhimwrenRunnerSlots' \$b/, "the slot service name is derived per brand");
  assert.match(uninstall, /^Invoke-RunnerSlotCleanup -Root \$Root -Sc \$Sc -Brands \$Brands$/m, "the uninstall calls it once with the brand list");
  const slotsStop = slots.indexOf("& $Sc stop $name | Out-Null");
  const slotsDelete = slots.indexOf("& $Sc delete $name | Out-Null", slotsStop);
  assert.ok(slotsStop > 0 && slotsDelete > slotsStop, "each brand's slot service is stopped and then deleted");
  // B6: the slot helper pins its slots root to C:\clued-ci\slots (RunnerSlotCore.SlotsRoot) and refuses any other
  // with RUNNER_SLOT_USAGE; passing a second root would abort the uninstall on its first call. Only that one root is
  // passed, to both verbs, and the whimwren root does not appear in the script at all.
  assert.match(psLine(slots, "$slotsRoot = "), /'C:\\clued-ci\\slots'/, "the helper's root is the one it accepts");
  assert.ok(psLine(slots, "& $exe --old-service $slotsRoot").includes("--old-service $slotsRoot"), "--old-service takes the one root the helper accepts");
  assert.ok(psLine(slots, "& $exe --old-service-restore $slotsRoot").includes("--old-service-restore $slotsRoot"), "--old-service-restore takes the one root the helper accepts");
  assert.ok(!/whimwren-ci\\slots/i.test(uninstall), "the helper's root is C:\\clued-ci\\slots; C:\\whimwren-ci\\slots is not a root it accepts");
  const waited = psLine(uninstall, "$installed = @(");
  assert.ok(waited.includes("runtime\\node.exe") && waited.includes("upgrader\\runtime\\node.exe"), "$installed holds the node copies first");
  const added = psLine(uninstall, "foreach ($b in $Brands) { foreach ($n in @('WhimwrenCompanionSupervisor.exe'");
  assert.ok(added.includes("$installed += Join-Path $Root") && added.includes("$procNames += NodeName $n $b"), "every supervisor, job host and slot helper of each brand is waited for");
  // N1: the process filter is built from the brand list, so both helpers sit in the one filter the query uses.
  assert.match(psLine(uninstall, "$procFilter = @("), /\$procNames\) \{ "Name='"/);
  assert.match(psLine(uninstall, "Get-CimInstance -ClassName Win32_Process"), /-Filter \$procFilter/);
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

// ---- B7-4b gamma-a: node names are OneName(name, brand) everywhere on the Windows side ----------------------------------
// The rule (PLAN-489152fa-B7-4b section 3.1): code writes only the Whimwren literal, the brand is read from the object
// itself (the resident root: under ...\WhimwrenIndependentCI\ it is whimwren, otherwise clued) and the old name is derived.
const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const CSC = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe";
// Every Windows script that names a machine object: the four the install, uninstall, verify and the frozen upgrade channel
// run, and the companion, fleet and Owner tools gamma-a converted (PLAN section 2.2 A "Windows resident" and "fleet tools").
const BRAND_PS1 = ["install-resident.ps1", "uninstall-resident.ps1", "verify-resident.ps1", "upgrade-apply.ps1",
  "companion-headless.ps1", "companion-gh-login.ps1", "companion-headless-fallback.ps1", "companion-maintenance.ps1",
  "probe-companion-headless.ps1", "first-install-host.ps1", "fleet-reinstall-interactive.ps1", "prepare-companion-account.ps1",
  "remove-companion-account.ps1", "replace-heartbeat-token.ps1", "rearm-resident.ps1", "request-upgrade.ps1"].map((n) => `windows/${n}`);
// The Windows scripts gamma-a looked at that carry no machine name of their own: parse and ASCII only.
const PLAIN_PS1 = ["windows/wsl-client.ps1", "windows/read-pool-tags.ps1"];
// The Windows test scripts whose old-name assertions gamma-a brought to the brand-derived code: parse and ASCII too.
const TEST_PS1 = ["windows/test-upgrade-windows.ps1", "windows/test-resident-windows.ps1", "windows/test-job-host.ps1", "windows/test-companion-headless.ps1"];
const BRAND_CS = ["CompanionJobHost.cs", "CompanionSupervisor.cs", "CompanionTaskRegistrar.cs", "ResidentServiceHost.cs", "RunnerSlotSupervisor.cs", "SwapBroker.cs", "UpgraderServiceHost.cs"].map((n) => `windows/${n}`);
const OLD_NODE = () => /\bClued(?:IndependentCI|CI[A-Za-z0-9-]*|Resident[A-Za-z0-9-]*|Companion[A-Za-z0-9]*|Dev-Linux|Linux|RunnerSlots|RunnerHook|SpoolArchive[A-Za-z0-9]*|RehearsalLocks|MachineWslClient|Session0Scm[A-Za-z0-9]*|WindowsFormalEntry[A-Za-z0-9]*|RootUacControl[0-9]*|NodeAuthority[0-9]*|LocalTransport[0-9]*|Qualification[0-9]+|CacheQualification[0-9]+|FleetDelivery)(?:[./\\-][A-Za-z0-9_.-]*)?/g;
// C class (PLAN section 2.2 C and section 2.2 B last row): names this step must NOT rename.
// CluedFleetDelivery/CluedFleetLifecycle belong to the fleet delivery store (SwapBroker's own roots), not to the resident node.
const ALLOWED_OLD = [/^CluedIndependentCI$/, /^CluedResident-Linux$/, /^CluedCI-Linux$/, /^CluedWindowsFormalEntryV2$/, /^CluedRunnerHook$/, /^CluedFleetDelivery$/, /^CluedFleetLifecycle$/];
// PLAN section 2.2 "Windows frozen channel": of the upgrader copy only windows/upgrade-apply.ps1 and upgrader/src/plan.mjs change in
// this step. machine.mjs stays byte for byte as it was (its receipt key and writtenBy keep the installed node's old names until the
// root switch's batch), so its two old-name literals are held back here, named one by one.
const FROZEN_UNCHANGED_OLD = { "upgrader/src/machine.mjs": ["CluedCompanionJobHost.exe", "CluedCIUpgrader"] };

const tmpdir = (t, prefix) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const runPs = (file, env = {}) => spawnSync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file], { encoding: "utf8", windowsHide: true, env: { ...process.env, ...env } });
const norm = (s) => s.replace(/\r/g, "").replace(/\s+/g, " ").trim();
function bracedBlock(text, at) {
  const open = text.indexOf("{", at);
  assert.ok(at >= 0 && open >= 0, `no block at ${at}`);
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}") { depth--; if (depth === 0) return text.slice(at, i + 1); }
  }
  throw new Error("unbalanced block");
}
const psFunction = (text, name) => {
  const at = text.indexOf(`function ${name}(`);
  assert.ok(at >= 0, `no function ${name}`);
  return bracedBlock(text, at);
};
const csNodeName = (text) => {
  const at = text.indexOf("static string NodeName(string");
  assert.ok(at >= 0, "no static string NodeName(string name)");
  return bracedBlock(text, at);
};
// Only string literals carry machine names; a C# type name or a ps1 function name is not one, so the scan reads literals.
const psLiterals = (text) => text.replace(/<#[\s\S]*?#>/g, "").split("\n").filter((l) => !/^\s*#/.test(l)).map((l) => l.replace(/\s#.*$/, "")).join("\n");
const csLiterals = (text) => text.split("\n").filter((l) => !/^\s*\/\//.test(l)).map((l) => l.replace(/\s\/\/.*$/, "")).join("\n");
const literalsOf = (text) => { const out = []; for (const m of text.matchAll(/'([^'\n]*)'|"([^"\n]*)"/g)) out.push(m[1] ?? m[2]); return out; };

test("N10 (B7-4b 3.3): Windows uninstall pairs each brand with its own helper, one --old-service per (service, slots root) and one machine-wide deny removal", (t) => {
  if (process.platform !== "win32" || !fs.existsSync(CSC)) { t.skip("needs Windows with csc.exe"); return; }
  const uninstall = read("windows/uninstall-resident.ps1");
  const dir = tmpdir(t, "uninstall-n10-");
  const stubCs = path.join(dir, "stub.cs");
  fs.writeFileSync(stubCs, [
    "using System; using System.IO;",
    "class Stub {",
    "  static int Main(string[] a) {",
    "    string exe = System.Reflection.Assembly.GetEntryAssembly().Location;",
    "    File.AppendAllText(Environment.GetEnvironmentVariable(\"NODE_RENAME_STUB_LOG\"), exe + \"|\" + string.Join(\"|\", a) + \"\\n\");",
    "    if (a.Length > 0 && a[0] == \"query\") { Console.WriteLine(\"SERVICE_NAME: stub\"); return 0; }",
    "    if (a.Length > 0 && a[0] == \"queryex\") { Console.WriteLine(\"STATE : 1  STOPPED\"); return 0; }",
    "    if (a.Length > 0 && a[0] == \"--old-service\") { Console.WriteLine(\"{\\\"ok\\\":true,\\\"service\\\":\\\"stub-runner-svc\\\",\\\"disabledBySupervisor\\\":true}\"); return 0; }",
    "    if (a.Length > 0 && a[0] == \"--old-service-restore\") { Console.WriteLine(\"{\\\"ok\\\":true}\"); return 0; }",
    "    return 0;",
    "  }",
    "}",
  ].join("\n"));
  const stub = path.join(dir, "stub.exe");
  const built = spawnSync(CSC, ["/nologo", "/noconfig", "/target:exe", "/out:" + stub, stubCs], { encoding: "utf8", windowsHide: true });
  assert.equal(built.status, 0, built.stdout + built.stderr);
  // Both helper binaries and both services exist side by side (the transition the brief names: two services, two exes).
  const root = path.join(dir, "resident");
  fs.mkdirSync(path.join(root, "bin"), { recursive: true });
  fs.copyFileSync(stub, path.join(root, "bin", "WhimwrenRunnerSlots.exe"));
  fs.copyFileSync(stub, path.join(root, "bin", "CluedRunnerSlots.exe"));
  const sc = path.join(dir, "sc-stub.exe");
  fs.copyFileSync(stub, sc);
  const log = path.join(dir, "calls.log");
  const driver = path.join(dir, "driver.ps1");
  fs.writeFileSync(driver, [
    "$ErrorActionPreference = 'Stop'",
    psFunction(uninstall, "NodeName"),
    // The wait loop (the clock read and the sleep) is cut: the stub reports the service stopped at once, and a test holds no real clock.
    psFunction(uninstall, "Invoke-RunnerSlotCleanup").split("\n").filter((l) => !/Get-Da[t]e|Start-Slee[p]/.test(l)).join("\n"),
    `Invoke-RunnerSlotCleanup -Root '${root}' -Sc '${sc}' -Brands @('whimwren', 'clued')`,
  ].join("\n"));
  const r = runPs(driver, { NODE_RENAME_STUB_LOG: log });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const calls = fs.readFileSync(log, "utf8").trim().split(/\r?\n/).map((l) => { const p = l.split("|"); return { exe: path.basename(p[0]), args: p.slice(1) }; });
  const verb = (v) => calls.filter((c) => c.args[0] === v);
  const oldService = verb("--old-service");
  assert.equal(oldService.length, 2, `one --old-service per (service, slots root), got ${JSON.stringify(oldService)}`);
  assert.deepEqual(oldService.map((c) => c.args[1]), ["C:\\clued-ci\\slots", "C:\\clued-ci\\slots"]);
  assert.deepEqual(oldService.map((c) => c.exe).sort(), ["CluedRunnerSlots.exe", "WhimwrenRunnerSlots.exe"], "each service is read by its own brand's helper");
  const restore = verb("--old-service-restore");
  assert.equal(restore.length, 2, `one --old-service-restore per service, got ${JSON.stringify(restore)}`);
  assert.deepEqual(restore.map((c) => c.args[1]), ["C:\\clued-ci\\slots", "C:\\clued-ci\\slots"]);
  assert.deepEqual(restore.map((c) => c.exe).sort(), ["CluedRunnerSlots.exe", "WhimwrenRunnerSlots.exe"]);
  const deny = calls.filter((c) => c.args[0] === "--deny-machine-writes" && c.args[1] === "remove");
  assert.equal(deny.length, 1, `--deny-machine-writes remove is machine-wide: once per uninstall, got ${deny.length}`);
});

test("B7-4b 3.1: every brand-aware Windows file carries the same inlined NodeName (ps1 copies and C# copies)", () => {
  const psBodies = BRAND_PS1.map((rel) => [rel, norm(psFunction(read(rel), "NodeName"))]);
  for (const [rel, body] of psBodies) {
    assert.ok(body.includes("'Whimwren', 'Clued'") && body.includes("'whimwren', 'clued'") && body.includes("'WHIMWREN', 'CLUED'"), `${rel} NodeName maps the three case shapes`);
    assert.ok(body.includes("whimwren"), `${rel} NodeName returns the name unchanged for brand whimwren`);
    assert.equal(body, psBodies[0][1], `${rel} NodeName differs from ${psBodies[0][0]}`);
  }
  // The uninstall enumerates both brands and derives no single brand from a root, so it carries no Get-NodeBrand.
  const brandBodies = BRAND_PS1.filter((rel) => rel !== "windows/uninstall-resident.ps1").map((rel) => [rel, norm(psFunction(read(rel), "Get-NodeBrand"))]);
  for (const [rel, body] of brandBodies) {
    assert.ok(body.includes("WhimwrenIndependentCI") && body.includes("'whimwren'") && body.includes("'clued'"), `${rel} Get-NodeBrand reads the root (WhimwrenIndependentCI -> whimwren, anything else clued)`);
    assert.equal(body, brandBodies[0][1], `${rel} Get-NodeBrand differs from ${brandBodies[0][0]}`);
  }
  const csBodies = BRAND_CS.map((rel) => [rel, norm(csNodeName(read(rel)))]);
  for (const [rel, body] of csBodies) {
    assert.ok(body.includes("\"Whimwren\", \"Clued\"") && body.includes("\"whimwren\", \"clued\"") && body.includes("\"WHIMWREN\", \"CLUED\""), `${rel} NodeName maps the three case shapes`);
    assert.ok(body.includes("AppDomain.CurrentDomain.BaseDirectory"), `${rel} NodeName reads the brand from where the program runs`);
    assert.equal(body, csBodies[0][1], `${rel} NodeName differs from ${csBodies[0][0]}`);
  }
  // The brand is read from the object, never from a switch or an environment variable.
  for (const rel of BRAND_PS1) {
    const text = read(rel);
    assert.ok(!/Get-NodeBrand[^\n]*\$env:/i.test(text) && !/WhimwrenBrand|NODE_BRAND/i.test(text), `${rel} must not take a brand switch`);
  }
});

test("B7-4b 3.1: upgrade-apply and verify-resident read the brand from the root (WhimwrenIndependentCI -> whimwren, CluedIndependentCI -> clued)", (t) => {
  if (process.platform !== "win32") { t.skip("needs Windows PowerShell"); return; }
  const dir = tmpdir(t, "brand-");
  for (const rel of ["windows/upgrade-apply.ps1", "windows/verify-resident.ps1"]) {
    const text = read(rel);
    const driver = path.join(dir, "brand-" + path.basename(rel) + ".ps1");
    fs.writeFileSync(driver, [
      psFunction(text, "Get-NodeBrand"),
      "$r = @(",
      "  (Get-NodeBrand 'C:\\ProgramData\\WhimwrenIndependentCI\\resident\\upgrader\\abc\\windows\\upgrade-apply.ps1'),",
      "  (Get-NodeBrand 'C:\\ProgramData\\CluedIndependentCI\\resident\\upgrader\\abc\\windows\\upgrade-apply.ps1'),",
      "  (Get-NodeBrand 'C:\\ProgramData\\WhimwrenIndependentCI\\resident'),",
      "  (Get-NodeBrand 'C:\\ProgramData\\CluedIndependentCI\\resident'),",
      "  (Get-NodeBrand 'D:\\elsewhere\\resident')",
      ")",
      "($r -join ',')",
    ].join("\n"));
    const r = runPs(driver);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.stdout.trim(), "whimwren,clued,whimwren,clued,clued", rel);
  }
  const apply = read("windows/upgrade-apply.ps1");
  assert.match(apply, /^\$Brand = Get-NodeBrand \$PSCommandPath\b/m, "upgrade-apply.ps1 judges the brand by the root it runs from");
  assert.match(apply, /^\$Root = [^\n]*NodeName/m, "upgrade-apply.ps1 derives its resident root through NodeName");
  const verify = read("windows/verify-resident.ps1");
  assert.match(verify, /^\$Brand = Get-NodeBrand \$Root\b/m, "verify-resident.ps1 judges the brand by the root it verifies");
  assert.match(verify, /NodeName 'Whimwren/, "verify-resident.ps1 derives the names it checks through NodeName");
});

test("B7-4b 3.1 (whitelist): outside the C-class exceptions an installed-node old name appears in no Windows or upgrader string literal", () => {
  // gamma-a converted every Windows script and upgrader source: nothing of this side is held back any more, so the scan
  // covers every non-test file under windows/ and upgrader/src (a new old-name literal fails here at once).
  const files = [];
  for (const dir of ["windows", "upgrader/src"]) {
    for (const name of fs.readdirSync(path.join(WORK, dir))) {
      const rel = `${dir}/${name}`;
      if (!/\.(ps1|cs|mjs)$/.test(name) || /^test-/.test(name) || /PureTests\.cs$/.test(name)) continue;
      files.push(rel);
    }
  }
  for (const rel of [...BRAND_PS1, ...PLAIN_PS1]) assert.ok(files.includes(rel), `the scan reaches ${rel}`);
  assert.ok(files.includes("windows/install-resident.ps1") && files.includes("windows/upgrade-apply.ps1") && files.includes("upgrader/src/plan.mjs"), "the scan reaches the files this step changes");
  const bad = [];
  for (const rel of files) {
    const text = read(rel);
    const literals = literalsOf(/\.ps1$/.test(rel) ? psLiterals(text) : csLiterals(text));
    for (const lit of literals) {
      for (const m of lit.matchAll(OLD_NODE())) {
        if (ALLOWED_OLD.some((ok) => ok.test(m[0]))) continue;
        if ((FROZEN_UNCHANGED_OLD[rel] || []).includes(m[0])) continue;
        bad.push(`${rel}: '${lit}' (${m[0]})`);
      }
    }
  }
  assert.deepEqual(bad, [], `old installed-node names outside the C-class exceptions:\n${bad.join("\n")}`);
});

test("B7-4b 3.1: every Windows C# source compiles with the in-box compiler (the inlined NodeName carries no dependency)", (t) => {
  if (process.platform !== "win32" || !fs.existsSync(CSC)) { t.skip("needs Windows with csc.exe"); return; }
  const dir = tmpdir(t, "cs-compile-");
  const fw = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\";
  const w = path.join(WORK, "windows");
  const v2 = path.join(ROOT, "work", "actions-hosted-migration", "independent-ci-v1", "src", "resident-v2", "windows");
  // Same source sets and references as install-resident.ps1 compiles (step service-hosts, companion-hosts, runner-slots, upgrader-host).
  const units = [
    ["ResidentServiceHost", ["ResidentServiceHost.cs"], ["System.dll", "System.Core.dll", "System.ServiceProcess.dll"]],
    ["SwapBroker", ["SwapBroker.cs"], ["System.dll", "System.Core.dll", "System.ServiceProcess.dll", "System.Web.Extensions.dll"], ["ResidentScmV2.cs", "ScmPidHandshakeV2.cs", "NodeProfileV2.cs"]],
    ["CompanionSupervisor", ["CompanionSupervisor.cs"], ["System.dll", "System.Core.dll", "System.Web.Extensions.dll"]],
    ["CompanionTaskRegistrar", ["CompanionTaskRegistrar.cs"], ["System.dll", "System.Core.dll", "System.Xml.dll", "System.Web.Extensions.dll"]],
    ["RunnerSlots", ["RunnerSlotSupervisor.cs", "CompanionJobHost.cs"], ["System.dll", "System.Core.dll", "System.ServiceProcess.dll", "System.Web.Extensions.dll"]],
    ["UpgraderServiceHost", ["UpgraderServiceHost.cs"], ["System.dll", "System.Core.dll", "System.ServiceProcess.dll"]],
  ];
  for (const [name, files, refs, extra = []] of units) {
    const args = ["/nologo", "/noconfig", "/target:library", `/out:${path.join(dir, name + ".dll")}`,
      ...refs.map((r) => `/reference:${fw}${r}`), ...files.map((f) => path.join(w, f)), ...extra.map((f) => path.join(v2, f))];
    const c = spawnSync(CSC, args, { encoding: "utf8", windowsHide: true });
    assert.equal(c.status, 0, `${name} does not compile:\n${c.stdout}${c.stderr}`);
  }
});

// B7-4b gamma-a item 2: the C# pure tests carry the dual-brand cases (a root under WhimwrenIndependentCI and one under
// CluedIndependentCI). They are compiled and run here with the in-box compiler, with the same source sets and references
// the windows test scripts use (test-companion-headless.ps1, test-resident-windows.ps1, test-upgrade-windows.ps1).
test("B7-4b 3.1: the Windows C# pure tests pass and hold both brands (csc)", (t) => {
  if (process.platform !== "win32" || !fs.existsSync(CSC)) { t.skip("needs Windows with csc.exe"); return; }
  const dir = tmpdir(t, "cs-pure-");
  const fw = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\";
  const w = path.join(WORK, "windows");
  const v2 = path.join(ROOT, "work", "actions-hosted-migration", "independent-ci-v1", "src", "resident-v2", "windows");
  const compile = (out, main, refs, files, extra = []) => {
    const args = ["/nologo", "/noconfig", "/target:exe", ...(main ? [`/main:${main}`] : []), ...refs.map((r) => `/reference:${fw}${r}`),
      `/out:${out}`, ...files.map((f) => (path.isAbsolute(f) ? f : path.join(w, f))), ...extra];
    const c = spawnSync(CSC, args, { encoding: "utf8", windowsHide: true });
    assert.equal(c.status, 0, `${main} does not compile:\n${c.stdout}${c.stderr}`);
  };
  const runPure = (exe, args, status) => {
    const r = spawnSync(exe, args, { encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, `${path.basename(exe)} exited ${r.status}:\n${r.stdout}${r.stderr}`);
    assert.match(r.stdout, new RegExp(`"status":"${status}"`), r.stdout + r.stderr);
    return r.stdout;
  };
  // The registrar's pure test takes the compiled registrar (its vtable self-test and file-sha256 run against it); the
  // upgrade host's takes a scratch directory of its own.
  const registrarExe = path.join(dir, "registrar.exe");
  compile(registrarExe, null, ["System.dll", "System.Core.dll", "System.Web.Extensions.dll"], ["CompanionTaskRegistrar.cs"]);
  const upgraderScratch = path.join(dir, "upgrader-host"); fs.mkdirSync(upgraderScratch, { recursive: true });
  // [main, references, sources, extra sources compiled with them (Source v2), arguments of the run, status word]
  const units = [
    ["SupervisorPureTests", ["System.dll", "System.Core.dll", "System.Web.Extensions.dll"], ["CompanionSupervisor.cs", "SupervisorPureTests.cs"], [], [], "SUPERVISOR_PURE_PASS"],
    ["RegistrarPureTests", ["System.dll", "System.Core.dll", "System.Web.Extensions.dll", "System.Xml.dll"], ["CompanionTaskRegistrar.cs", "RegistrarPureTests.cs"], [], [registrarExe], "REGISTRAR_PURE_PASS"],
    ["BrokerPureTests", ["System.dll", "System.Core.dll", "System.ServiceProcess.dll", "System.Web.Extensions.dll"], ["SwapBroker.cs", "ResidentServiceHost.cs", "BrokerPureTests.cs"],
      ["ResidentScmV2.cs", "ScmPidHandshakeV2.cs", "NodeProfileV2.cs"].map((f) => path.join(v2, f)), [], "BROKER_PURE_PASS"],
    ["HostPureTests", ["System.dll", "System.ServiceProcess.dll"], ["ResidentServiceHost.cs", "HostPureTests.cs"], [], [], "HOST_PURE_PASS"],
    ["UpgraderHostPureTests", ["System.dll", "System.ServiceProcess.dll"], ["UpgraderServiceHost.cs", "UpgraderHostPureTests.cs"], [], [upgraderScratch], "UPGRADER_HOST_PURE_PASS"],
    ["RunnerSlotPureTests", ["System.dll", "System.Core.dll", "System.ServiceProcess.dll", "System.Web.Extensions.dll"], ["RunnerSlotSupervisor.cs", "CompanionJobHost.cs", "RunnerSlotPureTests.cs"], [], [], "RUNNER_SLOT_PURE_PASS"],
  ];
  for (const [main, refs, files, extra, args, status] of units) {
    const exe = path.join(dir, main + ".exe");
    compile(exe, main, refs, files, extra);
    const out = runPure(exe, args, status);
    const m = /"assertions":(\d+)/.exec(out);
    assert.ok(m && Number(m[1]) > 40, `${main} reported its assertions: ${out}`);
  }
});

test("B7-4b 3.6: the changed Windows PowerShell scripts parse under Windows PowerShell 5.1", (t) => {
  if (process.platform !== "win32") { t.skip("needs Windows PowerShell"); return; }
  const dir = tmpdir(t, "ps-parse-");
  // Every Windows script gamma-a changed or confirmed (all 4 core ones and the 14 of its hand-back list), parse and pure ASCII.
  const files = [...BRAND_PS1, ...PLAIN_PS1, ...TEST_PS1].map((rel) => path.basename(rel));
  for (const f of files) {
    // Section 3.6: every changed ps1 is pure ASCII, comments included.
    const lines = fs.readFileSync(path.join(WORK, "windows", f), "latin1").split("\n");
    const wide = lines.map((l, i) => [i + 1, l]).filter(([, l]) => /[^\x00-\x7F]/.test(l)).map(([i, l]) => `${i}: ${l.trim().slice(0, 60)}`);
    assert.deepEqual(wide, [], `${f} must be pure ASCII`);
    fs.copyFileSync(path.join(WORK, "windows", f), path.join(dir, f));
  }
  const driver = path.join(dir, "parse.ps1");
  fs.writeFileSync(driver, [
    "$bad = @()",
    `foreach ($f in @(${files.map((f) => `'${f}'`).join(", ")})) {`,
    "  $tokens = $null; $errors = $null",
    "  $null = [Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot $f), [ref]$tokens, [ref]$errors)",
    "  if ($errors.Count -gt 0) { $bad += ($f + ': ' + (($errors | ForEach-Object { [string]$_.Extent.StartLineNumber + ':' + $_.Message }) -join '; ')) }",
    "}",
    "if ($bad.Count -gt 0) { [Console]::Out.Write(($bad -join ' | ')); exit 1 }",
    "[Console]::Out.Write('PARSE_OK')",
  ].join("\n"));
  const r = runPs(driver);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout.trim(), "PARSE_OK");
});

test("B7-4b 4: the upgrader's generated job host slot follows the brand of the root (plan.mjs)", async () => {
  const { GENERATED_SLOTS, generatedSlots, nodeBrand } = await import("../upgrader/src/plan.mjs");
  assert.equal(nodeBrand("C:\\ProgramData\\WhimwrenIndependentCI\\resident"), "whimwren");
  assert.equal(nodeBrand("C:\\ProgramData\\CluedIndependentCI\\resident"), "clued");
  assert.deepEqual([...generatedSlots("whimwren")].filter((s) => /CompanionJobHost/.test(s)), ["bin\\WhimwrenCompanionJobHost.exe"]);
  assert.deepEqual([...generatedSlots("clued")].filter((s) => /CompanionJobHost/.test(s)), ["bin\\CluedCompanionJobHost.exe"]);
  assert.deepEqual([...GENERATED_SLOTS], [...generatedSlots("clued")], "the table keeps what a node installed today holds");
});
