// 交付库测试的共用夹具：拆分 Windows 安装器用例时从 fleet-delivery-release-db.test.mjs 挪出（2f404059）。
// 不导入任何 *.test.mjs：导入方只注册自己的用例。不进 SHARED_FIXTURES：上一代回放取上一代原样。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { DEFAULT_REPO } from '../../../work/independent-ci-resident-v1/rollout/fleet/publish.mjs';
import { sha } from '../../../work/independent-ci-resident-v1/rollout/fleet/test/fleet-fixtures.mjs';
import { fixtureId as id } from '../../../work/independent-ci-resident-v1/rollout/fleet/test/delivery-release-fixture.mjs';
import { EPHEMERAL_INITDB_FLAGS, EPHEMERAL_POSTGRES_FLAGS, removeTestDirectory, startCluster, stopCluster } from './cluster-cleanup.mjs';
import { newCluster } from './pg-cluster-fixture.mjs';
import { allowRawTestBindings } from './raw-binding-grants-fixture.mjs';
import { CV1_STOP, testCredentialsToCv2 } from './issuer-credentials-fixture.mjs';
import { installReleaseIdentityFixture } from './release-identity-fixture.mjs';

export const repo = DEFAULT_REPO;
export const sealMigration = '20261127120000_fleet_delivery_seal_v1.sql';

// Task 76b9825e: fleet.accept follows the automatic approval switch now, and the release identity's
// account is the Owner's. These cases walk the Owner's confirmation page and the release flow's
// "waiting for the Owner" window, so they leave the switch off first — the state a manual OFF records:
// an OFF receipt and the settings row with no live policy. A fixture with no release identity yet is
// left alone; the call is repeated once one exists.
export async function switchOffAutoApprove(admin) {
  await admin.query(`with u as (select user_id from whimwren_private.release_identity_v1),
    rec as (insert into public.whimwren_audit_receipts(user_id,binding_id,context_key,operation,object_type,object_id,version,metadata)
      select user_id,null,'global','owner_auto_approve_off','owner_auto_approve',user_id::text,1,
        jsonb_build_object('receipt_kind','OWNER_AUTO_APPROVE_OFF','principal','fixture') from u returning id,user_id)
    insert into whimwren_private.owner_auto_approve_settings_v1(user_id,enabled,version,auto_approve_id,receipt_id)
      select rec.user_id,false,1,null,rec.id from rec
      on conflict(user_id) do update set enabled=false,auto_approve_id=null,receipt_id=excluded.receipt_id`);
}
export const migrations = new URL('../supabase/migrations/', import.meta.url);
export const owner = id(1), project = id(2), primary = id(3), standby = id(4), retired = id(5);
export const otherProject = id(7), revoked = id(8);
export const scope = `project:${project}`;
export const installedSource = sha('installed fleet Source');
export const dbValue = async (client, sql, params) => (await client.query(sql, params)).rows[0].v;

