# Only external observations are supplied by the fixture. The packaged
# bootstrap, PowerShell host, install.mjs and fingerprint tool execute here.
param([string]$Inputs, [switch]$HostChild, [string]$PreservedConnectionFile, [string]$PreservedCarrierDirectory,
  [string]$PreservedNodeExe, [switch]$CheckPreservedConnection)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Web.Extensions
$f = (New-Object Web.Script.Serialization.JavaScriptSerializer).DeserializeObject([IO.File]::ReadAllText($Inputs))
$root = $f.root
$workingSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$operator = 'S-1-5-21-11-22-33-1001'
$controllerSidFixture = 'S-1-5-21-11-22-33-1002'
$binding = '71000000-0000-4000-8000-000000000001'
$nodeId = '71000000-0000-4000-8000-000000000002'
$kitPath = Join-Path $f.assets ($f.tag + '.first-install-kit.json')
$manifestFile = Join-Path $f.assets ($f.tag + '.prereq-manifest.json')
$product = Join-Path $root 'ci'
$controlRoot = Join-Path $root 'control'
$journal = Join-Path $root 'journal'
$lifecycle = Join-Path $f.resident 'rollout\fleet\package-lifecycle.ps1'
$ciTokenPath = Join-Path $product 'secrets\ci-admission.token'
$appKeyPath = Join-Path $controlRoot 'trusted\controller-checks-app.pem'
$tool = Join-Path $f.resident 'tools\secret-fingerprint.mjs'
$fixtureTree = Join-Path $root 'ports'
$fixtureResident = Join-Path $fixtureTree 'work\independent-ci-resident-v1'
$profile = Join-Path $root 'profile'
function Require($condition, [string]$message) { if (-not $condition) { throw $message } }
function Put([string]$file, [string]$content) {
  [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($file))
  [IO.File]::WriteAllText($file, $content)
}
function Protect-Fixture([string]$path, [bool]$directory) {
  $sddl = if ($directory) { "D:P(A;OICI;FA;;;$workingSid)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)" }
    else { "D:P(A;;FA;;;$workingSid)(A;;FA;;;SY)(A;;FA;;;BA)" }
  $item = Get-Item -LiteralPath $path
  $acl = $item.GetAccessControl()
  $acl.SetSecurityDescriptorSddlForm($sddl, [Security.AccessControl.AccessControlSections]::Access)
  $item.SetAccessControl($acl)
  Require ($item.GetAccessControl().AreAccessRulesProtected) 'FIXTURE_NTFS_DACL_NOT_PROTECTED'
}

