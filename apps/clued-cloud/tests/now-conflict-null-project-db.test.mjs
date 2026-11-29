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

// BUG-20261002-001: the NOW_CONFLICT check of a project task must not resolve
// the effective project of Global tasks, whose project_id is null.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString("hex");

test("ordinary now-task placement and strict changes share the effective scope", { timeout: 180000 }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "clued-now-conflict-"));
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
    for (const name of (await fs.readdir(path.join(root, "supabase/migrations"))).filter((name) => name.endsWith(".sql")).sort()) {
      await admin.query(await fs.readFile(path.join(root, "supabase/migrations", name), "utf8"));
    }
    // The complete migration chain must include the formal G6 closeout.
    await findGatewayCloseoutMigration(root);
    await assertGatewayCloseoutBoundary(admin);
    await allowRawTestBindings(admin);

    const userId = uuid();
    const token = hash();
    const projectId = uuid();
    const otherProjectId = uuid();
    const redirectedProjectId = uuid();
    const projectScope = `project:${projectId}`;
    const otherScope = `project:${otherProjectId}`;
    const redirectedScope = `project:${redirectedProjectId}`;
    await admin.query(`insert into auth.users(id,email,email_confirmed_at) values($1,'now@example.invalid',now())`, [userId]);
    await admin.query(`insert into public.clued_projects(id,user_id,name,normalized_name,context_key,
      certainty_status,confirmed_at,lifecycle_status)
      values($1,$3,'Now A','now a',$2,'confirmed',now(),'active'),($4,$3,'Now B','now b',$5,'confirmed',now(),'active'),
        ($6,$3,'Now Redirect','now redirect',$7,'confirmed',now(),'active')`,
    [projectId, projectScope, userId, otherProjectId, otherScope, redirectedProjectId, redirectedScope]);
    await admin.query('update public.clued_projects set merged_into_project_id=$1 where id=$2', [projectId, redirectedProjectId]);
    await admin.query(`insert into public.clued_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','All scopes',$2,array['context:read','context:write'],array['*'])`, [userId, token]);
    const connectGateway = async () => {
      const gateway = server.getPgClient();
      clients.push(gateway);
      await gateway.connect();
      await setWorkerGatewayCaller(gateway);
      return gateway;
    };
    const gateway = await connectGateway();
    const rpc = async (input, connection = gateway) =>
      (await connection.query("select public.clued_record_mutate($1,$2) value", [token, input])).rows[0].value;
    const newTask = (scope, bucket) => ({
      operation: "create", record_type: "task", record_schema_version: 1, lifecycle_status: "active", scope,
      id: uuid(), idempotency_key: uuid(), authority: "observed", confidence_reason: "now conflict fixture",
      source_refs: [], source_unavailable_reason: "fixture",
      mutation: { title: "fixture task", content: "fixture",
        type_fields: bucket === undefined ? {} : { execution_bucket: bucket }, relations: {} },
    });
    const changeTask = (operation, scope, id, baseVersion, fields) => rpc({
      operation, record_type: "task", record_schema_version: 1, lifecycle_status: "active", scope, id,
      base_version: baseVersion, idempotency_key: uuid(), authority: "observed", confidence_reason: "now conflict fixture",
      mutation: {}, ...fields,
    });
    const update = (scope, id, baseVersion, bucket) =>
      changeTask("update", scope, id, baseVersion, { mutation: { type_fields: { execution_bucket: bucket } } });
    const close = (scope, id, baseVersion) =>
      changeTask("close", scope, id, baseVersion, { lifecycle_status: "completed", mutation: { closure_summary: "done" } });
    const committed = (result) => {
      assert.equal(result.status, "committed", JSON.stringify(result));
      return result.target_refs[0].id;
    };
    const nowConflict = (result) => {
      assert.equal(result.status, "rejected", JSON.stringify(result));
      assert.equal(result.error_code, "NOW_CONFLICT");
    };
    const record = async (id) => (await admin.query(`select id, canonical_scope, lifecycle_status, version,
        type_fields->>'execution_bucket' as bucket, receipt_id
      from public.clued_memories where id=$1`, [id])).rows[0];
    const activeNow = async (scope) => (await admin.query(`select id from public.clued_memories
      where user_id=$1 and canonical_scope=$2 and record_type='task' and lifecycle_status='active'
        and type_fields->>'execution_bucket'='now'`, [userId, scope])).rows.map(({ id }) => id);
    const counts = async () => (await admin.query(`select
      (select count(*)::int from public.clued_memories where user_id=$1) as records,
      (select count(*)::int from public.clued_context_events where user_id=$1 and canonical_event_type='record_created') as events,
      (select count(*)::int from public.clued_audit_receipts where user_id=$1 and operation_family='record_mutation') as receipts`,
    [userId])).rows[0];
    const assertPlacement = async (input, result, bucket, reason) => {
      assert.equal(committed(result), input.id);
      assert.equal(result.applied_execution_bucket, bucket);
      assert.equal(result.placement_reason, reason);
      assert.deepEqual(await record(input.id), {
        id: input.id, canonical_scope: input.scope, lifecycle_status: "active", version: "1", bucket, receipt_id: result.receipt_id,
      });
      const { content_hash_matches } = (await admin.query(`select content_hash=clued_private.m1_record_content_hash(
        record_type,canonical_scope,lifecycle_status,title,content,type_fields,relations,source_refs,
        source_unavailable_reason,authority,observed_at,closed_at,confidence,confidence_reason
      ) as content_hash_matches from public.clued_memories where id=$1`, [input.id])).rows[0];
      assert.equal(content_hash_matches, true);
      const events = (await admin.query(`select id::text, canonical_event_type, target_refs
        from public.clued_context_events where receipt_id=$1`, [result.receipt_id])).rows;
      assert.equal(result.event_ids.length, 1);
      assert.deepEqual(events, [{ id: result.event_ids[0], canonical_event_type: "record_created", target_refs: result.target_refs }]);
      const receipts = (await admin.query(`select id, status, canonical_result,
          response_hash=clued_private.m1_sha256(canonical_result) as response_hash_matches
        from public.clued_audit_receipts
        where user_id=$1 and operation_family='record_mutation' and idempotency_key=$2`, [userId, input.idempotency_key])).rows;
      assert.equal(receipts.length, 1);
      assert.equal(receipts[0].id, result.receipt_id);
      assert.equal(receipts[0].status, "committed");
      assert.equal(receipts[0].canonical_result.applied_execution_bucket, bucket);
      assert.equal(receipts[0].canonical_result.placement_reason, reason);
      assert.equal(receipts[0].response_hash_matches, true);
    };

    const globalNow = committed(await rpc(newTask("global", "now")));
    const projectNow = committed(await rpc(newTask(projectScope, "now")));
    const otherNow = committed(await rpc(newTask(otherScope, "now")));

    await t.test("Global and project scopes keep independent now slots and strict update, restore and reclassification", async () => {
      assert.deepEqual(await activeNow("global"), [globalNow]);
      assert.deepEqual(await activeNow(projectScope), [projectNow]);
      assert.deepEqual(await activeNow(otherScope), [otherNow]);
      const projectNext = committed(await rpc(newTask(projectScope, "next")));
      nowConflict(await update(projectScope, projectNext, 1, "now"));
      nowConflict(await changeTask("reclassify_scope", projectScope, otherNow, 1,
        { reclassification_reason: "Move fixture to the occupied project" }));
      const terminal = await close(projectScope, projectNow, 1);
      committed(terminal);
      committed(await update(projectScope, projectNext, 1, "now"));
      nowConflict(await changeTask("restore", projectScope, projectNow, 2, {
        authority: "user_explicit", user_confirmed: true, reopen_reason: "Try reopening the former now task",
        terminal_receipt_id: terminal.receipt_id,
      }));
      assert.deepEqual(await activeNow(projectScope), [projectNext]);
      assert.equal((await record(projectNow)).lifecycle_status, "completed");
      assert.equal((await record(otherNow)).canonical_scope, otherScope);
    });

    await t.test("ordinary creation falls back once when the effective scope now slot is occupied", async () => {
      const holders = [
        ["global", (await activeNow("global"))[0]],
        [projectScope, (await activeNow(projectScope))[0]],
        [redirectedScope, (await activeNow(projectScope))[0]],
      ];
      for (const [scope, id] of holders) {
        const before = await record(id);
        const input = newTask(scope, "now");
        await assertPlacement(input, await rpc(input), "next", "now_occupied");
        assert.deepEqual(await record(id), before);
      }
      assert.equal((await activeNow("global")).length, 1);
      assert.equal((await activeNow(projectScope)).length, 1);
      assert.deepEqual(await activeNow(redirectedScope), []);
    });

    await t.test("two connections both commit and replay keeps the original placement after the slot opens", async () => {
      const peer = await connectGateway();
      const inputs = [newTask("profile", "now"), newTask("profile", "now")];
      const before = await counts();
      const results = await Promise.all([rpc(inputs[0]), rpc(inputs[1], peer)]);
      assert.deepEqual(results.map(({ status }) => status), ["committed", "committed"], JSON.stringify(results));
      assert.deepEqual(results.map(({ applied_execution_bucket }) => applied_execution_bucket).sort(), ["next", "now"]);
      const nextIndex = results.findIndex(({ applied_execution_bucket }) => applied_execution_bucket === "next");
      const nowIndex = 1 - nextIndex;
      await assertPlacement(inputs[nextIndex], results[nextIndex], "next", "now_occupied");
      await assertPlacement(inputs[nowIndex], results[nowIndex], "now");
      assert.deepEqual(await counts(), { records: before.records + 2, events: before.events + 2, receipts: before.receipts + 2 });

      committed(await close("profile", inputs[nowIndex].id, 1));
      assert.deepEqual(await activeNow("profile"), []);
      const beforeReplay = await counts();
      const replay = await rpc(inputs[nextIndex]);
      assert.equal(replay.replayed, true);
      await assertPlacement(inputs[nextIndex], replay, "next", "now_occupied");
      assert.equal(replay.receipt_id, results[nextIndex].receipt_id);
      assert.deepEqual(replay.event_ids, results[nextIndex].event_ids);
      assert.deepEqual(await counts(), beforeReplay);

      const changed = { ...inputs[nextIndex], mutation: { ...inputs[nextIndex].mutation, type_fields: { execution_bucket: "next" } } };
      const keyConflict = await rpc(changed);
      assert.deepEqual([keyConflict.status, keyConflict.error_code], ["rejected", "IDEMPOTENCY_KEY_CONFLICT"]);
    });

    await t.test("explicit later and blocked stay as requested and invalid buckets are rejected", async () => {
      for (const bucket of ["later", "blocked"]) {
        const input = newTask("global", bucket);
        const result = await rpc(input);
        assert.equal(committed(result), input.id);
        assert.equal((await record(input.id)).bucket, bucket);
      }
      for (const bucket of [null, "invalid"]) {
        const input = newTask("global", bucket);
        const result = await rpc(input);
        assert.deepEqual([result.status, result.error_code], ["rejected", "invalid_task_execution_bucket"]);
        assert.equal(await record(input.id), undefined);
      }
    });
  } finally {
    for (const client of clients.reverse()) await client.end().catch(() => {});
    await stopCluster(server);
  }
});
