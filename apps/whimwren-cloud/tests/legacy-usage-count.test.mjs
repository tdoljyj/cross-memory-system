// 489152fa B8-G0 只计数观察：旧工具名、旧服务路径的用量只写一行 Workers Logs
// 结构化日志，不落库、不改响应、不记令牌/用户 id/请求体/IP。
// 助手级断言直接跑 legacy-usage-count.ts；Worker 级断言跑真实 continuity 处理器。
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build, stop } from "esbuild";
import { loadContinuityWorker } from "./worker-continuity-loader.mjs";

const workerDirectory = fileURLToPath(new URL("../worker/", import.meta.url));
const directory = await mkdtemp(path.join(os.tmpdir(), "clued-legacy-usage-count-"));
const output = path.join(directory, "legacy-usage-count.mjs");
await build({
  stdin: {
    contents: `export * from ${JSON.stringify(path.join(workerDirectory, "legacy-usage-count.ts"))};\n`
      + `export { registerPublicToolNames, canonicalToolName, legacyToolName, publicToolName, publicToolText, RETIRED_TOOL_NAME } from ${JSON.stringify(path.join(workerDirectory, "tool-names.ts"))};`,
    resolveDir: workerDirectory,
  },
  outfile: output, bundle: true, platform: "node", format: "esm", logLevel: "silent",
});
stop();
const { countLegacyToolNameUse, countLegacyOriginRequest, registerPublicToolNames, canonicalToolName, legacyToolName,
  publicToolName, publicToolText, RETIRED_TOOL_NAME } = await import(pathToFileURL(output).href);
// 助手级断言用同一份打包里的工具名表：登记的是 whimwren_ 名，只有登记过的工具的旧 clued_ 写法才原文记日志（真实 Worker 里由 continuity 在加载时登记）。
registerPublicToolNames(["whimwren_agent_bootstrap", "whimwren_session_resume", "whimwren_event_append"]);
test.after(() => rm(directory, { recursive: true, force: true }));
// Worker 级断言用的处理器在登记任何 test() 之前加载完：--test-force-exit 会在
// 已登记的用例跑完时退出，排在顶层 await 之后才登记的用例会被静默跳过。
const worker = await loadContinuityWorker();

function captureLogs(action) {
  const original = console.warn;
  const logs = [];
  console.warn = value => { logs.push(JSON.parse(value)); };
  try { return action(logs); }
  finally { console.warn = original; }
}

const origin = "https://clued.example.invalid";
const UUID = "40000000-0000-4000-8000-0000000000c1";
const oauthToken = "test-oauth-access-token";

// 助手级：只有 clued_ 前缀的原始名计数；whimwren_ 名、非字符串、undefined 不记。
test("countLegacyToolNameUse counts clued_ names only, one structured line each", () => {
  captureLogs(logs => {
    countLegacyToolNameUse("clued_agent_bootstrap", "mcp_tools_call");
    assert.equal(logs.length, 1);
    assert.equal(logs[0].event, "legacy_tool_name_call");
    assert.deepEqual(Object.keys(logs[0]).sort(), ["at", "entry", "event", "tool"]);
    assert.equal(logs[0].tool, "clued_agent_bootstrap");
    assert.equal(logs[0].entry, "mcp_tools_call");
    assert.equal(Number.isNaN(Date.parse(logs[0].at)), false);
    logs.length = 0;
    countLegacyToolNameUse("whimwren_agent_bootstrap", "mcp_tools_call");
    countLegacyToolNameUse(42, "mcp_tools_call");
    countLegacyToolNameUse(undefined, "delegated_scope_check");
    countLegacyToolNameUse(null, "delegated_scope_check");
    assert.deepEqual(logs, []);
    countLegacyToolNameUse("clued_session_resume", "delegated_scope_check");
    assert.equal(logs.length, 1);
    assert.equal(logs[0].entry, "delegated_scope_check");
    // 客户端原文不合工具名形状时记固定占位，不把任意字符串写进日志。
    logs.length = 0;
    // 未登记的名字一律只记占位：错拼、任意小写文本、本系统 clued_ 前缀的凭据（完整或截断），原文绝不进日志。
    const hex64 = "0123456789abcdef".repeat(4);
    const odd = ["clued_", "clued_Private Text", "clued_" + "a".repeat(64), "clued_x\nforged",
      "clued_session_resum", "clued_not_a_tool", "clued_john_smith_example_com",
      "clued_bnd_" + hex64, "clued_lk_" + hex64, "clued_p5s_" + hex64, "clued_ses_" + hex64, "clued_ci_" + hex64,
      "clued_ses_" + hex64.slice(0, 59), "clued_hbt_" + "abcdefghij0123456789klmnopqrstuvwxyz0123456",
      "clued_bnd_" + "a1b2c3d4e5".repeat(3) + "f6g7h8"];
    for (const name of odd) countLegacyToolNameUse(name, "mcp_tools_call");
    assert.deepEqual(logs.map(log => log.tool), Array(odd.length).fill("clued_<invalid>"));
    const text = JSON.stringify(logs);
    assert.ok(!text.includes(hex64.slice(0, 40)));
    assert.ok(!text.includes("john_smith") && !text.includes("abcdefghij0123456789"));
  });
});

