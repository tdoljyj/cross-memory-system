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
import { allowTestIssuerCredentials } from './issuer-credentials-fixture.mjs';
import { setWorkerGatewayCaller, findGatewayCloseoutMigration, assertGatewayCloseoutBoundary } from './worker-gateway-caller-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString("hex");

// Record lookup by primary key (20261223201000): the definition before that
// migration is kept as a pg_temp copy, so old and new answers can be compared.
const PK_LOOKUP_MIGRATION = "20261223201000";
const definition = async (admin, name) => {
  const rows = (await admin.query(`select pg_get_functiondef(p.oid) body from pg_proc p
    join pg_namespace n on n.oid=p.pronamespace where n.nspname='whimwren_private' and p.proname=$1`, [name])).rows;
  assert.equal(rows.length, 1, name);
  return rows[0].body;
};
const createOldCopy = async (admin, name, body) => {
  const head = `FUNCTION whimwren_private.${name}(`;
  assert.ok(body.includes(head), name);
  await admin.query(body.replace(head, () => `FUNCTION pg_temp.${name}_old(`));
};
// Rows of the record table read by one call: sequential tuples plus index fetches.
async function recordRowsRead(admin, sql, params) {
  const counter = async () => Number((await admin.query(`select coalesce(seq_tup_read,0)+coalesce(idx_tup_fetch,0) n
    from pg_stat_xact_user_tables where relid='public.whimwren_memories'::regclass`)).rows[0].n);
  await admin.query("begin");
  try {
    const before = await counter();
    await admin.query(sql, params);
    return (await counter()) - before;
  } finally { await admin.query("rollback"); }
}
// Unrelated tasks of the same user, numbered from..to, then fresh statistics.
async function seedFillerTasks(admin, userId, from, to) {
  await admin.query(`insert into public.whimwren_memories(user_id,title,content,scope,record_type,status,
    record_schema_version,lifecycle_status,canonical_scope,type_fields,relations,source_refs,authority,confidence_reason)
    select $1,'filler '||g,'fixture','global','task','active',1,'active','global','{"execution_bucket":"next"}','{}','{}',
      'observed','Synthetic fixture' from generate_series($2::int,$3::int) g`, [userId, from, to]);
  await admin.query("analyze public.whimwren_memories");
}


