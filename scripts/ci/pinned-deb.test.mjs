// scripts/ci/pinned-deb.mjs（任务 ae9796a9）：CI 取的 .deb 只凭 config/ci-toolchain.json 钉住的 SHA-256 认，按来源顺序换处取。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fetchPinnedDeb } from './pinned-deb.mjs';

const GOOD = Buffer.from('pinned deb bytes');
const BAD = Buffer.from('a later revision');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const PATH = 'pool/main/x/x/x_1.0-1_amd64.deb';
const policy = (pin, sources = ['http://mirror.invalid/ubuntu', 'https://archive.invalid/ubuntu', 'https://snapshot.invalid/ubuntu/20261210T000000Z']) => ({
  linux: { git: '2.43.0', debSources: sources, debs: { x: pin } },
});
const PIN = { path: PATH, sha256: sha256(GOOD) };

// 桩：按地址给出响应或抛错，并记下取过哪些地址。
function stub(table) {
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(url);
    const answer = table[url];
    if (answer instanceof Error) throw answer;
    if (typeof answer === 'number') return new Response('', { status: answer });
    return new Response(answer);
  };
  return { asked, fetchImpl };
}

test('第一个来源字节与钉住的 SHA-256 不符时换下一处，取第二处相符的字节', async () => {
  const { asked, fetchImpl } = stub({
    [`http://mirror.invalid/ubuntu/${PATH}`]: BAD,
    [`https://archive.invalid/ubuntu/${PATH}`]: GOOD,
  });
  const { url, bytes } = await fetchPinnedDeb(policy(PIN), 'x', { fetchImpl });
  assert.equal(url, `https://archive.invalid/ubuntu/${PATH}`);
  assert.deepEqual(bytes, GOOD);
  assert.deepEqual(asked, [`http://mirror.invalid/ubuntu/${PATH}`, `https://archive.invalid/ubuntu/${PATH}`], '相符即停，不再取快照');
});

test('前两处 HTTP 出错或网络失败时落到快照（pool 删了被取代的版本）', async () => {
  const { fetchImpl } = stub({
    [`http://mirror.invalid/ubuntu/${PATH}`]: new Error('fetch failed'),
    [`https://archive.invalid/ubuntu/${PATH}`]: 404,
    [`https://snapshot.invalid/ubuntu/20261210T000000Z/${PATH}`]: GOOD,
  });
  const { url } = await fetchPinnedDeb(policy(PIN), 'x', { fetchImpl });
  assert.equal(url, `https://snapshot.invalid/ubuntu/20261210T000000Z/${PATH}`);
});

test('所有来源都失败时抛错，错误信息逐个列出每个来源与原因', async () => {
  const { fetchImpl } = stub({
    [`http://mirror.invalid/ubuntu/${PATH}`]: BAD,
    [`https://archive.invalid/ubuntu/${PATH}`]: 404,
    [`https://snapshot.invalid/ubuntu/20261210T000000Z/${PATH}`]: 503,
  });
  await assert.rejects(fetchPinnedDeb(policy(PIN), 'x', { fetchImpl }), (error) => {
    const lines = error.message.split('\n');
    assert.match(lines[0], /^x 各来源都取不到钉住的字节/);
    assert.equal(lines.length, 4, error.message);
    assert.match(lines[1], new RegExp(`^http://mirror\\.invalid/ubuntu/${PATH}：SHA-256 为 ${sha256(BAD)}，与钉住的不符$`));
    assert.match(lines[2], /^https:\/\/archive\.invalid\/ubuntu\/\S+：HTTP 404$/);
    assert.match(lines[3], /^https:\/\/snapshot\.invalid\/ubuntu\/20261210T000000Z\/\S+：HTTP 503$/);
    return true;
  });
});

test('未钉（缺 path、sha256 或来源）时不取任何地址就抛错', async () => {
  const cases = [
    { linux: { debSources: ['http://mirror.invalid/ubuntu'], debs: {} } },
    policy({ sha256: PIN.sha256 }),
    policy({ path: PATH }),
    policy({ path: PATH, sha256: 'F'.repeat(64) }),
    policy({ path: 'x_1.0-1_amd64.deb', sha256: PIN.sha256 }),
    policy(PIN, []),
    { linux: { debs: { x: PIN } } },
    undefined,
  ];
  for (const bad of cases) {
    const { asked, fetchImpl } = stub({});
    await assert.rejects(fetchPinnedDeb(bad, 'x', { fetchImpl }), /没有钉住 x/, JSON.stringify(bad));
    assert.deepEqual(asked, []);
  }
});

test('仓库的 config/ci-toolchain.json 钉了 git 与 libicu60，git 的包与 linux.git 声明同版本', () => {
  const real = JSON.parse(readFileSync(new URL('../../config/ci-toolchain.json', import.meta.url), 'utf8'));
  const { git, debSources, debs } = real.linux;
  assert.ok(Array.isArray(debSources) && debSources.length > 0, 'linux.debSources 为空');
  for (const source of debSources) {
    assert.match(source, /^https?:\/\/\S+[^/]$/, `来源 ${source} 不是不带结尾斜杠的地址`);
  }
  assert.match(debSources.at(-1), /^https:\/\/snapshot\.ubuntu\.com\/ubuntu\/\d{8}T\d{6}Z$/, '快照（固定时间戳）排最后');
  for (const name of ['git', 'libicu60']) {
    assert.match(debs?.[name]?.path ?? '', /^pool\/\S+\.deb$/, `linux.debs.${name}.path`);
    assert.match(debs?.[name]?.sha256 ?? '', /^[0-9a-f]{64}$/, `linux.debs.${name}.sha256`);
  }
  assert.ok(debs.git.path.includes(`/git_${git}-`), `linux.git 是 ${git}，钉住的包却是 ${debs.git.path}`);
});
