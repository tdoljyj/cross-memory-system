// 服务端门槛切到 fleet_version_order_v1（任务 b886f783 PR-A2，PLAN-b886f783-server-switch-20261212 §3.4）。
// 20261212060000 起服务端同时收 g 与 v 两类版本串，但登记快照、封存入口、接受门、previous-interface 两个函数、封存排序、
// 上一封存、节点目标和通知标题仍用 fleet_package_generation_v1 做门槛与排序键，v 串在那里读成 0。
// 迁移 20261212080000 把这些门槛改成 coalesce(fleet_version_order_v1(x),0)：非 v 输入逐值相等，只有 v 从 0 变成 14 位北京时间数值。
// 库按文件名顺序重放全部迁移；版本经真实的登记、接受门、Owner 授权、封存入口走完整链路。
// 清理迁移 20261213120000（PR-G）随后删掉 fleet_package_generation_v1 与 fleet_package_version_v1：全链路测试在全部迁移之后跑，
// 通知标题统一写“版本 <标签>”；单独核 080000 的探针测试只重放到它为止，旧函数那时还在。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { sha } from '../../../work/independent-ci-resident-v1/rollout/fleet/test/fleet-fixtures.mjs';
import { readbackSql, releaseRequirements } from '../../../work/independent-ci-resident-v1/rollout/fleet/release-migrations.mjs';
import { dbValue, installedSource, owner, primary, repo, seedPreviousSchema, seedSealedPackage, switchOffAutoApprove } from './fleet-delivery-db-fixture.mjs';

const MIGRATION = '20261212080000_fleet_version_gates_v1.sql';
const V = 'v20261213093000';
const G_OLD = 'g000030';
const G_NEW = 'g20261212131941';
const OLD_TAG = 'fleet-node-2026.11.13-5444c2ac';
const COMMIT = 'b46f8928' + 'c'.repeat(32);
const resourceOf = (version, archive = sha('archive ' + version), request = sha('request ' + version)) =>
  `fleet-node:${repo}/${version}/${archive}/${request}`;
const candidateOf = (version, extra = {}) => ({ version, repository: repo, scope: 'global', commit: sha('commit ' + version).slice(0, 40),
  sourceSha256: sha('source ' + version), archiveSha256: sha('archive ' + version), requestSha256: sha('request ' + version),
  kitSha256: sha('kit'), ...extra });

// 直接写入已封存的行（关外键，与 fleet-version-order-db.test.mjs 同一写法）：这里核排序与门槛，不核授权怎么来的。
async function insertSealed(admin, version, source) {
  const grant = randomUUID(), archive = sha('archive ' + version), request = sha('request ' + version);
  await admin.query('set session_replication_role=replica');
  try {
    await admin.query(`insert into whimwren_private.owner_grants_v1(id,user_id,grantee_binding_id,action,resources,max_uses,granted_at,expires_at,
        request_id,token_id,receipt_id,granted_session_id)
      values($1,$2,$3,'fleet.accept',array[$4::text],1,now(),now()+interval '1 hour',$5,$6,$7,'s')`,
    [grant, owner, randomUUID(), resourceOf(version, archive, request), randomUUID(), randomUUID(), randomUUID()]);
    await admin.query(`insert into whimwren_private.fleet_accepted_v1(user_id,repository,version,archive_sha256,request_sha256,grant_id,receipt_id,
        binding_id,accepted_at,sealed_at,acceptance_sha256,source_sha256,source_commit)
      values($1,$2,$3,$4,$5,$6,$7,$8,now(),now(),$9,$10,$11)`,
    [owner, repo, version, archive, request, grant, randomUUID(), randomUUID(), sha('acceptance ' + version), source, 'a'.repeat(40)]);
  } finally { await admin.query('set session_replication_role=origin'); }
  return grant;
}

