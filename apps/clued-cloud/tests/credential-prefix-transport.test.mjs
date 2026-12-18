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
// prefixes; a wrong length or wrong alphabet is still refused, and issuance is
// unchanged in this release (PR-3b switches it).
test("N3 Binding credential rules accept both prefixes and keep issuance", async () => {
  assert.deepEqual([...prefix.BINDING_TOKEN_PREFIXES], ["whimwren_bnd_", "clued_bnd_"]);
  assert.equal(prefix.ISSUED_BINDING_TOKEN_PREFIX, "clued_bnd_");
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
  assert.match(oauth, /const bindingToken = `clued_bnd_\$\{randomHex\(\)\}`;/,
    "issuance still uses the old prefix in PR-3a (PR-3b switches it)");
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
    for (const pattern of lk) {
      const rule = new RegExp(pattern);
      assert.equal(rule.test(`clued_lk_${"a".repeat(64)}`), true, `${pattern} must keep accepting the old prefix`);
      assert.equal(rule.test(`clued_lk_${"a".repeat(63)}`), false, `${pattern} must refuse 63 hex`);
    }
    // The storage work_claim schema is the lease_key rule PR-3a widened; the
    // work-claims tool schemas stay old-prefix only this round (work-claims.ts
    // is owned by the in-flight PR, see the PR-3a report).
    assert.ok(lk.some(pattern => new RegExp(pattern).test(`whimwren_lk_${"b".repeat(64)}`)),
      "a published lease_key pattern must accept the new prefix");
    for (const pattern of lk.filter(pattern => new RegExp(pattern).test(`whimwren_lk_${"b".repeat(64)}`))) {
      const rule = new RegExp(pattern);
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
  assert.equal(prefix.CREDENTIAL_PREFIXES.length, 21, "the inventory holds every issued credential prefix once");
  assert.equal(new Set(prefix.CREDENTIAL_PREFIXES).size, prefix.CREDENTIAL_PREFIXES.length);
  const classified = new Set(prefix.CREDENTIAL_PREFIXES);
  assert.ok(found.size >= 21, `the migrations issue at least the 21 known prefixes (found ${[...found].sort().join(",")})`);
  assert.deepEqual([...found].filter(name => !classified.has(name)), [],
    "an unclassified credential prefix appeared in the migrations: classify it in credential-prefix.ts");
  for (const name of ["ses", "lk", "p5s", "bnd"]) assert.ok(found.has(name), `${name} is issued by the database`);
});

// N1 and N2 belong to continuity.ts, which is owned by the in-flight work-claims
// PR and is not edited by PR-3a (see the PR-3a report for the exact lines).
// They stay here, skipped, so the gap is visible and the assertions are ready.
test("N1 a whimwren_bnd_ Bearer is served on /mcp like clued_bnd_", {
  skip: "continuity.ts still reads only clued_bnd_ (:650, :1231, :3290 and the 7 BND regexes); owned by the work-claims PR, listed in the PR-3a report",
}, async () => {
  const worker = await loadContinuityWorker();
  const legacy = await listTools(worker, allFlags, legacyToken);
  const modern = await listTools(worker, allFlags, publicToken);
  assert.deepEqual(modern.map(tool => tool.name), legacy.map(tool => tool.name));
});

test("N2 requireSupabaseUser and requireNativeBearer refuse a whimwren_bnd_ Bearer as a Binding (401)", {
  skip: "continuity.ts:3290 and :1231 test only clued_bnd_; owned by the work-claims PR, listed in the PR-3a report",
}, async () => {
  const worker = await loadContinuityWorker();
  const request = bearer => new Request("https://clued.example.invalid/mcp", { method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
  const legacy = await worker.fetch(request(legacyToken), allFlags, {});
  const modern = await worker.fetch(request(publicToken), allFlags, {});
  assert.equal(legacy.status, 200);
  assert.equal(modern.status, legacy.status, "a new-prefix Binding token must not be read as an account JWT");
});
