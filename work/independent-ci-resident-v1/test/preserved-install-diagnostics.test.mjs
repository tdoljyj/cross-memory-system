import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { CONTROLLER, HOST, POWERSHELL, PRELUDE, RES, STRANGER, VERIFY, load, ps, psLiteral, skip, tempDir } from './first-install-fixture.mjs';

const LIFECYCLE = path.join(RES, 'rollout', 'fleet', 'package-lifecycle.ps1');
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

test('保留连接子进程异常时记录安全的源码位置和首个稳定码', { skip }, t => {
  const root = tempDir(t, 'preserved-child-');
  const child = path.join(root, 'throw.ps1');
  const output = path.join(root, 'stage.jsonl');
  const firstCode = 'FLEET_PRESERVED_CARRIER_REFUSED:ciToken';
  fs.writeFileSync(child, `
[Console]::Error.WriteLine('${firstCode}')
[Console]::Error.WriteLine('FLEET_LATER_FAILURE')
[Console]::Error.WriteLine('x' * 4600)
[Console]::Error.WriteLine('first-install-host.ps1:1090 char:2')
throw 'fixture unexpected exception'
`);
  const result = ps(`${PRELUDE}
${load(BOOTSTRAP, ['Get-Key', 'Get-LastJsonLine', 'ConvertTo-FleetCommandLine', 'Invoke-StageChild', 'Get-StageVerdict', 'Add-ResultLine',
    'ConvertTo-JsonLine', 'ConvertTo-PlainData', 'Get-StageFailure', 'Set-FleetChildEnvironment', 'Get-StageChildCode', 'Protect-FleetDebugText'])}
$bootstrapAst = $ast
${load(BOOTSTRAP, ['Add-StageChildFailure', 'Stop-StageWithCause'], [], { optional: true })}
${load(BOOTSTRAP, ['Invoke-FleetHostChild', 'Add-FleetConnectionPreflight'], [], { optional: true })}
$assignment = $bootstrapAst.Find({
  param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -ceq '$context.checkConnection'
}, $true)
$context = @{ bindingId = ${psLiteral(binding)} }
if ($assignment) { . ([scriptblock]::Create($assignment.Extent.Text)) }
$protected = @{ node = 'fixture-node'; environment = @{} }
$DebugBase = $null
$PowerShellExe = ${psLiteral(POWERSHELL)}
$p1Args = @('-File', ${psLiteral(child)})
$out = ${psLiteral(output)}
$connectionFile = ${psLiteral(path.join(root, 'connection.json'))}
$fingerprintTool = 'fixture-fingerprint-tool'
if (Get-Command Add-FleetConnectionPreflight -ErrorAction SilentlyContinue) {
  Add-FleetConnectionPreflight $context ${psLiteral(root)} $protected $fingerprintTool $p1Args $out
}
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
  assert.deepEqual({ code: result.code, message: result.message, logged: diagnostic?.stderr === 'first-install-host.ps1:1090' }, {
    code: `FLEET_PRESERVED_CONNECTION_CHECK_FAILED:${firstCode}`,
    message: `FLEET_PRESERVED_CONNECTION_CHECK_FAILED:${firstCode}`,
    logged: true,
  });
  assert.ok(!JSON.stringify(lines).includes('fixture unexpected exception'));
});

test('维护入口与 P1 从同包 verifier 读取属主集合，并拒绝额外权限', { skip }, () => {
  const result = ps(PRELUDE + "\n" + '. ' + psLiteral(LIFECYCLE) + "\n" + String.raw`
$controller = 'S-1-5-21-11-22-33-1002'
$owners = @(Get-FleetSecretAdminSids)
$want = 'G:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FR;;;' + $controller + ')'
function Check([string]$sddl) {
  $acl = [Security.AccessControl.FileSecurity]::new()
  $acl.SetSecurityDescriptorSddlForm($sddl)
  try { Assert-FleetMaintenanceCarrierAcl $acl $controller; 'accepted' } catch { $_.Exception.Message }
}
[ordered]@{
  allowed = @(foreach ($owner in $owners) { Check ('O:' + $owner + $want) })
  stranger = Check ('O:' + $controller + $want)
  unprotected = Check ('O:BA' + ($want -creplace 'D:P','D:'))
  extraAce = Check ('O:BA' + $want + '(A;;FR;;;AU)')
  controllerCanDelete = Check ('O:BA' + $want + '(A;;0x10000;;;' + $controller + ')')
} | ConvertTo-Json -Compress
`);
  assert.deepEqual(result.allowed, ['accepted', 'accepted', 'accepted']);
  for (const key of ['stranger', 'unprotected', 'extraAce', 'controllerCanDelete']) {
    assert.equal(result[key], 'FLEET_MAINTENANCE_CARRIER_ACL_REFUSED', key);
  }
});

test('执行 49774c62b 的旧阶段，记录收尾、心跳、钉值、交互及顺序回归', { skip }, t => {
  const base = '49774c62bec004259d3dd8d11e73e32ad40cd828';
  const root = tempDir(t, 'fleet-before-');
  for (const name of ['bootstrap.ps1', 'package-lifecycle.ps1']) {
    const subject = base + ':work/independent-ci-resident-v1/rollout/fleet/' + name;
    fs.writeFileSync(path.join(root, name), execFileSync('git', ['show', subject], { cwd: RES }));
  }
  const result = ps(PRELUDE + "\n" + '$fixture = ' + psLiteral(root) + "\n" + String.raw`
. (Join-Path $fixture 'bootstrap.ps1')
. (Join-Path $fixture 'package-lifecycle.ps1')
$FleetResources.ciRoot = Join-Path $fixture 'ci'
$FleetResources.controlRoot = Join-Path $fixture 'control'
$FleetResources.journalRoot = Join-Path $fixture 'journal'
function Assert-FleetJournalRoot([string]$p) { [void][IO.Directory]::CreateDirectory($p) }
function Touch([string]$file, [string]$value) {
  [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($file))
  [IO.File]::WriteAllText($file,$value)
}
$ctx = @{ machine='FIXTURE'; operatorSid='S-1-5-21-1-2-3-1001'; action='Install'; mode='Reinstall'; operationId='a'*32
  archiveSha256=(Sha256File (Join-Path $fixture 'bootstrap.ps1')); acceptanceSha256=(Sha256File (Join-Path $fixture 'package-lifecycle.ps1'))
  maintenance=@{connection=$null}; nodeConnection=@{bindingId='71000000-0000-4000-8000-000000000070';generation=3} }
$carry = Get-FleetCarryDirectory $ctx
Touch (Join-Path $FleetResources.ciRoot $FleetResources.admissionAssets[0]) 'synthetic carrier'
Touch (Join-Path $FleetResources.controlRoot $FleetResources.controlKey) 'synthetic carrier'
Touch (Join-Path $FleetResources.ciRoot 'resident\secrets\resident-upgrade.token') 'synthetic carrier'
$heartbeat = try { $null = Save-FleetConnectionCarriers $ctx; 'ACCEPTED' } catch { $_.FullyQualifiedErrorId }
Touch (Join-Path $carry 'metadata.json') '{"fixture":true}'
$context = $ctx
$legacyBody = (Get-Command Invoke-Stage).ScriptBlock.ToString()
$start = $legacyBody.IndexOf('        if ($context.mode -ceq ''Reinstall'')')
$end = $legacyBody.IndexOf(([string][char]10 + '        return'), $start + 1)
$fragment = [scriptblock]::Create($legacyBody.Substring($start,$end-$start))
$finish = try { & $fragment; 'ACCEPTED' } catch { $_.Exception.InnerException.GetType().Name }
$retained = [IO.File]::Exists((Join-Path $carry 'metadata.json'))

$protected = @{ node=(Get-Command node.exe).Source; acceptance='unused'; assets='unused'; environment=@{} }
$archiveSha256 = $ctx.archiveSha256
$kitSha256 = $ctx.acceptanceSha256
$entry='unused'; $copy='unused'; $out=$null; $sealed=$null
Touch (Join-Path $fixture 'runtime.txt') 'unique digest of fixture runtime content'
$controllerPin = Sha256File $protected.node
$incomingLinux = Sha256File (Join-Path $fixture 'runtime.txt')
$ToolchainNodeSha256 = $incomingLinux
$RegistrarSha256 = $controllerPin
function Invoke-StageChild {
  @{ exit=0; last=@{status='FIRST_INSTALL_INPUTS_ACCEPTED'; archiveSha256=$archiveSha256; kitSha256=$kitSha256
    controllerNodeSha256=$controllerPin; toolchainNodeSha256=$kitSha256; registrarSha256=$incomingLinux} }
}
$start = $legacyBody.IndexOf('      $check = Invoke-StageChild $protected.node')
$end = $legacyBody.IndexOf('      . (Join-Path $residentTree', $start + 1)
. ([scriptblock]::Create($legacyBody.Substring($start,$end-$start)))
$pinsStayedUnverified = $ToolchainNodeSha256 -ceq $incomingLinux -and $RegistrarSha256 -ceq $controllerPin

$preview = @{healthyPeers=0;previewReceipt='bound'}
$PreviewReceipt = ''
$ZeroNodeConsent = [switch]$false
$delivery = $null
$counter = @{ prompts=0; maintenance=0; preflight=0 }
function Confirm-BootstrapZeroNode { $counter.prompts++; $true }
$start = $legacyBody.IndexOf('        $consented = $ZeroNodeConsent')
$end = $legacyBody.IndexOf('        if ($resumeAsReinstall)', $start + 1)
. ([scriptblock]::Create($legacyBody.Substring($start,$end-$start)))

function Invoke-FleetMaintenance { $counter.maintenance++; @{ok=$false;code='FIXTURE_AT_DELIST'} }
$ctx.checkConnection = { $counter.preflight++; throw 'FIXTURE_PRECHECK_REFUSED' }
$progress = Join-Path $FleetResources.journalRoot 'operation.json'
$order = try { Invoke-FleetLifecycle $ctx 'Reinstall' $progress { throw 'FIXTURE_OBSERVE' } { throw 'FIXTURE_APPLY' } }
  catch { $_.Exception.Message }
[ordered]@{ finish=$finish; metadataRetained=$retained; heartbeat=$heartbeat; pinsStayedUnverified=$pinsStayedUnverified
  extraPrompt=$counter.prompts; consented=$consented; stopped=$order; reachedDelist=$counter.maintenance; preflight=$counter.preflight } | ConvertTo-Json -Compress
`);
  t.diagnostic(JSON.stringify({ base, ...result }));
  assert.deepEqual(result, { finish: 'IOException', metadataRetained: true, heartbeat: 'NullArray', pinsStayedUnverified: true,
    extraPrompt: 1, consented: true, stopped: 'FIXTURE_AT_DELIST', reachedDelist: 1, preflight: 0 });
});

test('非调试轮的子进程失败仍记录异常类型与失败步骤名', { skip }, t => {
  const root = tempDir(t, 'stage-failure-');
  const out = name => path.join(root, `${name}.jsonl`);
  const result = ps(`${PRELUDE}
${load(BOOTSTRAP, ['Get-Key', 'Get-StageChildCode', 'Add-ResultLine', 'ConvertTo-JsonLine', 'ConvertTo-PlainData', 'Protect-FleetDebugText'])}
${load(BOOTSTRAP, ['Add-StageChildFailure'])}
$DebugBase = $null
function New-Run([string]$name, [string]$stepResult) {
  [ordered]@{ exit = 1; stderrCode = $null; stderr = $null; stderrType = 'System.UnauthorizedAccessException'
    last = [ordered]@{ name = $name; result = $stepResult; rejectCode = $null } }
}
$codes = @(
  Add-StageChildFailure (New-Run 'node-key-check' 'failed') 'first-install-host.ps1' ${psLiteral(out('failed'))}
  Add-StageChildFailure (New-Run ${psLiteral('C:\\x\\node-key-check.ps1:12 char:5')} 'failed') 'first-install-host.ps1' ${psLiteral(out('path'))}
  Add-StageChildFailure (New-Run 'node key check' 'failed') 'first-install-host.ps1' ${psLiteral(out('space'))}
  Add-StageChildFailure (New-Run 'node-key-check' 'ok') 'first-install-host.ps1' ${psLiteral(out('ok'))}
)
$codes | ConvertTo-Json -Compress
`);
  const read = name => JSON.parse(fs.readFileSync(out(name), 'utf8').trim().split(/\r?\n/).at(-1));
  assert.deepEqual(result, Array(4).fill('STAGE_CHILD_FAILED'));
  const failure = read('failed');
  assert.deepEqual({ child: failure.child, exit: failure.exit, code: failure.code, type: failure.type, step: failure.step,
    stderr: failure.stderr }, { child: 'first-install-host.ps1', exit: 1, code: 'STAGE_CHILD_FAILED',
    type: 'System.UnauthorizedAccessException', step: 'node-key-check', stderr: null });
  for (const name of ['path', 'space', 'ok']) assert.ok(!('step' in read(name)), `${name}: ${JSON.stringify(read(name))}`);
});

// 启动器一次报全时停机码是 `;` 连接的多码（template.ps1 的 stdout 加重抛）。fleet 的答复要保留全部码：stderr 与 terminal.json
// 两条来源都不得降为 STAGE_CHILD_FAILED（任务 25282558 返修，审查发现 1.4）。
const MULTI = 'LIVE_LINUX_SOURCE_NOT_THIS_RECORD;LINUX_ADOPTED_ANOTHER_PACKAGE;LINUX_VERSION_FACTS_NOT_THIS_PACKAGE';

test('启动器多码停机时 fleet 答复保留全部码', { skip }, t => {
  const root = tempDir(t, 'stage-multi-');
  const child = path.join(root, 'launcher.ps1');
  fs.writeFileSync(child, `[Console]::Out.WriteLine('${JSON.stringify({ status: 'STOPPED', code: MULTI })}')
throw '${MULTI}'
`);
  const out = name => path.join(root, `${name}.jsonl`);
  const result = ps(`${PRELUDE}
${load(BOOTSTRAP, ['Get-Key', 'Get-LastJsonLine', 'ConvertTo-FleetCommandLine', 'Invoke-StageChild', 'Set-FleetChildEnvironment', 'Add-ResultLine', 'ConvertTo-JsonLine', 'ConvertTo-PlainData', 'Get-StageChildCode', 'Protect-FleetDebugText', 'Add-StageChildFailure'])}
$DebugBase = $null
$run = Invoke-StageChild ${psLiteral(POWERSHELL)} @('-NoProfile', '-NonInteractive', '-File', ${psLiteral(child)}) 0 $null @{}
$stderrCode = $run.stderrCode
$viaStderr = Add-StageChildFailure $run 'launcher' ${psLiteral(out('stderr'))}
$run.stderrCode = $null
$viaTerminal = Add-StageChildFailure $run 'launcher' ${psLiteral(out('terminal'))}
[ordered]@{ exit = $run.exit; stderrCode = $stderrCode; viaStderr = $viaStderr; viaTerminal = $viaTerminal } | ConvertTo-Json -Compress
`);
  const read = name => JSON.parse(fs.readFileSync(out(name), 'utf8').trim().split(/\r?\n/).at(-1));
  assert.deepEqual(result, { exit: 1, stderrCode: MULTI, viaStderr: MULTI, viaTerminal: MULTI });
  assert.equal(read('stderr').code, MULTI);
  assert.equal(read('terminal').code, MULTI);
});

test('安装进度记录的码接受启动器多码', { skip }, () => {
  const result = ps(`${PRELUDE}
${load(BOOTSTRAP, ['Get-InstallProgressCode'])}
[ordered]@{ multi = (Get-InstallProgressCode ${psLiteral(MULTI)}); single = (Get-InstallProgressCode 'A_X:detail') } | ConvertTo-Json -Compress
`);
  assert.deepEqual(result, { multi: MULTI, single: 'A_X' });
});

test('保留连接预检调用的包内脚本位置被记录为文件名和行号', { skip }, t => {
  const root = tempDir(t, 'preserved-position-');
  const child = path.join(root, 'fail.ps1');
  fs.writeFileSync(child, `
[Console]::Error.WriteLine('At C:\\x\\export-node-registration.ps1:12 char:5')
[Console]::Error.WriteLine('    + FullyQualifiedErrorId : System.UnauthorizedAccessException,fixture')
exit 1
`);
  const result = ps(`${PRELUDE}
${load(BOOTSTRAP, ['Get-Key', 'Get-LastJsonLine', 'ConvertTo-FleetCommandLine', 'Invoke-StageChild', 'Add-ResultLine', 'Set-FleetChildEnvironment', 'Get-StageChildCode', 'Protect-FleetDebugText'])}
$run = Invoke-StageChild ${psLiteral(POWERSHELL)} @('-NoProfile', '-NonInteractive', '-File', ${psLiteral(child)}) 0 $null @{}
[ordered]@{ stderr = $run.stderr; exit = $run.exit; type = $run.stderrType } | ConvertTo-Json -Compress
`);
  assert.deepEqual(result, { stderr: 'export-node-registration.ps1:12', exit: 1, type: 'System.UnauthorizedAccessException' });
});

test('交付通道重装与 stale-reinstall 一样让 P1 续跑保留连接', { skip }, () => {
  const result = ps(`${PRELUDE}
${load(BOOTSTRAP, ['Get-Key'])}
$bootAst = [Management.Automation.Language.Parser]::ParseFile(${psLiteral(BOOTSTRAP)}, [ref]$null, [ref]$null)
$a = @($bootAst.FindAll({ param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -ceq '$p1Args' -and $n.Right.Extent.Text -clike "@('-File'*" }, $true))
if ($a.Count -ne 1) { throw ('P1ARGS_NOT_ONE:' + $a.Count) }
$statements = @($a[0].Parent.Statements)
$start = $statements.IndexOf($a[0])
if ($start -lt 0) { throw 'P1ARGS_BLOCK_NOT_FOUND' }
$end = $statements.Count
for ($i = $start + 1; $i -lt $statements.Count; $i++) { if ($statements[$i].Extent.Text -like '$journalRoot = *') { $end = $i; break } }
$fragment = (@(for ($i = $start; $i -lt $end; $i++) { $statements[$i].Extent.Text }) -join [char]10)
function Get-LaneArgs($delivery, $recoveryRecord, $DebugBase) {
  $residentTree = 'C:\\t\\tree'; $stageDir = 'C:\\t\\stage'; $PrereqDirectory = 'C:\\t\\pre'
  $p1 = 'C:\\t\\p1.ps1'
  $protected = @{ manifest = 'C:\\t\\m.json'; kit = 'C:\\t\\k.json'; node = 'C:\\t\\n.exe' }
  $PrereqManifestSha256 = ('a' * 64); $KitSha256 = ('b' * 64); $ToolchainNodeSha256 = ('c' * 64)
  $RegistrarSha256 = ('d' * 64); $operatorSid = 'S-1-5-21-1-2-3-1001'; $out = $null; $context = @{}
  . ([scriptblock]::Create($fragment))
  @($p1Args)
}
$lanes = [ordered]@{
  delivery = @(Get-LaneArgs @{ targetFingerprint = @{} } $null $null)
  stale = @(Get-LaneArgs $null @{ value = @{} } $null)
  debug = @(Get-LaneArgs $null $null 'fixture')
  firstInstall = @(Get-LaneArgs $null $null $null)
}
[ordered]@{
  resumes = [ordered]@{ delivery = ($lanes.delivery -ccontains '-ResumePreservedConnection')
    stale = ($lanes.stale -ccontains '-ResumePreservedConnection')
    debug = ($lanes.debug -ccontains '-ResumePreservedConnection')
    firstInstall = ($lanes.firstInstall -ccontains '-ResumePreservedConnection') }
  debugOnOnly = [ordered]@{ delivery = ($lanes.delivery -ccontains '-DebugDiagnostics'); debug = ($lanes.debug -ccontains '-DebugDiagnostics') }
} | ConvertTo-Json -Compress
`);
  assert.deepEqual(result, { resumes: { delivery: true, stale: true, debug: true, firstInstall: false },
    debugOnOnly: { delivery: false, debug: true } });
});

// 交付通道（bootstrap.ps1 的 Invoke-Stage，$ReinstallOperation 非空）在构造 $p1Args 之前点源了已安装的入口脚本
// interactive.ps1。它第 2 行的 param 块把同名的 $ExpectedOperatorSid 绑成空串，于是 P1 收到 -ExpectedOperatorSid 而没有值，
// powershell.exe -File 在绑定阶段报 MissingArgument，安装记录只剩 STAGE_CHILD_FAILED（12-07 两轮交付的就是这条链）。
// 这里取 Invoke-Stage 里那段点源语句（入口路径换成本仓库的同一份源），加 3067 行的 New-FleetContext 与 3095-3108 行的
// $p1Args 片段，在 `function f { param([string]$ExpectedOperatorSid) … }` 里执行：P1 的参数和 context 都必须还是真 SID。
test('交付通道加载入口后 P1 仍带 operator SID', { skip }, () => {
  const entry = path.join(RES, 'windows', 'fleet-reinstall-interactive.ps1');
  const installed = 'C:\\ProgramData\\WhimwrenFleetDelivery\\interactive.ps1';
  const sid = 'S-1-5-21-1-2-3-1000';
  const result = ps(`${PRELUDE}
${load(BOOTSTRAP, ['Get-Key'])}
${load(BOOTSTRAP, ['Get-FleetEntryFunctions'], [], { optional: true })}
$bootAst = [Management.Automation.Language.Parser]::ParseFile(${psLiteral(BOOTSTRAP)}, [ref]$null, [ref]$null)
$stage = @($bootAst.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq 'Invoke-Stage' }, $true))
if ($stage.Count -ne 1) { throw ('INVOKE_STAGE_NOT_ONE:' + $stage.Count) }
$block = @($stage[0].FindAll({ param($n) $n -is [Management.Automation.Language.IfStatementAst] -and $n.Clauses[0].Item1.Extent.Text -ceq '$ReinstallOperation' }, $true))
if ($block.Count -ne 1) { throw ('REINSTALL_BLOCK_NOT_ONE:' + $block.Count) }
$loads = @($block[0].FindAll({ param($n) $n -is [Management.Automation.Language.CommandAst] -and $n.InvocationOperator -eq 'Dot' }, $true))
if ($loads.Count -ne 1) { throw ('ENTRY_LOAD_NOT_ONE:' + $loads.Count) }
$contexts = @($stage[0].FindAll({ param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -ceq '$context' -and $n.Right.Extent.Text -clike 'New-FleetContext *' }, $true))
if ($contexts.Count -ne 1) { throw ('CONTEXT_NOT_ONE:' + $contexts.Count) }
$sidLines = @($stage[0].FindAll({ param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -ceq '$operatorSid' }, $true))
if ($sidLines.Count -gt 1) { throw ('OPERATOR_SID_NOT_ONE:' + $sidLines.Count) }
$p1 = @($stage[0].FindAll({ param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -ceq '$p1Args' -and $n.Right.Extent.Text -clike "@('-File'*" }, $true))
if ($p1.Count -ne 1) { throw ('P1ARGS_NOT_ONE:' + $p1.Count) }
$statements = @($p1[0].Parent.Statements)
$start = $statements.IndexOf($p1[0])
if ($start -lt 0) { throw 'P1ARGS_BLOCK_NOT_FOUND' }
$end = $statements.Count
for ($i = $start + 1; $i -lt $statements.Count; $i++) { if ($statements[$i].Extent.Text -like '$journalRoot = *') { $end = $i; break } }
$script:sidText = (@($sidLines | ForEach-Object { $_.Extent.Text }) -join [char]10)
$script:loadText = $loads[0].Extent.Text.Replace(${psLiteral(installed)}, ${psLiteral(entry)})
$script:ctxText = $contexts[0].Extent.Text
$script:p1Text = (@(for ($i = $start; $i -lt $end; $i++) { $statements[$i].Extent.Text }) -join [char]10)
$script:sid = ${psLiteral(sid)}
function Invoke-Probe {
  param([string]$ExpectedOperatorSid)
  $me = [pscustomobject]@{ User = [pscustomobject]@{ Value = $script:sid } }
  $ReinstallOperation = 'fixture-reinstall'
  $Action = 'Install'
  $FleetDeliveryEntry = ${psLiteral(entry)}
  $residentTree = 'C:\\t\\tree'; $stageDir = 'C:\\t\\stage'; $PrereqDirectory = 'C:\\t\\pre'
  $protected = @{ manifest = 'C:\\t\\m.json'; kit = 'C:\\t\\k.json'; node = 'C:\\t\\n.exe'; acceptance = 'C:\\t\\a.json' }
  $ArchiveSha256 = ('a' * 64); $PrereqManifestSha256 = ('b' * 64); $KitSha256 = ('c' * 64)
  $ToolchainNodeSha256 = ('d' * 64); $RegistrarSha256 = ('e' * 64)
  $delivery = $null; $recoveryRecord = $null; $DebugBase = $null
  function New-FleetContext { param($acceptance, $archive, $sid, $action) [ordered]@{ operatorSid = $sid } }
  $lines = @($script:sidText, $script:loadText, $script:ctxText, $script:p1Text) | Where-Object { $_ }
  . ([scriptblock]::Create(($lines -join [char]10)))
  [ordered]@{ sid = [string]$ExpectedOperatorSid; context = [string]$context.operatorSid; p1 = @($p1Args) }
}
Invoke-Probe -ExpectedOperatorSid $script:sid | ConvertTo-Json -Depth 4 -Compress
`);
  const p1 = result.p1;
  const at = p1.indexOf('-ExpectedOperatorSid');
  assert.ok(at >= 0, JSON.stringify(result));
  assert.deepEqual({ next: p1[at + 1], context: result.context, sid: result.sid },
    { next: sid, context: sid, sid }, JSON.stringify(result));
});

// 同一个陷阱的静态守卫：bootstrap.ps1 里任何函数体内的点源，目标只能是
//   (a) 经 Get-FleetEntryFunctions 加载的入口脚本（interactive.ps1 的 param 块因此永远进不了调用方作用域），或
//   (b) 本仓库内没有 param 块的辅助脚本（$helper → companion-headless.ps1、$lifecycle → package-lifecycle.ps1、
//       Join-Path $residentTree 的字面文件名）。
// 无法映射的目标一律红：新加的点源不能绕过这条检查（12-07 之前 3032/3633 行直接点源带 param 块的入口，本检查红）。
test('bootstrap 只点源经 Get-FleetEntryFunctions 或没有 param 块的辅助脚本', { skip }, () => {
  const headless = path.join(RES, 'windows', 'companion-headless.ps1');
  const result = ps(`${PRELUDE}
${load(BOOTSTRAP, ['Get-Key'])}
$bootAst = [Management.Automation.Language.Parser]::ParseFile(${psLiteral(BOOTSTRAP)}, [ref]$null, [ref]$null)
$map = [ordered]@{ companion = ${psLiteral(headless)}; lifecycle = ${psLiteral(LIFECYCLE)} }
foreach ($kind in @($map.Keys)) {
  $parsed = [Management.Automation.Language.Parser]::ParseFile([string]$map[$kind], [ref]$null, [ref]$null)
  if ($null -ne $parsed.ParamBlock) { throw ('MAPPED_FILE_HAS_PARAM_BLOCK:' + $kind) }
}
$seen = New-Object Collections.Generic.List[string]
$refused = New-Object Collections.Generic.List[string]
foreach ($f in @($bootAst.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] }, $true))) {
  foreach ($c in @($f.Body.FindAll({ param($n) $n -is [Management.Automation.Language.CommandAst] -and $n.InvocationOperator -eq 'Dot' }, $true))) {
    $target = if ($c.CommandElements.Count -gt 1 -and $c.CommandElements[0].Extent.Text -ceq '.') { $c.CommandElements[1] } else { $c.CommandElements[0] }
    $text = $target.Extent.Text
    $kind = ''
    if ($text -clike '(Get-FleetEntryFunctions *') { $kind = 'entry' }
    elseif ($text -ceq '$helper') { $kind = 'companion' }
    elseif ($text -ceq '$lifecycle') { $kind = 'lifecycle' }
    elseif ($text -clike '(Join-Path $residentTree *') {
      if ($text -cmatch 'package-lifecycle\.ps1') { $kind = 'lifecycle' } elseif ($text -cmatch 'companion-headless\.ps1') { $kind = 'companion' }
    }
    if ($kind) { $seen.Add($f.Name + ':' + $kind) } else { $refused.Add($f.Name + ':' + $text + ':' + $target.Extent.StartLineNumber) }
  }
}
[ordered]@{ seen = @($seen); refused = @($refused) } | ConvertTo-Json -Compress
`);
  assert.deepEqual(result.refused, [], JSON.stringify(result));
  const entries = result.seen.filter(name => name.endsWith(':entry'));
  assert.equal(entries.length, 4, JSON.stringify(result));
  assert.deepEqual(result.seen.filter(name => name.endsWith(':companion')).sort(), ['Invoke-FleetDebugCompanionSwitch:companion', 'Invoke-Stage:companion']);
  assert.deepEqual(result.seen.filter(name => name.endsWith(':lifecycle')).sort(), ['Invoke-Bootstrap:lifecycle', 'Invoke-Stage:lifecycle']);
});

// 12-07 的安装记录只剩 STAGE_CHILD_FAILED：powershell.exe -File 的绑定错误是 "first-install-host.ps1 : Missing an argument for
// parameter 'ExpectedOperatorSid'. …"，首行不是 ".ps1:行号"，1277 行的位置正则抓不到；类型 ParentContainsErrorRecordException
// 又不在 Add-StageChildFailure 的允许表里。子进程的 FullyQualifiedErrorId（白名单内）和与我们传入的 -Name 完全相同的参数名
// 要进记录，stderr 原文仍然不留。
test('绑定失败的子进程把 FullyQualifiedErrorId 与参数名写进安装记录', { skip }, t => {
  const root = tempDir(t, 'stage-binding-');
  const child = path.join(root, 'first-install-host.ps1');
  fs.writeFileSync(child, `param([switch]$VerifyInstalledEntry, [string]$ExpectedOperatorSid, [string]$ExpectedEntrySha256)