if ($HostChild) {
  $protectedKit = Join-Path $root ('e\assets\' + [IO.Path]::GetFileName($kitPath))
  $protectedManifest = Join-Path $root ('e\' + [IO.Path]::GetFileName($manifestFile))
  $params = @{Tree=$fixtureTree; PrereqDirectory=$f.prereq; PrereqManifest=$protectedManifest; PrereqManifestSha256=$f.manifestSha
    Kit=$protectedKit; KitSha256=$f.pins.kitSha256; ToolchainNodeSha256=$f.pins.toolchainNodeSha256
    RegistrarSha256=$f.pins.registrarSha256; ExpectedOperatorSid=$operator; PreservedNodeExe=$PreservedNodeExe
    PreservedConnectionFile=$PreservedConnectionFile; PreservedCarrierDirectory=$PreservedCarrierDirectory; CheckPreservedConnection=$CheckPreservedConnection}
  . (Join-Path $f.resident 'windows\first-install-host.ps1') @params
  $SecretTargets = [ordered]@{appKey=$appKeyPath; ciToken=$ciTokenPath}
  function Get-HostElevatedOperator { $operator }
  function Get-LocalUser([string]$Name, $ErrorAction) {
    @{ Name=$Name; Enabled=$true; SID=@{ Value= $(if ($Name -ceq 'whimwren-control') { $controllerSidFixture } else { $workingSid }) } }
  }
  function Get-LocalGroupMember([string]$SID) { }
  function Get-NodeKeyObservation { @{ tpm=$true; identity=@{origin='tpm';valid=$true}; encryption=@{origin='tpm';valid=$true} } }
  function Get-ExecutionPolicy([switch]$List) {
    foreach ($scope in @('MachinePolicy','UserPolicy','Process','CurrentUser','LocalMachine')) {
      [pscustomobject]@{Scope=$scope; ExecutionPolicy='Undefined'}
    }
  }
  function Get-Acl([string]$LiteralPath, $ErrorAction) {
    $actual = Microsoft.PowerShell.Security\Get-Acl -LiteralPath $LiteralPath
    Require $actual.AreAccessRulesProtected 'FIXTURE_NTFS_DACL_NOT_PROTECTED'
    # An unprivileged fixture cannot assign SYSTEM as owner. Use a real
    # descriptor plus the packaged comparator for the SYSTEM owner case.
    $sddl = Get-SecretFileSddl $controllerSidFixture
    if ($LiteralPath -ceq $ciTokenPath) { $sddl = $sddl -creplace '^O:BA', 'O:SY' }
    @{ Sddl = $sddl }
  }
  function Invoke-CompanionGhLogin($gl, $mode, $more, $profileDir, $sid, $ghExe) {
    Require ($mode -ceq 'Check' -and $more -ccontains '-Offline') 'FIXTURE_COMPANION_NOT_OFFLINE'
    $login = Join-Path $f.resident 'windows\companion-gh-login.ps1'
    $tokens = $null; $errors = $null
    $ast = [Management.Automation.Language.Parser]::ParseFile($login, [ref]$tokens, [ref]$errors)
    Require (-not $errors.Count) 'FIXTURE_COMPANION_PARSE'
    foreach ($name in @('Get-CompanionGhDirs','Get-CompanionGhOfflineState','Get-CompanionGitConfig')) {
      $fn = $ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name}, $false)
      . ([scriptblock]::Create($fn.Extent.Text))
    }
    $assignment = $ast.Find({param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -ceq '$GithubTokenRx'}, $false)
    . ([scriptblock]::Create($assignment.Extent.Text))
    function Get-Acl([string]$LiteralPath) { Microsoft.PowerShell.Security\Get-Acl -LiteralPath $LiteralPath }
    $dirs = Get-CompanionGhDirs $profileDir
    Put (Join-Path $dirs.gh 'hosts.yml') ("github.com:" + [char]10 + '    oauth_token: ' + ('gh' + 'p_') + ('x' * 36) + [char]10)
    Put (Join-Path $dirs.home '.gitconfig') (Get-CompanionGitConfig $profileDir $ghExe)
    Protect-Fixture $dirs.base $true
    $state = Get-CompanionGhOfflineState $dirs $sid $profileDir $ghExe
    Require (-not $state.bad.Count) ('FIXTURE_COMPANION_LOGIN:' + ($state.bad -join ','))
    @{ exit=0; status='COMPANION_GH_LOGIN_READY' }
  }
  function Invoke-Native($exe, $arguments, $seconds, $encoding, $shareConsole, $stdin) {
    Require ($exe -ceq $PreservedNodeExe -and $arguments[0] -ceq (Join-Path $fixtureResident 'tools\secret-fingerprint.mjs')) 'FIXTURE_NATIVE_WRITE_OR_PROBE'
    Invoke-NativeChild $exe $arguments $seconds $encoding $shareConsole $stdin
  }
  . $lifecycle
  if ($f.mode -ne 'candidate') {
    $script:CredentialList = Read-CredentialFiles (Join-Path $f.resident 'windows\credential-files.json')
    $null = Read-PreservedConnection $controllerSidFixture
    throw 'FIXTURE_EXPECTED_HISTORICAL_FAILURE'
  }
  Require $CheckPreservedConnection 'FIXTURE_P1_READ_ONLY_SWITCH_REQUIRED'
  Invoke-HostPreparation
  exit 0
}

