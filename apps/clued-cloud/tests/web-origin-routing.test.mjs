import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { routeWebOrigin } from "../worker/web-origin-routing.mjs";
import { routeStorageOrigin } from "../worker/web-origin-routing.mjs";
import { selectOAuthOrigin } from "../worker/oauth-origin.mjs";

const legacy = "https://clued.pixelgrav.com";
const web = "https://kooyumi.pixelgrav.com";
const env = { WHIMWREN_OAUTH_ORIGIN: legacy, WHIMWREN_WEB_ORIGINS: web };

test("an alias serves Native requests while callback sessions stay on their registered origin", async () => {
  const config = JSON.parse(await readFile(new URL("../wrangler.production.jsonc", import.meta.url), "utf8"));
  // 489152fa B8-I step 1: dev.whimwren.com is the remaining alias without an issuer of its own
  // (kooyomi.com played this part until its domain was retired).
  const alias = "https://dev.whimwren.com";
  // 489152fa B8-I step 2: the registered Google callback is on whimwren.com (kooyumi.pixelgrav.com is retired).
  const callbackOrigin = "https://whimwren.com";
  const production = { ...config.vars, WHIMWREN_STORAGE_GOOGLE_REDIRECT_URI: callbackOrigin + "/storage/google/callback" };
  assert.equal(selectOAuthOrigin(new Request(alias + "/"), production), production);
  for (const path of ["/", "/contexts", "/v1/records"]) {
    const request = new Request(alias + path, { method: "POST", body: "same-origin-body",
      headers: { authorization: "Bearer same-origin-session" } });
    const response = await routeWebOrigin(request, production, async received => {
      assert.equal(received, request);
      assert.equal(received.headers.get("authorization"), "Bearer same-origin-session");
      assert.equal(await received.text(), "same-origin-body");
      return new Response("native");
    });
    assert.equal(await response.text(), "native");
  }
  const unexpected = async () => { throw Error("protocol request must not reach Native handler"); };
  for (const path of ["/mcp", "/oauth/token", "/oauth/register"]) {
    const response = await routeWebOrigin(new Request(alias + path, { method: "POST", body: "secret" }), production, unexpected);
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("location"), null);
  }
  const metadata = await routeWebOrigin(new Request(alias + "/.well-known/oauth-authorization-server"), production, unexpected);
  assert.equal(metadata.status, 302);
  assert.equal(metadata.headers.get("location"), "https://whimwren.com/.well-known/oauth-authorization-server");
  for (const method of ["GET", "HEAD"]) {
    const storage = routeStorageOrigin(new Request(alias + "/storage/admin?source=alias", { method }), production);
    assert.equal(storage.status, 302);
    assert.equal(storage.headers.get("location"), callbackOrigin + "/storage/admin?source=alias");
  }
  const storageMutation = routeStorageOrigin(new Request(alias + "/storage/admin", { method: "POST", body: "private" }), production);
  assert.equal(storageMutation.status, 404);
  assert.equal(storageMutation.headers.get("location"), null);
  const authenticatedNavigation = routeStorageOrigin(new Request(alias + "/storage/admin", { headers: { authorization: "Bearer private" } }), production);
  assert.equal(authenticatedNavigation.status, 404);
  assert.equal(authenticatedNavigation.headers.get("location"), null);
});

test("explicit web origin serves Native pages and authenticated same-origin APIs", async () => {
  for (const path of ["/", "/contexts", "/v1/records", "/assets/app.js"]) {
    let received;
    const request = new Request(web + path, { headers: { authorization: "Bearer test-native-user" } });
    const response = await routeWebOrigin(request, env, async next => { received = next; return new Response("native"); });
    assert.equal(await response.text(), "native");
    assert.equal(received, request);
  }
});

test("legacy and unknown hosts stay under the existing OAuth origin evaluator", async () => {
  for (const origin of [legacy, "https://other.pixelgrav.com", "http://kooyumi.pixelgrav.com", "https://kooyumi.com"]) {
    const response = await routeWebOrigin(new Request(origin + "/"), env, async () => { throw Error("must not bypass original evaluator"); });
    assert.equal(response, null);
  }
});

