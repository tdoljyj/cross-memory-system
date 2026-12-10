// Task 4d2db214 (PLAN-4d2db214-pwsh-one-uac-20261211.md section 3, case 1): PowerShell 7 comes in the one UAC a reinstall or a first
// install asks for. The host preparation's own Invoke-HostPreparation (first-install-host.ps1, taken by AST, Windows PowerShell 5.1, not
// elevated) runs from its first step to the tools step on a fixture: the pinned pwsh MSI is staged with the other installers and, when
// pwsh.exe is absent, installed by msiexec once; present, it is left as it is; a failed or restart-asking install is named; a manifest
// without the pwsh pin is refused before anything is installed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { HOST, OPERATOR, PRELUDE, load, ps, psLiteral, skip, tempDir } from './first-install-fixture.mjs';

const PWSH_MSI = 'PowerShell-7.6.11-win-x64.msi';
const MSIEXEC = 'C:\\Windows\\System32\\msiexec.exe';

test('the tools step installs PowerShell 7 from the pinned MSI when it is absent, leaves it present, and names a failure or a restart', { skip }, (t) => {
  const dir = tempDir(t, 'first-install-pwsh-');
  fs.writeFileSync(path.join(dir, 'tool.exe'), '');
  const item = (name, fileName = name) => ({ name, fileName, sha256: 'a'.repeat(64), bytes: 1, version: '2.6.0.0' });
  const manifest = names => JSON.stringify({ items: names.map(n => n === 'pwsh' ? item('pwsh', PWSH_MSI) : item(n)),
    debs: [{ fileName: 'fixture.deb', sha256: 'a'.repeat(64), bytes: 1 }] });
  const others = ['ubuntu-rootfs', 'actions-runner', 'linux-node', 'wsl', 'gh', 'git-for-windows'];
  fs.writeFileSync(path.join(dir, 'with-pwsh.json'), manifest([...others, 'pwsh']));
  fs.writeFileSync(path.join(dir, 'without-pwsh.json'), manifest(others));
  const result = ps(`${PRELUDE}
${load(HOST, ['Invoke-HostPreparation', 'Assert-HostReadOnlyPrerequisites', 'Get-NodeKeyPlan', 'Get-Key', 'Get-WslVersion', 'Get-ToolInstallCode',
    'Test-ExpectedOperator', 'Get-Rid', 'Get-AdminOnlySddl'],
  ['PowerShellExe', 'Wsl', 'Distribution', 'Utf8', 'Strict8', 'ExecutionPolicyKey'])}
$Tree = ${psLiteral(dir)}; $FirstDir = $Tree; $PrereqDirectory = $Tree
$GitExe = Join-Path $Tree 'tool.exe'
$PwshExe = Join-Path $Tree 'pwsh\\pwsh.exe'
$BootstrapNodeExe = $GitExe
$CiRoot = Join-Path $Tree 'ci'
$VhdxDirectory = Join-Path $Tree 'companion-wsl'
$PrereqManifestSha256 = $KitSha256 = $ToolchainNodeSha256 = $RegistrarSha256 = 'a' * 64
$ExpectedOperatorSid = ${psLiteral(OPERATOR)}
$PreservedConnectionFile = $null; $CheckPreservedConnection = $false; $ResumePreservedConnection = $false; $Reset = $false
function Join-Path($Path, $ChildPath) {
  if (-not $Path -and $ChildPath -ceq 'credential-files.json') { $Path = $Tree }
  if ($Path -ceq 'C:\\Windows\\Temp') { $Path = $Tree }
  Microsoft.PowerShell.Management\\Join-Path $Path $ChildPath
}
function Stop-Host($code, $detail) { throw ('STOP:' + $code + ':' + (ConvertTo-Json -Compress -Depth 4 -InputObject $detail)) }
function Exit-Restart($why, $installers) { throw ('RESTART:' + $why + ':' + (ConvertTo-Json -Compress -Depth 4 -InputObject @($installers))) }
function Enter-Step($name) { $script:steps += $name; if ($name -ceq 'accounts') { throw 'FIXTURE_END_AFTER_TOOLS' } }
function Step($name, $detail) { $script:done[$name] = $detail }
function Clear-Secrets { }
function Read-CredentialFiles { @{ required = @{}; optional = @{} } }
function Get-ExecutionPolicyCheck { @{ code = $null; scopes = @{} } }
function Get-HostElevatedOperator { $ExpectedOperatorSid }
function Assert-CiInstallBaseline { }
function Get-ObservedResidue { @{} }
function Get-ResidueCodes { ,@() }
function New-Dir($path, $sddl) {
  if (-not $path.StartsWith($Tree + '\\', [StringComparison]::OrdinalIgnoreCase)) { throw 'TEST_PATH_OUTSIDE_FIXTURE' }
  [IO.Directory]::CreateDirectory($path)
}
function Invoke-ExecutionPolicyBaseline { @{ code = $null } }
function Copy-Verified($from, $to, $sha, $bytes) { $from }
function Get-DebListText { '' }
function Get-KitControllerNodeSha256 { $KitSha256 }
function Get-KitGhExe { $GitExe }
function Get-V1BaseCodes { ,@() }
function Get-NodeKeyObservation { @{ identity = @{ origin = 'tpm'; valid = $true }; encryption = @{ origin = 'software'; valid = $true }; tpmUsable = $true } }
function Invoke-Native($exe, $argv) {
  if ($exe -ceq $Wsl -and $argv[0] -ceq '--version') { return @{ stdout = 'WSL version: 2.6.0.0' } }
  if ($exe -like '*\\dism.exe' -and $argv -contains '/get-featureinfo') { return @{ stdout = 'State : Enabled' } }
  if ($exe -like '*\\powercfg.exe') { return }
  $script:installs += ((@($exe) + @($argv)) -join '|')
  if ($script:exit -eq 0) { [void][IO.Directory]::CreateDirectory((Split-Path -Parent $PwshExe)); [IO.File]::WriteAllText($PwshExe, '') }
  @{ exit = $script:exit; stderr = '' }
}
$out = [ordered]@{}
foreach ($c in @(@('installed', 'with-pwsh.json', $false, 0), @('present', 'with-pwsh.json', $true, 0), @('failed', 'with-pwsh.json', $false, 1603),
    @('restart', 'with-pwsh.json', $false, 3010), @('restart-1641', 'with-pwsh.json', $false, 1641), @('not-pinned', 'without-pwsh.json', $false, 0))) {
  $PrereqManifest = Join-Path $Tree $c[1]; $Kit = $PrereqManifest
  if ([IO.Directory]::Exists((Split-Path -Parent $PwshExe))) { [IO.Directory]::Delete((Split-Path -Parent $PwshExe), $true) }
  if ($c[2]) { [void][IO.Directory]::CreateDirectory((Split-Path -Parent $PwshExe)); [IO.File]::WriteAllText($PwshExe, '') }
  $script:exit = $c[3]; $script:installs = @(); $script:steps = @(); $script:done = @{}
  $ended = $null
  try { $null = Invoke-HostPreparation; $ended = 'RETURNED' } catch { $ended = $_.Exception.Message }
  $out[$c[0]] = [ordered]@{ ended = $ended; installs = @($script:installs); lastStep = $script:steps[-1]; tools = $script:done['tools'] }
}
ConvertTo-Json -Depth 6 -Compress -InputObject $out`);
  const staged = path.join(dir, PWSH_MSI);
  const install = [MSIEXEC, '/i', staged, '/qn', '/norestart', 'ADD_PATH=1'].join('|');
  // absent: exactly one msiexec of the staged pinned MSI, and the tools step records it installed (gh and Git are present here)
  assert.equal(result.installed.ended, 'FIXTURE_END_AFTER_TOOLS', JSON.stringify(result.installed));
  assert.deepEqual(result.installed.installs, [install]);
  assert.deepEqual(result.installed.tools?.pwsh, { path: path.join(dir, 'pwsh', 'pwsh.exe'), action: 'installed' }, JSON.stringify(result.installed.tools));
  assert.equal(result.installed.tools?.gh?.action, 'present');
  assert.equal(result.installed.tools?.['git-for-windows']?.action, 'present');
  // present: no installer runs
  assert.equal(result.present.ended, 'FIXTURE_END_AFTER_TOOLS', JSON.stringify(result.present));
  assert.deepEqual(result.present.installs, []);
  assert.deepEqual(result.present.tools?.pwsh, { path: path.join(dir, 'pwsh', 'pwsh.exe'), action: 'present' });
  // msiexec 1603: refused by name in the tools step
  assert.match(result.failed.ended, /^STOP:PWSH_INSTALL_FAILED:/, JSON.stringify(result.failed));
  assert.match(result.failed.ended, /"exit":1603/);
  assert.equal(result.failed.lastStep, 'tools');
  assert.deepEqual(result.failed.installs, [install]);
  // msiexec 3010: the restart verdict names pwsh and its installer's own exit code
  assert.equal(result.restart.lastStep, 'tools');
  const restart = /^RESTART:([^:]+):(.*)$/s.exec(result.restart.ended);
  assert.ok(restart, JSON.stringify(result.restart));
  assert.equal(restart[1], 'pwsh installed');
  assert.deepEqual(JSON.parse(restart[2]), [{ installer: `msiexec /i ${PWSH_MSI}`, exit: 3010 }]);
  // msiexec 1641 (restart already initiated): a restart verdict like 3010, never PWSH_INSTALL_FAILED
  assert.equal(result['restart-1641'].lastStep, 'tools');
  const restart1641 = /^RESTART:([^:]+):(.*)$/s.exec(result['restart-1641'].ended);
  assert.ok(restart1641, JSON.stringify(result['restart-1641']));
  assert.equal(restart1641[1], 'pwsh installed');
  assert.deepEqual(JSON.parse(restart1641[2]), [{ installer: `msiexec /i ${PWSH_MSI}`, exit: 1641 }]);
  // a manifest without the pwsh pin: refused when staging, before any install
  assert.equal(result['not-pinned'].ended, 'STOP:PREREQ_NOT_PINNED:"pwsh"', JSON.stringify(result['not-pinned']));
  assert.equal(result['not-pinned'].lastStep, 'stage');
  assert.deepEqual(result['not-pinned'].installs, []);
});

test('the host preparation\'s pwsh path is the MSI\'s fixed install path, and the tools step installs it from its staged pin', () => {
  const text = fs.readFileSync(HOST, 'utf8');
  assert.match(text, /^\$PwshExe = 'C:\\Program Files\\PowerShell\\7\\pwsh\.exe'\r?$/m);
  const main = text.slice(text.indexOf('function Invoke-HostPreparation'));
  assert.match(main, /Enter-Step 'tools'[\s\S]*\$staged\['pwsh'\], '\/qn', '\/norestart', 'ADD_PATH=1'[\s\S]*Step 'tools'/);
});
