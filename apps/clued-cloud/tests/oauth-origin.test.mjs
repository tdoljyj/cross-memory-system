import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build, stop } from "esbuild";
import { readWranglerConfig } from "../scripts/projection-postflight.mjs";
import { ISSUER_SLOTS, OAuthOriginConfigurationError, selectOAuthOrigin } from "../worker/oauth-origin.mjs";

const old = "https://clued.pixelgrav.com";
const current = "https://kooyumi.pixelgrav.com";
test("production binds the reviewed separate OAuth namespaces and exact new origin", async () => {
  // Read as Wrangler reads it (JSONC), like every release-path reader (Fable 1121 §7).
  const config = await readWranglerConfig(fileURLToPath(new URL("../wrangler.production.jsonc", import.meta.url)));
  assert.equal(config.vars.WHIMWREN_ALT_OAUTH_ORIGIN, current);
  // Task 99015598: the two console plain-text vars of clued-cloud now travel in the config, in the exact shape
  // worker/delegated-oauth.ts:40,47-48 and worker/oauth-origin.mjs:33-34 require.
  assert.equal(config.vars.WHIMWREN_DELEGATED_OAUTH_V12, "true");
  assert.equal(config.vars.WHIMWREN_OAUTH_ORIGIN, old);
  assert.notEqual(config.vars.WHIMWREN_OAUTH_ORIGIN, config.vars.WHIMWREN_ALT_OAUTH_ORIGIN);
  const oldBindings = config.kv_namespaces.filter(binding => binding.binding === "OAUTH_KV");
  const newBindings = config.kv_namespaces.filter(binding => binding.binding === "WHIMWREN_ALT_OAUTH_KV");
  assert.equal(oldBindings.length, 1);
  assert.equal(newBindings.length, 1);
  assert.equal(oldBindings[0].id, "d7e56a5789854d42b191333d8b545a97");
  assert.equal(newBindings[0].id, "84dba66392314bbf82856574f85122fc");
  assert.notEqual(newBindings[0].id, oldBindings[0].id);
});

// Task 99015598 case 7: the real production vars go through the two selectors the Worker itself runs:
// delegatedOAuthEnabled (worker/delegated-oauth.ts:40, the reason continuity.ts:313 fell back to /auth/v1) and
// selectOAuthOrigin (worker/oauth-origin.mjs:22). The built bundle is the pinned provider code, not a copy.
test("the real production vars enable delegated OAuth and select both reviewed origins", async () => {
  const config = await readWranglerConfig(fileURLToPath(new URL("../wrangler.production.jsonc", import.meta.url)));
  const dir = await mkdtemp(path.join(os.tmpdir(), "clued-oauth-flag-"));
  await build({ entryPoints: [fileURLToPath(new URL("../worker/delegated-oauth.ts", import.meta.url))], outdir: dir, bundle: true,
    platform: "node", format: "esm", outExtension: { ".js": ".mjs" },
    plugins: [{ name: "worker-runtime-only", setup(b) {
      b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "worker-runtime", namespace: "test-runtime" }));
      b.onLoad({ filter: /.*/, namespace: "test-runtime" }, () => ({ contents: "export class WorkerEntrypoint {}" }));
    } }] });
  stop();
  const { delegatedOAuthEnabled } = await import(pathToFileURL(path.join(dir, "delegated-oauth.mjs")).href);
  const env = { ...config.vars, WHIMWREN_AUTHORIZATION_ISSUER_TOKEN: "fixture-issuer-token", OAUTH_KV: storage(),
    WHIMWREN_ALT_AUTHORIZATION_ISSUER_TOKEN: "fixture-alt-issuer-token", WHIMWREN_ALT_OAUTH_KV: storage() };
  assert.equal(delegatedOAuthEnabled(env), true, "WHIMWREN_DELEGATED_OAUTH_V12 must be the exact string true");
  const alt = selectOAuthOrigin(request(current), env);
  assert.equal(alt.WHIMWREN_OAUTH_ORIGIN, current);
  assert.equal(alt.OAUTH_KV, env.WHIMWREN_ALT_OAUTH_KV);
  const canonical = selectOAuthOrigin(request(old), env);
  assert.equal(canonical, env);
  assert.equal(canonical.WHIMWREN_OAUTH_ORIGIN, old);
});
const request = (origin, path = "/mcp", init) => new Request(origin + path, init);
const storage = () => Object.freeze(Object.fromEntries(["get", "put", "delete", "list"].map(name =>
  [name, () => { throw new Error("selector must not access storage"); }])));