test("web alias never creates an OAuth issuer or accepts MCP and OAuth protocol requests", async () => {
  for (const path of ["/mcp", "/mcp/", "/mcp/subroute", "/oauth/token", "/oauth/register", "/oauth/decision", "/%6f%61uth/token"]) {
    const response = await routeWebOrigin(new Request(web + path, { method: "POST", body: "secret-body" }), env, async () => { throw Error("protocol request reached Native handler"); });
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("location"), null);
  }
});

test("existing consent and Google callback pages navigate to their original origin", async () => {
  for (const path of ["/bindings", "/oauth/account", "/oauth/projects", "/oauth/connections", "/oauth/consent", "/storage/onboard", "/storage/google/callback", "/.well-known/oauth-authorization-server", "/v1/continuity/bootstrap", "/whimwren-agent.md", "/.well-known/whimwren-continuity"]) {
    const response = await routeWebOrigin(new Request(web + path + "?state=test"), env, async () => { throw Error("compatibility page changed origin"); });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), legacy + path + "?state=test");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  }
});

test("compatibility navigations never redirect mutation bodies", async () => {
  // 489152fa B6 PR-2: the whimwren_ contract path and both discovery paths are
  // compatibility navigations too, so a mutation there is refused like the rest.
  for (const path of ["/storage/onboard", "/whimwren-agent.md", "/.well-known/whimwren-continuity"]) for (const method of ["POST", "PUT", "DELETE"]) {
    const response = await routeWebOrigin(new Request(web + path, { method, body: "private-body" }), env, async () => { throw Error("unexpected mutation"); });
    assert.equal(response.status, 404, `${method} ${path}`);
    assert.equal(response.headers.get("location"), null, `${method} ${path}`);
  }
});

test("missing or malformed web origin configuration never enables an alias", async () => {
  for (const value of [undefined, "", "http://kooyumi.pixelgrav.com", web + "/", web + "/path", "not a URL"]) {
    assert.equal(await routeWebOrigin(new Request(web), { ...env, WHIMWREN_WEB_ORIGINS: value }, async () => { throw Error("invalid configuration admitted"); }), null);
  }
  assert.equal(await routeWebOrigin(new Request(web), { ...env, WHIMWREN_OAUTH_ORIGIN: "invalid" }, async () => { throw Error("missing canonical issuer admitted"); }), null);
});

