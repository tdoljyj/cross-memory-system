import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build, stop } from "esbuild";
import { readWranglerConfig } from "../scripts/projection-postflight.mjs";
import { ISSUER_SLOTS, OAuthOriginConfigurationError, SELECTED_ISSUER, selectOAuthOrigin } from "../worker/oauth-origin.mjs";

// 489152fa B8-I: whimwren.com is the only issuer slot. The two retired domains are kept here only
// to prove that they no longer select an issuer.
const com = "https://whimwren.com";
const retiredPrimary = "https://clued.pixelgrav.com";
const retiredAlt = "https://kooyumi.pixelgrav.com";
const SELECTED = ["WHIMWREN_OAUTH_ORIGIN", "WHIMWREN_AUTHORIZATION_ISSUER_TOKEN", "OAUTH_KV"];

test("production binds only the whimwren.com issuer slot with its own reviewed namespace", async () => {
  // Read as Wrangler reads it (JSONC), like every release-path reader (Fable 1121 §7).
  const config = await readWranglerConfig(fileURLToPath(new URL("../wrangler.production.jsonc", import.meta.url)));
  assert.equal(config.vars.WHIMWREN_DELEGATED_OAUTH_V12, "true");
  assert.equal(config.vars.WHIMWREN_COM_OAUTH_ORIGIN, com);
  for (const name of ["WHIMWREN_OAUTH_ORIGIN", "WHIMWREN_ALT_OAUTH_ORIGIN"]) assert.ok(!Object.hasOwn(config.vars, name), name);
  const bindings = config.kv_namespaces.map(binding => binding.binding);
  assert.deepEqual(bindings.filter(name => /OAUTH_KV$/.test(name)), ["WHIMWREN_COM_OAUTH_KV"]);
  assert.equal(config.kv_namespaces.find(binding => binding.binding === "WHIMWREN_COM_OAUTH_KV").id,
    "eecfdc365fd54653baa77e6b33c3c7cc");
});

// Task 99015598 case 7: the real production vars go through the two selectors the Worker itself runs:
// delegatedOAuthEnabled and selectOAuthOrigin. The built bundle is the pinned provider code, not a copy.
test("the real production vars enable delegated OAuth and select the whimwren.com issuer", async () => {
  const config = await readWranglerConfig(fileURLToPath(new URL("../wrangler.production.jsonc", import.meta.url)));
  const dir = await mkdtemp(path.join(os.tmpdir(), "whimwren-oauth-flag-"));
  await build({ entryPoints: [fileURLToPath(new URL("../worker/delegated-oauth.ts", import.meta.url))], outdir: dir, bundle: true,
    platform: "node", format: "esm", outExtension: { ".js": ".mjs" },
    plugins: [{ name: "worker-runtime-only", setup(b) {
      b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "worker-runtime", namespace: "test-runtime" }));
      b.onLoad({ filter: /.*/, namespace: "test-runtime" }, () => ({ contents: "export class WorkerEntrypoint {}" }));
    } }] });
  stop();
  const { delegatedOAuthEnabled } = await import(pathToFileURL(path.join(dir, "delegated-oauth.mjs")).href);
  const env = { ...config.vars, WHIMWREN_COM_AUTHORIZATION_ISSUER_TOKEN: "fixture-com-issuer-token", WHIMWREN_COM_OAUTH_KV: storage() };
  assert.equal(delegatedOAuthEnabled(env), true, "WHIMWREN_DELEGATED_OAUTH_V12 must be the exact string true");
  const selected = selectOAuthOrigin(request(com), env);
  assert.equal(selected.WHIMWREN_OAUTH_ORIGIN, com);
  assert.equal(selected.WHIMWREN_AUTHORIZATION_ISSUER_TOKEN, env.WHIMWREN_COM_AUTHORIZATION_ISSUER_TOKEN);
  assert.equal(selected.OAUTH_KV, env.WHIMWREN_COM_OAUTH_KV);
  for (const origin of [retiredPrimary, retiredAlt, "https://dev.whimwren.com"]) {
    const other = selectOAuthOrigin(request(origin), env);
    for (const key of SELECTED) assert.ok(!Object.hasOwn(other, key), `${origin} ${key}`);
  }
});

const request = (origin, path = "/mcp", init) => new Request(origin + path, init);
const storage = () => Object.freeze(Object.fromEntries(["get", "put", "delete", "list"].map(name =>
  [name, () => { throw new Error("selector must not access storage"); }])));
