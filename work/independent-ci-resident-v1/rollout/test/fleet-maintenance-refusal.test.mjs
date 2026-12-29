// Task 928b1d76: a maintenance request refused by the node keeps its one top-level code (FLEET_MAINTENANCE_SUBJECT_REFUSED),
// and every check that did not hold is listed at once (exception Data 'FleetRefusalChecks'), carried into the
// Invoke-FleetMaintenance answer, the stage failure (codes, refusals) and the debug evidence projection. Before this task the
// judgement threw on the first of up to seven folded conditions, so a reply from another Grant (cross-grant) read the same as
// a reply from another node.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const fleet = fileURLToPath(new URL('../fleet/', import.meta.url));
const powershell = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const skip = process.platform !== 'win32';
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NODE = uuid(1), BINDING = uuid(2), GRANT = uuid(3), OPERATION = uuid(4), OTHER_GRANT = uuid(5), OTHER_NODE = uuid(6);

function pwsh(script) {
  const run = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr + run.stdout);
  return JSON.parse(run.stdout.trim().split(/\r?\n/).at(-1));
}
const quote = value => `'${String(value).replaceAll("'", "''")}'`;
// The package's own files, loaded as the node loads them; the server is a fixed reply per RPC.
const prelude = replies => [
  `. ${quote(path.join(fleet, 'bootstrap.ps1'))}`,
  `. ${quote(path.join(fleet, 'package-lifecycle.ps1'))}`,
  '$js = New-Object Web.Script.Serialization.JavaScriptSerializer',
  `$script:replies = @{ ${Object.entries(replies).map(([rpc, body]) => `${quote(rpc)} = ${quote(JSON.stringify(body))}`).join('; ')} }`,
  'function Invoke-FleetNodeRpc($Connection, [string]$Rpc, $InputData) { $js.DeserializeObject($script:replies[$Rpc]) }',
  'function Get-Rows($rows) { ,@(@($rows) | Where-Object { $null -ne $_ } | ForEach-Object { @{ code = $_.code; field = $_.field } }) }',
].join('\n');
// Right node, right status, but the generation moved, the server's current Grant is another one and install_ready is no bool.
const CROSS_GRANT = { status: 'ok', node_id: NODE, binding_generation: 2, grant_id: OTHER_GRANT, has_other_healthy: true,
  install_ready: 'yes', state: 'verifying', operation_id: OPERATION, receipt_id: uuid(7) };
const CROSS_GRANT_ROWS = [
  { code: 'FLEET_MAINTENANCE_BINDING_GENERATION_CHANGED', field: 'binding_generation' },
  { code: 'FLEET_MAINTENANCE_TARGET_GRANT_CHANGED', field: 'grant_id' },
  { code: 'FLEET_MAINTENANCE_REPLY_FIELD_MISSING', field: 'install_ready' },
];
const sorted = rows => [...rows].sort((a, b) => `${a.code} ${a.field}`.localeCompare(`${b.code} ${b.field}`));

test('Invoke-FleetMaintenance: 跨授权回复仍报同一顶层码，三项不符一次列全', { skip }, () => {
  const answer = pwsh([
    prelude({ whimwren_work_verify_v1: CROSS_GRANT }),
    `$ctx = @{ action = 'Install'; grantId = ${quote(GRANT)}; operationId = ${quote(OPERATION)}; ownerUac = $true; installed = @{ done = $true }`,
    `  nodeConnection = @{ nodeId = ${quote(NODE)}; bindingId = ${quote(BINDING)}; generation = 1; scope = 's' } }`,
    "$fixed = [DateTimeOffset]'2026-12-10T12:00:00Z'",
    "$a = Invoke-FleetMaintenance -Phase 'before-return' -Context $ctx -Wait {} -Now { $fixed }",
    "@{ ok = $a.ok; code = $a.code; checks = (Get-Rows $a['checks']) } | ConvertTo-Json -Depth 5 -Compress",
  ].join('\n'));
  assert.equal(answer.ok, false);
  assert.equal(answer.code, 'FLEET_MAINTENANCE_SUBJECT_REFUSED');
  assert.deepEqual([].concat(answer.checks ?? []), CROSS_GRANT_ROWS);
});

