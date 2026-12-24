// 489152fa B6 PR-3a (task 738ae4ea): credential prefixes, acceptance only.
// Every Worker-side credential check reads both the old `clued_` prefix and
// the new `whimwren_` prefix from worker/credential-prefix.ts; issuance is
// untouched (PR-3b). Synthetic RPC only: no database.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { build, stop } from "esbuild";
import { loadContinuityWorker } from "./worker-continuity-loader.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const directory = await mkdtemp(path.join(os.tmpdir(), "clued-credential-prefix-"));
await build({ entryPoints: [path.join(root, "worker/credential-prefix.ts"), path.join(root, "worker/storage-agent-tools.ts")],
  outdir: directory, bundle: true, platform: "node", format: "esm", outExtension: { ".js": ".mjs" }, logLevel: "silent" });
stop();
const prefix = await import(pathToFileURL(path.join(directory, "credential-prefix.mjs")).href);
const storage = await import(pathToFileURL(path.join(directory, "storage-agent-tools.mjs")).href);

const UUID = "40000000-0000-4000-8000-0000000000d1";
const legacyToken = `clued_bnd_${"s".repeat(43)}`;
const publicToken = `whimwren_bnd_${"s".repeat(43)}`;
const gateway = { WHIMWREN_DB_GATEWAY_TOKEN: "test-worker-gateway", SUPABASE_URL: "https://db.example.invalid", SUPABASE_PUBLISHABLE_KEY: "fixture-public-key" };
const allFlags = { ...gateway, PROJECT_VIEWS_V2: "true", WHIMWREN_INTEGRATION_RUNTIME_V1: "true", WHIMWREN_MODEL_DOMAIN_SOURCE_V1: "true",
  P5_TENANT_WRITES: "true", WHIMWREN_WORK_CLAIMS_V1: "true", WHIMWREN_OWNER_REQUESTS_V1: "true",
  WHIMWREN_AGENT_MESSAGES_V1: "true", WHIMWREN_DEVELOPMENT_CONTEXT_V14: "true",
  WHIMWREN_STORAGE_ACCOUNT_V1: "true", WHIMWREN_STORAGE_GOOGLE_V1: "true", WHIMWREN_STORAGE_READ_V1: "true",
  WHIMWREN_STORAGE_JOBS_V1: "true", WHIMWREN_STORAGE_JOBS_V2: "true", WHIMWREN_STORAGE_BINARY_V1: "true" };

async function listTools(worker, env, bearer) {
  const response = await worker.fetch(new Request("https://clued.example.invalid/mcp", { method: "POST",
    headers: { "content-type": "application/json", origin: "https://clued.example.invalid", authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) }), env, {});
  assert.equal(response.status, 200, "tools/list must be served");
  return (await response.json()).result.tools;
}
function schemaPatterns(value, found = []) {
  if (Array.isArray(value)) value.forEach(item => schemaPatterns(item, found));
  else if (value && typeof value === "object") {
    if (typeof value.pattern === "string") found.push(value.pattern);
    Object.values(value).forEach(item => schemaPatterns(item, found));
  }
  return found;
}

