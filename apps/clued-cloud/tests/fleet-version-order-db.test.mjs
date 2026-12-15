// 服务端对节点版本串 g 与 v 的收取（任务 b886f783 PR-A 加、PR-G 清理，PLAN-version-naming-20261212-v3 §1.4、§3、§4.2、§6 S6、§8）。
// 节点交付证据只收 schemaVersion 2，带 packageVersion（字符串，v 加 14 位时间戳，或旧 g 串）；schemaVersion 1（旧数字键）整条拒。
// 版本比较键 fleet_version_order_v1 给 g、v 两类同一把尺；fleet_version_prefix_v1 只在每台在班节点的最新证据都是 2 时才返回 'v'；
// 列车节点视图 ci_train_fleet_v1 给 version 文本，页面直接显示它，不再有旧数字字段。
// 全部走真实心跳入口（whimwren_work_verify_v1 的 ci_node_heartbeat），库为隔离库，库按文件名顺序重放全部迁移。
import assert from 'node:assert/strict';
import test from 'node:test';
import { drill } from './merge-train-rollout-db.test.mjs';
import { readFileSync } from 'node:fs';
import { testDelivery } from './fleet-delivery-db-fixture.mjs';
import { readbackSql, releaseRequirements } from '../../../work/independent-ci-resident-v1/rollout/fleet/release-migrations.mjs';

async function setup(t) {
  const d = await drill(t);
  await d.enableV2();
  return d;
}

const dbNow = async d => (await d.one(d.admin, 'select clock_timestamp() v')).v.toISOString();
// 证据 v2：与 v1 同形，旧版本数字键换成 packageVersion（字符串），旧本机序号键换成 upgradeOrdinal。
const v2 = (node, source, at, packageVersion, extra = {}) => ({ ...testDelivery(node, source, null, at), upgradeOrdinal: 1, packageVersion, ...extra });
// 证据 v1（旧形状，已无发送方，服务端整条拒）：schemaVersion 1，旧数字副本与旧本机序号键，没有 packageVersion、upgradeOrdinal。
const v1 = (node, source, at, order, extra = {}) => {
  const { packageVersion, upgradeOrdinal, ...rest } = testDelivery(node, source, null, at);
  return { ...rest, schemaVersion: 1, installGeneration: 2, packageGeneration: order, ...extra };
};

async function heartbeat(d, node, source, delivery) {
  const at = await dbNow(d);
  return d.legacy(node, { action: 'ci_node_heartbeat', state: 'NORMAL', mode: 'STANDBY', probe: 'not-held', service_running: true,
    snapshot_age_seconds: 0, ci_source_manifest_sha256: source, fleet_delivery: delivery(at), fleet_runtime: { idle: true, selfcheckAt: at } });
}
const fleet = async (d, name) => (await d.admin.query('select whimwren_private.ci_train_fleet_v1($1,null) v', [d.user])).rows[0].v
  .find(row => row.name === name);
const order = async (d, version) => (await d.admin.query('select whimwren_private.fleet_version_order_v1($1)::text v', [version])).rows[0].v;
const evidenceOk = async (d, evidence) => (await d.admin.query('select whimwren_private.fleet_delivery_evidence_ok_v1($1::jsonb) v',
  [JSON.stringify(evidence)])).rows[0].v;
// 服务端不再收 v1，但清理前入库的 v1 行可能还在：直接把已存的证据行改回 v1 形态，读的是同一条已存行。
const storeV1 = async (d, node, source, order) => {
  const at = await dbNow(d);
  await d.admin.query('update whimwren_private.fleet_node_delivery_evidence_v1 set evidence=$2::jsonb where node_id=$1', [node.id, JSON.stringify(v1(node.id, source, at, order))]);
};
const prefix = async d => (await d.admin.query('select whimwren_private.fleet_version_prefix_v1() v')).rows[0].v;