const DROP_SHELLS = '20261227020000_whimwren_b8_drop_old_shells_v1.sql';
// 重放版本门槛迁移须以指定原因失败，且它会打补丁的这几个函数（任何模式里现存的同名者）定义不变。
async function replayRejected(admin, reason) {
  const definitions = () => dbValue(admin, `select jsonb_build_object('count',count(*),
      'md5',md5(string_agg(pg_get_functiondef(p.oid),'' order by p.oid::regprocedure::text))) v
    from pg_proc p where p.proname in ('fleet_delivery_registry_v1','fleet_accept_door_v1','fleet_seals_v1','fleet_node_target_v1')`);
  const before = await definitions();
  assert.ok(Number(before.count) >= 4, JSON.stringify(before));
  await assert.rejects(admin.query(readFileSync(new URL(`../supabase/migrations/${MIGRATION}`, import.meta.url), 'utf8')), reason);
  // 失败的整条脚本可能留下已中止的事务，先结束它再读。
  await admin.query('rollback');
  assert.deepEqual(await definitions(), before);
}

test('门槛按版本比较键：登记快照、接受门、previous_seal 收 v；g 与旧串行为不变；旧函数已删、无残留引用；迁移重放必拒', async t => {
  const db = await seedPreviousSchema(t);
  try {
    await db.upgrade({ before: DROP_SHELLS });
    const { admin } = db;
    // 迁移已应用后再放一遍（旧名空壳尚在时）：锚点已不在，补丁助手整条迁移拒绝（不是悄悄不改），库里什么都不变。
    await replayRejected(admin, /fleet_version_gates_anchor_mismatch/);
    await db.upgrade({ from: DROP_SHELLS });
    await switchOffAutoApprove(admin);
    const registry = candidate => dbValue(admin, 'select whimwren_private.fleet_delivery_registry_v1($1) v', [candidate]);
    const door = input => dbValue(admin, 'select whimwren_private.fleet_accept_door_v1($1) v', [input]);
    const noticeFor = row => dbValue(admin, `select whimwren_private.owner_request_notice_v1(
      jsonb_populate_record(null::whimwren_private.owner_requests_v1,$1::jsonb)) v`, [JSON.stringify(row)]);
    const noticeOf = version => noticeFor({ id: randomUUID(), action: 'fleet.accept', resources: [resourceOf(version)],
      expires_at: '2026-12-06T16:30:00Z', subject: { commit: COMMIT } });

    // 1. 登记快照：v 不再被当作非法版本拒掉；小于 25 与非版本串照旧拒。
    const snapshot = await registry(candidateOf(V));
    assert.equal(snapshot.candidate.version, V);
    assert.match(snapshot.snapshotToken, /^[0-9a-f]{64}$/);
    assert.equal((await registry(candidateOf(G_NEW))).candidate.version, G_NEW);
    for (const version of ['g000024', '18.0.0', OLD_TAG, 'v000040']) {
      await assert.rejects(registry(candidateOf(version)), /fleet_delivery_subject_invalid/, version);
    }

    // 2. 接受门：v 与 g（>=25）不带交付快照即拒；<25 的 g、非版本串照旧不查交付（不因 v 的门槛改变）。
    const open = (version, extra = {}) => door({ action: 'fleet.accept', resources: [resourceOf(version)], ...extra });
    await assert.rejects(open(V), /fleet_delivery_subject_invalid/, 'v 不带交付快照，不能因“读成 0”而放行');
    await assert.rejects(open('g000040'), /fleet_delivery_subject_invalid/);
    await assert.rejects(open(G_NEW), /fleet_delivery_subject_invalid/);
    await assert.rejects(open(V, { delivery: { candidate: candidateOf(V, { archiveSha256: sha('other') }), snapshotToken: snapshot.snapshotToken } }),
      /fleet_delivery_subject_invalid/, '交付里的候选与资源不一致');
    for (const version of ['18.0.0', 'g000024', OLD_TAG]) {
      assert.equal(typeof (await open(version)).request_id, 'string', `${version} 照旧不查交付，只开 Owner 请求`);
    }
    const delivery = { candidate: candidateOf(V), snapshotToken: snapshot.snapshotToken };
    assert.equal(typeof (await open(V, { delivery })).request_id, 'string', 'v 带正确的交付快照，开 Owner 请求');

    // 7. 通知标题：一律写“版本 <标签>”，v 串原样与页面一字不差；g 串转人读时间，旧串写原名。
    assert.equal((await noticeOf(V)).what, `版本 ${V}，从 main b46f8928 打的`);
    assert.equal((await noticeOf(G_NEW)).what, '版本 2026-12-12 13:19:41（北京时间），从 main b46f8928 打的');
    assert.equal((await noticeOf('g000040')).what, '版本 g000040，从 main b46f8928 打的');
    assert.equal((await noticeOf('18.0.0')).what, '版本 18.0.0，从 main b46f8928 打的');
    assert.equal((await noticeOf(OLD_TAG)).what, `版本 ${OLD_TAG}，从 main b46f8928 打的`);
    assert.equal(await dbValue(admin, 'select whimwren_private.fleet_package_label_v1($1) v', [V]), V);
    assert.equal(await dbValue(admin, 'select whimwren_private.fleet_package_label_v1($1) v', ['g000040']), 'g000040');
    assert.equal(await dbValue(admin, 'select whimwren_private.fleet_package_label_v1($1) v', [OLD_TAG]), null);
    assert.equal(await dbValue(admin, 'select whimwren_private.fleet_package_label_v1($1) v', ['v2026']), null);

    // 上一封存：v 的前任是比它小的最新一个，g 的前任仍按 g 的顺序（行不带 Source，这函数只返回这样的行）。
    const priorLow = await insertSealed(admin, 'g000031', null);
    const priorHigh = await insertSealed(admin, 'g20261212120000', null);
    const previousOf = version => dbValue(admin, 'select (select grant_id from whimwren_private.fleet_previous_seal_v1($1,$2,$3)) v', [owner, repo, version]);
    assert.equal(await previousOf(V), priorHigh);
    assert.equal(await previousOf(G_NEW), priorHigh);
    assert.equal(await previousOf('g000040'), priorLow);
    assert.equal(await previousOf('g000031'), null);
    assert.equal((await registry(candidateOf(V))).previousSeal.version, 'g20261212120000');

    // 8. 封存排序：g000040 < g20261212131941 < v20261213093000；旧日期 tag 没有键，排在所有 g 之后（哪怕它封存得最晚）。
    const source = sha('ranking source');
    const grants = {};
    for (const version of ['g000040', G_NEW, V, OLD_TAG]) grants[version] = await insertSealed(admin, version, source);
    const classify = async preview => Object.fromEntries((await admin.query(
      'select version,classification from whimwren_private.fleet_seals_v1($1,$2)', [owner, preview ?? null])).rows.map(row => [row.version, row.classification]));
    assert.deepEqual(await classify(), { [V]: 'current', [G_NEW]: 'previous', g000040: 'outside', [OLD_TAG]: 'outside' });
    assert.deepEqual(await classify(grants[V]), { [V]: 'revoked', [G_NEW]: 'current', g000040: 'previous', [OLD_TAG]: 'outside' },
      '撤销预览：前任顺位补上，旧 tag 仍在所有 g 之后');
    // 撤销夹在中间的一包：封存序列保留相邻关系（fleet_seals_v1 的 first_live+1 是被撤销的那一包本身），不越过它借用更老的 g000040。
    assert.deepEqual(await classify(grants[G_NEW]), { [V]: 'current', [G_NEW]: 'revoked', g000040: 'outside', [OLD_TAG]: 'outside' },
      '撤销夹在中间的一包：相邻关系不变，上一封存位被它自己占着，不借用更老的一包');

    // 9. 残留引用：清理迁移已删旧函数，任何函数体都不再引用 fleet_package_generation_v1，旧函数本身也不在了。
    const referrers = async () => (await admin.query(`select p.oid::regprocedure::text n from pg_proc p join pg_namespace s on s.oid=p.pronamespace
      where s.nspname not in ('pg_catalog','information_schema') and s.nspname not like 'pg\\_%' and p.prosrc like '%fleet_package_generation_v1%'
      order by 1`)).rows.map(row => row.n);
    assert.deepEqual(await referrers(), []);
    assert.equal(await dbValue(admin, `select to_regprocedure('whimwren_private.fleet_package_generation_v1(text)') is null v`), true);
    assert.equal(await dbValue(admin, `select to_regprocedure('whimwren_private.fleet_package_version_v1(numeric)') is null v`), true);

    // 10. 删旧壳之后的全链上再放一遍：旧迁移指向的旧模式已删，同样整条拒绝，库里什么都不变。
    // 报缺的正是该迁移第一处补丁指向的签名（从迁移原文读）。
    const [, firstTarget] = readFileSync(new URL(`../supabase/migrations/${MIGRATION}`, import.meta.url), 'utf8')
      .match(/^select pg_temp\.fleet_gate_patch\('([^']+)'/m);
    await replayRejected(admin, { message: `function "${firstTarget}" does not exist` });
    assert.equal(await dbValue(admin, `select to_regprocedure('pg_temp.fleet_gate_patch(regprocedure,text,text)') is null v`), true,
      '补丁助手不留在库里');
  } finally { await db.close(); }
});

