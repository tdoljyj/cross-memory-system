// Task d8cca54f (PR-1): the generic package's name is g + six digits (old) or g + year + MMDDHHMMSS in Beijing time (new, no upper limit).
// JavaScript has one parser (src/selfcheck.mjs); fetch.mjs (no imports) and the PowerShell, C# and Python readers carry the same
// expression as a literal. This file keeps them equal and runs the PowerShell readers on old, new and 100-digit names.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as selfcheck from '../../src/selfcheck.mjs';

const resident = fileURLToPath(new URL('../../', import.meta.url));
const checkout = path.resolve(resident, '..', '..');
const powershell = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const SPELLED = ['g000037', 'g20261205000900', 'g99991231235959', 'g100000101000000', `g1${'0'.repeat(90)}0101000000`];
const REFUSED = ['g1000000', 'g000000', 'g20261305000000', 'g020261205000900', 'g20261205240000', 'g00036', 'G20261205000900'];

test('同一正则字面量：fetch.mjs 与 selfcheck.mjs 对同一批写法同判，且语法体一字不差', () => {
  const fetchSource = fs.readFileSync(path.join(resident, 'rollout', 'fleet', 'fetch.mjs'), 'utf8');
  const literal = /const PACKAGE = (\/.*\/);/.exec(fetchSource);
  assert.ok(literal, 'fetch.mjs keeps its own copy (it has no imports)');
  assert.equal(literal[1], `/^${selfcheck.PACKAGE_VERSION_BODY}$/`);
  const copy = new RegExp(literal[1].slice(1, -1));
  for (const version of [...SPELLED, ...REFUSED]) {
    assert.equal(copy.test(version), selfcheck.PACKAGE_VERSION.test(version), version);
    assert.equal(copy.test(version), selfcheck.packageGenerationOf(version) !== null, version);
  }
});

test('各读者的源码带同一语法体（bootstrap、package-lifecycle、install-resident、generate.py）', () => {
  const body = selfcheck.PACKAGE_VERSION_BODY;
  for (const file of [['rollout', 'fleet', 'bootstrap.ps1'], ['rollout', 'fleet', 'package-lifecycle.ps1'], ['windows', 'install-resident.ps1'], ['reinstall', 'launcher', 'generate.py']]) {
    assert.ok(fs.readFileSync(path.join(resident, ...file), 'utf8').includes(body), file.join('/'));
  }
});

function pwsh(script) {
  const run = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr + run.stdout);
  return JSON.parse(run.stdout.trim().split(/\r?\n/).at(-1));
}
const quote = value => `'${String(value).replaceAll("'", "''")}'`;
const load = (file, names) => `foreach ($n in @(${names.map(quote).join(',')})) {
  $tokens = $null; $errors = $null
  $ast = [Management.Automation.Language.Parser]::ParseFile(${quote(file)}, [ref]$tokens, [ref]$errors)
  if ($errors.Count) { throw ($errors.Message -join '; ') }
  $found = @($ast.FindAll({ param($x) $x -is [Management.Automation.Language.FunctionDefinitionAst] -and $x.Name -ceq $n }, $true))
  if ($found.Count -ne 1) { throw ('FUNCTION:' + $n) }
  . ([scriptblock]::Create($found[0].Extent.Text))
}`;