test('fleet_version_order_v1：g000040 < g20261212131941 < v20261213093000，旧日期 tag 与非版本串没有键', async t => {
  const d = await setup(t);
  assert.equal((await d.admin.query(`select pg_typeof(whimwren_private.fleet_version_order_v1('g000040'))::text v`)).rows[0].v, 'numeric');
  const sorted = (await d.admin.query(`select v from unnest(array['v20261213093000','g20261212131941','g000040','g000023','v20261213093001'])
    v order by whimwren_private.fleet_version_order_v1(v)`)).rows.map(row => row.v);
  assert.deepEqual(sorted, ['g000023', 'g000040', 'g20261212131941', 'v20261213093000', 'v20261213093001']);
  assert.equal(await order(d, 'g000040'), '40');
  assert.equal(await order(d, 'g20261212131941'), '20261212131941');
  assert.equal(await order(d, 'v20261213093000'), '20261213093000');
  // 数字主体相同时两类前缀同一把尺（同一主体不会在两种前缀下并存，发布端分配时两类一起查）。
  assert.equal(await order(d, 'g20261213093000'), await order(d, 'v20261213093000'));
  // 旧 tag 形态（方案 §3）：fleet-node-2026.11.13-<hex> 没有键；界面照旧显示 tag。
  for (const none of ['fleet-node-2026.11.13-5444c2ac', 'g000000', 'g1234567', 'g20261305000000', 'v20261313093000', 'v2026121309300',
    'v202612130930000', 'v000040', 'V20261213093000', 'x20261213093000', '20261213093000', '', null]) {
    assert.equal(await order(d, none), null, String(none));
  }
});

test('证据 v2：packageVersion 字符串入库，ci_train_fleet_v1 给出 version 文本', async t => {
  const d = await setup(t);
  const desk = await d.addNode('desk');
  const source = d.digest('desk source');
  const reply = await heartbeat(d, desk, source, at => v2(desk.id, source, at, 'v20261213093000'));
  assert.equal(reply.status, 'ok', JSON.stringify(reply));
  const stored = (await d.admin.query('select evidence from whimwren_private.fleet_node_delivery_evidence_v1 where node_id=$1', [desk.id])).rows[0].evidence;
  assert.equal(stored.schemaVersion, 2);
  assert.equal(stored.packageVersion, 'v20261213093000');
  assert.equal(Object.hasOwn(stored, 'packageGeneration'), false);
  const row = await fleet(d, 'desk');
  assert.equal(row.version, 'v20261213093000', JSON.stringify(row));
  assert.equal(Object.hasOwn(row, 'generation'), false, '旧数字字段已删，只给 version');
  // 合并排队页的答复把 version 原样带给页面。
  const seen = await d.db.native('whimwren_merge_train_view_v1', {});
  assert.equal(seen.nodes.find(node => node.name === 'desk').version, 'v20261213093000', JSON.stringify(seen.nodes));

  // 旧 g 串在 v2 证据里同样收：数字主体不变，旧数字字段仍给数。
  const old = await heartbeat(d, desk, source, at => v2(desk.id, source, at, 'g20261212131941'));
  assert.equal(old.status, 'ok', JSON.stringify(old));
  const oldRow = await fleet(d, 'desk');
  assert.equal(oldRow.version, 'g20261212131941', JSON.stringify(oldRow));
});

// 清理（PR-G）：schemaVersion 1 不再有发送方，服务端整条拒；被拒的证据让整条心跳拒绝，库里不留 v1 行，已入库的 v2 证据不被改。
test('证据 v1 被拒：经心跳入口整条拒绝，不入库，不盖掉已有的 v2 证据；带 packageVersion 的 v1 同样拒', async t => {
  const d = await setup(t);
  const desk = await d.addNode('desk');
  const source = d.digest('desk source');
  assert.equal((await heartbeat(d, desk, source, at => v2(desk.id, source, at, 'v20261213093000'))).status, 'ok');
  for (const [name, delivery] of Object.entries({
    '旧数字键 v1': at => v1(desk.id, source, at, 36),
    '数字副本为 null 的 v1': at => v1(desk.id, source, at, null),
    'v1 带 packageVersion': at => v1(desk.id, source, at, 36, { packageVersion: 'v20261213093000' }),
    'v2 形状但 schemaVersion 写 1': at => ({ ...v2(desk.id, source, at, 'v20261213093000'), schemaVersion: 1 }),
  })) {
    await assert.rejects(heartbeat(d, desk, source, delivery), /fleet_delivery_evidence_invalid/, name);
  }
  const stored = (await d.admin.query('select evidence from whimwren_private.fleet_node_delivery_evidence_v1 where node_id=$1', [desk.id])).rows;
  assert.equal(stored.length, 1);
  assert.equal(stored[0].evidence.schemaVersion, 2);
  assert.equal(stored[0].evidence.packageVersion, 'v20261213093000');
  assert.equal((await fleet(d, 'desk')).version, 'v20261213093000');
});

