// Task d8cca54f PR-2: package names are g + six digits (old) or g + Beijing time to the second (new, no upper limit). The accept gate
// picks the previous sealed package by number (BigInt), never by text order, skips a name without an accepted request (a dead name of a
// superseded reservation), and names the package by its time in the run summary.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { buildInput, renderSummary, replayPreviousInterfaces, versionNames, REQUEST_CONTRACT } from '../../../../scripts/ci/whimwren-fleet-accept.mjs';
import { REQUEST_FLEET_REFS } from '../../src/fleet-acceptance.mjs';
import { versionOrderOf } from '../../src/selfcheck.mjs';

const repository = 'acme/widgets';
const grantId = '11111111-2222-4333-8444-555555555555', receiptId = '11111111-2222-4333-8444-555555555556';
const candidateCommit = 'c'.repeat(40);
const chars = 'abcdef0123456789';
// g000027 起请求带 deliveryAssetsSha256（publish.mjs readRequest）；时间戳都在其后。
const staged = version => (versionOrderOf(version) ?? 0n) >= 27n ? { deliveryAssetsSha256: '3'.repeat(64) } : {};
const numbered = Array.from({ length: 15 }, (_, i) => `g${String(23 + i).padStart(6, '0')}`);   // g000023..g000037

function world(versions, { dead = [] } = {}) {
  const requests = new Map(versions.filter(v => !dead.includes(v)).map((version, i) => [version, JSON.stringify({ repository, version,
    commit: chars[i % chars.length].repeat(40), contract: REQUEST_CONTRACT, archive_sha256: chars[i % chars.length].repeat(64),
    ciSourceManifestSha256: '1'.repeat(64), firstInstallKitSha256: '2'.repeat(64), ...staged(version),
    fleetRefs: Object.fromEntries(REQUEST_FLEET_REFS.map(key => [key, key === 'formalRoles' ? {} : grantId])) })]));
  const replayed = [];
  const deps = {
    listVersions: () => versions, isAncestor: () => true, isPinned: () => true,
    fetchImpl: async url => {
      const body = requests.get(url.split('/').at(-2).slice('fleet-node-'.length));
      return body === undefined ? new Response('Not Found', { status: 404 }) : new Response(body);
    },
    readStatus: async resource => ({ resources: [resource], request_sha256: resource.split('/').at(-1), status: 'accepted',
      grant_id: grantId, receipt_id: receiptId, accepted_at: '2026-12-05T00:00:00.000Z', sealed_acceptance_sha256: '5'.repeat(64) }),
    replay: async ({ commit, previous }) => {
      replayed.push(previous.version);
      return { status: 'PASS', commit, previousCommit: previous.commit, migrationsSha256: '6'.repeat(64) };
    },
    clock: () => 1,
  };
  return { deps, replayed };
}
const env = { GITHUB_REPOSITORY: repository, GITHUB_SHA: candidateCommit, GITHUB_RUN_ID: '4', GITHUB_RUN_ATTEMPT: '1' };

test('预检候选（只有仓库和 commit）的上一代是清单里最大的已接受号，越过死号', async () => {
  const dead = 'g20261206130000';
  for (const versions of [[...numbered, 'g20261205000900', 'g20261205000930', 'g20261206120000', dead],
    [dead, 'g20261206120000', 'g20261205000930', 'g20261205000900', ...numbered.toReversed()]]) {
    const { deps, replayed } = world(versions, { dead: [dead, 'g20261205000930'] });
    const result = await replayPreviousInterfaces(env, deps);
    assert.deepEqual(replayed, ['g20261206120000'], versions.join());
    assert.equal(result.previous.version, 'g20261206120000');
  }
});

test('一万年前后按数值选：g100000101000000 排在 g99991231235959 之后', async () => {
  for (const versions of [[...numbered, 'g99991231235959', 'g100000101000000'], ['g100000101000000', 'g99991231235959', ...numbered]]) {
    const { deps, replayed } = world(versions);
    assert.equal((await replayPreviousInterfaces(env, deps)).previous.version, 'g100000101000000', versions.join());
    assert.deepEqual(replayed, ['g100000101000000']);
  }
});

test('非法写法不参与选择；只有编号时选择不变', async () => {
  const { deps, replayed } = world(['g000024', 'g000025', 'g000036', 'g0000037', 'g1234567', 'g20261305000000', 'g020261205000900']);
  const result = await replayPreviousInterfaces(env, deps);
  assert.deepEqual(replayed, ['g000036']);
  assert.equal(result.previous.version, 'g000036');
});

test('时间戳版本（含 101 位名）走带交付证据的接受路，不走 legacy', async () => {
  for (const version of ['g20261205000900', `g1${'0'.repeat(90)}0101000000`]) {
    const request = Buffer.from(JSON.stringify({ repository, version, commit: 'a'.repeat(40), contract: REQUEST_CONTRACT,
      archive_sha256: 'b'.repeat(64), ciSourceManifestSha256: '1'.repeat(64), firstInstallKitSha256: '2'.repeat(64), ...staged(version),
      fleetRefs: Object.fromEntries(REQUEST_FLEET_REFS.map(key => [key, key === 'formalRoles' ? {} : grantId])) }));
    const requestSha256 = createHash('sha256').update(request).digest('hex');
    const sums = Buffer.from(`${'b'.repeat(64)}  fleet-node-${version}.tar\n`);
    const fetchImpl = async url => new Response(url.endsWith('/SHA256SUMS') ? sums : request);
    const input = await buildInput({ GITHUB_REPOSITORY: repository, FLEET_VERSION: version, FLEET_REQUEST_SHA256: requestSha256,
      FLEET_OPERATION: 'project', FLEET_DELIVERY_KEY: 'k'.repeat(59) }, { fetchImpl, isAncestor: () => true, isPinned: () => true });
    assert.equal(input.delivery.operation, 'project', version);
    assert.equal(input.delivery.candidate.version, version);
    assert.deepEqual(input.resources, [`fleet-node:${repository}/${version}/${'b'.repeat(64)}/${requestSha256}`]);
  }
});

test('标题按显示规则：时间戳写北京时间并带原名，旧号显示原名', () => {
  const tar = 'a'.repeat(64), request = 'b'.repeat(64);
  for (const [version, title] of [['g000037', '## 确认通用节点包 g000037'],
    ['g20261205000900', '## 确认通用节点包 2026-12-05 00:09:00（北京时间，g20261205000900）'],
    ['g100000101000000', '## 确认通用节点包 10000-01-01 00:00:00（北京时间，g100000101000000）'],
    ['g000022', '## 接受通用节点包：fleet.accept'], ['g1234567', '## 接受通用节点包：fleet.accept']]) {
    const text = renderSummary({ status: 'pending', resources: [`fleet-node:acme/widgets/${version}/${tar}/${request}`], request_sha256: request,
      confirm_url: 'https://example.invalid/confirm', request_id: 'r', expires_at: 'e' });
    assert.equal(text.split('\n')[0], title, version);
  }
});

// b886f783 PR-D（用例 5）：versionNames 列两类 tag，exec 可注入。
test('versionNames 列两类 tag；exec 可注入，argv 含两类模式', () => {
  const seen = [];
  const names = versionNames({ exec: (command, args) => {
    seen.push([command, args]);
    return 'fleet-node-g20261205000900\nfleet-node-v20261213093000\n';
  } });
  assert.deepEqual(names, ['g20261205000900', 'v20261213093000']);
  const argv = seen[0][1].join(' ');
  assert.ok(argv.includes('refs/tags/fleet-node-g*'), argv);
  assert.ok(argv.includes('refs/tags/fleet-node-v*'), argv);
});
