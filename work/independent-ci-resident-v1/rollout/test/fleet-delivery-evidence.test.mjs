import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { RES } from '../fleet/test/fleet-fixtures.mjs';
import { deliveryHeartbeatFixture } from '../fleet/test/delivery-heartbeat-fixture.mjs';

const now = Date.parse('2026-11-25T08:00:00Z');
const exec = promisify(execFile);

test('交付证据 T1：伴随实际打开的文件符合安装器 ACL 计划', { skip: process.platform !== 'win32' }, async t => {
  const fixture = await deliveryHeartbeatFixture(t, { now, nodeId: randomUUID() });
  await fixture.relay();
  const reads = [];
  await fixture.heartbeat({ reads });
  assert.equal(new Set(reads).size, 6, '必须实际读取证据及五项安装、Linux 和 Source 事实');
  const installer = path.join(RES, 'windows', 'install-resident.ps1').replaceAll("'", "''");
  const script = String.raw`
    $ErrorActionPreference = 'Stop'
    $tokens = $null; $errors = $null
    $ast = [Management.Automation.Language.Parser]::ParseFile('${installer}', [ref]$tokens, [ref]$errors)
    if ($errors.Count) { throw 'INSTALLER_PARSE' }
    foreach ($name in @('Get-AclPlan','Get-CompanionSpoolSddl')) {
      $fn = $ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name }, $true)
      . ([scriptblock]::Create($fn.Extent.Text))
    }
    $OwnerSid = 'S-1-5-21-1-2-3-1008'; $OperatorSid = 'S-1-5-21-1-2-3-1000'
    $ControllerSid = 'S-1-5-21-1-2-3-1004'; $AccountNode = $true
    $plan = Get-AclPlan 'S-1-5-80-1-2-3-4-5'
    $fileInherit = [int][Security.AccessControl.AceFlags]::ObjectInherit
    foreach ($file in @(${reads.map(name => "'" + name.replaceAll("'", "''") + "'").join(',')})) {
      $dir = [IO.Path]::GetDirectoryName($file)
      $acl = [Security.AccessControl.RawSecurityDescriptor]::new($plan[$dir])
      $read = @($acl.DiscretionaryAcl | Where-Object {
        $_.SecurityIdentifier.Value -ceq $OwnerSid -and $_.AceQualifier -eq [Security.AccessControl.AceQualifier]::AccessAllowed -and
        ([int]$_.AceFlags -band $fileInherit) -ne 0 -and
        ($_.AccessMask -band 0x120089) -eq 0x120089
      })
      if (-not $read.Count) { throw ('COMPANION_READ_ACE_MISSING:' + $file) }
    }
  `;
  await exec(path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true });
});

test('交付证据 T2：常驻转写经伴随送出完整心跳，伴随拒读 broker', async t => {
  const fixture = await deliveryHeartbeatFixture(t, { now, nodeId: randomUUID() });
  await fixture.relay();
  const heartbeat = await fixture.heartbeat({ denyBroker: true });
  assert.ok(heartbeat.fleet_delivery, '伴随没有送出 fleet_delivery');
  assert.deepEqual(Object.keys(heartbeat.fleet_delivery).sort(), [
    'acl', 'bindingGeneration', 'brokerEvidenceSha256', 'brokerObservedAt', 'connectionCarry', 'installGeneration',
    'installReceiptSha256', 'linuxConsistent', 'linuxFactsSha256', 'linuxObservedAt', 'linuxReady', 'linuxSourceSha256',
    'linuxToolSha256', 'nodeId', 'operations', 'packageVersion', 'processClearance', 'schemaVersion',
    'sourceRefsSha256', 'supervisorSourceSha256', 'upgraderSha256', 'windowsSourceSha256',
  ]);
  assert.equal(heartbeat.fleet_delivery.brokerEvidenceSha256, fixture.brokerEvidenceSha256);
  assert.equal(heartbeat.fleet_delivery.processClearance, true);
  assert.deepEqual(heartbeat.fleet_runtime, { idle: true, selfcheckAt: new Date(now).toISOString(), failures: [] });
  const locked = await deliveryHeartbeatFixture(t, { now, nodeId: randomUUID(), deliveryCode: 'LOCKS_EXTERNAL' });
  await locked.relay();
  const relayed = JSON.parse(await fs.readFile(path.join(locked.root, 'state', 'fleet-target.json'), 'utf8'));
  assert.deepEqual(relayed.delivery, locked.delivery);
  assert.equal(relayed.deliveryCode, locked.deliveryCode);
  const blocked = await locked.heartbeat({ denyBroker: true });
  assert.equal(blocked.fleet_delivery.brokerEvidenceSha256, locked.brokerEvidenceSha256);
  assert.equal(blocked.fleet_delivery.processClearance, false);
});
// task b886f783 PR-B（方案 §4.2）：证据 schemaVersion 2 只带版本串 packageVersion，不再带版本数字副本 packageGeneration。
test('delivery-evidence：schemaVersion 2 只带 packageVersion，不含 packageGeneration', async () => {
  const { fleetEvidencePayload } = await import('../../src/fleet-delivery-evidence.mjs');
  const base = { schemaVersion: 2, nodeId: randomUUID(), bindingGeneration: 6, installGeneration: 5,
    packageVersion: 'v20261213093000', brokerObservedAt: new Date(now).toISOString(), linuxObservedAt: new Date(now).toISOString() };
  for (const key of ['installReceiptSha256', 'windowsSourceSha256', 'linuxSourceSha256', 'brokerEvidenceSha256', 'linuxFactsSha256']) base[key] = 'd'.repeat(64);
  const payload = fleetEvidencePayload(base);
  assert.ok(payload, '证据 v2 收得下');
  assert.equal(payload.schemaVersion, 2);
  assert.equal(payload.packageVersion, 'v20261213093000');
  assert.equal(Object.hasOwn(payload, 'packageGeneration'), false, '不带数字副本');
  assert.equal(Object.hasOwn(fleetEvidencePayload({ ...base, packageGeneration: 27 }), 'packageGeneration'), false, '输入带旧字段也不外传');
  assert.equal(fleetEvidencePayload({ ...base, packageVersion: 'g1234567' }), null, '非版本串不收');
  assert.equal(fleetEvidencePayload({ ...base, packageVersion: '2026.11.13-5444c2ac' }), null, '旧日期 tag 不收');
  // 双读：旧版证据 schemaVersion 1（数字副本 packageGeneration）仍收，按 v1 形状原样转发，不替它拼版本串；两版字段不混。
  const { packageVersion: _drop, ...rest } = base;
  const oldPayload = fleetEvidencePayload({ ...rest, schemaVersion: 1, packageGeneration: 27 });
  assert.ok(oldPayload, '旧版证据 v1 仍读得出');
  assert.equal(oldPayload.schemaVersion, 1);
  assert.equal(oldPayload.packageGeneration, 27);
  assert.equal(Object.hasOwn(oldPayload, 'packageVersion'), false, 'v1 不混入 packageVersion');
  assert.equal(fleetEvidencePayload({ ...rest, schemaVersion: 1, packageGeneration: null }).packageGeneration, null, 'v1 读不出版本也收');
  assert.equal(fleetEvidencePayload({ ...rest, schemaVersion: 1, packageGeneration: 'g27' }), null, 'v1 数字副本坏了不收');
  assert.equal(fleetEvidencePayload({ ...rest, schemaVersion: 1 }), null, 'v1 缺数字副本不收');
  assert.equal(fleetEvidencePayload({ ...base, schemaVersion: 3 }), null, '未知版次不收');
});
