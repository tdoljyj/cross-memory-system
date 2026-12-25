// The universal node package's node side in CI, part 2 of 2: the offline checks of the two first-install PowerShell scripts
// (rollout/fleet/test/test-bootstrap.ps1, windows/test-first-install-host.ps1) and the step lines of bootstrap.ps1 and the launcher.
// Part 1, rollout/fleet/test in child nodes, is fleet-node-children.test.mjs; the two were one file, fleet-node.test.mjs, split so
// they run side by side (task 3435f8bf, block 2). They run here, in resident-node, which every change under this directory selects
// (ci-required-selection.mjs RESIDENT_AND_SOURCE). They need Windows (Windows PowerShell 5.1, Windows paths): on Linux this file is
// skipped by name.
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SOURCE_PATHS, sourceFiles } from '../../actions-hosted-migration/independent-ci-v1/test/resident-v2-fixtures.mjs';
import { firstInstallKitOf } from '../rollout/fleet/install.mjs';
import { fleetFacts, nodeSite } from '../rollout/fleet/test/fleet-fixtures.mjs';
import { FLEET_TESTS, POWERSHELL, RES, childEnv, skip, tail } from './fleet-node-fixtures.mjs';
import { removeTestDirectory } from '../../../scripts/ci/test-temp-cleanup.mjs';

const psLiteral = value => `'${String(value).replaceAll("'", "''")}'`;
function powershellFile(script, extra = [], prelude = '') {
  const args = extra.map(arg => /^-[A-Za-z]+$/.test(arg) ? arg : psLiteral(arg));
  const command = `${prelude}\n& ${psLiteral(script)} ${args.join(' ')}
$testExit = $LASTEXITCODE
if ($global:HostProbeCalls.Count) { throw ('PURE_TEST_READ_HOST: ' + ($global:HostProbeCalls -join ', ')) }
exit $testExit`;
  const invocation = prelude
    ? ['-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')]
    : ['-File', script, ...extra];
  return new Promise((resolve, reject) => {
    execFile(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', ...invocation],
      { cwd: RES, env: childEnv(), encoding: 'utf8', maxBuffer: 1 << 26, windowsHide: true, timeout: 900_000 }, (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') { reject(error); return; }
        let verdict = null;
        try { verdict = JSON.parse(stdout.trim().split(/\r?\n/).at(-1)); } catch { /* reported below */ }
        resolve({ status: error?.code ?? 0, verdict, out: `${tail(stdout)}\n${tail(stderr, 3000)}` });
      });
  });
}

test('rollout/fleet/test/test-bootstrap.ps1: the bootstrap\'s offline checks pass', { skip, timeout: 900_000 }, async t => {
  // The same producer as the release kit, with a Source closure sized like the field kit.
  const paths = Array.from({ length: 215 }, (_, i) => `scripts/ci/fixture-source-${i}.mjs`);
  const template = await nodeSite(t, 'a', fleetFacts(), { recordSourceFiles: sourceFiles([...SOURCE_PATHS, ...paths]) });
  const kitFile = path.join(template.dir, 'fleet-node-g000028.first-install-kit.json');
  const kitBytes = Buffer.from(JSON.stringify(await firstInstallKitOf({ root: template.root })));
  assert.ok(kitBytes.length >= 200_000 && kitBytes.length <= 300_000, `kit size: ${kitBytes.length} bytes`);
  fs.writeFileSync(kitFile, kitBytes);
  // RPC bodies past the former 32768-character caps (task 61927c56): a fleet target that has grown, and a long PostgREST error.
  const largeTarget = { assets: Array.from({ length: 400 }, (_, i) => ({ path: `assets/fixture-asset-${i}.zip`,
    sha256: createHash('sha256').update(String(i)).digest('hex') })) };
  const largeError = JSON.stringify({ code: '42501', message: 'permission denied', details: 'x'.repeat(40_000) });
  assert.ok(JSON.stringify(largeTarget).length > 32768 && largeError.length > 32768);
  const rpc = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const scenario = url.searchParams.get('scenario');
    const first = url.searchParams.get('attempt') === '1';
    let body = '';
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body).p_input;
    res.setHeader('Content-Type', 'application/json');
    if (scenario === 'persistent' || (scenario === 'recover' && first)) {
      res.writeHead(500, { 'Proxy-Status': 'PostgREST; error=57014' });
      res.end('{}');
    } else if (scenario === 'body-code' && first) {
      res.writeHead(400);
      res.end('{"code":"57014"}');
    } else if (scenario === 'large-error') {
      res.writeHead(401);
      res.end(largeError);
    } else if (scenario === 'large') {
      res.end(JSON.stringify({ status: 'ok', node_id: input.node_id, binding_generation: input.binding_generation,
        grant_id: '73f65562-5419-4ca8-bff0-8783ebb1b0d2', has_other_healthy: true, install_ready: false, fleet_target: largeTarget }));
    } else if (scenario === 'denied') {
      res.writeHead(401);
      res.end('{"code":"PGRST301"}');
    } else if (first && ['408', '429', '503'].includes(scenario)) {
      res.writeHead(Number(scenario));
      res.end('{}');
    } else {
      res.end(JSON.stringify({ status: 'ok', node_id: input.node_id, binding_generation: input.binding_generation,
        grant_id: '73f65562-5419-4ca8-bff0-8783ebb1b0d2', has_other_healthy: true, install_ready: false }));
    }
  }).listen(0, '127.0.0.1');
  t.after(() => rpc.close());
  await once(rpc, 'listening');
  const rpcUrl = `http://127.0.0.1:${rpc.address().port}`;
  const r = powershellFile(path.join(FLEET_TESTS, 'test-bootstrap.ps1'), ['-ReinstallKit', kitFile, '-RpcFixtureUrl', rpcUrl]);
  const { status, verdict, out } = await r;
  assert.equal(status, 0, out);
  assert.equal(verdict?.status, 'BOOTSTRAP_PURE_TESTS_PASSED', out);
  t.diagnostic(`BOOTSTRAP_PURE_TESTS_PASSED (${verdict.checks} checks), reinstall kit ${kitBytes.length} bytes`);
});

