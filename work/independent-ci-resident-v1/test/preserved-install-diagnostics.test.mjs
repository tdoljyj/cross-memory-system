import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { CONTROLLER, HOST, POWERSHELL, PRELUDE, RES, STRANGER, VERIFY, load, ps, psLiteral, skip, tempDir } from './first-install-fixture.mjs';

const BOOTSTRAP = path.join(RES, 'rollout', 'fleet', 'bootstrap.ps1');
const binding = 'a25cef97-f048-43d5-ade5-33fc9ea8cdb7';
const nodeRecord = {
  appKeyId: 1,
  appPublicKeySha256Base64: 'app-fixture-pin',
  ciTokenPinSha256: 'ci-fixture-pin',
  ciPrincipalBindingId: binding,
  ciPrincipalQualificationRef: binding,
  ciPrincipalRoleRef: binding,
};
const upgradeToken = { fingerprint: 'a'.repeat(64) };

test('保留连接与首次安装续跑接受运行时的密钥属主，并要求原有 DACL', { skip }, t => {
  const root = tempDir(t, 'preserved-acl-');
  const tree = path.join(root, 'tree');
  const lifecycle = path.join(tree, 'work', 'independent-ci-resident-v1', 'rollout', 'fleet', 'package-lifecycle.ps1');
  fs.mkdirSync(path.dirname(lifecycle), { recursive: true });
  fs.writeFileSync(lifecycle, `
$FleetResources = @{ journalRoot = ${psLiteral(root)} }
function Assert-FleetLocalPath([string]$p) {
  if (-not $p.StartsWith(${psLiteral(root + path.sep)}, [StringComparison]::Ordinal)) { throw 'FIXTURE_PATH_OUTSIDE_TEMP' }
}
function Get-FleetConnectionCarrier([string]$p) { Assert-FleetLocalPath $p; Get-Item -LiteralPath $p }
`);
  const carry = path.join(root, `connection-${'1'.repeat(32)}`);
  fs.mkdirSync(carry);
  const files = { appKey: path.join(root, 'app.pem'), ciToken: path.join(root, 'ci.token'), upgradeToken: path.join(carry, 'upgrade.token') };
  for (const [key, pin] of Object.entries({ appKey: nodeRecord.appPublicKeySha256Base64, ciToken: nodeRecord.ciTokenPinSha256, upgradeToken: upgradeToken.fingerprint })) {
    fs.writeFileSync(files[key], pin);
  }
  const connection = path.join(root, 'connection.json');
  fs.writeFileSync(connection, JSON.stringify({ nodeRecord, upgradeToken }));
  const result = ps(`${PRELUDE}
. ${psLiteral(HOST)} -Tree ${psLiteral(tree)} -PreservedConnectionFile ${psLiteral(connection)} -PreservedCarrierDirectory ${psLiteral(carry)} -PreservedNodeExe ${psLiteral(path.join(root, 'node.exe'))}
${load(VERIFY, [], ['SecretAdmins'])}
$controller = ${psLiteral(CONTROLLER)}
$SecretTargets = [ordered]@{ appKey = ${psLiteral(files.appKey)}; ciToken = ${psLiteral(files.ciToken)} }
$script:CredentialList = @{ files = @{ upgradeToken = 'upgrade.token' } }
function Get-KitControllerNodeSha256 { 'fixture-node-pin' }
function Sha256File { 'fixture-node-pin' }
function Get-SecretFingerprint($bytes, $kind, [string]$file) { [IO.File]::ReadAllText($file) }
function Get-SecretFingerprintOf($name, $bytes) { [Text.Encoding]::UTF8.GetString($bytes) }
function Get-Acl([string]$LiteralPath, $ErrorAction) {
  if ($LiteralPath -ceq $SecretTargets.appKey) { return @{ Sddl = (Get-SecretFileSddl $controller) } }
  if ($LiteralPath -cne $SecretTargets.ciToken) { throw 'FIXTURE_UNEXPECTED_ACL_PATH' }
  @{ Sddl = $sddl }
}
$desired = Get-SecretFileSddl $controller
$facts = @{ nodeRecord = @{ ciTokenPinSha256 = ${psLiteral(nodeRecord.ciTokenPinSha256)} } }
function Probe([string]$sddl) {
  $preserved = try { $null = Read-PreservedConnection $controller; 'verified' } catch { $_.Exception.Message }
  [ordered]@{ preserved = $preserved; resumed = (Get-SecretState 'ciToken' $facts $controller) }
}
$result = [ordered]@{
  system = (Probe ($desired -creplace '^O:BAG:BA', 'O:SYG:SY'))
  admins = @(foreach ($sid in $SecretAdmins) { Probe ($desired -creplace '^O:BA', ('O:' + $sid)) })
  stranger = (Probe ($desired -creplace '^O:BA', ${psLiteral(`O:${STRANGER}`)}))
  extraAce = (Probe ($desired + '(A;;FR;;;AU)'))
  unprotected = (Probe ($desired -creplace 'D:P', 'D:'))
}
$result | ConvertTo-Json -Depth 5 -Compress
`);
  const accepted = { preserved: 'verified', resumed: 'match' };
  const refused = { preserved: 'FLEET_PRESERVED_CARRIER_REFUSED:ciToken', resumed: 'differs' };
  assert.deepEqual(result.system, accepted);
  assert.ok(result.admins.length >= 3);
  assert.ok(result.admins.every(entry => entry.preserved === accepted.preserved && entry.resumed === accepted.resumed));
  for (const key of ['stranger', 'extraAce', 'unprotected']) assert.deepEqual(result[key], refused, key);
});

