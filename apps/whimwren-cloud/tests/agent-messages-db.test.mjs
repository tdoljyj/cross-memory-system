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
import { CI_SIGNATURES, setWorkerGatewayCaller, workerGatewayRpc, findGatewayCloseoutMigration, snapshotCallerCatalog, assertGatewayCloseoutBoundary, replayGatewayCloseout } from './worker-gateway-caller-fixture.mjs';

// Agent Messaging v0.1 (migration 20261006090000, Task 3f6fb219, Owner
// Decision 24077bba): Agents of one account write to each other through
// Whimwren. A message to a claim reaches whoever holds it; a reply goes back to
// its sender and answers the request; a closed thread takes no more replies.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString('hex');


test('agent messages: claim-addressed requests, replies, inbox, summary and their limits',
  { timeout: 300000 }, async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-agent-messages-'));
  const server = newCluster({
    databaseDir: directory, user: 'postgres', password: hash(), 
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); },
  });
  const clients = [];
  try {
    await startCluster(server);
    const admin = server.getPgClient();
    clients.push(admin);
    await admin.connect();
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
    const recipientMigration = '20261017201529_agent_inbox_recipient_prefilter_v1.sql';
    const recipientDefinitions = () => admin.query(`select pg_get_functiondef(p.oid) definition
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public'
      and p.proname in ('whimwren_agent_inbox_v1','whimwren_agent_inbox_summary_v1') order by p.proname`)
      .then((result) => result.rows.map((row) => row.definition));
    let recipientPredecessors, recipientSuccessors;
    for (const name of (await fs.readdir(path.join(root, 'supabase/migrations')))
      .filter((name) => name.endsWith('.sql')).sort()) {
      if (name === recipientMigration) {
        recipientPredecessors = await recipientDefinitions();
        assert.equal(recipientPredecessors.length, 2);
      }
      try { await admin.query(await fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
      // The prefilter's output: what production ran before holder reads (20261211030000).
      if (name === recipientMigration) recipientSuccessors = await recipientDefinitions();
    }
    assert.ok(recipientPredecessors, 'the full chain must apply the recipient migration');
    await allowRawTestBindings(admin);

    const userId = uuid();
    const otherUser = uuid();
    await admin.query(`insert into auth.users(id,email,email_confirmed_at)
      values($1,'messages@example.invalid',now()),($2,'messages-other@example.invalid',now())`, [userId, otherUser]);
    const tokens = {};
    const bindingIds = {};
    const bindings = [
      ['claude', userId, ['context:read', 'context:write'], ['*']],
      ['codex', userId, ['context:read', 'context:write'], ['*']],
      ['reader', userId, ['context:read'], ['*']],
      ['bystander', userId, ['context:read', 'context:write'], ['*']],
      ['narrow', userId, ['context:read', 'context:write'], ['project:00000000-0000-4000-8000-000000000001']],
      ['stranger', otherUser, ['context:read', 'context:write'], ['*']],
    ];
    for (const [name, owner, scopes, contexts] of bindings) {
      tokens[name] = hash();
      bindingIds[name] = (await admin.query(`insert into public.whimwren_agent_bindings
        (user_id,vendor,agent_name,token_hash,scopes,context_keys)
        values($1,'synthetic',$2,$3,$4,$5) returning id`, [owner, name, tokens[name], scopes, contexts])).rows[0].id;
    }
    const anon = server.getPgClient();
    clients.push(anon);
    await anon.connect();
    await anon.query('set role anon');
    const workerCaller = server.getPgClient();
    clients.push(workerCaller);
    await workerCaller.connect();
    await setWorkerGatewayCaller(workerCaller);
    const invokeAgent = async (who, name, input) =>
      CI_SIGNATURES.includes(name + '(text,jsonb)')
        ? (await anon.query(`select public.${name}($1,$2) v`, [tokens[who],input])).rows[0].v
        : await workerGatewayRpc(workerCaller, name, tokens[who], input);
    let equivalentRecipientCalls = 0;
    const agent = async (who, name, input) => {
      if (!['whimwren_agent_inbox_v1','whimwren_agent_inbox_summary_v1'].includes(name)) {
        return invokeAgent(who, name, input);
      }
      // Use the real Gateway in every case. Run the prefilter's predecessor and
      // its successor, rolling back their definitions and read effects, before
      // the installed definition.
      const replay = async (definitions) => {
        let value, error;
        await workerCaller.query('begin');
        try {
          await workerCaller.query('reset role');
          for (const definition of definitions) await workerCaller.query(definition);
          await setWorkerGatewayCaller(workerCaller);
          value = await workerGatewayRpc(workerCaller, name, tokens[who], input);
        } catch (caught) { error = caught; }
        finally { await workerCaller.query('rollback'); }
        return { value, error };
      };
      const before = await replay(recipientPredecessors);
      const prefiltered = await replay(recipientSuccessors);
      let after, afterError;
      try { after = await invokeAgent(who, name, input); }
      catch (error) { afterError = error; }
      const errorValue = (error) => error ? { code: error.code, message: error.message } : null;
      assert.deepEqual(errorValue(prefiltered.error), errorValue(before.error), `${name}/${who}: same rejection`);
      const normalize = (value) => {
        if (!value || typeof value !== 'object') return value;
        const copy = structuredClone(value); delete copy.observed_at; return copy;
      };
      assert.deepEqual(normalize(prefiltered.value), normalize(before.value), `${name}/${who}: complete recipient response`);
      equivalentRecipientCalls++;
      // Holder reads (20261211030000) only add claim_id, marked_read and
      // left_unread(_reason) and change what is marked: everything else the
      // installed answer carries, owner_answers included, is what production
      // answered before it. Without claim_id the input selects the same messages.
      if (!(name === 'whimwren_agent_inbox_v1' && input.claim_id !== undefined)) {
        assert.deepEqual(errorValue(afterError), errorValue(prefiltered.error), `${name}/${who}: same rejection after holder reads`);
        const withoutHolderReads = (value) => {
          const copy = normalize(value);
          if (name !== 'whimwren_agent_inbox_v1' || !copy || copy.status !== 'ok') return copy;
          delete copy.claim_id; delete copy.left_unread; delete copy.left_unread_reason;
          copy.messages = copy.messages.map(({ marked_read, ...message }) => message);
          return copy;
        };
        assert.deepEqual(withoutHolderReads(after), withoutHolderReads(prefiltered.value),
          `${name}/${who}: holder reads keep the rest of the answer`);
      }
      if (afterError) throw afterError;
      return after;
    };
    const committed = (result) => { assert.equal(result.status, 'committed', JSON.stringify(result)); return result; };
    const ok = (result) => { assert.equal(result.status, 'ok', JSON.stringify(result)); return result; };
    const rejected = (result, code) => { assert.deepEqual([result.status, result.error_code], ['rejected', code], JSON.stringify(result)); return result; };
    const createTask = async (title) => committed(await agent('claude', 'whimwren_record_mutate', {
      operation: 'create', record_type: 'task', record_schema_version: 1, lifecycle_status: 'active',
      scope: 'global', idempotency_key: uuid(), authority: 'observed',
      confidence_reason: 'messages fixture', source_refs: [], source_unavailable_reason: 'fixture',
      mutation: { title, content: 'fixture', type_fields: { execution_bucket: 'next' }, relations: {} },
    })).target_refs[0].id;
    const claim = async (taskId, who, session, writeSet) => committed(await agent(who, 'whimwren_work_claim_v1',
      { scope: 'global', idempotency_key: uuid(), task_id: taskId, write_set: writeSet, holder_session_ref: session }));
    const send = (who, input) => agent(who, 'whimwren_agent_message_send_v1', { idempotency_key: uuid(), ...input });
    const inbox = (who, input = {}) => agent(who, 'whimwren_agent_inbox_v1', input);
    const summary = (who, input = {}) => agent(who, 'whimwren_agent_inbox_summary_v1', input);
    const receipts = async (messageId) => (await admin.query(
      `select operation,metadata from public.whimwren_audit_receipts where object_type='agent_message' and object_id=$1`,
      [messageId])).rows;

    // Nobody but the definer reaches the table or the helpers.
    await assert.rejects(() => anon.query('select * from whimwren_private.agent_messages_v1'), /permission denied/);
    await assert.rejects(() => anon.query('select whimwren_private.agent_message_profile_v1()'), /permission denied/);

    // --- Session A (claude) holds a claim; session B (same Binding) and Codex are blocked by it. ---
    const taskA = await createTask('holder task');
    const holder = (await claim(taskA, 'claude', 'session-a', ['apps/x/**'])).claim;
    const taskB = await createTask('blocked task');
    const conflict = await agent('codex', 'whimwren_work_claim_v1', { scope: 'global', idempotency_key: uuid(),
      task_id: taskB, write_set: ['apps/x/y.ts'], holder_session_ref: 'codex-1' });
    rejected(conflict, 'work_claim_conflict');
    assert.equal(conflict.conflicts[0].claim_id, holder.claim_id);

    // Codex writes to the claim the conflict named.
    const ask = committed(await send('codex', { to: { claim_id: holder.claim_id }, session_ref: 'codex-1',
      subject: 'Need apps/x/y.ts', body: 'Blocked on apps/x/y.ts for task B. Can you release or narrow apps/x/**?',
      refs: [`claim:${holder.claim_id}`, `TASK:${taskB}`], idempotency_key: 'codex-1:ask-x' }));
    const askId = ask.message.message_id;
    assert.equal(ask.replayed, false);
    assert.deepEqual([ask.message.kind, ask.message.thread_id, ask.message.to_claim_id, ask.message.to_binding_id,
      ask.message.to_session_ref, ask.message.from_binding_id, ask.message.from_session_ref, ask.message.context_key],
      ['request', askId, holder.claim_id, bindingIds.claude, 'session-a', bindingIds.codex, 'codex-1', 'global']);
    assert.deepEqual(ask.message.refs, [`claim:${holder.claim_id}`, `task:${taskB}`], 'refs are normalized and sorted');
    assert.equal(ask.message.body, undefined, 'the send answer does not echo the body');
    const sentReceipt = await receipts(askId);
    assert.equal(sentReceipt.length, 1);
    assert.equal(sentReceipt[0].operation, 'agent_message_send');
    assert.equal(sentReceipt[0].metadata.receipt_kind, 'AGENT_MESSAGE_SENT');
    assert.equal(JSON.stringify(sentReceipt[0].metadata).includes('Blocked on'), false, 'the receipt never holds the body');

    // Replay with the same key returns the original; a different body under it is refused.
    const replay = committed(await send('codex', { to: { claim_id: holder.claim_id }, session_ref: 'codex-1',
      subject: 'Need apps/x/y.ts', body: 'Blocked on apps/x/y.ts for task B. Can you release or narrow apps/x/**?',
      refs: [`task:${taskB}`, `claim:${holder.claim_id}`], idempotency_key: 'codex-1:ask-x' }));
    assert.deepEqual([replay.replayed, replay.message.message_id], [true, askId]);
    rejected(await send('codex', { to: { claim_id: holder.claim_id }, session_ref: 'codex-1', subject: 'Need apps/x/y.ts',
      body: 'changed', idempotency_key: 'codex-1:ask-x' }), 'agent_message_idempotency_mismatch');

    // The holder's session sees it in the summary and the inbox; another session of the same Binding does not.
    let s = ok(await summary('claude', { session_ref: 'session-a' }));
    assert.deepEqual([s.unread_count, s.open_request_count, s.awaiting_reply_count], [1, 1, 0]);
    assert.equal(s.latest_unread[0].message_id, askId);
    assert.equal(s.latest_unread[0].body, undefined, 'the summary carries no body');
    s = ok(await summary('claude', { session_ref: 'session-b' }));
    assert.deepEqual([s.unread_count, s.open_request_count], [0, 0]);
    s = ok(await summary('claude', {}));
    assert.equal(s.unread_count, 1, 'without a session the connection reads every session’s mail');
    s = ok(await summary('claude', { claim_id: holder.claim_id }));
    assert.equal(s.open_request_count, 1, 'a renewal sees messages to its claim');
    s = ok(await summary('codex', { session_ref: 'codex-1' }));
    assert.deepEqual([s.unread_count, s.awaiting_reply_count], [0, 1]);
    // Summary is volatile: PostgREST runs STABLE RPCs read-only, and resolve_binding locks FOR SHARE.
    assert.equal((await admin.query(`select provolatile from pg_proc where proname='whimwren_agent_inbox_summary_v1'`)).rows[0].provolatile, 'v');

    let box = ok(await inbox('claude', { session_ref: 'session-a', view: 'unread', mark_read: false }));
    assert.equal(box.returned, 1);
    assert.equal(box.messages[0].body, 'Blocked on apps/x/y.ts for task B. Can you release or narrow apps/x/**?');
    assert.equal(box.messages[0].direction, 'incoming');
    assert.equal(box.messages[0].read_at, null);
    box = ok(await inbox('claude', { session_ref: 'session-a', view: 'unread' }));
    assert.equal(box.messages[0].read_at, null, 'the answer shows the message as it was before this read');
    assert.equal(ok(await inbox('claude', { session_ref: 'session-a', view: 'unread' })).returned, 0, 'now read');
    assert.equal(ok(await inbox('claude', { session_ref: 'session-a' })).returned, 1, 'still open');
    assert.equal(ok(await inbox('codex', { session_ref: 'codex-1' })).returned, 0, 'the sender has no incoming mail');
    box = ok(await inbox('codex', { session_ref: 'codex-1', view: 'sent' }));
    assert.deepEqual([box.returned, box.messages[0].direction, box.messages[0].answered_at], [1, 'outgoing', null]);
    assert.equal(ok(await inbox('stranger', {})).returned, 0, "another user's connection sees nothing");

    // Only participants reply; the holder answers, which marks the request answered.
    rejected(await send('bystander', { reply_to: askId, subject: 're', body: 'x' }), 'agent_message_not_participant');
    rejected(await send('claude', { reply_to: askId, session_ref: 'session-b', subject: 're', body: 'x' }),
      'agent_message_not_participant');
    rejected(await send('stranger', { reply_to: askId, subject: 're', body: 'x' }), 'agent_message_not_found');
    const answer = committed(await send('claude', { reply_to: askId, session_ref: 'session-a',
      subject: 'Re: Need apps/x/y.ts', body: 'Narrowing to apps/x/a/** within 10 minutes.' }));
    assert.deepEqual([answer.message.kind, answer.message.thread_id, answer.message.reply_to, answer.message.to_binding_id,
      answer.message.to_session_ref, answer.message.to_claim_id], ['reply', askId, askId, bindingIds.codex, 'codex-1', null]);
    s = ok(await summary('codex', { session_ref: 'codex-1' }));
    assert.deepEqual([s.unread_count, s.awaiting_reply_count], [1, 0], 'the answer arrived and the request is answered');
    s = ok(await summary('claude', { session_ref: 'session-a' }));
    assert.equal(s.open_request_count, 0);

    // The asker answers the answer: it goes back to the holder's session, and closes the thread.
    const thread = ok(await inbox('codex', { session_ref: 'codex-1', thread_id: askId }));
    assert.deepEqual(thread.messages.map((m) => [m.message_id, m.direction]), [[askId, 'outgoing'], [answer.message.message_id, 'incoming']]);
    const done = committed(await send('codex', { reply_to: answer.message.message_id, session_ref: 'codex-1',
      subject: 'Thanks', body: 'Claimed apps/x/y.ts after your narrowing.', close_thread: true }));
    assert.deepEqual([done.message.to_claim_id, done.message.to_binding_id, done.message.to_session_ref],
      [null, bindingIds.claude, 'session-a']);
    assert.ok(done.message.closed_at);
    rejected(await send('claude', { reply_to: done.message.message_id, session_ref: 'session-a', subject: 'x', body: 'y' }),
      'agent_message_thread_closed');
    assert.equal(ok(await inbox('claude', { session_ref: 'session-a' })).returned, 0, 'a closed thread leaves the open view');
    assert.equal(ok(await inbox('claude', { session_ref: 'session-a', view: 'all' })).returned, 2);

    // A message to a claim follows the claim; once it ends, the message stays with the holder it was sent to.
    const later = committed(await send('codex', { to: { claim_id: holder.claim_id }, session_ref: 'codex-1',
      kind: 'info', subject: 'FYI', body: 'Merged task B.' }));
    committed(await agent('claude', 'whimwren_work_release_v1',
      { scope: 'global', claim_id: holder.claim_id, fence: holder.fence, outcome: 'completed' }));
    box = ok(await inbox('claude', { session_ref: 'session-a', view: 'unread' }));
    assert.deepEqual(box.messages.map((m) => m.message_id), [later.message.message_id]);
    rejected(await send('codex', { to: { claim_id: holder.claim_id }, subject: 'x', body: 'y' }), 'agent_message_claim_not_live');
    rejected(await send('codex', { to: { claim_id: uuid() }, subject: 'x', body: 'y' }), 'agent_message_claim_not_found');

    // BUG-20261007-004 (migration 20261211030000): only the recipient marks a message read. A claim
    // that names no holder session reaches every session of its Binding; when another session read
    // its inbox first, the message stopped being unread and the holder never saw it.
    const readAt = async (messageId) => (await admin.query(
      'select read_at from whimwren_private.agent_messages_v1 where message_id=$1', [messageId])).rows[0].read_at;
    const taskC = await createTask('holder without a session');
    const noSession = (await claim(taskC, 'claude', undefined, ['apps/z/**'])).claim;
    assert.equal(noSession.holder_session_ref, null);
    const toNoSession = committed(await send('codex', { to: { claim_id: noSession.claim_id }, session_ref: 'codex-1',
      subject: 'Need apps/z', body: 'Can you release apps/z/**?' })).message.message_id;
    for (const read of [{ session_ref: 'session-other' }, {}, { session_ref: 'session-other', view: 'unread' }]) {
      box = ok(await inbox('claude', read));
      // After another session read its inbox, the holder still finds the message unread.
      assert.ok(ok(await summary('claude', { claim_id: noSession.claim_id })).latest_unread
        .some((m) => m.message_id === toNoSession), `the holder still sees it unread after ${JSON.stringify(read)}`);
      assert.equal(await readAt(toNoSession), null, `a non-holder read leaves it unread: ${JSON.stringify(read)}`);
      const seen = box.messages.find((m) => m.message_id === toNoSession);
      assert.ok(seen, `another session still sees it: ${JSON.stringify(read)}`);
      assert.deepEqual([seen.direction, seen.marked_read, seen.read_at], ['incoming', false, null]);
      assert.equal(box.left_unread, 1, JSON.stringify(box));
      assert.match(box.left_unread_reason, /claim_id/);
    }
    // The holder's renewal (the Worker folds the summary for that claim in) and resume still show it.
    const renewedC = committed(await agent('claude', 'whimwren_work_renew_v1', { scope: 'global',
      claim_id: noSession.claim_id, fence: noSession.fence, lease_version: noSession.lease_version, progress_ref: 'sha-c-1' }));
    assert.equal(renewedC.claim.claim_id, noSession.claim_id);
    for (const input of [{ claim_id: noSession.claim_id }, { session_ref: 'session-holder' }]) {
      s = ok(await summary('claude', input));
      assert.ok(s.latest_unread.some((m) => m.message_id === toNoSession), `latest_unread for ${JSON.stringify(input)}`);
      assert.ok(s.unread_count >= 1 && s.open_request_count >= 1, JSON.stringify(s));
    }
    // The holder reads it by naming the claim; then it is read for everyone.
    await assert.rejects(() => inbox('claude', { claim_id: noSession.claim_id, thread_id: toNoSession }),
      /agent_message_claim_id_invalid/);
    await assert.rejects(() => inbox('claude', { claim_id: 'claim' }), /agent_message_claim_id_invalid/);
    box = ok(await inbox('claude', { session_ref: 'session-holder', claim_id: noSession.claim_id }));
    assert.equal(box.claim_id, noSession.claim_id);
    // What main's inbox and summary answer besides messages is still there (owner_answers since 20261009020000).
    assert.deepEqual(box.owner_answers, []);
    assert.deepEqual(ok(await inbox('claude', { thread_id: toNoSession })).owner_answers, []);
    assert.deepEqual(ok(await inbox('claude', { view: 'sent' })).owner_answers, []);
    s = ok(await summary('claude', { claim_id: noSession.claim_id }));
    assert.deepEqual([s.agent_messages_enabled, s.owner_answer_count, s.owner_answers], [true, 0, []]);
    assert.deepEqual(box.messages.map((m) => [m.message_id, m.marked_read]), [[toNoSession, true]]);
    assert.equal(box.left_unread, 0);
    assert.equal('left_unread_reason' in box, false);
    assert.ok(await readAt(toNoSession));
    s = ok(await summary('claude', { claim_id: noSession.claim_id }));
    assert.deepEqual([s.unread_count, s.open_request_count, s.latest_unread], [0, 1, []], 'read, not yet answered');

    // A claim with a holder session: a read without session_ref sees it but leaves it to that session;
    // another session does not see it; the holder's own session reads it.
    const taskD = await createTask('holder with a session');
    const withSession = (await claim(taskD, 'claude', 'session-d', ['apps/w/**'])).claim;
    const toSessionD = committed(await send('codex', { to: { claim_id: withSession.claim_id }, session_ref: 'codex-1',
      kind: 'info', subject: 'FYI apps/w', body: 'Rebased on apps/w.' })).message.message_id;
    box = ok(await inbox('claude', { view: 'unread' }));
    assert.equal(await readAt(toSessionD), null, 'a read without session_ref leaves it to the holder session');
    assert.deepEqual(box.messages.filter((m) => m.message_id === toSessionD).map((m) => m.marked_read), [false]);
    assert.equal(ok(await inbox('claude', { session_ref: 'session-e' })).messages
      .some((m) => m.message_id === toSessionD), false);
    s = ok(await summary('claude', { session_ref: 'session-d' }));
    assert.deepEqual(s.latest_unread.map((m) => m.message_id), [toSessionD], 'the holder resume still shows it');
    box = ok(await inbox('claude', { session_ref: 'session-d', view: 'unread' }));
    assert.deepEqual(box.messages.map((m) => [m.message_id, m.marked_read]), [[toSessionD, true]]);
    assert.ok(await readAt(toSessionD));
    // mark_read false marks nothing and reports nothing left behind.
    const toSessionD2 = committed(await send('codex', { to: { claim_id: withSession.claim_id }, session_ref: 'codex-1',
      kind: 'info', subject: 'FYI 2', body: 'Again.' })).message.message_id;
    box = ok(await inbox('claude', { session_ref: 'session-d', view: 'unread', mark_read: false }));
    assert.deepEqual([box.messages.map((m) => [m.message_id, m.marked_read]), box.left_unread], [[[toSessionD2, false]], 0]);
    assert.equal(await readAt(toSessionD2), null);
    // A message to the whole connection is still read by whichever of its sessions reads it.
    const toConnection = committed(await send('codex', { to: { binding_id: bindingIds.claude }, session_ref: 'codex-1',
      kind: 'info', subject: 'To all of you', body: 'Main is green again.' })).message.message_id;
    box = ok(await inbox('claude', { session_ref: 'session-other', view: 'unread' }));
    assert.deepEqual(box.messages.filter((m) => m.message_id === toConnection).map((m) => m.marked_read), [true]);
    assert.ok(await readAt(toConnection));
    committed(await agent('claude', 'whimwren_work_release_v1',
      { scope: 'global', claim_id: noSession.claim_id, fence: noSession.fence, outcome: 'completed' }));
    committed(await agent('claude', 'whimwren_work_release_v1',
      { scope: 'global', claim_id: withSession.claim_id, fence: withSession.fence, outcome: 'completed' }));
    // A message to a claim that has ended and named no holder session (the PR-end release notice,
    // 20261118212900) went to the whole holder Binding: any of its sessions reads it, so it does not
    // stay unread in every resume for its 14 days.
    await admin.query(`select whimwren_private.work_claim_pr_end_notify_v1(b,c,'example/repo#1','merged',null)
      from public.whimwren_agent_bindings b, whimwren_private.work_claims_v1 c where b.id=$1 and c.claim_id=$2`,
      [bindingIds.codex, noSession.claim_id]);
    const endNotice = (await admin.query(`select message_id,to_session_ref from whimwren_private.agent_messages_v1
      where to_claim_id=$1 and idempotency_key=$2`, [noSession.claim_id, `pr-end-release:${noSession.claim_id}`])).rows[0];
    assert.equal(endNotice.to_session_ref, null);
    box = ok(await inbox('claude', { session_ref: 'session-other', view: 'unread' }));
    assert.deepEqual(box.messages.filter((m) => m.message_id === endNotice.message_id).map((m) => m.marked_read), [true],
      'another session of the Binding reads the ended claim’s notice');
    assert.ok(await readAt(endNotice.message_id));
    assert.equal(ok(await summary('claude', { session_ref: 'session-other' })).unread_count, 0);

    // To a connection (and session) directly; not to yourself; not to another user's or a blind connection.
    const direct = committed(await send('claude', { to: { binding_id: bindingIds.codex, session_ref: 'codex-2' },
      session_ref: 'session-b', kind: 'info', subject: 'Heads-up', body: 'Touching apps/y next.' }));
    // A read without session_ref sees a message to one session but leaves it unread for that session.
    box = ok(await inbox('codex', { view: 'unread' }));
    assert.deepEqual(box.messages.map((m) => [m.message_id, m.marked_read]), [[direct.message.message_id, false]]);
    assert.equal(box.left_unread, 1);
    assert.equal(ok(await summary('codex', { session_ref: 'codex-2' })).unread_count, 1);
    assert.equal(ok(await summary('codex', { session_ref: 'codex-1' })).unread_count, 0);
    assert.equal(direct.message.kind, 'info');
    rejected(await send('claude', { to: { binding_id: bindingIds.claude, session_ref: 'session-b' }, session_ref: 'session-b',
      subject: 'x', body: 'y' }), 'agent_message_to_self');
    rejected(await send('claude', { to: { binding_id: bindingIds.stranger }, subject: 'x', body: 'y' }),
      'agent_message_recipient_not_found');
    rejected(await send('claude', { to: { binding_id: bindingIds.narrow }, subject: 'x', body: 'y' }),
      'agent_message_recipient_cannot_read');

    // A read-only connection cannot send; a malformed request is an error, not a stored message.
    await assert.rejects(() => send('reader', { to: { binding_id: bindingIds.claude }, subject: 'x', body: 'y' }), /binding_not_authorized/);
    for (const [input, code] of [
      [{ subject: 'x', body: 'y' }, 'agent_message_target_invalid'],
      [{ to: 'claim', subject: 'x', body: 'y' }, 'agent_message_target_invalid'],
      [{ to: { binding_id: bindingIds.codex, extra: 1 }, subject: 'x', body: 'y' }, 'agent_message_target_invalid'],
      [{ to: { binding_id: bindingIds.codex }, reply_to: askId, subject: 'x', body: 'y' }, 'agent_message_target_invalid'],
      [{ to: { claim_id: uuid(), binding_id: bindingIds.codex }, subject: 'x', body: 'y' }, 'agent_message_target_invalid'],
      [{ to: { claim_id: uuid(), session_ref: 's' }, subject: 'x', body: 'y' }, 'agent_message_target_invalid'],
      [{ to: { binding_id: 'not-a-uuid' }, subject: 'x', body: 'y' }, 'agent_message_target_invalid'],
      [{ to: { binding_id: bindingIds.codex }, kind: 'reply', subject: 'x', body: 'y' }, 'agent_message_kind_invalid'],
      [{ to: { binding_id: bindingIds.codex }, subject: '', body: 'y' }, 'agent_message_subject_invalid'],
      [{ to: { binding_id: bindingIds.codex }, subject: 'x', body: 'y'.repeat(4001) }, 'agent_message_body_invalid'],
      [{ to: { binding_id: bindingIds.codex }, subject: 'x', body: 'y', refs: ['no-colon'] }, 'agent_message_refs_invalid'],
      [{ to: { binding_id: bindingIds.codex }, subject: 'x', body: 'y', close_thread: true }, 'agent_message_close_thread_invalid'],
      [{ to: { binding_id: bindingIds.codex }, subject: 'x', body: 'y', idempotency_key: 'short' }, 'agent_message_idempotency_key_invalid'],
    ]) {
      await assert.rejects(() => send('claude', input), new RegExp(code), JSON.stringify(input).slice(0, 120));
    }
    await assert.rejects(() => inbox('claude', { view: 'everything' }), /agent_message_view_invalid/);
    await assert.rejects(() => inbox('claude', { limit: 0 }), /agent_message_limit_invalid/);
    await assert.rejects(() => inbox('claude', { limit: '5; drop' }), /agent_message_limit_invalid/);

    // Expired messages leave the views and are removed on the next send; their receipts stay.
    await admin.query(`update whimwren_private.agent_messages_v1 set created_at=now()-interval '15 days',
      expires_at=now()-interval '1 day' where message_id=$1`, [direct.message.message_id]);
    assert.equal(ok(await summary('codex', { session_ref: 'codex-2' })).unread_count, 0);
    committed(await send('codex', { to: { binding_id: bindingIds.claude }, subject: 'tick', body: 'tock', kind: 'info' }));
    assert.equal((await admin.query('select count(*)::int n from whimwren_private.agent_messages_v1 where message_id=$1',
      [direct.message.message_id])).rows[0].n, 0);
    assert.equal((await receipts(direct.message.message_id)).length, 1);

    // At most 120 sends per connection per hour.
    await admin.query(`insert into whimwren_private.agent_messages_v1(user_id,context_key,thread_id,kind,sender_binding_id,
        to_binding_id,subject,body,idempotency_key,request_hash,created_at,expires_at)
      select $1,'global',extensions.gen_random_uuid(),'info',$2,$3,'bulk','bulk','bulk-key-'||g,repeat('0',64),
        now()-interval '30 minutes',now()+interval '1 day' from generate_series(1,120) g`,
      [userId, bindingIds.codex, bindingIds.claude]);
    const limited = rejected(await send('codex', { to: { binding_id: bindingIds.claude }, subject: 'x', body: 'y' }),
      'agent_message_rate_limited');
    assert.equal(limited.limit, 'sends_per_binding_per_hour');
    assert.ok(limited.retry_after > 0 && limited.retry_after <= 3600, JSON.stringify(limited));
    committed(await send('claude', { to: { binding_id: bindingIds.codex }, subject: 'x', body: 'y', kind: 'info' }));
    // The real formal migration is installed by the full chain and replays
    // unchanged after the original business/concurrency/negative matrix.
    const closeoutMigration = await findGatewayCloseoutMigration(root);
    const closeoutBefore = await snapshotCallerCatalog(admin);
    await replayGatewayCloseout(admin, await fs.readFile(path.join(root, 'supabase/migrations', closeoutMigration), 'utf8'));
    assert.deepEqual(await snapshotCallerCatalog(admin), closeoutBefore, 'formal closeout replay preserves definitions and caller ACLs');
    await assertGatewayCloseoutBoundary(admin);

    // The safe prefilter must retain current-holder and expired-claim fallback
    // semantics, including null sessions, under a generic Gateway plan.
    const moved = (await claim(await createTask('recipient migration transferred holder'),
      'codex','claim-before',['recipient-migration/**'])).claim;
    const transferred = committed(await send('claude',{to:{claim_id:moved.claim_id},
      session_ref:'recipient-sender',kind:'info',subject:'isolated handover',body:'synthetic fixture'}))
      .message.message_id;
    await workerCaller.query('set plan_cache_mode=force_generic_plan');
    const contains = async (who, session) => ok(await inbox(who,{view:'all',
      ...(session === null ? {} : {session_ref:session}),mark_read:false}))
      .messages.some((message) => message.message_id === transferred);
    assert.equal(await contains('codex','claim-before'), true);
    await admin.query(`update whimwren_private.work_claims_v1 set holder_binding_id=$2,
      holder_session_ref='claim-after' where claim_id=$1`,[moved.claim_id,bindingIds.bystander]);
    assert.equal(await contains('codex','claim-before'), false);
    assert.equal(await contains('bystander','claim-after'), true);
    assert.equal(await contains('bystander','other-session'), false);
    await admin.query('update whimwren_private.work_claims_v1 set holder_session_ref=null where claim_id=$1',[moved.claim_id]);
    assert.equal(await contains('bystander','other-session'), true);
    await admin.query(`update whimwren_private.work_claims_v1 set issued_at=clock_timestamp()-interval '1 minute',
      expires_at=clock_timestamp()-interval '1 second' where claim_id=$1`,[moved.claim_id]);
    assert.equal(await contains('codex','claim-before'), true);
    assert.equal(await contains('codex','claim-after'), false);
    assert.equal(await contains('codex',null), true);
    assert.equal(await contains('bystander',null), false);
    await workerCaller.query('reset plan_cache_mode');
    assert.ok(equivalentRecipientCalls >= 30, 'existing business and transferred/expired/null-session calls compared');

  } finally {
    for (const client of clients.reverse()) await client.end().catch(() => {});
    await stopCluster(server);
    const resolved = path.resolve(directory);
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('whimwren-agent-messages-'));
    await removeTestDirectory(resolved).catch(() => {});
  }
});