'{"status":"FIRST_INSTALL_HOST_READY"}'
`);
  const out = path.join(root, 'stage.jsonl');
  const result = ps(`${PRELUDE}
${load(BOOTSTRAP, ['Get-Key', 'Get-LastJsonLine', 'Get-StageChildCode', 'Add-ResultLine', 'ConvertTo-JsonLine', 'ConvertTo-PlainData',
    'Protect-FleetDebugText', 'Set-FleetChildEnvironment', 'ConvertTo-FleetCommandLine', 'Invoke-StageChild', 'Add-StageChildFailure'])}
$DebugBase = $null
$run = Invoke-StageChild ${psLiteral(POWERSHELL)} @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ${psLiteral(child)}, '-ExpectedOperatorSid') 20
$code = Add-StageChildFailure $run 'first-install-host.ps1' ${psLiteral(out)}
$note = (New-Object Web.Script.Serialization.JavaScriptSerializer).DeserializeObject([IO.File]::ReadAllText(${psLiteral(out)}))
[ordered]@{ code = $code; runErrorId = (Get-Key $run 'stderrErrorId'); runParameter = (Get-Key $run 'stderrParameter')
  noteErrorId = (Get-Key $note 'errorId'); noteParameter = (Get-Key $note 'parameter')
  text = [IO.File]::ReadAllText(${psLiteral(out)}) } | ConvertTo-Json -Compress