export async function reinstallThroughMaintenanceRpc(t, db, { node, tokenHash, grant, phase }) {
  const self = await dbValue(db.anon, 'select public.whimwren_ci_connection_self_v1($1,$2) v', [tokenHash, { scope: 'global' }]);
  assert.equal(self.node.node_id, node);
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-installer-rpc-'));
  t.after(() => removeTestDirectory(work));
  const ps = fileURLToPath(new URL('../../../work/independent-ci-resident-v1/rollout/fleet/', import.meta.url));
  const quote = value => "'" + value.replaceAll("'", "''") + "'";
  // 628cad1b：生命周期只在隔离根下运行。安装步骤在这里写出真实的暂停文件、安装回执和 Resume 门，
  // return 步骤据此核对摘要并经门解除暂停；宿主机生产根下的 PAUSED.json 与本用例无关。
  const ciRoot = path.join(work, 'ci');
  const resident = path.join(ciRoot, 'resident');
  const manifest = sha('fixture resident manifest');
  const pausedFile = path.join(resident, 'state', 'PAUSED.json');
  const receiptFile = path.join(resident, 'install', 'install-receipt.json');
  const doorFile = path.join(resident, 'resident', manifest, 'windows', 'rearm-resident.ps1');
  const installFiles = [
    [pausedFile, JSON.stringify({ source: { reason: 'fleet-node-reinstall-fixture-hold-after-install', requestSha256: sha('fixture pause request') } })],
    [receiptFile, JSON.stringify({ residentManifestSha256: manifest })],
    [doorFile, "throw 'FIXTURE_DOOR_IS_NOT_RUN'\n"],
  ];
  const program = String.raw`
    $ErrorActionPreference='Stop'
    Add-Type -AssemblyName System.Web.Extensions
    . ${quote(path.join(ps, 'bootstrap.ps1'))}
    . ${quote(path.join(ps, 'package-lifecycle.ps1'))}
    # 维护 RPC 夹具使用无残留的宿主机事实与内存中的节点连接。
    function Get-FleetInventory { @{ complete=$true; residue=@(); unknown=@(); wsl=@() } }
    function Get-FleetProductPaths { }
    function Get-FleetServices { }
    function Get-FleetFirewallRules { }
    function Save-FleetConnectionCarriers { }
    $FleetResources.ciRoot = ${quote(ciRoot)}
    # 只替换 Resume 门的子进程：记下参数，像真实门一样解除暂停并回报。
    function Invoke-StageChild([string]$exe, [string[]]$arguments, [int]$limitSeconds, [string]$appendTo = $null, [hashtable]$envAdd = @{}) {
      if ($arguments -notcontains 'Resume') { throw ('FLEET_TEST_UNEXPECTED_STAGE_CHILD ' + ($arguments -join ' ')) }
      [Console]::WriteLine((@{effect='resume'; arguments=@($arguments)} | ConvertTo-Json -Compress))
      Remove-Item -LiteralPath ${quote(pausedFile)} -Force
      @{exit=0; last=@{status='RESUME_REQUESTED_SERVICE_WILL_VERIFY'}}
    }
    $ctx = @{ repository='fixture/repo'; machine='FIXTURE'; operatorSid='S-1-5-21-1-2-3-1001'; action='Install';
      archiveSha256='a'*64; acceptanceSha256='b'*64; sourceSha256='c'*64;
      ownerUac=$${phase?.uac === false ? 'false' : 'true'}; zeroNodeConsent=$${phase?.consent === false ? 'false' : 'true'};
      grantId=${quote(grant)}; nodeConnection=@{scope='global';nodeId=${quote(node)};bindingId=${quote(self.binding_id)};generation=${self.node.binding_generation}} }
    $rpc = (Get-Command Invoke-FleetMaintenance -CommandType Function).ScriptBlock
    $send = {
      param($inputData)
      [Console]::WriteLine(($inputData | ConvertTo-Json -Compress))
      $line = [Console]::ReadLine()
      if (-not $line) { throw 'FLEET_TEST_BRIDGE_CLOSED' }
      (New-Object Web.Script.Serialization.JavaScriptSerializer).DeserializeObject($line)
    }
    $script:bridgeNow = [DateTimeOffset]::Parse('2026-11-27T00:00:00Z')
    function Invoke-FleetMaintenance($Phase, $Context) {
      & $rpc $Phase $Context -Send $send -Now { $script:bridgeNow } -Wait { $script:bridgeNow = $script:bridgeNow.AddMinutes(5) }
    }
    $preview = Invoke-FleetMaintenance 'preview' $ctx
    Assert-FleetPreview $preview $ctx
    if ($preview.healthyPeers -ne ${phase?.peers ?? 0}) { throw 'FLEET_TEST_HEALTHY_PEER_COUNT' }
    $ctx.previewReceipt = $preview.previewReceipt
    ${phase ? `
    $ctx.operationId = ${quote(phase.operation)}
    $gate = Invoke-FleetMaintenance 'before-remove' $ctx
    [Console]::WriteLine((@{fixtureResult=$gate} | ConvertTo-Json -Compress))
    exit
    ` : ''}
    $observed = @{}
    $look = { param($step,$v)
      if ($step -ceq 'return' -and $v.maintenance['restored']) { return 'complete' }
      if ($step -ceq 'verify' -and $observed['install']) { return 'complete' }
      if ($observed[$step]) { 'complete' } else { 'pending' }
    }
    $apply = { param($step,$v)
      [Console]::WriteLine((@{effect=$step} | ConvertTo-Json -Compress))
      $observed[$step] = $true
      if ($step -ceq 'install') {
        $utf8 = New-Object Text.UTF8Encoding $false
        ${installFiles.map(([file, text]) => `$null = New-Item -ItemType Directory -Force -Path ${quote(path.dirname(file))}
        [IO.File]::WriteAllText(${quote(file)}, ${quote(text)}, $utf8)`).join('\n        ')}
        $pause = (New-Object Web.Script.Serialization.JavaScriptSerializer).DeserializeObject([IO.File]::ReadAllText(${quote(pausedFile)}))
        $v.installed = @{sourceSha256=$v.sourceSha256; receiptSha256=(Sha256File ${quote(receiptFile)})
          pauseRequestSha256=$pause['source']['requestSha256']; pauseSha256=(Sha256File ${quote(pausedFile)})}
        $v.rearmSha256 = Sha256File ${quote(doorFile)}
        $v.stageLog = ${quote(path.join(work, 'stage.log'))}
      }
    }
    $done = Invoke-FleetLifecycle $ctx 'Reinstall' ${quote(path.join(work, 'operation.json'))} $look $apply
    [Console]::WriteLine(($done | ConvertTo-Json -Compress))
  `;
  const child = spawn('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(program, 'utf16le').toString('base64')],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  let error = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { error += chunk; });
  child.stdin.on('error', () => {});
  const events = [];
  let verifyStarted = false;
  let sawWait = false;
  let ready = false;
  let finished;
  let resumeArguments;
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      const input = JSON.parse(line);
      if (phase) {
        if (input.fixtureResult) { finished = input.fixtureResult; break; }
        if (input.command === 'delist') assert.equal(input.sole_node_agreed, phase.peers === 0 ? true : undefined);
        const reply = await phase.rpc(input);
        child.stdin.write(JSON.stringify(reply) + '\n');
        continue;
      }
      if (input.status === 'FLEET_LIFECYCLE_COMPLETE') { finished = input; break; }
      if (input.effect) {
        assert.equal(ready, true, '清理与安装前必须真实读回 install_ready');
        events.push(input.effect);
        if (input.effect === 'resume') resumeArguments = input.arguments;
        continue;
      }
      if (input.command === 'delist') assert.equal(input.sole_node_agreed, true);
      const reply = await dbValue(db.anon, 'select public.whimwren_work_verify_v1($1,$2) v', [tokenHash, input]);
      events.push(input.command);
      if (input.command === 'status' && reply.state === 'delisted' && !verifyStarted) {
        if (!reply.install_ready) {
          sawWait = true;
          await db.admin.query("update whimwren_private.fleet_landing_v1 set settled_at=clock_timestamp() where node_id=$1 and settled_at is null", [node]);
        }
        ready = reply.install_ready;
      }
      if (input.command === 'verify_started') {
        assert.deepEqual(events.filter(event => event === 'cleanup' || event === 'install'), ['cleanup', 'install']);
        assert.deepEqual(events.filter(event => event === 'resume'), ['resume'], '回岗前必须经 Resume 门解除安装暂停，且只解除一次');
        verifyStarted = true;
        await db.admin.query("update whimwren_private.fleet_maintenance_v1 set verify_started_at=verify_started_at-interval '1 second' where node_id=$1", [node]);
        const at = (await dbValue(db.admin, 'select clock_timestamp() v')).toISOString();
        await dbValue(db.anon, 'select public.whimwren_work_verify_v1($1,$2) v', [tokenHash, {
          action: 'ci_node_heartbeat', scope: 'global', state: 'NORMAL', mode: 'STANDBY', probe: 'not-held', service_running: true,
          ci_source_manifest_sha256: installedSource, snapshot_age_seconds: 0, fleet_runtime: { idle: true, selfcheckAt: at },
          fleet_delivery: { ...testDelivery(node, installedSource, 26, at), installReceiptSha256: sha(await fs.readFile(receiptFile)) },
        }]);
        await db.admin.query('select whimwren_private.fleet_maintenance_tick_v1($1)', [owner]);
      }
      child.stdin.write(JSON.stringify(reply) + '\n');
    }
    child.stdin.end();
    const [code] = await closed;
    assert.equal(code, 0, error);
    if (phase) {
      assert.ok(finished, '安装器未给出本次维护准入结果');
      return finished;
    }
    assert.equal(finished?.status, 'FLEET_LIFECYCLE_COMPLETE');
    assert.equal(sawWait, true);
    assert.equal(verifyStarted, true);
    assert.deepEqual(events.filter(event => event === 'resume'), ['resume'], 'Resume 门恰好调用一次');
    assert.ok(events.indexOf('resume') < events.indexOf('verify_started'), 'Resume 在 verify_started 之前');
    assert.equal(existsSync(pausedFile), false, '隔离根下的安装暂停已解除');
    const pauseSha256 = sha(Buffer.from(installFiles[0][1]));
    const at = resumeArguments?.indexOf('-Request');
    assert.deepEqual(resumeArguments?.slice(at, at + 4), ['-Request', 'Resume', '-ExpectedPausedSha256', pauseSha256]);
    assert.equal(resumeArguments[resumeArguments.indexOf('-File') + 1], doorFile);
  } finally {
    child.stdin.end();
    if (child.exitCode === null) child.kill();
    await closed;
  }
}