. (Join-Path $f.assets ($f.tag + '.bootstrap.ps1'))
. $lifecycle
$FleetResources.ciRoot = $product
$FleetResources.controlRoot = $controlRoot
$FleetResources.journalRoot = $journal
$protectedDir = Join-Path $root 'e'
$stageOut = Join-Path $root 'stage.jsonl'
$script:From = $f.assets
$script:Work = $root
$AcceptanceFile = Join-Path $f.assets ($f.tag + '.acceptance.json')
$AcceptanceSha256 = Sha256File $AcceptanceFile
$FirstInstallSums = Join-Path $f.assets ($f.tag + '.first-install.SHA256SUMS')
$FirstInstallSumsSha256 = Sha256File $FirstInstallSums
$Kit = $kitPath
$KitSha256 = $f.pins.kitSha256
$PrereqManifest = $manifestFile
$PrereqManifestSha256 = $f.manifestSha
$PrereqDirectory = $f.prereq
$ExpectedOperatorSid = $operator
$ArchiveSha256 = $f.pins.archiveSha256
$Tar = $f.archive
foreach ($file in @($From,$Kit,$PrereqManifest,$AcceptanceFile,$Tar)) { Require (Test-SafePath $file) 'FIXTURE_BOOTSTRAP_PATH_REFUSED' }
$names = @(Get-ChildItem -LiteralPath $f.assets -File | ForEach-Object Name)
$version = Get-ReleaseVersion $names
$sums = Read-Sha256Sums ([IO.File]::ReadAllText((Join-Path $f.assets 'SHA256SUMS')))
$first = Read-Sha256Sums ([IO.File]::ReadAllText($FirstInstallSums))
Require (-not (Test-AssetSet $names $sums $first $version $true @()).Count) 'FIXTURE_BOOTSTRAP_ASSET_SET_REFUSED'
foreach ($set in @($sums,$first)) {
  foreach ($name in $set.Keys) { Require ((Sha256File (Join-Path $f.assets $name)) -ceq $set[$name]) ('FIXTURE_ASSET_SHA:' + $name) }
}
$manifest = (New-Object Web.Script.Serialization.JavaScriptSerializer).DeserializeObject([IO.File]::ReadAllText($manifestFile))
Require (-not (Test-PrereqManifest $manifest (Get-NeededPrereqs $true) $true).Count) 'FIXTURE_PREREQ_MANIFEST_REFUSED'
$node = @($manifest.items | Where-Object { $_['name'] -ceq 'node' })[0]
$sourceZip = Join-Path $f.prereq $node.fileName
Require ((Sha256File $sourceZip) -ceq $node.sha256 -and (Get-Item -LiteralPath $sourceZip).Length -eq $node.bytes) 'FIXTURE_PREREQ_ZIP_CHANGED'
$zipCache = Join-Path $root 'z'
$nodes = @(Get-ChildItem -LiteralPath (Expand-Cached $sourceZip 'node' $node.sha256 $node.maxEntryPathLength $zipCache) -Recurse -File -Filter node.exe)
Require ($nodes.Count -eq 1) 'FIXTURE_WINDOWS_RUNTIME_NOT_ONCE'
$ControllerNode = $nodes[0].FullName
function Get-FleetInventory { @{ complete=$true; residue=@('directory:resident'); wsl=@() } }
$mode = Get-FleetLifecycleMode 'Install' (Get-FleetInventory) $null
Require ($mode -ceq 'InspectUpgrade') 'FIXTURE_REINSTALL_ROUTE'
if ($f.mode -ceq 'candidate') {
  Require ((Get-BootstrapUpgradeRoute @{last=@{status='FLEET_NODE_UPGRADE_NEEDS_REINSTALL'};exit=0}) -ceq 'Reinstall') 'FIXTURE_UPGRADE_FALLBACK'
}
$entry = Join-Path $f.resident 'rollout\fleet\install.mjs'
$run = Invoke-StageChild $ControllerNode @($entry,'first-install-check','--artifact',$Tar,'--artifact-sha',$ArchiveSha256,'--acceptance',$AcceptanceFile,'--from',$f.assets) 0 $stageOut @{}
Require ($run.exit -eq 0 -and -not (Test-FirstInstallCheck $run.last $ArchiveSha256 $KitSha256 (Sha256File $ControllerNode)).Count) 'FIXTURE_FIRST_INSTALL_CHECK'
Require ($null -eq (Test-StageOperator $operator $ExpectedOperatorSid)) 'FIXTURE_OPERATOR_CHANGED'
$nativePins = $run.last
[void][IO.Directory]::CreateDirectory($protectedDir)
Protect-Fixture $protectedDir $true
$protected = Get-ProtectedInstallInputs $protectedDir
$copy = Copy-ToWork $Tar $protectedDir $ArchiveSha256
$pinRefusals = @()
if ($f.mode -ceq 'candidate') {
  $null = Confirm-ProtectedInstallInputs $protected $entry $copy $ArchiveSha256 $KitSha256 $nativePins.toolchainNodeSha256 $nativePins.registrarSha256 $stageOut
  foreach ($field in @('toolchainNodeSha256','registrarSha256')) {
    $linux = $nativePins.toolchainNodeSha256; $registrar = $nativePins.registrarSha256
    if ($field -ceq 'toolchainNodeSha256') { $linux = $nativePins.registrarSha256 }
    else { $registrar = $nativePins.controllerNodeSha256 }
    $refusal = try { $null = Confirm-ProtectedInstallInputs $protected $entry $copy $ArchiveSha256 $KitSha256 $linux $registrar $stageOut; 'ACCEPTED' }
      catch { $_.Exception.Message }
    Require ($refusal -ceq ('PROTECTED_INSTALL_PIN_CHANGED:' + $field)) ('FIXTURE_BAD_PIN:' + $refusal)
    $pinRefusals += $refusal
  }
}
$js = New-Object Web.Script.Serialization.JavaScriptSerializer -Property @{ MaxJsonLength = [int]::MaxValue }
$record = $js.DeserializeObject([IO.File]::ReadAllText($kitPath)).record
$installed = @{}
foreach ($key in @('scope','supabaseUrl','publishableKey')) { $installed[$key] = $record[$key] }
$installed.appKeyId = 104
$installed.ciPrincipalBindingId = $binding
$installed.ciPrincipalQualificationRef = '71000000-0000-4000-8000-000000000003'
$installed.ciPrincipalRoleRef = '71000000-0000-4000-8000-000000000004'
Put $ciTokenPath ('whimwren_' + 'bnd_' + 'FixtureAdmissionToken')
Protect-Fixture $ciTokenPath $false
Put $appKeyPath ([IO.File]::ReadAllText($f.keyFile))
Protect-Fixture $appKeyPath $false
Put (Join-Path $product 'resident\secrets\resident-upgrade.token') ('whimwren_' + 'bnd_' + 'FixtureUpgradeToken')
$installed.ciTokenPinSha256 = Get-FleetCarrierFingerprint $ControllerNode $tool 'ci-token' $ciTokenPath
$installed.appPublicKeySha256Base64 = $f.appFingerprint
Put (Join-Path $product 'resident\record\installation.json') ($installed | ConvertTo-Json -Compress)