// N3: the delegated OAuth grant check and the Worker Binding rules accept both
// prefixes; a wrong length or wrong alphabet is still refused. From PR-3b the
// Worker issues the new prefix (see N9).
test("N3 Binding credential rules accept both prefixes and keep issuance", async () => {
  assert.deepEqual([...prefix.BINDING_TOKEN_PREFIXES], ["whimwren_bnd_", "clued_bnd_"]);
  assert.equal(prefix.ISSUED_BINDING_TOKEN_PREFIX, "whimwren_bnd_");
  for (const token of [`clued_bnd_${"a".repeat(64)}`, `whimwren_bnd_${"a".repeat(64)}`]) {
    assert.equal(prefix.BND_HEX_RE.test(token), true, `${token.slice(0, 12)}: grant props check must accept it`);
    assert.equal(prefix.BND_TOKEN_RE.test(token), true, `${token.slice(0, 12)}: Bearer check must accept it`);
    assert.equal(prefix.isBindingToken(token), true);
  }
  for (const bad of [`clued_bnd_${"a".repeat(63)}`, `whimwren_bnd_${"a".repeat(63)}`, `clued_bnd_${"A".repeat(64)}`,
    `whimwren_bnd_${"z".repeat(64)}`, `other_bnd_${"a".repeat(64)}`, "clued_bnd_", ""]) {
    assert.equal(prefix.BND_HEX_RE.test(bad), false, `${bad.slice(0, 14)}: must still be invalid_grant material`);
  }
  // the Bearer rule accepts any 32+ url-safe characters after either prefix,
  // so a 43- or 64-character token is valid and a shorter one is not
  for (const bearer of [`clued_bnd_${"a".repeat(43)}`, `whimwren_bnd_${"a".repeat(43)}`, `whimwren_bnd_${"a".repeat(64)}`])
    assert.equal(prefix.isBindingToken(bearer), true);
  for (const bearer of [`clued_bnd_${"a".repeat(31)}`, `whimwren_bnd_${"a".repeat(31)}`, `whimwren_bnd_${"a".repeat(20)}!`,
    `other_bnd_${"a".repeat(43)}`, "whimwren_bnd_", ""]) assert.equal(prefix.isBindingToken(bearer), false);

  // delegated-oauth.ts reads the shared rule instead of a bare old-prefix regex
  const oauth = await readFile(path.join(root, "worker/delegated-oauth.ts"), "utf8");
  assert.match(oauth, /BND_HEX_RE\.test\(props\.bindingToken\)/, "checkBinding must use the dual-prefix rule");
  assert.doesNotMatch(oauth, /\^clued_bnd_/, "no bare single-prefix check may remain in delegated-oauth.ts");
  assert.match(oauth, /const bindingToken = `\$\{ISSUED_BINDING_TOKEN_PREFIX\}\$\{randomHex\(\)\}`;/,
    "issuance must read the shared issued prefix (whimwren_bnd_ from PR-3b)");
  assert.doesNotMatch(oauth, /`clued_bnd_\$\{/, "no old-prefix issuance literal may remain in delegated-oauth.ts");
});

// N4: the published lease_key and p5 session patterns accept both prefixes and
// still refuse 63 hex digits; the storage work_claim code check does the same.
test("N4 lk and p5s schemas and the storage work_claim check accept both prefixes", async () => {
  const worker = await loadContinuityWorker();
  // tools/list is read with the old-prefix Bearer only: accepting the new
  // prefix as an Authorization bearer is continuity.ts work (N1/N2 below).
  {
    const tools = await listTools(worker, allFlags, legacyToken);
    const patterns = schemaPatterns(tools);
    const lk = patterns.filter(pattern => pattern.includes("_lk_"));
    const p5 = patterns.filter(pattern => pattern.includes("_p5s_"));
    assert.ok(lk.length >= 1, "the lease_key pattern must be published");
    assert.ok(p5.length >= 1, "the p5 session pattern must be published");
    // Every published lease_key pattern accepts both prefixes: the old one that
    // existing keys carry, and whimwren_lk_ which the database issues after
    // PR-3b (worker/work-claims.ts publishes the shared dual-prefix rule).
    for (const pattern of lk) {
      const rule = new RegExp(pattern);
      assert.equal(rule.test(`clued_lk_${"a".repeat(64)}`), true, `${pattern} must keep accepting the old prefix`);
      assert.equal(rule.test(`whimwren_lk_${"b".repeat(64)}`), true, `${pattern} must accept the new prefix`);
      assert.equal(rule.test(`clued_lk_${"a".repeat(63)}`), false, `${pattern} must refuse 63 hex`);
      assert.equal(rule.test(`whimwren_lk_${"a".repeat(63)}`), false, `${pattern} must refuse 63 hex under the new prefix`);
      assert.equal(rule.test(`whimwren_lk_${"g".repeat(64)}`), false, `${pattern} must refuse non-hex`);
    }
    for (const pattern of p5) {
      const rule = new RegExp(pattern);
      for (const token of [`clued_p5s_${"a".repeat(64)}`, `whimwren_p5s_${"c".repeat(64)}`]) assert.equal(rule.test(token), true, `${pattern} must accept ${token.slice(0, 13)}`);
      for (const token of [`clued_p5s_${"a".repeat(63)}`, `whimwren_p5s_${"a".repeat(63)}`]) assert.equal(rule.test(token), false, `${pattern} must refuse ${token.slice(0, 15)}`);
    }
  }
  const batch = { connection_id: UUID, batch_id: UUID,
    items: [{ operation: "trash", target_kind: "file", source_path: "note.md", source_file_version: "1", source_file_id: "drive-file-1" }] };
  for (const key of [`clued_lk_${"a".repeat(64)}`, `whimwren_lk_${"b".repeat(64)}`]) {
    assert.doesNotThrow(() => storage.storageTrashBatchInput({ ...batch, work_claim: { claim_id: UUID, fence: 1, lease_key: key } }),
      `${key.slice(0, 12)}: the storage work_claim check must accept it`);
  }
  for (const key of [`clued_lk_${"a".repeat(63)}`, `whimwren_lk_${"a".repeat(63)}`, "whimwren_lk_short"]) {
    assert.throws(() => storage.storageTrashBatchInput({ ...batch, work_claim: { claim_id: UUID, fence: 1, lease_key: key } }),
      /storage_job_input_invalid/, `${key.slice(0, 14)}: a malformed key must stay refused`);
  }
});

// N5 (guard, green before and after): every credential prefix a migration
// issues as 'clued_<prefix>'|| is classified in credential-prefix.ts, so a new
// prefix cannot appear unclassified.
test("N5 every database-issued credential prefix is classified", async () => {
  const migrations = path.join(root, "supabase/migrations");
  const found = new Set();
  for (const name of (await readdir(migrations)).filter(name => name.endsWith(".sql")).sort()) {
    const sql = await readFile(path.join(migrations, name), "utf8");
    for (const match of sql.matchAll(/'clued_([a-z0-9]+)_'\s*\|\|/g)) found.add(match[1]);
  }
  const classes = prefix.CREDENTIAL_PREFIX_CLASSES;
  assert.deepEqual([...classes.dualAccepted].sort(), ["bnd", "lk", "p5s", "ses"]);
  assert.deepEqual([...classes.nodeSidePendingB7].sort(), ["brh", "brl", "ci", "hbc", "hbt", "rfo"]);
  // PR-3c switched these one-time prefixes in the same migration as PR-3b
  assert.deepEqual([...classes.oneTimeRenamed].sort(), ["apc", "ogr", "wch"]);
  assert.deepEqual([...classes.oneTimePendingB8].sort(), ["cft", "cpt", "cwt", "inv", "oaa", "srp", "wce", "wcm"]);
  assert.equal(prefix.CREDENTIAL_PREFIXES.length, 21, "the inventory holds every issued credential prefix once");
  assert.equal(new Set(prefix.CREDENTIAL_PREFIXES).size, prefix.CREDENTIAL_PREFIXES.length);
  const classified = new Set(prefix.CREDENTIAL_PREFIXES);
  assert.ok(found.size >= 21, `the migrations issue at least the 21 known prefixes (found ${[...found].sort().join(",")})`);
  assert.deepEqual([...found].filter(name => !classified.has(name)), [],
    "an unclassified credential prefix appeared in the migrations: classify it in credential-prefix.ts");
  for (const name of ["ses", "lk", "p5s", "bnd"]) assert.ok(found.has(name), `${name} is issued by the database`);
});

// N9 (PR-3b): the published discovery metadata names the new prefix as the one
// issued from now on and keeps the old prefix in the accepted list.
test("N9 discovery metadata publishes whimwren_bnd_ as the issued prefix", async () => {
  const worker = await loadContinuityWorker();
  const response = await worker.fetch(new Request("https://clued.example.invalid/v1/continuity/bootstrap", { method: "GET" }), allFlags, {});
  assert.equal(response.status, 200, "the bootstrap discovery document must be served");
  const auth = (await response.json()).authentication;
  assert.equal(auth.binding_token_prefix, "whimwren_bnd_", "binding_token_prefix must be the issued prefix");
  assert.deepEqual([...auth.binding_token_prefixes_accepted], ["whimwren_bnd_", "clued_bnd_"],
    "both prefixes stay accepted until B8");
});

// N1 and N2 drive the continuity.ts prefix branches themselves. The upstream
// (Supabase) is stubbed in-process so the only variable is the Binding prefix:
// an account-JWT path would be served (200) from the stub, a Binding gate
// refuses (401/403) before any network call.
async function withStubUpstream(run) {
  const previous = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    calls.push(url);
    const body = url.includes("/auth/v1/user") ? { id: UUID } : url.includes("clued_agent_bindings") ? [] : { status: "ok" };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  try { return await run(calls); } finally { globalThis.fetch = previous; }
}

test("N1 a whimwren_bnd_ Bearer is served like clued_bnd_ on a Binding-only entry", async () => {
  const worker = await loadContinuityWorker();
  const call = bearer => new Request("https://clued.example.invalid/mcp", { method: "POST",
    headers: { "content-type": "application/json", origin: "https://clued.example.invalid", authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "clued_p5_session_open", arguments: {} } }) });
  const [legacy, modern] = await withStubUpstream(async () => [
    await worker.fetch(call(legacyToken), allFlags, {}),
    await worker.fetch(call(publicToken), allFlags, {}),
  ]);
  const legacyBody = await legacy.text(), modernBody = await modern.text();
  // The old-prefix Bearer clears the Binding gate (what the RPC answers after
  // that, here 503 from the unset P5 gateway, is irrelevant to the prefix).
  assert.doesNotMatch(legacyBody, /revocable Agent Binding/,
    `the clued_bnd_ Bearer must clear the Binding gate (got ${legacy.status}: ${legacyBody})`);
  assert.equal(modern.status, legacy.status, `a new-prefix Binding token must be gated the same way (got ${modern.status}: ${modernBody})`);
  assert.equal(modernBody, legacyBody, "a whimwren_bnd_ Bearer must not be refused where clued_bnd_ is served");
  // tools/list must keep answering for both prefixes as well
  const served = {
    legacy: (await listTools(worker, allFlags, legacyToken)).map(tool => tool.name),
    modern: (await listTools(worker, allFlags, publicToken)).map(tool => tool.name),
  };
  assert.deepEqual(served.modern, served.legacy, "tools/list must be served for both prefixes");
});

test("N2 requireSupabaseUser and requireNativeBearer refuse a whimwren_bnd_ Bearer as a Binding (401)", async () => {
  const worker = await loadContinuityWorker();
  // GET /api/bindings: requireSupabaseUser -> 401 for a Binding token, no upstream call
  const bindings = bearer => new Request("https://clued.example.invalid/api/bindings", { method: "GET",
    headers: { origin: "https://clued.example.invalid", authorization: `Bearer ${bearer}` } });
  // POST /v1/context/policies/confirmation: requireNativeBearer -> 401 (and a denial log)
  const native = bearer => new Request("https://clued.example.invalid/v1/context/policies/confirmation", { method: "POST",
    headers: { "content-type": "application/json", origin: "https://clued.example.invalid", authorization: `Bearer ${bearer}` },
    body: JSON.stringify({}) });
  const [[legacyBindings, modernBindings, legacyNative, modernNative], calls] = await withStubUpstream(async calls => [
    await Promise.all([worker.fetch(bindings(legacyToken), allFlags, {}), worker.fetch(bindings(publicToken), allFlags, {}),
      worker.fetch(native(legacyToken), allFlags, {}), worker.fetch(native(publicToken), allFlags, {})]), calls]);
  assert.equal(legacyBindings.status, 401, "a clued_bnd_ Bearer is refused as a Binding, never read as an account JWT");
  assert.equal(modernBindings.status, 401, "a whimwren_bnd_ Bearer must be refused as a Binding, not read as an account JWT");
  assert.equal(legacyNative.status, 401, "a clued_bnd_ Bearer is refused on a Native-only route");
  assert.equal(modernNative.status, 401, "a whimwren_bnd_ Bearer must be refused on a Native-only route");
  assert.deepEqual(calls.filter(url => url.includes("/auth/v1/user")), [],
    "no Binding token of either prefix may be forwarded to /auth/v1/user");
});