export async function seedPreviousSchema(t) {
  const directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'fleet-db-'));
  t.after(async () => {
    assert.ok(await removeTestDirectory(directory), `未能清理 PostgreSQL 测试目录 ${directory}`);
  });
  const server = newCluster({
    databaseDir: directory, user: 'postgres', password: randomBytes(32).toString('hex'), persistent: false,
    initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError: message => process.stderr.write(`${message}\n`),
  });
  const clients = [];
  // 在测试清理目录前，先关闭客户端和本轮启动的数据库。
  async function close() {
    await Promise.allSettled(clients.map(c => c.end()));
    await stopCluster(server);
  }
  try {
    await startCluster(server);
    const connect = async (role) => {
      const client = server.getPgClient();
      clients.push(client);
      await client.connect();
      if (role) await client.query(`set role ${role}`);
      return client;
    };
    const admin = await connect();
    await admin.query(`
      create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
      create role authenticator nologin noinherit;
      create schema auth; create schema extensions; create extension pgcrypto with schema extensions;
      create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,banned_until timestamptz,deleted_at timestamptz);
      create function auth.uid() returns uuid language sql stable as
        $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      create function auth.jwt() returns jsonb language sql stable as
        $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
      grant usage on schema auth,extensions to anon,authenticated,service_role;
      grant execute on function auth.uid(),auth.jwt() to anon,authenticated,service_role;
    `);
    const proofs = [];
    const migrate = async name => {
      if (name === CV1_STOP) await testCredentialsToCv2(admin, proofs);
      try { await admin.query(await fs.readFile(new URL(name, migrations), 'utf8')); }
      catch (error) { throw new Error(`迁移 ${name} 失败：${error.message}`, { cause: error }); }
    };
    const names = (await fs.readdir(migrations)).filter(name => name.endsWith('.sql')).sort();
    for (const name of names.filter(name => name < sealMigration)) await migrate(name);
    await allowRawTestBindings(admin);
    await admin.query("insert into auth.users(id,email,email_confirmed_at) values($1,'fleet@example.invalid',now())", [owner]);
    await admin.query(`insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key)
      values($1,$2,'Fleet','fleet',$3),($4,$2,'Other project','other project',$5)`,
    [project, owner, scope, otherProject, `project:${otherProject}`]);
    const bind = async (binding, name) => proofs.push(sha(name)) && admin.query(`insert into public.whimwren_agent_bindings
      (id,user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,$2,'synthetic',$3,$4,array['context:read','context:write'],array['*'])`, [binding, owner, name, sha(name)]);
    const role = async (binding, name) => {
      const receipt = await dbValue(admin, `insert into public.whimwren_audit_receipts
        (user_id,context_key,operation,object_type,object_id,version,metadata)
        values($1,'global','binding_role_set','binding_role',$2,1,'{}') returning id v`, [owner, name]);
      await admin.query(`insert into whimwren_private.binding_roles_v1
        (user_id,binding_id,role,granted_at,granted_receipt_id) values($1,$2,$3,now(),$4)`, [owner, binding, name, receipt]);
    };
    await bind(id(10), 'fixture-release');
    await installReleaseIdentityFixture(admin, id(10), repo);
    const registerNode = async (node, binding, name, state, home) => {
      await bind(binding, name);
      if (state === 'revoked') await admin.query('update public.whimwren_agent_bindings set revoked_at=now() where id=$1', [binding]);
      await admin.query(`insert into whimwren_private.ci_nodes_v1
        (node_id,user_id,project_id,binding_id,name,profile,profile_sha256,identity_public_jwk,encryption_public_jwk,revoked_at,
         identity_fingerprint,encryption_fingerprint,state,registration_digest,idempotency_key)
        values($1,$2,$3,$4,$5,'{}',$6,'{}','{}',case when $9='revoked' then now() end,$7,$8,$9,$10,$5)`,
      [node, owner, home, binding, name, sha('profile'), sha(node), sha(binding), state, sha(name)]);
    };
    for (const node of [
      [primary, id(11), 'fixture-primary', 'pending', project],
      [standby, id(12), 'fixture-standby', 'pending', otherProject],
      [retired, id(13), 'fixture-retired', 'retired', project],
      [revoked, id(16), 'fixture-revoked', 'revoked', otherProject],
    ]) {
      await registerNode(...node);
    }
    await role(id(11), 'ci-admission');
    const heartbeat = async (node, age = '0 seconds') => admin.query(`insert into whimwren_private.ci_node_liveness_v1
      (node_id,user_id,last_heartbeat_at,last_sender_binding_id,heartbeat_sequence,reported_mode,reported_state,
       reported_service_running,reported_source_sha256)
      select node_id,user_id,clock_timestamp()-$2::interval,binding_id,1,$3,'NORMAL',true,$4
      from whimwren_private.ci_nodes_v1 where node_id=$1
      on conflict(node_id) do update set last_heartbeat_at=excluded.last_heartbeat_at,
        heartbeat_sequence=ci_node_liveness_v1.heartbeat_sequence+1`,
    [node, age, node === primary ? 'ACTIVE' : 'STANDBY', installedSource]);
    await heartbeat(primary);
    await heartbeat(standby);
    const anon = await connect('anon'), human = await connect('authenticated');
    await human.query("select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)",
      [owner, JSON.stringify({ sub: owner, role: 'authenticated', session_id: id(6), aal: 'aal1',
        amr: [{ method: 'password', timestamp: 1795000000 }] })]);
    // Task 76b9825e: fleet.accept now follows the automatic approval switch. These cases walk the Owner's
    // confirmation page and the release flow's "waiting for the Owner" window, so the fixture leaves the
    // switch off (again once a release identity exists).
    await switchOffAutoApprove(admin);
    return { admin, anon, human, heartbeat, registerNode, connect, migrate, upgrade: async ({ from = sealMigration, before } = {}) => {
      assert.ok(names.includes(sealMigration), `缺迁移 ${sealMigration}`);
      for (const name of names.filter(name => name >= from && (!before || name < before))) await migrate(name);
    }, close };
  } catch (error) {
    await close();
    throw error;
  }
}