test('证据校验：只收 schemaVersion 2，旧数字键与混用、坏串一律拒；被拒的证据不入库', async t => {
  const d = await setup(t);
  const node = d.uuid(), source = d.digest('source'), at = '2026-12-12T00:00:00.000Z';
  const ok = await (async () => ({
    v2: await evidenceOk(d, v2(node, source, at, 'v20261213093000')),
    v2Old: await evidenceOk(d, v2(node, source, at, 'g000040')),
    v2Null: await evidenceOk(d, v2(node, source, at, null)),
    v2Install: await evidenceOk(d, (({ upgradeOrdinal, ...rest }) => ({ ...rest, installGeneration: 2 }))(v2(node, source, at, 'v20261213093000'))),
  }))();
  assert.deepEqual(ok, { v2: true, v2Old: true, v2Null: true, v2Install: true });
  const refused = {
    'v1 旧数字键': v1(node, source, at, 36),
    'v1 数字副本为 null': v1(node, source, at, null),
    'v1 带 packageVersion': v1(node, source, at, 36, { packageVersion: 'v20261213093000' }),
    'v1 带 upgradeOrdinal': v1(node, source, at, 36, { upgradeOrdinal: 1 }),
    'v2 带 packageGeneration': v2(node, source, at, 'v20261213093000', { packageGeneration: 36 }),
    'v2 两个序号都带': v2(node, source, at, 'v20261213093000', { installGeneration: 2 }),
    'v2 缺 bindingGeneration': (({ bindingGeneration, ...rest }) => rest)(v2(node, source, at, 'v20261213093000')),
    'v2 缺 packageVersion': (({ packageVersion, ...rest }) => rest)(v2(node, source, at, 'v20261213093000')),
    'v2 两个序号都缺': (({ upgradeOrdinal, ...rest }) => rest)(v2(node, source, at, 'v20261213093000')),
    'v2 packageVersion 是数字': v2(node, source, at, 20261213093000),
    'v2 packageVersion 少一位': v2(node, source, at, 'v2026121309300'),
    'v2 packageVersion 多一位': v2(node, source, at, 'v202612130930000'),
    'v2 packageVersion 月份不对': v2(node, source, at, 'v20261313093000'),
    'v2 packageVersion 大写': v2(node, source, at, 'V20261213093000'),
    'v2 packageVersion 是旧日期 tag': v2(node, source, at, 'fleet-node-2026.11.13-5444c2ac'),
    'schemaVersion 3': { ...v2(node, source, at, 'v20261213093000'), schemaVersion: 3 },
    'schemaVersion 是串': { ...v2(node, source, at, 'v20261213093000'), schemaVersion: '2' },
  };
  for (const [name, evidence] of Object.entries(refused)) assert.equal(await evidenceOk(d, evidence), false, name);

  // 经心跳入口：被拒的证据让整条心跳拒绝，库里不留证据行。
  const desk = await d.addNode('desk');
  const deskSource = d.digest('desk source');
  await assert.rejects(heartbeat(d, desk, deskSource, deliveredAt => v2(desk.id, deskSource, deliveredAt, 'v2026121309300')),
    /fleet_delivery_evidence_invalid/);
  assert.equal((await d.admin.query('select count(*)::int n from whimwren_private.fleet_node_delivery_evidence_v1 where node_id=$1', [desk.id])).rows[0].n, 0);
});

test('fleet_version_prefix_v1：有一台在班节点已存的最新证据 schemaVersion=1 即 g，全部为 2 才 v', async t => {
  const d = await setup(t);
  const desk = await d.addNode('desk');
  const turing = await d.addNode('turing');
  const sources = { desk: d.digest('desk source'), turing: d.digest('turing source') };
  assert.equal(await prefix(d), 'g', '没有任何证据：证明不了谁读得懂 v');
  assert.equal((await heartbeat(d, desk, sources.desk, at => v2(desk.id, sources.desk, at, 'g20261212131941'))).status, 'ok');
  assert.equal(await prefix(d), 'g', '另一台没有证据');
  assert.equal((await heartbeat(d, turing, sources.turing, at => v2(turing.id, sources.turing, at, 'g20261212131941'))).status, 'ok');
  await storeV1(d, turing, sources.turing, 40);
  assert.equal(await prefix(d), 'g', '有一台已存的最新证据是 schemaVersion 1');
  assert.equal((await heartbeat(d, turing, sources.turing, at => v2(turing.id, sources.turing, at, 'g20261212131941'))).status, 'ok');
  assert.equal(await prefix(d), 'v', '两台都是 schemaVersion 2');
  // “最新”：同一台已存的证据是 v1 就不是 v。
  await storeV1(d, desk, sources.desk, 40);
  assert.equal(await prefix(d), 'g');
  assert.equal((await heartbeat(d, desk, sources.desk, at => v2(desk.id, sources.desk, at, 'g20261212131941'))).status, 'ok');
  assert.equal(await prefix(d), 'v');
  // 摘除的节点不拦（退役或撤销后不再是列车的节点）。
  const extra = await d.addNode('extra');
  assert.equal(await prefix(d), 'g', '新登记的在班节点还没有证据');
  await d.admin.query(`update whimwren_private.ci_nodes_v1 set state='retired' where node_id=$1`, [extra.id]);
  assert.equal(await prefix(d), 'v');
});

