// 服务端双收节点版本串 g 与 v（任务 b886f783 PR-A，PLAN-version-naming-20261212-v3 §1.4、§3、§4.2、§8）。
// 节点交付证据 schemaVersion 2 带 packageVersion（字符串，v 加 14 位时间戳，或旧 g 串）；schemaVersion 1 带 packageGeneration（数字）照收。
// 版本比较键 fleet_version_order_v1 给 g、v 两类同一把尺；fleet_version_prefix_v1 只在每台在班节点的最新证据都是 2 时才返回 'v'；
// 列车节点视图 ci_train_fleet_v1 在原 generation 之外多给 version 文本，页面直接显示它，不经数字回拼。
// 全部走真实心跳入口（clued_work_verify_v1 的 ci_node_heartbeat），库为隔离库，库按文件名顺序重放全部迁移。
import assert from 'node:assert/strict';
import test from 'node:test';
import { drill } from './merge-train-rollout-db.test.mjs';
import { testDelivery } from './fleet-delivery-db-fixture.mjs';

async function setup(t) {
  const d = await drill(t);
  await d.enableV2();
  return d;
}

const dbNow = async d => (await d.one(d.admin, 'select clock_timestamp() v')).v.toISOString();
// 证据 v2：与 v1 同形，packageGeneration 换成 packageVersion（字符串），installGeneration 换成 upgradeOrdinal。
const v2 = (node, source, at, packageVersion, extra = {}) => {
  const { packageGeneration, installGeneration, ...rest } = testDelivery(node, source, 1, at);
  return { ...rest, schemaVersion: 2, upgradeOrdinal: 1, packageVersion, ...extra };
};
const v1 = (node, source, at, generation, extra = {}) => ({ ...testDelivery(node, source, generation, at), ...extra });

async function heartbeat(d, node, source, delivery) {
  const at = await dbNow(d);
  return d.legacy(node, { action: 'ci_node_heartbeat', state: 'NORMAL', mode: 'STANDBY', probe: 'not-held', service_running: true,
    snapshot_age_seconds: 0, ci_source_manifest_sha256: source, fleet_delivery: delivery(at), fleet_runtime: { idle: true, selfcheckAt: at } });
}
const fleet = async (d, name) => (await d.admin.query('select clued_private.ci_train_fleet_v1($1,null) v', [d.user])).rows[0].v
  .find(row => row.name === name);
const order = async (d, version) => (await d.admin.query('select clued_private.fleet_version_order_v1($1)::text v', [version])).rows[0].v;
const evidenceOk = async (d, evidence) => (await d.admin.query('select clued_private.fleet_delivery_evidence_ok_v1($1::jsonb) v',
  [JSON.stringify(evidence)])).rows[0].v;
const prefix = async d => (await d.admin.query('select clued_private.fleet_version_prefix_v1() v')).rows[0].v;