test("task depends_on accepts only readable tasks of the same user", { timeout: 300000 }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "clued-task-dependency-"));
  const server = newCluster({
    databaseDir: directory,
    user: "postgres",
    password: hash(),
    persistent: false,
    initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {},
    onError(message) { process.stderr.write(`${message}\n`); },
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
    let oldGuard;
    for (const name of (await fs.readdir(path.join(root, "supabase/migrations"))).filter((name) => name.endsWith(".sql")).sort()) {
      if (!oldGuard && name >= PK_LOOKUP_MIGRATION) oldGuard = await definition(admin, "task_dependency_error_v1");
      await admin.query(await fs.readFile(path.join(root, "supabase/migrations", name), "utf8"));
    }
    oldGuard ??= await definition(admin, "task_dependency_error_v1");
    // The complete migration chain must include the formal G6 closeout.
    await findGatewayCloseoutMigration(root);
    await assertGatewayCloseoutBoundary(admin);
    await allowRawTestBindings(admin);

    const userId = uuid();
    const otherUserId = uuid();
    const allToken = hash();
    const projectToken = hash();
    const otherToken = hash();
    const projectId = uuid();
    const projectScope = `project:${projectId}`;
    await admin.query(`insert into auth.users(id,email,email_confirmed_at)
      values($1,'dependency@example.invalid',now()),($2,'other@example.invalid',now())`, [userId, otherUserId]);
    await admin.query(`insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key,
      certainty_status,confirmed_at,lifecycle_status) values($1,$2,'Dependency','dependency',$3,'confirmed',now(),'active')`,
    [projectId, userId, projectScope]);
    await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','All scopes',$2,array['context:read','context:write'],array['*']),
            ($1,'synthetic','Project only',$3,array['context:read','context:write'],array[$5]),
            ($4,'synthetic','Other user',$6,array['context:read','context:write'],array['*'])`,
    [userId, allToken, projectToken, otherUserId, projectScope, otherToken]);
    const gateway = server.getPgClient();
    clients.push(gateway);
    await gateway.connect();
    await setWorkerGatewayCaller(gateway);
    const rpc = async (token, input) =>
      (await gateway.query("select public.whimwren_record_mutate($1,$2) value", [token, input])).rows[0].value;
    const create = (token, scope, recordType, typeFields, relations = {}) => rpc(token, {
      operation: "create", record_type: recordType, record_schema_version: 1, lifecycle_status: "active", scope,
      idempotency_key: uuid(), authority: "observed", confidence_reason: "dependency guard fixture",
      source_refs: [], source_unavailable_reason: "fixture",
      mutation: { title: `${recordType} fixture`, content: "fixture", type_fields: typeFields, relations },
    });
    const update = (token, scope, id, baseVersion, mutation, extra = {}) => rpc(token, {
      operation: "update", record_type: "task", record_schema_version: 1, lifecycle_status: "active", scope, id,
      base_version: baseVersion, idempotency_key: uuid(), authority: "observed",
      confidence_reason: "dependency guard fixture", mutation, ...extra,
    });
    const committed = (result) => {
      assert.equal(result.status, "committed", JSON.stringify(result));
      return result.target_refs[0].id;
    };
    const rejected = (result) => {
      assert.equal(result.status, "rejected", JSON.stringify(result));
      assert.equal(result.error_code, "invalid_dependency_target");
    };
    const task = { execution_bucket: "next" };

    const globalTask = committed(await create(allToken, "global", "task", task));
    const projectTask = committed(await create(allToken, projectScope, "task", task));
    const decision = committed(await create(allToken, "global", "decision", { rationale: "fixture" }));
    const otherUserTask = committed(await create(otherToken, "global", "task", task));

    // Targets the currentness vector cannot resolve to a readable task.
    for (const dependsOn of [[decision], [uuid()], [otherUserTask], ["not-a-uuid"], [42], { [globalTask]: true }]) {
      rejected(await create(allToken, "global", "task", task, { depends_on: dependsOn }));
    }
    // A binding cannot depend on a task in a scope it cannot read.
    rejected(await create(projectToken, projectScope, "task", task, { depends_on: [globalTask] }));

    // Same-scope and readable cross-scope task targets are accepted, in any case.
    const dependent = committed(await create(allToken, projectScope, "task", task,
      { depends_on: [globalTask.toUpperCase(), projectTask] }));
    committed(await create(projectToken, projectScope, "task", task, { depends_on: [projectTask] }));
    // Decisions keep their own relations and are not checked.
    committed(await create(allToken, "global", "decision", { rationale: "fixture" }, { depends_on: [decision] }));

    // Updates that change depends_on are checked, including a self-dependency.
    rejected(await update(allToken, projectScope, dependent, 1, { relations: { depends_on: [dependent] } }));
    rejected(await update(allToken, projectScope, dependent, 1, { relations: { depends_on: [decision] } }));
    committed(await update(allToken, projectScope, dependent, 1, { relations: { depends_on: [projectTask] } }));
    committed(await update(allToken, projectScope, dependent, 2, { relations: { depends_on: null } }));

    // A record that already holds a bad dependency can still be edited and
    // closed while the write leaves depends_on alone.
    const legacy = committed(await create(allToken, "global", "task", task));
    await admin.query(`update public.whimwren_memories set relations=jsonb_build_object('depends_on',jsonb_build_array($2::text))
      where id=$1`, [legacy, decision]);
    committed(await update(allToken, "global", legacy, 1, { content: "edited", relations: { related: [decision] } }));
    committed(await rpc(allToken, {
      operation: "close", record_type: "task", record_schema_version: 1, lifecycle_status: "completed", scope: "global",
      id: legacy, base_version: 2, idempotency_key: uuid(), authority: "observed", confidence_reason: "fixture",
      mutation: { closure_summary: "done" },
    }));

    // --- restore and reclassify_scope check the resulting depends_on too, even
    // when the request leaves it alone (20261226030000). ---
    const human = server.getPgClient();
    clients.push(human);
    await human.connect();
    await human.query("set role authenticated");
    await human.query("select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)",
      [userId, JSON.stringify({ sub: userId, role: "authenticated", session_id: "dependency-guard",
        amr: [{ method: "password", timestamp: Math.floor(Date.now() / 1000) }] })]);
    const account = async (input) => (await human.query("select public.whimwren_user_record_mutate($1,$2) value",
      [JSON.stringify(input), crypto.createHash("sha256").update(JSON.stringify(input)).digest("hex")])).rows[0].value;
    const connection = (input) => rpc(allToken, input);
    const row = async (id) => (await admin.query(`select canonical_scope,lifecycle_status,version::int,receipt_id,relations
      from public.whimwren_memories where id=$1`, [id])).rows[0];
    const change = async (send, operation, id, extra = {}) => {
      const current = await row(id);
      return send({ operation, id, base_version: current.version, record_type: "task", record_schema_version: 1,
        lifecycle_status: operation === "close" ? "completed" : "active", scope: current.canonical_scope,
        idempotency_key: uuid(), authority: "user_explicit", user_confirmed: true,
        confidence_reason: "dependency guard fixture", ...extra });
    };
    const close = async (id) => committed(await change(connection, "close", id, { mutation: { closure_summary: "done" } }));
    const restore = async (send, id, mutation = {}) => change(send, "restore", id,
      { reopen_reason: "fixture restore", terminal_receipt_id: (await row(id)).receipt_id, mutation });
    const move = (send, id, scope, mutation = {}) => change(send, "reclassify_scope", id,
      { scope, reclassification_reason: "fixture", mutation });
    const plant = async (dependsOn, scope = "global") => {
      const id = committed(await create(allToken, scope, "task", task));
      await admin.query("update public.whimwren_memories set relations=jsonb_build_object('depends_on',$2::jsonb) where id=$1",
        [id, JSON.stringify(dependsOn)]);
      return id;
    };
    const refusedUnchanged = async (id, operation) => {
      const before = await row(id);
      rejected(await operation());
      assert.deepEqual(await row(id), before);
    };

    await t.test("1 connection restore of a task holding a bad dependency is rejected", async () => {
      const id = await plant([decision]);
      await close(id);
      await refusedUnchanged(id, () => restore(connection, id));
      assert.equal((await row(id)).lifecycle_status, "completed");
    });
    await t.test("2 connection reclassify_scope of a task holding a bad dependency is rejected", async () => {
      const id = await plant([decision]);
      await refusedUnchanged(id, () => move(connection, id, projectScope));
    });
    await t.test("3a account restore of a task holding a bad dependency is rejected", async () => {
      const id = await plant([decision]);
      await close(id);
      await refusedUnchanged(id, () => restore(account, id));
    });
    await t.test("3b account reclassify_scope of a task holding a bad dependency is rejected", async () => {
      const id = await plant([decision]);
      await refusedUnchanged(id, () => move(account, id, projectScope));
    });
    await t.test("4 the read-only inventory lists every bad dependency of active tasks", async () => {
      const sql = await fs.readFile(path.join(root, "supabase/preflight/task_dependency_target_inventory.sql"), "utf8");
      const notArray = await plant({ [globalTask]: true });
      const notString = await plant([42]);
      const missing = await plant([otherUserTask]);
      const self = await plant([]);
      await admin.query("update public.whimwren_memories set relations=jsonb_build_object('depends_on',jsonb_build_array($1::text)) where id=$1::uuid",
        [self]);
      const notTask = await plant([globalTask, decision]);
      const good = await plant([globalTask.toUpperCase()]);
      // A task from before the record contract has no schema version; the write guard accepts it as a target.
      const legacyTask = (await admin.query(`insert into public.whimwren_memories(user_id,title,content,scope,record_type,status)
        values($1,'legacy','legacy','global','task','active') returning id`, [userId])).rows[0].id;
      const legacyGood = await plant([legacyTask]);
      committed(await move(account, legacyGood, projectScope));
      const closed = await plant([decision]);
      await close(closed);
      const rows = (await admin.query(sql)).rows;
      const ids = [notArray, notString, missing, self, notTask, good, legacyGood, closed];
      const found = Object.fromEntries(rows.filter((r) => ids.includes(r.task_id))
        .map((r) => [r.task_id, [r.entry, r.problem, r.proposed_fix]]));
      assert.equal(rows.filter((r) => ids.includes(r.task_id)).length, 5);
      assert.deepEqual(found, {
        [notArray]: [{ [globalTask]: true }, "not_array", "rewrite_as_uuid_array_or_remove"],
        [notString]: [42, "not_a_uuid_string", "remove_from_depends_on"],
        [missing]: [otherUserTask, "target_not_found", "remove_from_depends_on"],
        [self]: [self, "self_dependency", "remove_from_depends_on"],
        [notTask]: [decision, "not_a_task", "move_to_relations_related"],
      });
    });
    await t.test("5 a terminal task is an accepted target on create, restore and reclassify_scope", async () => {
      const target = committed(await create(allToken, "global", "task", task));
      await close(target);
      const id = committed(await create(allToken, "global", "task", task, { depends_on: [target] }));
      await close(id);
      committed(await restore(connection, id));
      committed(await move(connection, id, projectScope));
    });
    await t.test("6 account create and update refuse a bad dependency", async () => {
      rejected(await account({ operation: "create", record_type: "task", record_schema_version: 1,
        lifecycle_status: "active", scope: "global", idempotency_key: uuid(), authority: "user_explicit",
        user_confirmed: true, confidence_reason: "fixture", source_refs: [], source_unavailable_reason: "fixture",
        mutation: { title: "account task", content: "fixture", type_fields: task, relations: { depends_on: [decision] } } }));
      const id = committed(await create(allToken, "global", "task", task));
      await refusedUnchanged(id, () => change(account, "update", id, { mutation: { relations: { depends_on: [decision] } } }));
    });
    await t.test("8 account restore may repair the dependency in the same request", async () => {
      const id = await plant([decision]);
      await close(id);
      committed(await restore(account, id, { relations: { depends_on: null } }));
      assert.equal((await row(id)).lifecycle_status, "active");
      assert.ok(!("depends_on" in (await row(id)).relations));
    });
    await t.test("9 mutually dependent tasks move one by one", async () => {
      const first = committed(await create(allToken, "global", "task", task));
      const second = committed(await create(allToken, "global", "task", task, { depends_on: [first] }));
      committed(await change(connection, "update", first, { mutation: { relations: { depends_on: [second] } } }));
      committed(await move(connection, first, projectScope));
      committed(await move(connection, second, projectScope));
      assert.deepEqual([(await row(first)).relations.depends_on, (await row(second)).relations.depends_on], [[second], [first]]);
    });
    await t.test("10 a Project only connection cannot restore a task whose target it cannot read", async () => {
      const id = committed(await create(allToken, projectScope, "task", task, { depends_on: [globalTask] }));
      await close(id);
      await refusedUnchanged(id, () => restore((input) => rpc(projectToken, input), id));
    });

    // --- The guard reads targets by primary key: same answers, and the rows
    // read do not grow with the size of the record table. ---
    await createOldCopy(admin, "task_dependency_error_v1", oldGuard);
    const bindingId = async (agent) => (await admin.query(
      "select id from public.whimwren_agent_bindings where user_id=$1 and agent_name=$2", [userId, agent])).rows[0].id;
    const allBinding = await bindingId("All scopes");
    const projectBinding = await bindingId("Project only");
    const grantedBinding = (await admin.query(`insert into public.whimwren_agent_bindings
      (user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'OAuth','Granted',$2,array['context:read'],array['global']) returning id`, [userId, hash()])).rows[0].id;
    const issuerHash = hash();
    await allowTestIssuerCredentials(admin);
    await admin.query(`insert into whimwren_private.authorization_issuers_v12(token_hash,resource,name)
      values($1,'https://mcp.example.invalid/mcp','Dependency issuer')`, [issuerHash]);
    const requestId = (await admin.query(`insert into whimwren_private.authorization_requests_v12
      (owner_id,issuer_hash,request_digest,client_id,client_name,redirect_uri,resource,requested_scopes,eligible,status)
      values($1,$2,$3,'dependency-client','Dependency client','https://client.example.invalid/callback',
      'https://mcp.example.invalid/mcp',array['context:read'],'[]'::jsonb,'approved') returning id`,
      [userId, issuerHash, hash()])).rows[0].id;
    await admin.query(`insert into whimwren_private.authorizations_v12
      (binding_id,request_id,owner_id,client_id,client_name,resource,expires_at)
      values($1,$2,$3,'dependency-client','Dependency client','https://mcp.example.invalid/mcp',now()+interval '1 hour')`,
      [grantedBinding, requestId, userId]);
    await admin.query(`insert into whimwren_private.authorization_entries_v12(binding_id,resource_kind,resource_id,environment,actions)
      values($1,'scope','global','canonical',array['read'])`, [grantedBinding]);
    const answer = async (fn, binding, dependsOn) => (await admin.query(`select ${fn}($1,$2,$3,$4) value`,
      [userId, binding, uuid(), { depends_on: dependsOn }])).rows[0].value;
    const same = async (label, binding, dependsOn, expected) => {
      const now = await answer("whimwren_private.task_dependency_error_v1", binding, dependsOn);
      assert.equal(now, await answer("pg_temp.task_dependency_error_v1_old", binding, dependsOn), label);
      assert.equal(now, expected, label);
    };
    const bad = "invalid_dependency_target";
    await same("lower case", allBinding, [globalTask], null);
    await same("upper case", allBinding, [globalTask.toUpperCase()], null);
    await same("not a uuid", allBinding, ["not-a-uuid"], bad);
    await same("unknown id", allBinding, [uuid()], bad);
    await same("another user", allBinding, [otherUserTask], bad);
    await same("unreadable scope", projectBinding, [globalTask], bad);
    await same("not a task", allBinding, [decision], bad);
    await same("no binding", null, [globalTask.toUpperCase()], null);
    await same("granted", grantedBinding, [globalTask], null);
    await admin.query("update whimwren_private.authorizations_v12 set revoked_at=clock_timestamp() where binding_id=$1",
      [grantedBinding]);
    await same("revoked", grantedBinding, [globalTask], bad);

    // Targets are created after each seeding: the lookup stops at the first match,
    // so a target stored ahead of the unrelated rows would hide the scan.
    const readsAfterSeeding = async (from, to) => {
      await seedFillerTasks(admin, userId, from, to);
      const targets = [];
      for (let index = 0; index < 20; index++) targets.push(committed(await create(allToken, projectScope, "task", task)));
      await admin.query("analyze public.whimwren_memories");
      const call = "select whimwren_private.task_dependency_error_v1($1,$2,$3,$4) value";
      const params = [userId, allBinding, uuid(), { depends_on: targets }];
      assert.equal((await admin.query(call, params)).rows[0].value, null);
      return recordRowsRead(admin, call, params);
    };
    const small = await readsAfterSeeding(1, 500);
    const large = await readsAfterSeeding(501, 5000);
    assert.ok(large <= small + 100, `task_dependency_error_v1 record rows read: ${small} at 500 tasks, ${large} at 5000`);
  } finally {
    for (const client of clients.reverse()) await client.end().catch(() => {});
    await stopCluster(server);
  }
});
