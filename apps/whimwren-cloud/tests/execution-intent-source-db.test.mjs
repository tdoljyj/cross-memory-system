import { stopCluster, EPHEMERAL_POSTGRES_FLAGS, EPHEMERAL_INITDB_FLAGS, startCluster } from './cluster-cleanup.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { newCluster } from './pg-cluster-fixture.mjs';
import { allowRawTestBindings } from './raw-binding-grants-fixture.mjs';
import { setWorkerGatewayCaller, workerGatewayRpc } from './worker-gateway-caller-fixture.mjs';
import { until } from '../../../scripts/ci/test-clock-guard.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString('hex');

// Task af85e3f7: a Task's execution intent is resolved through its source by id, and writes that would really
// change the intent are refused at write time.
test('execution intent survives source edits and refuses writes that change it', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'clued-intent-source-'));
  const server = newCluster({
    databaseDir: directory, user: 'postgres', password: hash(), persistent: false,
    initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); },
  });
  const clients = [];
  try {
    await startCluster(server);
    const connect = async () => {
      const client = server.getPgClient();
      clients.push(client);
      await client.connect();
      return client;
    };
    const admin = await connect();
    await admin.query(`create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls; create role authenticator nologin noinherit;
      create schema auth; create schema extensions; create extension pgcrypto with schema extensions;
      create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,banned_until timestamptz,deleted_at timestamptz);
      create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
      grant usage on schema auth,extensions to anon,authenticated,service_role;
      grant execute on function auth.uid(),auth.jwt() to anon,authenticated,service_role;`);
    for (const name of (await fs.readdir(path.join(root, 'supabase/migrations'))).filter((n) => n.endsWith('.sql')).sort()) {
      await admin.query(await fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8'));
    }
    await allowRawTestBindings(admin);

    const userId = uuid();
    await admin.query("insert into auth.users(id,email,email_confirmed_at) values($1,'intent@example.invalid',now())", [userId]);
    const binding = async (agent, contexts) => {
      const token = hash();
      const id = (await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
        values($1,'synthetic',$2,$3,array['context:read','context:write'],$4) returning id`,
      [userId, agent, token, contexts])).rows[0].id;
      return { token, id };
    };
    const all = await binding('All scopes', ['*']);
    const project = async () => {
      const id = uuid();
      const scope = `project:${id}`;
      await admin.query(`insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key,
        certainty_status,confirmed_at,lifecycle_status) values($1,$2,$3,$3,$4,'confirmed',now(),'active')`,
      [id, userId, `intent-${id}`, scope]);
      return { id, scope };
    };

    const gateway = await connect();
    await setWorkerGatewayCaller(gateway);
    const rpc = (name, input, token = all.token) => workerGatewayRpc(gateway, name, token, input);
    const workerToken = hash();
    const workerId = (await admin.query(`insert into public.whimwren_agent_bindings
      (user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'system','Projection refresh Worker',$2,array['context:read'],array['*']) returning id`,
    [userId, workerToken])).rows[0].id;
    await admin.query(`insert into whimwren_private.projection_builder_grants
      (binding_id,user_id,target_scope,projection_key,granted_by)
      values($1,$2,'global','global.priority_frontier','test-worker'),
            ($1,$2,'global','global.__aggregate__','test-worker')`, [workerId, userId]);
    const drainProjections = async () => {
      for (let round = 0; round < 8; round += 1) {
        await admin.query(`update whimwren_private.projection_refresh_jobs set next_attempt_at=now()
          where user_id=$1 and status in ('queued','failed')`, [userId]);
        const claim = await rpc('whimwren_mcp_projection_refresh_claim', {}, workerToken);
        if (!claim.lease_id) return;
        await rpc('whimwren_mcp_projection_refresh_apply', {
          projection_key: claim.projection_key, lease_id: claim.lease_id,
          expected_invalidation_revision: claim.expected_invalidation_revision,
          expected_source_vector_digest: claim.expected_source_vector_digest,
        }, workerToken);
      }
      throw new Error('projection refresh did not converge');
    };

    const row = async (id) => (await admin.query(`select canonical_scope,lifecycle_status,version::int,receipt_id,
      type_fields,record_type,title from public.whimwren_memories where id=$1`, [id])).rows[0];
    const eventCount = async () => Number((await admin.query(
      'select count(*)::int n from public.whimwren_context_events where user_id=$1', [userId])).rows[0].n);
    const committed = (result) => {
      assert.equal(result.status, 'committed', JSON.stringify(result));
      return result;
    };
    const rejected = (result, code) => {
      assert.equal(result.status, 'rejected', JSON.stringify(result));
      assert.equal(result.error_code, code, JSON.stringify(result));
      return result;
    };
    const createInput = (scope, type, typeFields, extra = {}) => ({
      operation: 'create', id: uuid(), record_type: type, record_schema_version: 1, lifecycle_status: 'active', scope,
      idempotency_key: uuid(), authority: 'user_explicit', user_confirmed: true, confidence_reason: 'intent fixture',
      source_refs: [], source_unavailable_reason: 'fixture',
      mutation: { title: `${type} fixture`, content: 'fixture', type_fields: typeFields, relations: {} }, ...extra,
    });
    const create = async (scope, type, typeFields) => {
      const input = createInput(scope, type, typeFields);
      committed(await rpc('whimwren_record_mutate', input));
      return input.id;
    };
    const changeInput = async (operation, id, extra = {}) => {
      const current = await row(id);
      return { operation, id, base_version: current.version, record_type: current.record_type, record_schema_version: 1,
        lifecycle_status: operation === 'close' ? 'completed' : 'active', scope: current.canonical_scope,
        idempotency_key: uuid(), authority: 'user_explicit', user_confirmed: true, confidence_reason: 'intent fixture',
        mutation: {}, ...extra };
    };
    const change = async (operation, id, extra = {}, token = all.token) =>
      rpc('whimwren_record_mutate', await changeInput(operation, id, extra), token);
    const retitle = (id) => change('update', id, { mutation: { title: `retitled ${uuid()}` } });
    const move = (id, scope) => change('reclassify_scope', id, { scope, reclassification_reason: 'fixture' });
    const close = (id, token) => change('close', id, { mutation: { closure_summary: 'done' } }, token);
    const restore = async (id) => change('restore', id,
      { reopen_reason: 'fixture restore', terminal_receipt_id: (await row(id)).receipt_id });

    const intent = (criteria = 'ship it') => ({ id: uuid(), completion_criteria: criteria });
    const decisionFields = (...intents) => ({ rationale: 'fixture', execution_intents: intents });
    const source = (scope, ...intents) => create(scope, 'decision', decisionFields(...intents));
    const pointer = async (sourceId, intentId) => {
      const current = await row(sourceId);
      return { id: intentId, source_id: sourceId, source_version: current.version, source_scope: current.canonical_scope };
    };
    const taskFields = async (sourceId, intentId) =>
      ({ execution_bucket: 'next', execution_intent: await pointer(sourceId, intentId) });
    const task = async (scope, sourceId, intentId) => create(scope, 'task', await taskFields(sourceId, intentId));
    // A project with one active Task holding an intent registered by a decision in sourceScope.
    const scenario = async (sourceScope = 'global') => {
      const p = await project();
      const i = intent();
      const sourceId = await source(sourceScope === 'global' ? 'global' : p.scope, i);
      const taskId = await task(p.scope, sourceId, i.id);
      return { p, i, sourceId, taskId };
    };
    const supersedeInput = async (ids, intents, scope = 'global', extra = {}) => ({
      source_decisions: await Promise.all(ids.map(async (id) => ({ id, base_version: (await row(id)).version }))),
      supersede_reason: 'fixture', idempotency_key: uuid(), user_confirmed: true,
      replacement: { id: uuid(), title: 'successor', content: 'successor', scope, record_schema_version: 1,
        authority: 'user_explicit', confidence_reason: 'intent fixture', source_refs: [],
        source_unavailable_reason: 'fixture', type_fields: decisionFields(...intents),
        relations: { supersedes: ids }, ...extra },
    });
    const supersede = async (ids, intents, scope, extra) => {
      const input = await supersedeInput(ids, intents, scope, extra);
      return { input, result: await rpc('whimwren_decision_supersede', input) };
    };

    const resume = (scope, token) => rpc('whimwren_mcp_restore', { context_key: scope, response_view: 'structured' }, token);
    const reconcile = async (scope, token) => {
      await drainProjections();
      const session = await resume(scope, token);
      return { session, value: await rpc('whimwren_mcp_session_reconcile',
        { context_key: scope, session_token: session.session_token }, token) };
    };
    const fence = async (id) => (await admin.query('select whimwren_private.record_currentness_fence($1,$2,null) value',
      [userId, id])).rows[0].value;
    const assertCurrent = async (p, taskId, before) => {
      const { session, value } = await reconcile(p.scope);
      assert.equal(value.status, 'current', JSON.stringify(value));
      assert.equal(value.admission_eligible, true);
      const saved = await rpc('whimwren_mcp_commit_checkpoint', {
        context_key: p.scope, session_token: session.session_token, base_version: session.version,
        snapshot: { marker: 'intent' }, summary: 'intent', next_action: 'intent',
        coverage: { mode: 'explicit', contexts: [p.scope], tracks: ['intent'], event_ids: [] }, idempotency_key: uuid(),
      });
      assert.equal(saved.status, 'committed', JSON.stringify(saved));
      assert.equal((await admin.query(`select currentness_admission_status s from public.whimwren_context_checkpoints
        where id=$1`, [saved.checkpoint_id])).rows[0].s, 'CURRENT');
      const listed = (await rpc('whimwren_record_list',
        { level: 'project', project_id: p.id, record_type: 'task' })).records;
      assert.ok(listed.some((r) => r.id === taskId), JSON.stringify(listed));
      assert.equal(await fence(taskId), 'CURRENT');
      const now = await row(taskId);
      assert.deepEqual([now.version, now.type_fields.execution_intent], [before.version, before.type_fields.execution_intent]);
    };

    await t.test('core: a source moved from global into the project keeps the Task current', async () => {
      const s = await scenario();
      const before = await row(s.taskId);
      committed(await move(s.sourceId, s.p.scope));
      await assertCurrent(s.p, s.taskId, before);
    });
    await t.test('a source retitle keeps the Task current', async () => {
      const s = await scenario();
      const before = await row(s.taskId);
      committed(await retitle(s.sourceId));
      await assertCurrent(s.p, s.taskId, before);
    });

    const inUse = 'execution_intent_source_in_use';
    const named = (result, ...ids) => assert.deepEqual(
      (result.execution_intent_dependents ?? []).map((r) => r.record_id).sort(), [...ids].sort(), JSON.stringify(result));
    const refusedSource = async (sourceId, operation, ...taskIds) => {
      const before = await row(sourceId);
      named(rejected(await operation(), inUse), ...taskIds);
      assert.deepEqual(await row(sourceId), before);
    };

    await t.test('changing criteria, removing the intent or closing the source is refused and names the Task', async () => {
      const s = await scenario();
      await refusedSource(s.sourceId, () => change('update', s.sourceId,
        { mutation: { type_fields: decisionFields({ ...s.i, completion_criteria: 'something else' }) } }), s.taskId);
      await refusedSource(s.sourceId, () => change('update', s.sourceId,
        { mutation: { type_fields: { execution_intents: null } } }), s.taskId);
      await refusedSource(s.sourceId, () => change('reclassify_scope', s.sourceId, { scope: s.p.scope,
        reclassification_reason: 'fixture', mutation: { type_fields: decisionFields(intent()) } }), s.taskId);
      await refusedSource(s.sourceId, () => close(s.sourceId), s.taskId);
      // Adding another intent leaves the registered one alone.
      committed(await change('update', s.sourceId, { mutation: { type_fields: decisionFields(s.i, intent()) } }));
    });

    await t.test('two supersedes that carry the intent and criteria keep the Task current', async () => {
      const s = await scenario();
      const before = await row(s.taskId);
      const first = await supersede([s.sourceId], [s.i]);
      committed(first.result);
      await assertCurrent(s.p, s.taskId, before);
      const second = await supersede([first.input.replacement.id], [s.i, intent()]);
      committed(second.result);
      await assertCurrent(s.p, s.taskId, before);
      // The successor at the end of the chain is now the protected source.
      await refusedSource(second.input.replacement.id, () => close(second.input.replacement.id), s.taskId);
    });

    await t.test('a supersede that drops or changes the intent is refused and the source stays active', async () => {
      const s = await scenario();
      for (const [intents, extra] of [[[], {}], [[intent()], {}], [[{ ...s.i, completion_criteria: 'something else' }], {}],
        [[s.i], { authority: 'observed' }]]) {
        await refusedSource(s.sourceId, async () => (await supersede([s.sourceId], intents, 'global', extra)).result, s.taskId);
        assert.equal((await row(s.sourceId)).lifecycle_status, 'active');
      }
    });

    await t.test('a completed Task with an outdated pointer can be restored', async () => {
      const s = await scenario();
      committed(await close(s.taskId));
      committed(await retitle(s.sourceId));
      committed(await move(s.sourceId, s.p.scope));
      committed(await restore(s.taskId));
      await assertCurrent(s.p, s.taskId, await row(s.taskId));
    });

    await t.test('the criteria of a completed Task stay protected; closing its source is allowed', async () => {
      const s = await scenario();
      committed(await close(s.taskId));
      const changed = { mutation: { type_fields: decisionFields({ ...s.i, completion_criteria: 'something else' }) } };
      await refusedSource(s.sourceId, () => change('update', s.sourceId, changed), s.taskId);
      committed(await close(s.sourceId));
      await refusedSource(s.sourceId, async () => change('restore', s.sourceId, { ...changed,
        reopen_reason: 'fixture restore', terminal_receipt_id: (await row(s.sourceId)).receipt_id }), s.taskId);
      const other = await scenario();
      committed(await close(other.taskId));
      committed((await supersede([other.sourceId], [])).result);
      // The successor does not register the intent.
      rejected(await restore(other.taskId), 'execution_intent_not_registered');
    });

    const plantPointer = (taskId, patch) => admin.query(`update public.whimwren_memories set type_fields=
      jsonb_set(type_fields,'{execution_intent}',(type_fields->'execution_intent')||$2::jsonb) where id=$1`,
    [taskId, JSON.stringify(patch)]);

    await t.test('a STALE reconcile names every bad record of the context', async () => {
      const s = await scenario();
      const second = intent();
      const secondSource = await source('global', second);
      const secondTask = await task(s.p.scope, secondSource, second.id);
      const dependent = await create(s.p.scope, 'task', { execution_bucket: 'next' });
      await plantPointer(s.taskId, { source_id: uuid() });
      await admin.query(`update public.whimwren_memories set type_fields=type_fields-'execution_intents' where id=$1`,
        [secondSource]);
      await admin.query(`update public.whimwren_memories set relations=jsonb_build_object('depends_on',jsonb_build_array($2::text))
        where id=$1`, [dependent, uuid()]);
      const { value } = await reconcile(s.p.scope);
      assert.equal(value.status, 'reconciliation_required', JSON.stringify(value));
      const reason = (code, id) => ({ code, record_type: 'task', record_id: id });
      assert.deepEqual(value.stale_reasons, [
        reason('dependency_unavailable', dependent),
        reason('execution_intent_not_registered', secondTask),
        reason('execution_intent_source_unavailable', s.taskId),
      ]);
      assert.equal(value.stale_reason_count, 3);
    });

    await t.test('a caller without read access to a dependent learns nothing about it', async () => {
      const s = await scenario();
      const own = await project();
      const ownTask = await task(own.scope, s.sourceId, s.i.id).catch(() => null);
      assert.equal(ownTask, null, 'one intent id has one Task');
      const reader = await binding('Global only', ['global']);
      const before = await row(s.sourceId);
      const result = rejected(await close(s.sourceId, reader.token), inUse);
      assert.equal(result.other_dependents_not_readable, true);
      named(result);
      const text = JSON.stringify(result);
      for (const secret of [s.taskId, s.p.id, 'task fixture']) assert.ok(!text.includes(secret), text);
      assert.deepEqual(await row(s.sourceId), before);
      // The source in a scope the caller cannot read: the reason names the Task only.
      const hidden = await project();
      committed(await move(s.sourceId, hidden.scope));
      const narrow = await binding('One project', ['global', s.p.scope]);
      const { value } = await reconcile(s.p.scope, narrow.token);
      assert.equal(value.status, 'reconciliation_required', JSON.stringify(value));
      assert.deepEqual(value.stale_reasons,
        [{ code: 'execution_intent_source_unavailable', record_type: 'task', record_id: s.taskId }]);
      for (const secret of [s.sourceId, hidden.id]) assert.ok(!JSON.stringify(value).includes(secret));
    });

    const narrowGrant = async (agent, contextKey, actions) => {
      const made = await binding(agent, ['*']);
      assert.equal((await admin.query(`update whimwren_private.raw_binding_grants_v1
        set context_key=$2,actions=$3 where binding_id=$1`, [made.id, contextKey, actions])).rowCount, 1);
      return made;
    };

    for (const [name, contextKey, actions] of [
      ['a raw grant narrowed to global', 'global', ['read', 'write', 'close']],
      ['a raw grant without read', null, ['write', 'close']],
    ]) {
      await t.test(`${name} learns nothing about a dependent it cannot read`, async () => {
        const s = await scenario();
        const reader = await narrowGrant(name, contextKey, actions);
        const before = await row(s.sourceId);
        const result = rejected(await close(s.sourceId, reader.token), inUse);
        named(result);
        assert.equal(result.other_dependents_not_readable, true, JSON.stringify(result));
        const text = JSON.stringify(result);
        for (const secret of [s.taskId, s.p.id, 'task fixture']) assert.ok(!text.includes(secret), text);
        assert.deepEqual(await row(s.sourceId), before);
        // Control: a connection that reads everything still gets the names.
        const full = rejected(await close(s.sourceId), inUse);
        named(full, s.taskId);
        assert.equal(full.other_dependents_not_readable, undefined);
      });
    }

    await t.test('reasons treat a dependency outside the raw grant as unavailable', async () => {
      const s = await scenario();
      const elsewhere = await project();
      const target = await create(elsewhere.scope, 'task', { execution_bucket: 'next' });
      const dependent = await create(s.p.scope, 'task', { execution_bucket: 'next' });
      await admin.query(`update public.whimwren_memories set relations=jsonb_build_object('depends_on',jsonb_build_array($2::text))
        where id=$1`, [dependent, target]);
      // Something else makes the context STALE, so the reasons are worked out.
      await plantPointer(s.taskId, { source_id: uuid() });
      const reader = await narrowGrant('One project raw grant', s.p.scope, ['read', 'write']);
      const { value } = await reconcile(s.p.scope, reader.token);
      assert.equal(value.status, 'reconciliation_required', JSON.stringify(value));
      assert.deepEqual(value.stale_reasons, [
        { code: 'dependency_unavailable', record_type: 'task', record_id: dependent },
        { code: 'execution_intent_source_unavailable', record_type: 'task', record_id: s.taskId },
      ]);
      for (const secret of [target, elsewhere.id]) assert.ok(!JSON.stringify(value).includes(secret));
    });

    await t.test('the fence refuses a withdrawn, non user_explicit, unregistered or foreign source', async () => {
      const otherUser = uuid();
      await admin.query("insert into auth.users(id,email,email_confirmed_at) values($1,'other@example.invalid',now())",
        [otherUser]);
      const otherToken = hash();
      await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
        values($1,'synthetic','Other owner',$2,array['context:read','context:write'],array['*'])`, [otherUser, otherToken]);
      const intentError = async (taskId) => (await admin.query(`select whimwren_private.execution_intent_error_v2(
        $1,null,id,type_fields) value from public.whimwren_memories where id=$2`, [userId, taskId])).rows[0].value;
      const sourceSet = (assignment) => (s) => admin.query(
        `update public.whimwren_memories set ${assignment} where id=$1`, [s.sourceId]);
      const foreign = async (s) => {
        const input = createInput('global', 'decision', decisionFields(s.i));
        committed(await rpc('whimwren_record_mutate', input, otherToken));
        const made = await row(input.id);
        await plantPointer(s.taskId, { source_id: input.id, source_version: made.version, source_scope: made.canonical_scope });
      };
      for (const [state, damage, code] of [
        ['withdrawn', sourceSet("lifecycle_status='revoked'"), 'execution_intent_source_unavailable'],
        ['not user_explicit', sourceSet("authority='observed'"), 'execution_intent_not_registered'],
        ['unregistered', sourceSet("type_fields=type_fields-'execution_intents'"), 'execution_intent_not_registered'],
        ['foreign', foreign, 'execution_intent_source_unavailable'],
      ]) {
        const s = await scenario();
        assert.equal(await fence(s.taskId), 'CURRENT', state);
        await damage(s);
        assert.notEqual(await fence(s.taskId), 'CURRENT', state);
        assert.equal(await intentError(s.taskId), code, state);
      }
    });

    await t.test('a new or changed pointer must still name the current version and scope', async () => {
      const i = intent();
      const sourceId = await source('global', i);
      const stale = await taskFields(sourceId, i.id);
      committed(await retitle(sourceId));
      const p = await project();
      rejected(await rpc('whimwren_record_mutate', createInput(p.scope, 'task', stale)), 'execution_intent_source_unavailable');
      const taskId = await task(p.scope, sourceId, i.id);
      committed(await retitle(sourceId));
      rejected(await change('update', taskId, { mutation: { type_fields: { execution_intent:
        { ...(await row(taskId)).type_fields.execution_intent, source_version: 1 } } } }), 'execution_intent_source_unavailable');
    });

    await t.test('a source that is no longer current keeps the Task ineligible', async () => {
      const s = await scenario('project');
      const elsewhere = await project();
      committed(await move(s.sourceId, elsewhere.scope));
      const session = await resume(elsewhere.scope);
      const appended = (await admin.query('select whimwren_private.whimwren_mcp_append_event_unguarded($1,$2) value', [all.token, {
        context_key: elsewhere.scope, session_token: session.session_token, base_version: session.version,
        event_type: 'decision', payload: { marker: 'unmaterialized' }, idempotency_key: uuid() }])).rows[0].value;
      assert.equal(appended.status, 'appended', JSON.stringify(appended));
      assert.notEqual(await fence(s.taskId), 'CURRENT');
      const { value } = await reconcile(s.p.scope);
      assert.equal(value.admission_eligible, false, JSON.stringify(value));
    });

    await t.test('replaying a source write makes no second version or event', async () => {
      const s = await scenario();
      const input = await changeInput('reclassify_scope', s.sourceId,
        { scope: s.p.scope, reclassification_reason: 'fixture' });
      const first = committed(await rpc('whimwren_record_mutate', input));
      const version = (await row(s.sourceId)).version;
      const events = await eventCount();
      const again = committed(await rpc('whimwren_record_mutate', input));
      assert.equal(again.receipt_id, first.receipt_id);
      assert.equal((await row(s.sourceId)).version, version);
      assert.equal(await eventCount(), events);
    });

    await t.test('replaying a refused source write gives the same answer', async () => {
      const s = await scenario();
      const input = await changeInput('close', s.sourceId, { mutation: { closure_summary: 'done' } });
      const first = rejected(await rpc('whimwren_record_mutate', input), inUse);
      const events = await eventCount();
      const again = rejected(await rpc('whimwren_record_mutate', input), inUse);
      assert.equal(again.receipt_id, first.receipt_id);
      named(again, s.taskId);
      assert.equal(await eventCount(), events);
    });

    const second = await connect();
    await setWorkerGatewayCaller(second);
    const pid = async (client) => (await client.query('select pg_backend_pid() pid')).rows[0].pid;
    const waiting = (id) => until(async () => (await admin.query(
      `select 1 from pg_stat_activity where pid=$1 and wait_event_type='Lock'`, [id])).rowCount,
    'the second writer waiting on a lock');
    // The first call runs inside an open transaction; the second must wait for it, then see its result.
    const interleave = async (firstCall, secondCall) => {
      const secondPid = await pid(second);
      await gateway.query('begin');
      let pending;
      try {
        const first = await firstCall((name, input) => workerGatewayRpc(gateway, name, all.token, input));
        pending = secondCall((name, input) => workerGatewayRpc(second, name, all.token, input));
        pending.catch(() => {});
        await waiting(secondPid);
        await gateway.query('commit');
        return [first, await pending];
      } catch (error) {
        await gateway.query('rollback');
        await pending?.catch(() => {});
        throw error;
      }
    };

    await t.test('concurrent Task create and supersede never leave a broken reference', async () => {
      const prepare = async () => {
        const i = intent();
        const sourceId = await source('global', i);
        const p = await project();
        const taskInput = createInput(p.scope, 'task', await taskFields(sourceId, i.id));
        const drop = await supersedeInput([sourceId], []);
        return { sourceId, taskInput, drop };
      };
      const a = await prepare();
      const [superseded, created] = await interleave(
        (call) => call('whimwren_decision_supersede', a.drop),
        (call) => call('whimwren_record_mutate', a.taskInput));
      committed(superseded);
      rejected(created, 'execution_intent_source_unavailable');
      const b = await prepare();
      const [made, refused] = await interleave(
        (call) => call('whimwren_record_mutate', b.taskInput),
        (call) => call('whimwren_decision_supersede', b.drop));
      committed(made);
      named(rejected(refused, inUse), b.taskInput.id);
      for (let round = 0; round < 10; round += 1) {
        const c = await prepare();
        const [x, y] = await Promise.all([
          workerGatewayRpc(gateway, 'whimwren_record_mutate', all.token, c.taskInput),
          workerGatewayRpc(second, 'whimwren_decision_supersede', all.token, c.drop)]);
        assert.deepEqual([x.status, y.status].sort(), ['committed', 'rejected'], JSON.stringify([x, y]));
      }
    });

    await t.test('the supersede entry takes the writer lock before it locks source rows', async () => {
      const i = intent();
      const sourceId = await source('global', i);
      const input = await supersedeInput([sourceId], [i]);
      const secondPid = await pid(second);
      // A record writer: holds the writer lock, then locks the source row.
      await admin.query('begin');
      let pending;
      try {
        await admin.query('select whimwren_private.currentness_user_lock($1)', [userId]);
        pending = workerGatewayRpc(second, 'whimwren_decision_supersede', all.token, input);
        pending.catch(() => {});
        const watcher = await connect();
        await until(async () => (await watcher.query(
          `select 1 from pg_stat_activity where pid=$1 and wait_event_type='Lock'`, [secondPid])).rowCount,
        'the supersede waiting on a lock');
        await admin.query('select 1 from public.whimwren_memories where id=$1 for update nowait', [sourceId]);
        await admin.query('commit');
      } catch (error) {
        await admin.query('rollback');
        await pending?.catch(() => {});
        throw error;
      }
      committed(await pending);
    });

    await t.test('the read-only inventory lists every Task with an intent and how it resolves', async () => {
      const sql = await fs.readFile(path.join(root, 'supabase/preflight/execution_intent_source_inventory.sql'), 'utf8');
      const moved = await scenario();
      committed(await move(moved.sourceId, moved.p.scope));
      const chained = await scenario();
      const next = await supersede([chained.sourceId], [chained.i]);
      committed(next.result);
      const broken = await scenario();
      await plantPointer(broken.taskId, { source_id: uuid() });
      await admin.query('begin transaction read only');
      let rows;
      try { rows = (await admin.query(sql)).rows; } finally { await admin.query('rollback'); }
      const found = (id) => rows.filter((r) => r.task_id === id)
        .map((r) => [r.resolution, r.pointer_matches, r.resolved_source_id, r.completion_criteria])[0];
      assert.deepEqual(found(moved.taskId), ['resolved', false, moved.sourceId, 'ship it']);
      assert.deepEqual(found(chained.taskId), ['resolved', false, next.input.replacement.id, 'ship it']);
      assert.deepEqual(found(broken.taskId), ['source_not_found', false, null, null]);
    });
  } finally {
    for (const client of clients.reverse()) await client.end().catch(() => {});
    await stopCluster(server);
  }
});