test('v 版本走完整链路：登记、接受门、Owner 授权、封存；前任取 g 的最新；封存当 current，节点报 v 证据对得上', async t => {
  const db = await seedPreviousSchema(t);
  try {
    await db.upgrade();
    const { admin } = db;
    const accepted = (version, source) => seedSealedPackage(db, version, source, {},
      async (input, registry, sealInput) => ({ input, registry, sealInput }));
    const predecessorOf = grantId => dbValue(admin, `select jsonb_build_object('repository',repository,'version',version,
      'commit',source_commit,'archiveSha256',archive_sha256,'requestSha256',request_sha256,'acceptanceSha256',acceptance_sha256) v
      from whimwren_private.fleet_accepted_v1 where grant_id=$1`, [grantId]);
    const migrationsSha256 = sha('recorded migration tree');
    const checkedAt = (await dbValue(admin, "select clock_timestamp()-interval '1 minute' v")).getTime();
    const record = (candidate, previous) => dbValue(admin, 'select whimwren_private.fleet_previous_interface_record_v1($1) v', [{
      contract: 'whimwren.fleet-previous-interface.v1', status: 'PASS', candidate: { repository: repo, commit: candidate.commit },
      previous, migrationsSha256, workflowCommit: candidate.commit, runId: '4321', checkedAt }]);
    const sealByKey = async ({ input, registry, sealInput }) =>
      sealInput({ ...input, snapshotToken: (await registry()).snapshotToken, migrationsSha256 });
    const targetOf = () => dbValue(admin, 'select whimwren_private.fleet_node_target_v1($1,$2) v', [owner, primary]);

    // 6. 节点目标：v 已接受、未封存，报 pending_seal（修前 v 读成 0，被当成可用的旧版本）。
    const candidateV = await accepted(V, installedSource);
    assert.deepEqual(await targetOf(), { status: 'pending_seal' });

    // 3. 全链路：先把前面两个 g 封存（第一个是历史封存，第二个带前任接口证据），再封 v。
    assert.equal((await seedSealedPackage(db, G_OLD, sha('Source ' + G_OLD))).status, 'sealed');
    assert.equal((await seedSealedPackage(db, G_NEW, sha('Source ' + G_NEW))).status, 'sealed');
    const grantOf = version => dbValue(admin, 'select grant_id v from whimwren_private.fleet_accepted_v1 where version=$1', [version]);

    // 5. previous-interface：v 的前任是 g20261212131941，不是 g000030；落表证据按这个前任核。
    await assert.rejects(sealByKey(candidateV), /fleet_previous_interface_evidence_required/, '没有落表证据不得封存');
    await assert.rejects(record(candidateV.input.candidate, await predecessorOf(await grantOf(G_OLD))),
      /fleet_previous_interface_predecessor_changed/, '前任写成更早的 g，即拒');
    assert.equal((await record(candidateV.input.candidate, await predecessorOf(await grantOf(G_NEW)))).status, 'recorded');
    const sealed = await sealByKey(candidateV);
    assert.equal(sealed.status, 'sealed', JSON.stringify(sealed));
    const persisted = await dbValue(admin, 'select previous_interface_evidence v from whimwren_private.fleet_accepted_v1 where grant_id=$1',
      [candidateV.input.grantId]);
    assert.deepEqual([persisted.candidate.commit, persisted.previous.version, persisted.migrationsSha256],
      [candidateV.input.candidate.commit, G_NEW, migrationsSha256]);

    // 4. 封存：v 是 current，g20261212131941 是 previous；节点目标不再是 pending_seal。
    const classes = Object.fromEntries((await admin.query('select version,classification from whimwren_private.fleet_seals_v1($1)', [owner]))
      .rows.map(row => [row.version, row.classification]));
    assert.deepEqual(classes, { [V]: 'current', [G_NEW]: 'previous', [G_OLD]: 'outside' });
    const target = await targetOf();
    assert.equal(target.version, V, JSON.stringify(target));
    assert.equal(target.grant_id, candidateV.input.grantId);

    // 节点报 v2 证据 packageVersion=v...：按比较键对上封存行，节点是 current，grantId 是那条封存的授权。
    const held = () => dbValue(admin, 'select whimwren_private.fleet_node_package_at_v1($1,$2,null) v', [owner, primary]);
    await admin.query('delete from whimwren_private.fleet_node_delivery_evidence_v1 where node_id=$1', [primary]);
    const insertEvidence = packageVersion => admin.query(`insert into whimwren_private.fleet_node_delivery_evidence_v1(node_id,user_id,
        registration_version,binding_generation,heartbeat_sequence,observed_at,evidence_sha256,evidence)
      select n.node_id,n.user_id,n.version,n.binding_generation,l.heartbeat_sequence,l.last_heartbeat_at,$2,
        jsonb_build_object('schemaVersion',2,'packageVersion',$3::text,'windowsSourceSha256',l.reported_source_sha256,
          'linuxSourceSha256',l.reported_source_sha256)
      from whimwren_private.ci_nodes_v1 n join whimwren_private.ci_node_liveness_v1 l using(node_id,user_id) where n.node_id=$1`,
    [primary, sha('evidence ' + packageVersion), packageVersion]);
    await insertEvidence(V);
    const current = await held();
    assert.deepEqual([current.classification, current.grantId, current.version], ['current', candidateV.input.grantId, V], JSON.stringify(current));
    // 证据是 v 的另一个版本：对不上任何封存，不是 current；version 不由数字拼回。
    await admin.query('delete from whimwren_private.fleet_node_delivery_evidence_v1 where node_id=$1', [primary]);
    await insertEvidence('v20261213093001');
    assert.notEqual((await held()).classification, 'current');
  } finally { await db.close(); }
});

