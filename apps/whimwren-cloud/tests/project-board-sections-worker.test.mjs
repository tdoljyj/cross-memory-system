// The /project-board/v1 door (Task 8e58eb40; PLAN-5f713213-board-single-online-r5-20261225 §1): exactly eight keys, a
// P-256 signature over the canonical body without signature and bodies, a 1 MiB limit, one refusal shape with an HTTP
// status per error_code. The database side is project-board-sections-db.test.mjs.
import assert from 'node:assert/strict';
import { webcrypto, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build, stop } from 'esbuild';

const cloud = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundle = await build({ stdin: { contents: "export * from './worker/project-board-v1.ts';", resolveDir: cloud, loader: 'ts' },
  bundle: true, platform: 'neutral', format: 'esm', write: false, logLevel: 'silent' });
stop();
const m = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));
const env = { SUPABASE_URL: 'https://db.example.test', SUPABASE_PUBLISHABLE_KEY: 'pk', WHIMWREN_DB_GATEWAY_TOKEN: 'gw' };
const NOW = 1800000000000;
const PROJECT = '11111111-2222-4333-8444-555555555555';
const sha = text => createHash('sha256').update(text, 'utf8').digest('hex');
const canon = v => v === null || typeof v !== 'object' ? JSON.stringify(v)
  : Array.isArray(v) ? '[' + v.map(canon).join(',') + ']'
    : '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
const keyPair = async () => {
  const pair = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const { kty, crv, x, y } = await webcrypto.subtle.exportKey('jwk', pair.publicKey);
  return { pair, jwk: { kty, crv, x, y }, thumbprint: sha(canon({ kty, crv, x, y })) };
};
const mine = await keyPair();
const second = await keyPair();
const meta = (section_key, body) => ({ section_key, position: 0, emoji: '', title: 't', locked: false, whole_file: false,
  body_sha256: sha(body) });
const INPUT = { expected_version: 3, note: '', sections: [meta('goals', '正文\n')] };
const BODIES = { goals: '正文\n' };
async function signed(changes = {}, { bodies = BODIES, key = mine } = {}) {
  const body = { v: 1, project_id: PROJECT, thumbprint: key.thumbprint, op: 'import', input: INPUT,
    issued_at: new Date(NOW).toISOString(), ...changes };
  const signature = await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.pair.privateKey,
    Buffer.from(canon(body), 'utf8'));
  return { ...body, signature: Buffer.from(signature).toString('base64url'), bodies };
}
const OK = { status: 'ok', project_id: PROJECT, content_version: 4, view_kind: 'sections', board_state: 'read_only', changed: [] };
// The allowed keys are the database's: mine and second are both allowed for PROJECT only.
function world({ reply = OK, replyStatus = 200, trust, trustStatus = 200 } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const rpc = /\/rest\/v1\/rpc\/([a-z0-9_]+)$/.exec(url)?.[1];
    const input = JSON.parse(init.body).p_input;
    calls.push({ rpc, input, authorization: init.headers.authorization });
    if (rpc !== 'whimwren_project_board_key_trust_v1') return Response.json(reply, { status: replyStatus });
    const found = input.project_id === PROJECT ? [mine, second].find(key => key.thumbprint === input.thumbprint) : undefined;
    return Response.json(trust ?? (found ? { status: 'ok', public_jwk: found.jwk }
      : { status: 'rejected', error_code: 'key_not_allowed', reasons: [{ code: 'key_not_allowed' }] }), { status: trustStatus });
  };
  return { calls, rpcs: () => calls.map(c => c.rpc), fetchImpl };
}
async function send(w, body, { method = 'POST', environment = env, headers = {} } = {}) {
  const response = await m.handleProjectBoardV1(new Request('https://w.test' + m.PROJECT_BOARD_PATH, { method,
    headers: { 'content-type': 'application/json', ...headers },
    body: method === 'POST' ? typeof body === 'string' ? body : JSON.stringify(body) : undefined }),
  environment, { fetchImpl: w.fetchImpl, now: () => NOW });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return { status: response.status, body: await response.json() };
}
async function refused(body, status, code, options = {}) {
  const w = world();
  const answer = await send(w, body, options);
  assert.deepEqual([answer.status, answer.body.status, answer.body.error_code], [status, 'rejected', code],
    JSON.stringify(answer));
  assert.equal(answer.body.reasons[0].code, code);
  assert.ok(!w.rpcs().includes('whimwren_project_board_key_rpc_v1'), 'the op must not run');
  return answer.body;
}

