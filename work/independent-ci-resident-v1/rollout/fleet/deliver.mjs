// 0756e88d §1：唯一投递入口。一条命令把一个 Release 的全部资产下到 bootstrap 能收的目录：
//   node rollout/fleet/deliver.mjs --version <v> --dir deliver-<v>
// 每个资产都走 fetch.mjs 的 fetchFleetReleaseAsset：匿名 Release 链接、不带令牌；每次重试重新解析签名 URL；
// `.part` 加 Range 续传，收到 416 或区间对不上就删 .part 从头下；退避与总时限沿用 fetch.mjs 现有值。
// gh、curl、API 主机都不出现在这条路上。
// 清单由这段代码选，调用方没有传清单的参数：先取 <tag>.candidate.SHA256SUMS，每个资产下完按它核摘要，
// 对不上删掉重下；role-image 再与 <tag>.first-install.SHA256SUMS 交叉核，两份不一致拒绝；
// candidate 清单里没有条目的资产直接拒绝（FLEET_DELIVERY_ASSET_MANIFEST_REFUSED），不回头读 SHA256SUMS。
// 全部核过才写 <dir>/ready.json（bootstrap 的 assets 步骤只收有它的目录）。起 bootstrap 不在这里：
// 调用方用 deliverRelease(opts)，CLI 只是薄壳。
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_DEADLINE_MS, DEFAULT_REPO, TRANSPORT, fetchFleetReleaseAsset, sha256File } from './fetch.mjs';
import { deliveryAssetManifestName } from './delivery-assets.mjs';

const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const NAME = /^[A-Za-z0-9._+-]+$/;
const SUMS_LINE = /^([0-9a-fA-F]{64}) [ *]?(.+)$/;
const fail = (code, detail) => { throw Object.assign(new Error(detail === undefined ? code : `${code} ${JSON.stringify(detail)}`), { code, detail }); };
const check = (ok, code, detail) => { if (!ok) fail(code, detail); };

// SHA256SUMS 行：`<64 hex>  <name>`（publish.mjs 的 sumsText 同格式，fetch.mjs 的 fetchPackage 同正则）。
const parseSums = (bytes, what, { nonEmpty = false } = {}) => {
  const sums = new Map();
  for (const line of bytes.toString('utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const m = SUMS_LINE.exec(line);
    check(m && NAME.test(m[2]) && !sums.has(m[2]), 'FLEET_DELIVERY_ASSET_MANIFEST_REFUSED', { what, line: line.slice(0, 120) });
    sums.set(m[2], m[1].toLowerCase());
  }
  check(!nonEmpty || sums.size > 0, 'FLEET_DELIVERY_ASSET_MANIFEST_REFUSED', { what });
  return sums;
};

// 下载并按 hash 核：对不上就删掉重下，直到下成或 fetch.mjs 的总时限到点（FETCH_DEADLINE 是 fatal，直接抛出）。
const deliverAsset = async ({ fetch, file, hash }) => {
  for (;;) {
    check(await fetch(), 'FETCH_ASSET_MISSING', path.basename(file));
    if (await sha256File(file) === hash) return fs.stat(file);
    await fs.rm(file, { force: true });
  }
};

export async function deliverRelease({ version, dir, repository = DEFAULT_REPO, releaseBase = 'https://github.com',
  now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), deadlineMs = DEFAULT_DEADLINE_MS } = {}) {
  check(VERSION.test(version ?? ''), 'USAGE', 'version');
  check(typeof dir === 'string' && dir, 'USAGE', 'dir');
  const target = path.resolve(dir);
  const tag = `fleet-node-${version}`;
  await fs.mkdir(target, { recursive: true });
  const stop = now() + deadlineMs;
  const fetch = name => fetchFleetReleaseAsset({ repository, version, name, file: path.join(target, name),
    maxBytes: TRANSPORT.archiveMax, deadline: stop, tag, releaseBase, now, sleep });

  // 清单由代码选：candidate 清单覆盖全部资产，是唯一被核的清单。
  const candidateName = deliveryAssetManifestName(version);
  check(await fetch(candidateName), 'FLEET_DELIVERY_ASSET_MANIFEST_REFUSED', candidateName);
  const candidate = parseSums(await fs.readFile(path.join(target, candidateName)), candidateName, { nonEmpty: true });
  // role-image 的交叉核：first-install.SHA256SUMS 点名的每一个 role-image 都必须在 candidate 清单里且摘要相同，
  // candidate 里的每个 role-image 也必须在 first-install 清单里。任一份点名而另一份没有，就拒绝。
  // 两份都不是兜底：通用 SHA256SUMS 永远不读。
  const firstInstallName = `${tag}.first-install.SHA256SUMS`;
  const firstInstall = await fetch(firstInstallName)
    ? parseSums(await fs.readFile(path.join(target, firstInstallName)), firstInstallName) : new Map();
  for (const [name, hash] of firstInstall) {
    if (name.startsWith('role-image-')) check(candidate.get(name) === hash, 'FLEET_DELIVERY_ASSET_MANIFEST_REFUSED', name);
  }
  for (const [name, hash] of candidate) {
    if (name.startsWith('role-image-')) check(firstInstall.get(name) === hash, 'FLEET_DELIVERY_ASSET_MANIFEST_REFUSED', name);
  }

  // 全部资产：下、按 candidate 清单核、对不上删掉重下。ready.json 只在这之后写。
  const assets = [];
  for (const name of [...candidate.keys()].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) {
    const hash = candidate.get(name);
    const stat = await deliverAsset({ fetch: () => fetch(name), file: path.join(target, name), hash });
    assets.push({ name, sha256: hash, size: stat.size });
  }
  // acceptance.json 不在 candidate 清单里：它是发布后单独上传的 Owner 验收记录，清单没点它的名，也不因“不在清单”被拒。
  // bootstrap.ps1 的 Get-RequiredAssets 点名 fleet-node-<v>.acceptance.json，所以用同一个匿名 fetch 把它下到同一目录，
  // 摘要与大小照下到的字节算，一起进 ready.json。下不到就按现有错误码抛出，不吞。
  const acceptanceName = `${tag}.acceptance.json`;
  const acceptanceFile = path.join(target, acceptanceName);
  check(await fetch(acceptanceName), 'FETCH_ASSET_MISSING', acceptanceName);
  const acceptanceStat = await fs.stat(acceptanceFile);
  assets.push({ name: acceptanceName, sha256: await sha256File(acceptanceFile), size: acceptanceStat.size });
  // assets 按名字字节序：与 candidate 资产同一次排序，不依赖下成的先后。
  assets.sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
  // 字段名与 bootstrap 的校验一致（另一个执行在写）：version + assets[{name, sha256, size}]，不要改。
  await fs.writeFile(path.join(target, 'ready.json'), `${JSON.stringify({ version, assets }, null, 2)}\n`);
  return { ok: true, version, dir: target, assets };
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { version: { type: 'string' }, dir: { type: 'string' } }, allowPositionals: false });
    check(values.version && values.dir, 'USAGE');
    const result = await deliverRelease({ version: values.version, dir: values.dir });
    console.log(JSON.stringify({ ok: true, version: result.version, dir: result.dir, assets: result.assets.length }));
  } catch (error) {
    console.log(JSON.stringify({ ok: false, code: typeof error?.code === 'string' ? error.code : 'FLEET_DELIVERY_FAILED',
      detail: String(error?.message ?? error).slice(0, 300) }));
    process.exitCode = 1;
  }
}