// 发布闸门的探针（登记为必需，见 release-migrations.json）：新探针迁移前读回为假、迁移后读回为真；
// 旧探针（delivery、packageTimestamp、previousInterfaceGate）只认新文本（生产已应用 080000，清理迁移随后删了旧函数，旧文本不再可能出现），
// 所以迁移前读回为假、迁移后为真；fleetVersionV2 是 060000 的探针，前后都为真。
test('发布探针 fleetVersionGates：迁移前读回为假、迁移后为真；旧三个探针同样前假后真，fleetVersionV2 前后都为真', async t => {
  const db = await seedPreviousSchema(t);
  try {
    await db.upgrade({ before: MIGRATION });
    const { admin } = db;
    const plan = releaseRequirements('0'.repeat(40), file => readFileSync(new URL(`../../../${file}`, import.meta.url)));
    await admin.query('create schema if not exists supabase_migrations; create table if not exists supabase_migrations.schema_migrations(version text primary key, name text, statements text[])');
    const interfaces = async () => (await admin.query(readbackSql(plan)))[1].rows[0].jsonb_build_object.interfaces;
    const before = await interfaces();
    assert.equal(before.fleetVersionGates, false);
    assert.equal(before.fleetVersionV2, true, 'fleetVersionV2 迁移前');
    for (const probe of ['delivery', 'packageTimestamp', 'previousInterfaceGate']) assert.equal(before[probe], false, `${probe} 迁移前`);
    await db.migrate(MIGRATION);
    const after = await interfaces();
    assert.equal(after.fleetVersionGates, true);
    for (const probe of ['fleetVersionV2', 'delivery', 'packageTimestamp', 'previousInterfaceGate']) assert.equal(after[probe], true, `${probe} 迁移后`);
    // 探针读的是函数体：把 seals 排序换回旧写法，读回为假。
    const body = await dbValue(admin, `select pg_get_functiondef('whimwren_private.fleet_seals_v1(uuid,uuid)'::regprocedure) v`);
    await admin.query(body.replace('coalesce(whimwren_private.fleet_version_order_v1(a.version),0)', 'whimwren_private.fleet_package_generation_v1(a.version)'));
    assert.equal((await interfaces()).fleetVersionGates, false);
  } finally { await db.close(); }
});
