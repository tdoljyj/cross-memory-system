// 0756e88d 设计 §1.1–1.2 与 §5 测试 1–3：唯一投递入口 rollout/fleet/deliver.mjs。
// 本地假 Release 服务器（不碰网络、无 gh、无 curl）：
// 1) 第一次中途断开，入口续传成功且摘要与 candidate 清单一致；
// 2) 重定向目标不支持续传（416，或 200 且无 content-range），入口删 .part 从头下并成功，且对 API 主机与令牌不发 Range；
// 3) role-image 只在 SHA256SUMS 有、candidate 清单无条目，入口拒绝并报 FLEET_DELIVERY_ASSET_MANIFEST_REFUSED。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { deliverRelease } from '../fleet/deliver.mjs';
import { deliveryAssetManifestName, sumsText } from '../fleet/delivery-assets.mjs';
import { sha256File } from '../fleet/fetch.mjs';
import { removeTestDirectory } from '../../../../scripts/ci/test-temp-cleanup.mjs';

const repository = 'fixture/fleet';
const version = 'g000025';
const tag = `fleet-node-${version}`;
// 简报把 TEMP 定为 D:/agent-temp/0756e88d/tmp；不用系统临时目录。
const TEMP = 'D:/agent-temp/0756e88d/tmp';
const sha = b => createHash('sha256').update(b).digest('hex');
const sleepless = async () => {};
const sortedNames = names => [...names].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));

async function tempDir(t, prefix) {
  await fs.mkdir(TEMP, { recursive: true });
  const d = await fs.mkdtemp(path.join(TEMP, prefix));
  t.after(() => removeTestDirectory(d));
  return d;
}

async function startServer(t, handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url, range: req.headers.range ?? null, auth: req.headers.authorization ?? null });
    handler(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return { requests, base: `http://127.0.0.1:${server.address().port}` };
}

// 小资产：tar 64 KiB、role image 32 KiB，其余几十字节。不下真实 433MB。
// acceptance.json 是发布后单独上传的 Owner 验收记录：Release 上有它，candidate 清单里没有它。
function fixtureAssets({ roleImageInCandidate = true, roleImageInPlainSums = false } = {}) {
  const tar = Buffer.alloc(64 * 1024, 7);
  const image = Buffer.alloc(32 * 1024, 3);
  const imageName = `role-image-${sha(image)}.tar.gz`;
  const releaseJson = Buffer.from(`{"version":"${version}","tag":"${tag}"}\n`);
  const plainSums = Buffer.from(`${sha(tar)}  ${tag}.tar\n${roleImageInPlainSums ? `${sha(image)}  ${imageName}\n` : ''}`);
  // 交叉核的清单：role image 的合法出处之一（first-install.SHA256SUMS）
  const firstInstall = Buffer.from(sumsText(new Map([[imageName, sha(image)]])));
  const acceptance = Buffer.from(`{"version":"${version}","tag":"${tag}","archive_sha256":"${sha(tar)}"}\n`);
  const acceptanceName = `${tag}.acceptance.json`;
  const candidate = new Map([
    [`${tag}.tar`, sha(tar)], [`${tag}.release.json`, sha(releaseJson)], ['SHA256SUMS', sha(plainSums)],
    [`${tag}.first-install.SHA256SUMS`, sha(firstInstall)],
    ...(roleImageInCandidate ? [[imageName, sha(image)]] : []),
  ]);
  const assets = new Map([
    [`${tag}.tar`, tar], [`${tag}.release.json`, releaseJson], ['SHA256SUMS', plainSums],
    [`${tag}.first-install.SHA256SUMS`, firstInstall], [deliveryAssetManifestName(version), Buffer.from(sumsText(candidate))],
    [imageName, image], [acceptanceName, acceptance],
  ]);
  return { assets, imageName, tar, candidate, acceptance, acceptanceName };
}

