// 任务 e4117208 PR-1：预检多项不符一次报全（T7 到 T10）。每项保留原拒绝码，顶层码是第一项不符的码；detail.checks 逐项一行；
// 前一项失败使后一项无数据可比时记 NOT_JUDGED 并写原因。修前这些判定遇到第一项就抛。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { buildInput, checkRequest } from '../../../../scripts/ci/whimwren-fleet-accept.mjs';
import { REQUEST_CONTRACT, REQUEST_FLEET_REFS, readRequest } from '../fleet/publish.mjs';
import { TAG, prepWorld, sha } from '../fleet/test/publish-fixtures.mjs';

const REPO = 'tdoljyj/cross-memory-system';
const COMMIT = 'b46f892833f13cc9d0a7d4ca1ad1a37d1e2b0f7a';
const ARCHIVE = 'a'.repeat(64);
const hex = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const codesOf = e => e.detail.checks.map(c => c.code);
const lines = e => String(e.message).split('\n');

const requestOf = (over = {}) => ({ contract: REQUEST_CONTRACT, version: 'g000022', repository: REPO, archive_sha256: ARCHIVE, commit: COMMIT, ...over });
const run = (bytes, over = {}) => ({ version: 'g000022', requestSha256: hex(bytes), repository: REPO, ...over });
const sumsOf = (version = 'g000022', archive = ARCHIVE) => Buffer.from(`${archive}  fleet-node-${version}.tar\n`);
const catchOf = fn => { try { fn(); } catch (e) { return e; } assert.fail('应当拒绝'); };

test('T7 checkRequest：版本、仓库、commit 三项同时不符，一次报 3 项，各保留原码', () => {
  const bytes = Buffer.from(JSON.stringify(requestOf({ version: 'g000099', repository: 'acme/other', commit: 'main' })));
  const e = catchOf(() => checkRequest(run(bytes), bytes, sumsOf()));
  assert.deepEqual(codesOf(e), ['FLEET_ACCEPT_REQUEST_VERSION', 'FLEET_ACCEPT_REQUEST_REPOSITORY', 'FLEET_ACCEPT_REQUEST_COMMIT']);
  assert.equal(lines(e)[0], 'FLEET_ACCEPT_REQUEST_VERSION', '第一行仍是拒绝码（CLI 注解只取第一行）');
  assert.equal(e.code, 'FLEET_ACCEPT_REQUEST_VERSION');
  assert.equal(lines(e).length, 4);
  assert.match(lines(e)[3], /^FLEET_ACCEPT_REQUEST_COMMIT request\.commit: actual "main", expected 40 hex$/);
});

test('T7 checkRequest：全部通过时返回不变；单项不符的码不变', () => {
  const bytes = Buffer.from(JSON.stringify(requestOf()));
  assert.deepEqual(checkRequest(run(bytes), bytes, sumsOf()), { resource: `fleet-node:${REPO}/g000022/${ARCHIVE}/${hex(bytes)}`, commit: COMMIT });
  assert.equal(catchOf(() => checkRequest(run(bytes, { requestSha256: '0'.repeat(64) }), bytes, sumsOf())).code, 'FLEET_ACCEPT_REQUEST_SHA256_MISMATCH');
  assert.equal(catchOf(() => checkRequest(run(bytes), bytes, sumsOf('g000022', 'b'.repeat(64)))).code, 'FLEET_ACCEPT_ARCHIVE_NOT_ON_RELEASE');
  const array = Buffer.from(JSON.stringify([requestOf()]));
  assert.equal(catchOf(() => checkRequest(run(array), array, sumsOf())).code, 'FLEET_ACCEPT_REQUEST_CONTRACT');
});

test('T10 checkRequest：请求读不出时其余项标 NOT_JUDGED 并写原因，不静默跳过', () => {
  const bytes = Buffer.from('not json');
  const e = catchOf(() => checkRequest(run(bytes), bytes, sumsOf()));
  assert.equal(e.code, 'FLEET_ACCEPT_REQUEST_UNREADABLE');
  const judged = e.detail.checks.filter(c => c.status === 'NOT_JUDGED');
  assert.deepEqual(judged.map(c => c.code), ['FLEET_ACCEPT_REQUEST_CONTRACT', 'FLEET_ACCEPT_REQUEST_VERSION', 'FLEET_ACCEPT_REQUEST_REPOSITORY',
    'FLEET_ACCEPT_REQUEST_ARCHIVE', 'FLEET_ACCEPT_REQUEST_COMMIT', 'FLEET_ACCEPT_ARCHIVE_NOT_ON_RELEASE']);
  assert.ok(judged.every(c => /unreadable|no valid archive_sha256/.test(c.because)), JSON.stringify(judged));
  assert.ok(lines(e).some(l => /^FLEET_ACCEPT_REQUEST_VERSION request\.version: NOT_JUDGED, the request is unreadable$/.test(l)), e.message);
});