test('bootstrap.ps1 的过期重装批准：接受新旧写法和 100 位版本，拒绝非规范写法', { skip: process.platform !== 'win32' }, () => {
  const hex = c => c.repeat(64), uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const script = [
    "$ErrorActionPreference = 'Stop'; Set-StrictMode -Version 2.0",
    load(path.join(resident, 'rollout', 'fleet', 'bootstrap.ps1'), ['Get-Key', 'Read-FleetStaleReinstallApproval']),
    "function Test-SafePath([string]$p) { $true }; function Get-FleetRecoveryPathItem($i) {}; function Assert-FleetDeliveryTrust($i) {}",
    'function Read-FleetRecoveryEvidence($f, $limit) { @{ value = $script:approval } }',
    "$FleetDebugRoot = 'C:\\fleet\\debug'; $operation = " + quote(uuid(9)) + '; $operator = ' + quote('S-1-5-21-1-2-3-1001'),
    `$path = 'C:\\fleet\\debug\\recovery\\' + $operation + '\\approval.json'`,
    `$results = foreach ($version in ${SPELLED.concat(REFUSED.filter(v => !v.includes('\n'))).map(quote).join(',')}) {`,
    `  $script:approval = @{ contract = 'clued.independent-ci.stale-reinstall-approval/1'; operatorSid = $operator; journalId = ('a' * 32)`,
    `    maintenanceOperationId = $operation; bindingGeneration = 1; zeroNodeConsent = $false; nodeId = ${quote(uuid(1))}; bindingId = ${quote(uuid(2))}`,
    `    previousOperationId = $null; previousDrainReceiptId = $null; sourceSha256 = ${quote(hex('1'))}; bootstrapSha256 = ${quote(hex('2'))}`,
    `    sumsSha256 = ${quote(hex('3'))}; firstInstallSumsSha256 = ${quote(hex('4'))}`,
    `    targetFingerprint = @{ archive_sha256 = ${quote(hex('5'))}; acceptance_sha256 = ${quote(hex('6'))}; request_sha256 = ${quote(hex('7'))}`,
    `      grant_id = ${quote(uuid(3))}; receipt_id = ${quote(uuid(4))}; version = $version; repository = 'o/r'; accepted_at = '2026-12-05T00:00:00Z' } }`,
    "  $ok = $true; try { [void](Read-FleetStaleReinstallApproval $path $operator) } catch { $ok = $false }",
    '  @{ version = $version; ok = $ok }',
    '}',
    '@($results) | ConvertTo-Json -Compress',
  ].join('\n');
  const answers = Object.fromEntries([].concat(pwsh(script)).map(r => [r.version, r.ok]));
  for (const version of SPELLED) assert.equal(answers[version], true, version);
  for (const version of REFUSED.filter(v => !v.includes('\n'))) assert.equal(answers[version], false, version);
});

test('package-lifecycle.ps1 的调试上下文：基准接受文件为新旧写法和 100 位版本时通过，非规范写法拒绝', { skip: process.platform !== 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-package-version-'));
  try {
    const hex = c => c.repeat(64);
    const refs = { sourceAcceptanceRef: 'r' };
    const input = path.join(dir, 'input.json');
    fs.writeFileSync(input, JSON.stringify({ contract: 'clued.independent-ci.fleet-debug-input/1', firstInstallKitSha256: hex('9'), fleetRefs: refs }));
    const bases = Object.fromEntries(SPELLED.concat(REFUSED.filter(v => !v.includes('\n'))).map((version, i) => {
      const file = path.join(dir, `base-${i}.json`);
      fs.writeFileSync(file, JSON.stringify({ contract: 'clued.independent-ci.fleet-node-acceptance/1', version, archive_sha256: hex('a'),
        cluedDecision: 'grant-1', repository: 'o/r', firstInstallKitSha256: hex('9'), fleetRefs: refs }));
      return [version, file];
    }));
    const script = [
      "$ErrorActionPreference = 'Stop'; Set-StrictMode -Version 2.0",
      '[void][Reflection.Assembly]::Load(\'System.Web.Extensions, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35\')',
      load(path.join(resident, 'rollout', 'fleet', 'bootstrap.ps1'), ['Get-Key', 'Sha256File']),
      load(path.join(resident, 'rollout', 'fleet', 'package-lifecycle.ps1'), ['Set-FleetDebugContext']),
      '$bases = New-Object Collections.Hashtable ([StringComparer]::Ordinal)',   // case matters: g... and G... are two names
      ...Object.entries(bases).map(([v, f]) => `$bases[${quote(v)}] = ${quote(f)}`),
      '$results = foreach ($version in $bases.Keys) {',
      "  $context = @{ grantId = 'grant-1'; repository = 'o/r' }",
      '  $ok = $true; try { Set-FleetDebugContext $context ' + quote(input) + ' $bases[$version] } catch { $ok = $false }',
      '  @{ version = $version; ok = $ok }',
      '}',
      '@($results) | ConvertTo-Json -Compress',
    ].join('\n');
    const answers = Object.fromEntries([].concat(pwsh(script)).map(r => [r.version, r.ok]));
    for (const version of SPELLED) assert.equal(answers[version], true, version);
    for (const version of REFUSED.filter(v => !v.includes('\n'))) assert.equal(answers[version], false, version);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