test('路由：continuity 把 /project-board/v1 交给这个门', async () => {
  assert.equal(m.PROJECT_BOARD_PATH, '/project-board/v1');
  const continuity = await readFile(path.join(cloud, 'worker/continuity.ts'), 'utf8');
  assert.match(continuity, /if \(isProjectBoardPath\(pathname\)\) return handleProjectBoardV1\(request, env\);/);
});

test('通过：先查公钥，验签后只调一次执行函数，用网关登录', async () => {
  const w = world();
  const answer = await send(w, await signed());
  assert.deepEqual(answer, { status: 200, body: OK });
  assert.deepEqual(w.rpcs(), ['whimwren_project_board_key_trust_v1', 'whimwren_project_board_key_rpc_v1']);
  assert.deepEqual(w.calls[0].input, { project_id: PROJECT, thumbprint: mine.thumbprint });
  assert.deepEqual(w.calls[1].input, { project_id: PROJECT, thumbprint: mine.thumbprint, op: 'import', input: INPUT, bodies: BODIES });
  assert.ok(w.calls.every(c => c.authorization === 'Bearer gw'));
  for (const op of ['read', 'set_state']) {
    const input = op === 'read' ? { known_version: 4 } : { expected_version: 4, state: 'open' };
    const reply = { ...OK, status: op === 'read' ? 'unchanged' : 'ok' };
    assert.equal((await send(world({ reply }), await signed({ op, input }, { bodies: {} }))).status, 200);
  }
});

test('签名：改正文、版本号、锁定/位置/标题、换指纹、过期时间都被拒', async () => {
  const good = await signed();
  const section = changes => ({ ...INPUT, sections: [{ ...INPUT.sections[0], ...changes }] });
  // Text changed alone: the signed digest no longer matches. Text and digest changed: the signature does not.
  await refused({ ...good, bodies: { goals: '改过\n' } }, 400, 'body_sha256_mismatch');
  await refused({ ...good, input: section({ body_sha256: sha('改过\n') }), bodies: { goals: '改过\n' } }, 401, 'signature_invalid');
  await refused({ ...good, input: { ...INPUT, expected_version: 4 } }, 401, 'signature_invalid');
  for (const changes of [{ locked: true }, { position: 1 }, { title: '别的' }]) {
    await refused({ ...good, input: section(changes) }, 401, 'signature_invalid');
  }
  await refused({ ...good, op: 'write' }, 401, 'signature_invalid');
  await refused({ ...good, thumbprint: second.thumbprint }, 401, 'signature_invalid');
  await refused({ ...good, thumbprint: sha('unregistered') }, 403, 'key_not_allowed');
  // A key allowed for one project, asked about another.
  await refused(await signed({ project_id: '0597aa60-9b98-4da6-a4ab-63d7705b632f' }), 403, 'key_not_allowed');
  await refused({ ...good, signature: 'A'.repeat(86) }, 401, 'signature_invalid');
  await refused({ ...good, signature: 'not base64url !' }, 401, 'signature_invalid');
  await refused({ ...good, issued_at: new Date(NOW - 1000).toISOString() }, 401, 'signature_invalid');
  for (const offset of [-301000, 301000]) {
    await refused(await signed({ issued_at: new Date(NOW + offset).toISOString() }), 400, 'request_time');
  }
  assert.equal((await send(world(), await signed({ issued_at: new Date(NOW - 300000).toISOString() }))).status, 200);
});

