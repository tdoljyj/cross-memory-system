// 通用节点包代号改为北京时间戳到秒（任务 d8cca54f PR-2，PLAN-fleet-generation-timestamp-20261205 §2.8 第 14–17 条）。
// 包名：g + 六位旧号，或 g + 年（不限位数）+ 月日时分秒。数据库把代号读成 numeric、按数值比较、只在一处由数值拼包名；
// 心跳证据小于 10^15 发数字、不小于 10^15 发规范十进制串；接受门不再限 89 字符。
// 库按文件名顺序重放全部迁移：先停在 20261205030000 之前（旧库），核旧库照收新节点的 14、15 位数字证据、发布探针判“缺”；
// 再放后续迁移（新库）逐条核。行直接写入并关外键（session_replication_role=replica）：这里核代号的读法与顺序，
// 包怎样被接受见 fleet-delivery-release-db.test.mjs。时刻一律取库内时钟，不读本机时钟。
import { stopCluster, waitForPidExit, EPHEMERAL_POSTGRES_FLAGS, EPHEMERAL_INITDB_FLAGS, startCluster } from './cluster-cleanup.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { newCluster } from './pg-cluster-fixture.mjs';
import { readbackSql, releaseRequirements } from '../../../work/independent-ci-resident-v1/rollout/fleet/release-migrations.mjs';

const cloud = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(cloud, '../..');
const FIRST_NEW = '20261205030000';
const REPO = 'acme/widgets';
const uuid = () => crypto.randomUUID();
const sha = label => crypto.createHash('sha256').update(label).digest('hex');
const YEAR_10_90 = `g1${'0'.repeat(90)}0101000000`;   // 年份 10^90（91 位），名长 102