// A deployment after B8-I: the whimwren.com slot, plus what a `wrangler deploy --keep-vars` and the
// retained secrets may still leave behind from the retired slots.
function environment(changes = {}) {
  return { WHIMWREN_COM_OAUTH_ORIGIN: com,
    WHIMWREN_COM_AUTHORIZATION_ISSUER_TOKEN: "com-private-issuer-token",
    WHIMWREN_COM_OAUTH_KV: storage(),
    WHIMWREN_OAUTH_ORIGIN: retiredPrimary,
    WHIMWREN_AUTHORIZATION_ISSUER_TOKEN: "retired-private-issuer-token",
    WHIMWREN_ALT_OAUTH_ORIGIN: retiredAlt,
    WHIMWREN_ALT_AUTHORIZATION_ISSUER_TOKEN: "retired-alt-private-issuer-token",
    SUPABASE_URL: "https://same-project.supabase.co",
    untouched: Object.freeze({ marker: true }), ...changes };
}
function configurationError(operation, env) {
  assert.throws(operation, error => {
    assert.ok(error instanceof OAuthOriginConfigurationError);
    assert.equal(error.message, "whimwren_oauth_configuration_invalid");
    assert.equal(error.code, error.message);
    assert.equal(error.cause, undefined);
    const diagnostic = String(error) + error.stack + JSON.stringify(error);
    for (const secret of [env.WHIMWREN_COM_AUTHORIZATION_ISSUER_TOKEN, env.WHIMWREN_AUTHORIZATION_ISSUER_TOKEN]) {
      if (typeof secret === "string" && secret.trim()) assert.ok(!diagnostic.includes(secret));
    }
    return true;
  });
}
function assertUnselected(scoped, env) {
  assert.notEqual(scoped, env);
  for (const key of SELECTED) assert.ok(!Object.hasOwn(scoped, key), key);
  for (const key of Object.keys(env).filter(key => !SELECTED.includes(key))) assert.equal(scoped[key], env[key]);
}

test("ISSUER_SLOTS is the single table and whimwren.com is its only issuer slot", () => {
  assert.ok(Array.isArray(ISSUER_SLOTS) && Object.isFrozen(ISSUER_SLOTS));
  assert.deepEqual(ISSUER_SLOTS.map(slot => [slot.key, slot.origin, slot.token, slot.kv, slot.reviewedOrigin, slot.canonical]), [
    ["com", "WHIMWREN_COM_OAUTH_ORIGIN", "WHIMWREN_COM_AUTHORIZATION_ISSUER_TOKEN", "WHIMWREN_COM_OAUTH_KV", com, true],
  ]);
  for (const slot of ISSUER_SLOTS) assert.ok(Object.isFrozen(slot));
  assert.deepEqual([SELECTED_ISSUER.origin, SELECTED_ISSUER.token, SELECTED_ISSUER.kv], SELECTED);
});

test("whimwren.com selects exactly its own token and KV without mutating the original", () => {
  const env = environment();
  const scoped = selectOAuthOrigin(request(com), env);
  assert.notEqual(scoped, env);
  assert.equal(scoped.WHIMWREN_OAUTH_ORIGIN, com);
  assert.equal(scoped.WHIMWREN_AUTHORIZATION_ISSUER_TOKEN, "com-private-issuer-token");
  assert.equal(scoped.OAUTH_KV, env.WHIMWREN_COM_OAUTH_KV);
  assert.equal(env.WHIMWREN_OAUTH_ORIGIN, retiredPrimary);
  assert.equal(env.WHIMWREN_AUTHORIZATION_ISSUER_TOKEN, "retired-private-issuer-token");
  for (const key of Object.keys(env).filter(key => !SELECTED.includes(key))) assert.equal(scoped[key], env[key]);
});

test("whimwren.com selects the same issuer whether or not the retired values are still deployed", () => {
  const bare = environment({ WHIMWREN_OAUTH_ORIGIN: undefined, WHIMWREN_AUTHORIZATION_ISSUER_TOKEN: undefined,
    WHIMWREN_ALT_OAUTH_ORIGIN: undefined, WHIMWREN_ALT_AUTHORIZATION_ISSUER_TOKEN: undefined });
  for (const key of Object.keys(bare)) if (bare[key] === undefined) delete bare[key];
  for (const env of [environment(), bare, environment({ OAUTH_KV: storage() })]) {
    const scoped = selectOAuthOrigin(request(com), env);
    assert.equal(scoped.WHIMWREN_OAUTH_ORIGIN, com);
    assert.equal(scoped.WHIMWREN_AUTHORIZATION_ISSUER_TOKEN, env.WHIMWREN_COM_AUTHORIZATION_ISSUER_TOKEN);
    assert.equal(scoped.OAUTH_KV, env.WHIMWREN_COM_OAUTH_KV);
  }
});

