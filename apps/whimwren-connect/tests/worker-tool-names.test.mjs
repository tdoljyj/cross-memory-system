// 489152fa B6 batch 1 T8, B8-G: the connector's resume whitelist names only the
// public whimwren_ tools; the retired clued_ names are not tools, and mcp_tool
// keeps the public name.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const source = await readFile(new URL("../worker.mjs", import.meta.url), "utf8");
const match = /function tool\(x\)\{[\s\S]*?\n\}/.exec(source);
assert.ok(match, "worker.mjs must keep a top-level tool(x) function");
// Evaluate the extracted function standalone; it only depends on its argument.
const tool = new Function(`${match[0]}; return tool;`)();

test("T8 tool() whitelists only the public whimwren_ names", () => {
  const call = name => ({ jsonrpc: "2.0", method: "tools/call", params: { name } });
  const whitelisted = ["whimwren_session_resume", "whimwren_project_list", "whimwren_record_list",
    "whimwren_read_log", "whimwren_search_context", "whimwren_audit_receipts"];
  for (const name of whitelisted) {
    assert.equal(tool(call(name)), name, `${name}: the public name is whitelisted as itself`);
    const retired = "clued_" + name.slice("whimwren_".length);
    assert.equal(tool(call(retired)), null, `${retired}: the retired name is not a tool`);
  }
  // Names outside the whitelist stay refused.
  assert.equal(tool(call("clued_record_mutate")), null);
  assert.equal(tool(call("whimwren_record_mutate")), null);
  assert.equal(tool(call("whimwren_nonexistent")), null);
  // Non tools/call payloads and non-string names stay null.
  assert.equal(tool(call(undefined)), null);
  assert.equal(tool({ jsonrpc: "2.0", method: "tools/list" }), null);
  assert.equal(tool(null), null);
});
