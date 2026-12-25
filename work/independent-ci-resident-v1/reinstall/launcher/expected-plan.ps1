# r5c (018da927): the post-uninstall view also hides WhimwrenCIUpgrader (plan /8 servicesExist names three services). Never passes
# -UpgradeTokenFile: this is the reviewed no-token plan (the launcher compares the elevated with-token plan to it).
# r5: expected-plan-r4.ps1 plus the two secret targets of the 91288d28 installer (plan /7 `secrets`, Get-SecretsPlan). Read-only.
# Runs the REAL package installer in its default dry-run mode (never -Apply), either as is ('current') or with Test-Path answering
# $false for the resident root and Get-Service returning nothing for the two resident services ('post-uninstall').
# The Owner's non-elevated token cannot see C:\ProgramData\WhimwrenControl\trusted or ...\CluedIndependentCI\secrets (Access denied, which
# the installer's Stop preference turns into a failure), so Test-Path answers for those two targets and their folders from
# -AppKeyTargetExists / -CiTokenTargetExists. The launcher checks, ELEVATED and before the uninstall, that the installer's own answers
# equal these (r5 S1); a wrong guess therefore stops the run before anything changes. Writes only to stdout.
param([Parameter(Mandatory)][ValidateSet('current', 'post-uninstall')][string]$View,
      [Parameter(Mandatory)][string]$PackageRoot,
      [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{64}$')][string]$PackageManifestSha256,
      [Parameter(Mandatory)][ValidateSet('true', 'false')][string]$AppKeyTargetExists,
      [Parameter(Mandatory)][ValidateSet('true', 'false')][string]$CiTokenTargetExists,
      [Parameter(Mandatory)][ValidatePattern('^S-1-5-21-\d+-\d+-\d+-\d+$')][string]$OwnerSid,       # the node profile's
      [Parameter(Mandatory)][ValidatePattern('^S-1-5-21-\d+-\d+-\d+-\d+$')][string]$ControllerSid,
      [ValidatePattern('^S-1-5-21-\d+-\d+-\d+-\d+$')][string]$OperatorSid,   # M5-b (ADR 0023): the Owner when ownerSid is the companion's account
      [ValidateLength(1,2048)][string]$InstalledPackageB64,
      [ValidateLength(1,1024)][string]$CiConnectionPlanB64)
if (-not $OperatorSid) { $OperatorSid = $OwnerSid }
$ErrorActionPreference = 'Stop'
# The installer's JSON can carry the system's own (localized) text, e.g. an access-denied message in carryForwardPreview. Without this,
# Windows PowerShell 5.1 writes a redirected stdout in the console's code page (936 on a Chinese system), which the generator, reading
# UTF-8, cannot decode (DESK 2026-11-12). UTF-8 without a byte order mark, set before anything is written.
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
$root = 'C:\ProgramData\CluedIndependentCI\resident'
# B7-delta1 (task 489152fa): this tool still names the old CI root only ($root, $global:R5Root, the R5Secret keys). Dual acceptance of the
# new root (the installed node under either CI root) is left to delta2; nothing here reads a second root yet.
# B7-4b: the node's brand is read off the resident root, never a switch; the code writes the Whimwren name and the old
# Clued name is derived by NodeName.
function Get-NodeBrand([string]$Path) {
  if ($Path -and ($Path -match 'WhimwrenIndependentCI|whimwren-independent-ci')) { return 'whimwren' }
  return 'clued'
}
function NodeName([string]$Name, [string]$Brand) {
  if ($Brand -eq 'whimwren') { return $Name }
  return $Name.Replace('Whimwren', 'Clued').Replace('whimwren', 'clued').Replace('WHIMWREN', 'CLUED')
}
$global:R5Secret = @{
  'C:\ProgramData\WhimwrenControl\trusted\controller-checks-app.pem' = ($AppKeyTargetExists -ceq 'true')
  'C:\ProgramData\WhimwrenControl\trusted' = $true   # the controller install's folder (node preparation creates it on every node)
  'C:\ProgramData\CluedIndependentCI\secrets\ci-admission.token' = ($CiTokenTargetExists -ceq 'true')
  'C:\ProgramData\CluedIndependentCI\secrets' = ($CiTokenTargetExists -ceq 'true')
}
$global:R5Root = $root; $global:R5PostUninstall = ($View -ceq 'post-uninstall')
function global:Test-Path {
  [CmdletBinding()] param([Parameter(Position = 0)][string[]]$Path, [string[]]$LiteralPath, [string]$PathType)
  $p = @(@($LiteralPath) + @($Path) | Where-Object { $_ })[0]
  foreach ($k in @($global:R5Secret.Keys)) { if ($p -and [string]::Equals($p, $k, [StringComparison]::OrdinalIgnoreCase)) { return $global:R5Secret[$k] } }
  if ($global:R5PostUninstall -and $p -and ([string]::Equals($p, $global:R5Root, [StringComparison]::OrdinalIgnoreCase) -or $p.StartsWith($global:R5Root + '\', [StringComparison]::OrdinalIgnoreCase))) { return $false }
  $a = @{}; if ($LiteralPath) { $a.LiteralPath = $LiteralPath } else { $a.Path = $Path }; if ($PathType) { $a.PathType = $PathType }
  Microsoft.PowerShell.Management\Test-Path @a
}
if ($View -ceq 'post-uninstall') {
  function global:Get-Service {
    [CmdletBinding()] param([Parameter(Position = 0)][string[]]$Name)
    # B7-4b: the three resident services of either brand are hidden after an uninstall; the code writes the Whimwren
    # spelling and the old Clued one is derived by nodeName.
    $hidden = @(foreach ($n in @('WhimwrenCIResident', 'WhimwrenCISwapBroker', 'WhimwrenCIUpgrader')) { NodeName $n 'whimwren'; NodeName $n 'clued' })
    @($Name | Where-Object { $hidden -notcontains $_ } | ForEach-Object { Microsoft.PowerShell.Management\Get-Service -Name $_ -ErrorAction SilentlyContinue })
  }
}
$extra = @{}
if ($InstalledPackageB64) { $extra.InstalledPackageB64 = $InstalledPackageB64 }
if ($CiConnectionPlanB64) {
  if ($View -cne 'post-uninstall' -or $CiTokenTargetExists -cne 'true') { throw 'FLEET_CI_CONNECTION_PLAN_REFUSED' }
  $extra.CiConnectionPlanB64 = $CiConnectionPlanB64
}
& (Join-Path $PackageRoot 'resident\windows\install-resident.ps1') -PackageRoot $PackageRoot -ExpectedPackageManifestSha256 $PackageManifestSha256 -OwnerSid $OwnerSid -ControllerSid $ControllerSid -OperatorSid $OperatorSid -StartAfterInstall @extra
