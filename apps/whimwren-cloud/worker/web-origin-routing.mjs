import { AGENT_CONTRACT_PATH } from "./served-paths.mjs";
import { ISSUER_SLOTS } from "./oauth-origin.mjs";

const COMPATIBILITY_PAGES = new Set([
  "/bindings", "/oauth/account", "/oauth/projects", "/oauth/consent", "/oauth/connections",
  "/storage", "/storage/admin", "/storage/connections", "/storage/onboard", "/storage/google/callback",
  "/v1/continuity/bootstrap", AGENT_CONTRACT_PATH,
]);
const STORAGE_PAGES = new Set([
  "/storage", "/storage/admin", "/storage/connections", "/storage/onboard", "/storage/google/callback",
]);

function configuredOrigin(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value ? url.origin : null;
  } catch { return null; }
}

// 489152fa B8-I: the web aliases' compatibility pages and the storage fallback go to the
// canonical issuer slot's configured origin (whimwren.com), and only to it. The retired primary
// slot's WHIMWREN_OAUTH_ORIGIN is never a target, even if the deployment still carries it.
const CANONICAL_SLOT = ISSUER_SLOTS.find(slot => slot.canonical);

function canonicalWebOrigin(env) {
  return CANONICAL_SLOT ? configuredOrigin(env[CANONICAL_SLOT.origin]) : null;
}

function storageOrigin(env) {
  const value = env.WHIMWREN_STORAGE_GOOGLE_REDIRECT_URI;
  if (value === undefined || value === "") return canonicalWebOrigin(env);
  if (typeof value !== "string") return null;
  try {
    const callback = new URL(value);
    return callback.protocol === "https:" && !callback.username && !callback.password &&
      !callback.search && !callback.hash && callback.pathname === "/storage/google/callback"
      ? callback.origin : null;
  } catch { return null; }
}

/** Keep browser sessions for Google authorization on its registered origin,
 * independently of the per-request MCP issuer selected afterwards. */
export function routeStorageOrigin(request, env) {
  const url = new URL(request.url);
  // 489152fa B6 PR-6a: the controlled issuer origins come from ISSUER_SLOTS, never a copy.
  // An unconfigured slot (no value) contributes nothing.
  const controlled = [...ISSUER_SLOTS.map(slot => env[slot.origin]),
    ...(env.WHIMWREN_WEB_ORIGINS ?? "").split(",").map(value => value.trim())]
    .map(configuredOrigin).filter(Boolean);
  if (!controlled.includes(url.origin)) return null;
  let path;
  try { path = decodeURIComponent(url.pathname).replace(/\/{2,}/g, "/").toLowerCase().replace(/\/$/, "") || "/"; }
  catch { return null; }
  if (!STORAGE_PAGES.has(path)) return null;
  const targetOrigin = storageOrigin(env);
  if (!targetOrigin) return Response.json({ error: "storage_origin_configuration_invalid" }, {
    status: 503, headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" },
  });
  if (url.origin === targetOrigin) return null;
  if (!["GET", "HEAD"].includes(request.method) || request.headers.has("Authorization")) return unavailable();
  const target = new URL(targetOrigin);
  target.pathname = url.pathname;
  target.search = url.search;
  return new Response(null, { status: 302, headers: {
    location: target.href, "cache-control": "no-store", "referrer-policy": "no-referrer",
  } });
}

/** Add a Native web origin without creating another OAuth issuer or MCP resource. */
export async function routeWebOrigin(request, env, nativeHandler) {
  const url = new URL(request.url);
  // 489152fa B8-I: an alias forwards to the canonical slot's origin, whether or not this request
  // selected an issuer (an alias such as dev.whimwren.com never does). The selected issuer's own
  // origin (env is already scoped by selectOAuthOrigin) and the canonical origin are never aliases.
  const canonical = canonicalWebOrigin(env);
  const issuer = configuredOrigin(env.WHIMWREN_OAUTH_ORIGIN);
  const origins = (env.WHIMWREN_WEB_ORIGINS ?? "").split(",").map(value => configuredOrigin(value.trim())).filter(Boolean);
  if (!canonical || url.origin === canonical || url.origin === issuer || !origins.includes(url.origin)) return null;

  let path;
  try { path = decodeURIComponent(url.pathname).replace(/\/{2,}/g, "/").toLowerCase().replace(/\/$/, "") || "/"; }
  catch { return unavailable(); }

  // Existing consent cookies and provider callbacks remain on their registered origin.
  // Only navigations redirect; never forward a POST body or a bearer token to another origin.
  if (COMPATIBILITY_PAGES.has(path) || path === "/.well-known" || path.startsWith("/.well-known/")) {
    if (request.method !== "GET" && request.method !== "HEAD") return unavailable();
    const target = new URL(canonical);
    target.pathname = url.pathname;
    target.search = url.search;
    return new Response(null, { status: 302, headers: { location: target.href, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  }
  if (path === "/mcp" || path.startsWith("/mcp/") || path === "/oauth" || path.startsWith("/oauth/")) return unavailable();
  return nativeHandler(request);
}

function unavailable() {
  return Response.json({ error: "not_found" }, { status: 404, headers: { "cache-control": "no-store" } });
}
