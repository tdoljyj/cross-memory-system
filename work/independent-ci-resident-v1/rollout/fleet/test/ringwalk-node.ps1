# 25282558 用例 D 的节点一侧（D:/w/tmp/PLAN-ringwalk-20261210.md §6 D）：DESK 12-10 现场，替身与 test-debug-install.ps1 用例 B 同一组
# （两个库都 1009、伴随配置目录里有一个 .vhdx、什么都没点名）。同一份 package-lifecycle.ps1 跑两遍：节点本地判定
# Invoke-FleetCleanupPreflight（拒绝码）与采集 Get-FleetNodeFacts（探针结果，fleet-facts.mjs 原样收）。输出一行 JSON：
# { verdict: { codes: [...] }, probe: {...} }。Windows PowerShell 5.1 跑（与节点生产同一个外壳）。替身读的值放在脚本作用域：
# Get-FleetNodeFacts 自己有局部 $companionSid、$profile，按动态作用域会盖住同名的外层变量。
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\bootstrap.ps1')
. (Join-Path $PSScriptRoot '..\package-lifecycle.ps1')
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

$script:DeskCompanionSid = 'S-1-5-21-1-2-3-1002'
$script:DeskProfile = 'C:\Users\' + $FleetResources.account
$script:DeskVhdx = $script:DeskProfile + '\AppData\Local\Packages\CanonicalGroupLimited.Ubuntu\LocalState\ext4.vhdx'
function Assert-FleetNoUpgradeInFlight {}
function Get-FleetServices {}
function Get-FleetTasks {}
function Get-FleetFirewallRules {}
function Assert-FleetLocalPath {}
function Get-FleetPathItem {}
function Get-FleetProductPaths { @() }
function Get-FleetResidentRootAceRules {}
function Save-FleetConnectionCarriers {}
function Get-LocalUser { @{ Name = $FleetResources.account; SID = @{ Value = $script:DeskCompanionSid } } }
function Get-FleetProfileDirectory([string]$sid) { if ($sid -ceq $script:DeskCompanionSid) { $script:DeskProfile } else { 'C:\Users\fixture-operator' } }
function Get-FleetWslInventory([string]$sid, [string]$profile) {
  $script:FleetHiveUnloadable[$sid] = @{ sid = $sid; profileDirectory = $profile
    evidence = @{ originalRc = 1009; retryRc = 1009; copyRc = 1009; refusalClass = 'REG_LOAD_APP_KEY_1009' } }
}
function Read-FleetCompanionWslRecord {}
function Read-FleetCompanionProfileRebuildRecord {}
function Get-FleetCompanionAccountFacts { @{ comment = (Get-FleetCompanionPrepareCommentPrefix) + ' fixture'; administrator = $false; local = $true; caller = $false } }
function Get-FleetCompanionProfilePin { '' }
function Test-FleetHiveLoaded { $false }
function Get-FleetProfileVhdxScan { @{ complete = $true; paths = @($script:DeskVhdx) } }
function Test-FleetCompanionGhCarriage { $true }
# Get-FleetNodeFacts 的只读试载：现场伴随库 RegLoadAppKey 给 1009。
function Initialize-FleetHiveLoader {}
function Invoke-FleetRegLoadAppKey([string]$hive, [int]$desired) { @{ rc = 1009; handle = $null } }

$codes = @()
$script:FleetHiveUnloadable = @{}
$context = @{ rebuildCompanionProfile = { throw 'NOT_REACHED' }; checkCompanionGhOffline = { throw 'NOT_REACHED' } }
try { $null = Invoke-FleetCleanupPreflight $context } catch { $codes = @($_.Exception.Data['FleetRefusalCodes'] | Where-Object { $_ }) }
$script:FleetHiveUnloadable = @{}
$probe = Get-FleetNodeFacts
[Console]::Out.Write((ConvertTo-Json -InputObject ([ordered]@{ verdict = [ordered]@{ codes = $codes }; probe = $probe }) -Depth 8 -Compress))
