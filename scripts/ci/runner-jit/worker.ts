// The runner JIT issuer (task cbe653ca, PLAN-cbe653ca-jit-runner-20261211 §2.1; framework revision 29).
// The only holder of the GitHub App key with Administration write: a node asks for one just-in-time runner
// configuration per job, signed with its P-256 identity key, and gets one for its own slot only.
//   POST /v1/runner/jit   {contract, slot, identity_fingerprint, identity_public_jwk, issued_at, signature}
//   GET  /v1/runner/fleet  this repository's runners as {name, status, busy, ephemeral}; no credential.
// No database: the slot table, each node's pinned identity fingerprint, the enabled switches and the retired
// registrations come from scripts/ci/self-hosted/node-profiles.json, embedded at build time; what is in flight
// is GitHub's own runner list. Every refusal reports all its reasons at once.
//
// The signature contract is the node connection renewal's (apps/whimwren-cloud/worker/ci-scheduling-v1.ts
// verifyCiIdentitySignature, used by ci-node-gateway-v1.ts): the fingerprint is the SHA-256 of the public JWK's
// canonical JSON, the signature is raw 64-byte P-256/SHA-256 over the canonical JSON of the request without
// "signature", and issued_at is within ±5 minutes. It is restated here, not imported: apps/whimwren-cloud/worker/** is
// not a protected path, and code that reaches this key must not be changeable by an ordinary merge.
// worker.test.mjs holds the two equal with the renewal contract's fixed signature vector.
import profiles from '../self-hosted/node-profiles.json' with { type: 'json' };

export const CONTRACT = 'whimwren.ci-runner-jit/1';
export const JIT_PATH = '/v1/runner/jit';
export const FLEET_PATH = '/v1/runner/fleet';
const WINDOW_MS = 300_000;
const MAX_BODY = 4096;
const RUNNER_GROUP_ID = 1; // the repository's Default runner group
const API = 'https://api.github.com';
const HEX64 = /^[0-9a-f]{64}$/;
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?Z$/;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Obj = { [key: string]: unknown };
export type Slot = { name: string; os: string; labels: string[]; fingerprint: string; enabled: boolean };
export type SlotTable = { owner: string; repo: string; slots: Map<string, Slot>; retiredNames: string[] };
export type Deps = { fetch: typeof fetch; now: () => number; appId: string; privateKey: string; table: SlotTable };
type Runner = { id: number; name: string; status: string; busy: boolean; ephemeral?: boolean };

class Refusal extends Error {
  status: number; codes: string[];
  constructor(status: number, codes: string[]) { super(codes.join(',')); this.status = status; this.codes = codes; }
}
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v)
  && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

// ---- slot table (node-profiles.json) ----
// One slot per active runner entry, named by its registered runner name. Labels are what the resident
// registration carries today: the profile's custom labels (its OS is GitHub's own label), the runner's
// capabilities, site-<site> and the route label.
export function slotTable(source: Obj): SlotTable {
  const [owner, repo] = String(source.repository).split('/');
  const runnerProfiles = source.runner_profiles as Record<string, { os: string; required_custom_labels: string[] }>;
  const slots = new Map<string, Slot>();
  for (const host of source.hosts as Obj[]) {
    const entries = [host.windows_runner, host.linux_runner, ...((host.additional_linux_runners as unknown[]) ?? [])];
    for (const runner of entries as (Obj | undefined)[]) {
      if (!runner || (runner.state ?? host.state) === 'retired') continue;
      const profile = runnerProfiles[String(runner.profile)];
      if (!profile) throw new Error(`unknown runner profile ${String(runner.profile)}`);
      const labels = [...new Set([
        ...profile.required_custom_labels.filter(label => label !== profile.os),
        ...((runner.capabilities as string[]) ?? []),
        `site-${String(host.site)}`,
        ...(typeof runner.route_label === 'string' ? [runner.route_label] : []),
      ])];
      const name = String(runner.name);
      slots.set(name, { name, os: profile.os, labels, enabled: runner.jit_enabled === true,
        fingerprint: typeof host.identity_fingerprint === 'string' ? host.identity_fingerprint : '' });
    }
  }
  const jit = isObj(source.runner_jit) ? source.runner_jit : {};
  return { owner, repo, slots, retiredNames: Array.isArray(jit.retired_names) ? jit.retired_names.map(String) : [] };
}