function environment() {
  return Object.freeze({
    WHIMWREN_OAUTH_ORIGIN: old,
    WHIMWREN_AUTHORIZATION_ISSUER_TOKEN: "old-private-issuer-token",
    OAUTH_KV: storage(),
    WHIMWREN_ALT_OAUTH_ORIGIN: current,
    WHIMWREN_ALT_AUTHORIZATION_ISSUER_TOKEN: "new-private-issuer-token",
    WHIMWREN_ALT_OAUTH_KV: storage(),
    SUPABASE_URL: "https://same-project.supabase.co",
    untouched: Object.freeze({ marker: true }),
  });
}
function configurationError(operation, env) {
  assert.throws(operation, error => {
    assert.ok(error instanceof OAuthOriginConfigurationError);
    assert.equal(error.message, "kooyumi_oauth_configuration_invalid");
    assert.equal(error.code, error.message);
    assert.equal(error.cause, undefined);
    const diagnostic = String(error) + error.stack + JSON.stringify(error);
    for (const secret of [env.WHIMWREN_AUTHORIZATION_ISSUER_TOKEN, env.WHIMWREN_ALT_AUTHORIZATION_ISSUER_TOKEN]) {
      if (typeof secret === "string" && secret.trim()) assert.ok(!diagnostic.includes(secret));
    }
    return true;
  });
}

test("the new origin gets an independent scoped environment without mutating the original", () => {
  const env = environment();
  const scoped = selectOAuthOrigin(request(current), env);
  assert.notEqual(scoped, env);
  assert.deepEqual(Object.keys(scoped), Object.keys(env));
  assert.equal(scoped.WHIMWREN_OAUTH_ORIGIN, current);
  assert.equal(scoped.WHIMWREN_AUTHORIZATION_ISSUER_TOKEN, env.WHIMWREN_ALT_AUTHORIZATION_ISSUER_TOKEN);
  assert.equal(scoped.OAUTH_KV, env.WHIMWREN_ALT_OAUTH_KV);
  assert.equal(env.WHIMWREN_OAUTH_ORIGIN, old);
  assert.notEqual(env.OAUTH_KV, scoped.OAUTH_KV);
  for (const key of Object.keys(env).filter(key => !["WHIMWREN_OAUTH_ORIGIN", "WHIMWREN_AUTHORIZATION_ISSUER_TOKEN", "OAUTH_KV"].includes(key))) {
    assert.equal(scoped[key], env[key]);
  }
});

test("the existing and unknown origins retain the exact original environment", () => {
  const env = environment();
  for (const origin of [old, "https://other.pixelgrav.com", "http://kooyumi.pixelgrav.com", "https://kooyumi.pixelgrav.com.evil.test"]) {
    assert.equal(selectOAuthOrigin(request(origin), env), env);
  }
});

test("without an optional origin the existing behavior is unchanged", () => {
  for (const configured of [undefined, ""]) {
    const env = { ...environment(), WHIMWREN_ALT_OAUTH_ORIGIN: configured };
    for (const origin of [old, current, "https://other.test"]) assert.equal(selectOAuthOrigin(request(origin), env), env);
  }
});

test("query parameters, headers and paths cannot select another issuer", () => {
  const env = environment();
  const untrusted = request("https://other.test", "/oauth/token?issuer=" + encodeURIComponent(current), {
    headers: { host: "kooyumi.pixelgrav.com", origin: current, "x-forwarded-host": "kooyumi.pixelgrav.com" },
  });
  assert.equal(selectOAuthOrigin(untrusted, env), env);
  for (const path of ["/", "/oauth/token", "/.well-known/oauth-protected-resource/mcp", "/mcp?issuer=" + encodeURIComponent(old)]) {
    assert.equal(selectOAuthOrigin(request(current, path), env).WHIMWREN_OAUTH_ORIGIN, current);
  }
});

test("the new origin requires its own nonempty issuer token", () => {
  for (const token of [undefined, "", "   ", 42, environment().WHIMWREN_AUTHORIZATION_ISSUER_TOKEN]) {
    const env = { ...environment(), WHIMWREN_ALT_AUTHORIZATION_ISSUER_TOKEN: token };
    configurationError(() => selectOAuthOrigin(request(current), env), env);
    assert.equal(selectOAuthOrigin(request(old), env), env);
    assert.equal(selectOAuthOrigin(request("https://other.test"), env), env);
  }
});

test("the new origin requires its own complete KV binding", () => {
  const base = environment();
  for (const binding of [undefined, null, {}, { get() {}, put() {}, delete() {} }, "not-a-binding", base.OAUTH_KV]) {
    const env = { ...base, WHIMWREN_ALT_OAUTH_KV: binding };
    configurationError(() => selectOAuthOrigin(request(current), env), env);
    assert.equal(selectOAuthOrigin(request(old), env), env);
  }
});

