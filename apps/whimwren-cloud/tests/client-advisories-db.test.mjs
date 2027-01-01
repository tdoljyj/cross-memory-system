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
import { allowTestIssuerCredentials } from './issuer-credentials-fixture.mjs';
import { setWorkerGatewayCaller } from './worker-gateway-caller-fixture.mjs';

// Client advisories batch 1 state machine (proposal v2 §1.1/§1.3/§1.4/§1.7/
// §1.8): installation-scoped persistence, ack snooze, Owner suppression,
// observed-only resolution, stopped-reporting unknown, high-severity push
// due/report, Binding-revoke deletion. Real isolated PostgreSQL, full
// migration replay; no live API or credentials.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString('hex');
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const human = sub => ({ sub, role: 'authenticated', session_id: 'sess-advisories-owner',
  aal: 'aal1', amr: [{ method: 'password', timestamp: Math.floor(Date.now() / 1000) }] });

test('client advisories: sync, ack, owner marks, resolution, push and revoke',
  { timeout: 300000 }, async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-client-advisories-'));
  const server = newCluster({ databaseDir: directory, user: 'postgres', password: hash(),
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(message + '\n'); } });
  const clients = [];
  try {
    await startCluster(server);
    const admin = server.getPgClient(); clients.push(admin); await admin.connect();
    await admin.query(`create role anon nologin; create role authenticated nologin;
      create role service_role nologin bypassrls; create role authenticator nologin noinherit;
      create schema auth; create schema extensions; create extension pgcrypto with schema extensions;
      create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,banned_until timestamptz,deleted_at timestamptz);
      create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),'{}'),'{}')::jsonb$$;
      grant usage on schema auth,extensions to anon,authenticated,service_role;
      grant execute on function auth.uid(),auth.jwt() to anon,authenticated,service_role;`);
    const names = (await fs.readdir(path.join(root, 'supabase/migrations')))
      .filter(n => n.endsWith('.sql')).sort();
    for (const name of names) {
      try { await admin.query(await fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    await allowRawTestBindings(admin);
    await allowTestIssuerCredentials(admin);
    const owner = uuid(), other = uuid();
    await admin.query(`insert into auth.users(id,email,email_confirmed_at)
      values($1,'advisories-owner@example.invalid',now()),($2,'advisories-other@example.invalid',now())`,
      [owner, other]);
    const token = hash();
    const binding = (await admin.query(
      `insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
       values($1,'synthetic','advisories-fixture',$2,$3,$4) returning id`,
      [owner, token, ['context:read', 'context:write'], ['*']])).rows[0].id;

    const worker = server.getPgClient(), page = server.getPgClient();
    for (const client of [worker, page]) { clients.push(client); await client.connect(); }
    await page.query('set role authenticated');
    async function sync(input) {
      await setWorkerGatewayCaller(worker);
      return (await worker.query(
        'select public.whimwren_client_advisories_sync_v1($1,$2::jsonb) v',
        [token, JSON.stringify(input)])).rows[0].v;
    }
    async function ownerRpc(input, claims = human(owner)) {
      await page.query("select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)",
        [claims.sub, JSON.stringify(claims)]);
      return (await page.query(
        'select public.whimwren_client_advisories_owner_v1($1::jsonb) v',
        [JSON.stringify(input)])).rows[0].v;
    }
    const candidate = (overrides = {}) => ({
      id: 'mcp_tools_missing:stale_cache:abc', key: 'mcp_tools_missing:stale_cache:abc',
      kind: 'mcp_tools_missing', classification: 'stale_cache', severity: 'high',
      action: 'reconnect', owner_message: '缺 1 个工具。', details: { missing_tools: ['whimwren_record_mutate'] },
      target: 'whimwren_record_mutate', ...overrides,
    });
    const report = (overrides = {}) => ({
      action: 'sync', installation_id: 'install-1', host_kind: 'claude-code', source: 'observed',
      report_present: true, report_malformed: false,
      skill_summary: [{ id: 'whimwren', version: '1.0.37', origin: 'standalone' }],
      manifest_hash: null, covered_kinds: ['skill_update', 'mcp_tools_missing'],
      candidates: [candidate()], ack: [], latest_skill_version: '1.0.39', ...overrides,
    });

    // Context: scopes for classification and the skill grace clock start.
    const context = await sync({ action: 'context', installation_id: 'install-1', latest_skill_version: '1.0.39' });
    assert.equal(context.status, 'ok');
    assert.deepEqual(context.scopes, ['context:read', 'context:write']);
    assert.ok(context.skill_released_at, 'first served stamps the grace clock');
    assert.deepEqual(context.advisories, []);

    // First sync raises the advisory; notify is not consumed by returning it.
    const first = await sync(report());
    assert.equal(first.advisories.length, 1);
    assert.equal(first.advisories[0].notify, true);
    assert.equal(first.advisories[0].severity, 'high');
    const again = await sync(report());
    assert.equal(again.advisories.length, 1);
    assert.equal(again.advisories[0].notify, true);
    assert.equal(again.advisories[0].first_seen_at, first.advisories[0].first_seen_at);

    // A second installation on the same Binding is independent (§1.1).
    const second = await sync(report({ installation_id: 'install-2', candidates: [] }));
    assert.deepEqual(second.advisories, []);

    // Agent ack rests the agent channel for 7 days; the row stays active.
    const acked = await sync(report({ candidates: [candidate()], ack: ['mcp_tools_missing:stale_cache:abc'] }));
    assert.equal(acked.advisories[0].notify, false);
    assert.equal(acked.advisories[0].state, 'active');

    // agent_asserted cannot resolve (§1.4): covered_kinds arrives empty from
    // the Worker, and even a forged coverage claim with no candidate is the
    // only resolution path — assert the honest shape keeps the advisory.
    const asserted = await sync(report({ source: 'agent_asserted', candidates: [], covered_kinds: [] }));
    assert.equal(asserted.advisories.length, 1);

    // Observed coverage with the candidate gone resolves it.
    const resolved = await sync(report({ candidates: [] }));
    assert.deepEqual(resolved.advisories, []);

    // Recurrence is a new occurrence: notify returns.
    const recurred = await sync(report());
    assert.equal(recurred.advisories.length, 1);
    assert.equal(recurred.advisories[0].notify, true);
    const rowId = recurred.advisories[0].row_id;

    // Owner page: list, suppress (notify off, still listed), clear, false-positive.
    const listed = await ownerRpc({ action: 'list' });
    const mine = listed.installations.find(item => item.installation_id === 'install-1');
    assert.ok(mine, 'installation listed');
    assert.equal(mine.advisories.length, 1);
    assert.equal(mine.expired, false);
    const suppressed = await ownerRpc({ action: 'suppress', row_id: rowId });
    const suppressedRow = suppressed.installations
      .find(item => item.installation_id === 'install-1').advisories[0];
    assert.equal(suppressedRow.owner_state, 'suppressed');
    assert.equal(suppressedRow.notify, false);
    // Another account cannot touch or see it.
    const foreign = await ownerRpc({ action: 'clear', row_id: rowId }, human(other));
    assert.equal(foreign.status, 'rejected');
    const cleared = await ownerRpc({ action: 'clear', row_id: rowId });
    assert.equal(cleared.installations
      .find(item => item.installation_id === 'install-1').advisories[0].notify, true);

    // High-severity push: due only with a device, once per occurrence.
    const gatewayToken = 'advisories-gateway-fixture';
    async function notifyRpc(name, input) {
      await setWorkerGatewayCaller(worker);
      await worker.query("select set_config('request.headers',$1,false)",
        [JSON.stringify({ authorization: 'Bearer ' + gatewayToken })]);
      return (await worker.query(`select public.${name}($1,$2::jsonb) v`,
        [sha256(gatewayToken), JSON.stringify(input)])).rows[0].v;
    }
    let due = await notifyRpc('whimwren_client_advisory_notify_due_v1', {});
    assert.deepEqual(due.requests, [], 'no device, no push');
    await admin.query(`insert into whimwren_private.owner_notify_subscriptions_v1(user_id,endpoint,p256dh,auth)
      values($1,'https://fcm.googleapis.com/fcm/send/fixture',$2,$3)`,
      [owner, 'B' + 'A'.repeat(86), 'A'.repeat(22)]);
    due = await notifyRpc('whimwren_client_advisory_notify_due_v1', {});
    assert.equal(due.requests.length, 1);
    assert.equal(due.requests[0].request_id, rowId);
    assert.equal(due.requests[0].devices.length, 1);
    assert.equal(due.requests[0].notice.url, '/client-advisories');
    const reported = await notifyRpc('whimwren_client_advisory_notify_report_v1',
      { results: [{ request_id: rowId, ok: ['https://fcm.googleapis.com/fcm/send/fixture'], gone: [], error: null }] });
    assert.equal(reported.recorded, 1);
    due = await notifyRpc('whimwren_client_advisory_notify_due_v1', {});
    assert.deepEqual(due.requests, [], 'pushed once per occurrence');

    // Stopped reporting: backdate the last report past a week, resume with no
    // report, and the narrowed unknown appears on the unknown installation.
    await admin.query(`update whimwren_private.client_installations_v1
      set last_report_at=clock_timestamp()-interval '8 days' where binding_id=$1`, [binding]);
    const stopped = await sync(report({ report_present: false, candidates: [], covered_kinds: [],
      installation_id: 'unknown', skill_summary: [] }));
    const unknown = stopped.advisories.find(item => item.classification === 'stopped');
    assert.ok(unknown, 'stopped-reporting unknown raised');
    assert.equal(unknown.severity, 'low');
    // Reporting again resolves it.
    const resumed = await sync(report({ candidates: [] }));
    assert.ok(!resumed.advisories.some(item => item.classification === 'stopped'));

    // Revoking the Binding deletes its advisory state at once (§1.8).
    await sync(report());
    await admin.query('update public.whimwren_agent_bindings set revoked_at=clock_timestamp() where id=$1', [binding]);
    const left = await admin.query(
      `select (select count(*) from whimwren_private.client_advisories_v1 where binding_id=$1)::int advisories,
              (select count(*) from whimwren_private.client_installations_v1 where binding_id=$1)::int installations`,
      [binding]);
    assert.deepEqual(left.rows[0], { advisories: 0, installations: 0 });
  } finally {
    for (const client of clients) { try { await client.end(); } catch { /* already closed */ } }
    await stopCluster(server);
    await removeTestDirectory(directory);
  }
});