$shim = @(". '$lifecycle'", ('$FleetResources.ciRoot = ' + "'$product'"), ('$FleetResources.controlRoot = ' + "'$controlRoot'"),
  ('$FleetResources.journalRoot = ' + "'$journal'"), "function Get-FleetProfileDirectory { '$profile' }") -join [Environment]::NewLine
Put (Join-Path $fixtureResident 'rollout\fleet\package-lifecycle.ps1') $shim
foreach ($rel in @('tools\secret-fingerprint.mjs','windows\CompanionTaskRegistrar.cs')) {
  $target = Join-Path $fixtureResident $rel
  [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target))
  [IO.File]::Copy((Join-Path $f.resident $rel), $target)
}
$script:cleanup = 0
$script:rpc = 0
function Get-LocalUser([string]$Name, $ErrorAction) { @{SID=@{Value=$controllerSidFixture}} }
$hostFixture = @{ feature='Enabled'; foreignService=$false }
function Get-FleetServices {
  if ($hostFixture.foreignService) { @{Name='WhimwrenCIResident'; PathName=(Join-Path $root 'foreign.exe')} }
}
function Get-FleetFirewallRules { }
function Get-WindowsOptionalFeature([switch]$Online, [string]$FeatureName, $ErrorAction) { @{State=$hostFixture.feature} }
function Start-Process { throw 'FIXTURE_REAL_START_PROCESS_FORBIDDEN' }
function Stop-FleetWindowsWriters { $script:cleanup++; throw 'FIXTURE_REAL_CLEANUP_FORBIDDEN' }
function Assert-FleetJournalRoot([string]$path) {
  Assert-FleetLocalPath $path
  [void][IO.Directory]::CreateDirectory($path)
  Protect-Fixture $path $true
}
function Get-Acl([string]$LiteralPath, $ErrorAction) {
  Require ($LiteralPath -ceq $ciTokenPath) 'FIXTURE_ACL_OUTSIDE_CARRIER'
  Require ((Microsoft.PowerShell.Security\Get-Acl -LiteralPath $LiteralPath).AreAccessRulesProtected) 'FIXTURE_NTFS_DACL_NOT_PROTECTED'
  $security = [Security.AccessControl.FileSecurity]::new()
  $security.SetSecurityDescriptorSddlForm("O:SYG:SYD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FR;;;$controllerSidFixture)")
  $security
}
# d81efffe C8: the preflight now collects every refusal, so the inherited-ACE check reads the CI root ACL on every round;
# this fixture checks the preserved connection only and its CI root holds no resident rule.
function Get-FleetResidentRootAceRules {}
function Invoke-FleetNodeRpc($Connection, $Rpc, $InputData) {
  Require ($Rpc -ceq 'whimwren_ci_connection_self_v1') 'FIXTURE_LIVE_RPC_FORBIDDEN'
  @{status='ok'; contract='whimwren.ci.connection-self/1'; binding_id=$binding; node=@{node_id=$nodeId; binding_generation=3}}
}
$context = New-FleetContext $protected.acceptance $ArchiveSha256 $operator 'Install'
$context.ownerUac = $true
$context.nodeConnection = Connect-FleetMaintenance $record $null $protected.node $tool
$context.bindingId = $context.nodeConnection.bindingId
$context.bindingGeneration = $context.nodeConnection.generation
$context.operationId = '123456789012345678901234567890ab'
$context.mode = 'Reinstall'
$progressFile = Join-Path $journal 'operation.json'
Assert-FleetJournalRoot $journal
$progress = New-FleetProgress $context 'Reinstall'
$progress.operationId = $context.operationId
Write-FleetProgress $progressFile $progress
$progressBack = Read-FleetProgress $progressFile $context
Require ($progressBack.operationId -ceq $context.operationId -and
  (Get-FleetLifecycleMode 'Install' (Get-FleetInventory) $progressBack) -ceq 'Resume') 'FIXTURE_JOURNAL_CHANGED'