test("a deployed WHIMWREN_OAUTH_ORIGIN never short-circuits to the retired token or KV", () => {
  // Even a stale primary origin equal to the request origin selects nothing of its own.
  const env = environment({ OAUTH_KV: storage() });
  assertUnselected(selectOAuthOrigin(request(retiredPrimary), env), env);
  const aimed = environment({ WHIMWREN_OAUTH_ORIGIN: com, OAUTH_KV: storage() });
  const scoped = selectOAuthOrigin(request(com), aimed);
  assert.equal(scoped.WHIMWREN_AUTHORIZATION_ISSUER_TOKEN, aimed.WHIMWREN_COM_AUTHORIZATION_ISSUER_TOKEN);
  assert.equal(scoped.OAUTH_KV, aimed.WHIMWREN_COM_OAUTH_KV);
});

test("the retired domains, the web alias and unknown origins get no issuer", () => {
  const env = environment({ OAUTH_KV: storage() });
  for (const origin of [retiredPrimary, retiredAlt, "https://dev.whimwren.com", "https://other.test",
    "http://whimwren.com", "https://whimwren.com.evil.test"]) {
    assertUnselected(selectOAuthOrigin(request(origin), env), env);
  }
});

test("query parameters, headers and paths cannot select an issuer", () => {
  const env = environment();
  const untrusted = request("https://other.test", "/oauth/token?issuer=" + encodeURIComponent(com), {
    headers: { host: "whimwren.com", origin: com, "x-forwarded-host": "whimwren.com" },
  });
  assertUnselected(selectOAuthOrigin(untrusted, env), env);
  for (const path of ["/", "/oauth/token", "/.well-known/oauth-protected-resource/mcp", "/mcp?issuer=" + encodeURIComponent(retiredPrimary)]) {
    assert.equal(selectOAuthOrigin(request(com, path), env).WHIMWREN_OAUTH_ORIGIN, com);
  }
});

test("a broken whimwren.com token or KV only takes the whimwren.com origin offline", () => {
  for (const token of [undefined, "", "   ", 42]) {
    const env = environment({ WHIMWREN_COM_AUTHORIZATION_ISSUER_TOKEN: token });
    configurationError(() => selectOAuthOrigin(request(com), env), env);
    assertUnselected(selectOAuthOrigin(request("https://dev.whimwren.com"), env), env);
    assertUnselected(selectOAuthOrigin(request(retiredPrimary), env), env);
  }
  for (const binding of [undefined, null, {}, { get() {}, put() {}, delete() {} }, "not-a-binding"]) {
    const env = environment({ WHIMWREN_COM_OAUTH_KV: binding });
    configurationError(() => selectOAuthOrigin(request(com), env), env);
    assertUnselected(selectOAuthOrigin(request("https://other.test"), env), env);
  }
});

test("only an exact HTTPS origin may enable the whimwren.com issuer", () => {
  for (const configured of [com + "/", com + "/path", com + "?query=1", com + "#fragment", "http://whimwren.com",
    "https://WHIMWREN.com", "https://user:password@whimwren.com"]) {
    const env = environment({ WHIMWREN_COM_OAUTH_ORIGIN: configured });
    configurationError(() => selectOAuthOrigin(request(new URL(configured).origin), env), env);
    assertUnselected(selectOAuthOrigin(request("https://other.test"), env), env);
  }
  for (const configured of [undefined, "", "invalid", "//whimwren.com", 42]) {
    const env = environment({ WHIMWREN_COM_OAUTH_ORIGIN: configured });
    for (const origin of [com, retiredPrimary, "https://other.test"]) assertUnselected(selectOAuthOrigin(request(origin), env), env);
  }
});

test("the slot's dependencies are never read by other origins", () => {
  const env = { WHIMWREN_COM_OAUTH_ORIGIN: com };
  for (const key of ["WHIMWREN_COM_AUTHORIZATION_ISSUER_TOKEN", "WHIMWREN_COM_OAUTH_KV"]) {
    Object.defineProperty(env, key, { enumerable: false, get() { throw new Error("slot dependencies must stay unused"); } });
  }
  for (const origin of [retiredPrimary, retiredAlt, "https://other.test"]) {
    const scoped = selectOAuthOrigin(request(origin), env);
    for (const key of SELECTED) assert.ok(!Object.hasOwn(scoped, key), key);
  }
});
