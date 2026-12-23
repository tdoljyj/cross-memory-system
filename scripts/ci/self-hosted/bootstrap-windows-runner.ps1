#requires -Version 5.1

param(
    [Parameter(Mandatory = $false)]
    [ValidateSet('home', 'company', 'other')]
    [string]$Site = 'home',

    [Parameter(Mandatory = $false)]
    [string]$RunnerName,

    [Parameter(Mandatory = $false)]
    [string]$RepositoryUrl = 'https://github.com/tdoljyj/cross-memory-system',

    [Parameter(Mandatory = $false)]
    [string]$Root = 'C:\whimwren-ci',

    # Where a runner registered before the Whimwren rename lives (runner-<suffix> below it). With -ReplaceExisting the
    # old-named runner of the same slot (clued-ci-<suffix>) is retired there before the new name is registered.
    [Parameter(Mandatory = $false)]
    [string]$LegacyRoot = 'C:\clued-ci',

    # Service mode only: the dedicated local account the service runs as (for example .\whimwren-runner). Its password
    # is read once from a masked prompt and handed to config.cmd; it is never printed or stored by this script.
    [Parameter(Mandatory = $false)]
    [string]$WindowsLogonAccount,

    [Parameter(Mandatory = $false)]
    [string]$RunnerVersion = '2.337.0',

    [Parameter(Mandatory = $false)]
    [ValidatePattern('^[a-fA-F0-9]{64}$')]
    [string]$RunnerSha256 = '1150692afa94e71f872017e254ea55b6eece1eece3fe7e3a6d4c93d0a1b85cfc',

    [switch]$RunAsService,
    [switch]$ReplaceExisting,
    [switch]$PrintLabels
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Get-OptionalProperty {
    param($InputObject, [string]$Name)
    if ($null -eq $InputObject) { return $null }
    $property = $InputObject.PSObject.Properties[$Name]
    if ($null -eq $property) { return $null }
    return $property.Value
}

function Get-ListProperty {
    param($InputObject, [string]$Name)
    $value = Get-OptionalProperty -InputObject $InputObject -Name $Name
    if ($null -eq $value) { return @() }
    return @($value)
}

# Labels for a runner name, from node-profiles.json only: the same rule as
# scripts/ci/runner-jit/worker.ts slotTable (required_custom_labels without the
# OS label, capabilities, site-<site>, route label; deduplicated in that order).
function Get-RunnerLabels {
    param([string]$ProfilesPath, [string]$Name)
    if (-not (Test-Path -LiteralPath $ProfilesPath)) {
        throw "node-profiles.json not found at $ProfilesPath"
    }
    $data = Get-Content -LiteralPath $ProfilesPath -Raw | ConvertFrom-Json
    $foundHost = $null
    $foundRunner = $null
    foreach ($hostEntry in @(Get-ListProperty -InputObject $data -Name 'hosts')) {
        if ($null -eq $hostEntry) { continue }
        $entries = @()
        $entries += @(Get-OptionalProperty -InputObject $hostEntry -Name 'windows_runner')
        $entries += @(Get-OptionalProperty -InputObject $hostEntry -Name 'linux_runner')
        $entries += @(Get-ListProperty -InputObject $hostEntry -Name 'additional_linux_runners')
        foreach ($runner in $entries) {
            if ($null -eq $runner) { continue }
            $runnerName = [string](Get-OptionalProperty -InputObject $runner -Name 'name')
            if ($runnerName -cne $Name) { continue }
            $state = [string](Get-OptionalProperty -InputObject $runner -Name 'state')
            if (-not $state) { $state = [string](Get-OptionalProperty -InputObject $hostEntry -Name 'state') }
            if ($state -eq 'retired') { continue }
            $foundHost = $hostEntry
            $foundRunner = $runner
        }
    }
    if ($null -eq $foundRunner) {
        throw "Runner $Name is not an active entry of $ProfilesPath."
    }
    $profileName = [string](Get-OptionalProperty -InputObject $foundRunner -Name 'profile')
    if (-not $profileName) {
        throw "Runner $Name has no profile in $ProfilesPath."
    }
    $allProfiles = Get-OptionalProperty -InputObject $data -Name 'runner_profiles'
    $profile = Get-OptionalProperty -InputObject $allProfiles -Name $profileName
    if ($null -eq $profile) {
        throw "Unknown runner profile $profileName for runner $Name."
    }
    $osName = [string](Get-OptionalProperty -InputObject $profile -Name 'os')
    $labels = New-Object System.Collections.Generic.List[string]
    foreach ($label in @(Get-ListProperty -InputObject $profile -Name 'required_custom_labels')) {
        $text = [string]$label
        if ($text -eq $osName) { continue }
        if (-not $labels.Contains($text)) { $labels.Add($text) }
    }
    foreach ($label in @(Get-ListProperty -InputObject $foundRunner -Name 'capabilities')) {
        $text = [string]$label
        if (-not $labels.Contains($text)) { $labels.Add($text) }
    }
    $site = [string](Get-OptionalProperty -InputObject $foundHost -Name 'site')
    if ($site) {
        $siteLabel = "site-$site"
        if (-not $labels.Contains($siteLabel)) { $labels.Add($siteLabel) }
    }
    $route = Get-OptionalProperty -InputObject $foundRunner -Name 'route_label'
    if ($route -is [string] -and $route.Length -gt 0 -and -not $labels.Contains($route)) {
        $labels.Add($route)
    }
    return ($labels -join ',')
}

function Assert-Admin {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

if (-not $RunnerName) {
    $RunnerName = "whimwren-ci-$Site-win-01"
}

# The slot suffix (company-win-01) of a runner name, under the Whimwren prefix or the one it had before the rename.
function Get-RunnerSuffix {
    param([string]$Name)
    foreach ($prefix in 'whimwren-ci-', 'clued-ci-') {
        if ($Name.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) { return $Name.Substring($prefix.Length) }
    }
    return $Name
}

$profilesPath = Join-Path $PSScriptRoot 'node-profiles.json'
$labels = Get-RunnerLabels -ProfilesPath $profilesPath -Name $RunnerName

if ($PrintLabels) {
    Write-Output $labels
    exit 0
}

if ($RunAsService -and -not (Assert-Admin)) {
    throw 'RunAsService requires an elevated PowerShell session. Re-run as Administrator or omit -RunAsService.'
}
if ($WindowsLogonAccount -and -not $RunAsService) {
    throw 'WindowsLogonAccount applies to -RunAsService only.'
}

Write-Host 'Whimwren self-hosted runner bootstrap'
Write-Host "Runner: $RunnerName"
Write-Host "Site:   $Site"
Write-Host "Repo:   $RepositoryUrl"

$gitCommand = Get-Command git -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $gitCommand) {
    throw 'Git for Windows must already be installed and on PATH.'
}

$gitConfigScope = if ($RunAsService) { '--system' } else { '--global' }
& git config $gitConfigScope core.longpaths true
if ($LASTEXITCODE -ne 0) {
    throw "Unable to enable Git long-path support with git config $gitConfigScope core.longpaths true."
}
$gitLongPaths = (& git config $gitConfigScope --get core.longpaths 2>&1 | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or $gitLongPaths -ne 'true') {
    throw "Git long-path support verification failed for scope $gitConfigScope. Found: $gitLongPaths"
}
Write-Host "Git capability OK: core.longpaths=true ($gitConfigScope)"

$pythonVersion = (& python --version 2>&1 | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or $pythonVersion -notmatch '^Python 3\.12\.') {
    throw "Python 3.12 must already be installed and on PATH. Found: $pythonVersion"
}

$pythonExe = (& python -c "import sys; print(sys.executable)" 2>&1 | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($pythonExe) -or -not (Test-Path $pythonExe)) {
    throw "Unable to resolve the verified Python 3.12 executable. Found: $pythonExe"
}

$resolvedPythonVersion = (& $pythonExe --version 2>&1 | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or $resolvedPythonVersion -notmatch '^Python 3\.12\.') {
    throw "Resolved Python executable is not Python 3.12: $pythonExe ($resolvedPythonVersion)"
}

Write-Host "Python capability OK: $resolvedPythonVersion"
Write-Host "Pinned runner Python executable: $pythonExe"

$tools = Join-Path $Root 'tools'
New-Item -ItemType Directory -Force -Path $tools | Out-Null
$escapedPythonExe = $pythonExe.Replace('%', '%%')
$pythonShim = @(
    '@echo off',
    ('"' + $escapedPythonExe + '" %*')
)
$pythonShim | Set-Content -Path (Join-Path $tools 'python.cmd') -Encoding ASCII
$pythonShim | Set-Content -Path (Join-Path $tools 'python3.cmd') -Encoding ASCII

$node24Enabled = $false
$nodeCommand = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($nodeCommand) {
    $nodeExe = $nodeCommand.Source
    $nodeVersion = (& $nodeExe --version 2>&1 | Out-String).Trim()
    if ($LASTEXITCODE -eq 0 -and $nodeVersion -match '^v24\.') {
        $escapedNodeExe = $nodeExe.Replace('%', '%%')
        $nodeShim = @(
            '@echo off',
            ('"' + $escapedNodeExe + '" %*')
        )
        $nodeShim | Set-Content -Path (Join-Path $tools 'node.cmd') -Encoding ASCII
        $node24Enabled = $true
        Write-Host "Node capability OK: $nodeVersion"
        Write-Host "Pinned runner Node executable: $nodeExe"
    } else {
        Write-Host "Node.js 24 capability not enabled. Found: $nodeVersion"
    }
} else {
    Write-Host 'Node.js 24 capability not enabled because node was not found on PATH.'
}

$assetName = "actions-runner-win-x64-$RunnerVersion.zip"
$downloadUrl = "https://github.com/actions/runner/releases/download/v$RunnerVersion/$assetName"

$downloads = Join-Path $Root 'downloads'
$runnerSuffix = Get-RunnerSuffix -Name $RunnerName
$runnerDir = Join-Path $Root ("runner-" + $runnerSuffix)
New-Item -ItemType Directory -Force -Path $downloads | Out-Null

if (Test-Path (Join-Path $runnerDir '.runner')) {
    throw "Runner is already configured at $runnerDir. Remove the existing runner configuration explicitly before reusing this directory."
}
New-Item -ItemType Directory -Force -Path $runnerDir | Out-Null

$zip = Join-Path $downloads $assetName
Write-Host "Downloading pinned GitHub Actions runner v$RunnerVersion..."
Invoke-WebRequest -UseBasicParsing -Uri $downloadUrl -OutFile $zip

$actualDigest = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLowerInvariant()
$expectedDigest = $RunnerSha256.ToLowerInvariant()
if ($actualDigest -ne $expectedDigest) {
    throw "Runner package digest mismatch. Expected $expectedDigest, got $actualDigest"
}
Write-Host 'Runner package SHA-256 verified.'

Expand-Archive -Path $zip -DestinationPath $runnerDir -Force
$config = Join-Path $runnerDir 'config.cmd'
if (-not (Test-Path $config)) {
    throw "Runner configuration command missing after extraction: $config"
}

# Re-registration under the Whimwren name: retire the same slot's runner registered before the rename (clued-ci-<suffix>
# under -LegacyRoot), so the machine does not keep a second, old-named listener or service. Its .env (the job-started
# hook settings, scripts/runner/README.md) is carried into the new runner directory first unless one is already there.
$legacyName = 'clued-ci-' + $runnerSuffix
$repositorySlug = (($RepositoryUrl -replace '^https?://[^/]+/', '').TrimEnd('/')) -replace '/', '-'
if ($ReplaceExisting -and $legacyName -cne $RunnerName) {
    $legacyDir = Join-Path $LegacyRoot ("runner-" + $runnerSuffix)
    $legacyEnv = Join-Path $legacyDir '.env'
    $newEnv = Join-Path $runnerDir '.env'
    if ((Test-Path -LiteralPath $legacyEnv -PathType Leaf) -and -not (Test-Path -LiteralPath $newEnv)) {
        Copy-Item -LiteralPath $legacyEnv -Destination $newEnv
        Write-Host "Carried runner settings (.env) from $legacyDir."
    }
    $legacyService = "actions.runner.$repositorySlug.$legacyName"
    $legacyServiceFile = Join-Path $legacyDir '.service'
    if (Test-Path -LiteralPath $legacyServiceFile -PathType Leaf) {
        $recorded = (Get-Content -LiteralPath $legacyServiceFile -Raw).Trim()
        if ($recorded) { $legacyService = $recorded }
    }
    if (Test-Path -LiteralPath (Join-Path $legacyDir '.runner') -PathType Leaf) {
        Write-Host "Old-named runner $legacyName is configured at $legacyDir."
        $secureRemoval = Read-Host "Paste a one-time removal token for $legacyName to unregister it from GitHub (Enter to skip)" -AsSecureString
        $removalBstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureRemoval)
        try {
            $removalToken = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($removalBstr)
        } finally {
            [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($removalBstr)
        }
        if (-not [string]::IsNullOrWhiteSpace($removalToken)) {
            # config.cmd remove also stops and uninstalls a runner service it installed (elevated session).
            Push-Location $legacyDir
            try {
                & (Join-Path $legacyDir 'config.cmd') remove --token $removalToken
                if ($LASTEXITCODE -ne 0) {
                    throw "Removing the old-named runner $legacyName failed with exit code $LASTEXITCODE"
                }
            } finally {
                Pop-Location
                $removalToken = $null
                $secureRemoval = $null
            }
            Write-Host "Old-named runner $legacyName unregistered from GitHub."
        } else {
            Write-Host "No removal token: the GitHub registration $legacyName stays (offline) until it is removed in Settings > Actions > Runners."
        }
    }
    $oldService = Get-Service -Name $legacyService -ErrorAction SilentlyContinue
    if ($oldService) {
        if (-not (Assert-Admin)) {
            throw "Service $legacyService of the old-named runner exists; removing it needs an elevated PowerShell session."
        }
        if ($oldService.Status -ne 'Stopped') { Stop-Service -Name $legacyService -Force }
        & sc.exe delete $legacyService | Out-Null
        if ($LASTEXITCODE -ne 0) {
            throw "Deleting service $legacyService failed with exit code $LASTEXITCODE"
        }
        Write-Host "Old-named runner service $legacyService stopped and deleted."
    }
    $oldStartup = Join-Path ([Environment]::GetFolderPath('Startup')) ("Clued-" + $legacyName + '.cmd')
    $oldLauncher = Join-Path $LegacyRoot ("start-" + $legacyName + '.cmd')
    foreach ($leftover in $oldStartup, $oldLauncher) {
        if (Test-Path -LiteralPath $leftover -PathType Leaf) {
            Remove-Item -LiteralPath $leftover -Force
            Write-Host "Removed old-named launcher $leftover."
        }
    }
    Write-Host "The old directory $legacyDir is left in place; delete it once the new runner $RunnerName is verified."
}

$secureToken = Read-Host 'Paste the one-time GitHub runner registration token' -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureToken)
try {
    $token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
} finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
}
if ([string]::IsNullOrWhiteSpace($token)) {
    throw 'Registration token was empty.'
}

