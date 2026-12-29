import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cloudPathIn } from "./cloud-app.mjs";

import { ACTIONS, DOOR_FUNCTION, commitResource, doorInput, explain, main, migrationResources, renderSummary } from "./whimwren-release-door.mjs";
import { removeTestDirectory } from './test-temp-cleanup.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = fs.readFileSync(path.join(ROOT, "scripts/ci/whimwren-release-door.mjs"), "utf8");
const WORKFLOW = fs.readFileSync(path.join(ROOT, ".github/workflows/whimwren-cloud-production-release.yml"), "utf8");
const SHA = "a".repeat(40);
const REQUEST = "33333333-3333-4333-8333-333333333333";
const OTHER = "44444444-4444-4444-8444-444444444444";
const env = (overrides = {}) => ({ GITHUB_REPOSITORY: "o/r", GITHUB_SHA: SHA, GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2", ...overrides });
const consumed = { status: "ok", consumed: true, grant: { grant_id: "g-1", use: 1, max_uses: 1 } };
const pending = { status: "ok", consumed: false, owner_request: { request_id: REQUEST, status: "pending", confirm_path: `/confirm/${REQUEST}`,
  bundle: [{ request_id: REQUEST, action: "migration.production" }, { request_id: OTHER, action: "release.production" }] } };

// FABLE-release-identity-autonomous-20261119 §3.1 test 12: the release
// identity is the database login of the whimwren-release environment. No token,
// no PostgREST door, no advisory switch remains in the workflow or the script.
test("release door v1: no release token, no PostgREST door, no advisory mode", () => {
  for (const [name, text] of [["workflow", WORKFLOW], ["script", SCRIPT]]) {
    for (const gone of [/WHIMWREN_RELEASE_TOKEN/, /\/rest\/v1\//, /clued_owner_grant_door_consume_v1/, /WHIMWREN_RELEASE_GRANT_ENFORCE/, /\bfetch\(/]) {
      assert.doesNotMatch(text, gone, `${name} still names ${gone}`);
    }
  }
  // The door is called through the renamed schema (migration 20261217000000 moved it to whimwren_private).
  assert.equal(DOOR_FUNCTION, "whimwren_private.release_door_v1(jsonb)");
  for (const [name, text] of [["workflow", WORKFLOW], ["script", SCRIPT]]) assert.doesNotMatch(text, /clued_private/, `${name} still calls the old schema`);
  // The old token-and-PostgREST script whimwren-release-grant.mjs is deleted with
  // the Host publisher package (Task 57445713); the workflow must not name it.
  assert.doesNotMatch(WORKFLOW, /whimwren-release-grant\.mjs/);
  // The script runs after npm ci with NODE_OPTIONS='' and loads only Node's own modules.
  const imports = [...SCRIPT.matchAll(/^import .* from "([^"]+)";$/gm)].map((match) => match[1]);
  assert.ok(imports.length > 0);
  for (const specifier of imports) assert.match(specifier, /^node:/, specifier);
});

// Task 57445713: the install branch is gone, so a missing door is never fixed by a migrate run.
// The script's reason and the apply step's ::error say the same thing, word for word.
const DOOR_MISSING = /发布门 whimwren_private\.release_door_v1 不在生产库里（WHIMWREN_MIGRATION_DATABASE_URL 连到的这个数据库）。安装分支已删，迁移不会把门装回来。生产没有变化。先查门为什么不在：库是否被还原、是否连错了库；不要重跑。/;
test("release door v1: a missing door says why it is missing and not to rerun, as the workflow does", () => {
  const { reason } = explain({ mode: "deploy", answerText: "", errorText: "ERROR:  function whimwren_private.release_door_v1(jsonb) does not exist", env: env() });
  assert.match(reason, DOOR_MISSING);
  // psql names the schema the call used; a call through the old compatibility schema reads the same way.
  for (const errorText of ["ERROR:  function clued_private.release_door_v1(jsonb) does not exist", 'ERROR:  schema "whimwren_private" does not exist', 'ERROR:  schema "clued_private" does not exist']) {
    assert.match(explain({ mode: "deploy", answerText: "", errorText, env: env() }).reason, DOOR_MISSING, errorText);
  }
  assert.doesNotMatch(reason, /自举|安装迁移/);
  const workflowError = WORKFLOW.match(/echo "::error title=发布门::([^"]*)"/);
  assert.ok(workflowError, "the apply step's missing-door ::error");
  assert.equal(workflowError[1], reason);
  assert.doesNotMatch(WORKFLOW, /自举|安装迁移/);
});

test("release door v1: deploy asks for the exact commit, migrate for the named files of it with the deploy bundled", () => {
  assert.deepEqual(ACTIONS, { deploy: "release.production", migrate: "migration.production" });
  assert.deepEqual(doorInput(env(), "deploy"), { action: "release.production", resources: [`repo:o/r/${SHA}`], run_id: "123", run_attempt: "2" });
  const files = "20261003170000_a.sql, 20261003180000_b.sql";
  assert.deepEqual(doorInput(env({ MIGRATIONS: files }), "migrate", { requestOnly: true }), {
    action: "migration.production",
    resources: [`repo:o/r/${SHA}/apps/clued-cloud/supabase/migrations/20261003170000_a.sql`,
      `repo:o/r/${SHA}/apps/clued-cloud/supabase/migrations/20261003180000_b.sql`],
    with: [{ action: "release.production", resources: [`repo:o/r/${SHA}`] }],
    request_only: true, run_id: "123", run_attempt: "2" });
  // Run numbers are self-reported context; anything but digits is left out.
  assert.equal("run_id" in doorInput(env({ GITHUB_RUN_ID: "1; drop" }), "deploy"), false);
  // The door (PR-A) takes ^[1-9][0-9]{0,19}$ and ^[1-9][0-9]{0,5}$ and refuses anything else.
  assert.deepEqual(Object.keys(doorInput(env({ GITHUB_RUN_ID: "0", GITHUB_RUN_ATTEMPT: "1234567" }), "deploy")), ["action", "resources"]);
  for (const [migrations, message] of [["", /1 to 50/], ["x.sql", /Not a migration file name/], ["../a.sql", /Not a migration/]]) {
    assert.throws(() => migrationResources(env({ MIGRATIONS: migrations })), message);
  }
  assert.throws(() => doorInput(env(), "backup"), /needs no Owner Grant/);
  assert.throws(() => commitResource({ GITHUB_REPOSITORY: "bad", GITHUB_SHA: SHA }), /owner\/name/);
  assert.throws(() => commitResource({ GITHUB_REPOSITORY: "o/r", GITHUB_SHA: "abc" }), /full commit SHA/);
});

test("release door v1: a consumed grant admits, a pending request prints its link, a refusal says what to do", () => {
  let r = explain({ mode: "deploy", answerText: `${JSON.stringify(consumed)}\n`, errorText: "", env: env() });
  assert.deepEqual([r.consumed, r.grant.grant_id, r.reason], [true, "g-1", null]);
  assert.match(renderSummary(r), /已消费授权 `g-1`，第 1 次（共 1 次）/);

  r = explain({ mode: "migrate", answerText: JSON.stringify(pending), errorText: "", env: env({ MIGRATIONS: "20261003170000_a.sql" }) });
  assert.deepEqual([r.consumed, r.request_id], [false, REQUEST]);
  assert.equal(r.confirm_url, `https://whimwren.com/confirm/${REQUEST}`);
  assert.match(r.reason, /没有授权放行这次迁移/);
  assert.match(renderSummary(r), /同时覆盖 `migration.production` 和 `release.production`/);
  r = explain({ mode: "deploy", answerText: JSON.stringify(pending), errorText: "", env: env({ WHIMWREN_CONFIRM_ORIGIN: "https://example.test/" }) });
  assert.equal(r.confirm_url, `https://example.test/confirm/${REQUEST}`);
  // Whimwren rename: the old WHIMWREN_CONFIRM_ORIGIN still counts until the delete-old-names change.
  r = explain({ mode: "deploy", answerText: JSON.stringify(pending), errorText: "", env: env({ WHIMWREN_CONFIRM_ORIGIN: "https://old.example.test/" }) });
  assert.equal(r.confirm_url, `https://old.example.test/confirm/${REQUEST}`);
  r = explain({ mode: "deploy", answerText: JSON.stringify({ status: "ok", consumed: false, owner_request: { confirm_path: "https://evil/x" } }), errorText: "", env: env() });
  assert.equal(r.confirm_url, null, "only a /confirm/<id> path becomes a link");
  // request_only that finds a live grant: nothing to approve, rerun.
  r = explain({ mode: "migrate", answerText: JSON.stringify({ status: "ok", consumed: false, admitted: true, action: "migration.production" }),
    errorText: "", env: env({ MIGRATIONS: "20261003170000_a.sql" }) });
  assert.deepEqual([r.consumed, r.confirm_url], [false, null]);
  assert.match(r.reason, /已有可用授权.*重跑/);

  for (const [errorText, expected] of [
    ["ERROR:  function whimwren_private.release_door_v1(jsonb) does not exist", DOOR_MISSING],
    ["ERROR:  permission denied for function release_door_v1", /登录角色无权调用发布门/],
    ["ERROR:  release_door_probe_failed", /探门失败.*回滚/],
    ["psql: error: connection to server failed: password authentication failed", /连不上生产库/],
    ["ERROR:  release_door_resources_invalid", /发布门拒绝了这次调用：release_door_resources_invalid/],
    // PR-A 4f4e7f6ee: the door refuses an account resolve_binding would refuse.
    ["ERROR:  account_not_available", /账号当前不可用/],
    ["", /发布门没有回答/],
  ]) {
    r = explain({ mode: "deploy", answerText: "", errorText, env: env() });
    assert.equal(r.consumed, false);
    assert.match(r.reason, expected, errorText);
  }
  // An answer that is not the door's: not consumed, whatever it says.
  for (const answerText of ["{", "[]", JSON.stringify({ status: "error", consumed: true }), "t"]) {
    assert.equal(explain({ mode: "deploy", answerText, errorText: "", env: env() }).consumed, false, answerText);
  }
});

test("release door v1: main prints the input, reports the answer and exits 0 only when consumed", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "release-grant-"));
  const summary = path.join(dir, "summary.md");
  const errorFile = path.join(dir, "error.txt");
  const out = [];
  const io = (stdin) => ({ stdin, write: (text) => out.push(text), error: () => {} });
  try {
    assert.equal(await main(["backup"], env(), io("")), 2);
    assert.equal(await main(["input", "--mode", "deploy"], env(), io("")), 0);
    assert.deepEqual(JSON.parse(out.at(-1)), doorInput(env(), "deploy"));
    assert.equal(out.at(-1).trim().split("\n").length, 1, "one COPY line");
    const base = env({ GITHUB_STEP_SUMMARY: summary, MIGRATIONS: "20261003200000_x.sql" });
    assert.equal(await main(["report", "--mode", "deploy"], base, io(JSON.stringify(consumed))), 0);
    assert.match(fs.readFileSync(summary, "utf8"), /已消费授权 `g-1`/);
    assert.equal(await main(["report", "--mode", "migrate"], base, io(JSON.stringify(pending))), 1);
    assert.match(fs.readFileSync(summary, "utf8"), new RegExp(`请 Owner 打开 https://whimwren.com/confirm/${REQUEST}`));
    fs.writeFileSync(errorFile, "ERROR:  function whimwren_private.release_door_v1(jsonb) does not exist\n");
    assert.equal(await main(["report", "--mode", "deploy", "--error-file", errorFile], base, io("")), 1);
    assert.match(fs.readFileSync(summary, "utf8"), DOOR_MISSING);
  } finally {
    await removeTestDirectory(dir);
  }
});