// 489152fa B8-I step 1: clued.pixelgrav.com and kooyomi.com are no longer routed, and kooyomi.com,
// beamingface.com and dev.beamingface.com are no longer web aliases. 489152fa B8-I step 2:
// kooyumi.pixelgrav.com loses its route and its alias entry the same way; its alt issuer slot is parked
// like the primary one (the issuer variables themselves are unchanged and nothing moves to the com slot).
test("the retired domains, kooyumi.pixelgrav.com included, are neither routed nor admitted and the parked slots keep their variables", async () => {
  const config = JSON.parse(await readFile(new URL("../wrangler.production.jsonc", import.meta.url), "utf8"));
  const com = "https://whimwren.com";
  const production = { ...config.vars, WHIMWREN_STORAGE_GOOGLE_REDIRECT_URI: com + "/storage/google/callback",
    WHIMWREN_AUTHORIZATION_ISSUER_TOKEN: "fixture-issuer-token", OAUTH_KV: storage(),
    WHIMWREN_ALT_AUTHORIZATION_ISSUER_TOKEN: "fixture-alt-issuer-token", WHIMWREN_ALT_OAUTH_KV: storage(),
    WHIMWREN_COM_AUTHORIZATION_ISSUER_TOKEN: "fixture-com-issuer-token", WHIMWREN_COM_OAUTH_KV: storage() };
  for (const host of ["clued.pixelgrav.com", "kooyomi.com", "kooyumi.pixelgrav.com", "beamingface.com", "dev.beamingface.com"]) {
    assert.ok(!config.routes.some(route => route.pattern === host), host);
  }
  // No credential moves: every issuer slot keeps its origin; only the routes and the aliases changed.
  assert.equal(config.vars.WHIMWREN_OAUTH_ORIGIN, legacy);
  assert.equal(config.vars.WHIMWREN_ALT_OAUTH_ORIGIN, web);
  assert.equal(config.vars.WHIMWREN_COM_OAUTH_ORIGIN, com);
  const unexpected = async () => { throw Error("a retired alias must not reach the Native handler"); };
  for (const origin of ["https://kooyomi.com", "https://beamingface.com", "https://dev.beamingface.com"]) {
    assert.ok(!production.WHIMWREN_WEB_ORIGINS.split(",").includes(origin), origin);
    assert.equal(selectOAuthOrigin(new Request(origin + "/"), production), production);
    for (const path of ["/", "/oauth/consent", "/.well-known/oauth-authorization-server", "/mcp"]) {
      assert.equal(await routeWebOrigin(new Request(origin + path), production, unexpected), null, origin + path);
    }
    assert.equal(routeStorageOrigin(new Request(origin + "/storage/admin"), production), null, origin);
  }
  // kooyumi.pixelgrav.com left the alias list, and no compatibility redirect or storage fallback targets it.
  assert.ok(!production.WHIMWREN_WEB_ORIGINS.split(",").includes(web));
  const devConsent = await routeWebOrigin(new Request("https://dev.whimwren.com/oauth/consent"), production, unexpected);
  assert.equal(devConsent.headers.get("location"), com + "/oauth/consent");
  // Parked alt slot: a request that still reached the Worker on that origin would select its own unchanged
  // credentials (never the com slot's) and would not be treated as an alias.
  const alt = selectOAuthOrigin(new Request(web + "/mcp"), production);
  assert.equal(alt.WHIMWREN_OAUTH_ORIGIN, web);
  assert.equal(alt.WHIMWREN_AUTHORIZATION_ISSUER_TOKEN, production.WHIMWREN_ALT_AUTHORIZATION_ISSUER_TOKEN);
  assert.equal(alt.OAUTH_KV, production.WHIMWREN_ALT_OAUTH_KV);
  for (const path of ["/", "/mcp", "/oauth/consent", "/.well-known/oauth-authorization-server", "/confirm/abc", "/v1/ci/scan-start"]) {
    assert.equal(await routeWebOrigin(new Request(web + path), alt, unexpected), null, path);
  }
  // Its storage navigations go to the registered whimwren.com callback origin, not back to itself.
  const parkedStorage = routeStorageOrigin(new Request(web + "/storage/admin"), production);
  assert.equal(parkedStorage.status, 302);
  assert.equal(parkedStorage.headers.get("location"), com + "/storage/admin");
});

// 489152fa B8-I step 1: the aliases' compatibility pages and the unset-callback storage fallback go to the
// canonical (whimwren.com) slot once it is configured; without it the previous target is kept.
test("compatibility redirects and the storage fallback follow the canonical slot, not the retired primary origin", async () => {
  const com = "https://whimwren.com", dev = "https://dev.whimwren.com";
  const withCom = { WHIMWREN_OAUTH_ORIGIN: legacy, WHIMWREN_COM_OAUTH_ORIGIN: com, WHIMWREN_WEB_ORIGINS: dev };
  const unexpected = async () => { throw Error("compatibility page reached the Native handler"); };
  for (const path of ["/oauth/consent", "/bindings", "/.well-known/oauth-authorization-server"]) {
    const response = await routeWebOrigin(new Request(dev + path + "?x=1"), withCom, unexpected);
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), com + path + "?x=1");
  }
  const fallback = routeStorageOrigin(new Request(dev + "/storage/admin"), withCom);
  assert.equal(fallback.status, 302);
  assert.equal(fallback.headers.get("location"), com + "/storage/admin");
  assert.equal(routeStorageOrigin(new Request(com + "/storage/admin"), withCom), null);
  // A missing or malformed canonical origin is ignored: the previous target is kept.
  for (const value of [undefined, "", com + "/", "http://whimwren.com", "invalid"]) {
    const env = { ...withCom, WHIMWREN_COM_OAUTH_ORIGIN: value };
    const response = await routeWebOrigin(new Request(dev + "/oauth/consent"), env, unexpected);
    assert.equal(response.headers.get("location"), legacy + "/oauth/consent");
    assert.equal(routeStorageOrigin(new Request(dev + "/storage/admin"), env).headers.get("location"), legacy + "/storage/admin");
  }
  // An explicit callback still wins over the fallback.
  const explicit = routeStorageOrigin(new Request(dev + "/storage/admin"),
    { ...withCom, WHIMWREN_STORAGE_GOOGLE_REDIRECT_URI: web + "/storage/google/callback" });
  assert.equal(explicit.headers.get("location"), web + "/storage/admin");
});

