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

// BUG-20261002-001: a project now-task write must not resolve the effective
// project of Global tasks. Since 20261206120000 several now Tasks may coexist;
// the read surface shows the most recently updated one and adds a notice.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString("hex");


test("several now tasks: writes commit and the read surface shows the most recently updated one with a notice", { timeout: 180000 }, async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "whimwren-now-conflict-"));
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
    const projectScope = `project:${projectId}`;
    const otherScope = `project:${otherProjectId}`;
    await admin.query(`insert into auth.users(id,email,email_confirmed_at) values($1,'now@example.invalid',now())`, [userId]);
    await admin.query(`insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key,
      certainty_status,confirmed_at,lifecycle_status)
      values($1,$3,'Now A','now a',$2,'confirmed',now(),'active'),($4,$3,'Now B','now b',$5,'confirmed',now(),'active')`,
    [projectId, projectScope, userId, otherProjectId, otherScope]);
    await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','All scopes',$2,array['context:read','context:write'],array['*'])`, [userId, token]);
    const gateway = server.getPgClient();
    clients.push(gateway);
    await gateway.connect();
    await setWorkerGatewayCaller(gateway);
    const rpc = async (input) =>
      (await gateway.query("select public.whimwren_record_mutate($1,$2) value", [token, input])).rows[0].value;
    const create = (scope, bucket) => rpc({
      operation: "create", record_type: "task", record_schema_version: 1, lifecycle_status: "active", scope,
      idempotency_key: uuid(), authority: "observed", confidence_reason: "now conflict fixture",
      source_refs: [], source_unavailable_reason: "fixture",
      mutation: { title: `${bucket} task`, content: "fixture", type_fields: { execution_bucket: bucket }, relations: {} },
    });
    const update = (scope, id, baseVersion, bucket) => rpc({
      operation: "update", record_type: "task", record_schema_version: 1, lifecycle_status: "active", scope, id,
      base_version: baseVersion, idempotency_key: uuid(), authority: "observed", confidence_reason: "now conflict fixture",
      mutation: { type_fields: { execution_bucket: bucket } },
    });
    const close = (scope, id, baseVersion) => rpc({
      operation: "close", record_type: "task", record_schema_version: 1, lifecycle_status: "completed", scope, id,
      base_version: baseVersion, idempotency_key: uuid(), authority: "observed", confidence_reason: "now conflict fixture",
      mutation: { closure_summary: "done" },
    });
    const committed = (result) => {
      assert.equal(result.status, "committed", JSON.stringify(result));
      return result.target_refs[0].id;
    };
    const currentAction = async (scope) => (await admin.query(
      "select whimwren_private.authoritative_current_action_v1($1,$2) value", [userId, scope])).rows[0].value;
    const shown = (action) => [action.status, action.source_refs.map((ref) => ref.id),
      (action.notices ?? []).map((notice) => [notice.code, notice.count, notice.record_ids])];

    // An active Global now task used to make every project now-task write
    // fail with project_redirect_cycle.
    committed(await create("global", "now"));
    const projectFirst = committed(await create(projectScope, "now"));
    const otherNow = committed(await create(otherScope, "now"));
    assert.deepEqual(shown(await currentAction(projectScope)), ["RESOLVED", [projectFirst], []]);

    // A second now Task is written, in a project and in Global, by create and by update.
    const projectSecond = committed(await create(projectScope, "now"));
    committed(await create("global", "now"));
    const projectThird = committed(await create(projectScope, "next"));
    committed(await update(projectScope, projectThird, 1, "now"));

    // The most recently updated now Task is shown, with a notice listing all of them in order.
    const ranked = await currentAction(projectScope);
    assert.deepEqual(shown(ranked),
      ["RESOLVED", [projectThird], [["multiple_now", 3, [projectThird, projectSecond, projectFirst]]]]);
    assert.deepEqual(await currentAction(projectScope), ranked);
    assert.deepEqual(shown(await currentAction(otherScope)), ["RESOLVED", [otherNow], []]);

    // Updating another now Task makes it the one shown.
    committed(await update(projectScope, projectFirst, 1, "next"));
    committed(await update(projectScope, projectFirst, 2, "now"));
    assert.deepEqual(shown(await currentAction(projectScope)),
      ["RESOLVED", [projectFirst], [["multiple_now", 3, [projectFirst, projectThird, projectSecond]]]]);

    // With one now Task left the notice is gone.
    committed(await close(projectScope, projectSecond, 1));
    committed(await update(projectScope, projectThird, 2, "next"));
    assert.deepEqual(shown(await currentAction(projectScope)), ["RESOLVED", [projectFirst], []]);
  } finally {
    for (const client of clients.reverse()) await client.end().catch(() => {});
    await stopCluster(server);
  }
});