test('T10 checkRequest：SHA256SUMS 读不出、请求的 archive_sha256 不是哈希时，tar 对照标 NOT_JUDGED', () => {
  const bytes = Buffer.from(JSON.stringify(requestOf({ archive_sha256: 'B'.repeat(64) })));
  const e = catchOf(() => checkRequest(run(bytes), bytes, Buffer.from([0xff, 0xfe])));
  assert.deepEqual(codesOf(e), ['FLEET_ACCEPT_REQUEST_ARCHIVE', 'FLEET_ACCEPT_SHA256SUMS_UNREADABLE', 'FLEET_ACCEPT_ARCHIVE_NOT_ON_RELEASE']);
  assert.deepEqual(e.detail.checks[2], { code: 'FLEET_ACCEPT_ARCHIVE_NOT_ON_RELEASE', field: 'SHA256SUMS.tar', status: 'NOT_JUDGED', because: 'SHA256SUMS is unreadable' });
  const second = catchOf(() => checkRequest(run(bytes), bytes, sumsOf()));
  assert.equal(second.detail.checks.at(-1).because, 'the request has no valid archive_sha256 to compare');
});

test('T10 readRequest：不是对象时其余项标 NOT_JUDGED；是对象时按字段逐项报', () => {
  const none = catchOf(() => readRequest(null));
  assert.equal(none.code, 'REQUEST_REFUSED');
  assert.ok(none.detail.checks.some(c => c.status === 'NOT_JUDGED' && c.field === 'hashes.commit' && /not an object/.test(c.because)));
  assert.ok(none.detail.checks.some(c => c.status !== 'NOT_JUDGED' && c.field === 'shape.keys'));
  const refs = Object.fromEntries(REQUEST_FLEET_REFS.map(k => [k, k === 'formalRoles' ? {} : '11111111-1111-4111-8111-111111111111']));
  const good = { contract: REQUEST_CONTRACT, version: 'g000022', archive_sha256: ARCHIVE, commit: COMMIT, repository: REPO, ciSourceManifestSha256: 'c'.repeat(64),
    firstInstallKitSha256: 'd'.repeat(64), fleetRefs: refs };
  assert.equal(readRequest(good), good);
  const bad = catchOf(() => readRequest({ ...good, commit: 'x', repository: '', fleetRefs: { ...refs, sourceAcceptanceRef: 'nope' } }));
  assert.deepEqual(bad.detail.checks.map(c => c.field), ['hashes.commit', 'hashes.repository', 'fleetRefs.sourceAcceptanceRef']);
  assert.ok(bad.detail.checks.every(c => c.code === 'REQUEST_REFUSED'));
});

// ---- T8：暂存预检（stagedInput，经 buildInput 的 project 分支）
const KEY = 'K'.repeat(59);
const stagedEnv = (request, over = {}) => {
  const bytes = Buffer.from(JSON.stringify(request));
  const packed = Buffer.from(JSON.stringify({ request: bytes.toString('base64url') })).toString('base64url');
  return { bytes, env: { FLEET_OPERATION: 'project', FLEET_VERSION: 'g000030', FLEET_REQUEST_SHA256: hex(bytes), GITHUB_REPOSITORY: REPO,
    FLEET_DELIVERY_KEY: `${KEY}.${packed}`, ...over } };
};
const goodRefs = () => Object.fromEntries(REQUEST_FLEET_REFS.map(k => [k, k === 'formalRoles' ? {} : '11111111-1111-4111-8111-111111111111']));
const stagedRequest = (over = {}) => ({ contract: REQUEST_CONTRACT, version: 'g000030', archive_sha256: ARCHIVE, commit: COMMIT, repository: REPO,
  ciSourceManifestSha256: 'c'.repeat(64), firstInstallKitSha256: 'd'.repeat(64), deliveryAssetsSha256: 'e'.repeat(64), fleetRefs: goodRefs(), ...over });