test("look-alike hosts of whimwren.com and of the retired beamingface.com aliases are not admitted", async () => {
  const config = JSON.parse(await readFile(new URL("../wrangler.production.jsonc", import.meta.url), "utf8"));
  const production = { ...config.vars };
  // 489152fa B8-I step 1: kooyomi.com, beamingface.com and dev.beamingface.com left the alias list;
  // step 2: kooyumi.pixelgrav.com left it and lost its route too.
  assert.deepEqual(production.WHIMWREN_WEB_ORIGINS.split(",").sort(), ["https://dev.whimwren.com"]);
  // ffef528b B6 PR-6b: whimwren.com left the web alias list because it is now the COM issuer.
  assert.deepEqual(config.routes.map(route => route.pattern).sort(), ["dev.whimwren.com", "whimwren.com"]);
  assert.ok(!config.routes.some(route => route.pattern === "www.beamingface.com"));
  for (const origin of ["https://beamingface.com", "https://dev.beamingface.com", "https://kooyomi.com",
    "https://www.beamingface.com", "https://beamingface.com.evil.test", "https://evilbeamingface.com",
    "https://prod.beamingface.com", "http://beamingface.com", "http://dev.beamingface.com", "https://beamingface.com:8443",
    "https://dev-beamingface.com", "https://beamingface.com.evil.com", "https://beamingface.com.",
    "https://x.dev.beamingface.com"]) {
    assert.equal(await routeWebOrigin(new Request(origin + "/"), production, async () => { throw Error("look-alike admitted"); }), null);
    assert.equal(routeStorageOrigin(new Request(origin + "/storage/admin"), production), null);
  }
  // A URL with credentials is refused by Request before any router can see it.
  assert.throws(() => new Request("https://beamingface.com@evil.test/"), TypeError);
});