// 76476d30: the release door itself stays; only the names of the retired
// token, advisory switch, grant script and "release-door" binding role are gone
// from tracked files. Every hit is reported at once as file:line:word.
const RETIRED_WORDS = ["WHIMWREN_RELEASE_GRANT_ENFORCE", "WHIMWREN_RELEASE_TOKEN", "whimwren-release-grant", "发布门口", "'release-door'"];
const RAW_EXEMPT_PREFIXES = [
  "apps/clued-cloud/supabase/migrations/", // history, never rewritten
  "apps/clued-cloud/supabase/ledger/",
  "apps/clued-cloud/supabase/production-schema/", // production catalog snapshot (role check constraint, migration-owned)
  // B8-A1 已归档：这 3 棵树在 archive/ 下；artifacts/clued-two-level-snapshots 挪不动，留在原处照旧豁免。
  "archive/artifacts/",
  "artifacts/clued-two-level-snapshots/",
  "archive/docs/execution-plans/",
  "archive/docs/clued-two-level-views/",
  "scripts/ci/fixtures/", // frozen profile snapshots
];
const RAW_EXEMPT_FILES = [
  "scripts/ci/whimwren-control-workflow-source.mjs", // frozen source snapshots
  "scripts/ci/whimwren-control-workflow-sources.json",
  "scripts/ci/whimwren-production-publisher-sources.json",
  "scripts/ci/whimwren-production-publisher-source.test.mjs", // negative case injects the old token on purpose
  "development/contracts/execution-admission/WorkClaimAdmission.v0.1.md", // review history
  "development/contracts/connection-authorization/PermissionSimplification.v0.1.md", // superseded design record, outside this cleanup
  "apps/clued-cloud/tests/binding-roles-ui.test.mjs", // retirement assertions
  "apps/clued-cloud/tests/headless-binding-ui.test.mjs",
  "apps/clued-cloud/tests/ci-admission-handover-db.test.mjs",
  "apps/clued-cloud/tests/work-claims-binding-roles-db.test.mjs",
  "apps/clued-cloud/tests/owner-grants-release-door-db.test.mjs",
  "scripts/ci/whimwren-release-door.test.mjs",
  "work/independent-ci-resident-v1/upgrader/src/grant-client.mjs", // frozen upgrader channel: still calls the door by its old name (the one shell B8 keeps) until the nodes reinstall
];