// 证据 schemaVersion 2。number 是旧 g 序号（拼成 g000026 这样的版本串）；字符串原样当 packageVersion；null 是读不出版本。
export function testDelivery(node, source, version, at) {
  const packageVersion = typeof version === 'number' ? 'g' + String(version).padStart(6, '0') : version;
  return { schemaVersion: 2, nodeId: node, bindingGeneration: 1, upgradeOrdinal: 2,
    packageVersion, installReceiptSha256: sha('fresh receipt'), linuxSourceSha256: source, windowsSourceSha256: source,
    linuxObservedAt: at, brokerObservedAt: at, brokerEvidenceSha256: sha('broker'), linuxFactsSha256: sha('linux'),
    linuxReady: true, linuxConsistent: true, acl: true, connectionCarry: true, operations: true, processClearance: true,
    upgraderSha256: null, linuxToolSha256: null, supervisorSourceSha256: null, sourceRefsSha256: null };
}

export async function fixtureInterfaceEvidence(admin, { candidate, acceptanceSha256 }, previous) {
  const migrationsSha256 = sha('fixture migration tree');
  return { migrationsSha256, previousInterfaceEvidence: { contract: 'whimwren.fleet-previous-interface.v1', status: 'PASS',
    candidate, previous, acceptanceSha256, migrationsSha256, workflowCommit: 'a'.repeat(40), runId: '1234',
    checkedAt: (await dbValue(admin, 'select clock_timestamp() v')).getTime() } };
}