// 489152fa B6 PR-6b: the whimwren.com issuer slot is now configured in the committed
// production config, so whimwren.com is a COM issuer and no longer a web alias, while
// dev.whimwren.com stays one.
test("the committed whimwren.com issuer slot takes whimwren.com out of the web aliases and admits its storage pages", async () => {
  const config = JSON.parse(await readFile(new URL("../wrangler.production.jsonc", import.meta.url), "utf8"));
  const com = "https://whimwren.com", dev = "https://dev.whimwren.com";
  // ffef528b B6 PR-6b: the slot is declared in the repository config; only the issuer
  // token stays out (the provisioning step generates it, never the repository).
  assert.equal(config.vars.WHIMWREN_COM_OAUTH_ORIGIN, com);
  assert.ok(!config.vars.WHIMWREN_WEB_ORIGINS.split(",").includes(com));
  assert.ok(config.vars.WHIMWREN_WEB_ORIGINS.split(",").includes(dev));
  assert.ok(config.kv_namespaces.some(binding => binding.binding === "WHIMWREN_COM_OAUTH_KV"
    && binding.id === "eecfdc365fd54653baa77e6b33c3c7cc"));
  const issuer = storage();
  const production = { ...config.vars, WHIMWREN_OAUTH_ORIGIN: legacy,
    WHIMWREN_COM_AUTHORIZATION_ISSUER_TOKEN: "fixture-com-issuer-token",
    WHIMWREN_COM_OAUTH_KV: issuer, WHIMWREN_AUTHORIZATION_ISSUER_TOKEN: "fixture-issuer-token", OAUTH_KV: storage(),
    WHIMWREN_ALT_AUTHORIZATION_ISSUER_TOKEN: "fixture-alt-issuer-token", WHIMWREN_ALT_OAUTH_KV: storage(),
    WHIMWREN_STORAGE_GOOGLE_REDIRECT_URI: com + "/storage/google/callback" };
  const scoped = selectOAuthOrigin(new Request(com + "/mcp"), production);
  assert.notEqual(scoped, production);
  assert.equal(scoped.WHIMWREN_OAUTH_ORIGIN, com);
  assert.equal(scoped.OAUTH_KV, issuer);
  const unexpected = async () => { throw Error("issuer request must not reach the web alias handler"); };
  assert.equal(await routeWebOrigin(new Request(com + "/"), scoped, unexpected), null);
  assert.equal(await routeWebOrigin(new Request(com + "/mcp"), scoped, unexpected), null);
  assert.equal(await routeWebOrigin(new Request(com + "/.well-known/oauth-authorization-server"), scoped, unexpected), null);
  // dev.whimwren.com stays a web alias; 489152fa B8-I step 1: its compatibility pages go to whimwren.com.
  const devNative = await routeWebOrigin(new Request(dev + "/"), production, async () => new Response("native"));
  assert.equal(await devNative.text(), "native");
  const devConsent = await routeWebOrigin(new Request(dev + "/oauth/consent?x=1"), production, unexpected);
  assert.equal(devConsent.status, 302);
  assert.equal(devConsent.headers.get("location"), com + "/oauth/consent?x=1");
  // whimwren.com's storage pages are admitted and kept on the registered callback origin.
  for (const page of ["/storage", "/storage/admin", "/storage/connections", "/storage/onboard", "/storage/google/callback"]) {
    const response = routeStorageOrigin(new Request(legacy + page + "?source=existing"), production);
    assert.equal(response.status, 302, page);
    assert.equal(response.headers.get("location"), com + page + "?source=existing");
    assert.equal(routeStorageOrigin(new Request(com + page), production), null);
  }
});

const storage = () => Object.freeze(Object.fromEntries(["get", "put", "delete", "list"].map(name =>
  [name, () => { throw new Error("router must not access storage"); }])));

