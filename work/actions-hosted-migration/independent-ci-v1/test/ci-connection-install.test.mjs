import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { removeTestDirectory } from '../../../../scripts/ci/test-temp-cleanup.mjs';
const resident = new URL('../../../independent-ci-resident-v1/', import.meta.url);
const scripts = ['windows/first-install-host.ps1', 'reinstall/launcher/template.ps1', 'windows/install-resident.ps1'];

const windows = { skip: process.platform !== 'win32' };
const modes = ['original', 'a-timeout', 'before-uninstall', 'b-timeout', 'inside-uninstall', 'after-uninstall', 'after-install', 'first-install', 'non-fleet'];
const refusal = 'CI_CONNECTION_REINSTALL_BASELINE_REQUIRED';
function launch(t, mode, scene) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-w1-'));
  t.after(() => removeTestDirectory(root));
  const fixture = ext => fileURLToPath(new URL('test/ci-connection-launcher.' + ext, resident));
  const launcher = path.join(root, 'launcher.ps1');
  const run = (exe, args) => {
    const p = spawnSync(exe, args, { encoding: 'utf8', windowsHide: true });
    assert.equal(p.status, 0, p.stderr);
    return p.stdout;
  };
  run('python', ['-I', '-B', fixture('py'), mode, launcher]);
  return JSON.parse(run('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', fixture('ps1'),
    '-FixtureRoot', root, '-Launcher', launcher, '-Scene', scene]));
}
for (const mode of modes) {
  const scenes = mode === 'original' ? ['own', 'foreign', 'changed-door', 'replay', 'progress'] : ['own'];
  for (const scene of scenes) test(`轮换记录在任何清扫、凭据复制或重装之前拒绝 ${mode}/${scene}`, windows, t => {
    const r = launch(t, mode, scene);
    const restore = mode === 'original' && scene === 'own';
    const fresh = mode === 'original' && ['own', 'foreign', 'changed-door'].includes(scene);
    const pauseReason = scene === 'foreign' ? 'other' : 'fixture-w1';
    const pauseSha = createHash('sha256').update(JSON.stringify({source:{reason:pauseReason}})).digest('hex');
    assert.deepEqual({ code:r.code, resume:r.resumeCalls, pause:r.pauseSha, prior:r.prior, calls:r.calls }, {
      code:refusal, resume:restore ? ['Resume'] : [], pause:restore ? null : pauseSha,
      prior:['prior evidence', 'prior evidence'], calls:fresh ? ['output'] : [],
    }, mode + '/' + scene);
    if (fresh) {
      assert.equal(r.terminal.code, refusal);
      assert.equal(r.terminal.w1Pause.restored, restore);
      if (!restore) assert.equal(r.terminal.w1Pause.reason, scene === 'foreign'
        ? 'PAUSE_NOT_THIS_LAUNCHS_LEFT_AS_IT_IS' : 'INSTALLED_RESUME_DOOR_NOT_AS_REVIEWED');
    }
  });
}
for (const [mode, first] of [['original','Step-WindowsPreflightBeforeLinux'], ['a-timeout','Step-ContinueAfterATimeout'],
  ['before-uninstall','Step-ContinueBeforeUninstall'], ['b-timeout','Step-ContinueBeforeUninstall'],
  ['inside-uninstall','Step-ContinueInsideUninstall'], ['after-uninstall','Step-ContinueAfterUninstall'], ['after-install','Step-ContinueAfterInstall']]) {
  test(`没有轮换记录时进入原定步骤 ${mode}`, windows, t => {
    const r = launch(t, mode, 'clear');
    assert.equal(r.code, 'FIXTURE_REINSTALL_STEP_REACHED');
    assert.deepEqual(r.calls, ['sweep', 'output', 'package', 'stage', first]);
    if (mode !== 'original') assert.deepEqual(r.resumeCalls, []);
  });
  test(`暂存期间出现轮换记录时在首个重装步骤前拒绝 ${mode}`, windows, t => {
    const r = launch(t, mode, 'during-stage');
    assert.equal(r.code, refusal);
    assert.deepEqual(r.calls, ['sweep', 'output', 'package', 'stage']);
    assert.deepEqual(r.resumeCalls, mode === 'original' ? ['Resume'] : []);
    assert.equal(r.pauseSha === null, mode === 'original');
  });
}