// 证据只认与节点行同一登记版本、同一绑定轮换号的：重新登记（版本或绑定轮换号变了）后新心跳还没到，旧 v2 证据不算数，前缀回到 g。
test('fleet_version_prefix_v1：重新登记后没有新心跳，前缀回到 g；新心跳到了再回 v', async t => {
  for (const column of ['version', 'binding_generation']) {
    const d = await setup(t);
    const desk = await d.addNode('desk');
    const source = d.digest('desk source');
    assert.equal((await heartbeat(d, desk, source, at => v2(desk.id, source, at, 'v20261213093000'))).status, 'ok');
    assert.equal(await prefix(d), 'v', column);
    await d.admin.query(`update whimwren_private.ci_nodes_v1 set ${column}=${column}+1 where node_id=$1`, [desk.id]);
    assert.equal(await prefix(d), 'g', `${column} 变了、新心跳未到：旧证据不算数`);
    // 与节点持有哪个版本的唯一判定同一结论：旧证据下它也读不出版本。
    assert.equal((await d.admin.query(`select whimwren_private.fleet_node_package_v1($1,$2)->>'version' v`, [d.user, desk.id])).rows[0].v, null);
    await d.admin.query(`update whimwren_private.fleet_node_delivery_evidence_v1 set ${column === 'version' ? 'registration_version' : 'binding_generation'}=
      ${column === 'version' ? 'registration_version' : 'binding_generation'}+1 where node_id=$1`, [desk.id]);
    assert.equal(await prefix(d), 'v', `${column} 对上了（新证据到了）`);
  }
});

// 封存匹配按比较键：封存行 v20261213093000 与 v2 证据的 packageVersion 对上，节点是 current，grantId 是那条封存的授权。
test('证据 v2 与封存版本按比较键对上：节点是 current，grantId 对得上', async t => {
  const d = await setup(t);
  const desk = await d.addNode('desk');
  const source = d.digest('desk source');
  const REPO = 'acme/widgets';
  const seal = async version => {
    const grant = d.uuid(), archive = d.digest(`archive ${version}`), request = d.digest(`request ${version}`);
    await d.admin.query('set session_replication_role=replica');
    await d.admin.query(`insert into whimwren_private.release_identity_v1(user_id,repository,anchor_binding_id,receipt_id) values($1,$2,$3,$4)
      on conflict do nothing`, [d.user, REPO, d.uuid(), d.uuid()]);
    await d.admin.query(`insert into whimwren_private.owner_grants_v1(id,user_id,grantee_binding_id,action,resources,max_uses,granted_at,expires_at,
        request_id,token_id,receipt_id,granted_session_id)
      values($1,$2,$3,'fleet.accept',array[$4::text],1,now(),now()+interval '1 hour',$5,$6,$7,'s')`,
    [grant, d.user, d.uuid(), `fleet-node:${REPO}/${version}/${archive}/${request}`, d.uuid(), d.uuid(), d.uuid()]);
    await d.admin.query(`insert into whimwren_private.fleet_accepted_v1(user_id,repository,version,archive_sha256,request_sha256,grant_id,receipt_id,
        binding_id,accepted_at,sealed_at,acceptance_sha256,source_sha256,source_commit)
      values($1,$2,$3,$4,$5,$6,$7,$8,now(),now(),$9,$10,$11)`,
    [d.user, REPO, version, archive, request, grant, d.uuid(), d.uuid(), d.digest(`acceptance ${version}`), source, 'a'.repeat(40)]);
    await d.admin.query('set session_replication_role=origin');
    return grant;
  };
  const grant = await seal('v20261213093000');
  assert.equal((await heartbeat(d, desk, source, at => v2(desk.id, source, at, 'v20261213093000'))).status, 'ok');
  const held = (await d.admin.query('select whimwren_private.fleet_node_package_v1($1,$2) v', [d.user, desk.id])).rows[0].v;
  assert.deepEqual([held.classification, held.grantId, held.version], ['current', grant, 'v20261213093000'], JSON.stringify(held));
  // 证据是别的版本：对不上封存，不是 current；version 仍是证据里的串，不经数字拼回。
  assert.equal((await heartbeat(d, desk, source, at => v2(desk.id, source, at, 'v20261213093001'))).status, 'ok');
  const other = (await d.admin.query('select whimwren_private.fleet_node_package_v1($1,$2) v', [d.user, desk.id])).rows[0].v;
  assert.notEqual(other.classification, 'current', JSON.stringify(other));
  assert.equal(other.version, 'v20261213093001');
});