`);
  const note = JSON.parse(result.text);
  assert.deepEqual({ code: result.code, runErrorId: result.runErrorId, runParameter: result.runParameter,
    noteErrorId: result.noteErrorId, noteParameter: result.noteParameter, noteStderr: note.stderr,
    keepsRawText: /Missing an argument/.test(result.text) },
  { code: 'STAGE_CHILD_FAILED', runErrorId: 'MissingArgument', runParameter: 'ExpectedOperatorSid',
    noteErrorId: 'MissingArgument', noteParameter: 'ExpectedOperatorSid', noteStderr: null, keepsRawText: false },
  JSON.stringify(result));
});

// 静态守卫：bootstrap.ps1 里每个 Assert-Fleet* / Test-Fleet* 函数都必须还有调用方。4b11f3eb3 删调用方时
// 漏删了只被它调用的 Assert-FleetUpgradeQuiescent，留下 20 行死代码；这条守卫防止再出现同类孤儿。
test('bootstrap.ps1 没有无调用方的 Assert-Fleet* / Test-Fleet* 函数', () => {
  const fleetDir = path.dirname(BOOTSTRAP);
  const source = fs.readFileSync(BOOTSTRAP, 'utf8');
  const names = [...new Set([...source.matchAll(/^\s*function\s+((?:Assert|Test)-Fleet[\w-]*)/gmi)].map(m => m[1]))];
  const corpus = [[BOOTSTRAP, source]];
  for (const entry of fs.readdirSync(fleetDir, { withFileTypes: true })) {
    const file = path.join(fleetDir, entry.name);
    if (entry.isFile() && file !== BOOTSTRAP && path.extname(entry.name).toLowerCase() === '.ps1') {
      corpus.push([file, fs.readFileSync(file, 'utf8')]);
    }
  }
  const counts = new Map();
  const orphans = [];
  for (const name of names) {
    const pattern = new RegExp(`\\b${name}\\b`, 'gi');
    let total = 0;
    for (const [, text] of corpus) total += [...text.matchAll(pattern)].length;
    counts.set(name, total);
    if (total <= 1) orphans.push(name);
  }
  assert.deepEqual(orphans, [], `无调用方的函数（只出现定义那一次）：${orphans.join(', ')}；计数=${JSON.stringify([...counts])}`);
});