export async function seedSealedPackage({ admin, human }, release, sourceSha256, identity = {}, confirm) {
  // Task 76b9825e: the Owner's page decides these acceptances, so the switch is off before the door:
  // the door below must open a request, and the Owner's own step must be the one that commits.
  await switchOffAutoApprove(admin);
  const off = await dbValue(admin, `select jsonb_build_object(
    'enabled',(select p.enabled from whimwren_private.owner_auto_approve_settings_v1 p),
    'autoApproveId',(select p.auto_approve_id from whimwren_private.owner_auto_approve_settings_v1 p),
    'live',(select s.id from whimwren_private.owner_auto_approve_live_v1(
      (select p.user_id from whimwren_private.owner_auto_approve_settings_v1 p limit 1)) s)) v`);
  assert.deepEqual(off, { enabled: false, autoApproveId: null, live: null }, 'the switch is off before the door');
  // A number is the old g0000NN serial; a string is a full version (g000025, v20261213093000) used as given.
  const version = typeof release === 'string' ? release : 'g' + String(release).padStart(6, '0');
  const candidate = { version, repository: repo, scope: 'global', commit: sha('commit ' + version).slice(0, 40),
    sourceSha256, archiveSha256: sha(version), requestSha256: sha('request' + version), kitSha256: sha('kit'), ...identity };
  const resource = ['fleet-node:' + repo, version, candidate.archiveSha256, candidate.requestSha256].join('/');
  const registry = () => dbValue(admin, 'select whimwren_private.fleet_delivery_registry_v1($1) v', [candidate]);
  const { request_id } = await dbValue(admin, 'select whimwren_private.fleet_accept_door_v1($1) v',
    [{ action: 'fleet.accept', resources: [resource], delivery: { candidate, snapshotToken: (await registry()).snapshotToken } }]);
  const issue = await dbValue(human, 'select public.whimwren_owner_grant_confirmation_issue_v1($1) v', [{ request_id, choice: 'once' }]);
  const approval = await dbValue(human, 'select public.whimwren_owner_grant_v1($1) v',
    [{ confirmation_token: issue.confirmation_token, view_digest: issue.view_digest }]);
  const requestRow = await dbValue(admin, 'select to_jsonb(r) v from whimwren_private.owner_requests_v1 r where id=$1', [request_id]);
  assert.equal(approval.status, 'committed',
    `approval ${JSON.stringify(approval)} request ${JSON.stringify(requestRow)}`);
  const record = await dbValue(admin, 'select public.whimwren_fleet_accept_status_v1($1) v', [resource]);
  const input = { candidate, acceptanceSha256: sha(version + 'sealed'), grantId: record.grant_id, receiptId: record.receipt_id,
      acceptedAt: new Date(Math.floor(Date.parse(record.accepted_at) / 1000) * 1000).toISOString(),
      snapshotToken: (await registry()).snapshotToken };
  const sealInput = fields => dbValue(admin, 'select whimwren_private.fleet_delivery_seal_v1($1) v', [fields]);
  if (confirm) return confirm(input, registry, sealInput);
  if (!await dbValue(admin,`select to_regprocedure(
    'whimwren_private.fleet_require_previous_interface_v1(jsonb,whimwren_private.fleet_accepted_v1)') is not null v`)) return sealInput(input);
  // 20261212060000 added the order function; a database migrated only to an earlier point still orders by text.
  const order = await dbValue(admin, `select to_regprocedure('whimwren_private.fleet_version_order_v1(text)') is not null v`)
    ? 'coalesce(whimwren_private.fleet_version_order_v1(version),0)' : 'version';
  const previous = await dbValue(admin, `select (select jsonb_build_object('repository',repository,'version',version,
    'commit',source_commit,'archiveSha256',archive_sha256,'requestSha256',request_sha256,'acceptanceSha256',acceptance_sha256)
    from whimwren_private.fleet_accepted_v1 where repository=$1 and sealed_at is not null
    order by ${order} desc limit 1) v`, [repo]);
  if (previous) return sealInput({ ...input, ...await fixtureInterfaceEvidence(admin, input, previous) });
  // The first seal is historical. It predates the requirement to replay a predecessor.
  const sealedAt = await dbValue(admin, `update whimwren_private.fleet_accepted_v1 set sealed_at=clock_timestamp(),
    acceptance_sha256=$2,source_sha256=$3,source_commit=$4 where grant_id=$1 returning sealed_at v`,
  [input.grantId, input.acceptanceSha256, sourceSha256, candidate.commit]);
  return { status: 'sealed', grantId: input.grantId, receiptId: input.receiptId, acceptanceSha256: input.acceptanceSha256, sealedAt };
}