test('deliver 测试 1：第一次中途断开，入口续传成功且摘要与 candidate 清单一致', async t => {
  const { assets, candidate, tar, acceptanceName } = fixtureAssets();
  let dropped = false;
  const { requests, base } = await startServer(t, (req, res) => {
    const name = decodeURIComponent(req.url.split('/').at(-1));
    const bytes = assets.get(name);
    if (!bytes) return res.writeHead(404).end();
    const range = /^bytes=(\d+)-$/.exec(req.headers.range ?? '');
    if (range) {
      const from = Number(range[1]);
      if (from >= bytes.length) return res.writeHead(416).end();
      const rest = bytes.subarray(from);
      // tar 的第一段续传（.part 停在 512 字节处）在 body 中途断线：客户端必须从 .part 现有长度续上
      if (name === `${tag}.tar` && from === 512 && !dropped) {
        dropped = true;
        res.writeHead(206, { 'content-length': rest.length, 'content-range': `bytes ${from}-${bytes.length - 1}/${bytes.length}` });
        res.write(rest.subarray(0, 1024), () => { res.destroy(); });
        return;
      }
      res.writeHead(206, { 'content-length': rest.length, 'content-range': `bytes ${from}-${bytes.length - 1}/${bytes.length}` });
      return res.end(rest);
    }
    res.writeHead(200, { 'content-length': bytes.length });
    res.end(bytes);
  });
  const dir = path.join(await tempDir(t, 'fleet-deliver-resume-'), `deliver-${version}`);
  // 预置 .part 的前 512 字节（像一次被截断的下载留下的）：入口必须带着 Range 从 512 续，而不是从头下
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${tag}.tar.part`), tar.subarray(0, 512));
  const result = await deliverRelease({ version, dir, repository, releaseBase: base, sleep: sleepless });
  assert.equal(result.ok, true);
  assert.equal(result.assets.length, candidate.size + 1);
  assert.ok(dropped, '假服务器确实断了一次');
  const ranged = requests.filter(r => r.range && r.url.endsWith(`/${tag}.tar`));
  assert.ok(ranged.length >= 2, `断开后必须用 Range 续传；请求记录：${JSON.stringify(requests.map(r => [r.url, r.range]))}`);
  assert.equal(ranged[0].range, 'bytes=512-', '续传起点应在 .part 现有长度处');
  assert.ok(!requests.some(r => r.auth !== null), '这条路上没有令牌');
  for (const [name, hash] of candidate) assert.equal(await sha256File(path.join(dir, name)), hash, name);
  const ready = JSON.parse(await fs.readFile(path.join(dir, 'ready.json'), 'utf8'));
  assert.equal(ready.version, version);
  assert.deepEqual(ready.assets.map(a => a.name), sortedNames([...candidate.keys(), acceptanceName]));
  for (const [name, hash] of candidate) {
    const entry = ready.assets.find(a => a.name === name);
    assert.equal(entry.sha256, hash);
    assert.equal(entry.size, (await fs.stat(path.join(dir, name))).size);
  }
  assert.ok(requests.every(r => !r.url.endsWith('.part')), '.part 不留在目录里');
});

test('deliver 测试 2：重定向目标不支持续传时删 .part 从头下，Range 不发给 API 主机也不带令牌', async t => {
  for (const mode of ['416', '200-without-content-range']) {
    const root = await tempDir(t, `fleet-deliver-norange-${mode === '416' ? 'a' : 'b'}-`);
    const { assets, candidate, tar, acceptanceName } = fixtureAssets();
    let base = '';
    const { requests, base: served } = await startServer(t, (req, res) => {
      const prefix = `/${repository}/releases/download/${tag}/`;
      if (req.url.startsWith(prefix)) {
        // 第一跳：匿名 Release 链接，只回重定向（签名 URL 每次重新解析）
        const name = decodeURIComponent(req.url.slice(prefix.length));
        return res.writeHead(302, { location: `${base}/signed/${encodeURIComponent(name)}` }).end();
      }
      if (req.url.startsWith('/signed/')) {
        // 重定向目标：收到 Range 时不续传——416，或 200 且无 content-range
        const name = decodeURIComponent(req.url.slice('/signed/'.length));
        const bytes = assets.get(name);
        if (!bytes) return res.writeHead(404).end();
        if (req.headers.range) {
          if (mode === '416') return res.writeHead(416, { 'content-range': `bytes */${bytes.length}` }).end();
          return res.writeHead(200, { 'content-length': bytes.length }).end(bytes);
        }
        res.writeHead(200, { 'content-length': bytes.length });
        res.end(bytes);
        return;
      }
      res.writeHead(404).end();
    });
    base = served;
    const dir = path.join(root, `deliver-${version}`);
    // 预置一段错误的 .part：必须被删掉/覆盖后从头下成
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${tag}.tar.part`), Buffer.alloc(512, 9));
    const result = await deliverRelease({ version, dir, repository, releaseBase: base, sleep: sleepless });
    assert.equal(result.ok, true, mode);
    assert.equal(result.assets.length, candidate.size + 1, mode);
    assert.equal(await sha256File(path.join(dir, `${tag}.tar`)), sha(tar), mode);
    for (const [name, hash] of candidate) assert.equal(await sha256File(path.join(dir, name)), hash, `${mode} ${name}`);
    const ready = JSON.parse(await fs.readFile(path.join(dir, 'ready.json'), 'utf8'));
    assert.equal(ready.version, version, mode);
    // 续传尝试确实发给过重定向目标（Range），之后从头下成
    const signed = requests.filter(r => r.url.startsWith('/signed/'));
    assert.ok(signed.some(r => r.range !== null), `${mode}: 重定向目标应收到过 Range`);
    if (mode === '416') {
      const firstRanged = signed.findIndex(r => r.range !== null);
      assert.ok(signed.slice(firstRanged + 1).some(r => r.range === null), '416 后必须删 .part 从头下');
    }
    // 对 API 主机与令牌不发 Range：所有请求都在这台假 Release 服务器上，且都不带 authorization
    assert.ok(!requests.some(r => r.auth !== null), `${mode}: 不发令牌`);
    assert.ok(requests.every(r => r.url.startsWith(`/${repository}/releases/download/`) || r.url.startsWith('/signed/')),
      `${mode}: 不碰 API 主机`);
  }
});

