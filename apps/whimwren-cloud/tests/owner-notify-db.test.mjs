import { stopCluster, removeTestDirectory, EPHEMERAL_POSTGRES_FLAGS, EPHEMERAL_INITDB_FLAGS, startCluster } from './cluster-cleanup.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { newCluster } from './pg-cluster-fixture.mjs';
import { allowRawTestBindings } from './raw-binding-grants-fixture.mjs';
import { GATEWAY_ROLE, assertGatewayCloseoutBoundary, setWorkerGatewayCaller } from './worker-gateway-caller-fixture.mjs';
import { installReleaseIdentityFixture } from './release-identity-fixture.mjs';
// 版本显示规则在节点侧只有一处（selfcheck.versionLabelOf），合并队列页锁的是同一个函数：库里的文字要对上它。
import { versionLabelOf } from '../../../work/independent-ci-resident-v1/src/selfcheck.mjs';

// 通知 Owner 去确认（迁移 20261206100000_owner_request_notify_v1；设计 D:/w/tmp/PLAN-owner-confirm-notify-20261205.md
// §2.1、§4 第 1 条；逐字改法 PLAN-owner-confirm-notify-20261205-db-edits）：每个要 Owner 点的动作都带三句话，缺一句插不进；
// 一条请求的提醒（是什么、为什么只能 Owner 点、点了会怎样、不点会怎样、链接与北京时间的到期）只由库里一个函数算出；
// “待通知”按请求表的状态算：待确认、未过期、Owner 有设备、还没送达过。Worker 网关取待通知、回报送达；
// 接受门的匿名读另给提醒和送达时间。拒、过期、批、自动批准的请求都不再提醒。

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ACTION = 'fleet.accept';
const REPO = 'tdoljyj/cross-memory-system';
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString('hex');
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
// The sign-in time in the session claims: a constant (grants need no recent sign-in, Decision 667f588b).
const SIGNED_IN = 1795000000;
const session = (sub, sessionId = 'sess-main', extra = {}) =>
  ({ sub, role: 'authenticated', session_id: sessionId, aal: 'aal1',
    amr: [{ method: 'password', timestamp: SIGNED_IN }], ...extra });
const hex = (c) => c.repeat(64);
const resource = (version, tar, request) => `fleet-node:${REPO}/${version}/${hex(tar)}/${hex(request)}`;
const COMMIT = 'b46f8928' + 'c'.repeat(32);
const NOTICE_KEYS = ['confirm_path', 'expires_at', 'expires_text', 'if_approved', 'if_ignored', 'what', 'why'];
const FLEET_WHY = '新节点包要装到全部登记节点上，只能由 Owner 决定接受';
const FLEET_IF_APPROVED = '全部登记节点原地升级，当班节点升级时 CI 暂停几分钟';
const FLEET_IF_IGNORED = '发布命令一直等待，节点停在上一代；请求 24 小时后过期可重开';
const RELEASE_TITLE = '运行生产发布（deploy 模式）';
const PHONE = 'https://fcm.googleapis.com/fcm/send/phone-' + 'p'.repeat(20);
const LAPTOP = 'https://wns2-db5p.notify.windows.com/w/?token=laptop+' + 'l'.repeat(20);
const OTHER = 'https://updates.push.services.mozilla.com/wpush/v2/other-' + 'o'.repeat(20);
// The Worker's own address (wrangler 的 WHIMWREN_OWNER_NOTIFY_WAKE_URL)：库的触发器提交时向它发一个空的 POST。
const WAKE_URL = 'https://clued.pixelgrav.com/api/owner-notify/wake';
// A browser's PushSubscription.toJSON(): the P-256 public key (65 bytes, base64url, starts with B) and a 16-byte secret.
const device = (endpoint) => {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return { endpoint, expirationTime: null,
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } };
};
// A VAPID pair as the Worker makes one: the public key uncompressed, the private scalar 32 bytes, both base64url.
const vapidPair = () => {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return { public_key: ecdh.getPublicKey().toString('base64url'), private_key: crypto.randomBytes(32).toString('base64url') };
};
const pushed = (d) => ({ endpoint: d.endpoint, p256dh: d.keys.p256dh, auth: d.keys.auth });
const beijing = (iso) => `北京时间 ${new Date(Date.parse(iso) + 8 * 3600000).toISOString().slice(0, 16).replace('T', ' ')} 前有效`;