$sendStatus = {
  param($body)
  Require ($body.command -ceq 'status') 'FIXTURE_REAL_DELIST_FORBIDDEN'
  @{status='ok'; node_id=$nodeId; binding_generation=3; grant_id=$context.grantId; has_other_healthy=$true; state='available'; install_ready=$false}
}
$preview = Invoke-FleetMaintenance 'preview' $context -Send $sendStatus
Require $preview.ok 'FIXTURE_PREVIEW_REFUSED'
Assert-FleetPreview $preview $context
$hostArgs = @('-File',$PSCommandPath,'-Inputs',$Inputs,'-HostChild')
if ($f.mode -ne 'candidate') {
  # The historical script's elevation probe was inline. Invoke its packaged
  # Read-PreservedConnection unchanged with the usual check-only projection.
  $carry = Get-FleetCarryDirectory $context
  Assert-FleetJournalRoot $carry
  [IO.File]::Copy((Join-Path $product 'resident\secrets\resident-upgrade.token'), (Join-Path $carry 'resident-upgrade.token'))
  $link = @{nodeRecord=$installed; upgradeToken=@{fingerprint=(Get-FleetCarrierFingerprint $ControllerNode $tool 'ci-token' (Join-Path $carry 'resident-upgrade.token'))}}
  $projection = Join-Path $root 'connection.json'
  Put $projection ($link | ConvertTo-Json -Depth 4 -Compress)
  $historical = Invoke-StageChild $PowerShellExe (@('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass') + $hostArgs + @('-PreservedConnectionFile',$projection,'-PreservedCarrierDirectory',$carry,
    '-PreservedNodeExe',$protected.node,'-CheckPreservedConnection')) 0 $stageOut @{}
  $position = [regex]::Match([string]$historical.stderr, 'first-install-host\.ps1:\d+').Value
  $code = [regex]::Match([string]$historical.stderr, 'FLEET_[A-Z0-9_]+(?::(?:ciToken|appKey))?').Value
  [ordered]@{status='HISTORICAL_REPLAY'; firstInstall=$run.last.status; code=$code; position=$position; exit=$historical.exit; cleanup=$script:cleanup} |
    ConvertTo-Json -Compress
  exit 0
}