test('deliver 测试 3：role-image 不在 candidate 清单里就拒绝，不回头读 SHA256SUMS', async t => {
  // role-image 只在 SHA256SUMS 与 first-install.SHA256SUMS 里有，candidate 清单无条目
  const { assets, imageName, candidate } = fixtureAssets({ roleImageInCandidate: false, roleImageInPlainSums: true });
  const { requests, base } = await startServer(t, (req, res) => {
    const name = decodeURIComponent(req.url.split('/').at(-1));
    const bytes = assets.get(name);
    if (!bytes) return res.writeHead(404).end();
    res.writeHead(200, { 'content-length': bytes.length });
    res.end(bytes);
  });
  const dir = path.join(await tempDir(t, 'fleet-deliver-refuse-'), `deliver-${version}`);
  await assert.rejects(deliverRelease({ version, dir, repository, releaseBase: base, sleep: sleepless }),
    error => error?.code === 'FLEET_DELIVERY_ASSET_MANIFEST_REFUSED');
  // 半截/被拒的目录不得有 ready.json
  assert.equal(await fs.stat(path.join(dir, 'ready.json')).then(() => true, () => false), false);
  // 拒绝基于 candidate 清单：它被读过；但 role-image 与通用 SHA256SUMS 都不回头去读
  assert.ok(requests.some(r => r.url.endsWith(`/${deliveryAssetManifestName(version)}`)), 'candidate 清单应先被取到');
  assert.ok(requests.every(r => !r.url.includes('role-image')), '不得去下 role-image');
  assert.ok(requests.every(r => !r.url.endsWith('/SHA256SUMS')), '不得回头读 SHA256SUMS');
  assert.ok(!candidate.has(imageName), '前提：candidate 清单没有 role-image 条目');
});

test('deliver 测试 4：acceptance.json 不在 candidate 清单里，也要下进目录并写进 ready.json 的 assets', async t => {
  const { assets, candidate, acceptance, acceptanceName } = fixtureAssets();
  const { requests, base } = await startServer(t, (req, res) => {
    const name = decodeURIComponent(req.url.split('/').at(-1));
    const bytes = assets.get(name);
    if (!bytes) return res.writeHead(404).end();
    res.writeHead(200, { 'content-length': bytes.length });
    res.end(bytes);
  });
  const dir = path.join(await tempDir(t, 'fleet-deliver-acceptance-'), `deliver-${version}`);
  const result = await deliverRelease({ version, dir, repository, releaseBase: base, sleep: sleepless });
  assert.equal(result.ok, true);
  // 前提：Release 上有它，candidate 清单里没有它（清单外的资产不因“不在清单”被拒）
  assert.ok(!candidate.has(acceptanceName), '前提：candidate 清单没有 acceptance.json 条目');
  assert.ok(requests.some(r => r.url.endsWith(`/${encodeURIComponent(acceptanceName)}`)), 'acceptance.json 应被下到');
  // 目录里必须有它：bootstrap.ps1 的 Get-RequiredAssets 点名 fleet-node-<v>.acceptance.json
  const onDisk = path.join(dir, acceptanceName);
  assert.equal(await fs.stat(onDisk).then(() => true, () => false), true, '目录里要有 acceptance.json');
  const stat = await fs.stat(onDisk);
  assert.equal(stat.size, acceptance.length);
  // ready.json 的 assets 里有它：name、sha256（下完后自己算的摘要）、size
  const ready = JSON.parse(await fs.readFile(path.join(dir, 'ready.json'), 'utf8'));
  const entry = ready.assets.find(a => a.name === acceptanceName);
  assert.ok(entry, `ready.json 的 assets 要有 ${acceptanceName}`);
  assert.equal(entry.sha256, await sha256File(onDisk));
  assert.equal(entry.sha256, sha(acceptance));
  assert.equal(entry.size, stat.size);
  // 它和 candidate 里的资产一起按名字字节序排
  assert.deepEqual(ready.assets.map(a => a.name), sortedNames([...candidate.keys(), acceptanceName]));
  assert.equal(result.assets.length, candidate.size + 1);
});