test('通用包代号为北京时间戳：数据库按数值读、选上一代、拼包名，心跳与接受门不设长度上界', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'clued-fleet-timestamp-'));
  const server = newCluster({ databaseDir: dir, user: 'postgres', password: sha(uuid()),
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(m) { process.stderr.write(`${m}\n`); } });
  const clients = [];
  t.after(async () => {
    for (const c of clients.reverse()) await c.end().catch(() => {});
    const ownPid = server.process?.pid;
    await stopCluster(server);
    assert.equal(await waitForPidExit(ownPid), true, 'this fixture must stop its own PostgreSQL child');
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  });
  await startCluster(server);
  const admin = server.getPgClient(); clients.push(admin); await admin.connect();
  await admin.query(`create role anon nologin; create role authenticated nologin;
    create role service_role nologin bypassrls; create role authenticator nologin noinherit;
    create schema auth; create schema extensions; create extension pgcrypto with schema extensions;
    create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,banned_until timestamptz,deleted_at timestamptz);
    create table auth.sessions(id uuid primary key,user_id uuid not null references auth.users(id),not_after timestamptz);
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
    grant usage on schema auth,extensions to anon,authenticated,service_role;
    grant execute on function auth.uid(),auth.jwt() to anon,authenticated,service_role;`);
  const names = (await fs.readdir(path.join(cloud, 'supabase/migrations'))).filter(n => n.endsWith('.sql')).sort();
  const apply = async list => {
    for (const name of list) {
      try { await admin.query(await fs.readFile(path.join(cloud, 'supabase/migrations', name), 'utf8')); }
      catch (e) { throw new Error(`Migration ${name}: ${e.message}`, { cause: e }); }
    }
  };
  const one = async (sql, params) => (await admin.query(sql, params)).rows[0].v;
  const plan = releaseRequirements('0'.repeat(40), file => readFileSync(path.join(repoRoot, file)));
  const interfaces = async () => (await admin.query(readbackSql(plan)))[1].rows[0].jsonb_build_object.interfaces;

  const node = uuid();
  const evidence = packageGeneration => ({ schemaVersion: 1, nodeId: node, bindingGeneration: 1, installGeneration: 1, packageGeneration,
    installReceiptSha256: sha('receipt'), windowsSourceSha256: sha('source'), linuxSourceSha256: sha('source'),
    linuxObservedAt: '2026-12-05T00:00:00.000Z', brokerObservedAt: '2026-12-05T00:00:00.000Z', upgraderSha256: null, linuxToolSha256: null,
    supervisorSourceSha256: null, sourceRefsSha256: null, brokerEvidenceSha256: sha('broker'), linuxFactsSha256: sha('facts'),
    linuxReady: true, linuxConsistent: true, acl: null, connectionCarry: null, operations: null, processClearance: null });
  const evidenceOk = async value => one('select clued_private.fleet_delivery_evidence_ok_v1($1::jsonb) v', [JSON.stringify(evidence(value))]);
  // 节点侧 generationJson：小于 10^15 写数字（g20261205000900 → 20261205000900，g99991231235959 → 99991231235959）。
  const nodeNumbers = [36, 37, 20261205000900, 99991231235959, 100000101000000];

  await apply(names.filter(n => n < FIRST_NEW));
  await admin.query('create schema supabase_migrations; create table supabase_migrations.schema_migrations(version text primary key, name text, statements text[])');

  await t.test('旧库：照收新节点的 14、15 位数字证据；发布探针判时间戳接口缺失', async () => {
    for (const n of nodeNumbers) assert.equal(await evidenceOk(n), true, String(n));
    assert.equal(await evidenceOk(null), true);
    assert.equal((await interfaces()).packageTimestamp, false);
  });

  await apply(names.filter(n => n >= FIRST_NEW));

  await t.test('新库：发布探针判在', async () => {
    assert.equal((await interfaces()).packageTimestamp, true);
    assert.equal((await interfaces()).previousInterfaceGate, true);
  });

  await t.test('代号读成 numeric：旧号、时间戳、102 字符名都按数值读，非包名读 0', async () => {
    assert.equal(await one("select pg_typeof(clued_private.fleet_package_generation_v1('g000036'))::text v"), 'numeric');
    const read = version => one('select clued_private.fleet_package_generation_v1($1)::text v', [version]);
    assert.equal(await read('g000036'), '36');
    assert.equal(await read('g20261205000900'), '20261205000900');
    assert.equal(await read('g100000101000000'), '100000101000000');
    assert.equal(await read(YEAR_10_90), YEAR_10_90.slice(1));
    for (const bad of ['g1234567', 'g000000', 'g20261305000000', 'g020261205000900', 'g00036', 'g2026120500090', 'x000036', '']) {
      assert.equal(await read(bad), '0', bad);
    }
    assert.equal(await one('select clued_private.fleet_package_generation_v1(null)::text v'), '0');
  });

  await t.test('拼包名只有一处：与读法往返，不是包名即 null', async () => {
    const spell = n => one('select clued_private.fleet_package_version_v1($1::numeric) v', [n]);
    for (const version of ['g000023', 'g000037', 'g999999', 'g20261205000900', 'g99991231235959', 'g100000101000000', YEAR_10_90]) {
      assert.equal(await spell(await one('select clued_private.fleet_package_generation_v1($1)::text v', [version])), version, version);
    }
    for (const bad of ['0', '-1', '1.5', '1000000', '1234567', '20261305000000']) assert.equal(await spell(bad), null, bad);
  });

  await t.test('心跳证据：数字（小于 10^15）或规范串（不小于 10^15），每个值只有一种形态', async () => {
    for (const n of nodeNumbers) assert.equal(await evidenceOk(n), true, String(n));
    for (const s of ['1000000101000000', '9007200101000001', YEAR_10_90.slice(1)]) assert.equal(await evidenceOk(s), true, s);
    for (const bad of ['37', '20261205000900', '0100000101000000', 1e15, 0, -37, 37.5]) assert.equal(await evidenceOk(bad), false, String(bad));
    assert.equal(await evidenceOk(null), true);
  });

  const owner = uuid(), anchor = uuid();
  await admin.query('insert into auth.users(id,email,email_confirmed_at) values($1,$2,now())', [owner, 'timestamp@example.invalid']);
  await admin.query('set session_replication_role=replica');
  await admin.query('insert into clued_private.release_identity_v1(user_id,repository,anchor_binding_id,receipt_id) values($1,$2,$3,$4)',
    [owner, REPO, anchor, uuid()]);
  const rows = {};
  const accept = async (version, commitChar, sealed) => {
    const grant = uuid(), archive = sha(`archive ${version}`), request = sha(`request ${version}`);
    const acceptance = sealed ? sha(`acceptance ${version}`) : null;
    await admin.query(`insert into clued_private.owner_grants_v1(id,user_id,grantee_binding_id,action,resources,max_uses,granted_at,expires_at,
        request_id,token_id,receipt_id,granted_session_id)
      values($1,$2,$3,'fleet.accept',array[$4::text],1,now(),now()+interval '1 hour',$5,$6,$7,'s')`,
    [grant, owner, anchor, `fleet-node:${REPO}/${version}/${archive}/${request}`, uuid(), uuid(), uuid()]);
    await admin.query(`insert into clued_private.fleet_accepted_v1(user_id,repository,version,archive_sha256,request_sha256,grant_id,receipt_id,
        binding_id,accepted_at,sealed_at,acceptance_sha256,source_sha256,source_commit)
      values($1,$2,$3,$4,$5,$6,$7,$8,now(),$9,$10,$11,$12)`,
    [owner, REPO, version, archive, request, grant, uuid(), anchor, sealed ? '2026-12-05T00:00:00Z' : null, acceptance,
      sealed ? sha(`source ${version}`) : null, sealed ? commitChar.repeat(40) : null]);
    rows[version] = { version, archive, request, acceptance, commit: commitChar.repeat(40) };
  };

  await t.test('接受门与接受行收 102 字符的包名', async () => {
    const resource = `fleet-node:${REPO}/${YEAR_10_90}/${sha('a')}/${sha('r')}`;
    assert.equal(YEAR_10_90.length, 102);
    assert.equal(await one('select clued_private.fleet_accept_resource_ok_v1($1) v', [resource]), true);
    assert.equal(await one('select clued_private.fleet_accept_resource_ok_v1($1) v', [resource.replace(`/${YEAR_10_90}/`, '/-g1/')]), false);
    await accept(YEAR_10_90, 'f', false);
    assert.equal(await one('select version v from clued_private.fleet_accepted_v1 where user_id=$1 and version=$2', [owner, YEAR_10_90]), YEAR_10_90);
    await admin.query('delete from clued_private.fleet_accepted_v1 where user_id=$1', [owner]);
  });

  await accept('g000036', 'a', true);
  await accept('g20261205000900', 'b', true);
  await accept('g99991231235959', 'c', true);
  await accept('g100000101000000', 'd', true);
  const nowMs = async () => one('select floor(extract(epoch from statement_timestamp())*1000)::bigint::text v');
  const candidateCommit = 'e'.repeat(40);
  const proof = async prior => ({ contract: 'clued.fleet-previous-interface.v1', status: 'PASS',
    candidate: { repository: REPO, commit: candidateCommit }, workflowCommit: candidateCommit, migrationsSha256: sha('migrations'), runId: '4',
    checkedAt: await nowMs(),
    previous: { repository: REPO, version: prior.version, requestSha256: prior.request, archiveSha256: prior.archive,
      acceptanceSha256: prior.acceptance, commit: prior.commit } });

  await t.test('预检记录的上一代按数值取：一万年 g100000101000000 在 g99991231235959 之后', async () => {
    const record = async prior => admin.query('select clued_private.fleet_previous_interface_record_v1($1::jsonb) v', [await proof(prior)]);
    for (const stale of ['g99991231235959', 'g20261205000900', 'g000036']) {
      await assert.rejects(record(rows[stale]), /fleet_previous_interface_predecessor_changed/, stale);
    }
    const recorded = (await record(rows.g100000101000000)).rows[0].v;
    assert.equal(recorded.status, 'recorded');
    assert.equal(recorded.previousAcceptanceSha256, rows.g100000101000000.acceptance);
  });

  await t.test('封存时核的上一代也按数值取，不取文本序最大者', async () => {
    await accept('g100000101000001', 'e', false);
    const require = async prior => {
      const evidenceBody = { ...await proof(prior), acceptanceSha256: sha('candidate acceptance') };
      const input = { candidate: evidenceBody.candidate, acceptanceSha256: evidenceBody.acceptanceSha256, migrationsSha256: sha('migrations'),
        previousInterfaceEvidence: evidenceBody };
      return admin.query(`select clued_private.fleet_require_previous_interface_v1($1::jsonb,a) v
        from clued_private.fleet_accepted_v1 a where a.user_id=$2 and a.version='g100000101000001'`, [JSON.stringify(input), owner]);
    };
    await assert.rejects(require(rows.g99991231235959), /fleet_previous_interface_predecessor_changed/);
    assert.equal((await require(rows.g100000101000000)).rows[0].v.previous.version, 'g100000101000000');
  });

  await t.test('节点包名由心跳证据的代号拼出：时间戳与 102 字符名不截断，旧号补零', async () => {
    const source = sha('node source');
    await admin.query(`insert into clued_private.ci_nodes_v1(node_id,user_id,project_id,binding_id,name,profile,profile_sha256,identity_public_jwk,
        encryption_public_jwk,identity_fingerprint,encryption_fingerprint,registration_digest,idempotency_key,state)
      values($1,$2,$3,$4,'n','{}'::jsonb,$5,'{}'::jsonb,'{}'::jsonb,$5,$5,'d','k','active')`, [node, owner, uuid(), uuid(), sha('node')]);
    await admin.query(`insert into clued_private.ci_node_liveness_v1(node_id,user_id,last_heartbeat_at,last_sender_binding_id,heartbeat_sequence,
        reported_state,reported_service_running,reported_source_sha256)
      values($1,$2,now(),$3,1,'NORMAL',true,$4)`, [node, owner, uuid(), source]);
    const shown = async generation => {
      await admin.query('delete from clued_private.fleet_node_delivery_evidence_v1 where node_id=$1', [node]);
      await admin.query(`insert into clued_private.fleet_node_delivery_evidence_v1(node_id,user_id,registration_version,binding_generation,
          heartbeat_sequence,observed_at,evidence_sha256,evidence)
        select n.node_id,n.user_id,n.version,n.binding_generation,l.heartbeat_sequence,l.last_heartbeat_at,$2,
          jsonb_build_object('packageGeneration',$3::jsonb,'windowsSourceSha256',l.reported_source_sha256,'linuxSourceSha256',l.reported_source_sha256)
        from clued_private.ci_nodes_v1 n join clued_private.ci_node_liveness_v1 l using(node_id,user_id) where n.node_id=$1`,
      [node, sha('evidence'), JSON.stringify(generation)]);
      return one(`select clued_private.fleet_node_package_at_v1($1,$2,null)->>'version' v`, [owner, node]);
    };
    // 合并排队页的节点代号（ci_train_fleet_v1，PR-A 读 fleet_node_package_v1）：小于 10^15 是数字，不小于 10^15 是规范十进制串，
    // 与心跳证据同一形态，浏览器拿到的值不丢精度；拼不出包名即 null。
    const listed = async () => (await admin.query(`select clued_private.ci_train_fleet_v1($1,null) v`, [owner])).rows[0].v
      .find(row => row.name === 'n').generation;
    assert.equal(await shown(37), 'g000037');
    assert.equal(await listed(), 37);
    assert.equal(await shown(20261205000900), 'g20261205000900');
    assert.equal(await listed(), 20261205000900);
    assert.equal(await shown(100000101000000), 'g100000101000000');
    assert.equal(await listed(), 100000101000000);
    assert.equal(await shown('1000000101000000'), 'g1000000101000000');
    assert.equal(await listed(), '1000000101000000');
    assert.equal(await shown(YEAR_10_90.slice(1)), YEAR_10_90);
    assert.equal(await listed(), YEAR_10_90.slice(1));
    assert.equal(await shown(1234567), null);
    assert.equal(await listed(), null);
  });
});
