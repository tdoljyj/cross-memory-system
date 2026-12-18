// 489152fa B6 batch 1 T8: the connector's resume whitelist canonicalizes public
// whimwren_ names by syntax before checking, and mcp_tool keeps the clued_ name.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const source = await readFile(new URL("../worker.mjs", import.meta.url), "utf8");
const match = /function tool\(x\)\{[\s\S]*?\n\}/.exec(source);
assert.ok(match, "worker.mjs must keep a top-level tool(x) function");
// Evaluate the extracted function standalone; it only depends on its argument.
const tool = new Function(`${match[0]}; return tool;`)();

test("T8 tool() canonicalizes whimwren_ names before the whitelist", () => {
  const call = name => ({ jsonrpc: "2.0", method: "tools/call", params: { name } });
  const whitelisted = ["clued_session_resume", "clued_project_list", "clued_record_list",
    "clued_read_log", "clued_search_context", "clued_audit_receipts"];
  for (const name of whitelisted) {
    assert.equal(tool(call(name)), name, `${name}: the old name keeps working`);
    assert.equal(tool(call("whimwren_" + name.slice("clued_".length))), name,
      `whimwren_${name.slice("clued_".length)}: the public name canonicalizes to the same whitelist entry`);
  }
  // Names outside the whitelist stay refused, in both forms.
  assert.equal(tool(call("clued_record_mutate")), null);
  assert.equal(tool(call("whimwren_record_mutate")), null);
  assert.equal(tool(call("whimwren_nonexistent")), null);
  // Non tools/call payloads stay null.
  assert.equal(tool({ jsonrpc: "2.0", method: "tools/list" }), null);
  assert.equal(tool(null), null);
});