// 发布闸门的探针（登记为必需，见 release-migrations.json）：迁移应用后在库里读回为真；读回为真才不会把发布永远挡住。
test('发布探针 fleetVersionV2：迁移应用后读回为真，证据函数体换回旧版则读回为假', async t => {
  const d = await setup(t);
  const plan = releaseRequirements('0'.repeat(40), file => readFileSync(new URL(`../../../${file}`, import.meta.url)));
  await d.admin.query('create schema if not exists supabase_migrations; create table if not exists supabase_migrations.schema_migrations(version text primary key, name text, statements text[])');
  const interfaces = async () => (await d.admin.query(readbackSql(plan)))[1].rows[0].jsonb_build_object.interfaces;
  assert.equal((await interfaces()).fleetVersionV2, true);
  const body = (await d.admin.query(`select pg_get_functiondef('whimwren_private.fleet_delivery_evidence_ok_v1(jsonb)'::regprocedure) v`)).rows[0].v;
  await d.admin.query(body.replaceAll('packageVersion', 'packageVersionX'));
  assert.equal((await interfaces()).fleetVersionV2, false);
});

// 清理迁移的探针 fleetEvidenceCleanup：迁移应用后读回为真；证据函数体放回接受 schemaVersion 1 的旧分支则读回为假。
test('发布探针 fleetEvidenceCleanup：迁移应用后读回为真，证据函数体放回 v1 分支则读回为假', async t => {
  const d = await setup(t);
  const plan = releaseRequirements('0'.repeat(40), file => readFileSync(new URL(`../../../${file}`, import.meta.url)));
  await d.admin.query('create schema if not exists supabase_migrations; create table if not exists supabase_migrations.schema_migrations(version text primary key, name text, statements text[])');
  const interfaces = async () => (await d.admin.query(readbackSql(plan)))[1].rows[0].jsonb_build_object.interfaces;
  assert.equal((await interfaces()).fleetEvidenceCleanup, true);
  const body = (await d.admin.query(`select pg_get_functiondef('whimwren_private.fleet_delivery_evidence_ok_v1(jsonb)'::regprocedure) v`)).rows[0].v;
  await d.admin.query(body.replace(`if e->'schemaVersion' is distinct from '2'::jsonb then`, `if e->'schemaVersion' not in ('1'::jsonb,'2'::jsonb) then`));
  assert.equal((await interfaces()).fleetEvidenceCleanup, false);
});

// b886f783 PR-D（用例 8）：公开匿名读取只包一层私有判定；只给 anon 执行，其余角色一律 permission denied。
test('public.whimwren_fleet_version_prefix_v1：anon 得到 { prefix } 且与私有函数一致；其余角色拒绝', async t => {
  const d = await setup(t);
  const anonPrefix = async () => (await d.anon.query('select public.whimwren_fleet_version_prefix_v1() v')).rows[0].v;
  assert.deepEqual(await anonPrefix(), { prefix: 'g' }, '没有任何证据时是 g');
  const desk = await d.addNode('desk');
  const source = d.digest('desk source');
  assert.equal((await heartbeat(d, desk, source, at => v2(desk.id, source, at, 'v20261213093000'))).status, 'ok');
  assert.equal((await anonPrefix()).prefix, 'v');
  assert.deepEqual(await anonPrefix(), { prefix: await prefix(d) }, '与私有判定同一结论');
  for (const role of ['authenticated', 'service_role']) {
    await d.admin.query(`set role ${role}`);
    try {
      await assert.rejects(d.admin.query('select public.whimwren_fleet_version_prefix_v1()'), /permission denied/);
    } finally { await d.admin.query('reset role'); }
  }
});
