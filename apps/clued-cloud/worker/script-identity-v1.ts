// Script identity door (Task 7a226a65; PLAN-7a226a65-auto-credential-20261211 §4 block B).
// A local script registered through clued_script_identity_register signs each request with its P-256 key.
// The body names the anchor connection, the key thumbprint, the RPC and its input; issued_at must be within
// 300 seconds of now. The registered public key is read from the database (clued_script_identity_trust_v1),
// the signature is verified here with WebCrypto (PostgreSQL cannot), and one database call then decides and
// runs the RPC as the anchor (clued_script_identity_rpc_v1, Worker gateway login only). Every answer carries
// the door header; an answer whose error_code starts with SCRIPT_IDENTITY_ means nothing ran.
import { ciCanonicalJson, verifyCiIdentitySignature } from './ci-scheduling-v1';
import { databaseGatewayToken, resolveSupabaseConfig, type DatabaseGatewayEnv } from './database-gateway';

export const SCRIPT_IDENTITY_PATH = '/script-identity/v1';
// 489152fa B8-C: every answer carries the door header under both names. The Whimwren name is current;
// the Clued name stays exported (SCRIPT_IDENTITY_DOOR_HEADER) and is still sent until B8 removes it.
export const SCRIPT_IDENTITY_DOOR_HEADER_CURRENT = 'x-whimwren-script-identity';
export const SCRIPT_IDENTITY_DOOR_HEADER = 'x-clued-script-identity';
export const SCRIPT_IDENTITY_DOOR_HEADERS = [SCRIPT_IDENTITY_DOOR_HEADER_CURRENT, SCRIPT_IDENTITY_DOOR_HEADER] as const;
function doorHeaders(): Record<string, string> {
  return Object.fromEntries(SCRIPT_IDENTITY_DOOR_HEADERS.map(name => [name, '1']));
}
const MAX_SKEW_MS = 300000;
const KEYS = ['anchor_binding_id', 'input', 'issued_at', 'rpc', 'signature', 'thumbprint', 'v'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?Z$/;
type Json = Record<string, unknown>;
type Fetch = (url: string, init: RequestInit) => Promise<Response>;
type Options = { fetchImpl?: Fetch; now?: () => number };

export function isScriptIdentityPath(pathname: string): boolean { return pathname === SCRIPT_IDENTITY_PATH; }

function answer(body: unknown, status: number): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store', pragma: 'no-cache', 'x-content-type-options': 'nosniff',
    ...doorHeaders() } });
}
function refuse(code: string, status: number): Response { return answer({ error_code: code }, status); }
function plain(value: unknown): value is Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function envelopeOf(text: string): Json | null {
  try { const value: unknown = JSON.parse(text); return plain(value) ? value : null; } catch { return null; }
}
function refusedEnvelope(envelope: Json | null): boolean {
  const code = envelope ? envelope['error_code'] : null;
  return !!envelope && envelope['script_identity'] === 'refused' && typeof code === 'string' && code.startsWith('SCRIPT_IDENTITY_');
}

export async function handleScriptIdentityV1(request: Request, env: DatabaseGatewayEnv, options: Options = {}): Promise<Response> {
  const fetchImpl: Fetch = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const now = (options.now ?? Date.now)();
  if (request.method !== 'POST') return refuse('SCRIPT_IDENTITY_METHOD', 405);
  let body: unknown;
  try { body = await request.json(); } catch { return refuse('SCRIPT_IDENTITY_REQUEST', 400); }
  if (!plain(body)) return refuse('SCRIPT_IDENTITY_REQUEST', 400);
  const keys = Object.keys(body).sort();
  const { v, anchor_binding_id: anchor, thumbprint, rpc, input, issued_at: issuedAt, signature } = body;
  if (keys.length !== KEYS.length || keys.some((key, index) => key !== KEYS[index]) || v !== 1
    || typeof anchor !== 'string' || !UUID.test(anchor) || typeof thumbprint !== 'string' || !/^[0-9a-f]{64}$/.test(thumbprint)
    || typeof rpc !== 'string' || !/^[a-z0-9_]{1,63}$/.test(rpc) || !plain(input)
    || typeof issuedAt !== 'string' || !ISO.test(issuedAt) || typeof signature !== 'string') return refuse('SCRIPT_IDENTITY_REQUEST', 400);
  const issued = Date.parse(issuedAt);
  if (!Number.isFinite(issued)) return refuse('SCRIPT_IDENTITY_REQUEST', 400);
  if (Math.abs(now - issued) > MAX_SKEW_MS) return refuse('SCRIPT_IDENTITY_TIME', 400);
  let signed: Uint8Array<ArrayBuffer>;
  try {
    const { signature: _omitted, ...unsigned } = body;
    signed = new TextEncoder().encode(ciCanonicalJson(unsigned));
  } catch { return refuse('SCRIPT_IDENTITY_REQUEST', 400); }
  const gateway = databaseGatewayToken(env);
  if (!gateway) return refuse('SCRIPT_IDENTITY_UNAVAILABLE', 503);
  const db = resolveSupabaseConfig(env);
  const call = async (fn: string, args: Json) => {
    const response = await fetchImpl(db.url + '/rest/v1/rpc/' + fn, { method: 'POST', redirect: 'manual',
      headers: { authorization: 'Bearer ' + gateway, apikey: db.key, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(args) });
    return { response, text: await response.text() };
  };
  // 1. The registered public key of this anchor and thumbprint.
  let trusted: { response: Response; text: string };
  try { trusted = await call('whimwren_script_identity_trust_v1', { p_anchor: anchor, p_thumbprint: thumbprint }); }
  catch { return refuse('SCRIPT_IDENTITY_UPSTREAM', 502); }
  if (trusted.response.status === 404) return refuse('SCRIPT_IDENTITY_NOT_INSTALLED', 404);
  const trust = trusted.response.status === 200 ? envelopeOf(trusted.text) : null;
  if (refusedEnvelope(trust)) return answer(trust, 403);
  if (!trust || trust['script_identity'] !== 'ok') return refuse('SCRIPT_IDENTITY_UPSTREAM', 502);
  // 2. The signature over the canonical body without the signature field.
  let verified = false;
  try { verified = await verifyCiIdentitySignature(trust['public_jwk'], thumbprint, signature, signed); } catch { verified = false; }
  if (!verified) return refuse('SCRIPT_IDENTITY_SIGNATURE', 401);
  // 3. One call decides and runs the RPC as the anchor.
  let ran: { response: Response; text: string };
  try { ran = await call('whimwren_script_identity_rpc_v1', { p_anchor: anchor, p_thumbprint: thumbprint, p_rpc: rpc, p_input: input }); }
  catch { return refuse('SCRIPT_IDENTITY_UPSTREAM', 502); }
  if (ran.response.status === 404) return refuse('SCRIPT_IDENTITY_NOT_INSTALLED', 404);
  // An error of the inner RPC (a PostgREST error; its transaction rolled back) goes back as it is.
  if (ran.response.status !== 200) return new Response(ran.text, { status: ran.response.status, headers: {
    'content-type': ran.response.headers.get('content-type') ?? 'application/json', 'cache-control': 'no-store',
    ...doorHeaders() } });
  const envelope = envelopeOf(ran.text);
  if (envelope && envelope['script_identity'] === 'ok') return answer(envelope['result'] ?? null, 200);
  if (refusedEnvelope(envelope)) return answer(envelope, 403);
  return refuse('SCRIPT_IDENTITY_UPSTREAM', 502);
}
