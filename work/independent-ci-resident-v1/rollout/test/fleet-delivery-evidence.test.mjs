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
    'linuxToolSha256', 'nodeId', 'operations', 'packageGeneration', 'processClearance', 'schemaVersion',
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
  assert.equal(blocked.fleet_delivery.processClearance, false);
  assert.equal(blocked.fleet_delivery.brokerEvidenceSha256, locked.brokerEvidenceSha256);
});
