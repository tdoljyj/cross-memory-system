// Task 06f340c3: session resume is sent again, at most twice, after a statement
// timeout, and nothing else is. Synthetic RPC only.
import assert from "node:assert/strict";
import test from "node:test";
import { loadContinuityWorker } from "./worker-continuity-loader.mjs";

const env = { WHIMWREN_DB_GATEWAY_TOKEN: "test-worker-gateway", SUPABASE_URL: "https://db.example.invalid",
  SUPABASE_PUBLISHABLE_KEY: "fixture-public-key" };
const bearer = `whimwren_bnd_${"s".repeat(43)}`;
const timeout = [500, { code: "57014", message: "canceling statement due to statement timeout" }];
const cancelled = [500, { code: "57014", message: "canceling statement due to user request" }];
const ok = [200, { status: "ok" }];

// Answers the RPC under test from `answers`, everything else with an empty success.
async function post(path, rpc, answers) {
  const worker = await loadContinuityWorker();
  const previous = { fetch: globalThis.fetch, warn: console.warn };
  const bodies = [], logs = [];
  globalThis.fetch = async (input, init) => {
    let [status, body] = ok;
    if (String(input).endsWith(`/rest/v1/rpc/${rpc}`)) {
      bodies.push(init.body);
      [status, body] = answers[bodies.length - 1] ?? ok;
    }
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  console.warn = line => {
    if (typeof line === "string" && line.includes("statement_timeout_retry")) logs.push(JSON.parse(line));
  };
  try {
    const response = await worker.fetch(new Request(`https://whimwren.example.invalid${path}`, { method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ context_key: "global", client_session_id: "retry-test" }) }), env, {});
    return { status: response.status, bodies, outcomes: logs.map(log => log.outcome), logs };
  } finally {
    globalThis.fetch = previous.fetch;
    console.warn = previous.warn;
  }
}
const resume = answers => post("/v1/continuity/resume", "whimwren_mcp_restore", answers);

test("a resume that times out once succeeds on the second send of the same request", async () => {
  const result = await resume([timeout, ok]);
  assert.equal(result.status, 200);
  assert.equal(result.bodies.length, 2);
  assert.equal(result.bodies[1], result.bodies[0]);
  assert.deepEqual(result.outcomes, ["retrying", "recovered"]);
  assert.deepEqual(Object.keys(result.logs[0]).sort(), ["event", "operation", "outcome"]);
});

test("a resume that times out twice succeeds on the third send of the same request", async () => {
  const result = await resume([timeout, timeout, ok]);
  assert.equal(result.status, 200);
  assert.equal(result.bodies.length, 3);
  assert.equal(result.bodies[2], result.bodies[0]);
  assert.deepEqual(result.outcomes, ["retrying", "retrying", "recovered"]);
});

test("a resume that times out three times fails after three sends and is counted", async () => {
  const result = await resume([timeout, timeout, timeout, ok]);
  assert.equal(result.status, 500);
  assert.equal(result.bodies.length, 3);
  assert.deepEqual(result.outcomes, ["retrying", "retrying", "failed"]);
});

test("another error on a repeated send ends the retries", async () => {
  const result = await resume([timeout, cancelled, ok]);
  assert.equal(result.status, 500);
  assert.equal(result.bodies.length, 2);
  assert.deepEqual(result.outcomes, ["retrying", "failed"]);
});

test("a resume that succeeds at once is sent once and logs nothing", async () => {
  const result = await resume([ok]);
  assert.equal(result.bodies.length, 1);
  assert.deepEqual(result.outcomes, []);
});

test("another cancellation or error is not retried", async () => {
  // The last three each miss one of the three marks of a statement timeout.
  for (const answer of [cancelled, [500, { code: "XX000", message: "boom" }],
    [500, { code: "XX000", message: timeout[1].message }], [503, timeout[1]]]) {
    const result = await resume([answer]);
    assert.equal(result.bodies.length, 1);
    assert.deepEqual(result.outcomes, []);
  }
});

test("a checkpoint that times out is not retried", async () => {
  const result = await post("/v1/continuity/checkpoint", "whimwren_mcp_commit_checkpoint", [timeout]);
  assert.equal(result.status, 500);
  assert.equal(result.bodies.length, 1);
  assert.deepEqual(result.outcomes, []);
});