test('T8 stagedInput：sha、请求形状、版本、仓库、祖先多项同时不符，一次报全且各保留原码', async () => {
  const { env } = stagedEnv(stagedRequest({ version: 'g000031', repository: 'acme/other', commit: 'f'.repeat(40), deliveryAssetsSha256: undefined }));
  const wrong = { ...env, FLEET_REQUEST_SHA256: '0'.repeat(64) };
  await assert.rejects(buildInput(wrong, { isAncestor: () => false }), e => {
    assert.equal(lines(e)[0], 'FLEET_ACCEPT_REQUEST_SHA256_MISMATCH');
    const codes = codesOf(e);
    assert.ok(codes.includes('FLEET_ACCEPT_REQUEST_SHA256_MISMATCH') && codes.includes('REQUEST_REFUSED'), codes.join());
    assert.deepEqual(e.detail.checks.filter(c => c.code === 'FLEET_DELIVERY_SUBJECT_CHANGED').map(c => c.field),
      ['request.version', 'request.repository', 'request.ancestor']);
    assert.ok(e.detail.checks.some(c => c.field === 'shape.keys'), '少一个键');
    assert.ok(e.detail.checks.some(c => c.field === 'hashes.deliveryAssetsSha256'));
    assert.ok(lines(e).length > codes.length, '每项一行');
    return true;
  });
});

test('T8 stagedInput：单项不符的码不变', async () => {
  const { env } = stagedEnv(stagedRequest());
  await assert.rejects(buildInput(env, { isAncestor: () => false }), e => e.code === 'FLEET_DELIVERY_SUBJECT_CHANGED' && codesOf(e).length === 1);
  await assert.rejects(buildInput({ ...env, FLEET_REQUEST_SHA256: '0'.repeat(64) }, { isAncestor: () => true }), e => e.code === 'FLEET_ACCEPT_REQUEST_SHA256_MISMATCH' && codesOf(e).length === 1);
  await assert.rejects(buildInput({ ...env, FLEET_ACCEPTANCE_SHA256: 'a'.repeat(64) }, { isAncestor: () => true }), e => e.code === 'FLEET_DELIVERY_INPUT_REFUSED');
});

test('T10 stagedInput：密钥的负载读不出时，后面各项标 NOT_JUDGED', async () => {
  const { env } = stagedEnv(stagedRequest());
  const broken = { ...env, FLEET_DELIVERY_KEY: `${KEY}.${Buffer.from('not json').toString('base64url')}` };
  await assert.rejects(buildInput(broken, { isAncestor: () => true }), e => {
    assert.equal(e.code, 'FLEET_DELIVERY_INPUT_REFUSED');
    const judged = e.detail.checks.filter(c => c.status === 'NOT_JUDGED');
    assert.deepEqual(judged.map(c => c.field), ['request.bytes', 'request.sha256', 'request.shape', 'request.version', 'request.repository', 'request.ancestor', 'request.drill_reserved']);
    assert.ok(judged.every(c => c.because.length > 0));
    return true;
  });
});

// ---- T9：checkRequestOnRelease（经 seal，同一份判定；prepare 走同一函数）
test('T9 checkRequestOnRelease：SHA256SUMS 的 tar 与 release.json 的 commit 同时不符，一次报全，顶层码是第一项的码', async t => {
  const w = await prepWorld(t, { spawnGh: false });
  await w.prep();
  await w.setState(st => {
    const s0 = st.assets.find(a => a.name === 'SHA256SUMS');
    s0.b64 = Buffer.from(Buffer.from(s0.b64, 'base64').toString('utf8').replace(w.source.archive_sha256, '9'.repeat(64))).toString('base64');
    const a = st.assets.find(x => x.name === `${TAG}.release.json`);
    const rel = JSON.parse(Buffer.from(a.b64, 'base64').toString('utf8'));
    rel.source.commit = 'b2'.repeat(20);
    const b = Buffer.from(JSON.stringify(rel, null, 1) + '\n');
    a.b64 = b.toString('base64'); a.size = b.length; a.sha256 = sha(b);
  });
  await assert.rejects(w.sealIt(), e => {
    assert.equal(e.code, 'ACCEPTANCE_ARCHIVE_NOT_THE_RELEASES');
    const fields = e.detail.checks.filter(c => c.status !== 'NOT_JUDGED').map(c => `${c.code}:${c.field}`);
    assert.ok(fields.includes('ACCEPTANCE_ARCHIVE_NOT_THE_RELEASES:SHA256SUMS.tar'), fields.join());
    assert.ok(fields.includes('ACCEPTANCE_RELEASE_METADATA_NOT_THE_REQUESTS:release.json.commit'), fields.join());
    assert.ok(fields.includes('ACCEPTANCE_RELEASE_METADATA_NOT_THE_REQUESTS:release.json.sha256'), fields.join());
    return true;
  });
});