test("release door v1: no tracked file still names the retired token, switch, grant script or release-door role", () => {
  // Whimwren 改名 B5-T1 过渡：豁免里的应用路径按检出里实际的目录认（apps/clued-cloud ↔ apps/whimwren-cloud）。
  const RETIRED_EXEMPT_PREFIXES = RAW_EXEMPT_PREFIXES.map((entry) => cloudPathIn(ROOT, entry));
  const RETIRED_EXEMPT_FILES = RAW_EXEMPT_FILES.map((entry) => cloudPathIn(ROOT, entry));
  for (const exempt of [...RETIRED_EXEMPT_PREFIXES, ...RETIRED_EXEMPT_FILES]) {
    assert.ok(fs.existsSync(path.join(ROOT, exempt)), `exempt path does not exist: ${exempt}`);
  }
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter(Boolean);
  const hits = [];
  for (const file of tracked) {
    if (RETIRED_EXEMPT_FILES.includes(file) || RETIRED_EXEMPT_PREFIXES.some((prefix) => file.startsWith(prefix))) continue;
    // B8-A3 过渡：development/contracts/**/evidence/** 逐段挪进 archive/，豁免新旧两个位置（逐文件判断）。
    if (/\/evidence\//.test(file) && (file.startsWith("development/contracts/") || file.startsWith("archive/development/contracts/"))) continue;
    let text;
    try { text = fs.readFileSync(path.join(ROOT, file), "utf8"); } catch { continue; }
    if (text.includes("\0")) continue;
    text.split("\n").forEach((line, index) => {
      for (const word of RETIRED_WORDS) if (line.includes(word)) hits.push(`${file}:${index + 1}:${word}`);
    });
  }
  assert.deepEqual(hits, [], `retired names still present:\n${hits.join("\n")}`);
});