$args = @(
    '--unattended',
    '--url', $RepositoryUrl,
    '--token', $token,
    '--name', $RunnerName,
    '--labels', $labels,
    '--work', '_work'
)
if ($ReplaceExisting) {
    $args += '--replace'
}
if ($RunAsService) {
    $args += '--runasservice'
}
$logonPassword = $null
if ($WindowsLogonAccount) {
    $secureLogon = Read-Host "Password of the service account $WindowsLogonAccount" -AsSecureString
    $logonBstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureLogon)
    try {
        $logonPassword = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($logonBstr)
    } finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($logonBstr)
        $secureLogon = $null
    }
    if ([string]::IsNullOrEmpty($logonPassword)) {
        throw 'Service account password was empty.'
    }
    $args += @('--windowslogonaccount', $WindowsLogonAccount, '--windowslogonpassword', $logonPassword)
}

Push-Location $runnerDir
try {
    & $config @args
    if ($LASTEXITCODE -ne 0) {
        throw "Runner configuration failed with exit code $LASTEXITCODE"
    }
} finally {
    Pop-Location
    $token = $null
    $secureToken = $null
    $logonPassword = $null
}

if (-not $RunAsService) {
    $launcher = Join-Path $Root ("start-" + $RunnerName + '.cmd')
    @(
        '@echo off',
        ('set "PATH=' + $tools + ';%PATH%"'),
        'set "PSExecutionPolicyPreference=Bypass"',
        "cd /d $runnerDir",
        'if not exist .runner exit /b 0',
        'start "Whimwren CI Runner" /min run.cmd'
    ) | Set-Content -Path $launcher -Encoding ASCII

    $startup = [Environment]::GetFolderPath('Startup')
    $startupLauncher = Join-Path $startup ("Whimwren-" + $RunnerName + '.cmd')
    @(
        '@echo off',
        "call $launcher"
    ) | Set-Content -Path $startupLauncher -Encoding ASCII

    & $launcher
    Start-Sleep -Seconds 3

    $listener = Get-Process Runner.Listener -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -and $_.Path.StartsWith($runnerDir, [System.StringComparison]::OrdinalIgnoreCase) } |
        Select-Object -First 1

    if (-not $listener) {
        throw 'Runner configured, but Runner.Listener was not detected after startup.'
    }

    Write-Host "Runner listener started: PID $($listener.Id)"
    Write-Host 'Startup launcher installed for the current Windows user.'
    Write-Host "Runner PATH is pinned through $tools for verified runtime shims."
    Write-Host 'Runner PowerShell steps use process-scoped execution-policy bypass without changing user or machine policy.'
} else {
    Write-Host 'Service mode selected. The service account must already have Python 3.12 and every advertised optional runtime capability on its persistent PATH.'
    Write-Host 'Git long-path support was configured at system scope for service-mode checkout compatibility.'
    Write-Host 'The bootstrap does not modify the machine PATH or service-account environment.'
}

Write-Host ''
Write-Host 'Bootstrap complete.'
Write-Host "Expected custom labels: $labels"
Write-Host 'The runner remains on GitHub automatic updates after registration.'
Write-Host 'No Python installation or machine-wide registry modification was performed.'