test('Read-FleetDebugDrain → Get-StageFailure → 调试证据投影：codes 与 refusals 带出每一项', { skip }, () => {
  const answer = pwsh([
    prelude({ whimwren_work_verify_v1: CROSS_GRANT }),
    `$ctx = @{ debugGrantId = ${quote(GRANT)}; drainProgress = @{}; nodeConnection = @{ nodeId = ${quote(NODE)}; generation = 1; scope = 's' } }`,
    "$f = $null; try { [void](Read-FleetDebugDrain $ctx) } catch { $f = Get-StageFailure 'cleanup' $_.Exception }",
    '$d = ConvertTo-FleetDebugDiagnostic $f',
    "@{ code = $f['code']; codes = @($f['codes']); refusals = @($f['refusals']); safeCodes = @($d['codes']); safeRefusals = @($d['refusals']) } | ConvertTo-Json -Depth 5 -Compress",
  ].join('\n'));
  assert.equal(answer.code, 'FLEET_MAINTENANCE_SUBJECT_REFUSED');
  const codes = CROSS_GRANT_ROWS.map(r => r.code);
  assert.deepEqual([].concat(answer.codes ?? []), codes);
  assert.deepEqual([].concat(answer.safeCodes ?? []), codes);
  const refusals = [
    'FLEET_MAINTENANCE_BINDING_GENERATION_CHANGED binding_generation: actual 2, expected 1',
    `FLEET_MAINTENANCE_TARGET_GRANT_CHANGED grant_id: actual ${OTHER_GRANT}, expected ${GRANT}`,
    'FLEET_MAINTENANCE_REPLY_FIELD_MISSING install_ready: actual yes, expected bool',
  ];
  assert.deepEqual([].concat(answer.refusals ?? []), refusals);
  assert.deepEqual([].concat(answer.safeRefusals ?? []), refusals);
});

test('Read-FleetLiveProbe：节点与代次都不符时两项都在异常 Data 上', { skip }, () => {
  const answer = pwsh([
    prelude({
      whimwren_ci_connection_self_v1: { status: 'ok', contract: 'whimwren.ci.connection-self/1', binding_id: BINDING, node: { node_id: NODE, binding_generation: 1 } },
      whimwren_work_verify_v1: { status: 'ok', node_id: OTHER_NODE, binding_generation: 9, fleet_target: null },
    }),
    "$code = $null; $rows = $null",
    "try { [void](Read-FleetLiveProbe @{ scope = 's' }) } catch { $code = $_.Exception.Message; $rows = $_.Exception.Data['FleetRefusalChecks'] }",
    "@{ code = $code; checks = (Get-Rows $rows) } | ConvertTo-Json -Depth 5 -Compress",
  ].join('\n'));
  assert.equal(answer.code, 'FLEET_MAINTENANCE_SUBJECT_REFUSED');
  assert.deepEqual(sorted([].concat(answer.checks ?? [])), sorted([
    { code: 'FLEET_MAINTENANCE_NODE_CHANGED', field: 'node_id' },
    { code: 'FLEET_MAINTENANCE_BINDING_GENERATION_CHANGED', field: 'binding_generation' },
  ]));
});

test('Assert-FleetRemovalGate：gate 的多项不符一次列全，未通过的 gate 原样带回逐项行', { skip }, () => {
  const answer = pwsh([
    prelude({}),
    `$ctx = @{ archiveSha256 = ('a' * 64); acceptanceSha256 = ('b' * 64); operationId = ${quote(OPERATION)} }`,
    `$gate = @{ ok = $true; archiveSha256 = ('c' * 64); acceptanceSha256 = ('b' * 64); operationId = ${quote(uuid(8))}; sealed = $true }`,
    "$code = $null; $rows = $null",
    'try { Assert-FleetRemovalGate $gate $ctx } catch { $code = $_.Exception.Message; $rows = $_.Exception.Data[\'FleetRefusalChecks\'] }',
    "$failed = @{ ok = $false; code = 'FLEET_MAINTENANCE_SUBJECT_REFUSED'; checks = @(@{ code = 'FLEET_MAINTENANCE_TARGET_GRANT_CHANGED'; field = 'grant_id' }) }",
    "$passedCode = $null; $passed = $null",
    'try { Assert-FleetRemovalGate $failed $ctx } catch { $passedCode = $_.Exception.Message; $passed = $_.Exception.Data[\'FleetRefusalChecks\'] }',
    "@{ code = $code; checks = (Get-Rows $rows); passedCode = $passedCode; passed = (Get-Rows $passed) } | ConvertTo-Json -Depth 5 -Compress",
  ].join('\n'));
  assert.equal(answer.code, 'FLEET_MAINTENANCE_SUBJECT_REFUSED');
  assert.deepEqual([].concat(answer.checks ?? []), [
    { code: 'FLEET_MAINTENANCE_GATE_ARCHIVE_CHANGED', field: 'archiveSha256' },
    { code: 'FLEET_MAINTENANCE_OPERATION_CHANGED', field: 'operationId' },
  ]);
  assert.equal(answer.passedCode, 'FLEET_MAINTENANCE_SUBJECT_REFUSED');
  assert.deepEqual([].concat(answer.passed ?? []), [{ code: 'FLEET_MAINTENANCE_TARGET_GRANT_CHANGED', field: 'grant_id' }]);
});

test('package-lifecycle.ps1 与 bootstrap.ps1 不再在第一项不符时抛笼统码，也不再丢掉 gate 的逐项行', () => {
  const forbidden = [/throw \$gate\.code/, /throw \$preview\.code/, /throw 'FLEET_MAINTENANCE_SUBJECT_REFUSED'/];
  const bad = ['package-lifecycle.ps1', 'bootstrap.ps1'].flatMap(name => fs.readFileSync(path.join(fleet, name), 'utf8')
    .split('\n').flatMap((line, i) => forbidden.some(re => re.test(line)) ? [`${name}:${i + 1}: ${line.trim()}`] : []));
  assert.deepEqual(bad, []);
});