test('owner notify: every request the Owner must confirm is pushed once, with five facts, to the Owner\'s devices', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-owner-notify-'));
  const server = newCluster({
    databaseDir: directory, user: 'postgres', password: hash(),
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); },
  });
  const clients = [];
  const connect = async (role) => {
    const client = server.getPgClient(); clients.push(client); await client.connect();
    if (role) await client.query(`set role ${role}`);
    return client;
  };
  try {
    await startCluster(server);
    const admin = await connect();
    await admin.query(`create role anon nologin; create role authenticated nologin;
      create role service_role nologin bypassrls; create role authenticator nologin noinherit;
      create schema auth; create schema extensions; create extension pgcrypto with schema extensions;
      create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,
        banned_until timestamptz,deleted_at timestamptz);
      create function auth.uid() returns uuid language sql stable as
        $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      create function auth.jwt() returns jsonb language sql stable as
        $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
      grant usage on schema auth,extensions to anon,authenticated,service_role;
      grant execute on function auth.uid(),auth.jwt() to anon,authenticated,service_role;`);
    const names = (await fs.readdir(path.join(root, 'supabase/migrations'))).filter((name) => name.endsWith('.sql')).sort();
    for (const name of names) {
      try { await admin.query(await fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    await allowRawTestBindings(admin);

    const owner = uuid();
    const stranger = uuid();
    await admin.query(`insert into auth.users(id,email,email_confirmed_at)
      values($1,'owner-notify@example.invalid',now()),($2,'owner-notify-other@example.invalid',now())`, [owner, stranger]);
    const oldRelease = (await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','old-release',$2,array['context:write'],array['*']) returning id`, [owner, hash()])).rows[0].id;
    // The release identity of 20261119130000, written directly (20261211120000 retired the role it came from).
    await installReleaseIdentityFixture(admin, oldRelease, REPO);

    const anon = await connect('anon');
    const human = await connect('authenticated');
    const service = await connect('service_role');
    const gateway = await connect();
    await setWorkerGatewayCaller(gateway);
    // PostgREST passes the gateway's Bearer in request.headers; the RPC's first argument is its SHA-256.
    const TOKEN = 'gateway-' + hash();
    await gateway.query("select set_config('request.headers',$1,false)", [JSON.stringify({ authorization: 'Bearer ' + TOKEN })]);

    const value = async (client, sql, params = []) => (await client.query(sql, params)).rows[0].v;
    const native = async (name, input, claims = session(owner)) => {
      await human.query("select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)",
        [claims.sub ?? '', JSON.stringify(claims)]);
      return (await human.query(`select public.${name}($1) v`, [input])).rows[0].v;
    };
    const committed = (result) => { assert.equal(result.status, 'committed', JSON.stringify(result)); return result; };
    // Task 76b9825e: fleet.accept follows the automatic approval switch now. The Owner's pending
    // requests below need it off; the automatic-approval cases (release.production) need it on.
    const autoApprove = async (enabled) => {
      const listed = await native('whimwren_owner_grants_list_v1', {});
      committed(await native('whimwren_owner_auto_approve_set_v1', { enabled, base_version: listed.auto_approve.version }));
      assert.equal((await native('whimwren_owner_grants_list_v1', {})).auto_approve.on, enabled, `switch ${enabled}`);
    };
    const issued = (result) => { assert.equal(result.status, 'issued', JSON.stringify(result)); return result; };
    const fails = async (promise, code, message) => {
      await assert.rejects(promise, (error) => {
        assert.equal(error.code, code, error.message);
        assert.match(error.message, message);
        return true;
      });
    };
    // The release workflow's database login is the migration login: this test's admin connection.
    const door = (input) => value(admin, 'select whimwren_private.fleet_accept_door_v1($1) v', [JSON.stringify(input)]);
    const ask = (res, extra = {}) => door({ action: ACTION, resources: [res], run_id: '4242', run_attempt: '1', ...extra });
    const read = (res) => value(anon, 'select public.whimwren_fleet_accept_status_v1($1) v', [res]);
    const noticeOf = (res) => value(anon, 'select public.whimwren_fleet_accept_notice_v1($1) v', [res]);
    const publicRequest = (id) => value(admin,
      'select whimwren_private.owner_request_public_v1(r) v from whimwren_private.owner_requests_v1 r where r.id=$1', [id]);
    const noticeFor = (row) => value(admin, `select whimwren_private.owner_request_notice_v1(
      jsonb_populate_record(null::whimwren_private.owner_requests_v1,$1::jsonb)) v`, [JSON.stringify(row)]);
    const subject = (id) => value(admin, 'select subject v from whimwren_private.owner_requests_v1 where id=$1', [id]);
    const gatewayRpc = (name, input, proof = sha(TOKEN), client = gateway) =>
      value(client, `select public.${name}($1,$2::jsonb) v`, [proof, JSON.stringify(input)]);
    const due = (input = {}) => gatewayRpc('whimwren_owner_notify_due_v1', input);
    const report = (results) => gatewayRpc('whimwren_owner_notify_report_v1', { results });
    const dueIds = async () => (await due()).requests.map((r) => r.request_id);
    const subscribe = (input, claims = session(owner)) => native('whimwren_owner_notify_subscribe_v1', input, claims);
    const unsubscribe = (input, claims = session(owner)) => native('whimwren_owner_notify_unsubscribe_v1', input, claims);
    const notifyStatus = (input = {}, claims = session(owner)) => native('whimwren_owner_notify_status_v1', input, claims);
    const issue = (requestId) => native('whimwren_owner_grant_confirmation_issue_v1', { request_id: requestId, choice: 'once' });
    const approve = async (requestId) => {
      const token = issued(await issue(requestId));
      return native('whimwren_owner_grant_v1', { confirmation_token: token.confirmation_token, view_digest: token.view_digest });
    };
    const actions = async () => (await admin.query(`select action,owner_why,if_approved,if_ignored
      from whimwren_private.owner_grant_actions order by action`)).rows;
    const delivery = async (id) => (await admin.query(`select first_sent_at,to_jsonb(first_sent_at) sent_json,devices,last_error
      from whimwren_private.owner_notify_deliveries_v1 where request_id=$1`, [id])).rows[0];
    const devicesOf = (user) => value(admin,
      'select count(*)::int v from whimwren_private.owner_notify_subscriptions_v1 where user_id=$1', [user]);
    // 测试集群没有 pg_net：桩 net.http_post 每次调用记一行，用来数唤醒发了几次、发给谁。
    const wakeCalls = async () => (await admin.query(
      'select url, body from whimwren_private.owner_notify_wake_calls_v1 order by seq')).rows;

    const R1 = resource('18.0.0', 'a', 'b');
    let first;
    let phone;
    let laptop;

    await t.test('1. 每个动作都带三句话；提醒五件事齐全；时间写北京时间', async () => {
      const rows = await actions();
      assert.equal(rows.length, 17, 'the seventeen registered actions');
      for (const row of rows) {
        for (const key of ['owner_why', 'if_approved', 'if_ignored']) {
          assert.ok(typeof row[key] === 'string' && row[key].length >= 1 && row[key].length <= 200, `${row.action} ${key}`);
        }
      }
      assert.deepEqual(rows.find((row) => row.action === ACTION),
        { action: ACTION, owner_why: FLEET_WHY, if_approved: FLEET_IF_APPROVED, if_ignored: FLEET_IF_IGNORED });
      // A new action without the three sentences cannot be registered; none of them may be emptied or run long.
      for (const column of ['owner_why', 'if_approved', 'if_ignored']) {
        for (const text of [null, '', '长'.repeat(201)]) {
          await assert.rejects(admin.query(`update whimwren_private.owner_grant_actions set ${column}=$1 where action=$2`, [text, ACTION]),
            /owner_grant_actions_notice_check/, `${column} ${String(text).length}`);
        }
      }
      await assert.rejects(admin.query(`insert into whimwren_private.owner_grant_actions(action,doors,title,risk)
        values('test.no_sentences',array['test'],'测试','high')`), /owner_grant_actions_notice_check/);
      await admin.query('begin');
      try {
        await admin.query(`insert into whimwren_private.owner_grant_actions(action,doors,title,risk,owner_why,if_approved,if_ignored)
          values('test.with_sentences',array['test'],'测试','high','为什么','点了','不点')`);
      } finally { await admin.query('rollback'); }

      // The five facts, from one function. A package of generation 37, built from a main commit.
      const id = uuid();
      let notice = await noticeFor({ id, action: ACTION, resources: [resource('g000037', 'a', 'b')],
        expires_at: '2026-12-06T16:30:00Z', subject: { commit: COMMIT } });
      assert.deepEqual(Object.keys(notice).sort(), NOTICE_KEYS);
      assert.deepEqual([notice.what, notice.why, notice.if_approved, notice.if_ignored, notice.confirm_path, notice.expires_text],
        ['版本 g000037，从 main b46f8928 打的', FLEET_WHY, FLEET_IF_APPROVED, FLEET_IF_IGNORED, `/confirm/${id}`,
          '北京时间 2026-12-07 00:30 前有效']);
      assert.equal(Date.parse(notice.expires_at), Date.parse('2026-12-06T16:30:00Z'));
      // A version that is not a generation, no commit known: the version itself.
      notice = await noticeFor({ id, action: ACTION, resources: [R1], expires_at: '2026-12-06T16:30:00Z' });
      assert.equal(notice.what, '版本 18.0.0');
      // Any other action: its title and the first resource, and how many there are.
      notice = await noticeFor({ id, action: 'release.production',
        resources: [`repo:${REPO}/${'a'.repeat(40)}`, `repo:${REPO}/${'b'.repeat(40)}`], expires_at: '2026-12-06T16:30:00Z' });
      assert.equal(notice.what, `${RELEASE_TITLE}：repo:${REPO}/${'a'.repeat(40)} 等 2 项`);
      assert.deepEqual(Object.keys(notice).sort(), NOTICE_KEYS);
      for (const key of ['why', 'if_approved', 'if_ignored']) assert.ok(notice[key].length > 0, key);
    });

    // 文案按包名显示，不再按“第 N 代”：时间戳包写北京时间（与节点侧 versionLabelOf 一字不差），
    // 旧号写原名，不是包名的版本照旧写原样；任何形状都不出现“代”字。
    await t.test('1b. 版本按包名显示：时间戳写北京时间，旧号写原名，不写第 N 代', async () => {
      const id = uuid();
      let notice = await noticeFor({ id, action: ACTION, resources: [resource('g20261207224814', 'a', 'b')],
        expires_at: '2026-12-06T16:30:00Z', subject: { commit: COMMIT } });
      assert.equal(notice.what, '版本 2026-12-07 22:48:14（北京时间），从 main b46f8928 打的');
      for (const version of ['g000001', 'g999999', 'g20261205000900', 'g99991231235959', 'g100000101000000',
        'g1000000101000000', 'g' + '1' + '0'.repeat(90) + '0101000000']) {
        notice = await noticeFor({ id, action: ACTION, resources: [resource(version, 'a', 'b')],
          expires_at: '2026-12-06T16:30:00Z' });
        const label = version.length >= 12 ? versionLabelOf(version) + '（北京时间）' : version;
        assert.equal(notice.what, `版本 ${label}`, version);
        assert.equal(notice.what.includes('代'), false, version);
      }
    });

    await t.test('2. fleet.accept 的门收 main 提交；待确认的请求进待通知，带提醒', async () => {
      for (const commit of ['B46F8928' + 'c'.repeat(32), 'b46f8928' + 'c'.repeat(31), 'b46f8928' + 'c'.repeat(33), 'b46f8928', 1, null, ['x']]) {
        await fails(ask(R1, { commit }), '22023', /fleet_accept_door_input_invalid/);
      }
      // Task 76b9825e: fleet.accept follows the automatic approval switch now, and this file watches the
      // Owner's pending requests. The switch goes off first, as the Owner's own OFF records it.
      assert.equal((await native('whimwren_owner_grants_list_v1', {})).auto_approve.on, true, 'the switch is on by default');
      await autoApprove(false);
      first = await ask(R1, { commit: COMMIT });
      assert.equal(first.status, 'pending', JSON.stringify(first));
      // The door's answer keeps its keys: previous generations read it key for key.
      assert.deepEqual(Object.keys(first).sort(), ['action', 'archive_sha256', 'confirm_path', 'expires_at', 'repository', 'request_id',
        'request_sha256', 'resources', 'status', 'version']);
      assert.deepEqual(await read(R1), first);
      assert.deepEqual(await subject(first.request_id), { commit: COMMIT });
      // Asked again, with another commit or none: the same request, the first commit kept.
      assert.deepEqual(await ask(R1, { commit: 'd'.repeat(40) }), first);
      assert.deepEqual(await ask(R1), first);
      assert.deepEqual(await subject(first.request_id), { commit: COMMIT });

      // No device yet: nothing to push, and no key yet.
      assert.deepEqual(await due(), { status: 'ok', vapid: null, requests: [] });
      phone = device(PHONE);
      assert.deepEqual(await subscribe(phone), { status: 'committed', devices: 1 });
      const listed = await due();
      assert.equal(listed.vapid, null);
      // 页面读的公钥与设备数：Worker 交钥匙之前公钥为 null，按钮置灰。
      assert.deepEqual(await notifyStatus(), { status: 'ok', public_key: null, devices: 1 });
      assert.equal(listed.requests.length, 1);
      const [entry] = listed.requests;
      assert.deepEqual(Object.keys(entry).sort(), ['devices', 'notice', 'request_id']);
      assert.equal(entry.request_id, first.request_id);
      assert.deepEqual(entry.devices, [pushed(phone)]);
      assert.deepEqual(Object.keys(entry.notice).sort(), NOTICE_KEYS);
      assert.deepEqual([entry.notice.what, entry.notice.why, entry.notice.if_approved, entry.notice.if_ignored,
        entry.notice.confirm_path, entry.notice.expires_text],
      ['版本 18.0.0，从 main b46f8928 打的', FLEET_WHY, FLEET_IF_APPROVED, FLEET_IF_IGNORED, first.confirm_path,
        beijing(first.expires_at)]);
      assert.equal(Date.parse(entry.notice.expires_at), Date.parse(first.expires_at));
      // The same five facts everywhere: the fleet acceptance's anonymous notice, the request, the Owner's list.
      assert.deepEqual(await noticeOf(R1),
        { status: 'pending', request_id: first.request_id, owner_notice: entry.notice, owner_notified_at: null });
      const shown = await publicRequest(first.request_id);
      assert.deepEqual([shown.notice, shown.notified_at], [entry.notice, null]);
      const mine = (await native('whimwren_owner_grants_list_v1', {})).pending_requests.find((r) => r.request_id === first.request_id);
      assert.deepEqual([mine.notice, mine.notified_at], [entry.notice, null]);
    });

    await t.test('3. VAPID 密钥先写者定', async () => {
      const good = vapidPair();
      for (const input of [[], 'x', { other: 1 }, { vapid: 'x' }, { vapid: {} }, { vapid: { public_key: good.public_key } },
        { vapid: { ...good, extra: 1 } }, { vapid: { ...good, public_key: 'A' + good.public_key.slice(1) } },
        { vapid: { ...good, public_key: good.public_key.slice(1) } }, { vapid: { ...good, private_key: good.private_key + 'A' } },
        { vapid: { ...good, private_key: good.private_key.slice(1) + '=' } }, { vapid: { ...good, private_key: 1 } }]) {
        await fails(due(input), '22023', /owner_notify_input_invalid/);
      }
      assert.equal(await value(admin, 'select count(*)::int v from whimwren_private.owner_notify_vapid_v1'), 0);
      const second = vapidPair();
      assert.deepEqual((await due({ vapid: good })).vapid, good);
      assert.deepEqual(await notifyStatus(), { status: 'ok', public_key: good.public_key, devices: 1 });
      assert.deepEqual((await due({ vapid: second })).vapid, good, 'the first key written stays');
      assert.deepEqual((await due()).vapid, good);
      assert.equal(await value(admin, 'select count(*)::int v from whimwren_private.owner_notify_vapid_v1'), 1);
    });

    await t.test('4. 回报送达：推送服务答不在的设备删掉；送达一次就不再提醒', async () => {
      const id = first.request_id;
      laptop = device(LAPTOP);
      assert.deepEqual(await subscribe(laptop), { status: 'committed', devices: 2 });
      const item = (extra = {}) => ({ request_id: id, ok: [], gone: [], error: null, ...extra });
      for (const input of ['x', [], {}, { results: {} }, { results: [], more: 1 }, { results: [1] },
        { results: [{ request_id: id, ok: [], gone: [] }] }, { results: [item({ request_id: 'x' })] },
        { results: [item({ request_id: id.toUpperCase() })] }, { results: [item({ ok: 'x' })] }, { results: [item({ ok: [1] })] },
        { results: [item({ gone: [null] })] }, { results: [item({ error: 1 })] }, { results: [item({ extra: 1 })] },
        // One bad item: nothing of the report applies, not even the good item before it.
        { results: [item({ ok: [LAPTOP] }), item({ ok: 'x' })] }]) {
        await fails(gatewayRpc('whimwren_owner_notify_report_v1', input), '22023', /owner_notify_input_invalid/);
      }
      assert.equal(await delivery(id), undefined, 'a refused report records nothing');
      assert.equal(await devicesOf(owner), 2);

      // The phone's push service says it is gone: the device is removed; nothing sent yet, so still due.
      assert.deepEqual(await report([item({ gone: [PHONE], error: 'fcm 410' })]), { status: 'ok', recorded: 1 });
      assert.equal(await devicesOf(owner), 1);
      let row = await delivery(id);
      assert.deepEqual([row.first_sent_at, row.devices, row.last_error], [null, 0, 'fcm 410']);
      assert.deepEqual((await due()).requests.map((r) => [r.request_id, r.devices]), [[id, [pushed(laptop)]]]);
      assert.equal((await noticeOf(R1)).owner_notified_at, null);

      // The laptop took it: delivered, never pushed again.
      assert.deepEqual(await report([item({ ok: [LAPTOP] })]), { status: 'ok', recorded: 1 });
      row = await delivery(id);
      assert.ok(row.first_sent_at instanceof Date, 'first_sent_at is set');
      assert.deepEqual([row.devices, row.last_error], [1, null]);
      assert.deepEqual(await dueIds(), [], 'delivered once: not due again');
      assert.equal((await noticeOf(R1)).owner_notified_at, row.sent_json);
      assert.equal((await publicRequest(id)).notified_at, row.sent_json);
      assert.equal(await value(admin, `select last_ok_at is not null v from whimwren_private.owner_notify_subscriptions_v1
        where user_id=$1 and endpoint=$2`, [owner, LAPTOP]), true);

      // A later report keeps the first delivery time and the most devices; the last error is the latest.
      // Another account's endpoint is not the Owner's device; an unknown request records nothing.
      assert.deepEqual(await report([item({ ok: [OTHER], error: 'late' }), { request_id: uuid(), ok: [], gone: [], error: null }]),
        { status: 'ok', recorded: 1 });
      const later = await delivery(id);
      assert.deepEqual([later.sent_json, later.devices, later.last_error], [row.sent_json, 1, 'late']);
    });

    await t.test('5. 拒、过期、批了的请求都不再提醒', async () => {
      const V19 = resource('19.0.0', 'c', 'd');
      const V20 = resource('20.0.0', '1', '2');
      const V21 = resource('21.0.0', '3', '4');
      const r19 = await ask(V19);
      const r20 = await ask(V20);
      const r21 = await ask(V21);
      for (const r of [r19, r20, r21]) assert.equal(r.status, 'pending', JSON.stringify(r));
      assert.deepEqual(await dueIds(), [r19.request_id, r20.request_id, r21.request_id], 'oldest first');
      assert.equal((await due()).requests[0].notice.what, '版本 19.0.0');
      committed(await native('whimwren_owner_request_reject_v1', { request_id: r19.request_id }));
      await admin.query(`update whimwren_private.owner_requests_v1 set
        created_at=statement_timestamp()-interval '2 seconds',
        expires_at=statement_timestamp()-interval '1 second'
        where id=$1`, [r20.request_id]);
      committed(await approve(r21.request_id));
      assert.deepEqual(await dueIds(), []);
      assert.deepEqual(await noticeOf(V19), { status: 'rejected' });
      assert.deepEqual(await noticeOf(V20), { status: 'expired' });
      assert.deepEqual(await noticeOf(V21), { status: 'accepted' });
      assert.deepEqual(await noticeOf(resource('22.0.0', '5', '6')), { status: 'none' });
    });

    await t.test('6. 自动批准的请求不进提醒', async () => {
      // Task 76b9825e: release.production is auto-approved only under the switch, so it goes back on here.
      await autoApprove(true);
      const given = await value(admin, 'select whimwren_private.release_door_v1($1) v',
        [JSON.stringify({ action: 'release.production', resources: [`repo:${REPO}/${'e'.repeat(40)}`] })]);
      assert.deepEqual([given.status, given.consumed], ['ok', true], JSON.stringify(given));
      assert.equal(await value(admin, `select count(*)::int v from whimwren_private.owner_requests_v1
        where action='release.production' and status='pending'`), 0);
      assert.deepEqual(await dueIds(), []);
    });

    await t.test('7. 权限：设备只由 Owner 本人登录会话开关；网关两接口只给 Worker 网关；匿名只读提醒', async () => {
      await fails(subscribe(device(PHONE), session(owner, 'sess-main', { client_id: 'some-agent' })), '42501',
        /direct_human_session_required/);
      await assert.rejects(anon.query('select public.whimwren_owner_notify_subscribe_v1($1)', [device(PHONE)]), /permission denied/);
      const good = device(PHONE);
      for (const input of [{}, { endpoint: PHONE }, { ...good, endpoint: 'http://fcm.googleapis.com/fcm/send/x' },
        { ...good, endpoint: 'https://push.example.invalid/x' }, { ...good, endpoint: 'https://fcm.googleapis.com.example.invalid/x' },
        { ...good, endpoint: 'https://a.b.notify.windows.com/x' }, { ...good, endpoint: 'https://fcm.googleapis.com/' },
        { ...good, endpoint: 'https://fcm.googleapis.com/a b' }, { ...good, endpoint: 1 },
        { ...good, keys: { ...good.keys, p256dh: 'A' + good.keys.p256dh.slice(1) } },
        { ...good, keys: { ...good.keys, p256dh: good.keys.p256dh.slice(1) } },
        { ...good, keys: { ...good.keys, auth: good.keys.auth.slice(1) } },
        { ...good, keys: { ...good.keys, auth: good.keys.auth.slice(1) + '=' } },
        { ...good, keys: { ...good.keys, extra: 'x' } }, { ...good, keys: { p256dh: good.keys.p256dh } }, { ...good, keys: [] },
        { ...good, expirationTime: 'soon' }, { ...good, extra: 1 }]) {
        await fails(subscribe(input), '22023', /owner_notify_subscription_invalid/);
      }
      assert.equal(await devicesOf(owner), 1);
      // The same endpoint again replaces its keys, it is not a second device.
      phone = device(PHONE);
      assert.deepEqual(await subscribe(phone), { status: 'committed', devices: 2 });
      const renewed = device(PHONE);
      assert.deepEqual(await subscribe({ ...renewed, expirationTime: 1767225600000 }), { status: 'committed', devices: 2 });
      assert.deepEqual((await admin.query(`select p256dh,auth from whimwren_private.owner_notify_subscriptions_v1
        where user_id=$1 and endpoint=$2`, [owner, PHONE])).rows, [{ p256dh: renewed.keys.p256dh, auth: renewed.keys.auth }]);
      // Another account's devices are its own.
      assert.deepEqual(await subscribe(device(OTHER), session(stranger)), { status: 'committed', devices: 1 });
      assert.equal(await devicesOf(owner), 2);
      for (const input of [{}, { endpoint: 1 }, { endpoint: PHONE, keys: {} }]) {
        await fails(unsubscribe(input), '22023', /owner_notify_subscription_invalid/);
      }
      assert.deepEqual(await unsubscribe({ endpoint: OTHER }), { status: 'committed', removed: 0, devices: 2 });
      assert.deepEqual(await unsubscribe({ endpoint: PHONE }), { status: 'committed', removed: 1, devices: 1 });
      assert.equal(await devicesOf(stranger), 1);
      // 读公钥与设备数：只给 Owner 本人登录会话；各数各的设备；输入只收 {}。
      const vapidPublic = await value(admin, 'select public_key v from whimwren_private.owner_notify_vapid_v1');
      assert.deepEqual(await notifyStatus(), { status: 'ok', public_key: vapidPublic, devices: 1 });
      assert.deepEqual(await notifyStatus({}, session(stranger)), { status: 'ok', public_key: vapidPublic, devices: 1 });
      for (const input of [{ endpoint: PHONE }, { public_key: vapidPublic }]) {
        await fails(notifyStatus(input), '22023', /owner_notify_input_invalid/);
      }
      await fails(notifyStatus({}, session(owner, 'sess-main', { client_id: 'some-agent' })), '42501', /direct_human_session_required/);
      await assert.rejects(anon.query('select public.whimwren_owner_notify_status_v1($1)', [{}]), /permission denied/);

      const inputs = { whimwren_owner_notify_due_v1: {}, whimwren_owner_notify_report_v1: { results: [] } };
      for (const [name, input] of Object.entries(inputs)) {
        for (const client of [anon, human, service]) {
          await assert.rejects(client.query(`select public.${name}($1,$2::jsonb)`, [sha(TOKEN), JSON.stringify(input)]),
            /permission denied/, name);
        }
        await fails(gatewayRpc(name, input, sha('other')), '42501', /worker_gateway_required/);
        await fails(gatewayRpc(name, input, sha(TOKEN), admin), '42501', /worker_gateway_required/);
      }

      const RPCS = [['public.whimwren_owner_notify_subscribe_v1(jsonb)', 'authenticated'],
        ['public.whimwren_owner_notify_unsubscribe_v1(jsonb)', 'authenticated'],
        ['public.whimwren_owner_notify_status_v1(jsonb)', 'authenticated'],
        ['public.whimwren_owner_notify_due_v1(text,jsonb)', GATEWAY_ROLE], ['public.whimwren_owner_notify_report_v1(text,jsonb)', GATEWAY_ROLE],
        ['public.whimwren_fleet_accept_notice_v1(text)', 'anon'],
        ['whimwren_private.owner_request_notice_v1(whimwren_private.owner_requests_v1)', null],
        ['whimwren_private.fleet_package_label_v1(text)', null],
        ['whimwren_private.owner_notify_wake_v1()', null],
        ['whimwren_private.owner_notify_endpoint_ok_v1(text)', null]];
      for (const role of ['anon', 'authenticated', 'service_role', GATEWAY_ROLE]) {
        for (const [signature, allowed] of RPCS) {
          assert.equal(await value(admin, "select has_function_privilege($1,$2,'EXECUTE') v", [role, signature]), role === allowed,
            `${role} ${signature}`);
        }
        for (const table of ['owner_notify_subscriptions_v1', 'owner_notify_deliveries_v1', 'owner_notify_vapid_v1',
          'owner_notify_wake_url_v1']) {
          assert.equal(await value(admin, "select has_table_privilege($1,$2,'SELECT') v", [role, 'whimwren_private.' + table]), false,
            `${role} ${table}`);
        }
      }
      await assertGatewayCloseoutBoundary(admin);
    });

    // 8 到 11：库里出事件、Worker 当场推（设计 PLAN-owner-confirm-notify-20261205-trigger.md 的推荐方案 (c)）。
    // 测试集群没有 pg_net，所以“装不上”这一条由集群本身验证，其余用例用一个同签名的桩 net.http_post。
    await t.test('8. 集群里没有 pg_net：迁移照装上，触发器函数在，开请求不受影响', async () => {
      // Task 76b9825e: the fleet.accept requests below must open and wait, so the switch goes off again.
      await autoApprove(false);
      assert.equal(await value(admin, "select count(*)::int v from pg_namespace where nspname='net'"), 0,
        '测试集群里没有 pg_net，也没有 net schema');
      assert.equal(await value(admin, `select count(*)::int v from pg_proc p join pg_namespace n on n.oid=p.pronamespace
        where n.nspname='whimwren_private' and p.proname='owner_notify_wake_v1'`), 1, '触发器函数照建，缺扩展只告警');
      const V23 = resource('23.0.0', '9', 'a');
      const opened = await ask(V23);
      assert.equal(opened.status, 'pending', JSON.stringify(opened));
      assert.equal(await value(admin, 'select count(*)::int v from whimwren_private.owner_requests_v1 where id=$1',
        [opened.request_id]), 1);
    });

    await t.test('9. 交入唤醒地址后，请求一经开出（门的 psql 那条路）就唤醒一次', async () => {
      // 同签名的桩：记下每次调用。生产里这是 pg_net，请求随事务提交才发。
      await admin.query(`create schema net;
        create table whimwren_private.owner_notify_wake_calls_v1(seq bigserial primary key,url text not null,
          body jsonb,at timestamptz not null default clock_timestamp());
        create function net.http_post(url text, body jsonb) returns bigint language plpgsql as $stub$
        begin
          insert into whimwren_private.owner_notify_wake_calls_v1(url,body) values(url,body);
          return 1;
        end $stub$`);
      for (const input of [{ wake_url: 'http://clued.pixelgrav.com/api/owner-notify/wake' },
        { wake_url: 'https://clued.pixelgrav.com/api/owner-notify/' },
        { wake_url: 'https://clued.pixelgrav.com/api/owner-notify/wake?x=1' },
        { wake_url: 1 }, { wake_url: null }, { other: 1 }]) {
        await fails(due(input), '22023', /owner_notify_input_invalid/);
      }
      assert.deepEqual(await wakeCalls(), [], '交一个坏地址不落任何东西');
      // Worker 每一拍都交一次（地址只有 wrangler 一处来源），最后一刻交入的为准。
      assert.equal((await due({ wake_url: WAKE_URL })).status, 'ok');
      const V23 = resource('23.1.0', 'b', 'c');
      const opened = await ask(V23, { commit: COMMIT });
      assert.equal(opened.status, 'pending', JSON.stringify(opened));
      assert.deepEqual(await wakeCalls(), [{ url: WAKE_URL, body: {} }], '正好一次，地址就是交入的那个');
      assert.equal(await value(admin, `select count(*)::int v from whimwren_private.owner_requests_v1
        where status='pending' and id=$1`, [opened.request_id]), 1);
    });

    await t.test('10. Owner 没有设备、自动批准、事务回滚：一次都不唤醒', async () => {
      assert.equal((await wakeCalls()).length, 1);
      // 没有设备就没东西可推：此时开请求不发唤醒。
      assert.deepEqual(await unsubscribe({ endpoint: LAPTOP }), { status: 'committed', removed: 1, devices: 0 });
      const V23 = resource('23.2.0', 'd', 'e');
      assert.equal((await ask(V23)).status, 'pending');
      assert.equal((await wakeCalls()).length, 1, 'Owner 没有设备：零次');
      assert.deepEqual(await subscribe(laptop), { status: 'committed', devices: 1 });
      // 自动批准的请求根本不进待确认：没有要提醒的东西（Task 76b9825e：自动批准只在开关开着时发生）。
      await autoApprove(true);
      const given = await value(admin, 'select whimwren_private.release_door_v1($1) v',
        [JSON.stringify({ action: 'release.production', resources: [`repo:${REPO}/${'f'.repeat(40)}`] })]);
      assert.deepEqual([given.status, given.consumed], ['ok', true], JSON.stringify(given));
      assert.equal((await wakeCalls()).length, 1, '自动批准：零次');
      await autoApprove(false);
      // 回滚：pg_net 的请求随事务提交才发，回滚就不发。
      const V24 = resource('24.0.0', '1', '2');
      await admin.query('begin');
      try {
        assert.equal((await ask(V24)).status, 'pending');
        assert.equal((await wakeCalls()).length, 1, '提交之前还不发');
      } finally { await admin.query('rollback'); }
      assert.equal((await wakeCalls()).length, 1, '回滚就不发');
      assert.equal(await value(admin, `select count(*)::int v from whimwren_private.owner_requests_v1
        where resources[1]=$1`, [V24]), 0);
    });

    await t.test('11. 唤醒出错（net.http_post 抛错）只当没做，请求照常开出、照常待确认', async () => {
      await admin.query(`create or replace function net.http_post(url text, body jsonb) returns bigint
        language plpgsql as $stub$
        begin raise exception 'wake_push_down'; end $stub$`);
      const V24 = resource('24.1.0', '3', '4');
      const opened = await ask(V24);
      assert.equal(opened.status, 'pending', JSON.stringify(opened));
      assert.equal(await value(admin, 'select status v from whimwren_private.owner_requests_v1 where id=$1',
        [opened.request_id]), 'pending');
      assert.equal((await wakeCalls()).length, 1, '出错的那次没有记下任何调用');
      // 交回能记的桩，把一个请求留给后续观察也不发错地址。
      await admin.query(`create or replace function net.http_post(url text, body jsonb) returns bigint
        language plpgsql as $stub$
        begin insert into whimwren_private.owner_notify_wake_calls_v1(url,body) values(url,body); return 1; end $stub$`);
    });

    // 12 到 15：节点告警随心跳上云，并入同一条推送（任务 d324c74e；设计 D:/w/tmp/PLAN-notify-delivery-20261210.md 方案乙、
    // 第二节测试 2；框架修订 27）。心跳载荷可选 alerts=[{kind,key,text,at}]；云端按 (节点, kind, key) 去重写告警行；
    // 待通知并入未送达的告警行，送达照记 owner_notify_deliveries_v1；节点失联由云端按心跳沉默规则判，同一条推送发出。
    const NODE_NAME = 'TURING 测试节点';
    const nodeToken = hash();
    const { nodeId, project } = await (async () => {
      const project = uuid();
      await admin.query('begin');
      await admin.query(`insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key,project_schema_version,project_recognized_v2)
        values($1,$2,'Owner notify node fixture','owner notify node fixture',$3,2,true)`, [project, owner, `project:${project}`]);
      await admin.query(`insert into whimwren_private.project_lifecycle_v2_dispositions(project_id,user_id,disposition,disposition_reason,
        recognition_confidence,recognition_source,basis,disposition_hash)
        values($1,$2,'recognized_project','Synthetic database fixture',1,'v2_explicit_create','{}',$3)`, [project, owner, sha('project')]);
      await admin.query('commit');
      const nodeBinding = (await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
        values($1,'synthetic','owner notify node',$2,array['context:read'],array['*']) returning id`, [owner, nodeToken])).rows[0].id;
      const jwk = () => crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
      const row = (await admin.query(`insert into whimwren_private.ci_nodes_v1
        (user_id,project_id,binding_id,name,profile,profile_sha256,identity_public_jwk,encryption_public_jwk,
          identity_fingerprint,encryption_fingerprint,registration_digest,idempotency_key)
        values($1,$2,$3,$4,'{}'::jsonb,$5,$6,$7,$8,$9,$10,$11) returning node_id`,
      [owner, project, nodeBinding, NODE_NAME, sha('profile'), jwk(), jwk(), sha('identity'), sha('encryption'),
        sha('registration'), uuid()])).rows[0];
      return { nodeId: row.node_id, project };
    })();
    // 节点的 CI 连接发心跳（命令门 ci_node_heartbeat），与节点侧 heartbeatPayload 同一组键，外加可选 alerts。
    const beat = (extra = {}) => value(anon, 'select public.whimwren_work_verify_v1($1,$2) v', [nodeToken,
      { scope: 'global', action: 'ci_node_heartbeat', state: 'NORMAL', mode: 'ACTIVE', service_running: true,
        snapshot_age_seconds: 5, ...extra }]);
    const beatOk = async (extra) => { const result = await beat(extra); assert.equal(result.status, 'ok', JSON.stringify(result)); return result; };
    // 待通知里不是确认请求的那些条目（前面用例留下的待确认请求照旧在里面）。
    const dueAlerts = async () => {
      const requestIds = new Set((await admin.query('select id::text from whimwren_private.owner_requests_v1')).rows.map((r) => r.id));
      return (await due()).requests.filter((entry) => !requestIds.has(entry.request_id));
    };
    const silenceMinutes = await value(admin, "select (whimwren_private.ci_failover_rules_v1()->>'silence_minutes')::int v");
    const hhmm = (iso) => new Date(Date.parse(iso) + 8 * 3600000).toISOString().slice(0, 16).replace('T', ' ');
    const POOL = { kind: 'pool-alert', key: 'pool-alert:hard:20261210T010203000Z',
      text: 'pool 超过硬线 5 GiB：现在 5.2 GiB，近一小时涨 0.4 GiB', at: '2026-12-10T01:02:03.000Z' };
    let poolId;

    await t.test('12. 带 alerts 的心跳收下；待通知返回这条告警，文字一次说清是哪台节点、什么事', async () => {
      assert.deepEqual(await devicesOf(owner), 1, '前面留下的设备：笔记本');
      const heard = await beatOk({ alerts: [POOL] });
      assert.deepEqual(heard.node_ids, [nodeId]);
      const alerts = await dueAlerts();
      assert.equal(alerts.length, 1, JSON.stringify(alerts));
      const [entry] = alerts;
      poolId = entry.request_id;
      assert.match(poolId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      assert.deepEqual(Object.keys(entry).sort(), ['devices', 'notice', 'request_id']);
      assert.deepEqual(entry.devices, [pushed(laptop)]);
      // service worker 不改：标题读 what，正文逐行读 why/if_approved/if_ignored/expires_text，告警只用 what 与 expires_text。
      assert.deepEqual(entry.notice, { what: `节点 ${NODE_NAME}：${POOL.text}`, expires_text: `节点报于北京时间 ${hhmm(POOL.at)}`,
        kind: POOL.kind, node: NODE_NAME });
      assert.equal(hhmm(POOL.at), '2026-12-10 09:02');
      // 缺省、空数组都等于没有告警：节点最新一拍已不带这条，不推（任务 e1d617af）；下一拍又带上，照推同一行。
      await beatOk();
      await beatOk({ alerts: [] });
      assert.deepEqual(await dueAlerts(), [], '最新一拍不带：不推');
      await beatOk({ alerts: [POOL] });
      assert.deepEqual((await dueAlerts()).map((a) => a.request_id), [poolId]);
    });

    await t.test('13. 写入送达记录后待通知为空；同 key 再报一次不再推', async () => {
      assert.deepEqual(await report([{ request_id: poolId, ok: [LAPTOP], gone: [], error: null }]), { status: 'ok', recorded: 1 });
      const row = (await admin.query(`select first_sent_at,devices,last_error from whimwren_private.owner_notify_deliveries_v1
        where alert_id=$1`, [poolId])).rows[0];
      assert.ok(row?.first_sent_at instanceof Date, JSON.stringify(row));
      assert.deepEqual([row.devices, row.last_error], [1, null]);
      assert.deepEqual(await dueAlerts(), [], '送达一次：不再待通知');
      // 节点下一拍、下下拍还带着同一条：去重，不再推。
      await beatOk({ alerts: [POOL] });
      await beatOk({ alerts: [{ ...POOL, text: '同一件事换了说法', at: '2026-12-10T01:12:03.000Z' }] });
      assert.deepEqual(await dueAlerts(), []);
      assert.equal(await value(admin, `select count(*)::int v from whimwren_private.owner_node_alerts_v1
        where node_id=$1 and kind=$2 and key=$3`, [nodeId, POOL.kind, POOL.key]), 1);
      // 同 kind 另一个 key 是另一件事：推。同 key 不同 kind 也是。
      const next = { ...POOL, key: 'pool-alert:hard:20261210T050000000Z', at: '2026-12-10T05:00:00Z' };
      await beatOk({ alerts: [next, { ...POOL, kind: 'retention' }] });
      const alerts = await dueAlerts();
      assert.equal(alerts.length, 2, JSON.stringify(alerts));
      assert.ok(!alerts.some((a) => a.request_id === poolId));
      assert.deepEqual(alerts.map((a) => [a.notice.kind, a.notice.expires_text]).sort(),
        [['pool-alert', '节点报于北京时间 2026-12-10 13:00'], ['retention', '节点报于北京时间 2026-12-10 09:02']]);
      await report(alerts.map((a) => ({ request_id: a.request_id, ok: [LAPTOP], gone: [], error: null })));
      assert.deepEqual(await dueAlerts(), []);
    });

    await t.test('14. 节点失联：云端按心跳沉默规则判，进待通知；同一段失联只推一次；回来了就不推', async () => {
      const age = async (interval) => (await admin.query(`update whimwren_private.ci_node_liveness_v1
        set last_heartbeat_at=clock_timestamp()-$2::interval,heartbeat_previous_at=null,steady_since=null,halted_since=null
        where node_id=$1 returning last_heartbeat_at`,
      [nodeId, interval])).rows[0].last_heartbeat_at;
      // 还没过沉默线：不推。
      await age(`${silenceMinutes - 1} minutes`);
      assert.deepEqual(await dueAlerts(), []);
      // 过了沉默线：推一条，说清是哪台、多久没心跳、最后一次在北京时间几点。
      const last = await age(`${silenceMinutes + 1} minutes`);
      let alerts = await dueAlerts();
      assert.equal(alerts.length, 1, JSON.stringify(alerts));
      const silentId = alerts[0].request_id;
      assert.deepEqual(alerts[0].devices, [pushed(laptop)]);
      assert.deepEqual(alerts[0].notice, { what: `节点 ${NODE_NAME} 失联：超过 ${silenceMinutes} 分钟没收到心跳`,
        expires_text: `最后一次心跳：北京时间 ${hhmm(last.toISOString())}`, kind: 'node-silent', node: NODE_NAME });
      // 每一拍都算一次：同一段失联还是那一条。
      assert.deepEqual((await dueAlerts()).map((a) => a.request_id), [silentId]);
      await report([{ request_id: silentId, ok: [LAPTOP], gone: [], error: null }]);
      assert.deepEqual(await dueAlerts(), [], '送达一次，同一段失联不再推');
      // 回来又失联：另一段，再推一次。
      await beatOk();
      await age(`${silenceMinutes + 2} minutes`);
      alerts = await dueAlerts();
      assert.equal(alerts.length, 1, JSON.stringify(alerts));
      assert.notEqual(alerts[0].request_id, silentId);
      // 还没送达就回来了：不再推。
      await beatOk();
      assert.deepEqual(await dueAlerts(), []);
      // 早已过了节点在线窗口（规则里的 source_window_hours）的沉默不再推，退役的节点不推。
      const windowHours = await value(admin, "select (whimwren_private.ci_failover_rules_v1()->>'source_window_hours')::int v");
      await age(`${windowHours + 1} hours`);
      assert.deepEqual(await dueAlerts(), []);
      await beatOk();
    });

    await t.test('15. 坏 alerts 逐条点名（只有 alerts 不是数组整拍拒；未知键照旧拒）；失联只由云端判；告警表只给库内函数', async () => {
      const good = { ...POOL, key: 'pool-alert:soft:x' };
      const { kind: _kind, ...noKind } = good;
      for (const alerts of [null, {}, 'x', 1]) {
        await fails(beat({ alerts }), '22023', /ci_node_alerts_invalid/);
      }
      // 单条元素坏只跳过该条：整拍照收，回执点名（逐条断言见 15b）。
      for (const alerts of [[1], [null], [[]], [noKind], [{ ...good, extra: 1 }], [{ ...good, kind: '' }],
        [{ ...good, key: '' }], [{ ...good, text: '' }], [{ ...good, kind: 1 }], [{ ...good, text: null }],
        [{ ...good, at: 'yesterday' }], [{ ...good, at: '2026-12-10' }], [{ ...good, at: 1765328523000 }],
        [{ ...good, kind: 'node-silent' }], [{ ...good, kind: 'node-silent' }, { ...good, at: 'x' }]]) {
        const heard = await beatOk({ alerts });
        assert.ok(Array.isArray(heard.alerts_rejected), JSON.stringify(heard));
      }
      await fails(beat({ alert: [good] }), '22023', /work_claim_ci_command_invalid/);
      assert.equal(await value(admin, `select count(*)::int v from whimwren_private.owner_node_alerts_v1
        where node_id=$1 and key=$2`, [nodeId, good.key]), 0, '坏元素跳过，不落告警行');
      for (const role of ['anon', 'authenticated', 'service_role', GATEWAY_ROLE]) {
        assert.equal(await value(admin, "select has_table_privilege($1,'whimwren_private.owner_node_alerts_v1','SELECT,INSERT,UPDATE,DELETE') v",
          [role]), false, role);
      }
      await assertGatewayCloseoutBoundary(admin);
    });

    await t.test('15b. 一拍带一坏一好 alert：整拍 status ok、好告警落表、alerts_rejected 点名 index/kind/key/reason，拒绝落日志表', async () => {
      const GOOD = { kind: 'retention', key: 'retention:reject:good', text: '好告警照收', at: '2026-12-10T03:00:00.000Z' };
      const BAD = { kind: 'retention', key: 'retention:reject:bad', text: '', at: '2026-12-10T03:00:00.000Z' };
      const heard = await beatOk({ alerts: [BAD, GOOD] });
      assert.deepEqual(heard.alerts_rejected, [{ index: 0, kind: 'retention', key: 'retention:reject:bad', reason: 'text_empty' }]);
      assert.equal(await value(admin, `select count(*)::int v from whimwren_private.owner_node_alerts_v1
        where node_id=$1 and key=$2`, [nodeId, GOOD.key]), 1, '合法条照收');
      assert.equal(await value(admin, `select count(*)::int v from whimwren_private.owner_node_alerts_v1
        where node_id=$1 and key=$2`, [nodeId, BAD.key]), 0, '坏条跳过');
      const log = (await admin.query(`select idx,kind,key,reason from whimwren_private.ci_node_alert_reject_log_v1
        where node_id=$1 and key=$2 and reason='text_empty'`, [nodeId, BAD.key])).rows;
      assert.deepEqual(log, [{ idx: 0, kind: 'retention', key: 'retention:reject:bad', reason: 'text_empty' }]);
      // 节点列表每节点带 recent_alert_rejects（最近 10 条，最新的在前）；/ci-nodes 页读它点名。
      // 原生会话门要一个 uuid 会话号且 auth.sessions 里有在期记录（照 ci-scheduling-stage1-fixture 的做法补一条）。
      const sid = uuid();
      await admin.query(`create table if not exists auth.sessions(id uuid primary key,user_id uuid not null references auth.users(id),not_after timestamptz)`);
      await admin.query(`insert into auth.sessions(id,user_id) values($1,$2)`, [sid, owner]);
      const listing = await native('whimwren_ci_nodes_v1', { project_id: project },
        { sub: owner, role: 'authenticated', session_id: sid, aal: 'aal1',
          amr: [{ method: 'password', timestamp: Number(await value(admin, "select floor(extract(epoch from clock_timestamp()))::bigint v")) }] });
      const listed = listing.nodes.find((entry) => entry.node_id === nodeId);
      assert.ok(listed, '节点在列表里');
      const rejects = listed.recent_alert_rejects;
      assert.ok(Array.isArray(rejects) && rejects.length > 0 && rejects.length <= 10, JSON.stringify(rejects));
      const named = rejects.find((entry) => entry.key === BAD.key && entry.reason === 'text_empty');
      assert.ok(named, JSON.stringify(rejects));
      assert.deepEqual([named.index, named.kind], [0, 'retention']);
      assert.equal(typeof named.at, 'string'); assert.ok(named.at.length > 0, JSON.stringify(named));
      // 没有拒绝时回执带空数组。
      const clean = await beatOk({ alerts: [GOOD] });
      assert.deepEqual(clean.alerts_rejected, []);
      // 拒绝日志表只给库内函数：任何业务角色都读不得。
      for (const role of ['anon', 'authenticated', 'service_role', GATEWAY_ROLE]) {
        assert.equal(await value(admin, "select has_table_privilege($1,'whimwren_private.ci_node_alert_reject_log_v1','SELECT,INSERT,UPDATE,DELETE') v",
          [role]), false, role);
      }
    });

    // 16：告警表的保留规则（retention-classes.json 里 class=rule；FABLE-prod-db-shrink-v2-20261124 §7）。每段失联一行、每个新 key
    // 一行，只增，所以由每日清理 retention_sweep_v1 调 retention_rule_owner_node_alerts_v1 删。清理线与推送窗口对齐：推送只看
    // created_at 在 source_window_hours 之内的行；清理删“节点最后一次报（last_seen_at）已在窗口外”的行。节点每拍还在报的那一行
    // 不删，所以不会被删掉再插成一行新的、再推一次（节点给的 at 不保证每拍相同，用例 13 里同一 key 就换了 at）。
    await t.test('16. 每日清理删掉节点已一个窗口没再报的告警行（送达记录随之删），还在报的与窗口内的留下；删后照报不重推', async () => {
      const RULE = 'retention_rule_owner_node_alerts_v1';
      const windowHours = await value(admin, "select (whimwren_private.ci_failover_rules_v1()->>'source_window_hours')::int v");
      const STALE = { kind: 'retention', key: 'retention:archive:stale', text: '归档检查失败', at: '2026-12-08T00:00:00.000Z' };
      const ONGOING = { kind: 'retention', key: 'retention:pkg-1', text: '出包超 12 小时没装齐', at: '2026-12-08T00:00:00.000Z' };
      const FRESH = { kind: 'retention', key: 'retention:archive:fresh', text: '归档检查失败', at: '2026-12-10T02:00:00.000Z' };
      // 一行按 (kind, key) 认：前面用例里同一个 key 有两个 kind。
      const tag = (a) => `${a.kind} ${a.key}`;
      const idsOf = async () => Object.fromEntries((await admin.query(`select kind,key,id::text from whimwren_private.owner_node_alerts_v1
        where node_id=$1`, [nodeId])).rows.map((r) => [tag(r), r.id]));
      await beatOk({ alerts: [STALE, ONGOING, FRESH] });
      const first = await dueAlerts();
      assert.equal(first.length, 3, JSON.stringify(first));
      await report(first.map((a) => ({ request_id: a.request_id, ok: [LAPTOP], gone: [], error: null })));
      assert.deepEqual(await dueAlerts(), []);
      // 除 FRESH 外都推到窗口外：建于窗口外，节点最后一次报也在窗口外（前面用例留下的行一样）。
      await admin.query(`update whimwren_private.owner_node_alerts_v1
        set created_at=clock_timestamp()-$2::interval,last_seen_at=clock_timestamp()-$2::interval where node_id=$1 and key<>$3`,
      [nodeId, `${windowHours + 1} hours`, FRESH.key]);
      // ONGOING 建于窗口外，节点至今每拍还在报（这一拍换了说法和 at）。
      await beatOk({ alerts: [{ ...ONGOING, text: '出包超 12 小时没装齐（还差 1 台）', at: '2026-12-10T02:00:00.000Z' }, FRESH] });
      const before = await idsOf();
      const gone = Object.keys(before).filter((t) => t !== tag(ONGOING) && t !== tag(FRESH));
      assert.ok(gone.includes(tag(STALE)) && gone.length >= 2, JSON.stringify(before));
      const goneIds = gone.map((t) => before[t]);
      assert.ok(await value(admin, 'select count(*)::int v from whimwren_private.owner_notify_deliveries_v1 where alert_id=any($1::uuid[])',
        [goneIds]) > 0);

      // 每日清理按名字找到这条规则；删的正是节点已一个窗口没再报的行，送达记录随之删。
      const swept = await value(admin, 'select whimwren_private.retention_sweep_v1(clock_timestamp()) v');
      assert.equal(swept[RULE], gone.length, JSON.stringify(swept));
      assert.deepEqual(await idsOf(), { [tag(ONGOING)]: before[tag(ONGOING)], [tag(FRESH)]: before[tag(FRESH)] });
      assert.equal(await value(admin, 'select count(*)::int v from whimwren_private.owner_notify_deliveries_v1 where alert_id=any($1::uuid[])',
        [goneIds]), 0);
      assert.equal(await value(admin, 'select whimwren_private.retention_rule_owner_node_alerts_v1(clock_timestamp()) v'), 0, '再跑一次：无可删');

      // 节点下一拍照旧带着 ONGOING 与 FRESH：还是那两行，送达过，不重推。
      await beatOk({ alerts: [ONGOING, FRESH] });
      assert.deepEqual(await dueAlerts(), []);
      assert.deepEqual(await idsOf(), { [tag(ONGOING)]: before[tag(ONGOING)], [tag(FRESH)]: before[tag(FRESH)] });

      // 节点已一个窗口没再报的 STALE 又报了：是又一次发生，推一次。
      await beatOk({ alerts: [STALE] });
      const again = await dueAlerts();
      assert.equal(again.length, 1, JSON.stringify(again));
      assert.notEqual(again[0].request_id, before[tag(STALE)]);
      await report([{ request_id: again[0].request_id, ok: [LAPTOP], gone: [], error: null }]);

      for (const role of ['anon', 'authenticated', 'service_role', GATEWAY_ROLE]) {
        assert.equal(await value(admin, `select has_function_privilege($1,'whimwren_private.${RULE}(timestamptz)','EXECUTE') v`, [role]),
          false, role);
      }
    });

    // 17 到 19：问题还在就每天再推一次（任务 d324c74e；设计 D:/w/tmp/PLAN-d324c74e-alerts-remind-20261210.md 方案丙、
    // “修前必红·云端”）。节点每拍照报当前成立的问题；云端首推照旧，此后节点还在报（最后一次报在沉默线 silence_minutes 之内）
    // 且上次推送已满一个推送窗口（source_window_hours）就再推一次；同 key 换了说法，告警行正文换成最新的。两值都取自规则。
    const windowHours = await value(admin, "select (whimwren_private.ci_failover_rules_v1()->>'source_window_hours')::int v");
    const REMIND = { kind: 'retention', key: 'retention:windows:E42', text: 'Windows 作业连续 3 次回执 E42',
      at: '2026-12-10T03:00:00.000Z' };
    let remindId;
    // 把一行告警的送达时刻（首推、上次推送，凡名为 *_sent_at 的列）都拨到若干时间之前。
    const sentAgo = async (alertId, interval) => {
      const columns = (await admin.query(`select column_name::text c from information_schema.columns
        where table_schema='whimwren_private' and table_name='owner_notify_deliveries_v1' and column_name like '%sent_at'
        order by 1`)).rows.map((r) => r.c);
      await admin.query(`update whimwren_private.owner_notify_deliveries_v1
        set ${columns.map((c) => `${c}=clock_timestamp()-$2::interval`).join(',')} where alert_id=$1`, [alertId, interval]);
    };
    const seenAgo = (alertId, interval) => admin.query(`update whimwren_private.owner_node_alerts_v1
      set last_seen_at=clock_timestamp()-$2::interval where id=$1`, [alertId, interval]);

    await t.test('17. 节点还在报：上次推送已满一个窗口就再推一次（同一行、同一请求号）；推后再满一个窗口才又推', async () => {
      await beatOk({ alerts: [REMIND] });
      let alerts = await dueAlerts();
      assert.equal(alerts.length, 1, JSON.stringify(alerts));
      remindId = alerts[0].request_id;
      await report([{ request_id: remindId, ok: [LAPTOP], gone: [], error: null }]);
      await beatOk({ alerts: [REMIND] });
      assert.deepEqual(await dueAlerts(), [], '刚推过：不再推');
      // 上次推送已满一个窗口，节点这一拍还在报：再推一次。
      await sentAgo(remindId, `${windowHours + 1} hours`);
      await beatOk({ alerts: [REMIND] });
      alerts = await dueAlerts();
      assert.deepEqual(alerts.map((a) => a.request_id), [remindId], JSON.stringify(alerts));
      assert.deepEqual(alerts[0].notice, { what: `节点 ${NODE_NAME}：${REMIND.text}`,
        expires_text: `节点报于北京时间 ${hhmm(REMIND.at)}`, kind: REMIND.kind, node: NODE_NAME });
      // 没送到（设备都不在）不算推过：下一拍还待通知。
      await report([{ request_id: remindId, ok: [], gone: [], error: 'push service 503' }]);
      assert.deepEqual((await dueAlerts()).map((a) => a.request_id), [remindId]);
      await report([{ request_id: remindId, ok: [LAPTOP], gone: [], error: null }]);
      await beatOk({ alerts: [REMIND] });
      assert.deepEqual(await dueAlerts(), [], '再推之后：又要满一个窗口');
      // 从没送到过、建于窗口外、节点还在报的，也按“已满一个窗口”推。
      const NEVER = { kind: 'retention', key: 'retention:pkg-never', text: '出包超 12 小时没装齐', at: '2026-12-09T00:00:00.000Z' };
      await beatOk({ alerts: [NEVER] });
      const neverId = (await dueAlerts())[0].request_id;
      await admin.query(`update whimwren_private.owner_node_alerts_v1 set created_at=clock_timestamp()-$2::interval where id=$1`,
        [neverId, `${windowHours + 1} hours`]);
      assert.deepEqual((await dueAlerts()).map((a) => a.request_id), [neverId]);
      await report([{ request_id: neverId, ok: [LAPTOP], gone: [], error: null }]);
      assert.deepEqual(await dueAlerts(), []);
    });

    await t.test('18. 节点已不报（最后一次报早于沉默线）：上次推送满一个窗口也不再推', async () => {
      await sentAgo(remindId, `${windowHours + 1} hours`);
      await seenAgo(remindId, `${silenceMinutes + 1} minutes`);
      assert.deepEqual(await dueAlerts(), []);
      // 节点最新一拍又带着它：算还在报（任务 e1d617af：还在报 = 节点最新一拍带着它）。
      await beatOk({ alerts: [REMIND] });
      assert.deepEqual((await dueAlerts()).map((a) => a.request_id), [remindId]);
      await report([{ request_id: remindId, ok: [LAPTOP], gone: [], error: null }]);
      assert.deepEqual(await dueAlerts(), []);
    });

    await t.test('19. 同 key 换了说法：告警行正文换成最新的，再推时说的是现在的情况', async () => {
      const now = { ...REMIND, text: 'Windows 作业连续 5 次回执 E42', at: '2026-12-10T06:00:00.000Z' };
      await beatOk({ alerts: [now] });
      assert.equal(await value(admin, 'select text v from whimwren_private.owner_node_alerts_v1 where id=$1', [remindId]), now.text);
      assert.deepEqual(await dueAlerts(), [], '换说法不是新的一件事：不另推');
      await sentAgo(remindId, `${windowHours + 1} hours`);
      await beatOk({ alerts: [now] });
      const alerts = await dueAlerts();
      assert.deepEqual(alerts.map((a) => a.request_id), [remindId]);
      assert.equal(alerts[0].notice.what, `节点 ${NODE_NAME}：${now.text}`);
      await report([{ request_id: remindId, ok: [LAPTOP], gone: [], error: null }]);
    });

    // 20：节点最新一拍已不带的告警不推（任务 e1d617af；设计 D:/w/tmp/PLAN-e1d617af-retention-false-alarm-20261211.md
    // 二.B、三“云端侧”）。现场：升级途中节点报了一条 retention 告警，一分钟后不再报，Worker 定时拍晚几分钟照样推出。
    // “还在报”= 节点最新一拍带着它（心跳与告警行同一 v_now）；所有告警类通用，失联行另有判法；节点已失联时普通告警不推。
    await t.test('20. 节点最新一拍已不带这条告警：首推、再推都不推；又带上就推；节点失联时普通告警不推', async () => {
      const PASSING = [
        { kind: 'retention', key: 'retention:generations:RETENTION_GENERATIONS_BOUNDARY_UNCONFIRMED',
          text: '归档复查停住：升级边界确认不了', at: '2026-12-11T01:44:09.000Z' },
        { kind: 'pool-alert', key: 'pool-alert:hard:20261211T014409000Z',
          text: 'pool 超过硬线 5 GiB：现在 5.1 GiB', at: '2026-12-11T01:44:09.000Z' },
      ];
      const idOf = (a) => value(admin, `select id::text v from whimwren_private.owner_node_alerts_v1
        where node_id=$1 and kind=$2 and key=$3`, [nodeId, a.kind, a.key]);
      for (const alert of PASSING) {
        // 一拍带着：首推。
        await beatOk({ alerts: [alert] });
        const id = await idOf(alert);
        assert.deepEqual((await dueAlerts()).map((a) => a.request_id), [id], `${alert.kind} 带着：首推`);
        // 下一拍不带了（升级走完、问题消了）：还没送达过也不推。
        await beatOk({ alerts: [] });
        assert.deepEqual(await dueAlerts(), [], `${alert.kind} 最新一拍不带：不首推`);
        // 又带上：同一行照推。
        await beatOk({ alerts: [alert] });
        assert.deepEqual((await dueAlerts()).map((a) => a.request_id), [id], `${alert.kind} 又带上：推`);
        // 节点最后一次心跳已过沉默线（失联由失联行告知）：这条普通告警不推。
        await admin.query(`update whimwren_private.ci_node_liveness_v1 set last_heartbeat_at=clock_timestamp()-$2::interval,
          heartbeat_previous_at=null,steady_since=null,halted_since=null where node_id=$1`, [nodeId, `${silenceMinutes + 1} minutes`]);
        await admin.query(`update whimwren_private.owner_node_alerts_v1 set last_seen_at=l.last_heartbeat_at
          from whimwren_private.ci_node_liveness_v1 l where l.node_id=$1 and owner_node_alerts_v1.id=$2`, [nodeId, id]);
        const silent = await dueAlerts();
        assert.ok(!silent.some((a) => a.request_id === id), `${alert.kind} 节点失联：不推 ${JSON.stringify(silent)}`);
        await report(silent.map((a) => ({ request_id: a.request_id, ok: [LAPTOP], gone: [], error: null })));
        // 节点回来、带着它：推，送达后收口。
        await beatOk({ alerts: [alert] });
        assert.deepEqual((await dueAlerts()).map((a) => a.request_id), [id], `${alert.kind} 回来带着：推`);
        await report([{ request_id: id, ok: [LAPTOP], gone: [], error: null }]);
        assert.deepEqual(await dueAlerts(), []);
      }
      // 再推一样：上次送达已满一个窗口，但最新一拍不带了，不再推。
      const [retention] = PASSING;
      const retentionId = await idOf(retention);
      await sentAgo(retentionId, `${windowHours + 1} hours`);
      await beatOk({ alerts: [] });
      assert.deepEqual(await dueAlerts(), [], '再推：最新一拍不带，不推');
      await beatOk({ alerts: [retention] });
      assert.deepEqual((await dueAlerts()).map((a) => a.request_id), [retentionId], '再推：又带上就推');
      await report([{ request_id: retentionId, ok: [LAPTOP], gone: [], error: null }]);
    });

    // 21：重装等 UAC 的告警插入即唤醒（任务 01c80946；设计 D:/w/tmp/PLAN-01c80946-uac-owner-notice-20261211.md 三.1“云端”、
    // 三.2 用例 2）。节点从投递到弹 UAC 约 80 秒，等 Worker 定时拍 */10 赶不上，所以 kind='fleet-reinstall' 的告警行一插入、
    // 事务提交时就唤醒一次，做法同确认请求的 owner_notify_wake_v1；同 key 再报走 on conflict 更新，不再唤醒；其他 kind 照旧
    // 只等定时拍（retention 一闪而过的误报不当场推，20261211050000 的判断不变）；Owner 没有设备、唤醒出错都只是不唤醒。
    await t.test('21. fleet-reinstall 告警插入即唤醒一次；同 key 再报、其他 kind、Owner 没有设备都不唤醒；唤醒出错心跳照收', async () => {
      const REINSTALL = { kind: 'fleet-reinstall', key: `fleet-reinstall:${hex('7')}`,
        text: '等你点 UAC：重装到 ci-node-20261211T1200Z', at: '2026-12-11T10:53:00.000Z' };
      const idOf = (a) => value(admin, `select id::text v from whimwren_private.owner_node_alerts_v1
        where node_id=$1 and kind=$2 and key=$3`, [nodeId, a.kind, a.key]);
      assert.deepEqual(await dueAlerts(), [], '前面用例都已收口');
      const before = (await wakeCalls()).length;
      await beatOk({ alerts: [REINSTALL] });
      const calls = await wakeCalls();
      assert.equal(calls.length, before + 1, '插入即唤醒：正好一次');
      assert.deepEqual(calls.at(-1), { url: WAKE_URL, body: {} }, '地址就是交入的那个');
      // 唤醒后 Worker 取待通知就能取到这条（心跳与告警行同一 v_now，“最新一拍还带着”成立）。
      const id = await idOf(REINSTALL);
      let alerts = await dueAlerts();
      assert.deepEqual(alerts.map((a) => a.request_id), [id], JSON.stringify(alerts));
      assert.equal(alerts[0].notice.what, `节点 ${NODE_NAME}：${REINSTALL.text}`);
      // 同一次重装目标，阶段推进、换了说法再报：同一行，不再唤醒。
      await beatOk({ alerts: [{ ...REINSTALL, text: '等你点 UAC：UAC 已弹出，在等你点', at: '2026-12-11T10:54:22.000Z' }] });
      assert.equal((await wakeCalls()).length, before + 1, '同 key 再报：不再唤醒');
      // 其他 kind 不唤醒，只等定时拍。
      await beatOk({ alerts: [REINSTALL, { kind: 'retention', key: 'retention:wake-probe', text: '归档复查停住',
        at: '2026-12-11T10:55:00.000Z' }, { kind: 'pool-alert', key: 'pool-alert:hard:wake-probe', text: 'pool 超过硬线',
        at: '2026-12-11T10:55:00.000Z' }] });
      assert.equal((await wakeCalls()).length, before + 1, 'retention、pool-alert：不唤醒');
      // Owner 没有设备：没东西可推，不唤醒。
      assert.deepEqual(await unsubscribe({ endpoint: LAPTOP }), { status: 'committed', removed: 1, devices: 0 });
      const NO_DEVICE = { ...REINSTALL, key: `fleet-reinstall:${hex('8')}` };
      await beatOk({ alerts: [NO_DEVICE] });
      assert.equal((await wakeCalls()).length, before + 1, 'Owner 没有设备：不唤醒');
      assert.deepEqual(await subscribe(laptop), { status: 'committed', devices: 1 });
      // 唤醒出错只当没做：心跳照收、告警行照写。
      await admin.query(`create or replace function net.http_post(url text, body jsonb) returns bigint
        language plpgsql as $stub$
        begin raise exception 'wake_push_down'; end $stub$`);
      const DOWN = { ...REINSTALL, key: `fleet-reinstall:${hex('9')}` };
      try {
        await beatOk({ alerts: [DOWN] });
      } finally {
        await admin.query(`create or replace function net.http_post(url text, body jsonb) returns bigint
          language plpgsql as $stub$
          begin insert into whimwren_private.owner_notify_wake_calls_v1(url,body) values(url,body); return 1; end $stub$`);
      }
      assert.ok(await idOf(DOWN), '唤醒出错：告警行照写');
      assert.equal((await wakeCalls()).length, before + 1, '出错的那次没有记下任何调用');
      // 收口：全部送达，待通知为空。
      await beatOk({ alerts: [REINSTALL, NO_DEVICE, DOWN] });
      alerts = await dueAlerts();
      await report(alerts.map((a) => ({ request_id: a.request_id, ok: [LAPTOP], gone: [], error: null })));
      assert.deepEqual(await dueAlerts(), []);
      // 触发器函数只在库内跑：哪个角色都不能直接调。
      for (const role of ['anon', 'authenticated', 'service_role', GATEWAY_ROLE]) {
        assert.equal(await value(admin, "select has_function_privilege($1,'whimwren_private.owner_node_alert_wake_v1()','EXECUTE') v",
          [role]), false, `${role} owner_node_alert_wake_v1`);
      }
    });

    // 22：新版本超 12 小时没装齐，由云端按自己的节点表判（任务 01c42b11；设计 D:/w/tmp/PLAN-01c42b11-fleet-lag-alert-source-20261213.md
    // 方案甲）。节点侧的 fleet-lag 读的 train.nodes 已无人写，旧包节点仍会把它当误报上报：云端在推送时滤掉，心跳照收。
    // 在册节点持有的包不是最新封存包、且那一包封存已满 12 小时，就写一行 kind='fleet-behind'（key=目标版本:节点号）；
    // 这一拍仍落后才推；节点装上新包就不再推。
    await t.test('22. 落后的节点：封存满 12 小时才推一条（带目标版本）；装上新包不再推；节点报的 fleet-lag 永不推', async () => {
      const OLD = 'g20261212000000';
      const NEW = 'g20261213000000';
      const sources = { old: sha('fleet-behind source old'), new: sha('fleet-behind source new') };
      const tokenA = hash();
      const nodeA = await (async () => {
        const project = uuid();
        await admin.query('begin');
        await admin.query(`insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key,project_schema_version,project_recognized_v2)
          values($1,$2,'Owner notify node A','owner notify node a',$3,2,true)`, [project, owner, `project:${project}`]);
        await admin.query(`insert into whimwren_private.project_lifecycle_v2_dispositions(project_id,user_id,disposition,disposition_reason,
          recognition_confidence,recognition_source,basis,disposition_hash)
          values($1,$2,'recognized_project','Synthetic database fixture',1,'v2_explicit_create','{}',$3)`, [project, owner, sha('project a')]);
        await admin.query('commit');
        const binding = (await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
          values($1,'synthetic','owner notify node a',$2,array['context:read'],array['*']) returning id`, [owner, tokenA])).rows[0].id;
        const jwk = () => crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
        return (await admin.query(`insert into whimwren_private.ci_nodes_v1
          (user_id,project_id,binding_id,name,profile,profile_sha256,identity_public_jwk,encryption_public_jwk,
            identity_fingerprint,encryption_fingerprint,registration_digest,idempotency_key)
          values($1,$2,$3,'已装最新包的节点','{}'::jsonb,$4,$5,$6,$7,$8,$9,$10) returning node_id`,
        [owner, project, binding, sha('profile a'), jwk(), jwk(), sha('identity a'), sha('encryption a'), sha('registration a'), uuid()])).rows[0].node_id;
      })();
      const beatA = async (extra = {}) => {
        const result = await value(anon, 'select public.whimwren_work_verify_v1($1,$2) v', [tokenA,
          { scope: 'global', action: 'ci_node_heartbeat', state: 'NORMAL', mode: 'ACTIVE', service_running: true,
            snapshot_age_seconds: 5, ...extra }]);
        assert.equal(result.status, 'ok', JSON.stringify(result));
      };
      // 两台节点都先有心跳行；封存之后心跳不带 Source 会清掉已报的 Source，所以每次心跳后都重新写一次持有的包。
      await beatOk();
      await beatA();
      // 接受与封存各有自己的门和测试，这里只要结果行：外键指向的批准与回执不造，写入时关掉外键触发器。
      const grants = { old: uuid(), new: uuid() };
      await admin.query('set session_replication_role=replica');
      try {
        for (const [which, version] of [['old', OLD], ['new', NEW]]) {
          await admin.query(`insert into whimwren_private.owner_grants_v1(id,user_id,grantee_binding_id,action,resources,expires_at,
              auto_approve_id,receipt_id,granted_session_id)
            values($1,$2,$3,'fixture.seal',array['fixture'],clock_timestamp()+interval '1 day',$4,$5,'fixture')`,
          [grants[which], owner, oldRelease, uuid(), uuid()]);
          await admin.query(`insert into whimwren_private.fleet_accepted_v1(user_id,repository,version,archive_sha256,request_sha256,grant_id,
              receipt_id,binding_id,accepted_at,sealed_at,acceptance_sha256,source_sha256,source_commit)
            values($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp(),clock_timestamp()-interval '30 hours',$9,$10,$11)`,
          [owner, REPO, version, sha(`archive ${version}`), sha(`request ${version}`), grants[which], uuid(), oldRelease,
            sha(`acceptance ${version}`), sources[which], sha(`commit ${version}`).slice(0, 40)]);
        }
      } finally { await admin.query('set session_replication_role=origin'); }
      const hold = (node, which) => admin.query('update whimwren_private.ci_node_liveness_v1 set reported_source_sha256=$2 where node_id=$1',
        [node, sources[which]]);
      const sealedAgo = (interval) => admin.query('update whimwren_private.fleet_accepted_v1 set sealed_at=clock_timestamp()-$2::interval where grant_id=$1',
        [grants.new, interval]);
      await hold(nodeId, 'old');
      await hold(nodeA, 'new');
      assert.equal(await value(admin, `select whimwren_private.fleet_node_package_v1($1,$2)->>'grantId' v`, [owner, nodeId]), grants.old);
      assert.equal(await value(admin, `select whimwren_private.fleet_node_package_v1($1,$2)->>'grantId' v`, [owner, nodeA]), grants.new);
      // 托管执行者在节点表占一行（active）但不装包、不上报封存 Source：登记在 ci_train_executor_v1，永远不算落后。
      const executorNode = await (async () => {
        const project = uuid();
        await admin.query('begin');
        await admin.query(`insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key,project_schema_version,project_recognized_v2)
          values($1,$2,'Owner notify hosted executor','owner notify hosted executor',$3,2,true)`, [project, owner, `project:${project}`]);
        await admin.query(`insert into whimwren_private.project_lifecycle_v2_dispositions(project_id,user_id,disposition,disposition_reason,
          recognition_confidence,recognition_source,basis,disposition_hash)
          values($1,$2,'recognized_project','Synthetic database fixture',1,'v2_explicit_create','{}',$3)`, [project, owner, sha('project executor')]);
        await admin.query('commit');
        const binding = (await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
          values($1,'synthetic','hosted train executor',$2,array['context:read'],array['*']) returning id`, [owner, hash()])).rows[0].id;
        const jwk = () => crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
        const node = (await admin.query(`insert into whimwren_private.ci_nodes_v1
          (user_id,project_id,binding_id,name,profile,profile_sha256,identity_public_jwk,encryption_public_jwk,
            identity_fingerprint,encryption_fingerprint,state,registration_digest,idempotency_key)
          values($1,$2,$3,'托管执行者','{}'::jsonb,$4,$5,$6,$7,$8,'active',$9,$10) returning node_id`,
        [owner, project, binding, sha('profile executor'), jwk(), jwk(), sha('identity executor'), sha('encryption executor'),
          sha('registration executor'), uuid()])).rows[0].node_id;
        await admin.query('insert into whimwren_private.ci_train_executor_v1(user_id,project_id,node_id) values($1,$2,$3)', [owner, project, node]);
        return node;
      })();
      assert.equal(await value(admin, `select whimwren_private.fleet_node_package_v1($1,$2)->>'grantId' v`, [owner, executorNode]), null,
        '执行者不持有任何包');
      const executorRows = () => value(admin, `select count(*)::int v from whimwren_private.owner_node_alerts_v1 where node_id=$1`, [executorNode]);

      // 封存才 11 小时：不推。
      await sealedAgo('11 hours');
      assert.deepEqual(await dueAlerts(), [], '封存未满 12 小时');
      assert.equal(await value(admin, `select count(*)::int v from whimwren_private.owner_node_alerts_v1 where kind='fleet-behind'`), 0);
      // 封存已满 12 小时零 1 分钟：只有停在旧包的那台，恰一条，正文带目标版本。
      await sealedAgo('12 hours 1 minute');
      const alerts = await dueAlerts();
      assert.equal(alerts.length, 1, JSON.stringify(alerts));
      assert.equal(await executorRows(), 0, '托管执行者不写 fleet-behind 行');
      const behindId = alerts[0].request_id;
      assert.deepEqual(alerts[0].devices, [pushed(laptop)]);
      assert.equal(alerts[0].notice.kind, 'fleet-behind');
      assert.equal(alerts[0].notice.node, NODE_NAME);
      assert.equal(alerts[0].notice.what, `节点 ${NODE_NAME}：新版本超 12 小时未装上 ${versionLabelOf(NEW)}（北京时间）`);
      assert.deepEqual((await dueAlerts()).map((a) => a.request_id), [behindId], '每一拍算一次：还是那一行');
      // 没送达就换到新包：不再推（这一拍已不落后）；换回旧包又推，还是同一行。
      await hold(nodeId, 'new');
      assert.deepEqual(await dueAlerts(), [], '节点换到新包：不再推');
      await hold(nodeId, 'old');
      assert.deepEqual((await dueAlerts()).map((a) => a.request_id), [behindId]);
      await report([{ request_id: behindId, ok: [LAPTOP], gone: [], error: null }]);
      assert.deepEqual(await dueAlerts(), [], '送达一次：不再推');
      assert.equal(await value(admin, `select count(*)::int v from whimwren_private.owner_node_alerts_v1 where kind='fleet-behind'`), 1);
      // 仍落后、上次推送已满一个窗口：再推一次（同一行）。
      await sentAgo(behindId, `${windowHours + 1} hours`);
      assert.deepEqual((await dueAlerts()).map((a) => a.request_id), [behindId], '仍落后：每个窗口再推一次');
      await report([{ request_id: behindId, ok: [LAPTOP], gone: [], error: null }]);
      // 节点换到新包后，再满一个窗口也不再推。
      await sentAgo(behindId, `${windowHours + 1} hours`);
      await hold(nodeId, 'new');
      assert.deepEqual(await dueAlerts(), [], '节点已在新包：不再推');

      // 旧包节点升级前上报的 fleet-lag：心跳照收，行照写，但推送永不带它（首推、再推都不推）。
      const LAG = { kind: 'fleet-lag', key: 'fleet-lag:unreadable:' + 'a'.repeat(40), text: '新版本超 12 小时没装齐：核验不可用',
        at: '2026-12-13T02:00:00.000Z' };
      await beatOk({ alerts: [LAG] });
      await hold(nodeId, 'new');
      await hold(nodeA, 'new');
      assert.equal(await value(admin, `select count(*)::int v from whimwren_private.owner_node_alerts_v1 where kind='fleet-lag'`), 1,
        '心跳入口不拒：这一拍照收');
      assert.deepEqual(await dueAlerts(), [], 'fleet-lag 首推：不推');
      await admin.query(`update whimwren_private.owner_node_alerts_v1 set created_at=clock_timestamp()-$1::interval where kind='fleet-lag'`,
        [`${windowHours + 1} hours`]);
      await beatOk({ alerts: [LAG] });
      await hold(nodeId, 'new');
      await hold(nodeA, 'new');
      assert.deepEqual(await dueAlerts(), [], 'fleet-lag 再推：不推');
      await beatA({ alerts: [{ ...LAG, key: LAG.key + ':a' }] });
      await hold(nodeA, 'new');
      assert.deepEqual(await dueAlerts(), [], '另一台节点报的 fleet-lag 一样不推');
    });
  } finally {
    for (const client of clients.reverse()) await client.end().catch(() => {});
    await stopCluster(server);
    await removeTestDirectory(directory);
  }
});