$ProtectedToolCache = Join-Path $root 't'
Add-ProtectedInstallTools $protected $protectedDir
Require ([IO.Directory]::Exists($protected.runner)) 'FIXTURE_PROTECTED_RUNNER_MISSING'
# Reopen the historical target's durable cursor with the new package.
$prior = $context.Clone()
foreach ($name in @('archiveSha256','acceptanceSha256','grantId')) { $prior[$name] = $f.previous[$name] }
$priorProgress = New-FleetProgress $prior 'Reinstall'
$priorProgress.operationId = $context.operationId
$priorProgress.step = 'cleanup'
$priorProgress.drainReceiptId = '71000000-0000-4000-8000-000000000023'
$priorProgress.previewReceipt = $prior.grantId + '.' + $prior.acceptanceSha256
Write-FleetProgress $progressFile $priorProgress
$null = Save-FleetConnectionCarriers $context
$rebound = Read-FleetProgress $progressFile $context -RetargetReinstall
Require ($rebound.operationId -ceq $context.operationId -and $rebound.step -ceq 'intent' -and
  $rebound.archiveSha256 -ceq $context.archiveSha256 -and $rebound.acceptanceSha256 -ceq $context.acceptanceSha256 -and
  -not (Get-Key $rebound 'drainReceiptId') -and ((Get-FleetProgressMaintenanceId $rebound) -cne (Get-FleetProgressMaintenanceId $priorProgress))) 'FIXTURE_RETARGET_REFUSED'