test('首次安装、旧重装启动器和直接安装在修改机器之前拒绝已有的当前连接', windows, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-install-refusal-'));
  t.after(() => removeTestDirectory(dir));
  const driver = path.join(dir, 'scratch.ps1');
  fs.writeFileSync(driver, [
    'param([string]$Script,[string]$Root)',
    "$ErrorActionPreference='Stop'",
    '$t=$null;$e=$null',
    '$ast=[Management.Automation.Language.Parser]::ParseFile($Script,[ref]$t,[ref]$e)',
    '$f=$ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq "Assert-CiInstallBaseline"},$true)',
    'if ($null -eq $f -or $e.Count) {exit 2}',
    '. ([scriptblock]::Create($f.Extent.Text))',
    "try {Assert-CiInstallBaseline $Root; 'OK'} catch {$_.Exception.Message}",
  ].join('\n'));
  for (const script of scripts) {
    const source = fileURLToPath(new URL(script, resident));
    const text = fs.readFileSync(source, 'utf8');
    const check = () => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', driver, source, dir],
      { windowsHide: true, encoding: 'utf8' }).stdout.trim();
    assert.equal(check(), 'OK', script);
    const secrets = path.join(dir, 'secrets');
    fs.mkdirSync(secrets, { recursive: true });
    const file = path.join(secrets, 'ci-admission.connection.json');
    fs.writeFileSync(file, '{}');
    assert.equal(check(), 'CI_CONNECTION_REINSTALL_BASELINE_REQUIRED', script);
    fs.unlinkSync(file);
    const call = script.includes('first-install-host')
      ? text.match(/^ *if \(-not \$CheckPreservedConnection\) \{ Assert-CiInstallBaseline \$CiRoot \}$/m)
      : text.match(/^ *Assert-CiInstallBaseline [^\r\n]+/m);
    assert.ok(call, script);
    const firstEffect = script.includes('first-install-host') ? '  $observed = Get-ObservedResidue'
      : script.includes('template') ? '\nStep-HostHygiene' : '$script:SecretBytes = @{}';
    assert.ok(text.indexOf(firstEffect) > call.index, script);
  }
});

test('舰队清洁重装预检并保留原连接，安装使用原 Binding 和凭据', () => {
  const read = script => fs.readFileSync(new URL(script, resident), 'utf8');
  const host = read(scripts[0]);
  const bootstrap = read('rollout/fleet/bootstrap.ps1');
  const lifecycle = read('rollout/fleet/package-lifecycle.ps1');

  const verifyConnection = bootstrap.indexOf('$context.checkConnection = {');
  const install = bootstrap.indexOf('$context.install = {', verifyConnection);
  assert.ok(verifyConnection >= 0 && install > verifyConnection);
  const preflight = bootstrap.slice(verifyConnection, install);
  assert.match(preflight, /'ciPrincipalBindingId'\) -cne \$ctx\.bindingId/);
  assert.match(preflight, /'-PreservedConnectionFile', \$connectionFile, '-PreservedCarrierDirectory', \$carry, '-PreservedNodeExe', \$protected\.node, '-CheckPreservedConnection'/);
  assert.match(preflight, /'PRESERVED_CONNECTION_CARRIERS_VERIFIED'/);
  assert.match(bootstrap.slice(install), /\$args = \$p1Args \+ @\('-PreservedConnectionFile', \$ctx\.preflightInput\.connectionFile, '-PreservedCarrierDirectory', \$carry, '-PreservedNodeExe', \$protected\.node\)\s+\$run = Invoke-FleetHostChild \$args \$out \$protected\.environment/);
  const cleanup = lifecycle.indexOf('function Invoke-FleetCleanup(');
  assert.ok(cleanup > lifecycle.indexOf('function Invoke-FleetCleanupPreflight('));
  // d81efffe：预检把每项不符收齐一次报全——carrier 存不下记一条失败、不再查连接；存下了才用它查原连接。
  assert.match(lifecycle.slice(0, cleanup), /try \{ \$carry = Save-FleetConnectionCarriers \$context; \$carried = \$true \} catch \{ \$failures\.Add\(\$_\) \}\s+if \(\$carried -and \$context\['checkConnection'\]\) \{\s+try \{\s+\$connection = & \$context\.checkConnection \$context \$carry/);
  // 11c4f590 PR-2：判定（Assert-FleetWritersMayBeStopped）与停前快照挪到预检与停写者之间，停写者包进 try（失败整体回退）；
  // 中间只允许注释行，先后仍是：预检 → verifyRemovalSubject → 判定 → 快照 → 停。
  assert.match(lifecycle.slice(cleanup), /\$facts = Invoke-FleetCleanupPreflight \$context\s+if \(\$context\['verifyRemovalSubject'\]\) \{ & \$context\.verifyRemovalSubject \$context \}(?:\s*#[^\n]*)*\s+Assert-FleetWritersMayBeStopped\s+\$before = Get-FleetWritersSnapshot\s+Write-FleetWritersSnapshotLog \$context \$before(?:\s*#[^\n]*)*\s+try \{ Stop-FleetWindowsWriters \}/);

  assert.match(host, /\$preserved = Read-PreservedConnection \$controller\.SID\.Value/);
  assert.match(host, /'PRESERVED_CONNECTION_CARRIERS_VERIFIED' \}\)\s+return/);
  assert.match(host, /if \(\$preserved\) \{ \$plan = @\{ mode = 'verify-only'; ask = @\(\) \} \}[\s\S]*?if \(\$plan\.mode -cne 'verify-only'\)/);
  assert.match(host, /if \(\$preserved\) \{\s+\$nodeRecord = \$preserved\.nodeRecord; \$cred = \$preserved\.credentials/);
  assert.match(host, /Copy-PreservedCredential \$preserved\.carriers\[\$name\] \$target/);
});