// 助手级：B8-I 第二步后旧域名全部停用，Host / Origin 都不再计数（kooyumi.pixelgrav.com 也不记）；whimwren.com 本来就不记。
// B8 内部工具名改为 whimwren_ 之后：whimwren_X 就是规范名；公开的旧 clued_X 仍按未知工具拒；
// 只有 whimwren_oauth_call 的 p_tool 和两个钉住哈希的模块还拿旧写法（legacyToolName）。
test("tool names: whimwren_X is canonical, clued_X stays retired, the old spelling only crosses the legacy boundaries", () => {
  assert.equal(canonicalToolName("whimwren_session_resume"), "whimwren_session_resume");
  assert.equal(canonicalToolName("whimwren_not_a_tool"), "whimwren_not_a_tool");
  assert.equal(canonicalToolName("clued_session_resume"), RETIRED_TOOL_NAME);
  assert.equal(canonicalToolName("clued_not_a_tool"), RETIRED_TOOL_NAME);
  assert.equal(canonicalToolName("other"), "other");
  assert.equal(canonicalToolName(42), 42);
  assert.equal(publicToolName("whimwren_event_append"), "whimwren_event_append");
  assert.equal(publicToolName("clued_event_append"), "whimwren_event_append");
  assert.equal(legacyToolName("whimwren_event_append"), "clued_event_append");
  assert.equal(legacyToolName("clued_work_claims_active"), "clued_work_claims_active");
  assert.equal(legacyToolName(undefined), undefined);
});

test("publicToolText rewrites only whole old spellings of registered tools", () => {
  assert.equal(publicToolText("call clued_session_resume, then clued_event_append."),
    "call whimwren_session_resume, then whimwren_event_append.");
  // Both boundaries hold for every registered name, not only the first and last alternative.
  for (const text of ["clued_session_resumex", "xclued_session_resume", "clued_event_append_v1", "clued_agent_bootstrap2",
    "clued_bnd_abc", "clued_not_a_tool", "whimwren_session_resume"]) assert.equal(publicToolText(text), text);
});

test("countLegacyOriginRequest counts no retired host or origin after B8-I step 2", () => {
  captureLogs(logs => {
    for (const host of ["clued.pixelgrav.com", "kooyumi.pixelgrav.com", "kooyomi.com", "whimwren.com"]) {
      countLegacyOriginRequest(new Request(`https://${host}/healthz`));
    }
    assert.deepEqual(logs, []);
    for (const origin of ["https://clued.pixelgrav.com", "https://kooyumi.pixelgrav.com", "https://kooyomi.com",
      "https://beamingface.com", "https://dev.beamingface.com", "https://whimwren.com"]) {
      countLegacyOriginRequest(new Request("https://whimwren.com/healthz", { headers: { origin } }));
    }
    assert.deepEqual(logs, []);
  });
});

// 隐私：计数只带固定字段，绝不记令牌、用户 id、IP 或请求体（native-read-trace.test.mjs:39-44 模式）。
test("counting never records credentials, user ids, IPs or request bodies", () => {
  captureLogs(logs => {
    countLegacyToolNameUse("clued_event_append", "mcp_tools_call");
    countLegacyOriginRequest(new Request("https://kooyumi.pixelgrav.com/v1/continuity?query=private-query", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer private-token",
        "x-forwarded-for": "203.0.113.9",
        origin: "https://kooyumi.pixelgrav.com",
      },
      body: JSON.stringify({ private: "private-body", user_id: UUID }),
    }));
    // B8-I step 2: the retired kooyumi.pixelgrav.com request is no longer counted; only the tool name is.
    assert.equal(logs.length, 1);
    const serialized = JSON.stringify(logs);
    for (const secret of ["private-token", "private-body", "private-query", UUID, "203.0.113.9"]) {
      assert.equal(serialized.includes(secret), false, `${secret} must never be logged`);
    }
    for (const log of logs) {
      assert.deepEqual(Object.keys(log).sort().filter(key => key !== "at"), ["entry", "event", "tool"]);
    }
  });
});

// 日志失败绝不影响行为（native-read-trace.test.mjs:73-86 模式）。
test("logging failure never throws", async () => {
  const original = console.warn;
  console.warn = () => { throw new Error("logger unavailable"); };
  try {
    assert.doesNotThrow(() => countLegacyToolNameUse("clued_session_resume", "mcp_tools_call"));
    assert.doesNotThrow(() => countLegacyOriginRequest(new Request("https://kooyumi.pixelgrav.com/healthz")));
  } finally { console.warn = original; }
});

// ---- Worker 级 ----

function mockUpstream(handler) {
  const calls = [];
  const before = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    calls.push({ path: u.pathname, body: typeof init.body === "string" ? init.body : null });
    return handler(u.pathname, calls.length);
  };
  return { calls, restore: () => { globalThis.fetch = before; } };
}