Write-FleetProgress $progressFile $rebound
Confirm-FleetStagePreview $preview $context $preview.previewReceipt $false $null
$consentRefusals = [ordered]@{}
foreach ($case in @('late-zero','unknown','mismatch')) {
  $noPeers = New-FleetMaintenancePreview $context $false
  $supplied = if ($case -ceq 'mismatch') { 'old-preview' } elseif ($case -ceq 'unknown') { '' } else { $preview.previewReceipt }
  $code = try { Confirm-FleetStagePreview $noPeers $context $supplied ($case -ceq 'mismatch') $null; 'ACCEPTED' } catch { $_.Exception.Message }
  $expected = if ($case -ceq 'mismatch') { 'FLEET_MAINTENANCE_PREVIEW_REFUSED' } else { 'FLEET_MAINTENANCE_NEEDS_SOLE_NODE_CONSENT' }
  Require ($code -ceq $expected) ('FIXTURE_ZERO_NODE:' + $case + ':' + $code)
  $consentRefusals[$case] = $code
}
Add-FleetConnectionPreflight $context $protectedDir $protected $tool $hostArgs $stageOut
$maintenance = ${function:Invoke-FleetMaintenance}
function Invoke-FleetMaintenance([string]$Phase, $Context) {
  Require ($Phase -ceq 'before-remove') 'FIXTURE_MAINTENANCE_PHASE_REFUSED'
  $send = {
    param($body)
    if ($body.command -ceq 'delist') {
      Require ((Read-StageResult $stageOut).last.status -ceq 'PRESERVED_CONNECTION_CARRIERS_VERIFIED') 'FIXTURE_DELIST_BEFORE_P1'
      Require ($body.grant_id -ceq $context.grantId -and $body.grant_id -cne $prior.grantId -and
        $body.operation_id -ceq $rebound.maintenanceOperationId) 'FIXTURE_RETARGET_REUSED_OLD_MAINTENANCE'
      $script:rpc++
    } else { Require ($body.command -ceq 'status') 'FIXTURE_LIVE_MAINTENANCE_FORBIDDEN' }
    @{status='ok'; node_id=$nodeId; binding_generation=3; grant_id=$context.grantId
      has_other_healthy=$true; state=$(if ($script:rpc) {'delisted'} else {'available'}); install_ready=($script:rpc -gt 0)
      operation_id=$(if ($script:rpc) { $Context.maintenanceOperationId }); receipt_id='71000000-0000-4000-8000-000000000006'}
  }
  & $maintenance $Phase $Context -Send $send
}
$mustStop = {
  $null = Invoke-FleetLifecycle $context 'Reinstall' $progressFile { throw 'FIXTURE_REACHED_CLEANUP' } { throw 'FIXTURE_REAL_CLEANUP_FORBIDDEN' }
}
$hostFixture.feature = 'Disabled'
$featureCode = try { & $mustStop; 'ACCEPTED' } catch { $_.Exception.Message }
Require ($featureCode -ceq 'FLEET_WINDOWS_FEATURE_NOT_READY' -and $script:rpc -eq 0) ('FIXTURE_FEATURE:' + $featureCode)
$hostFixture.feature = 'Enabled'
$hostFixture.foreignService = $true
$serviceCode = try { & $mustStop; 'ACCEPTED' } catch { $_.Exception.Message }
Require ($serviceCode -ceq 'FLEET_SERVICE_IMAGE_REFUSED' -and $script:rpc -eq 0) ('FIXTURE_SERVICE:' + $serviceCode)
$hostFixture.foreignService = $false
$installedPath = Join-Path $product 'resident\record\installation.json'
$badFingerprint = $installed.Clone()
$controllerDigest = [byte[]]@(for ($i = 0; $i -lt 64; $i += 2) {
  [Convert]::ToByte($nativePins.controllerNodeSha256.Substring($i,2),16)
})
$badFingerprint.appPublicKeySha256Base64 = [Convert]::ToBase64String($controllerDigest)
Put $installedPath ($badFingerprint | ConvertTo-Json -Compress)
try {
  $fingerprintCode = try { & $mustStop; 'ACCEPTED' } catch { $_.Exception.Message }
  Require ($fingerprintCode -ceq 'FLEET_PRESERVED_CONNECTION_CHECK_FAILED:FLEET_PRESERVED_CARRIER_REFUSED:appKey' -and
    $script:rpc -eq 0) ('FIXTURE_FINGERPRINT:' + $fingerprintCode)
} finally { Put $installedPath ($installed | ConvertTo-Json -Compress) }
$receipt = Join-Path $product 'resident\install\install-receipt.json'
Put $receipt '{"heartbeatToken":{"placed":true}}'
$missing = try {
  $null = Invoke-FleetLifecycle $context 'Reinstall' $progressFile { throw 'FIXTURE_REACHED_CLEANUP_WITH_MISSING_HEARTBEAT' } { throw 'FIXTURE_REAL_CLEANUP_FORBIDDEN' }
  'ACCEPTED'
} catch { $_.Exception.Message }
Require ($missing -ceq 'FLEET_REQUIRED_CONNECTION_CARRIER_MISSING' -and $script:rpc -eq 0) ('FIXTURE_MISSING_HEARTBEAT:' + $missing)
[IO.File]::Delete($receipt)
# A real 262-character NTFS child must survive enumeration and pass the
# cleanup boundary's path validation. Remove it with the same .NET path form.
$long = $product + '\resident-uninstalled-' + ('d' * (262 - $product.Length - '\resident-uninstalled-'.Length))
[void][IO.Directory]::CreateDirectory(('\\?\' + $long))
Require ($long.Length -eq 262 -and @(Get-FleetProductPaths) -contains $long) 'FIXTURE_LONG_NTFS_PATH'
[IO.Directory]::Delete(('\\?\' + $long))
$junction = Join-Path $product 'resident-uninstalled-fixture-junction'
$linkTarget = Join-Path $root 'junction-target'
[void][IO.Directory]::CreateDirectory($linkTarget)
$null = New-Item -ItemType Junction -Path $junction -Target $linkTarget -ErrorAction Stop
try {
  $linkCode = try { $null = @(Get-FleetProductPaths); 'ACCEPTED' } catch { $_.Exception.Message }
  Require ($linkCode -like 'FLEET_RESOURCE_REPARSE_POINT:*' -and $script:rpc -eq 0) ('FIXTURE_REPARSE:' + $linkCode)
} finally { [IO.Directory]::Delete($junction) }
$boundary = try {
  $null = Invoke-FleetLifecycle $context 'Reinstall' $progressFile {
    param($step, $ctx)
    Require ($step -ceq 'cleanup' -and $ctx.maintenance.drained -eq $true) 'FIXTURE_CLEANUP_BOUNDARY_REFUSED'
    throw 'BEFORE_FLEET_CLEANUP'
  } { throw 'FIXTURE_REAL_CLEANUP_FORBIDDEN' }
  'ACCEPTED'
} catch { $_.Exception.Message }
Require ($boundary -ceq 'BEFORE_FLEET_CLEANUP' -and $script:cleanup -eq 0 -and $script:rpc -eq 1) ('FIXTURE_BOUNDARY:' + $boundary)
[ordered]@{status=(Read-StageResult $stageOut).last.status; boundary=$boundary; cleanup=$script:cleanup; simulatedDelist=$script:rpc;
  firstInstall=$run.last.status; protectedPinRefusals=$pinRefusals; zeroPeerRefusals=$consentRefusals; retargetVerified=$true;
  earlierRefusals=@($featureCode,$serviceCode,$fingerprintCode,$missing,$linkCode.Split(':')[0]); manifestSha=$PrereqManifestSha256; firstInstallSumsSha=$FirstInstallSumsSha256; longPath=$long.Length} | ConvertTo-Json -Compress