test("only an exact HTTPS origin may enable the optional issuer", () => {
  for (const configured of [current + "/", current + "/path", current + "?query=1", current + "#fragment", "https://user:password@kooyumi.pixelgrav.com", "https://KOOYUMI.pixelgrav.com", "http://kooyumi.pixelgrav.com"]) {
    const env = { ...environment(), WHIMWREN_ALT_OAUTH_ORIGIN: configured };
    configurationError(() => selectOAuthOrigin(request(new URL(configured).origin), env), env);
    assert.equal(selectOAuthOrigin(request(old), env), env);
  }
});

test("an invalid optional address cannot redirect the existing issuer or enable an unknown host", () => {
  for (const configured of ["invalid", "//kooyumi.pixelgrav.com", 42]) {
    const env = { ...environment(), WHIMWREN_ALT_OAUTH_ORIGIN: configured };
    for (const origin of [old, current, "https://other.test"]) assert.equal(selectOAuthOrigin(request(origin), env), env);
  }
});

test("configuring the existing origin leaves the optional issuer disabled", () => {
  for (const configured of [old, old + "/"]) {
    const env = { ...environment(), WHIMWREN_ALT_OAUTH_ORIGIN: configured,
      WHIMWREN_ALT_AUTHORIZATION_ISSUER_TOKEN: undefined, WHIMWREN_ALT_OAUTH_KV: undefined };
    for (const origin of [old, current, "https://other.test"]) assert.equal(selectOAuthOrigin(request(origin), env), env);
  }
});

test("bad new-origin dependencies are never read by existing or unknown origins", () => {
  const env = { WHIMWREN_OAUTH_ORIGIN: old, WHIMWREN_ALT_OAUTH_ORIGIN: current };
  for (const key of ["WHIMWREN_ALT_AUTHORIZATION_ISSUER_TOKEN", "WHIMWREN_ALT_OAUTH_KV"]) {
    Object.defineProperty(env, key, { get() { throw new Error("new-origin dependencies must stay unused"); } });
  }
  assert.equal(selectOAuthOrigin(request(old), env), env);
  assert.equal(selectOAuthOrigin(request("https://other.test"), env), env);
});

// 489152fa B6 PR-6a: the third issuer slot (whimwren.com) stays inert until its three variables are configured.
const com = "https://whimwren.com";
function comEnvironment(changes = {}) {
  return { ...environment(),
    WHIMWREN_COM_OAUTH_ORIGIN: com,
    WHIMWREN_COM_AUTHORIZATION_ISSUER_TOKEN: "com-private-issuer-token",
    WHIMWREN_COM_OAUTH_KV: storage(), ...changes };
}

test("ISSUER_SLOTS is the single table of the three issuer slots and their variable names", () => {
  assert.ok(Array.isArray(ISSUER_SLOTS) && Object.isFrozen(ISSUER_SLOTS));
  assert.deepEqual(ISSUER_SLOTS.map(slot => [slot.origin, slot.token, slot.kv]), [
    ["WHIMWREN_OAUTH_ORIGIN", "WHIMWREN_AUTHORIZATION_ISSUER_TOKEN", "OAUTH_KV"],
    ["WHIMWREN_ALT_OAUTH_ORIGIN", "WHIMWREN_ALT_AUTHORIZATION_ISSUER_TOKEN", "WHIMWREN_ALT_OAUTH_KV"],
    ["WHIMWREN_COM_OAUTH_ORIGIN", "WHIMWREN_COM_AUTHORIZATION_ISSUER_TOKEN", "WHIMWREN_COM_OAUTH_KV"],
  ]);
  for (const slot of ISSUER_SLOTS) assert.ok(Object.isFrozen(slot));
});

