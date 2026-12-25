#requires -Version 5.1

# Install the node's one governance task (Node Resource Governance v1), in ONE elevation:
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\ci\self-hosted\node-governance\install.ps1 -HostId home-primary
#
# Run it as the node's Owner from a checkout. It asks for one UAC prompt, waits for the elevated part and prints its
# result (also written to -ResultPath). The elevated part:
#   1. renders the task's script into C:\ProgramData\Whimwren\node-governance (render.ps1; ACL: SYSTEM and Administrators
#      full, the Owner modify, Users read: the resident service and the runners read the status file);
#   2. registers Whimwren-Node-Governance for the Owner (at logon and daily at 04:00, Limited: it never needs elevation,
#      so nothing it runs is ever elevated; single instance; restarted on failure), disabled for now;
#   3. runs ONE read-only round (-DryRun -MaxIterations 1) as the Owner through a one-shot task and reads its status;
#   4. deletes the archived upgrade generations beyond the three newest and the current one (standard class 12) with the
#      installed resident's own maintenance tool: archive\ is writable by SYSTEM/Administrators only, the upgrade service
#      that could do it on its own lives in the frozen channel (upgrader/src) and the governance task never elevates, so
#      this elevation is where it happens (each install or re-install; the companion notifies when more are due);
#   5. only when that round wrote a status: stops any instance still running the earlier script (the task and every
#      powershell running its script, by process id), enables and starts Whimwren-Node-Governance and waits up to two
#      minutes for the new instance's status. A failed round leaves the task registered but disabled, and its result says so.
# The mechanisms node governance v1 replaced (the host watchdog, the cache maintenance worker) and the governance task as it
# was installed before the Whimwren rename are gone from every node (checked on both nodes 2026-12-25), so this install no
# longer looks for them.
# -WhatIf prints the plan (what it would register on this machine) without elevating or changing anything.
param(
    [Parameter(Mandatory = $true)]
    [string]$HostId,
    [string]$TaskUser = ('{0}\{1}' -f $env:USERDOMAIN, $env:USERNAME),
    [string]$ResultPath = (Join-Path $env:TEMP 'whimwren-node-governance-install.json'),
    [switch]$WhatIf,
    [switch]$Elevated
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$TaskName = 'Whimwren-Node-Governance'
$DryTaskName = 'Whimwren-Node-Governance-FirstRound'
$Root = 'C:\ProgramData\Whimwren\node-governance'
$Script = Join-Path $Root 'node-governance.ps1'
$Powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$Renderer = Join-Path $PSScriptRoot 'render.ps1'
# No console window: conhost --headless (as the resident's notifier), never only -WindowStyle Hidden (runbook section 5).
$Conhost = Join-Path $env:SystemRoot 'System32\conhost.exe'
$ResidentRoot = 'C:\ProgramData\WhimwrenIndependentCI\resident'
# The installed resident's node.exe and maintenance tool, read from its service's command line and only below its admin-only
# root (never a checkout or another user-writable place: this runs elevated).
function Get-GenerationTool {
    $svc = Get-CimInstance Win32_Service -Filter "Name='WhimwrenCIResident'" -ErrorAction SilentlyContinue
    if (-not $svc) { return $null }
    $m = [regex]::Match([string]$svc.PathName, '"(?<node>[^"]+\\runtime\\node\.exe)" [0-9a-f]{64} "(?<entry>[^"]+\\resident\\[0-9a-f]{64}\\src\\service-main\.mjs)"')
    if (-not $m.Success) { return $null }
    $node = [IO.Path]::GetFullPath($m.Groups['node'].Value)
    # The renamed tool first; a node not yet reinstalled from the new package still has the old name (transition only).
    foreach ($name in 'retention-upgrade-ordinals.mjs', 'retention-generations.mjs') {
        $tool = [IO.Path]::GetFullPath(($m.Groups['entry'].Value -replace '\\src\\service-main\.mjs$', "\tools\$name"))
        $ok = $true
        foreach ($f in $node, $tool) { if (-not $f.StartsWith($ResidentRoot + '\', [StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path -LiteralPath $f -PathType Leaf)) { $ok = $false } }
        if ($ok) { return @{ Node = $node; Tool = $tool } }
    }
    return $null
}
function New-TaskAction([string]$extra) {
    New-ScheduledTaskAction -Execute $Conhost -Argument ('--headless "{0}" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{1}"{2}' -f $Powershell, $Script, $extra)
}
function New-TaskPrincipal { New-ScheduledTaskPrincipal -UserId $TaskUser -LogonType Interactive -RunLevel Limited }

if ($WhatIf) {
    $plan = [ordered]@{
        host = $HostId; taskUser = $TaskUser; task = $TaskName; script = $Script; runLevel = 'Limited'; triggers = @('AtLogOn, repeated every minute', 'Daily 04:00')
        firstRound = "$Powershell -File $Script -DryRun -MaxIterations 1 (as $TaskUser, through $DryTaskName)"
        generations = "<resident>\runtime\node.exe <resident>\resident\<sha>\tools\retention-upgrade-ordinals.mjs --root $ResidentRoot --apply (elevated, once)"
    }
    $plan | ConvertTo-Json -Depth 4
    return
}

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $Elevated) {
    if (Test-Path -LiteralPath $ResultPath) { Remove-Item -LiteralPath $ResultPath -Force }
    $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", '-HostId', $HostId, '-TaskUser', "`"$TaskUser`"", '-ResultPath', "`"$ResultPath`"", '-Elevated')
    $p = Start-Process -FilePath $Powershell -ArgumentList $argList -Verb RunAs -Wait -PassThru
    if (Test-Path -LiteralPath $ResultPath) { Get-Content -LiteralPath $ResultPath -Raw } else { Write-Error "The elevated part wrote no result (exit $($p.ExitCode))." }
    exit $p.ExitCode
}
if (-not $isAdmin) { throw 'The elevated part must run as an administrator.' }

$result = [ordered]@{ host = $HostId; taskUser = $TaskUser; at = (Get-Date).ToString('o'); steps = New-Object System.Collections.ArrayList; ok = $false }
function Step([string]$what, [scriptblock]$do) {
    try { $out = & $do; [void]$result.steps.Add([ordered]@{ step = $what; ok = $true; detail = [string]$out }) }
    catch { [void]$result.steps.Add([ordered]@{ step = $what; ok = $false; detail = $_.Exception.Message }); throw }
}
try {
    Step 'folder and ACL' {
        New-Item -ItemType Directory -Force -Path $Root, (Join-Path $Root 'logs'), (Join-Path $Root 'state') | Out-Null
        $item = Get-Item -LiteralPath $Root -Force
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "$Root is a link" }
        & icacls.exe $Root /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' "$($TaskUser):(OI)(CI)M" '*S-1-5-32-545:(OI)(CI)RX' '*S-1-5-11:(OI)(CI)RX' | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "icacls exit $LASTEXITCODE" }
        $Root
    }
    Step 'render' { & $Powershell -NoProfile -ExecutionPolicy Bypass -File $Renderer -HostId $HostId -OutputPath $Script; if ($LASTEXITCODE -ne 0) { throw "render exit $LASTEXITCODE" } }
    Step 'register (disabled)' {
        # At logon, repeated every minute (a stopped instance is back within 90 s; IgnoreNew keeps one), and daily.
        $logon = New-ScheduledTaskTrigger -AtLogOn -User $TaskUser
        $logon.Repetition = (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1)).Repetition
        $triggers = @($logon, (New-ScheduledTaskTrigger -Daily -At '04:00'))
        $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) `
            -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
        Register-ScheduledTask -TaskName $TaskName -Action (New-TaskAction '') -Trigger $triggers -Principal (New-TaskPrincipal) -Settings $settings -Force | Out-Null
        Disable-ScheduledTask -TaskName $TaskName | Out-Null
        $TaskName
    }
    Step 'first read-only round' {
        $dryStatus = Join-Path $Root 'status.dryrun.json'
        if (Test-Path -LiteralPath $dryStatus) { Remove-Item -LiteralPath $dryStatus -Force }
        $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 20) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
        Register-ScheduledTask -TaskName $DryTaskName -Action (New-TaskAction ' -DryRun -MaxIterations 1') -Principal (New-TaskPrincipal) -Settings $settings -Force | Out-Null
        try {
            Start-ScheduledTask -TaskName $DryTaskName
            $deadline = (Get-Date).AddMinutes(20)
            do { Start-Sleep -Seconds 5 } while ((Get-ScheduledTask -TaskName $DryTaskName).State -eq 'Running' -and (Get-Date) -lt $deadline)
        } finally { Unregister-ScheduledTask -TaskName $DryTaskName -Confirm:$false }
        if (-not (Test-Path -LiteralPath $dryStatus)) { throw 'the read-only round wrote no status: the task stays disabled; see logs\governance-*.dryrun.log' }
        $s = Get-Content -LiteralPath $dryStatus -Raw | ConvertFrom-Json
        $result.firstRound = $s
        'level {0}, intake {1}: {2}' -f $s.level, $s.intake.drive, $s.intake.level
    }
    Step 'archived generations: three newest and the current one stay' {
        $g = Get-GenerationTool
        if (-not $g) { return 'no installed resident tool found: skipped' }
        $out = @(& $g.Node $g.Tool --root $ResidentRoot --apply 2>&1 | ForEach-Object { [string]$_ })
        'exit {0}: {1}' -f $LASTEXITCODE, (($out | Select-Object -Last 2) -join ' ')
    }
    Step 'enable and start' {
        # An instance still running the previous script ends here, so the new one starts. Stop-ScheduledTask ends only the
        # task's conhost; the powershell under it keeps running and keeps the single-instance mutex, so the new instance
        # exits at once and the status file stays the old one's (seen on DESK-W-591 2026-12-25). So every powershell whose
        # command line runs this task's script is stopped too, by process id, and the new instance must write the status.
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        $scriptArg = '-File "' + $Script + '"'
        $left = @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { ([string]$_.CommandLine).IndexOf($scriptArg, [StringComparison]::OrdinalIgnoreCase) -ge 0 })
        foreach ($p in $left) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
        $deadline = (Get-Date).AddSeconds(30)
        while (@(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { ([string]$_.CommandLine).IndexOf($scriptArg, [StringComparison]::OrdinalIgnoreCase) -ge 0 }).Count -gt 0) {
            if ((Get-Date) -gt $deadline) { throw "an instance of $Script did not end within 30 s" }
            Start-Sleep -Seconds 1
        }
        $status = Join-Path $Root 'status.json'
        $startedAt = (Get-Date).ToUniversalTime()
        Enable-ScheduledTask -TaskName $TaskName | Out-Null; Start-ScheduledTask -TaskName $TaskName
        $deadline = (Get-Date).AddMinutes(2); $fresh = $null
        do {
            Start-Sleep -Seconds 5
            if ((Test-Path -LiteralPath $status) -and (Get-Item -LiteralPath $status).LastWriteTimeUtc -gt $startedAt) {
                try { $fresh = Get-Content -LiteralPath $status -Raw | ConvertFrom-Json } catch { $fresh = $null }
            }
        } while (-not ($fresh -and $fresh.contract -eq 'whimwren.node-governance-status/1') -and (Get-Date) -lt $deadline)
        if (-not ($fresh -and $fresh.contract -eq 'whimwren.node-governance-status/1')) { throw "the new instance wrote no status within 2 minutes (task $((Get-ScheduledTask -TaskName $TaskName).State))" }
        '{0}; stopped {1} earlier instance(s); status written {2}' -f (Get-ScheduledTask -TaskName $TaskName).State, $left.Count, $fresh.writtenAt }
    $result.ok = $true
} catch {
    $result.error = $_.Exception.Message
} finally {
    [IO.File]::WriteAllText($ResultPath, ($result | ConvertTo-Json -Depth 8), (New-Object Text.UTF8Encoding($false)))
}
if (-not $result.ok) { exit 1 }
