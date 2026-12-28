// Hosted CI identity door (Task 73ec65dd; PLAN-train-executor-credential-20261205; framework revision 23).
// A GitHub-hosted job in the whimwren-admission environment (clued-admission is still accepted until the
// old name is dropped; the database decides) proves who it is with a GitHub Actions OIDC token;
// no Whimwren token is sent. The token's RS256 signature, issuer, audience and lifetime are verified here with
// WebCrypto against GitHub's published keys (PostgreSQL cannot), and exactly one database call then decides
// and runs the named RPC (public.whimwren_ci_hosted_rpc_v1, Worker gateway login only). Every answer of this
// door carries the door header; an answer whose error_code starts with HOSTED_IDENTITY_ means nothing ran.
import contract from './ci-hosted-identity.contract.json';
import { databaseGatewayToken, resolveSupabaseConfig, type DatabaseGatewayEnv } from './database-gateway';

export const CI_HOSTED_RPC_PREFIX = new URL(contract.endpoint).pathname + '/';
// 489152fa B8-C: every answer carries the door header under both names. The Whimwren name is current;
// the Whimwren name stays exported (CI_HOSTED_DOOR_HEADER, read by scripts/ci/whimwren-work-admission.mjs) and
// is still sent until B8 removes the legacy entry from this table only.
export const CI_HOSTED_DOOR_HEADER_CURRENT = 'x-whimwren-hosted-identity';
export const CI_HOSTED_DOOR_HEADER = 'x-clued-hosted-identity';
export const CI_HOSTED_DOOR_HEADERS = [CI_HOSTED_DOOR_HEADER_CURRENT, CI_HOSTED_DOOR_HEADER] as const;
function doorHeaders(): Record<string, string> {
  return Object.fromEntries(CI_HOSTED_DOOR_HEADERS.map(name => [name, '1']));
}
// The usual JWKS client defaults: keys are reused for ten minutes, and an unknown key id asks GitHub again
// at most once every thirty seconds.
const JWKS_MAX_AGE_MS = 600000, JWKS_COOLDOWN_MS = 30000;
const CLAIMS = ['repository_id', 'repository', 'environment', 'job_workflow_ref', 'ref', 'sha', 'run_id', 'run_attempt'] as const;
type Json = Record<string, unknown>;
type Fetch = (url: string, init: RequestInit) => Promise<Response>;
type Options = { fetchImpl?: Fetch; now?: () => number };
type PublishedKey = { kid: string; n: string; e: string };
let published: { keys: PublishedKey[]; at: number } | null = null;

export function isCiHostedRpcPath(pathname: string): boolean { return pathname.startsWith(CI_HOSTED_RPC_PREFIX); }
export function resetCiHostedKeys(): void { published = null; }

function answer(body: unknown, status: number): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store', pragma: 'no-cache', 'x-content-type-options': 'nosniff',
    ...doorHeaders() } });
}
function refuse(code: string, status: number): Response { return answer({ error_code: code }, status); }
function plain(value: unknown): value is Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function bytesOf(part: string): Uint8Array<ArrayBuffer> | null {
  try { return Uint8Array.from(atob(part.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)); } catch { return null; }
}
function jsonOf(part: string): Json | null {
  const bytes = bytesOf(part);
  if (!bytes) return null;
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    return plain(value) ? value : null;
  } catch { return null; }
}
async function keyOf(kid: string, fetchImpl: Fetch, now: number): Promise<PublishedKey | null> {
  if (published && now - published.at < JWKS_MAX_AGE_MS) {
    const known = published.keys.find(key => key.kid === kid);
    if (known || now - published.at < JWKS_COOLDOWN_MS) return known ?? null;
  }
  const response = await fetchImpl(contract.jwks_uri, { method: 'GET', headers: { accept: 'application/json' }, redirect: 'manual' });
  if (response.status !== 200) throw new Error('jwks ' + response.status);
  const body: unknown = await response.json();
  const listed: unknown = plain(body) ? body['keys'] : null;
  if (!Array.isArray(listed)) throw new Error('jwks shape');
  const keys: PublishedKey[] = [];
  for (const key of listed as unknown[]) {
    if (!plain(key) || key['kty'] !== 'RSA') continue;
    const id = key['kid'], n = key['n'], e = key['e'];
    if (typeof id === 'string' && typeof n === 'string' && typeof e === 'string') keys.push({ kid: id, n, e });
  }
  published = { keys, at: now };
  return keys.find(key => key.kid === kid) ?? null;
}

