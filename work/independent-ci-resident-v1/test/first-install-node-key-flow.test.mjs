import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { COMPANION, CONTROLLER, HOST, OPERATOR, PRELUDE, load, ps, psLiteral, skip, tempDir } from './first-install-fixture.mjs';

test('N7 uses the same packaged registration script for preserved preflight and for the node-key step on reinstall resume', { skip }, (t) => {
  const dir = tempDir(t, 'first-install-node-key-');
  const resident = path.join(dir, 'work', 'independent-ci-resident-v1');
  const fleet = path.join(resident, 'rollout', 'fleet');
  fs.mkdirSync(fleet, { recursive: true });
  fs.writeFileSync(path.join(fleet, 'package-lifecycle.ps1'), "function Get-FleetProfileDirectory { 'C:\\Users\\fixture' }\nfunction Get-FleetConnectionCarrier {}\n");
  fs.writeFileSync(path.join(dir, 'facts.json'), '{}');
  fs.writeFileSync(path.join(dir, 'tool.exe'), '');
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    items: ['ubuntu-rootfs', 'actions-runner', 'linux-node', 'wsl', 'gh', 'git-for-windows', 'pwsh'].map(name => ({
      name, fileName: name, sha256: 'a'.repeat(64), version: '2.6.0.0',
    })),
    debs: [{ fileName: 'fixture.deb', sha256: 'a'.repeat(64), bytes: 1 }],
  }));
  const companionPrepared = JSON.stringify({
    status: 'COMPANION_ACCOUNT_PREPARED',
    nodeProfile: { ownerSid: COMPANION, ownerProfileDirectory: 'C:\\Users\\fixture' },
    steps: { serviceLogon: { status: 'SERVICE_LOGON_GRANTED' } },
  });
  const result = ps(`${PRELUDE}
${load(HOST, ['Invoke-HostPreparation', 'Assert-HostReadOnlyPrerequisites', 'Invoke-NodeKeyStep', 'Get-NodeKeyPlan',
    'Get-Key', 'Get-WslVersion', 'Get-ToolInstallCode', 'Assert-CompanionPrepared', 'Assert-ServiceLogonGranted',
    'Test-ExpectedOperator', 'Get-Rid', 'Get-NodeProfile', 'Get-AdminOnlySddl'],
  ['PowerShellExe', 'Wsl', 'Distribution', 'Utf8', 'Strict8', 'ExecutionPolicyKey'])}
$Tree = ${psLiteral(dir)}; $FirstDir = $Tree; $PrereqDirectory = $Tree
$PrereqManifest = Join-Path $Tree 'manifest.json'
$Kit = $PrereqManifest
$GitExe = Join-Path $Tree 'tool.exe'
$PwshExe = $GitExe
$BootstrapNodeExe = $GitExe
$CiRoot = Join-Path $Tree 'ci'
$VhdxDirectory = Join-Path $Tree 'companion-wsl'
$PrereqManifestSha256 = $KitSha256 = $ToolchainNodeSha256 = $RegistrarSha256 = 'a' * 64
$ExpectedOperatorSid = ${psLiteral(OPERATOR)}
$CompanionAccountName = 'whimwren-companion'
$PreservedConnectionFile = 'fixture'; $ResumePreservedConnection = $true; $Reset = $false
function Join-Path($Path, $ChildPath) {
  if (-not $Path -and $ChildPath -ceq 'credential-files.json') { $Path = $Tree }
  if ($Path -ceq 'C:\\Windows\\Temp') { $Path = $Tree }
  Microsoft.PowerShell.Management\\Join-Path $Path $ChildPath
}
function Stop-Host($code, $detail) { throw ('{0}: {1}' -f $code, $detail) }
function Enter-Step($name) { $script:steps += $name; if ($name -ceq 'ci-root') { throw 'FIXTURE_END_AFTER_NODE_KEY' } }
function Step($name, $detail) { $script:done[$name] = $detail }
function Read-CredentialFiles { @{ required = @{}; optional = @{} } }
function Get-ExecutionPolicyCheck { @{ code = $null; scopes = @{} } }
function Get-HostElevatedOperator { $ExpectedOperatorSid }
function Assert-CiInstallBaseline { }
function Get-LocalUser($Name) {
  $sid = if ($Name -ceq 'whimwren-companion') { ${psLiteral(COMPANION)} } else { ${psLiteral(CONTROLLER)} }
  @{ SID = @{ Value = $sid } }
}
function New-LocalUser { throw 'UNEXPECTED_ACCOUNT_CREATION' }
function Assert-HostAccount { }
function Read-PreservedConnection { @{ companionWsl = $null } }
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
function Sha256File { $KitSha256 }
function Invoke-CompanionGhLogin { @{ exit = 0; status = 'COMPANION_GH_LOGIN_READY' } }
function ConvertTo-JsonLine($value) { $value }
function Get-V1BaseCodes { ,@() }
function Get-NodeKeyObservation($registrationScript) {
  $script:observed += $registrationScript
  @{ identity = @{ origin = 'tpm'; valid = $true }; encryption = @{ origin = 'software'; valid = $true }; tpmUsable = $true }
}
function Test-DenyServiceLogon { $false }
function Clear-Secrets { }
function Invoke-Native($exe, $argv) {
  if ($exe -ceq $Wsl -and $argv[0] -ceq '--version') { return @{ stdout = 'WSL version: 2.6.0.0' } }
  if ($exe -like '*\\dism.exe' -and $argv -contains '/get-featureinfo') { return @{ stdout = 'State : Enabled' } }
  if ($exe -like '*\\powercfg.exe') { return }
  if ($exe -like '*\\secedit.exe' -and $argv[0] -ceq '/export') { [IO.File]::WriteAllText($argv[-1], ''); return @{ exit = 0 } }
  if ($exe -ceq $PowerShellExe -and $argv -contains '-AccountOnly') { return @{ stdout = ${psLiteral(companionPrepared)} } }
  throw ('UNEXPECTED_NATIVE_CALL:' + $exe + ':' + ($argv -join ' '))
}
$out = [ordered]@{}
foreach ($mode in @('preflight', 'resume')) {
  $CheckPreservedConnection = $mode -ceq 'preflight'
  $script:observed = @(); $script:steps = @(); $script:done = @{}
  $answer = $null
  try { $answer = Invoke-HostPreparation } catch { if ($_.Exception.Message -cne 'FIXTURE_END_AFTER_NODE_KEY') { throw } }
  $out[$mode] = @{ observed = $script:observed; steps = $script:steps; check = $script:done['node-key-check'].plan
    key = (Get-Key $script:done['node-key'] 'action'); status = (Get-Key $answer 'status') }
}
ConvertTo-Json -Depth 5 -Compress -InputObject $out`);
  const script = path.join(resident, 'registration', 'export-node-registration.ps1');
  assert.deepEqual(result.preflight.observed, [script]);
  assert.equal(result.preflight.status, 'PRESERVED_CONNECTION_CARRIERS_VERIFIED');
  assert.equal(result.preflight.check, 'present');
  assert.equal(result.preflight.steps.at(-1), 'node-key-check');
  assert.deepEqual(result.resume.observed, [script, script]);
  assert.equal(result.resume.check, 'present');
  assert.equal(result.resume.key, 'present');
  assert.deepEqual(result.resume.steps.slice(-4), ['tools', 'accounts', 'node-key', 'ci-root']);
  assert.ok(result.resume.steps.indexOf('node-key-check') < result.resume.steps.indexOf('wsl'));
});
