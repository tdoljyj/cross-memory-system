// Project board door (Task 8e58eb40; plan PLAN-5f713213-board-single-online-r5-20261225 §1).
// A local script whose P-256 public key the Owner allowed for one project signs each request. The signature covers
// the canonical body without `signature` and `bodies`; each section's text is held by the signed body_sha256, which
// is checked here. The registered public key comes from the database (whimwren_project_board_key_trust_v1), the
// signature is verified with WebCrypto, and one database call then decides and runs the op
// (whimwren_project_board_key_rpc_v1, Worker gateway login only). A refusal has one shape,
// {status:'rejected',error_code,reasons}, and lists every problem of the stage that refused.
import { ciCanonicalJson, verifyCiIdentitySignature } from './ci-scheduling-v1';
import { databaseGatewayToken, resolveSupabaseConfig, type DatabaseGatewayEnv } from './database-gateway';

export const PROJECT_BOARD_PATH = '/project-board/v1';
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_SKEW_MS = 300000;
const KEYS = ['v', 'project_id', 'thumbprint', 'op', 'input', 'issued_at', 'signature', 'bodies'];
const OPS = ['read', 'write', 'import', 'set_state'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?Z$/;
export const PROJECT_BOARD_STATUS: Readonly<Record<string, number>> = Object.freeze({
  invalid_request: 400, request_time: 400, body_sha256_mismatch: 400,
  signature_invalid: 401,
  key_not_allowed: 403,
  project_not_found: 404, not_installed: 404,
  method_not_allowed: 405,
  version_conflict: 409, board_read_only: 409, board_open: 409, board_not_sections: 409,
  body_too_large: 413,
  section_not_found: 422, section_body_invalid: 422, locked_note_required: 422,
  upstream: 502, unavailable: 503,
});
type Json = Record<string, unknown>;
type Fetch = (url: string, init: RequestInit) => Promise<Response>;
type Options = { fetchImpl?: Fetch; now?: () => number };
type Reason = { code: string; section_key?: string };

export function isProjectBoardPath(pathname: string): boolean { return pathname === PROJECT_BOARD_PATH; }

function answer(body: unknown, status: number): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store', pragma: 'no-cache', 'x-content-type-options': 'nosniff' } });
}
function refuse(...reasons: Reason[]): Response {
  const code = reasons[0]!.code;
  return answer({ status: 'rejected', error_code: code, reasons }, PROJECT_BOARD_STATUS[code]!);
}
function plain(value: unknown): value is Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
async function sha256Hex(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

// The request bytes, or null once they pass the limit: the rest is never buffered.
async function limitedBytes(request: Request): Promise<Uint8Array | null> {
  if (Number(request.headers.get('content-length') ?? '0') > MAX_BODY_BYTES) return null;
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) { await reader.cancel(); return null; }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

// Every problem of the request that can be seen without the database.
async function problems(body: Json, now: number): Promise<Reason[]> {
  const reasons: Reason[] = [];
  let shape = false;
  const bad = () => { shape = true; };
  const keys = Object.keys(body);
  if (keys.length !== KEYS.length || keys.some(key => !KEYS.includes(key))) bad();
  const { v, project_id: project, thumbprint, op, input, issued_at: issuedAt, signature, bodies } = body;
  if (v !== 1 || typeof project !== 'string' || !UUID.test(project)
    || typeof thumbprint !== 'string' || !/^[0-9a-f]{64}$/.test(thumbprint)
    || typeof op !== 'string' || !OPS.includes(op) || !plain(input) || typeof signature !== 'string' || !plain(bodies)) bad();
  let time = false;
  if (typeof issuedAt !== 'string' || !ISO.test(issuedAt) || !Number.isFinite(Date.parse(issuedAt))) bad();
  else time = Math.abs(now - Date.parse(issuedAt)) > MAX_SKEW_MS;
  const mismatched: string[] = [];
  if (plain(bodies)) {
    const named = new Map<string, unknown>();
    if ((op === 'write' || op === 'import') && plain(input)) {
      const sections = input['sections'];
      if (!Array.isArray(sections)) bad();
      else for (const section of sections) {
        if (!plain(section) || typeof section['section_key'] !== 'string' || named.has(section['section_key'])) bad();
        else named.set(section['section_key'], section['body_sha256']);
      }
    }
    const sent = Object.keys(bodies);
    if (sent.length !== named.size || sent.some(key => !named.has(key))) bad();
    for (const [key, digest] of named) {
      if (!Object.hasOwn(bodies, key)) continue;
      const text = bodies[key];
      // Text the database cannot hold as UTF-8: NUL or an unpaired surrogate.
      if (typeof text !== 'string' || text.includes('\u0000') || /\p{Surrogate}/u.test(text)) bad();
      else if (await sha256Hex(text) !== digest) mismatched.push(key);
    }
  }
  if (shape) reasons.push({ code: 'invalid_request' });
  if (time) reasons.push({ code: 'request_time' });
  for (const key of mismatched) reasons.push({ code: 'body_sha256_mismatch', section_key: key });
  return reasons;
}

export async function handleProjectBoardV1(request: Request, env: DatabaseGatewayEnv, options: Options = {}): Promise<Response> {
  const fetchImpl: Fetch = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const now = (options.now ?? Date.now)();
  if (request.method !== 'POST') return refuse({ code: 'method_not_allowed' });
  let body: unknown;
  try {
    const bytes = await limitedBytes(request);
    if (!bytes) return refuse({ code: 'body_too_large' });
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch { return refuse({ code: 'invalid_request' }); }
  if (!plain(body)) return refuse({ code: 'invalid_request' });
  const reasons = await problems(body, now);
  if (reasons.length) return refuse(...reasons);
  const { signature, bodies, ...unsigned } = body;
  let signed: Uint8Array<ArrayBuffer>;
  try { signed = new TextEncoder().encode(ciCanonicalJson(unsigned)); }
  catch { return refuse({ code: 'invalid_request' }); }

  const gateway = databaseGatewayToken(env);
  if (!gateway) return refuse({ code: 'unavailable' });
  const db = resolveSupabaseConfig(env);
  // One RPC: its JSON answer, or the refusal that stands for its failure.
  const call = async (fn: string, input: Json): Promise<Json | Response> => {
    try {
      const response = await fetchImpl(db.url + '/rest/v1/rpc/' + fn, { method: 'POST', redirect: 'manual',
        headers: { authorization: 'Bearer ' + gateway, apikey: db.key, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ p_input: input }) });
      if (response.status === 404) return refuse({ code: 'not_installed' });
      const value: unknown = await response.json();
      if (!plain(value)) return refuse({ code: 'upstream' });
      if (response.status === 200) return value;
      return refuse({ code: value['code'] === '22023' && value['message'] === 'invalid_input' ? 'invalid_request' : 'upstream' });
    } catch { return refuse({ code: 'upstream' }); }
  };
  const rejected = (value: Json): Response => {
    const status = typeof value['error_code'] === 'string' ? PROJECT_BOARD_STATUS[value['error_code']] : undefined;
    return status ? answer(value, status) : refuse({ code: 'upstream' });
  };
  const target = { project_id: unsigned['project_id'], thumbprint: unsigned['thumbprint'] };
  // 1. The public key allowed for this project (only the signed project_id is looked up).
  const trust = await call('whimwren_project_board_key_trust_v1', target);
  if (trust instanceof Response) return trust;
  if (trust['status'] === 'rejected') return rejected(trust);
  if (trust['status'] !== 'ok') return refuse({ code: 'upstream' });
  // 2. The signature over the canonical body without signature and bodies.
  let verified = false;
  try { verified = await verifyCiIdentitySignature(trust['public_jwk'], target.thumbprint as string, signature, signed); }
  catch { verified = false; }
  if (!verified) return refuse({ code: 'signature_invalid' });
  // 3. One call checks the key again and runs the op.
  const ran = await call('whimwren_project_board_key_rpc_v1',
    { ...target, op: unsigned['op'], input: unsigned['input'], bodies });
  if (ran instanceof Response) return ran;
  if (ran['status'] === 'rejected') return rejected(ran);
  if (ran['status'] !== 'ok' && ran['status'] !== 'unchanged') return refuse({ code: 'upstream' });
  return answer(ran, 200);
}