// Model both kinds of runner without inspecting or changing the actual host. An installed service's SID and root ACE exist
// even if sc returns no usable SID (the failure seen on company-win-01). Every attempted probe is recorded and fails the test.
const residentSid = 'S-1-5-80-692288205-3332018704-1695520346-2980220175-3625982629';
for (const host of ['clean', 'resident-installed', 'resident-installed-sc-unavailable']) {
  test(`windows/test-first-install-host.ps1: offline checks ignore ${host}, none skipped`, { skip, timeout: 900_000 }, async t => {
    const installed = host !== 'clean';
    const sddl = 'O:BAG:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)' + (installed ? `(A;;0x120080;;;${residentSid})` : '');
    const scOutput = host.endsWith('sc-unavailable') ? '[SC] OpenSCManager FAILED 5: Access is denied.'
      : `NAME: WhimwrenCIResident\nSERVICE SID: ${residentSid}`;
    const prelude = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$global:HostProbeCalls = New-Object Collections.Generic.List[string]
function global:Invoke-FixtureSc { $global:HostProbeCalls.Add('sc.exe'); ${psLiteral(scOutput)} }
Set-Alias -Name 'C:\\Windows\\System32\\sc.exe' -Value Invoke-FixtureSc -Scope Global
Set-Alias -Name sc.exe -Value Invoke-FixtureSc -Scope Global
if ((Get-Command 'C:\\Windows\\System32\\sc.exe').CommandType -ne 'Alias') { throw 'SC_FIXTURE_NOT_INSTALLED' }
function global:Get-Acl {
  [CmdletBinding()] param([string]$LiteralPath, [string]$Path)
  $global:HostProbeCalls.Add('Get-Acl'); [pscustomobject]@{ Sddl = ${psLiteral(sddl)} }
}
function global:Get-Service {
  [CmdletBinding()] param([string[]]$Name)
  $global:HostProbeCalls.Add('Get-Service')
  ${installed ? `[pscustomobject]@{ Name = 'WhimwrenCIResident'; Status = 'Running'; Sid = '${residentSid}' }` : ''}
}`;
    const r = await powershellFile(path.join(RES, 'windows', 'test-first-install-host.ps1'), ['-Node', process.execPath], prelude);
    assert.equal(r.status, 0, r.out);
    assert.equal(r.verdict?.status, 'FIRST_INSTALL_HOST_PURE_TESTS_PASSED', r.out);
    assert.equal(r.verdict?.skipped, null, r.out);
    t.diagnostic(JSON.stringify({ host, ...r.verdict, hostProbeCalls: 0 }));
  });
}

// The real windows/first-install-host.ps1 under Windows PowerShell 5.1 (drill 3bc571a6 A1; Fable ruling 11-19 section 2.1): dot-sourced
// (definitions only: its main runs only when the file is invoked), its progress and refusal lines are printed from the values P1 really
// has, cmdlet output (Join-Path, Where-Object, Split-Path), which 5.1 hands over in a PSObject shell. Before the one JSON writer the
// guest stopped at `Step 'stage' $stage` with a PSParameterizedProperty circular reference, and so does this test.
// The host preparation's step lines end with at, the UTC time the step ended (Fable ruling 0e418483 section 4): checked, then compared
// without it. A verdict line (status) carries none.
const STEP_AT = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}\+00:00$/;
function hostLine(line) {
  const o = JSON.parse(line);
  if ('status' in o) { assert.ok(!('at' in o), line); return o; }
  assert.match(o.at, STEP_AT, line);
  const { at, ...rest } = o;
  return rest;
}
function hostScriptLines(body) {
  const command = `$ErrorActionPreference = 'Stop'\n$ProgressPreference = 'SilentlyContinue'\n. ${psLiteral(path.join(RES, 'windows', 'first-install-host.ps1'))}\n${body}`;
  const r = spawnSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
    { cwd: RES, env: childEnv(), encoding: 'utf8', maxBuffer: 1 << 24, windowsHide: true, timeout: 300_000 });
  assert.ifError(r.error);
  return { status: r.status, lines: String(r.stdout ?? '').split(/\r?\n/).filter(l => l.trim()), out: `${tail(r.stdout)}\n${tail(r.stderr, 3000)}` };
}

test('preserved credential asks for a protected file before writing any bytes', { skip }, () => {
  const r = hostScriptLines(`
$root = Join-Path $env:TEMP ('fleet-acl-' + [Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($root)
try {
  $source = Join-Path $root 'source'
  $target = Join-Path $root 'target'
  [IO.File]::WriteAllText($source, 'synthetic-carrier')
  $create = {
    param($file, $acl)
    $sids = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value } | Sort-Object)
    if (-not $acl.AreAccessRulesProtected -or ($sids -join ',') -cne 'S-1-5-18,S-1-5-32-544' -or
        [IO.File]::Exists($file) -or [IO.File]::Exists($target)) { throw 'FLEET_TEST_INSECURE_CREATION' }
    [IO.File]::Open($file, 'CreateNew', 'Write', 'None')
  }
  Copy-PreservedCredential $source $target $create
  if ([IO.File]::ReadAllText($target) -cne 'synthetic-carrier') { throw 'FLEET_TEST_COPY_INCOMPLETE' }
  '{"status":"protected-copy"}'
} finally { [IO.Directory]::Delete($root,$true) }`);
  assert.equal(r.status, 0, r.out);
  assert.equal(JSON.parse(r.lines.at(-1)).status, 'protected-copy');
});

test('windows/first-install-host.ps1 under Windows PowerShell 5.1: its lines carry cmdlet output', { skip, timeout: 900_000 }, () => {
  const steps = hostScriptLines(`
$stage = Join-Path 'C:\\Windows\\Temp' ('whimwren-p1-' + '0123')
Step 'residue' 'none'
Step 'stage' $stage
Step 'residue' (@('SERVICE:A', 'SERVICE:B') | Where-Object { $_ })
Step 'odd' (Get-Item -LiteralPath $env:SystemRoot)`);
  assert.equal(steps.status, 0, steps.out);
  const parsed = steps.lines.map(hostLine);
  const ats = steps.lines.map(l => Date.parse(JSON.parse(l).at));
  assert.ok(ats.every((t, i) => Number.isFinite(t) && (i === 0 || t >= ats[i - 1])), `step times in order: ${steps.out}`);
  const ok = (name, detail) => ({ name, result: 'ok', rejectCode: null, detail });
  assert.deepEqual(parsed.slice(0, 3), [ok('residue', 'none'), ok('stage', 'C:\\Windows\\Temp\\whimwren-p1-0123'), ok('residue', ['SERVICE:A', 'SERVICE:B'])], steps.out);
  assert.match(parsed[3].detail, /DirectoryInfo/, steps.out);

  const refused = hostScriptLines(`Enter-Step 'stage'\nStop-Host 'INPUT_MISSING' ([ordered]@{ path = (Join-Path 'C:\\drill\\from' 'x.tar'); found = @(Split-Path -Parent 'C:\\a\\b') })`);
  assert.equal(refused.status, 1, refused.out);
  assert.deepEqual(JSON.parse(refused.lines.at(-1)),
    { status: 'FIRST_INSTALL_HOST_REFUSED', code: 'INPUT_MISSING', detail: { path: 'C:\\drill\\from\\x.tar', found: ['C:\\a'] } }, refused.out);
  // the step it ended, in the step-line shape, just before the verdict
  assert.deepEqual(hostLine(refused.lines.at(-2)),
    { name: 'stage', result: 'failed', rejectCode: 'INPUT_MISSING', detail: null }, refused.out);   // the detail only once: in the verdict

  // a refusal whose detail is not plain data is still one line and exit 1, refused by name with the code it was refusing
  const notPlain = hostScriptLines(`Stop-Host 'INPUT_MISSING' (Get-Item -LiteralPath $env:SystemRoot)`);
  assert.equal(notPlain.status, 1, notPlain.out);
  const v = JSON.parse(notPlain.lines.at(-1));
  assert.equal(v.status, 'FIRST_INSTALL_HOST_REFUSED', notPlain.out);
  assert.equal(v.code, 'HOST_OUTPUT_NOT_PLAIN_DATA', notPlain.out);
  assert.equal(v.detail.code, 'INPUT_MISSING', notPlain.out);

  // Invoke-Host, the script's entry (Codex review of PR-甲, suggestion 1): the real one around a stand-in Invoke-HostPreparation. A verdict
  // that is not plain data is refused by name (exit 1); READY stays exit 0 and RESTART exit 3; any other exception passes through, even one
  // whose text looks like the writer's.
  const entry = body => hostScriptLines(`function Invoke-HostPreparation { ${body} }\nInvoke-Host`);
  const odd = entry(`ConvertTo-JsonLine ([ordered]@{ status = 'FIRST_INSTALL_HOST_READY'; facts = (Get-Item -LiteralPath $env:SystemRoot) })`);
  assert.equal(odd.status, 1, odd.out);
  const ov = JSON.parse(odd.lines.at(-1));
  assert.deepEqual([ov.status, ov.code, ov.detail.at, ov.detail.type], ['FIRST_INSTALL_HOST_REFUSED', 'HOST_OUTPUT_NOT_PLAIN_DATA', '$.facts', 'System.IO.DirectoryInfo'], odd.out);
  const fine = entry(`ConvertTo-JsonLine ([ordered]@{ status = 'FIRST_INSTALL_HOST_READY'; facts = (Join-Path $FirstDir 'facts.json') })`);
  assert.equal(fine.status, 0, fine.out);
  assert.equal(JSON.parse(fine.lines.at(-1)).status, 'FIRST_INSTALL_HOST_READY', fine.out);
  // "heartbeat token and restart code" 2: the restart verdict says which install step asked for it and the installer's own exit code
  const restart = entry(`Enter-Step 'tools'; Exit-Restart 'gh installed' @([ordered]@{ installer = 'msiexec /i gh_2.103.3_windows_amd64.msi'; exit = 3010 })`);
  assert.equal(restart.status, 3, restart.out);
  assert.deepEqual(restart.lines.slice(-2).map(hostLine), [{ name: 'tools', result: 'failed', rejectCode: 'RESTART_THEN_RUN_THE_SAME_COMMAND', detail: null },
    { status: 'RESTART_THEN_RUN_THE_SAME_COMMAND', why: 'gh installed', step: 'tools', installers: [{ installer: 'msiexec /i gh_2.103.3_windows_amd64.msi', exit: 3010 }] }], restart.out);
  const hostText = fs.readFileSync(path.join(RES, 'windows', 'first-install-host.ps1'), 'utf8');
  const restarts = [...hostText.slice(hostText.indexOf('function Invoke-HostPreparation')).matchAll(/Exit-Restart [^\r\n]*/g)].map(m => m[0]);
  assert.equal(restarts.length, 3, restarts.join('\n'));
  for (const r of restarts) assert.match(r, /Exit-Restart '[^']*'.* @\(|Exit-Restart \([^)]*\) @\(|Exit-Restart '[^']*' \$restarts/, `every restart names its installer and exit: ${r}`);
  // a step that ends, then a refusal in the next: one ok line, one failed line, the verdict
  const two = entry(`Enter-Step 'v1-base'; Step 'v1-base' 'present'; Enter-Step 'wsl'; Stop-Host 'WSL_MSI_FAILED' ([ordered]@{ exit = 1603; stderr = '' })`);
  assert.equal(two.status, 1, two.out);
  assert.deepEqual(two.lines.map(hostLine), [{ name: 'v1-base', result: 'ok', rejectCode: null, detail: 'present' },
    { name: 'wsl', result: 'failed', rejectCode: 'WSL_MSI_FAILED', detail: null },
    { status: 'FIRST_INSTALL_HOST_REFUSED', code: 'WSL_MSI_FAILED', detail: { exit: 1603, stderr: '' } }], two.out);
  const other = entry(`Enter-Step 'linux'; throw 'something else said OUTPUT_NOT_PLAIN_DATA:$.x:System.Object'`);
  assert.notEqual(other.status, 0, other.out);
  assert.ok(!other.lines.some(l => l.includes('HOST_OUTPUT_NOT_PLAIN_DATA')), other.out);
  assert.match(other.out, /something else said/);
  const failed = hostLine(other.lines.at(-1));
  assert.deepEqual(failed, { name: 'linux', result: 'failed', rejectCode: null, detail: null }, other.out);

  // the READY verdict's shape: facts is Join-Path's output
  const ready = hostScriptLines(`ConvertTo-JsonLine ([ordered]@{ status = 'FIRST_INSTALL_HOST_READY'; facts = (Join-Path $FirstDir 'facts.json'); node = 'desk-w-591' })`);
  assert.equal(ready.status, 0, ready.out);
  assert.deepEqual(JSON.parse(ready.lines.at(-1)),
    { status: 'FIRST_INSTALL_HOST_READY', facts: 'C:\\ProgramData\\WhimwrenIndependentCI\\first-install\\facts.json', node: 'desk-w-591' }, ready.out);
});

// The step lines of the three stages of a first install have one shape (Fable ruling 11-19 renew-key, 2.3): {name, result: ok|failed,
// rejectCode, detail}. The host preparation's are checked above; here rollout/fleet/bootstrap.ps1 (the entry) and the launcher template,
// each under Windows PowerShell 5.1 with its real functions.
function psLines(command) {
  const r = spawnSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(`$ErrorActionPreference = 'Stop'\n$ProgressPreference = 'SilentlyContinue'\n${command}`, 'utf16le').toString('base64')],
    { cwd: RES, env: childEnv(), encoding: 'utf8', maxBuffer: 1 << 24, windowsHide: true, timeout: 300_000 });
  assert.ifError(r.error);
  return { status: r.status, lines: String(r.stdout ?? '').split(/\r?\n/).filter(l => l.trim()), out: `${tail(r.stdout)}\n${tail(r.stderr, 3000)}` };
}

// Dot-source the real prerequisite step without entering install, and substitute a loopback download server.
const prereqBody = 'pinned prerequisite bytes';
const prereqHash = createHash('sha256').update(prereqBody).digest('hex');
// store: the package's repository is known (as bootstrap reads it from the acceptance), and the shared Release fleet-prereqs answers on
// this loopback server under the path GitHub gives it (Get-PrereqStoreUrl redefined to this host only)
async function downloadPrereq(serve, { sha256 = prereqHash, bytes = prereqBody.length, local = false, store = false } = {}) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bootstrap-prereq-'));
  const dest = path.join(work, 'dest');
  const waitLog = path.join(work, 'retry-waits.txt');
  const ranges = [], paths = [];
  const server = http.createServer((req, res) => {
    ranges.push(req.headers.range ?? null);
    paths.push(req.url);
    serve(ranges.length, req.headers.range, res, req.url);
  });
  try {
    fs.mkdirSync(dest);
    if (local) fs.writeFileSync(path.join(work, 'fixture.zip'), prereqBody);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const boot = path.join(RES, 'rollout', 'fleet', 'bootstrap.ps1');
    const command = `
$ProgressPreference = 'SilentlyContinue'
. ${psLiteral(boot)} -From ${psLiteral(work)}
$script:Work = ${psLiteral(work)}
${store ? `$script:PrereqStoreRepository = 'tdoljyj/cross-memory-system'
function Get-PrereqStoreUrl([string]$repository, [string]$sha256) { 'http://127.0.0.1:${server.address().port}/' + $repository + '/releases/download/fleet-prereqs/sha256-' + $sha256 }` : ''}
$item =@{ fileName = 'fixture.zip'; url = 'http://127.0.0.1:${server.address().port}/fixture.zip'; sha256 = '${sha256}'; bytes = ${bytes} }
$file = Get-Prereq $item ${psLiteral(dest)} { param($ms) [IO.File]::AppendAllLines(${psLiteral(waitLog)}, [string[]]@($ms)) }
@{ sha256 = (Sha256File $file); bytes = (Get-Item -LiteralPath $file).Length } | ConvertTo-Json -Compress`;
    const encoded = Buffer.from(command, 'utf16le').toString('base64');
    const result = await new Promise(resolve => {
      execFile(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
        { cwd: RES, env: childEnv(), windowsHide: true },
        (error, stdout, stderr) => resolve({ status: error ? error.code : 0, stdout, stderr }));
    });
    const waits = fs.existsSync(waitLog) ? fs.readFileSync(waitLog, 'utf8').trim().split(/\r?\n/).map(Number) : [];
    return { ...result, ranges, paths, waits, files: fs.readdirSync(dest), out: `${result.stdout}\n${result.stderr}` };
  } finally {
    if (server.listening) {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    }
    await removeTestDirectory(work);
  }
}

function sendPrereq(res, start, cutoff) {
  const headers = cutoff === undefined
    ? { 'Content-Length': prereqBody.length - start, Connection: 'close' }
    : { 'Transfer-Encoding': 'chunked', Connection: 'close' };
  if (start) headers['Content-Range'] = `bytes ${start}-${prereqBody.length - 1}/${prereqBody.length}`;
  res.writeHead(start ? 206 : 200, headers);
  if (cutoff === undefined) res.end(prereqBody.slice(start));
  else {
    const socket = res.socket;
    res.write(prereqBody.slice(start, cutoff), () => socket.end());
  }
}

test('bootstrap prerequisite resumes after two interrupted responses and verifies the completed file', { skip }, async () => {
  const r = await downloadPrereq((attempt, range, res) => {
    const start = Number(/^bytes=(\d+)-$/.exec(range)?.[1] ?? 0);
    sendPrereq(res, start, attempt <= 2 ? start + 4 : undefined);
  });
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.ranges, [null, 'bytes=4-', 'bytes=8-'], r.out);
  assert.deepEqual(r.waits, [1000, 2000], r.out);
  assert.deepEqual(JSON.parse(r.stdout), { sha256: prereqHash, bytes: prereqBody.length }, r.out);
  assert.deepEqual(r.files, ['fixture.zip']);
});

test('bootstrap prerequisite resumes after a short close-delimited response without Content-Length', { skip }, async () => {
  const r = await downloadPrereq((attempt, _range, res) => {
    if (attempt === 1) {
      res.useChunkedEncodingByDefault = false;
      res.writeHead(200, { Connection: 'close' });
      res.end(prereqBody.slice(0, 4));
    } else {
      sendPrereq(res, 4);
    }
  });
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.ranges, [null, 'bytes=4-'], r.out);
  assert.deepEqual(r.waits, [1000], r.out);
  assert.deepEqual(JSON.parse(r.stdout), { sha256: prereqHash, bytes: prereqBody.length }, r.out);
  assert.deepEqual(r.files, ['fixture.zip']);
});

test('bootstrap prerequisite reports exhausted retries with the file name and attempt count', { skip }, async () => {
  const r = await downloadPrereq((_attempt, _range, res) => res.writeHead(503).end());
  assert.equal(r.status, 1, r.out);
  assert.equal(r.stderr, '', r.out);
  const [step, verdict] = r.stdout.trim().split(/\r?\n/).map(JSON.parse);
  assert.match(step.at, /^\d{4}-\d\d-\d\dT[\d:.]+\+00:00$/, r.out);
  assert.deepEqual((({ at, ...rest }) => rest)(step), { name: 'prereq', result: 'failed', rejectCode: 'PREREQ_DOWNLOAD_RETRY_EXHAUSTED', detail: null });
  assert.deepEqual([verdict.status, verdict.code, verdict.detail],
    ['BOOTSTRAP_REFUSED', 'PREREQ_DOWNLOAD_RETRY_EXHAUSTED', { name: 'fixture.zip', attempts: 5, reason: 'HTTP_503' }]);
  assert.equal(r.ranges.length, verdict.detail.attempts);
  assert.deepEqual(r.waits, [1000, 2000, 4000, 8000], r.out);
  assert.deepEqual(r.files, []);
});

test('bootstrap prerequisite discards an old fragment when the server sends the full file again', { skip }, async () => {
  const r = await downloadPrereq((attempt, _range, res) => sendPrereq(res, 0, attempt === 1 ? 4 : undefined));
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.ranges, [null, 'bytes=4-'], r.out);
  assert.deepEqual(JSON.parse(r.stdout), { sha256: prereqHash, bytes: prereqBody.length }, r.out);
  assert.deepEqual(r.files, ['fixture.zip']);
});

test('bootstrap prerequisite discards a refused range and starts the next request at zero', { skip }, async () => {
  const r = await downloadPrereq((attempt, _range, res) => {
    if (attempt === 2) {
      sendPrereq(res, 3);
    } else {
      sendPrereq(res, 0, attempt === 1 ? 4 : undefined);
    }
  });
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.ranges, [null, 'bytes=4-', null], r.out);
  assert.deepEqual(JSON.parse(r.stdout), { sha256: prereqHash, bytes: prereqBody.length }, r.out);
  assert.deepEqual(r.files, ['fixture.zip']);
});

test('bootstrap prerequisite publishes a download only if both pins match', { skip }, async () => {
  for (const pins of [{ sha256: 'a'.repeat(64) }, { bytes: prereqBody.length - 1 }]) {
    const r = await downloadPrereq((_attempt, _range, res) => sendPrereq(res, 0), pins);
    assert.equal(r.status, 1, r.out);
    assert.equal(r.stderr, '', r.out);
    const verdict = JSON.parse(r.stdout.trim().split(/\r?\n/).at(-1));
    assert.deepEqual([verdict.status, verdict.code, verdict.detail.name, verdict.detail.bytes],
      ['BOOTSTRAP_REFUSED', 'PREREQ_HASH_MISMATCH', 'fixture.zip', prereqBody.length]);
    assert.deepEqual(r.ranges, [null]);
    assert.deepEqual(r.files, []);
  }
});

test('bootstrap prerequisite publishes a local copy only if both pins match', { skip }, async () => {
  const serve = (_attempt, _range, res) => res.writeHead(500).end();
  const valid = await downloadPrereq(serve, { local: true });
  assert.equal(valid.status, 0, valid.out);
  assert.deepEqual(valid.ranges, []);
  assert.deepEqual(JSON.parse(valid.stdout), { sha256: prereqHash, bytes: prereqBody.length }, valid.out);
  assert.deepEqual(valid.files, ['fixture.zip']);

  const invalid = await downloadPrereq(serve, { local: true, bytes: prereqBody.length + 1 });
  assert.equal(invalid.status, 1, invalid.out);
  assert.equal(invalid.stderr, '', invalid.out);
  const verdict = JSON.parse(invalid.stdout.trim().split(/\r?\n/).at(-1));
  assert.deepEqual([verdict.status, verdict.code, verdict.detail.name, verdict.detail.bytes],
    ['BOOTSTRAP_REFUSED', 'PREREQ_HASH_MISMATCH', 'fixture.zip', prereqBody.length]);
  assert.deepEqual(invalid.ranges, []);
  assert.deepEqual(invalid.files, []);
});

// 4d3278dc T4, T5 (PLAN-4d3278dc §3.2): the node takes a prerequisite from the shared Release fleet-prereqs by its digest before the
// pinned URL, which is only the fallback.
const storePath = `/tdoljyj/cross-memory-system/releases/download/fleet-prereqs/sha256-${prereqHash}`;
test('4d3278dc T4: a prerequisite comes from fleet-prereqs while its pinned URL answers 503: the pinned URL is never asked, no wait', { skip }, async () => {
  const r = await downloadPrereq((_attempt, range, res, url) => url === storePath
    ? sendPrereq(res, Number(/^bytes=(\d+)-$/.exec(range ?? '')?.[1] ?? 0)) : res.writeHead(503).end(), { store: true });
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.paths, [storePath], r.out);
  assert.deepEqual(r.waits, [], r.out);
  assert.deepEqual(JSON.parse(r.stdout), { sha256: prereqHash, bytes: prereqBody.length }, r.out);
  assert.deepEqual(r.files, ['fixture.zip']);
});

test('4d3278dc T5: fleet-prereqs without the file (404) hands over to the pinned URL at once', { skip }, async () => {
  const r = await downloadPrereq((_attempt, _range, res, url) => url === storePath ? res.writeHead(404).end() : sendPrereq(res, 0), { store: true });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.paths.at(-1), '/fixture.zip', r.out);
  assert.equal(r.paths.filter(p => p === '/fixture.zip').length, 1, r.out);
  assert.ok(r.paths.filter(p => p === storePath).length <= 1, r.out);
  assert.deepEqual(r.waits, [], r.out);
  assert.deepEqual(JSON.parse(r.stdout), { sha256: prereqHash, bytes: prereqBody.length }, r.out);
  assert.deepEqual(r.files, ['fixture.zip']);
});

test('bootstrap.ps1 and the launcher print their step lines in the host preparation\'s shape', { skip, timeout: 900_000 }, () => {
  const BOOT = path.join(RES, 'rollout', 'fleet', 'bootstrap.ps1');
  const entry = psLines(`. ${psLiteral(BOOT)}\nOut-Step 'assets' 'ok' $null @('SHA256SUMS')\nStop-Bootstrap 'prereq' 'PREREQ_NOT_PINNED' @('PREREQ_NOT_PINNED:git')`);
  assert.equal(entry.status, 1, entry.out);
  const [okLine, failedLine, verdict] = entry.lines.map(l => JSON.parse(l));
  // the entry's lines carry at, the UTC time they were printed, as the host preparation's and the launcher's do
  // (PLAN-install-progress-visible-20261204 T7: two neighbouring lines give a step's duration in every stage)
  assert.ok([okLine, failedLine].every(l => /^\d{4}-\d\d-\d\dT[\d:.]+\+00:00$/.test(l.at)), entry.out);
  assert.deepEqual((({ at, ...rest }) => rest)(okLine), { name: 'assets', result: 'ok', rejectCode: null, detail: ['SHA256SUMS'] }, entry.out);
  assert.deepEqual((({ at, ...rest }) => rest)(failedLine), { name: 'prereq', result: 'failed', rejectCode: 'PREREQ_NOT_PINNED', detail: null }, entry.out);
  assert.deepEqual([verdict.status, verdict.step, verdict.code], ['BOOTSTRAP_REFUSED', 'prereq', 'PREREQ_NOT_PINNED'], entry.out);
  // every step the entry can refuse also prints its ok line when it ends
  const text = fs.readFileSync(BOOT, 'utf8');
  const main = text.slice(text.indexOf('function Invoke-Bootstrap'));
  const refused = [...new Set([...main.matchAll(/Stop-Bootstrap '([a-z-]+)'/g)].map(m => m[1]))];
  assert.ok(refused.length >= 7, refused.join(','));
  // the launcher's step line is printed by Out-LauncherVerdict, with the launcher's own code (Fable ruling 11-20 "first install r4" 5(a))
  assert.match(text, /function Out-LauncherVerdict\(\$v, \$extra\) \{\n[^]*?Out-Step 'launcher' \$\(if \(\$done\)/);
  for (const s of refused) if (s === 'launcher') assert.match(main, /\n\s*Out-LauncherVerdict \$v /, 'bootstrap step launcher prints its line when it ends'); else assert.match(main, new RegExp(`Out-Step '${s}' (?:'ok'|\\$\\(if)`), `bootstrap step ${s} prints its line when it ends`);

  const TPL = path.join(RES, 'reinstall', 'launcher', 'template.ps1');
  const launcher = psLines(`$tokens = $null; $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile(${psLiteral(TPL)}, [ref]$tokens, [ref]$errors)
$f = @($ast.FindAll({ param($a) $a -is [Management.Automation.Language.FunctionDefinitionAst] -and $a.Name -ceq 'Write-StepLine' }, $true))
. ([scriptblock]::Create($f[0].Extent.Text))
$r = & { Write-StepLine 'install' 'ok' $null $null; 'the function value' }
Write-StepLine 'launcher' 'failed' 'INSTALL_NOT_COMPLETED' ([ordered]@{ exit = 1 })
'returned: ' + (@($r) -join '|')`);
  assert.equal(launcher.status, 0, launcher.out);
  // the launcher's lines also carry when they were printed: at (UTC) and ms (its own clock, null without one) (task 87d330d0)
  const stamped = launcher.lines.slice(0, 2).map(l => JSON.parse(l));
  assert.ok(stamped.every(l => /^\d{4}-\d\d-\d\dT[\d:.]+\+00:00$/.test(l.at) && 'ms' in l), launcher.out);
  assert.deepEqual(stamped.map(({ at, ms, ...rest }) => rest), [{ name: 'install', result: 'ok', rejectCode: null, detail: null },
    { name: 'launcher', result: 'failed', rejectCode: 'INSTALL_NOT_COMPLETED', detail: { exit: 1 } }], launcher.out);
  assert.equal(launcher.lines.at(-1), 'returned: the function value', 'a step line never becomes part of a function\'s value');
  const tpl = fs.readFileSync(TPL, 'utf8');
  // every launcher step runs through Invoke-LaunchStep (Register-LaunchSteps, task 9caf64ae): its start line, then an end line of its own
  // name, failed with its reject code when the step left one (test/launcher-verify-not-passed.test.mjs) or with the code it threw
  assert.match(tpl, /function Invoke-LaunchStep\(\[string\]\$__lsName\) \{\r?\n  Write-StepLine \$__lsName\r?\n[\s\S]{0,900}?\r?\n    Write-StepLine \$__lsName \$\(if \(\$__lsCode\) \{ 'failed' \} else \{ 'ok' \}\) \$__lsCode \$__lsDetail\r?\n/, 'every launcher step writes its start and an end of its own name');
  assert.match(tpl, /\nRegister-LaunchSteps\r?\n\r?\n#region main\r?\n/, 'the steps are registered once, after every function and before the main region');
  assert.doesNotMatch(tpl, /\$Done\.add_CollectionChanged\(\{[\s\S]{0,1200}\[Console\]::Out/, 'the progress handler only records: a step\'s line is its own end line');
  // a stop outside every step prints a Stop-Launch pair of its own first; inside a step that step's failed end carries the code
  assert.match(tpl, /function Stop-Launch\(\[string\]\$code, \$detail\) \{\r?\n(?:  #[^\n]*\r?\n)*  if \(-not \(Get-Variable LaunchStepDepth -Scope Script -ValueOnly -ErrorAction SilentlyContinue\) -and \(Test-Path -LiteralPath 'function:Write-StepLine'\)\) \{\r?\n    Write-StepLine 'Stop-Launch'\r?\n    Write-StepLine 'Stop-Launch' 'failed' \$code \$null\r?\n/, 'a stop outside every step prints its pair first');
});

// d81efffe: after the Owner's one UAC the reinstall either installs or refuses before anything is removed, naming every item at once,
// and the elevated stage writes the node's facts (K1-K9) into its Result file. The real bootstrap.ps1 and package-lifecycle.ps1 run in
// Windows PowerShell 5.1; every destructive function is stood in and every FleetResources root points into a temporary directory.
const D81_BOOT = path.join(RES, 'rollout', 'fleet', 'bootstrap.ps1');
const D81_LIFE = path.join(RES, 'rollout', 'fleet', 'package-lifecycle.ps1');
const D81_HEADLESS = path.join(RES, 'windows', 'companion-headless.ps1');
async function d81(body, { lifecycle = true } = {}) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'd81-'));
  try {
    const prelude = lifecycle ? `. ${psLiteral(D81_BOOT)}
. ${psLiteral(D81_LIFE)}
$Work = ${psLiteral(work)}
foreach ($k in @('ciRoot', 'controlRoot', 'journalRoot', 'evidenceRoot')) { $FleetResources[$k] = Join-Path $Work $k }
$script:FleetWriterWaitSeconds = 0
function Get-LocalUser { throw 'TEST_NO_LOCAL_USER' }` : `. ${psLiteral(D81_HEADLESS)}
$Work = ${psLiteral(work)}`;
    const r = psLines(`${prelude}\n${body}`);
    let last = null;
    try { last = JSON.parse(r.lines.at(-1)); } catch { /* the caller's assertion shows r.out */ }
    return { ...r, last };
  } finally { await removeTestDirectory(work); }
}

// The cleanup's stand-ins: the inventory, account, pin, hive and ownership facts are fixtures; every step that stops, removes or writes
// outside the temporary directory only records its name. The companion profile holds one WSL swap.vhdx of its own temp (stale residue).
const D81_CLEANUP = String.raw`
$global:calls = [Collections.Generic.List[string]]::new()
$global:sid = 'S-1-5-21-1-2-3-1009'
$global:profileDir = Join-Path $Work 'profile'
$global:swap = Join-Path $global:profileDir ('AppData\Local\Temp\' + [Guid]::NewGuid().ToString('D') + '\swap.vhdx')
[void][IO.Directory]::CreateDirectory((Split-Path -Parent $global:swap))
[IO.File]::WriteAllBytes($global:swap, [byte[]](1, 2, 3))
[void][IO.Directory]::CreateDirectory((Join-Path $FleetResources.ciRoot 'secrets'))
$global:unloadable = $false; $global:hiveLoaded = $false; $global:pin = $null; $global:fwBad = $false; $global:record = $null
$global:hold = $null; $global:keepHold = $false
$global:standing = @{ standing = @(); refusals = @() }
function Assert-FleetNoUpgradeInFlight { }
function Get-FleetInventory($Diagnostics) { @{ complete = $true; wsl = @(); residue = @(); unknown = @(); companionSid = $global:sid
  companionHiveUnloadable = $(if ($global:unloadable) { @{ sid = $global:sid; profileDirectory = $global:profileDir; evidence = @{ originalRc = 1 } } }) } }
function Get-FleetProductPaths { @() }
function Get-FleetProfileDirectory([string]$sid) { $global:profileDir }
function Get-FleetCompanionAccountFacts([string]$sid) { @{ comment = (Get-FleetCompanionPrepareCommentPrefix) + ' fixture'; administrator = $false; local = $true; caller = $false } }
function Get-FleetCompanionProfilePin([string]$sid) { $global:pin }
function Test-FleetHiveLoaded([string]$sid, [string]$profile) { $global:hiveLoaded }
function Test-FleetCompanionGhCarriage([string]$gh) { $true }
function Get-FleetServices { @() }
function Get-FleetFirewallRules { @([pscustomobject]@{ Name = 'fixture-rule' }) }
function Assert-FleetFirewallOwnership($rule) { if ($global:fwBad) { throw 'FLEET_FIREWALL_OWNERSHIP_REFUSED' } }
function Save-FleetConnectionCarriers($context) { Join-Path $FleetResources.journalRoot 'carry' }
function Stop-FleetWindowsWriters { $global:calls.Add('stop-writers') }
function Clear-FleetWslScratchTasks { $global:calls.Add('wsl-scratch') }
function Remove-FleetWslProducts { $global:calls.Add('wsl-products') }
function Remove-FleetWindowsRegistrations { $global:calls.Add('registrations') }
function Remove-FleetResidentRootAce { $global:calls.Add('ace') }
function Remove-FleetProductPaths { $global:calls.Add('product-paths') }
function Write-FleetLifecycleProgress { }
function Save-FleetCompanionHiveEvidence { $global:calls.Add('evidence') }
function Assert-FleetJournalRoot([string]$path) { [void][IO.Directory]::CreateDirectory($path) }
function Write-FleetJournalJson([string]$path, $value) { if ((Split-Path -Leaf $path) -ceq 'rebuild.json') { $global:record = $value } }
function Read-FleetCompanionProfileRebuildRecord($context) { $global:record }
$ctx = @{ operationId = ('a' * 32)
  rebuildCompanionProfile = { param($account, $expected) $global:calls.Add('verb'); throw 'TEST_VERB_REACHED' }
  checkCompanionGhOffline = { $global:calls.Add('gh-offline') }
  terminateCompanionDistribution = { param($row) $global:calls.Add('terminate'); if ($global:hold -and -not $global:keepHold) { $global:hold.Dispose(); $global:hold = $null } }
  checkCompanionSwitchStanding = { param($sid) $global:calls.Add('standing'); $global:standing }
  afterStopWriters = { $global:calls.Add('after-stop-writers') } }
# An Allow rule of the resident's service SID, inherited by the CI root from its parent (here the temporary directory).
function Set-D81InheritedAce {
  $di = [IO.DirectoryInfo]::new($Work)
  $acl = $di.GetAccessControl('Access')
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new((Get-FleetResidentSid)),
    [Security.AccessControl.FileSystemRights]::ReadAndExecute, [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit',
    [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow))
  $di.SetAccessControl($acl)
  $FleetResources.ciRoot = Join-Path $Work 'ci-inherited'
  [void][IO.Directory]::CreateDirectory((Join-Path $FleetResources.ciRoot 'secrets'))
  $rsid = Get-FleetResidentSid
  if (-not @(([IO.DirectoryInfo]::new($FleetResources.ciRoot)).GetAccessControl('Access').GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) |
      Where-Object { $_.IdentityReference.Value -ceq $rsid -and $_.IsInherited }).Count) { throw 'TEST_ACE_NOT_INHERITED' }
}
function Invoke-D81Cleanup {
  $r = [ordered]@{ threw = $null; code = $null }
  try { Invoke-FleetCleanup $ctx } catch { $r.threw = [string]$_.Exception.Message; $r.code = [string]$_.Exception.Data['StageFailureCode']; $r.refusals = @($_.Exception.Data['FleetRefusalLines']) }
  finally { if ($global:hold) { $global:hold.Dispose(); $global:hold = $null } }
  $r.calls = @($global:calls); $r.stale = @($ctx['staleSwapVhdx'] | Where-Object { $_ }); $r.swap = $global:swap
  $r.evidenceRoot = [IO.Directory]::Exists($FleetResources.evidenceRoot)
  ConvertTo-Json -InputObject $r -Compress -Depth 5
}`;

test('d81efffe 1: a first install whose companion switch refused names the switch code, its failed stage and every preflight refusal', { skip }, async () => {
  const r = await d81(`$a = Get-LauncherVerdict $true @{ status = 'R4_WINDOWS_REINSTALLED_VERIFIED_PAUSED'; companionHeadless = @{ status = 'COMPANION_HEADLESS_REFUSED'
  result = @{ failed = 'PREFLIGHT'; preflight = @{ refusals = @('COMPANION_ACCOUNT_BATCH_LOGON_DENIED', 'COMPANION_GH_CONFIG_MISSING') } } } }
$b = Get-LauncherVerdict $true @{ status = 'R4_WINDOWS_REINSTALLED_VERIFIED_PAUSED'; companionHeadless = @{ status = 'COMPANION_HEADLESS_FAILED'; error = 'WSL_IMPORT_FAILED: timeout after 600 s' } }
$c = Get-LauncherVerdict $true @{ status = 'R4_WINDOWS_REINSTALLED_VERIFIED_PAUSED'; companionHeadless = @{ status = 'COMPANION_HEADLESS_QUALIFIED' } }
ConvertTo-Json -InputObject @($a.code, $b.code, $c.status) -Compress`);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.last, ['COMPANION_HEADLESS_REFUSED:PREFLIGHT:COMPANION_ACCOUNT_BATCH_LOGON_DENIED,COMPANION_GH_CONFIG_MISSING',
    'COMPANION_HEADLESS_FAILED:WSL_IMPORT_FAILED', 'BOOTSTRAP_DONE'], r.out);
});

test('d81efffe 3: a preview receipt of the same acceptance under an earlier grant is stale and goes on; another acceptance is refused', { skip }, async () => {
  const r = await d81(`function T([string]$receipt, [int]$peers, [bool]$consent) {
  $preview = @{ archiveSha256 = 'arch'; acceptanceSha256 = 'ACC'; sealed = $true; healthyPeers = $peers; previewReceipt = 'g2.ACC' }
  $context = @{ archiveSha256 = 'arch'; acceptanceSha256 = 'ACC'; grantId = 'g2'; action = 'Reinstall' }
  try { Confirm-FleetStagePreview $preview $context $receipt $consent $null; @{ receipt = $context.previewReceipt; consent = $context.zeroNodeConsent } }
  catch { @{ threw = [string]$_.Exception.Message } }
}
ConvertTo-Json -InputObject @((T 'g1.ACC' 1 $false), (T 'g1.ACC' 0 $true), (T 'g1.OTHER' 1 $false), (T 'g2.ACC' 0 $false)) -Compress`);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.last, [{ receipt: 'g2.ACC', consent: false }, { receipt: 'g2.ACC', consent: true },
    { threw: 'FLEET_MAINTENANCE_PREVIEW_REFUSED' }, { threw: 'FLEET_MAINTENANCE_NEEDS_SOLE_NODE_CONSENT' }], r.out);
  // the function moved to package-lifecycle.ps1 (bootstrap.ps1's size guard), one definition only
  assert.match(fs.readFileSync(D81_LIFE, 'utf8'), /\nfunction Confirm-FleetStagePreview\(/);
  assert.doesNotMatch(fs.readFileSync(D81_BOOT, 'utf8'), /function Confirm-FleetStagePreview\b/);
});

test('d81efffe 2: the companion switch\'s account preflight is unchanged by the split into its standing part', { skip }, async () => {
  const r = await d81(`function Get-InjectVariables { @() }
$node = @{ ownerProfileDirectory = (Join-Path $Work 'node-profile') }
$f1 = ConvertFrom-Json '{"code":"ACCOUNT_FACTS","exists":true,"refusal":null,"rights":["SeBatchLogonRight"],"hardening":["NOT_HIDDEN"],"profileDirectory":"C:/other"}'
$a = Get-CompanionAccountPreflight $Work $node $f1 'x' 1 @{ threshold = 3; windowMinutes = 30 }
$b = Get-CompanionAccountPreflight $Work $node $null 'x' 0 @{ threshold = 0; windowMinutes = 0 }
ConvertTo-Json -InputObject @{ a = @($a.refusals); b = @($b.refusals) } -Compress`, { lifecycle: false });
  assert.equal(r.status, 0, r.out);
  const installed = ['COMPANION_GH_CONFIG_MISSING', 'COMPANION_HEADLESS_NOT_INSTALLED:bin\\WhimwrenCompanionSupervisor.exe',
    'COMPANION_HEADLESS_NOT_INSTALLED:config\\companion-launch.json', 'WSL_TARGET_REFUSED'];
  assert.deepEqual(r.last, { a: ['COMPANION_HEADLESS_DOMAIN_CREDS_DISABLED', 'COMPANION_LOCKOUT_MARGIN_INSUFFICIENT', 'COMPANION_ACCOUNT_NOT_HARDENED:NOT_HIDDEN',
    'COMPANION_ACCOUNT_PROFILE_NOT_THE_NODE_PROFILE', ...installed], b: ['COMPANION_ACCOUNT_MISSING', ...installed] }, r.out);
});

test('d81efffe 2: what prepare repairs is dropped from the standing refusals, the rest kept (NOT_HARDENED item by item)', { skip }, async () => {
  const r = await d81(`$f = ConvertFrom-Json '{"code":"ACCOUNT_FACTS","exists":true,"refusal":null,"rights":["SeBatchLogonRight","SeDenyBatchLogonRight"],"hardening":["NOT_HIDDEN","PASSWORD_EXPIRES","NETWORK_LOGON_NOT_DENIED"]}'
$s = @(Get-CompanionAccountStandingRefusals $f 0 @{ threshold = 0; windowMinutes = 0 })
$m = @(Get-CompanionAccountStandingRefusals $null 0 @{ threshold = 0; windowMinutes = 0 })
ConvertTo-Json -InputObject @{ standing = $s; kept = @(Select-CompanionStandingNotRepaired $s); missing = @(Select-CompanionStandingNotRepaired $m)
  hidden = @(Select-CompanionStandingNotRepaired @('COMPANION_ACCOUNT_NOT_HARDENED:NOT_HIDDEN,GROUPS_NOT_USERS_ONLY', 'COMPANION_HEADLESS_DOMAIN_CREDS_DISABLED')) } -Compress`, { lifecycle: false });
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.last, {
    standing: ['COMPANION_ACCOUNT_BATCH_LOGON_DENIED', 'COMPANION_ACCOUNT_NOT_HARDENED:NOT_HIDDEN,PASSWORD_EXPIRES,NETWORK_LOGON_NOT_DENIED'],
    kept: ['COMPANION_ACCOUNT_BATCH_LOGON_DENIED', 'COMPANION_ACCOUNT_NOT_HARDENED:PASSWORD_EXPIRES'], missing: [],
    // R2: GROUPS_NOT_USERS_ONLY is not repaired by prepare, so it survives the filter inside its NOT_HARDENED item
    hidden: ['COMPANION_ACCOUNT_NOT_HARDENED:GROUPS_NOT_USERS_ONLY', 'COMPANION_HEADLESS_DOMAIN_CREDS_DISABLED'] }, r.out);
  // the table is what PrepareAccountSteps repairs, read against the registrar's own text
  const cs = fs.readFileSync(path.join(RES, 'windows', 'CompanionTaskRegistrar.cs'), 'utf8');
  const steps = cs.slice(cs.indexOf('PrepareAccountSteps'));
  assert.match(steps, /NetLocalGroupAddMembers\(null, GroupName\("S-1-5-32-545"\)/, 'prepare joins the account to Users');
  assert.match(steps, /AddRights\(sid, new\[\] \{ "SeBatchLogonRight", "SeDenyNetworkLogonRight", "SeDenyRemoteInteractiveLogonRight" \}\)/, 'prepare grants these three rights');
  assert.match(steps, /problems\.Remove\("NOT_HIDDEN"\)/, 'prepare hides the account itself');
  assert.match(cs, /if \(!r\.Contains\("SeDenyNetworkLogonRight"\)\) o\.Add\("NETWORK_LOGON_NOT_DENIED"\);/);
  assert.match(cs, /if \(!r\.Contains\("SeDenyRemoteInteractiveLogonRight"\)\) o\.Add\("RDP_LOGON_NOT_DENIED"\);/);
  const table = fs.readFileSync(D81_HEADLESS, 'utf8').match(/\n\$CompanionPreflightRepairedByPrepare = @\(([^)]*)\)/);
  assert.ok(table, 'the table is in companion-headless.ps1');
  const entries = [...table[1].matchAll(/'([A-Z_]+)'/g)].map(m => m[1]).sort();
  assert.deepEqual(entries, ['COMPANION_ACCOUNT_BATCH_LOGON_RIGHT_MISSING', 'COMPANION_ACCOUNT_MISSING',
    'NETWORK_LOGON_NOT_DENIED', 'NOT_HIDDEN', 'RDP_LOGON_NOT_DENIED']);
  // R2: GROUPS_NOT_USERS_ONLY is refused before the cleanup, so it is not in the table prepare repairs against
  assert.ok(!entries.includes('GROUPS_NOT_USERS_ONLY'), 'GROUPS_NOT_USERS_ONLY is not in the table');
});

test('d81efffe 2: the reinstall reads the switch\'s standing through companion-headless.ps1 and refuses it before stopping anything', { skip }, async () => {
  const wired = await d81(`$stageDir = Join-Path $Work 'stage'
$global:seen = @()
$withCompanionBuild = {
  param($work)
  . ${psLiteral(D81_HEADLESS)}
  function Get-CompanionAccountFacts([string]$root, [string]$sid, [string]$registrar) { $global:seen += ,@($root, $sid, $registrar)
    ConvertFrom-Json '{"code":"ACCOUNT_FACTS","exists":true,"refusal":null,"rights":["SeBatchLogonRight","SeDenyBatchLogonRight"],"hardening":["NOT_HIDDEN","GROUPS_NOT_USERS_ONLY","PASSWORD_EXPIRES"],"profileDirectory":"C:/x"}' }
  function Get-CompanionDomainCredsDisabled { 0 }
  function Get-LockoutPolicy { @{ threshold = 0; windowMinutes = 0 } }
  & $work @{ registrar = @{ exe = 'fixture-registrar.exe' } }
}
$c = @{}
Set-FleetCompanionLifecycleSeams $c $withCompanionBuild
$a = & $c.checkCompanionSwitchStanding 'S-1-5-21-1-2-3-1009'
$b = & $c.checkCompanionSwitchStanding ''
ConvertTo-Json -InputObject @{ a = $a; b = $b; seen = $global:seen; stage = $stageDir } -Compress -Depth 5`);
  assert.equal(wired.status, 0, wired.out);
  assert.deepEqual(wired.last?.a, { standing: ['COMPANION_ACCOUNT_BATCH_LOGON_DENIED', 'COMPANION_ACCOUNT_NOT_HARDENED:NOT_HIDDEN,GROUPS_NOT_USERS_ONLY,PASSWORD_EXPIRES'],
    refusals: ['COMPANION_ACCOUNT_BATCH_LOGON_DENIED', 'COMPANION_ACCOUNT_NOT_HARDENED:GROUPS_NOT_USERS_ONLY,PASSWORD_EXPIRES'] }, wired.out);
  assert.deepEqual(wired.last.b, { standing: ['COMPANION_ACCOUNT_MISSING'], refusals: [] }, 'without the account only the machine policies are judged');
  assert.deepEqual(wired.last.seen, [[wired.last.stage, 'S-1-5-21-1-2-3-1009', 'fixture-registrar.exe']], wired.out);

  const refused = await d81(`${D81_CLEANUP}
$global:standing = @{ standing = @('COMPANION_ACCOUNT_BATCH_LOGON_DENIED'); refusals = @('COMPANION_ACCOUNT_BATCH_LOGON_DENIED') }
Invoke-D81Cleanup`);
  assert.equal(refused.status, 0, refused.out);
  assert.equal(refused.last?.threw, 'COMPANION_SWITCH_STANDING_REFUSED:COMPANION_ACCOUNT_BATCH_LOGON_DENIED', refused.out);
  assert.deepEqual(refused.last.calls, ['standing'], 'nothing stopped, no distribution ended');
});

test('d81efffe 9: the cleanup preflight judges every item and refuses once, naming them all, before anything is stopped', { skip }, async () => {
  const r = await d81(`${D81_CLEANUP}
$global:standing = @{ standing = @('COMPANION_HEADLESS_DOMAIN_CREDS_DISABLED'); refusals = @('COMPANION_HEADLESS_DOMAIN_CREDS_DISABLED') }
$global:unloadable = $true
$global:pin = 'C:/elsewhere'
$global:fwBad = $true
$global:cleanupDir = Join-Path $Work 'companion-wsl-dir'
[void][IO.Directory]::CreateDirectory($global:cleanupDir)
[IO.File]::WriteAllBytes((Join-Path $global:cleanupDir 'd81-extra-file.bin'), [byte[]](9))
function Get-FleetInventory($Diagnostics) { @{ complete = $true; wsl = @(); residue = @(); unknown = @(); companionSid = $global:sid
  companionWsl = @{ companionSid = $global:sid; stage = 'qualified'; target = (Join-Path $Work 'no-such-target') }
  companionHiveUnloadable = $(if ($global:unloadable) { @{ sid = $global:sid; profileDirectory = $global:profileDir; evidence = @{ originalRc = 1 } } }) } }
function Get-FleetRecordedCompanionCleanupDirectory($record, $allowed) { $global:cleanupDir }
Set-D81InheritedAce
Invoke-D81Cleanup`);
  assert.equal(r.status, 0, r.out);
  assert.equal(r.last?.code, 'FLEET_CLEANUP_PREFLIGHT_REFUSED:COMPANION_PROFILE_REBUILD_REFUSED:PROFILE_PIN_DIFFERS;FLEET_FIREWALL_OWNERSHIP_REFUSED;' +
    'COMPANION_SWITCH_STANDING_REFUSED:COMPANION_HEADLESS_DOMAIN_CREDS_DISABLED;FLEET_RESIDENT_ACE_INHERITED;FLEET_WSL_CLEANUP_ENTRY_REFUSED', r.out);
  assert.ok(r.last.threw.startsWith(r.last.code + ' items=['), r.out);
  // R3: the refused entries the cleanup-entry item carries stay in the one answer, not only its code
  assert.ok(r.last.refusals.some(l => l.includes('d81-extra-file.bin')), r.out);
  assert.ok(!r.last.calls.includes('stop-writers') && !r.last.calls.includes('terminate'), r.out);
});

test('d81efffe 9: an incomplete inventory is one refusal among the rest, the facts-free items still judged, before anything is stopped', { skip }, async () => {
  const r = await d81(`${D81_CLEANUP}
function Get-FleetInventory($Diagnostics) { @{ complete = $false; wsl = @(); residue = @(); unknown = @('COMPANION_WSL'); companionSid = $global:sid } }
Set-D81InheritedAce
Invoke-D81Cleanup`);
  assert.equal(r.status, 0, r.out);
  assert.equal(r.last?.code, 'FLEET_CLEANUP_PREFLIGHT_REFUSED:FLEET_LOCAL_INVENTORY_INCOMPLETE:COMPANION_WSL;FLEET_RESIDENT_ACE_INHERITED', r.out);
  assert.ok(r.last.calls.includes('standing'), 'the facts-free standing item was still judged');
  assert.ok(!r.last.calls.includes('stop-writers') && !r.last.calls.includes('terminate'), r.out);
});

test('d81efffe 5: a resident rule the CI root inherits refuses in the preflight, before the writers stop and the distribution goes', { skip }, async () => {
  const r = await d81(`${D81_CLEANUP}
Set-D81InheritedAce
Invoke-D81Cleanup`);
  assert.equal(r.status, 0, r.out);
  assert.equal(r.last?.threw, 'FLEET_RESIDENT_ACE_INHERITED', r.out);
  assert.ok(!r.last.calls.includes('stop-writers') && !r.last.calls.includes('wsl-products'), r.out);
});

test('d81efffe 4: a swap.vhdx held open is judged again after the writers stop and the companion distribution ends', { skip }, async () => {
  // freed by the terminate: no refusal, the disk goes with the profile as stale residue, the rebuild goes on to its verb
  const freed = await d81(`${D81_CLEANUP}
$global:unloadable = $true
$global:hold = [IO.File]::Open($global:swap, 'Open', 'ReadWrite', 'None')
Invoke-D81Cleanup`);
  assert.equal(freed.status, 0, freed.out);
  assert.equal(freed.last?.threw, 'TEST_VERB_REACHED', freed.out);
  assert.deepEqual(freed.last.calls.filter(c => c !== 'standing'), ['stop-writers', 'after-stop-writers', 'terminate', 'evidence', 'verb'], freed.out);
  assert.deepEqual(freed.last.stale, [freed.last.swap], freed.out);
  // still held, and the hive still loaded: one refusal names both, before the evidence and the profile are touched
  const held = await d81(`${D81_CLEANUP}
$global:unloadable = $true; $global:hiveLoaded = $true; $global:keepHold = $true
$global:hold = [IO.File]::Open($global:swap, 'Open', 'ReadWrite', 'None')
Invoke-D81Cleanup`);
  assert.equal(held.status, 0, held.out);
  assert.equal(held.last?.code, 'COMPANION_PROFILE_REBUILD_REFUSED:VHDX_IN_USE,HIVE_STILL_LOADED', held.out);
  assert.ok(held.last.threw.includes(JSON.stringify(held.last.swap).slice(1, -1)), held.out);
  assert.deepEqual(held.last.calls.filter(c => c !== 'standing'), ['stop-writers', 'after-stop-writers', 'terminate'], held.out);
  assert.equal(held.last.evidenceRoot, false, held.out);
});

test('d81efffe 4: a resumed rebuild (rebuild.json carried, rebuilt.json absent) re-judges the loaded hive before the verb runs', { skip }, async () => {
  const r = await d81(`${D81_CLEANUP}
$global:record = @{ sid = $global:sid; profileDirectory = $global:profileDir; ghPresent = $false; directories = @(); files = @() }
$global:hiveLoaded = $true
Invoke-D81Cleanup`);
  assert.equal(r.status, 0, r.out);
  assert.equal(r.last?.code, 'COMPANION_PROFILE_REBUILD_REFUSED:HIVE_STILL_LOADED', r.out);
  assert.deepEqual(r.last.calls.filter(c => c !== 'standing'), ['stop-writers', 'after-stop-writers', 'terminate'], r.out);
  assert.equal(r.last.evidenceRoot, false, r.out);
});

test('d81efffe 6: an install the switch did not qualify is retried through the cleanup preflight, the removal gate and the cleanup', { skip }, async () => {
  const r = await d81(`$global:calls = [Collections.Generic.List[string]]::new()
$global:cleanupStates = [Collections.Generic.Queue[string]]::new([string[]]@('pending', 'pending', 'complete'))
$realState = \${function:Get-FleetStepState}
function Get-FleetStepState([string]$step, $context) { if ($step -ceq 'cleanup') { $global:calls.Add('state-cleanup'); return $global:cleanupStates.Dequeue() }; & $realState $step $context }
function Invoke-FleetCleanupPreflight($c) { $global:calls.Add('preflight') }
function Invoke-FleetMaintenance([string]$Phase, $Context) { $global:calls.Add($Phase); @{ ok = $true } }
function Assert-FleetRemovalGate($gate, $c) { $global:calls.Add('removal-gate') }
function Invoke-FleetCleanup($c) { $global:calls.Add('cleanup') }
$ctx = @{ operationId = ('a' * 32); sourceSha256 = 'src'; retryingInstall = $true; cleanupStateCause = $null; drainProgress = $null
  observeInstall = { param($c) $global:calls.Add('observe'); $null }
  install = { param($c) $global:calls.Add('install'); @{ sourceSha256 = 'src' } } }
$state = Get-FleetStepState 'install' $ctx
Invoke-FleetStep 'install' $ctx
ConvertTo-Json -InputObject @{ state = $state; calls = @($global:calls); fresh = $ctx['requireFreshDrain'] } -Compress`);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.last, { state: 'pending', fresh: true, calls: ['observe', 'state-cleanup', 'preflight', 'before-remove', 'removal-gate', 'state-cleanup', 'cleanup', 'state-cleanup', 'install'] }, r.out);
});

const D81_THROWING = ['Get-FleetInventory', 'Get-FleetProfileDirectory', 'Get-FleetCompanionAccountFacts', 'Get-FleetCompanionProfilePin', 'Test-FleetHiveLoaded',
  'Assert-FleetNoUpgradeInFlight', 'Get-FleetServices', 'Get-FleetFirewallRules', 'Get-FleetResidentRootAceRules', 'Get-FleetProfileVhdxScan',
  'Initialize-FleetHiveLoader', 'Read-FleetConnectionJson', 'Get-LauncherVerdict'];
test('d81efffe 7: the elevated facts keep every key, each item not ok, when every reading fails', { skip }, async () => {
  const stubs = D81_THROWING.map(n => `function ${n} { throw 'TEST_STUB_THROWS' }`).join('\n');
  const r = await d81(String.raw`${stubs}
[void][IO.Directory]::CreateDirectory((Join-Path $FleetResources.journalRoot ('connection-' + ('a' * 32))))
[IO.File]::WriteAllText((Join-Path $FleetResources.journalRoot ('connection-' + ('a' * 32) + '\metadata.json')), '{}')
[IO.File]::WriteAllText((Join-Path $FleetResources.journalRoot 'launcher-x.jsonl'), '{"status":"R4_WINDOWS_REINSTALLED_VERIFIED_PAUSED"}')
Get-FleetElevatedFactsLine @{ checkCompanionSwitchStanding = { throw 'TEST_STUB_THROWS' } }`);
  assert.equal(r.status, 0, r.out);
  assert.equal(r.lines.length, 1, 'one line');
  const f = r.last;
  assert.deepEqual(Object.keys(f), ['contract', 'at', 'node', 'launcher', 'connection', 'swap', 'standing', 'ace', 'gh'], r.out);
  assert.equal(f.contract, 'whimwren.independent-ci.elevated-facts/1');
  assert.ok(!('status' in f), 'Read-StageResult never takes it for a stage result');
  assert.deepEqual(Object.keys(f.node), ['inventory', 'hive', 'profileVhdx', 'companionAccount', 'profilePin', 'hiveLoaded', 'upgradeRefusal', 'ownership', 'ciRoot', 'journalRoot'], r.out);
  for (const k of ['inventory', 'hive', 'profileVhdx', 'companionAccount', 'profilePin', 'hiveLoaded', 'upgradeRefusal']) assert.equal(f.node[k].ok, false, k);
  for (const k of ['launcher', 'connection', 'swap', 'standing', 'ace', 'gh']) assert.equal(f[k].ok, false, k);
  assert.deepEqual([f.node.inventory.code, f.node.upgradeRefusal.code, f.launcher.code, f.connection.code, f.standing.code, f.ace.code],
    Array(6).fill('TEST_STUB_THROWS'), r.out);
  assert.deepEqual([f.node.ownership.services[0].ok, f.node.ownership.firewall[0].ok], [false, false], r.out);
});

test('d81efffe 7: the elevated facts carry K1-K9 and no token, key or file content', { skip }, async () => {
  const r = await d81(String.raw`$sid = 'S-1-5-21-1-2-3-1009'
$profileDir = Join-Path $Work 'profile'
$hosts = Join-Path $profileDir $FleetResources.companionLogin
[void][IO.Directory]::CreateDirectory((Split-Path -Parent $hosts))
[IO.File]::WriteAllText($hosts, ('github.com:' + [char]10 + '    oauth_token: gho_D81FIXTURESECRETVALUE0001' + [char]10))
$gitconfig = Join-Path (Get-FleetCompanionGhDirectory $profileDir) 'home\.gitconfig'
[void][IO.Directory]::CreateDirectory((Split-Path -Parent $gitconfig))
[IO.File]::WriteAllText($gitconfig, 'D81GITCONFIGCONTENT')
$swap = Join-Path $profileDir ('AppData\Local\Temp\' + [Guid]::NewGuid().ToString('D') + '\swap.vhdx')
[void][IO.Directory]::CreateDirectory((Split-Path -Parent $swap))
[IO.File]::WriteAllBytes($swap, [byte[]](1, 2, 3))
$carry = Join-Path $FleetResources.journalRoot ('connection-' + ('a' * 32))
[void][IO.Directory]::CreateDirectory($carry)
[IO.File]::WriteAllText((Join-Path $carry 'metadata.json'), '{"companionWsl":{"vhdxDirectory":"D:/wsl/companion"},"rpcSite":"site-d81","d81TokenKeyName":"D81TOKENVALUE"}')
[IO.File]::WriteAllText((Join-Path $carry 'admission.json'), 'D81ADMISSIONCONTENT')
[IO.File]::WriteAllText((Join-Path $FleetResources.journalRoot 'launcher-x.jsonl'), ('{"name":"install","stdout":"D81STDOUTSECRET"}' + [Environment]::NewLine +
  '{"status":"R4_WINDOWS_REINSTALLED_VERIFIED_PAUSED","companionHeadless":{"status":"COMPANION_HEADLESS_REFUSED","result":{"failed":"PREFLIGHT","preflight":{"refusals":["COMPANION_GH_CONFIG_MISSING"]}}}}'))
[void][IO.Directory]::CreateDirectory((Join-Path $FleetResources.ciRoot 'resident-uninstalled-20261207'))
function Get-FleetInventory($Diagnostics) { @{ complete = $true; residue = @(); unknown = @(); companionSid = $sid
  wsl = @(@{ name = 'whimwren-companion'; kind = 'dedicated'; ownerSid = $sid; basePath = 'D:\wsl\companion' }) } }
function Get-FleetProfileDirectory([string]$s) { $profileDir }
function Initialize-FleetHiveLoader { }
function Invoke-FleetRegLoadAppKey([string]$hive, [int]$desired) { @{ rc = 32; handle = $null } }
function Get-FleetCompanionAccountFacts([string]$s) { @{ comment = 'fixture'; administrator = $false; local = $true; caller = $false } }
function Get-FleetCompanionProfilePin([string]$s) { $profileDir }
function Test-FleetHiveLoaded([string]$s, [string]$p) { $false }
function Assert-FleetNoUpgradeInFlight { }
function Get-FleetServices { @() }
function Get-FleetFirewallRules { @() }
Get-FleetElevatedFactsLine @{ checkCompanionSwitchStanding = { param($s) @{ standing = @('COMPANION_ACCOUNT_BATCH_LOGON_DENIED'); refusals = @('COMPANION_ACCOUNT_BATCH_LOGON_DENIED') } } }`);
  assert.equal(r.status, 0, r.out);
  const text = r.lines.at(-1) ?? '';
  for (const secret of ['gho_D81FIXTURESECRETVALUE0001', 'oauth_token', 'D81GITCONFIGCONTENT', 'D81TokenKeyName', 'D81TOKENVALUE', 'D81ADMISSIONCONTENT', 'D81STDOUTSECRET']) {
    assert.ok(!text.toLowerCase().includes(secret.toLowerCase()), `${secret} is not in the facts`);
  }
  const f = r.last;
  assert.equal(f?.launcher?.switchCode, 'COMPANION_HEADLESS_REFUSED:PREFLIGHT:COMPANION_GH_CONFIG_MISSING', `K1 ${r.out}`);
  assert.equal(f.launcher.file, 'launcher-x.jsonl');
  assert.deepEqual([f.connection.companionWsl, f.connection.rpcSite, [...f.connection.files].sort()],
    [{ vhdxDirectory: 'D:/wsl/companion' }, 'site-d81', ['admission.json', 'metadata.json']], 'K2');
  assert.deepEqual(f.swap.paths.map(p => [p.stale, p.state]), [[true, 'free']], 'K3');
  assert.equal(typeof f.swap.vmmemWsl, 'boolean', 'K3');
  assert.equal(f.node.profilePin.profileDirectory, f.node.hive.profileDirectory, 'K4');
  assert.equal(f.node.hive.rc, 32);
  assert.deepEqual(f.standing.refusals, ['COMPANION_ACCOUNT_BATCH_LOGON_DENIED'], 'K5');
  assert.deepEqual([f.ace.ok, f.ace.rules, f.ace.keptRoots], [true, [], ['resident-uninstalled-20261207']], 'K6');
  assert.deepEqual([f.gh.hostsYml, f.gh.gitconfig], [true, true], 'K8');
  assert.deepEqual(f.node.inventory.wsl, [{ name: 'whimwren-companion', kind: 'dedicated', ownerSid: 'S-1-5-21-1-2-3-1009', basePath: 'D:\\wsl\\companion' }], 'K9');
});

test('d81efffe 7: the elevated stage writes the facts line before any routing refusal (FLEET_REINSTALL_REQUIRES_PREVIEW among them)', { skip }, async () => {
  const r = await d81(`$tokens = $null; $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile(${psLiteral(D81_BOOT)}, [ref]$tokens, [ref]$errors)
$d81Fn = $ast.Find({ param($a) $a -is [Management.Automation.Language.FunctionDefinitionAst] -and $a.Name -ceq 'Invoke-Stage' }, $true)
$facts = @($d81Fn.FindAll({ param($a) $a -is [Management.Automation.Language.CommandAst] -and $a.GetCommandName() -ceq 'Add-ResultLine' -and $a.Extent.Text -clike '*(Get-FleetElevatedFactsLine $context)*' }, $true))
$seams = @($d81Fn.FindAll({ param($a) $a -is [Management.Automation.Language.CommandAst] -and $a.GetCommandName() -ceq 'Set-FleetCompanionLifecycleSeams' }, $true))
$journal = @($d81Fn.FindAll({ param($a) $a -is [Management.Automation.Language.AssignmentStatementAst] -and $a.Left.Extent.Text -ceq '$journalRoot' }, $true))
$preview = @($d81Fn.FindAll({ param($a) $a -is [Management.Automation.Language.StringConstantExpressionAst] -and $a.Value -ceq 'FLEET_REINSTALL_REQUIRES_PREVIEW' }, $true))
$out = Join-Path $Work 'result.jsonl'
$context = @{}
function Get-FleetNodeFacts { [ordered]@{ fixture = $true } }
if ($facts.Count -eq 1) { Invoke-Expression $facts[0].Extent.Text }
$lines = @($(if ([IO.File]::Exists($out)) { [IO.File]::ReadAllLines($out) }))
ConvertTo-Json -InputObject @{ facts = @($facts | ForEach-Object { $_.Extent.StartOffset }); seams = @($seams | ForEach-Object { $_.Extent.StartOffset })
  journal = @($journal | ForEach-Object { $_.Extent.StartOffset }); preview = @($preview | ForEach-Object { $_.Extent.StartOffset }); lines = $lines; errors = $errors.Count } -Compress`);
  assert.equal(r.status, 0, r.out);
  const p = r.last;
  assert.equal(p?.errors, 0, r.out);
  assert.equal(p.facts.length, 1, 'one facts line in Invoke-Stage');
  assert.equal(p.seams.length, 1, r.out);
  assert.ok(p.seams[0] < p.facts[0], 'after the lifecycle seams are wired (the standing seam)');
  assert.ok(p.journal.length >= 1 && p.facts[0] < Math.min(...p.journal), 'before $journalRoot, where the routing refusals start');
  assert.ok(p.preview.length >= 1 && p.preview.every(o => o > p.facts[0]), 'FLEET_REINSTALL_REQUIRES_PREVIEW is refused after it');
  assert.equal(p.lines.length, 1, r.out);
  const line = JSON.parse(p.lines[0]);
  assert.equal(line.contract, 'whimwren.independent-ci.elevated-facts/1');
  assert.deepEqual(line.node, { fixture: true });
  assert.ok(!('status' in line), r.out);
});