export async function handleCiHostedRpcV1(request: Request, env: DatabaseGatewayEnv, options: Options = {}): Promise<Response> {
  const fetchImpl: Fetch = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const now = (options.now ?? Date.now)();
  const rpc = new URL(request.url).pathname.slice(CI_HOSTED_RPC_PREFIX.length);
  if (request.method !== 'POST') return refuse('HOSTED_IDENTITY_METHOD', 405);
  if (!contract.rpcs.includes(rpc)) return refuse('HOSTED_IDENTITY_RPC', 404);
  const bearer = /^Bearer ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(request.headers.get('authorization') ?? '');
  if (!bearer) return refuse('HOSTED_IDENTITY_TOKEN', 401);
  const [, head = '', body = '', seal = ''] = bearer;
  const header = jsonOf(head), claims = jsonOf(body), signature = bytesOf(seal);
  const kid = header ? header['kid'] : null;
  if (!header || !claims || !signature || header['alg'] !== 'RS256' || typeof kid !== 'string') return refuse('HOSTED_IDENTITY_TOKEN', 401);
  let key: PublishedKey | null;
  try { key = await keyOf(kid, fetchImpl, now); } catch { return refuse('HOSTED_IDENTITY_UNAVAILABLE', 503); }
  if (!key) return refuse('HOSTED_IDENTITY_TOKEN', 401);
  let verified = false;
  try {
    const imported = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: key.n, e: key.e, alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    verified = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', imported, signature, new TextEncoder().encode(head + '.' + body));
  } catch { verified = false; }
  const seconds = now / 1000, exp = claims['exp'], nbf = claims['nbf'];
  if (!verified || claims['iss'] !== contract.issuer || claims['aud'] !== contract.audience || typeof exp !== 'number' || exp <= seconds
    || (nbf !== undefined && (typeof nbf !== 'number' || nbf > seconds))) return refuse('HOSTED_IDENTITY_TOKEN', 401);
  let input: unknown;
  try {
    const sent: unknown = await request.json();
    input = plain(sent) ? sent['p_input'] : null;
  } catch { return refuse('HOSTED_IDENTITY_REQUEST', 400); }
  if (!plain(input)) return refuse('HOSTED_IDENTITY_REQUEST', 400);
  const gateway = databaseGatewayToken(env);
  if (!gateway) return refuse('HOSTED_IDENTITY_UNAVAILABLE', 503);
  const db = resolveSupabaseConfig(env);
  const passed: Record<string, string> = {};
  for (const name of CLAIMS) { const value = claims[name]; if (typeof value === 'string') passed[name] = value; }
  let response: Response, text: string;
  try {
    response = await fetchImpl(db.url + '/rest/v1/rpc/whimwren_ci_hosted_rpc_v1', { method: 'POST', redirect: 'manual',
      headers: { authorization: 'Bearer ' + gateway, apikey: db.key, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ p_claims: passed, p_rpc: rpc, p_input: input }) });
    text = await response.text();
  } catch { return answer({ error_code: 'HOSTED_GATEWAY_UPSTREAM' }, 502); }
  // The function is not installed yet: nothing ran.
  if (response.status === 404) return refuse('HOSTED_IDENTITY_NOT_INSTALLED', 404);
  // An error of the inner RPC (a PostgREST error; its transaction rolled back) goes back as it is.
  if (response.status !== 200) return new Response(text, { status: response.status, headers: {
    'content-type': response.headers.get('content-type') ?? 'application/json', 'cache-control': 'no-store', ...doorHeaders() } });
  let envelope: unknown;
  try { envelope = JSON.parse(text); } catch { envelope = null; }
  if (plain(envelope) && envelope['hosted_identity'] === 'ok') return answer(envelope['result'] ?? null, 200);
  const code = plain(envelope) ? envelope['error_code'] : null;
  if (plain(envelope) && envelope['hosted_identity'] === 'refused' && typeof code === 'string' && code.startsWith('HOSTED_IDENTITY_'))
    return answer(envelope, 403);
  return answer({ error_code: 'HOSTED_GATEWAY_UPSTREAM' }, 502);
}