test('T10 checkRequestOnRelease：Release 上没有 SHA256SUMS 时，依赖它的各项标 NOT_JUDGED 并写原因', async t => {
  const w = await prepWorld(t, { spawnGh: false });
  await w.prep();
  await w.setState(st => { st.assets = st.assets.filter(a => a.name !== 'SHA256SUMS'); });
  await assert.rejects(w.sealIt(), e => {
    assert.equal(e.code, 'ACCEPTANCE_ARCHIVE_NOT_THE_RELEASES');
    assert.equal(e.detail.checks[0].field, 'assets.missing');
    assert.equal(e.detail.checks[0].actual, 'SHA256SUMS');
    const judged = e.detail.checks.filter(c => c.status === 'NOT_JUDGED');
    assert.deepEqual(judged.map(c => c.field), ['SHA256SUMS.tar', 'release.json.sha256']);
    assert.ok(judged.every(c => c.because === 'SHA256SUMS is not on the Release'));
    return true;
  });
});

// ---- 返修（独审 R1 到 R4）：tar:true 的支路与进程内路径
const fsp = await import('node:fs/promises');
const pathMod = await import('node:path');
const { checkRequestOnRelease, inProcessWorkflow } = await import('../fleet/publish.mjs');

const tarWorld = async (t, { digests = false } = {}) => {
  const w = await prepWorld(t, { spawnGh: false });
  await w.prep();
  const request = JSON.parse(await fsp.readFile(w.requestFile, 'utf8'));
  const stage = pathMod.join(w.d, 'stage-t');
  await fsp.mkdir(stage, { recursive: true });
  const call = (over = {}) => checkRequestOnRelease({ ghCommand: w.gh, repo: request.repository, request, stage, kit: false, deps: w.deps, ...over });
  const sumsWrong = () => w.setState(st => {
    const s0 = st.assets.find(a => a.name === 'SHA256SUMS');
    s0.b64 = Buffer.from(Buffer.from(s0.b64, 'base64').toString('utf8').replace(request.archive_sha256, '9'.repeat(64))).toString('base64');
  });
  if (digests) await w.setState(st => { st.digests = true; });
  return { w, request, stage, call, sumsWrong, tarName: `${TAG}.tar` };
};
const fields = e => e.detail.checks.map(c => `${c.status === 'NOT_JUDGED' ? 'NJ ' : ''}${c.code}:${c.field}`);

test('R4 tar:true：SUMS 不符且下载的 tar 不是请求的 → 有 tar.recomputed 行与 source NOT_JUDGED 行', async t => {
  const { w, call, sumsWrong, tarName } = await tarWorld(t);
  await sumsWrong();
  await w.setState(st => { const a = st.assets.find(x => x.name === tarName); const b = Buffer.from('another tar'); a.b64 = b.toString('base64'); a.size = b.length; a.sha256 = sha(b); });
  await assert.rejects(call(), e => {
    assert.equal(e.code, 'ACCEPTANCE_ARCHIVE_NOT_THE_RELEASES');
    const f = fields(e);
    assert.ok(f.includes('ACCEPTANCE_ARCHIVE_NOT_THE_RELEASES:tar.recomputed'), f.join());
    assert.ok(f.includes('NJ ACCEPTANCE_SOURCE_NOT_THE_RELEASES:source'), f.join());
    return true;
  });
});

test('R4 tar:true：前面已不符且 sourceOf 抛非 ACCEPTANCE 码 → 记 NOT_JUDGED，不外抛；前面没有不符时照旧外抛', async t => {
  const { w, call, sumsWrong } = await tarWorld(t);
  const sourceHash = async () => { throw Object.assign(new Error('boom'), { code: 'EBOOM' }); };
  await assert.rejects(call({ deps: { ...w.deps, sourceHash } }), { code: 'EBOOM' });
  await sumsWrong();
  await assert.rejects(call({ deps: { ...w.deps, sourceHash } }), e => {
    assert.equal(e.code, 'ACCEPTANCE_ARCHIVE_NOT_THE_RELEASES');
    assert.ok(fields(e).includes('NJ ACCEPTANCE_SOURCE_NOT_THE_RELEASES:source'), fields(e).join());
    return true;
  });
});

