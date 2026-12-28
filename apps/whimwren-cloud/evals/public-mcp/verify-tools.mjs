import assert from "node:assert/strict";
import fs from "node:fs";

async function liveTools() {
  const url = process.env.MCP_ISOLATED_URL ?? "http://127.0.0.1:8787/mcp";
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer whimwren_bnd_${"a".repeat(43)}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(response.status, 200, `live tools/list failed with HTTP ${response.status}`);
  const envelope = await response.json();
  return envelope.result?.tools;
}

const args = process.argv.slice(2);
let tools;
let baselinePath = null;

if (args[0] === "--live") {
  baselinePath = args[1] ?? null;
  tools = await liveTools();
} else {
  const [actualPath, suppliedBaseline] = args;
  if (!actualPath) throw new Error("usage: node verify-tools.mjs <actual.json> [baseline.json] | --live <baseline.json>");
  const envelope = JSON.parse(fs.readFileSync(actualPath, "utf8"));
  tools = envelope.result?.tools ?? envelope.tools ?? envelope;
  baselinePath = suppliedBaseline ?? null;
}

assert.ok(Array.isArray(tools), "tools/list result must contain an array");
assert.equal(new Set(tools.map((tool) => tool.name)).size, tools.length, "tool names must be unique");

const internalPattern = /(admin|maintenance|operator|debug|internal)/i;
for (const tool of tools) {
  assert.equal(typeof tool.name, "string", "tool name must be a string");
  // 489152fa B6 batch 1: the public boundary lists whimwren_* names only.
  assert.match(tool.name, /^whimwren_/, `${tool.name}: published tool names must use the whimwren_ prefix`);
  assert.equal(typeof tool.description, "string", `${tool.name}: description missing`);
  assert.match(tool.description, /Required Whimwren scope|no authenticated Whimwren scope/i, `${tool.name}: scope statement missing`);
  assert.equal(tool.inputSchema?.type, "object", `${tool.name}: inputSchema must be an object schema`);
  assert.equal(tool.outputSchema?.type, "object", `${tool.name}: outputSchema must be an object schema`);
  for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
    assert.equal(typeof tool.annotations?.[hint], "boolean", `${tool.name}: ${hint} missing`);
  }
  assert.ok(Array.isArray(tool._meta?.["whimwren/requiredScopes"]), `${tool.name}: required scopes metadata missing`);
  assert.equal(tool._meta?.["whimwren/scopeEnforcement"], "server-side", `${tool.name}: scope enforcement metadata missing`);
  assert.equal(internalPattern.test(tool.name), false, `${tool.name}: internal tool name exposed`);
}
// No known tool name survives in the old clued_ form as a whole word anywhere in
// the published list (descriptions included); credential prefixes and _meta keys
// are not tool names and are untouched.
const serialized = JSON.stringify(tools);
for (const tool of tools) {
  const legacy = "clued_" + tool.name.slice("whimwren_".length);
  const pattern = new RegExp(`(?<![A-Za-z0-9_])${legacy.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9_])`);
  assert.doesNotMatch(serialized, pattern, `${legacy}: the old tool name must not survive publication`);
}

if (baselinePath) {
  const baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
  assert.deepEqual(tools, baseline.tools, "tools/list differs from the frozen feature-flag baseline");
}

console.log(JSON.stringify({ status: "PASS", tool_count: tools.length, metadata_coverage: "100%", source: args[0] === "--live" ? "live" : "file" }));