test("dev.whimwren.com enters the existing whimwren-cloud Worker as a web alias while whimwren.com is the COM issuer", async () => {
  const config = JSON.parse(await readFile(new URL("../wrangler.production.jsonc", import.meta.url), "utf8"));
  // B5a (PR-B): the Worker is whimwren-cloud and its vars carry the WHIMWREN_ names.
  assert.equal(config.name, "whimwren-cloud");
  assert.ok(config.name.startsWith("whimwren-"));
  // 489152fa B8-I step 1 and step 2: no legacy custom domain remains (kooyumi.pixelgrav.com was the last), only the two new ones.
  const newRoutes = ["dev.whimwren.com", "whimwren.com"];
  assert.deepEqual(config.routes.map(route => route.pattern).sort(), newRoutes);
  for (const host of newRoutes) {
    assert.ok(config.routes.some(route => route.pattern === host && route.custom_domain === true), host);
  }
  // 489152fa B8-I step 2: the registered Google callback is on whimwren.com, no longer on kooyumi.pixelgrav.com.
  const callbackOrigin = "https://whimwren.com";
  const production = { ...config.vars, WHIMWREN_OAUTH_ORIGIN: legacy,
    WHIMWREN_STORAGE_GOOGLE_REDIRECT_URI: callbackOrigin + "/storage/google/callback" };
  // ffef528b B6 PR-6b: whimwren.com is no longer a web alias; it is the COM issuer.
  // 489152fa B8-I step 1: kooyomi.com and the two beamingface origins left too; step 2: kooyumi.pixelgrav.com
  // left as well. dev.whimwren.com stays one.
  assert.deepEqual(production.WHIMWREN_WEB_ORIGINS.split(",").sort(), ["https://dev.whimwren.com"]);
  assert.equal(production.WHIMWREN_COM_OAUTH_ORIGIN, "https://whimwren.com");
  assert.equal(production.WHIMWREN_ALT_OAUTH_ORIGIN, web);
  // Task 99015598: the main issuer address is now one of the config vars (it was a console plain-text var).
  assert.deepEqual(Object.keys(config.vars).filter(name => /ORIGIN|WEB_ORIGINS|MODEL_DOMAIN|WAKE_URL/.test(name)).sort(),
    ["WHIMWREN_ALT_OAUTH_ORIGIN", "WHIMWREN_COM_OAUTH_ORIGIN", "WHIMWREN_MODEL_DOMAIN_BOOTSTRAP_REQUEST_V1",
      "WHIMWREN_MODEL_DOMAIN_SOURCE_V1", "WHIMWREN_OAUTH_ORIGIN", "WHIMWREN_OWNER_NOTIFY_WAKE_URL", "WHIMWREN_WEB_ORIGINS"]);
  const unexpected = async () => { throw Error("request must not reach Native handler"); };
  // whimwren.com is an issuer now: it is not admitted as an alias and never reaches the Native handler.
  assert.equal(await routeWebOrigin(new Request("https://whimwren.com/"), production, async () => { throw Error("issuer admitted as alias"); }), null);
  // whimwren.com is a controlled issuer origin now (ISSUER_SLOTS) and, since B8-I step 2, also the
  // registered callback origin, so its storage pages are served where they are instead of redirected.
  assert.equal(routeStorageOrigin(new Request("https://whimwren.com/storage/admin"), production), null);
  for (const host of ["dev.whimwren.com"]) {
    const origin = "https://" + host;
    // No issuer of their own: the existing environment stays untouched.
    assert.equal(selectOAuthOrigin(new Request(origin + "/"), production), production);
    const home = new Request(origin + "/", { headers: { authorization: "Bearer same-origin-session" } });
    const native = await routeWebOrigin(home, production, async received => { assert.equal(received, home); return new Response("native"); });
    assert.equal(await native.text(), "native");
    // Consent, bootstrap and discovery go to the canonical whimwren.com origin (489152fa B8-I step 1:
    // no longer to the retired clued.pixelgrav.com).
    for (const path of ["/bindings", "/oauth/consent", "/v1/continuity/bootstrap", "/whimwren-agent.md", "/.well-known/whimwren-continuity", "/.well-known/oauth-authorization-server"]) {
      const response = await routeWebOrigin(new Request(origin + path + "?x=1"), production, unexpected);
      assert.equal(response.status, 302);
      assert.equal(response.headers.get("location"), "https://whimwren.com" + path + "?x=1");
    }
    // MCP and OAuth protocol endpoints never answer on the alias.
    for (const path of ["/mcp", "/mcp/", "/oauth/token", "/oauth/register", "/oauth/decision"]) {
      const response = await routeWebOrigin(new Request(origin + path, { method: "POST", body: "secret" }), production, unexpected);
      assert.equal(response.status, 404);
      assert.equal(response.headers.get("location"), null);
    }
    // Storage navigations keep the registered Google callback origin.
    const storage = routeStorageOrigin(new Request(origin + "/storage/admin?source=alias"), production);
    assert.equal(storage.status, 302);
    assert.equal(storage.headers.get("location"), callbackOrigin + "/storage/admin?source=alias");
  }
  for (const origin of ["https://www.whimwren.com", "https://whimwren.com.evil.test", "http://whimwren.com", "https://x.dev.whimwren.com"]) {
    assert.equal(await routeWebOrigin(new Request(origin + "/"), production, async () => { throw Error("look-alike admitted"); }), null);
    assert.equal(routeStorageOrigin(new Request(origin + "/storage/admin"), production), null);
  }
});