test("the whimwren.com slot gets an independent scoped environment without mutating the original", () => {
  const env = comEnvironment();
  const scoped = selectOAuthOrigin(request(com), env);
  assert.notEqual(scoped, env);
  assert.deepEqual(Object.keys(scoped), Object.keys(env));
  assert.equal(scoped.WHIMWREN_OAUTH_ORIGIN, com);
  assert.equal(scoped.WHIMWREN_AUTHORIZATION_ISSUER_TOKEN, env.WHIMWREN_COM_AUTHORIZATION_ISSUER_TOKEN);
  assert.equal(scoped.OAUTH_KV, env.WHIMWREN_COM_OAUTH_KV);
  assert.equal(env.WHIMWREN_OAUTH_ORIGIN, old);
  assert.notEqual(scoped.OAUTH_KV, env.OAUTH_KV);
  assert.notEqual(scoped.OAUTH_KV, env.WHIMWREN_ALT_OAUTH_KV);
  for (const key of Object.keys(env).filter(key => !["WHIMWREN_OAUTH_ORIGIN", "WHIMWREN_AUTHORIZATION_ISSUER_TOKEN", "OAUTH_KV"].includes(key))) {
    assert.equal(scoped[key], env[key]);
  }
  assert.equal(selectOAuthOrigin(request(old), env), env);
  assert.equal(selectOAuthOrigin(request(current), env).WHIMWREN_OAUTH_ORIGIN, current);
});

test("a broken whimwren.com token or KV only takes the whimwren.com origin offline", () => {
  const base = comEnvironment();
  for (const token of [undefined, "", "   ", 42, base.WHIMWREN_AUTHORIZATION_ISSUER_TOKEN, base.WHIMWREN_ALT_AUTHORIZATION_ISSUER_TOKEN]) {
    const env = { ...base, WHIMWREN_COM_AUTHORIZATION_ISSUER_TOKEN: token };
    configurationError(() => selectOAuthOrigin(request(com), env), env);
    assert.equal(selectOAuthOrigin(request(old), env), env);
    assert.equal(selectOAuthOrigin(request(current), env).WHIMWREN_OAUTH_ORIGIN, current);
    assert.equal(selectOAuthOrigin(request("https://other.test"), env), env);
  }
  for (const binding of [undefined, null, {}, { get() {}, put() {}, delete() {} }, "not-a-binding", base.OAUTH_KV, base.WHIMWREN_ALT_OAUTH_KV]) {
    const env = { ...base, WHIMWREN_COM_OAUTH_KV: binding };
    configurationError(() => selectOAuthOrigin(request(com), env), env);
    assert.equal(selectOAuthOrigin(request(old), env), env);
    assert.equal(selectOAuthOrigin(request(current), env).WHIMWREN_OAUTH_ORIGIN, current);
  }
});

test("a whimwren.com slot reusing another slot origin or a non-exact origin is never enabled", () => {
  const envWithPrimaryOrigin = comEnvironment({ WHIMWREN_COM_OAUTH_ORIGIN: old });
  assert.equal(selectOAuthOrigin(request(old), envWithPrimaryOrigin), envWithPrimaryOrigin);
  const envWithAltOrigin = comEnvironment({ WHIMWREN_COM_OAUTH_ORIGIN: current });
  assert.equal(selectOAuthOrigin(request(current), envWithAltOrigin).WHIMWREN_AUTHORIZATION_ISSUER_TOKEN,
    envWithAltOrigin.WHIMWREN_ALT_AUTHORIZATION_ISSUER_TOKEN);
  for (const configured of [com + "/", com + "/path", com + "?query=1", com + "#fragment", "http://whimwren.com", "https://WHIMWREN.com"]) {
    const env = comEnvironment({ WHIMWREN_COM_OAUTH_ORIGIN: configured });
    configurationError(() => selectOAuthOrigin(request(new URL(configured).origin), env), env);
    assert.equal(selectOAuthOrigin(request(old), env), env);
    assert.equal(selectOAuthOrigin(request(current), env).WHIMWREN_OAUTH_ORIGIN, current);
  }
});

test("with none of the whimwren.com variables set every selector output is unchanged", () => {
  for (const changes of [{}, { WHIMWREN_COM_OAUTH_ORIGIN: undefined }, { WHIMWREN_COM_OAUTH_ORIGIN: "" },
    { WHIMWREN_COM_OAUTH_ORIGIN: undefined, WHIMWREN_COM_AUTHORIZATION_ISSUER_TOKEN: undefined, WHIMWREN_COM_OAUTH_KV: undefined }]) {
    const env = { ...environment(), ...changes };
    assert.equal(selectOAuthOrigin(request(old), env), env);
    const alt = selectOAuthOrigin(request(current), env);
    assert.deepEqual(Object.keys(alt), Object.keys(env));
    assert.equal(alt.WHIMWREN_OAUTH_ORIGIN, current);
    assert.equal(alt.WHIMWREN_AUTHORIZATION_ISSUER_TOKEN, env.WHIMWREN_ALT_AUTHORIZATION_ISSUER_TOKEN);
    assert.equal(alt.OAUTH_KV, env.WHIMWREN_ALT_OAUTH_KV);
    assert.equal(selectOAuthOrigin(request(com), env), env);
  }
});