test('fleet_version_order_v1：g000040 < g20261212131941 < v20261213093000，旧日期 tag 与非版本串没有键', async t => {
  const d = await setup(t);
  assert.equal((await d.admin.query(`select pg_typeof(clued_private.fleet_version_order_v1('g000040'))::text v`)).rows[0].v, 'numeric');
  const sorted = (await d.admin.query(`select v from unnest(array['v20261213093000','g20261212131941','g000040','g000023','v20261213093001'])
    v order by clued_private.fleet_version_order_v1(v)`)).rows.map(row => row.v);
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

test('证据 v2：packageVersion 字符串入库，ci_train_fleet_v1 给出 version 文本；证据 v1 照旧入库', async t => {
  const d = await setup(t);
  const desk = await d.addNode('desk');
  const source = d.digest('desk source');
  const reply = await heartbeat(d, desk, source, at => v2(desk.id, source, at, 'v20261213093000'));
  assert.equal(reply.status, 'ok', JSON.stringify(reply));
  const stored = (await d.admin.query('select evidence from clued_private.fleet_node_delivery_evidence_v1 where node_id=$1', [desk.id])).rows[0].evidence;
  assert.equal(stored.schemaVersion, 2);
  assert.equal(stored.packageVersion, 'v20261213093000');
  assert.equal(Object.hasOwn(stored, 'packageGeneration'), false);
  const row = await fleet(d, 'desk');
  assert.equal(row.version, 'v20261213093000', JSON.stringify(row));
  assert.ok(Object.hasOwn(row, 'generation'), '原 generation 字段保留，只加 version');
  // 合并排队页的答复把 version 原样带给页面。
  const seen = await d.db.native('clued_merge_train_view_v1', {});
  assert.equal(seen.nodes.find(node => node.name === 'desk').version, 'v20261213093000', JSON.stringify(seen.nodes));

  // 旧 g 串在 v2 证据里同样收：数字主体不变，generation 仍给数。
  const old = await heartbeat(d, desk, source, at => v2(desk.id, source, at, 'g20261212131941'));
  assert.equal(old.status, 'ok', JSON.stringify(old));
  const oldRow = await fleet(d, 'desk');
  assert.deepEqual([oldRow.version, oldRow.generation], ['g20261212131941', 20261212131941], JSON.stringify(oldRow));

  // 反向：证据 v1（packageGeneration 数字）照旧入库，version 由数字拼回 g 串。
  const legacy = await heartbeat(d, desk, source, at => v1(desk.id, source, at, 36));
  assert.equal(legacy.status, 'ok', JSON.stringify(legacy));
  const stored1 = (await d.admin.query('select evidence from clued_private.fleet_node_delivery_evidence_v1 where node_id=$1', [desk.id])).rows[0].evidence;
  assert.equal(stored1.schemaVersion, 1);
  assert.equal(stored1.packageGeneration, 36);
  const row1 = await fleet(d, 'desk');
  assert.deepEqual([row1.version, row1.generation], ['g000036', 36], JSON.stringify(row1));
});

test('证据校验：schemaVersion 1 与 2 各收各的字段，混用与坏串一律拒；被拒的证据不入库', async t => {
  const d = await setup(t);
  const node = d.uuid(), source = d.digest('source'), at = '2026-12-12T00:00:00.000Z';
  const ok = await (async () => ({
    v1: await evidenceOk(d, v1(node, source, at, 36)),
    v1Null: await evidenceOk(d, v1(node, source, at, null)),
    v2: await evidenceOk(d, v2(node, source, at, 'v20261213093000')),
    v2Old: await evidenceOk(d, v2(node, source, at, 'g000040')),
    v2Null: await evidenceOk(d, v2(node, source, at, null)),
    v2Install: await evidenceOk(d, (({ upgradeOrdinal, ...rest }) => ({ ...rest, installGeneration: 2 }))(v2(node, source, at, 'v20261213093000'))),
  }))();
  assert.deepEqual(ok, { v1: true, v1Null: true, v2: true, v2Old: true, v2Null: true, v2Install: true });
  const refused = {
    'v1 带 packageVersion': v1(node, source, at, 36, { packageVersion: 'v20261213093000' }),
    'v1 带 upgradeOrdinal': v1(node, source, at, 36, { upgradeOrdinal: 1 }),
    'v2 带 packageGeneration': v2(node, source, at, 'v20261213093000', { packageGeneration: 36 }),
    'v2 两个序号都带': v2(node, source, at, 'v20261213093000', { installGeneration: 2 }),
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
  assert.equal((await d.admin.query('select count(*)::int n from clued_private.fleet_node_delivery_evidence_v1 where node_id=$1', [desk.id])).rows[0].n, 0);
});

test('fleet_version_prefix_v1：有一台在班节点最新证据 schemaVersion=1 即 g，全部为 2 才 v', async t => {
  const d = await setup(t);
  const desk = await d.addNode('desk');
  const turing = await d.addNode('turing');
  const sources = { desk: d.digest('desk source'), turing: d.digest('turing source') };
  assert.equal(await prefix(d), 'g', '没有任何证据：证明不了谁读得懂 v');
  assert.equal((await heartbeat(d, desk, sources.desk, at => v2(desk.id, sources.desk, at, 'g20261212131941'))).status, 'ok');
  assert.equal(await prefix(d), 'g', '另一台没有证据');
  assert.equal((await heartbeat(d, turing, sources.turing, at => v1(turing.id, sources.turing, at, 40))).status, 'ok');
  assert.equal(await prefix(d), 'g', '有一台最新证据是 schemaVersion 1');
  assert.equal((await heartbeat(d, turing, sources.turing, at => v2(turing.id, sources.turing, at, 'g20261212131941'))).status, 'ok');
  assert.equal(await prefix(d), 'v', '两台都是 schemaVersion 2');
  // “最新”：同一台回到 v1（例如回滚重装）就不再是 v。
  assert.equal((await heartbeat(d, desk, sources.desk, at => v1(desk.id, sources.desk, at, 40))).status, 'ok');
  assert.equal(await prefix(d), 'g');
  assert.equal((await heartbeat(d, desk, sources.desk, at => v2(desk.id, sources.desk, at, 'g20261212131941'))).status, 'ok');
  assert.equal(await prefix(d), 'v');
  // 摘除的节点不拦（退役或撤销后不再是列车的节点）。
  const extra = await d.addNode('extra');
  assert.equal(await prefix(d), 'g', '新登记的在班节点还没有证据');
  await d.admin.query(`update clued_private.ci_nodes_v1 set state='retired' where node_id=$1`, [extra.id]);
  assert.equal(await prefix(d), 'v');
});