const env = {
  WHIMWREN_DB_GATEWAY_TOKEN: "test-worker-gateway",
  SUPABASE_URL: "https://db.example.invalid",
  SUPABASE_PUBLISHABLE_KEY: "fixture-public-key",
  PROJECT_VIEWS_V2: "true",
};
const ctx = { waitUntil: () => {}, authenticatedMcpAccount: { id: UUID } };

function mcpRequest(body, bearer = oauthToken) {
  return new Request(origin + "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", origin, ...(bearer ? { authorization: "Bearer " + bearer } : {}) },
    body: JSON.stringify(body),
  });
}

async function callTool(name) {
  const mock = mockUpstream((pathname) => {
    if (pathname.endsWith("/rpc/whimwren_mcp_projection_refresh_claim")) return Response.json({ status: "idle" });
    return Response.json({ status: "ok" });
  });
  try {
    const response = await worker.fetch(mcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name } }), env, ctx);
    const envelope = await response.json().catch(() => null);
    return { status: response.status, envelope, calls: mock.calls };
  } finally { mock.restore(); }
}

// Worker 级：一次旧名 tools/call 恰好一条计数，新名零条；旧名按未知工具拒绝（B8-G）。
test("worker counts one legacy_tool_name_call per refused clued_ tools/call and none for whimwren_", async () => {
  const original = console.warn;
  const legacyLogs = [];
  const modernLogs = [];
  console.warn = value => { legacyLogs.push(JSON.parse(value)); };
  let legacyCall;
  try { legacyCall = await callTool("clued_session_resume"); }
  finally { console.warn = original; }
  console.warn = value => { modernLogs.push(JSON.parse(value)); };
  let modernCall;
  try { modernCall = await callTool("whimwren_session_resume"); }
  finally { console.warn = original; }
  // 489152fa B8-G：旧名已退役，按未知工具拒绝（404、无上游 RPC），但仍计数一条。
  const unknownCall = await callTool("nonexistent_tool");
  assert.equal(legacyCall.status, 404, "the retired legacy name must be refused");
  assert.deepEqual(legacyCall.envelope, unknownCall.envelope, "the retired name is refused like an unknown name");
  assert.deepEqual(legacyCall.calls, [], "the retired name must not reach the database");
  assert.equal(modernCall.status, 200, "the public name must be served");
  assert.ok(modernCall.calls.length > 0, "the public name reaches the database");
  const legacyCounted = legacyLogs.filter(log => log.event === "legacy_tool_name_call");
  const modernCounted = modernLogs.filter(log => log.event === "legacy_tool_name_call");
  assert.equal(legacyCounted.length, 1, "one legacy call, one count");
  assert.equal(legacyCounted[0].tool, "clued_session_resume");
  assert.equal(legacyCounted[0].entry, "mcp_tools_call");
  assert.deepEqual(modernCounted, [], "the public name is not legacy usage");
  assert.equal(JSON.stringify(legacyLogs).includes(oauthToken), false, "the access token must never be logged");
});

// Worker 级（B8-H）：旧服务路径已删，continuity 不再接（交给入口的普通未知路径处理），且不再有 legacy_served_path 计数。
test("worker no longer serves or counts the legacy served paths", async () => {
  const original = console.warn;
  const logs = [];
  console.warn = value => { logs.push(JSON.parse(value)); };
  let contract, legacyContract, discovery, legacyDiscovery;
  try {
    contract = await worker.fetch(new Request(origin + "/whimwren-agent.md"), env, ctx);
    legacyContract = await worker.fetch(new Request(origin + "/clued-agent.md"), env, ctx);
    discovery = await worker.fetch(new Request(origin + "/.well-known/whimwren-continuity"), env, ctx);
    legacyDiscovery = await worker.fetch(new Request(origin + "/.well-known/clued-continuity"), env, ctx);
  } finally { console.warn = original; }
  assert.deepEqual(logs.filter(log => log.event === "legacy_served_path"), []);
  assert.equal(contract.status, 200);
  assert.equal(legacyContract, null);
  assert.equal(discovery.status, 200);
  assert.equal(legacyDiscovery, null);
});

// B8-I 第二步后旧域名不再计数：原来按固定分类记 route 的每一类路径（自家唤醒、OAuth、MCP、CI、确认页等）都不再产生日志。
test("countLegacyOriginRequest logs no route class for the retired kooyumi.pixelgrav.com", () => {
  captureLogs(logs => {
    const paths = ["/api/owner-notify/wake", "/oauth/token", "/.well-known/oauth-authorization-server", "/mcp",
      "/v1/ci/node/renew", "/v1/ci/hosted/rpc/x", "/v1/resource-center/renew", "/v1/github/events",
      "/storage/google/callback", "/confirm/abc", "/v1/continuity/private-path"];
    for (const path of paths) countLegacyOriginRequest(new Request(`https://kooyumi.pixelgrav.com${path}`, { method: "POST" }));
    assert.deepEqual(logs, []);
  });
});

test("the wake path literal matches owner-notify.ts", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../worker/owner-notify.ts", import.meta.url), "utf8");
  assert.match(source, /export const OWNER_NOTIFY_WAKE_PATH = "\/api\/owner-notify\/wake";/);
});
