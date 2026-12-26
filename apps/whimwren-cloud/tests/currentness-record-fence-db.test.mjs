import { stopCluster, EPHEMERAL_POSTGRES_FLAGS, EPHEMERAL_INITDB_FLAGS, startCluster } from './cluster-cleanup.mjs';
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { newCluster } from "./pg-cluster-fixture.mjs";
import { allowRawTestBindings } from './raw-binding-grants-fixture.mjs';
import { setWorkerGatewayCaller, findGatewayCloseoutMigration, assertGatewayCloseoutBoundary } from './worker-gateway-caller-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString("hex");


test("T-CUR-35/67 successor: Event fence, materialization, hidden equivalence, and atomic recovery", { timeout: 180000 }, async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "whimwren-currentness-"));
  const server = newCluster({
    databaseDir: directory, user: "postgres", password: hash(), 
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); },
  });
  const clients = [];
  try {
    await startCluster(server);
    const admin = server.getPgClient();
    clients.push(admin);
    await admin.connect();
    await admin.query(`create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls; create role authenticator nologin noinherit;
      create schema auth; create schema extensions; create extension pgcrypto with schema extensions;
      create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,banned_until timestamptz,deleted_at timestamptz);
      create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
      grant usage on schema auth,extensions to anon,authenticated,service_role;
      grant execute on function auth.uid(),auth.jwt() to anon,authenticated,service_role;`);
    for (const name of (await fs.readdir(path.join(root, "supabase/migrations"))).filter((name) => name.endsWith(".sql")).sort()) {
      try { await admin.query(await fs.readFile(path.join(root, "supabase/migrations", name), "utf8")); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    // The complete migration chain must include the formal G6 closeout.
    await findGatewayCloseoutMigration(root);
    await assertGatewayCloseoutBoundary(admin);
    await allowRawTestBindings(admin);

    const userId = uuid();
    const tokenHash = hash();
    await admin.query("insert into auth.users(id,email,email_confirmed_at) values($1,'currentness@example.invalid',now())", [userId]);
    await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','Currentness database test',$2,array['context:read','context:write','audit:read'],array['global'])`, [userId, tokenHash]);
    const gateway = server.getPgClient();
    clients.push(gateway);
    await gateway.connect();
    await setWorkerGatewayCaller(gateway);
    const rpc = async (name, input) => (await gateway.query(`select public.${name}($1,$2) value`, [tokenHash, input])).rows[0].value;
    const list = () => rpc("whimwren_record_list", { level: "global", record_type: "decision" });
    const user = server.getPgClient();
    clients.push(user);
    await user.connect();
    await user.query("set role authenticated");
    await user.query("select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)",
      [userId, JSON.stringify({ sub: userId, role: "authenticated" })]);
    const userList = async () => (await user.query("select public.whimwren_user_record_list($1) value", [{ level: "global", record_type: "decision" }])).rows[0].value;

    const d1 = await rpc("whimwren_record_mutate", {
      operation: "create", record_type: "decision", record_schema_version: 1,
      lifecycle_status: "active", scope: "global", idempotency_key: uuid(),
      authority: "user_explicit", user_confirmed: true, confidence_reason: "Currentness fixture",
      source_refs: [], source_unavailable_reason: null,
      mutation: { title: "Old decision", content: "old decision marker", type_fields: { rationale: "fixture" }, relations: {} },
    });
    assert.equal(d1.status, "committed");
    const beforeBinding = await list();
    const beforeUser = await userList();
    assert.equal(beforeBinding.records.length, 1);
    assert.deepEqual(beforeBinding.records, beforeUser.records);
    assert.equal(beforeBinding.records[0].record_currentness, "CURRENT");

    const restored = await rpc("whimwren_mcp_restore", { context_key: "global", response_view: "structured" });
    const checkpoint = await rpc("whimwren_mcp_commit_checkpoint", {
      context_key: "global", session_token: restored.session_token,
      base_version: restored.version, snapshot: { decision: "Old decision" },
      summary: "Old decision checkpoint", next_action: "Use old decision",
      idempotency_key: uuid(),
      coverage: { mode: "explicit", contexts: ["global"], tracks: ["currentness"], event_ids: [] },
    });
    assert.equal(checkpoint.status, "committed");
    const appendSession = await rpc("whimwren_mcp_restore", {
      context_key: "global", response_view: "structured",
    });
    // Decision-class Events are rejected by the public adapter; seed a pre-guard row.
    const event = (await admin.query("select whimwren_private.whimwren_mcp_append_event_unguarded($1,$2) value", [tokenHash, {
      context_key: "global", session_token: appendSession.session_token, base_version: appendSession.version,
      event_type: "decision", payload: { marker: "new decision carrier" }, idempotency_key: uuid(),
    }])).rows[0].value;
    assert.equal(event.status, "appended");
    const carrier = (await admin.query("select carrier_state,visibility from whimwren_private.event_truth_carriers where event_id=$1", [event.event_id])).rows[0];
    assert.deepEqual(carrier, { carrier_state: "ACTIVE_UNSTRUCTURED", visibility: "work_log" });
    assert.deepEqual((await list()).records, []);
    assert.deepEqual((await userList()).records, []);
    const unstructuredSearch = await rpc("whimwren_mcp_search_context", {
      context_key: "global", session_token: appendSession.session_token,
      query: "new decision carrier",
    });
    assert.equal(unstructuredSearch.results[0].kind, "event");
    assert.equal(unstructuredSearch.results[0].structured_action_usable, false);
    // A routine Record edit can move updated_at past the Event. It must not
    // release the fence without the Event's materialization or transition CAS.
    const ordinaryEdit = await rpc("whimwren_record_mutate", {
      operation: "update", id: beforeBinding.records[0].id,
      record_type: "decision", record_schema_version: 1,
      lifecycle_status: "active", scope: "global", base_version: 1,
      idempotency_key: uuid(), authority: "user_explicit", user_confirmed: true,
      confidence_reason: "Currentness fixture",
      mutation: { title: "Old decision edited", content: "old decision marker edited" },
    });
    assert.equal(ordinaryEdit.status, "committed");
    await admin.query(`update public.whimwren_memories set updated_at=(
      select occurred_at+interval '1 second' from public.whimwren_context_events where id=$2
    ) where id=$1`, [beforeBinding.records[0].id, event.event_id]);
    assert.deepEqual((await list()).records, [], "ordinary edit cannot release an active Event fence");
    assert.deepEqual((await userList()).records, []);
    const latestCarrier = (await admin.query(`select event_id from whimwren_private.event_truth_carriers
      where user_id=$1 and carrier_state='ACTIVE_UNSTRUCTURED' and visibility='work_log'
      order by event_id desc limit 1`, [userId])).rows[0].event_id;
    await admin.query(`update whimwren_private.event_truth_carriers
      set carrier_state='ACTIVE_TYPED' where event_id=$1`, [latestCarrier]);
    assert.deepEqual((await list()).records, [], "a typed active Event fences the same old Record");
    const afterAppendResume = await rpc("whimwren_mcp_restore", {
      context_key: "global", response_view: "structured",
    });
    assert.equal(afterAppendResume.currentness_evaluation.authoritative, false);
    assert.deepEqual(afterAppendResume.snapshot, {});
    assert.equal(afterAppendResume.next_action, "RECONCILIATION_REQUIRED");
    assert.equal(afterAppendResume.effective_next_action, null);
    const history = await rpc("whimwren_record_list", { level: "global", record_type: "decision", include_history: true });
    assert.equal(history.records.length, 1);
    assert.equal(history.records[0].record_currentness, "SHADOWED_BY_ACTIVE_EVENT");
    assert.equal(history.records[0].authoritative, false);
    const search = await rpc("whimwren_mcp_search_context", {
      context_key: "global", session_token: afterAppendResume.session_token, query: "new decision carrier",
    });
    assert.equal(search.results.length, 1);
    assert.equal(search.results[0].kind, "event");
    assert.equal(search.results[0].source_semantics, "canonical_material_event");

    const sourceId = beforeBinding.records[0].id;
    const supersede = await rpc("whimwren_decision_supersede", {
      idempotency_key: uuid(), source_decisions: [{ id: sourceId, base_version: 2 }],
      supersede_reason: "New event materialized to a successor", user_confirmed: true,
      replacement: {
        scope: "global", title: "Current decision", content: "current decision marker",
        record_schema_version: 1, type_fields: { rationale: "New carrier" },
        relations: { supersedes: [sourceId], materializes_event: { id: event.event_id, version: event.version } },
        authority: "user_explicit", source_refs: [], source_unavailable_reason: null,
        confidence_reason: "Currentness fixture",
      },
    });
    assert.equal(supersede.status, "committed");
    assert.equal((await admin.query("select carrier_state from whimwren_private.event_truth_carriers where event_id=$1", [event.event_id])).rows[0].carrier_state,
      "MATERIALIZED_TO_RECORD");
    const current = await list();
    assert.equal(current.records.length, 1);
    assert.equal(current.records[0].title, "Current decision");
    assert.equal(current.records[0].record_currentness, "CURRENT");
    assert.deepEqual(current.records, (await userList()).records);
    const postMaterialSearch = await rpc("whimwren_mcp_search_context", {
      context_key: "global", session_token: afterAppendResume.session_token, query: "new decision carrier",
    });
    // The materialized Event is gone; term matching may surface the successor Record itself.
    assert.deepEqual(postMaterialSearch.results.filter((row) => row.kind !== "record"), []);
    assert.deepEqual(postMaterialSearch.results.map((row) => [row.title, row.authoritative]), [["Current decision", true]]);

    // T-CUR-67 successor: a hidden carrier has no low-permission observable effect.
    const beforeHidden = await list();
    const beforeHiddenPage = await rpc("whimwren_record_list", {
      level: "global", record_type: "decision", limit: 1,
    });
    const beforeHiddenSearch = await rpc("whimwren_mcp_search_context", {
      context_key: "global", session_token: afterAppendResume.session_token,
      query: "decision", limit: 1,
    });
    const vectorSql = `select whimwren_private.currentness_vector(s.user_id,s.context_key,s.binding_id) vector
      from public.whimwren_continuity_sessions s
      where s.token_hash=encode(extensions.digest($1,'sha256'),'hex')`;
    const beforeHiddenVector = (await admin.query(vectorSql, [afterAppendResume.session_token])).rows[0].vector;
    await admin.query(`insert into public.whimwren_context_events
      (user_id,context_key,session_id,binding_id,version,event_type,payload,audit_visibility)
      select $1,'global',e.session_id,e.binding_id,e.version+1,'decision',
        '{"marker":"hidden decision"}'::jsonb,'audit_only'
      from public.whimwren_context_events e where e.id=$2`, [userId, event.event_id]);
    const afterHidden = await list();
    assert.deepEqual(afterHidden, beforeHidden);
    assert.deepEqual(await rpc("whimwren_record_list", {
      level: "global", record_type: "decision", limit: 1,
    }), beforeHiddenPage);
    assert.deepEqual((await userList()).records, beforeHidden.records);
    assert.deepEqual(await rpc("whimwren_mcp_search_context", {
      context_key: "global", session_token: afterAppendResume.session_token,
      query: "decision", limit: 1,
    }), beforeHiddenSearch);
    assert.deepEqual((await admin.query(vectorSql, [afterAppendResume.session_token])).rows[0].vector,
      beforeHiddenVector);
    const hiddenSearch = await rpc("whimwren_mcp_search_context", {
      context_key: "global", session_token: afterAppendResume.session_token, query: "hidden decision",
    });
    assert.deepEqual(hiddenSearch.results, []);

    const failedMaterialization = await rpc("whimwren_record_mutate", {
      operation: "create", record_type: "decision", record_schema_version: 1,
      lifecycle_status: "active", scope: "global", idempotency_key: uuid(),
      authority: "user_explicit", user_confirmed: true, confidence_reason: "Currentness fixture",
      source_refs: [], source_unavailable_reason: null,
      mutation: { title: "Invalid duplicate", content: "duplicate materialization", type_fields: { rationale: "fixture" },
        relations: { materializes_event: { id: event.event_id, version: event.version } } },
    });
    assert.equal(failedMaterialization.status, "rejected");
    assert.deepEqual((await list()).records, current.records);
    assert.equal((await admin.query("select carrier_state from whimwren_private.event_truth_carriers where event_id=$1", [event.event_id])).rows[0].carrier_state,
      "MATERIALIZED_TO_RECORD");
    await assert.rejects(admin.query(`update public.whimwren_memories
      set receipt_id=null,relations=jsonb_build_object('materializes_event',jsonb_build_object('id',$1::text,'version',$2::bigint))
      where id=$3`, [String(event.event_id), event.version, sourceId]), /materialization_receipt_required/);

    // A separate reader sees the complete pre-commit view until the Event and
    // its fence become visible together at commit.
    await admin.query("begin");
    try {
      await admin.query(`insert into public.whimwren_context_events
        (user_id,context_key,session_id,binding_id,version,event_type,payload,audit_visibility)
        select $1,'global',e.session_id,e.binding_id,e.version+2,'decision',
          '{"marker":"atomic decision"}'::jsonb,'work_log'
        from public.whimwren_context_events e where e.id=$2`, [userId, event.event_id]);
      assert.deepEqual((await list()).records, current.records);
      await admin.query("commit");
    } catch (error) {
      await admin.query("rollback");
      throw error;
    }
    assert.deepEqual((await list()).records, []);
    assert.deepEqual((await userList()).records, []);

    // T-CUR-59: an extension only enters current truth after a protected
    // consumer registers its impact, authorization scope, and read surface.
    const typedUser = uuid();
    const typedToken = hash();
    await admin.query("insert into auth.users(id,email,email_confirmed_at) values($1,'typed-currentness@example.invalid',now())", [typedUser]);
    await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','Typed currentness test',$2,array['context:read','context:write'],array['global'])`, [typedUser, typedToken]);
    const typedRpc = async (name, input) => (await gateway.query(`select public.${name}($1,$2) value`, [typedToken, input])).rows[0].value;
    assert.equal((await typedRpc("whimwren_record_mutate", {
      operation: "create", record_type: "decision", record_schema_version: 1,
      lifecycle_status: "active", scope: "global", idempotency_key: uuid(),
      authority: "user_explicit", user_confirmed: true, confidence_reason: "Typed fixture",
      source_refs: [], source_unavailable_reason: null,
      mutation: { title: "Typed baseline", content: "typed baseline", type_fields: { rationale: "fixture" }, relations: {} },
    })).status, "committed");
    const typedList = async () => (await typedRpc("whimwren_record_list", {
      level: "global", record_type: "decision",
    })).records;
    const appendTyped = async (marker, version) => (await admin.query(`insert into public.whimwren_context_events
      (user_id,context_key,event_scope,event_schema_version,version,event_type,payload,audit_visibility)
      values ($1,'global','global',1,$3,'extension:currentness:decision',$2,'work_log') returning id`,
      [typedUser, { marker }, version])).rows[0].id;
    const unregistered = await appendTyped("unregistered extension", 1);
    assert.equal((await admin.query("select count(*)::integer count from whimwren_private.event_truth_carriers where event_id=$1", [unregistered])).rows[0].count, 0);
    assert.equal((await typedList()).length, 1);
    await admin.query(`insert into whimwren_private.typed_event_currentness_registry
      (event_type,impact_dimensions,typed_consumer,registry_version)
      values ('extension:currentness:decision',array['decision'],'currentness-test',1)`);
    const registered = await appendTyped("registered extension", 2);
    assert.equal((await admin.query("select carrier_state,source_kind from whimwren_private.event_truth_carriers where event_id=$1", [registered])).rows[0].carrier_state,
      "ACTIVE_TYPED");
    assert.deepEqual(await typedList(), []);
    const typedSession = await typedRpc("whimwren_mcp_restore", {
      context_key: "global", response_view: "structured",
    });
    const typedSearch = await typedRpc("whimwren_mcp_search_context", {
      context_key: "global", session_token: typedSession.session_token,
      query: "registered extension",
    });
    assert.equal(typedSearch.results.length, 1);
    assert.equal(typedSearch.results[0].kind, "event");
    assert.equal(typedSearch.results[0].structured_action_usable, true);

    // A post-cutover direct Event written through an authorized legacy
    // project alias must fence the canonical project Record and remain a
    // current Event source on the canonical search path.
    const aliasUser = uuid();
    const aliasToken = hash();
    const projectId = uuid();
    const projectScope = `project:${projectId}`;
    await admin.query("insert into auth.users(id,email,email_confirmed_at) values($1,'alias-currentness@example.invalid',now())", [aliasUser]);
    await admin.query(`insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key,
      certainty_status,confirmed_at) values($1,$2,'Alpha','alpha',$3,'confirmed',now())`,
      [projectId, aliasUser, projectScope]);
    await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','Alias currentness test',$2,
        array['context:read','context:write'],array['project:alpha',$3])`,
      [aliasUser, aliasToken, projectScope]);
    const aliasRpc = async (name, input) => (await gateway.query(`select public.${name}($1,$2) value`,
      [aliasToken, input])).rows[0].value;
    const aliasRecord = await aliasRpc("whimwren_record_mutate", {
      operation: "create", record_type: "decision", record_schema_version: 1,
      lifecycle_status: "active", scope: projectScope, idempotency_key: uuid(),
      authority: "user_explicit", user_confirmed: true, confidence_reason: "Alias fixture",
      source_refs: [], source_unavailable_reason: null,
      mutation: { title: "Project D1", content: "old project decision",
        type_fields: { rationale: "Alias fixture" }, relations: {} },
    });
    assert.equal(aliasRecord.status, "committed", JSON.stringify(aliasRecord));
    const projectList = () => aliasRpc("whimwren_record_list", {
      level: "project", project_id: projectId, record_type: "decision",
    });
    assert.equal((await projectList()).records.length, 1);
    const aliasSession = await aliasRpc("whimwren_mcp_restore", {
      context_key: "project:alpha", response_view: "structured",
    });
    const aliasEvent = (await admin.query("select whimwren_private.whimwren_mcp_append_event_unguarded($1,$2) value", [aliasToken, {
      context_key: "project:alpha", session_token: aliasSession.session_token,
      base_version: aliasSession.version, event_type: "decision",
      payload: { marker: "alias E2 current" }, idempotency_key: uuid(),
    }])).rows[0].value;
    assert.equal(aliasEvent.status, "appended");
    assert.equal((await admin.query(`select canonical_scope from whimwren_private.event_truth_carriers
      where event_id=$1`, [aliasEvent.event_id])).rows[0].canonical_scope, projectScope);
    assert.deepEqual((await projectList()).records, []);
    const canonicalSession = await aliasRpc("whimwren_mcp_restore", {
      context_key: projectScope, response_view: "structured",
    });
    const aliasSearch = await aliasRpc("whimwren_mcp_search_context", {
      context_key: projectScope, session_token: canonicalSession.session_token,
      query: "alias E2 current",
    });
    assert.equal(aliasSearch.results.length, 1);
    assert.equal(aliasSearch.results[0].kind, "event");
    await assert.rejects(admin.query(`insert into public.whimwren_context_events
      (user_id,context_key,session_id,binding_id,version,event_type,payload,audit_visibility)
      select $1,'project:missing',e.session_id,e.binding_id,e.version+1,'decision',
        '{"marker":"unresolved alias"}'::jsonb,'work_log'
      from public.whimwren_context_events e where e.id=$2`,
    [aliasUser, aliasEvent.event_id]), /material_event_project_scope_unresolved/);
  } finally {
    for (const client of clients.reverse()) await client.end().catch(() => {});
    await stopCluster(server);
  }
});

// Task e712defa: a Project with more Tasks than one page holds is read whole through page.next_cursor, and
// page.total_count says when the caller has all of it.
test("record list pages by keyset after authorization and currentness, and reports the total", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "whimwren-record-page-"));
  const server = newCluster({
    databaseDir: directory, user: "postgres", password: hash(),
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); },
  });
  const clients = [];
  try {
    await startCluster(server);
    const admin = server.getPgClient();
    clients.push(admin);
    await admin.connect();
    await admin.query(`create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls; create role authenticator nologin noinherit;
      create schema auth; create schema extensions; create extension pgcrypto with schema extensions;
      create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,banned_until timestamptz,deleted_at timestamptz);
      create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
      grant usage on schema auth,extensions to anon,authenticated,service_role;
      grant execute on function auth.uid(),auth.jwt() to anon,authenticated,service_role;`);
    for (const name of (await fs.readdir(path.join(root, "supabase/migrations"))).filter((name) => name.endsWith(".sql")).sort()) {
      try { await admin.query(await fs.readFile(path.join(root, "supabase/migrations", name), "utf8")); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    await allowRawTestBindings(admin);

    const userId = uuid();
    const projectA = uuid();
    const projectB = uuid();
    const scopeA = `project:${projectA}`;
    const scopeB = `project:${projectB}`;
    const ownerToken = hash();
    const readerToken = hash();
    await admin.query("insert into auth.users(id,email,email_confirmed_at) values($1,'record-page@example.invalid',now())", [userId]);
    await admin.query(`insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key,certainty_status,confirmed_at)
      values($1,$3,'Page A','page a',$4,'confirmed',now()),($2,$3,'Page B','page b',$5,'confirmed',now())`,
      [projectA, projectB, userId, scopeA, scopeB]);
    await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','Record page writer',$2,array['context:read','context:write'],array['global',$4,$5]),
            ($1,'synthetic','Record page reader of A',$3,array['context:read'],array[$4])`,
      [userId, ownerToken, readerToken, scopeA, scopeB]);
    const gateway = server.getPgClient();
    clients.push(gateway);
    await gateway.connect();
    await setWorkerGatewayCaller(gateway);
    const rpcAs = (token) => async (name, input) =>
      (await gateway.query(`select public.${name}($1,$2) value`, [token, input])).rows[0].value;
    const owner = rpcAs(ownerToken);
    const reader = rpcAs(readerToken);
    const user = server.getPgClient();
    clients.push(user);
    await user.connect();
    await user.query("set role authenticated");
    await user.query("select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)",
      [userId, JSON.stringify({ sub: userId, role: "authenticated" })]);
    const userList = async (input) => (await user.query("select public.whimwren_user_record_list($1) value", [input])).rows[0].value;

    const createTask = async (scope, title) => {
      const created = await owner("whimwren_record_mutate", {
        operation: "create", record_type: "task", record_schema_version: 1,
        lifecycle_status: "active", scope, idempotency_key: uuid(),
        authority: "user_explicit", user_confirmed: true, confidence_reason: "Record page fixture",
        source_refs: [], source_unavailable_reason: null,
        mutation: { title, content: title, type_fields: { execution_bucket: "later" }, relations: {} },
      });
      assert.equal(created.status, "committed", JSON.stringify(created));
      return created.supplemental.record.id;
    };
    const closeTask = async (scope, id, lifecycle) => {
      const closed = await owner("whimwren_record_mutate", {
        operation: "close", id, record_type: "task", record_schema_version: 1,
        lifecycle_status: lifecycle, scope, base_version: 1, idempotency_key: uuid(),
        authority: "user_explicit", user_confirmed: true, confidence_reason: "Record page fixture",
        mutation: { closed_reason: "Record page fixture" },
      });
      assert.equal(closed.status, "committed", JSON.stringify(closed));
    };
    // 450 Tasks in Project A, a third in each lifecycle status; three more in Project B.
    const byStatus = { active: new Set(), completed: new Set(), cancelled: new Set() };
    const statuses = Object.keys(byStatus);
    for (let index = 0; index < 450; index += 1) {
      const lifecycle = statuses[index % 3];
      const id = await createTask(scopeA, `A task ${index}`);
      if (lifecycle !== "active") await closeTask(scopeA, id, lifecycle);
      byStatus[lifecycle].add(id);
    }
    const idsB = [];
    for (let index = 0; index < 3; index += 1) idsB.push(await createTask(scopeB, `B task ${index}`));
    // Equal sort keys must not lose or repeat a row at a page edge: put the rows of both Projects on three
    // priorities and five update times, so every page boundary falls inside a run decided by id alone.
    await admin.query("set session_replication_role=replica");
    await admin.query(`update public.whimwren_memories set priority=(hashtext(id::text)&1023)%3,
      updated_at=timestamptz '2026-01-01 00:00:00+00'+make_interval(secs=>((hashtext(id::text)>>10)&1023)%5)
      where user_id=$1 and record_type='task'`, [userId]);
    await admin.query("set session_replication_role=origin");
    const expectedOrder = async (projectId, lifecycles) => (await admin.query(`select id from public.whimwren_memories
      where user_id=$1 and project_id=$2 and record_type='task' and lifecycle_status=any($3)
      order by priority desc,updated_at desc,id`, [userId, projectId, lifecycles])).rows.map((row) => row.id);

    const readAll = async (rpc, input) => {
      const pages = [];
      let cursor;
      do {
        const page = await rpc("whimwren_record_list", cursor ? { ...input, cursor } : input);
        assert.equal(page.status, "ok");
        assert.ok(page.page, `whimwren_record_list returns page: ${JSON.stringify(Object.keys(page))}`);
        pages.push(page);
        cursor = page.page.next_cursor;
        assert.ok(pages.length <= 10, "paging ends");
      } while (cursor !== null);
      return pages;
    };
    const historyA = { level: "project", project_id: projectA, record_type: "task", include_history: true, limit: 200 };

    // Every page in turn: their union is the whole Project, each row once, in the list's own order.
    const pages = await readAll(owner, historyA);
    assert.deepEqual(pages.map((page) => page.records.length), [200, 200, 50]);
    assert.deepEqual(pages.map((page) => page.page.total_count), [450, 450, 450]);
    const allIds = pages.flatMap((page) => page.records.map((record) => record.id));
    assert.equal(new Set(allIds).size, 450);
    assert.deepEqual(allIds, await expectedOrder(projectA, statuses));
    assert.equal(typeof pages[0].page.next_cursor, "string");
    // The page size is not part of the filter: the same cursor continues with another limit.
    const smaller = await owner("whimwren_record_list", { ...historyA, limit: 7, cursor: pages[0].page.next_cursor });
    assert.deepEqual(smaller.records.map((record) => record.id), allIds.slice(200, 207));
    assert.equal(smaller.page.total_count, 450);
    // The logged-in owner route reads the same core.
    const firstUserPage = await userList(historyA);
    assert.deepEqual(firstUserPage.page, pages[0].page);
    assert.deepEqual((await userList({ ...historyA, cursor: firstUserPage.page.next_cursor })).records.map((record) => record.id),
      allIds.slice(200, 400));

    // The status filter narrows rows and total alike.
    for (const [lifecycles, limit] of [[["active"], 200], [["completed", "cancelled"], 200], [["cancelled"], 64]]) {
      const filtered = await readAll(owner, { ...historyA, lifecycle_status: lifecycles, limit });
      const ids = filtered.flatMap((page) => page.records.map((record) => record.id));
      assert.deepEqual(ids, await expectedOrder(projectA, lifecycles));
      assert.ok(ids.every((id) => lifecycles.some((lifecycle) => byStatus[lifecycle].has(id))));
      assert.ok(filtered.every((page) => page.page.total_count === lifecycles.length * 150));
    }
    // Without include_history only current rows count, as before; the default page size is unchanged.
    const current = await readAll(reader, { level: "project", project_id: projectA, record_type: "task" });
    assert.deepEqual(current.map((page) => [page.records.length, page.page.total_count]), [[100, 150], [50, 150]]);
    assert.deepEqual(current.flatMap((page) => page.records.map((record) => record.id)), await expectedOrder(projectA, ["active"]));
    assert.ok(current.every((page) => page.records.every((record) => record.authoritative === true)));
    for (const invalid of [[], ["done"], "active", [1]]) {
      await assert.rejects(owner("whimwren_record_list", { ...historyA, lifecycle_status: invalid }), /invalid_lifecycle_status/);
    }
    // Closed records are history. Asking the current view for them is refused, never answered with an empty list.
    const currentA = { level: "project", project_id: projectA, record_type: "task" };
    for (const closed of [["completed"], ["cancelled"], ["active", "completed"]]) {
      await assert.rejects(owner("whimwren_record_list", { ...currentA, lifecycle_status: closed }), /lifecycle_status_requires_history/);
      await assert.rejects(userList({ ...currentA, lifecycle_status: closed }), /lifecycle_status_requires_history/);
    }
    assert.equal((await owner("whimwren_record_list", { ...currentA, lifecycle_status: ["active"] })).page.total_count, 150);
    // Notes are not fenced, so their current view has no history to ask for.
    assert.deepEqual((await owner("whimwren_record_list", { level: "project", project_id: projectA, record_type: "note",
      lifecycle_status: ["completed"] })).page, { next_cursor: null, total_count: 0 });
    // A null cursor or lifecycle_status is the same as none: a caller may pass the last page's next_cursor on.
    assert.deepEqual(await owner("whimwren_record_list", { ...historyA, cursor: null, lifecycle_status: null }), pages[0]);
    assert.equal((await owner("whimwren_record_list", { level: "project", project_id: projectA, record_type: "log",
      cursor: null, lifecycle_status: null })).status, "ok");

    // A cursor carries a position and the filter it was issued for, never a scope. The Binding below may
    // read Project A only.
    const decode = (cursor) => JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    const encode = (value) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
    const pageB = await owner("whimwren_record_list", { level: "project", project_id: projectB, record_type: "task", include_history: true, limit: 1 });
    assert.equal(pageB.page.total_count, 3);
    assert.equal(typeof pageB.page.next_cursor, "string");
    await assert.rejects(reader("whimwren_record_list", { level: "project", project_id: projectB, record_type: "task",
      include_history: true, limit: 1, cursor: pageB.page.next_cursor }), /binding|scope|context|authoriz|permission/i);
    await assert.rejects(reader("whimwren_record_list", { ...historyA, cursor: pageB.page.next_cursor }), /cursor_filter_mismatch/);
    // Project A's own filter digest with a position copied from Project B, and with one before every row:
    // the rows that come back are Project A's and nothing else.
    const cursorA = decode(pages[0].page.next_cursor);
    const cursorB = decode(pageB.page.next_cursor);
    const projectIds = new Set(allIds);
    for (const forged of [{ ...cursorB, f: cursorA.f }, { ...cursorA, p: 32767, u: "9999-12-31T00:00:00+00:00", i: idsB[0] }]) {
      const pagesForged = await readAll(reader, { ...historyA, cursor: encode(forged) });
      const ids = pagesForged.flatMap((page) => page.records.map((record) => record.id));
      assert.ok(ids.length > 0);
      assert.ok(ids.every((id) => projectIds.has(id)), "a forged position returns Project A rows only");
      assert.ok(pagesForged.every((page) => page.page.total_count === 450));
    }
    for (const broken of ["", "not-a-cursor", encode({ ...cursorA, i: "x" }), encode({ f: cursorA.f }), encode([1])]) {
      await assert.rejects(reader("whimwren_record_list", { ...historyA, cursor: broken }), /invalid_cursor/);
    }
    await assert.rejects(reader("whimwren_record_list", { ...historyA, cursor: 5 }), /invalid_cursor/);

    // A cursor is refused once any filter differs from the one it was issued for.
    const issued = pages[0].page.next_cursor;
    for (const changed of [
      { ...historyA, lifecycle_status: ["active"] },
      { ...historyA, lifecycle_status: statuses },
      { ...historyA, include_history: false },
      { ...historyA, record_type: "decision" },
      { ...historyA, project_id: projectB },
      { level: "global", record_type: "task", include_history: true },
    ]) {
      await assert.rejects(owner("whimwren_record_list", { ...changed, cursor: issued }), /cursor_filter_mismatch/, JSON.stringify(changed));
    }
    const activeCursor = (await owner("whimwren_record_list", { ...historyA, lifecycle_status: ["active"], limit: 10 })).page.next_cursor;
    await assert.rejects(owner("whimwren_record_list", { ...historyA, limit: 10, cursor: activeCursor }), /cursor_filter_mismatch/);

    // The work log is not paged by this cursor and has no lifecycle status.
    await assert.rejects(owner("whimwren_record_list", { level: "project", project_id: projectA, record_type: "log", cursor: issued }),
      /cursor_unsupported_for_type/);
    await assert.rejects(owner("whimwren_record_list", { level: "project", project_id: projectA, record_type: "log", lifecycle_status: ["active"] }),
      /lifecycle_status_unsupported_for_type/);
    assert.equal((await owner("whimwren_record_list", { level: "project", project_id: projectA, record_type: "log" })).status, "ok");
  } finally {
    for (const client of clients.reverse()) await client.end().catch(() => {});
    await stopCluster(server);
  }
});