// ---- the signature contract (same as the connection renewal) ----
function scalar(text: string): string {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) { const n = text.charCodeAt(++i); if (!(n >= 0xdc00 && n <= 0xdfff)) throw new Refusal(400, ['INPUT_INVALID']); }
    else if (c >= 0xdc00 && c <= 0xdfff) throw new Refusal(400, ['INPUT_INVALID']);
  }
  return JSON.stringify(text);
}
// Unicode scalar strings, safe integers, UTF-16 sorted keys, depth 16 (ci-scheduling-v1.ts ciCanonicalJson).
export function canonicalJson(value: unknown, depth = 0): string {
  if (depth > 16) throw new Refusal(400, ['INPUT_INVALID']);
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || Object.is(value, -0)) throw new Refusal(400, ['INPUT_INVALID']);
    return String(value);
  }
  if (typeof value === 'string') return scalar(value);
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item, depth + 1)).join(',')}]`;
  if (!isObj(value)) throw new Refusal(400, ['INPUT_INVALID']);
  return `{${Object.keys(value).sort().map(key => `${scalar(key)}:${canonicalJson(value[key], depth + 1)}`).join(',')}}`;
}
function b64urlBytes(text: unknown, length: number): Uint8Array<ArrayBuffer> | null {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text) || text.length !== Math.ceil(length * 4 / 3)) return null;
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - text.length % 4) % 4));
  const bytes = Uint8Array.from(binary, ch => ch.charCodeAt(0));
  if (bytes.length !== length || btoa(binary).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_') !== text) return null;
  return bytes;
}
function publicJwk(value: unknown): JsonWebKey | null {
  if (!isObj(value) || Object.keys(value).sort().join() !== 'crv,kty,x,y' || value.kty !== 'EC' || value.crv !== 'P-256'
    || !b64urlBytes(value.x, 32) || !b64urlBytes(value.y, 32)) return null;
  return { kty: 'EC', crv: 'P-256', x: String(value.x), y: String(value.y) };
}
async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}
export async function identityFingerprint(jwk: unknown): Promise<string | null> {
  const key = publicJwk(jwk);
  return key ? sha256Hex(canonicalJson(key)) : null;
}
export async function verifyIdentitySignature(jwk: unknown, fingerprint: string, signature: unknown, bytes: Uint8Array<ArrayBuffer>): Promise<boolean> {
  const key = publicJwk(jwk);
  const raw = b64urlBytes(signature, 64);
  if (!key || !raw || await identityFingerprint(key) !== fingerprint) return false;
  try {
    const imported = await crypto.subtle.importKey('jwk', key, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, imported, raw, bytes);
  } catch { return false; }
}

// ---- GitHub App ----
function der(tag: number, body: Uint8Array): Uint8Array {
  const n = body.length;
  const len = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : n < 0x10000 ? [0x82, n >> 8, n & 0xff] : [0x83, n >> 16, (n >> 8) & 0xff, n & 0xff];
  return Uint8Array.from([tag, ...len, ...body]);
}
// GitHub hands out the App key as PKCS#1 ("BEGIN RSA PRIVATE KEY"); WebCrypto takes PKCS#8, so wrap it.
function pkcs8(pem: string): Uint8Array<ArrayBuffer> {
  const match = pem.match(/-----BEGIN (RSA )?PRIVATE KEY-----([\s\S]+?)-----END \1?PRIVATE KEY-----/);
  if (!match) throw new Error('GITHUB_APP_PRIVATE_KEY is not a PEM private key');
  const body = Uint8Array.from(atob(match[2].replace(/\s+/g, '')), ch => ch.charCodeAt(0));
  if (!match[1]) return body;
  const rsaEncryption = Uint8Array.from([0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00]);
  return Uint8Array.from(der(0x30, Uint8Array.from([0x02, 0x01, 0x00, ...rsaEncryption, ...der(0x04, body)])));
}
const b64url = (bytes: Uint8Array | string) => btoa(typeof bytes === 'string' ? bytes : String.fromCharCode(...bytes))
  .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
async function appJwt(deps: Deps): Promise<string> {
  const now = Math.floor(deps.now() / 1000);
  // GitHub's documented form: iat 60 s back for clock drift, at most 10 minutes of life.
  const unsigned = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: deps.appId }))}`;
  const key = await crypto.subtle.importKey('pkcs8', pkcs8(deps.privateKey), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned)));
  return `${unsigned}.${b64url(signature)}`;
}
async function gh(deps: Deps, token: string, method: string, path: string, body?: Json): Promise<unknown> {
  const response = await deps.fetch(`${API}${path}`, { method, headers: {
    accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28',
    'user-agent': 'whimwren-ci-runner-jit', ...(body === undefined ? {} : { 'content-type': 'application/json' }),
  }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  if (!response.ok) throw new Refusal(502, ['GITHUB_UNAVAILABLE']);
  return response.status === 204 ? null : response.json();
}
// An installation token for exactly this repository and exactly one permission.
async function installationToken(deps: Deps, administration: 'read' | 'write'): Promise<string> {
  const { owner, repo } = deps.table;
  const jwt = await appJwt(deps);
  const installation = await gh(deps, jwt, 'GET', `/repos/${owner}/${repo}/installation`) as { id: number };
  const token = await gh(deps, jwt, 'POST', `/app/installations/${installation.id}/access_tokens`,
    { repositories: [repo], permissions: { administration } }) as { token: string };
  return token.token;
}
async function listRunners(deps: Deps, token: string): Promise<Runner[]> {
  const { owner, repo } = deps.table;
  const all: Runner[] = [];
  for (let page = 1; ; page++) {
    const { runners } = await gh(deps, token, 'GET', `/repos/${owner}/${repo}/actions/runners?per_page=100&page=${page}`) as { runners: Runner[] };
    all.push(...runners);
    if (runners.length < 100) return all;
  }
}

// ---- POST /v1/runner/jit ----
async function issue(request: Request, deps: Deps): Promise<Response> {
  const text = await request.text();
  let input: unknown;
  try { input = text.length <= MAX_BODY ? JSON.parse(text) : null; } catch { input = null; }
  if (!isObj(input) || input.contract !== CONTRACT || typeof input.slot !== 'string' || typeof input.identity_fingerprint !== 'string'
    || !HEX64.test(input.identity_fingerprint) || typeof input.issued_at !== 'string' || !ISO.test(input.issued_at)
    || !Number.isFinite(Date.parse(input.issued_at)) || typeof input.signature !== 'string') throw new Refusal(400, ['INPUT_INVALID']);
  const { signature, ...unsigned } = input;
  const signed = new TextEncoder().encode(canonicalJson(unsigned));

  // Every check runs; the refusal names all that failed.
  const slot = deps.table.slots.get(input.slot);
  const notFound: string[] = [], forbidden: string[] = [];
  if (!slot) notFound.push('SLOT_UNKNOWN');
  else {
    if (!slot.enabled) notFound.push('SLOT_DISABLED');
    if (!slot.fingerprint || input.identity_fingerprint !== slot.fingerprint) forbidden.push('IDENTITY_MISMATCH');
    else if (!await verifyIdentitySignature(input.identity_public_jwk, slot.fingerprint, signature, signed)) forbidden.push('SIGNATURE_INVALID');
  }
  const issuedAt = Date.parse(input.issued_at);
  if (Math.abs(deps.now() - issuedAt) > WINDOW_MS) forbidden.push('TIME_INVALID');
  if (notFound.length) throw new Refusal(404, [...notFound, ...forbidden]);
  if (forbidden.length) throw new Refusal(403, forbidden);

  const { owner, repo } = deps.table;
  const token = await installationToken(deps, 'write');
  const runners = await listRunners(deps, token);
  // The slot's registrations: the resident one by its own name and every "<name>-j<seconds>". At most one lives.
  const own = new RegExp(`^${slot!.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-j\\d+$`);
  const mine = runners.filter(r => r.name === slot!.name || own.test(r.name));
  if (mine.some(r => r.status !== 'offline')) throw new Refusal(409, ['RUNNER_ONLINE']);
  // Offline JIT leftovers (a node that lost power) heal here; the resident registration stays until step 6 retires it.
  for (const r of mine.filter(r => own.test(r.name))) await gh(deps, token, 'DELETE', `/repos/${owner}/${repo}/actions/runners/${r.id}`);

  // Name and labels from the table only; nothing in the request reaches GitHub.
  const issued = await gh(deps, token, 'POST', `/repos/${owner}/${repo}/actions/runners/generate-jitconfig`, {
    name: `${slot!.name}-j${Math.floor(issuedAt / 1000)}`, runner_group_id: RUNNER_GROUP_ID, labels: slot!.labels, work_folder: '_work',
  }) as { runner: { id: number }; encoded_jit_config: string };

  // Retired registrations go when offline. A side task: its failure never fails the issue.
  try {
    for (const r of runners.filter(r => deps.table.retiredNames.includes(r.name) && r.status === 'offline')) {
      await gh(deps, token, 'DELETE', `/repos/${owner}/${repo}/actions/runners/${r.id}`);
    }
  } catch { /* next request retries */ }
  return reply(201, { encoded_jit_config: issued.encoded_jit_config, runner_id: issued.runner.id });
}

// ---- GET /v1/runner/fleet ----
async function fleet(deps: Deps): Promise<Response> {
  const runners = await listRunners(deps, await installationToken(deps, 'read'));
  return reply(200, { runners: runners.map(({ name, status, busy, ephemeral }) => ({ name, status, busy, ephemeral: ephemeral === true })) });
}

export async function handle(request: Request, deps: Deps): Promise<Response> {
  const { pathname } = new URL(request.url);
  try {
    if (pathname === JIT_PATH && request.method === 'POST') return await issue(request, deps);
    if (pathname === FLEET_PATH && request.method === 'GET') return await fleet(deps);
    return reply(404, { codes: ['NOT_FOUND'] });
  } catch (error) {
    if (error instanceof Refusal) return reply(error.status, { codes: error.codes });
    return reply(502, { codes: ['GITHUB_UNAVAILABLE'] });
  }
}

type Env = { GITHUB_APP_ID?: string; GITHUB_APP_PRIVATE_KEY?: string };
const TABLE = slotTable(profiles as Obj);
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY) return reply(503, { codes: ['NOT_CONFIGURED'] });
    return handle(request, { fetch: (input, init) => fetch(input, init), now: () => Date.now(), appId: env.GITHUB_APP_ID,
      privateKey: env.GITHUB_APP_PRIVATE_KEY, table: TABLE });
  },
};