test('保留连接子进程异常时记录 stderr 尾部并保留首个 FLEET 码', { skip }, t => {
  const root = tempDir(t, 'preserved-child-');
  const child = path.join(root, 'throw.ps1');
  const output = path.join(root, 'stage.jsonl');
  const firstCode = 'FLEET_PRESERVED_CARRIER_REFUSED:ciToken';
  fs.writeFileSync(child, `
[Console]::Error.WriteLine('${firstCode}')
[Console]::Error.WriteLine('FLEET_LATER_FAILURE')
[Console]::Error.WriteLine('x' * 4600)
throw 'fixture unexpected exception'
`);
  const result = ps(`${PRELUDE}
${load(BOOTSTRAP, ['Get-Key', 'Get-LastJsonLine', 'Invoke-StageChild', 'Get-StageVerdict', 'Add-ResultLine',
    'ConvertTo-JsonLine', 'ConvertTo-PlainData', 'Get-StageFailure'])}
$bootstrapAst = $ast
${load(BOOTSTRAP, ['Add-StageChildFailure', 'Stop-StageWithCause'], [], { optional: true })}
$assignment = $bootstrapAst.Find({
  param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -ceq '$context.checkConnection'
}, $true)
$context = @{ bindingId = ${psLiteral(binding)} }
. ([scriptblock]::Create($assignment.Extent.Text))
$protected = @{ node = 'fixture-node'; environment = @{} }
$PowerShellExe = ${psLiteral(POWERSHELL)}
$p1Args = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ${psLiteral(child)})
$out = ${psLiteral(output)}
$connectionFile = ${psLiteral(path.join(root, 'connection.json'))}
$fingerprintTool = 'fixture-fingerprint-tool'
function Write-FleetJournalJson { throw 'FIXTURE_FAILED_CHILD_MUST_NOT_WRITE_METADATA' }
function Get-FleetPreservedConnection {
  (New-Object Web.Script.Serialization.JavaScriptSerializer).DeserializeObject(${psLiteral(JSON.stringify({ nodeRecord, upgradeToken }))})
}
try {
  & $context.checkConnection $context ${psLiteral(root)}
  throw 'FIXTURE_EXPECTED_REFUSAL'
} catch { Get-StageFailure 'install' $_.Exception | ConvertTo-Json -Compress }
`);
  const lines = fs.existsSync(output) ? fs.readFileSync(output, 'utf8').trim().split(/\r?\n/).map(JSON.parse) : [];
  const diagnostic = lines.find(line => line.child === 'first-install-host.ps1');
  assert.deepEqual({ code: result.code, message: result.message, logged: diagnostic?.stderr?.includes('fixture unexpected exception') ?? false }, {
    code: `FLEET_PRESERVED_CONNECTION_CHECK_FAILED:${firstCode}`,
    message: `FLEET_PRESERVED_CONNECTION_CHECK_FAILED:${firstCode}`,
    logged: true,
  });
  assert.ok(diagnostic.stderr.length <= 4000);
  assert.ok(!diagnostic.stderr.includes(firstCode));
});