test('R2 tar:true：前面已有不符时，读写 tar 出错记 NOT_JUDGED，不替换顶层码；没有不符时照旧外抛', async t => {
  const { call, sumsWrong, stage, tarName } = await tarWorld(t);
  await fsp.mkdir(pathMod.join(stage, tarName)); // stage 里的 tar 位置是个目录：读、删都出错
  await assert.rejects(call(), e => !String(e.code).startsWith('ACCEPTANCE_'), '没有不符时外抛原错');
  await sumsWrong();
  await assert.rejects(call(), e => {
    assert.equal(e.code, 'ACCEPTANCE_ARCHIVE_NOT_THE_RELEASES');
    assert.ok(fields(e).includes('NJ ACCEPTANCE_ARCHIVE_NOT_THE_RELEASES:tar.recomputed'), fields(e).join());
    assert.ok(fields(e).includes('NJ ACCEPTANCE_SOURCE_NOT_THE_RELEASES:source'), fields(e).join());
    return true;
  });
});

test('R3 tar:true：GitHub 报的 digest 不是请求的时，不用本机 heldTar 算 Source', async t => {
  const { w, call, request, tarName } = await tarWorld(t, { digests: true });
  await w.setState(st => { st.digestOf = { [tarName]: `sha256:${'7'.repeat(64)}` }; });
  const held = pathMod.join(w.d, 'held.tar');
  const state = JSON.parse(await fsp.readFile(pathMod.join(w.d, 'gh-state.json'), 'utf8'));
  await fsp.writeFile(held, Buffer.from(state.assets.find(a => a.name === tarName).b64, 'base64'));
  assert.equal(hex(await fsp.readFile(held)), request.archive_sha256, '夹具的 tar 就是请求的');
  const seen = [];
  const sourceHash = async args => { seen.push(args.artifactPath); return { ciSourceManifestSha256: 'b'.repeat(64) }; };
  await assert.rejects(call({ heldTar: held, deps: { ...w.deps, sourceHash } }), e => {
    assert.equal(e.code, 'ACCEPTANCE_ARCHIVE_NOT_THE_RELEASES');
    assert.ok(fields(e).includes('ACCEPTANCE_ARCHIVE_NOT_THE_RELEASES:asset.digest'), fields(e).join());
    return true;
  });
  assert.ok(!seen.includes(held), `Source 不该算在本机 heldTar 上：${seen.join()}`);
});

test('R1 进程内路径：stderr 多行时 annotation 含全部项与末尾后缀，杂行不并入', async () => {
  const stderr = [
    '::error title=接受通用版本::FLEET_ACCEPT_REQUEST_VERSION',
    'FLEET_ACCEPT_REQUEST_VERSION request.version: actual "g000099", expected "g000030"',
    'FLEET_ACCEPT_REQUEST_COMMIT request.commit: actual "main", expected 40 hex（没有读取任何凭据，没有开出请求）',
    'secret postgres://u:p@h/d',
    '::notice::x',
    'FLEET_AFTER_NOTICE not an error continuation', ''].join('\n');
  const { fleetWorkflow } = inProcessWorkflow({ env: { GITHUB_ACTIONS: 'true', GITHUB_WORKSPACE: 'W', GITHUB_TOKEN: 'ghs_x' }, fetchTag: async () => ({ status: 0, stderr: '' }),
    run: async () => ({ status: 1, stdout: '', stderr }) });
  await assert.rejects(fleetWorkflow('project', { repository: REPO, version: 'g000030', requestSha256: 'a'.repeat(64), commit: 'c'.repeat(40) }, {}), e => {
    assert.equal(e.message, 'FLEET_DELIVERY_WORKFLOW_REFUSED');
    assert.deepEqual(e.annotation.split('\n'), [
      'FLEET_ACCEPT_REQUEST_VERSION',
      'FLEET_ACCEPT_REQUEST_VERSION request.version: actual "g000099", expected "g000030"',
      'FLEET_ACCEPT_REQUEST_COMMIT request.commit: actual "main", expected 40 hex（没有读取任何凭据，没有开出请求）']);
    return true;
  });
});