test('形状：恰八键，bodies 与段一一对应', async () => {
  const good = await signed();
  const { bodies, ...seven } = good;
  for (const body of [seven, { ...good, extra: 1 }, { ...good, v: 2 }, { ...good, project_id: 'x' },
    { ...good, thumbprint: 'x' }, { ...good, op: 'delete' }, { ...good, input: [] }, { ...good, signature: 1 },
    { ...good, issued_at: '2027-01-15 08:00:00' }, { ...good, bodies: {} }, { ...good, bodies: { ...BODIES, more: 'x\n' } },
    { ...good, bodies: { goals: 1 } }, { ...good, bodies: { goals: '\ud800\n' } }, { ...good, bodies: { goals: 'a\u0000\n' } },
    { ...good, op: 'read' }, { ...good, input: { ...INPUT, sections: 'goals' } },
    { ...good, input: { ...INPUT, sections: [INPUT.sections[0], INPUT.sections[0]] } }, 'not json', '[]', 'null']) {
    await refused(body, 400, 'invalid_request');
  }
  await refused(undefined, 405, 'method_not_allowed', { method: 'GET' });
});

test('多处不合规一次报全', async () => {
  const good = await signed({ issued_at: new Date(NOW - 400000).toISOString() });
  const answer = await refused({ ...good, extra: true, bodies: { goals: '改过\n' } }, 400, 'invalid_request');
  assert.deepEqual(answer.reasons, [{ code: 'invalid_request' }, { code: 'request_time' },
    { code: 'body_sha256_mismatch', section_key: 'goals' }]);
});

test('超过 1 MiB 回 413', async () => {
  const huge = 'x'.repeat(1024 * 1024) + '\n';
  const request = await signed({ input: { ...INPUT, sections: [meta('goals', huge)] } }, { bodies: { goals: huge } });
  await refused(request, 413, 'body_too_large');
  await refused('{}', 413, 'body_too_large', { headers: { 'content-length': String(1024 * 1024 + 1) } });
});

test('错误码：库的拒绝原样带回，各按自己的 HTTP 码', async () => {
  const table = { invalid_request: 400, request_time: 400, body_sha256_mismatch: 400, signature_invalid: 401,
    key_not_allowed: 403, project_not_found: 404, not_installed: 404, method_not_allowed: 405, version_conflict: 409,
    board_read_only: 409, board_open: 409, board_not_sections: 409, body_too_large: 413, section_not_found: 422,
    section_body_invalid: 422, locked_note_required: 422, upstream: 502, unavailable: 503 };
  assert.deepEqual({ ...m.PROJECT_BOARD_STATUS }, table);
  for (const code of ['key_not_allowed', 'project_not_found', 'version_conflict', 'board_read_only', 'board_open',
    'board_not_sections', 'section_not_found', 'section_body_invalid', 'locked_note_required']) {
    const reply = { status: 'rejected', error_code: code, reasons: [{ code }], content_version: 7, board_state: 'open' };
    const answer = await send(world({ reply }), await signed());
    assert.deepEqual(answer, { status: table[code], body: reply }, code);
    assert.ok(!('sections' in answer.body) && !('bodies' in answer.body));
  }
  const only = async (w, status, code, options) => {
    const answer = await send(w, await signed(), options);
    assert.deepEqual([answer.status, answer.body.error_code], [status, code]);
  };
  await only(world(), 503, 'unavailable', { environment: { ...env, WHIMWREN_DB_GATEWAY_TOKEN: '' } });
  await only(world({ trust: { code: 'PGRST202' }, trustStatus: 404 }), 404, 'not_installed');
  await only(world({ reply: { code: 'PGRST202' }, replyStatus: 404 }), 404, 'not_installed');
  await only(world({ reply: { code: '22023', message: 'invalid_input' }, replyStatus: 400 }), 400, 'invalid_request');
  await only(world({ reply: { code: 'P0001', message: 'boom' }, replyStatus: 500 }), 502, 'upstream');
  await only(world({ reply: { status: 'rejected', error_code: 'unknown' } }), 502, 'upstream');
  await only({ fetchImpl: async () => { throw new Error('offline'); } }, 502, 'upstream');
});
