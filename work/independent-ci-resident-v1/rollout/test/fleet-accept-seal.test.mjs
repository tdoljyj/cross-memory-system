// Real seal and accept commands through the existing resident-node suite. GitHub and the acceptance door are controlled fixtures.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { planFiles } from '../../../../scripts/ci/ci-required-selection.mjs';
import { fetchCandidatePrerequisites } from '../fleet/candidate-preflight.mjs';
import * as publishModule from '../fleet/publish.mjs';
import { deliverySubject } from '../fleet/delivery-preflight.mjs';
import { deliveryWorkflowClient, deliveryWorkflowPacket } from '../fleet/delivery-workflow.mjs';
import { transportAssetNames } from '../fleet/fetch.mjs';
import { RELEASE_OWNER } from '../fleet/release-admission.mjs';
import { fleetReleaseWorkflow } from '../fleet/release-migration-workflow.mjs';
import { INTERFACES_LABEL, requirementsDigest, SNAPSHOT_LABEL } from '../fleet/release-migrations.mjs';
import { GRANT, GRANT_RECEIPT, IMAGE, PREREQ_PINS, REPO, TAG, fakeRetry, fakeTime, fillPrereqCache, prepWorld, resourceOf, sealedNothing, sha, timed, uploadsOf, world } from '../fleet/test/publish-fixtures.mjs';

// 本机发布入口已删（任务 51776de0 PR-D）：这些用例直接调发布函数，与发布工作流里 main 调的是同一组函数。
// 参数照 publish.mjs 的命令行写法，只解析这里用到的几项。
const localPublish = (argv, deps = {}) => {
  const [sub, ...rest] = argv;
  const { values } = parseArgs({ args: rest, options: { commit: { type: 'string' }, dir: { type: 'string' }, out: { type: 'string' }, image: { type: 'string', multiple: true },
    'transport-base': { type: 'string' }, 'prereq-directory': { type: 'string' }, wait: { type: 'string' }, repo: { type: 'string' } } });
  const options = { commit: values.commit, dir: path.resolve(values.dir), out: path.resolve(values.out), images: values.image ?? [],
    transportBase: values['transport-base'] && path.resolve(values['transport-base']), prereqDirectory: values['prereq-directory'] && path.resolve(values['prereq-directory']),
    repo: values.repo, ghCommand: deps.ghCommand, deps };
  if (sub === 'publish') return publishModule.publishCommit({ ...options, wait: values.wait === undefined ? undefined : Number(values.wait), onPending: deps.onPending, onNotice: deps.onNotice });
  return (deps.prepareCommit ?? publishModule.prepareCommit)(options);
};


test('prepare 的角色镜像上传耗时 11 分钟，单次完成', async t => {
  const w = await prepWorld(t, { spawnGh: false });
  const transferMs = 11 * 60_000;
  const timeouts = [];
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const ghCommand = (args, timeout) => {
    if (args[0] === 'release' && args[1] === 'upload' && path.basename(args[3]) === path.basename(w.image)) {
      timeouts.push(timeout);
      if (timeout > 0 && timeout < transferMs) {
        elapsed += timeout;
        return { status: null, stderr: 'GitHub command timed out' };
      }
      elapsed += transferMs;
    }
    return w.gh(args);
  };
  assert.equal((await w.prep({ ghCommand })).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
  assert.deepEqual(timeouts, [undefined]);
  assert.equal((await w.assets()).filter(asset => asset.name === path.basename(w.image)).length, 1);
});

test('prepare retries a kit upload after EOF, checking the Release before uploading again', async t => {
  const w = await prepWorld(t, { spawnGh: false });
  const name = `${TAG}.first-install-kit.json`;
  const attempts = [];
  const ghCommand = args => {
    if (args[0] === 'release' && args[1] === 'view') attempts.push('view');
    if (args[0] === 'release' && args[1] === 'upload' && path.basename(args[3]) === name) {
      assert.ok(!args.includes('--clobber'));
      attempts.push('upload');
      if (attempts.filter(action => action === 'upload').length === 1) {
        return { status: 1, stderr: `Get "https://api.github.com/repos/${REPO}/releases/tags/${TAG}": EOF` };
      }
    }
    return w.gh(args);
  };
  const result = await w.prep({ ghCommand });
  assert.equal(result.status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
  const first = attempts.indexOf('upload');
  assert.deepEqual(attempts.slice(first, attempts.lastIndexOf('upload') + 1), ['upload', 'view', 'upload']);
  assert.equal((await w.kitAssets()).length, 1);
});

test('prepare immediately rejects HTTP 422 already_exists on kit upload', async t => {
  const w = await prepWorld(t, { spawnGh: false });
  const name = `${TAG}.first-install-kit.json`;
  const callsAfterFailure = [];
  const stderr = 'HTTP 422: Validation Failed (code: already_exists)';
  let failed = false;
  const ghCommand = args => {
    if (failed) callsAfterFailure.push(args);
    if (args[0] === 'release' && args[1] === 'upload' && path.basename(args[3]) === name) {
      failed = true;
      return { status: 1, stderr };
    }
    return w.gh(args);
  };
  await assert.rejects(w.prep({ ghCommand }), { code: 'PUBLISH_GH_RELEASE_UPLOAD_FAILED', detail: { asset: name, stderr } });
  assert.deepEqual(callsAfterFailure, []);
  await assert.rejects(fs.access(w.requestFile));
});

test('上传响应丢失后按名称、大小和摘要确认，冲突时拒绝补传', async t => {
  const name = `${TAG}.first-install-kit.json`;
  for (const fault of ['相同字节', '大小不同', '同大小但摘要不同']) {
    await t.test(fault, async ts => {
      const w = await prepWorld(ts, { spawnGh: false });
      const attempts = [];
      const ghCommand = args => {
        if (args[0] === 'release' && args[1] === 'upload' && path.basename(args[3]) === name) {
          attempts.push('upload');
          assert.ok(!args.includes('--clobber'));
          assert.equal(w.gh(args).status, 0);
          if (fault !== '相同字节') {
            const state = JSON.parse(readFileSync(w.state, 'utf8'));
            const asset = state.assets.find(x => x.name === name);
            const bytes = Buffer.from(asset.b64, 'base64');
            const other = fault === '大小不同' ? bytes.subarray(1) : bytes;
            other[0] ^= 1;
            Object.assign(asset, { size: other.length, b64: other.toString('base64') });
            writeFileSync(w.state, JSON.stringify(state));
          }
          return { status: 1, stderr: 'write: connection reset by peer' };
        }
        // the read-back of the sent bytes: the view, then the asset's own byte-range read (gh api .../releases/assets/<id>)
        if (attempts.length && ((args[0] === 'release' && args[1] === 'view') || args[0] === 'api')) attempts.push(args[0] === 'api' ? 'api' : args[1]);
        return w.gh(args);
      };
      if (fault === '相同字节') {
        assert.equal((await w.prep({ ghCommand })).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
        assert.deepEqual(attempts.slice(0, 2), ['upload', 'view']);
        assert.ok(attempts.includes('api'), `回读是该资产的字节区间读（gh api .../releases/assets/<id>）：${JSON.stringify(attempts.slice(0, 4))}`);
      } else {
        await assert.rejects(w.prep({ ghCommand }), { code: 'PUBLISH_FIRST_INSTALL_KIT_ALREADY_ATTACHED_DIFFERENT' });
        assert.deepEqual(attempts.slice(0, 2), ['upload', 'view']);
        assert.equal(attempts.includes('api'), fault !== '大小不同', `大小不同就不下载：${JSON.stringify(attempts.slice(0, 4))}`);
        await assert.rejects(fs.access(w.requestFile));
      }
      assert.equal(attempts.filter(x => x === 'upload').length, 1);
    });
  }
});

test('发布读回重试 HTTP 503 和 TLS 握手超时，下载从已有字节续传', async t => {
  const w = await prepWorld(t, { spawnGh: false });
  let failedView = false;
  const ranges = [];
  const retry = fakeRetry();
  const ghCommand = Object.assign(args => {
    if (args[0] === 'release' && args[1] === 'view' && !failedView) {
      failedView = true;
      return { status: 1, stderr: 'HTTP 503: Service Unavailable' };
    }
    const range = /^Range: bytes=(\d+)-$/.exec(String(args.find(x => /^Range: bytes=\d+-$/.test(String(x))) ?? ''));
    if (args[0] === 'api' && range) {
      ranges.push(Number(range[1]));
      if (ranges.length === 1) {
        // the first byte-range read hands back one byte and then dies: the next one continues from the bytes already held (§3.4)
        return { status: 1, stdout: 'x', stderr: 'net/http: TLS handshake timeout' };
      }
    }
    return w.gh(args);
  }, { retry });
  assert.equal((await w.prep({ ghCommand })).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
  assert.ok(failedView);
  assert.ok(ranges.length > 1, 'the dropped read is asked again');
  assert.ok(ranges[1] > 0, `the second read starts at the bytes held, not at zero: ${JSON.stringify(ranges.slice(0, 3))}`);
});

// A read that keeps answering 502 is asked again until the 600 s budget of waiting is spent (1 s x2, no wait over 64 s, PLAN-9a53e7c8
// §3.1): the fake waits say so without sleeping, and the refusal is still the view's own code. 404 keeps failing at once (an answer).
test('发布查询遇持续 502 时用满 600 秒退避预算才判失败，HTTP 404 即使含超时字样也立即失败', async t => {
  for (const { stderr, budget } of [
    { stderr: '502 Bad Gateway', budget: true },
    { stderr: 'HTTP 404: Not Found (request timeout)', budget: false },
  ]) {
    await t.test(stderr, async ts => {
      const w = await prepWorld(ts, { spawnGh: false });
      let views = 0;
      const retry = fakeRetry();
      const ghCommand = Object.assign(args => {
        assert.deepEqual(args.slice(0, 2), ['release', 'view']);
        views++;
        return { status: 1, stderr };
      }, { retry });
      await assert.rejects(w.prep({ ghCommand }), { code: 'PUBLISH_GH_RELEASE_VIEW_FAILED', detail: stderr });
      if (!budget) {
        assert.equal(views, 1);
        assert.deepEqual(retry.waits, [], 'a 404 waits for nothing');
        return;
      }
      const waited = retry.waits.reduce((sum, ms) => sum + ms, 0);
      assert.ok(retry.waits.length > 1, `the view is asked again: ${views}`);
      assert.ok(waited >= 600_000, `the budget is what ends it: ${waited} ms of waiting`);
      assert.ok(retry.waits.every(ms => ms <= 64_000), `no single wait over 64 s: ${Math.max(...retry.waits)}`);
      assert.equal(views, retry.waits.length + 1, 'every wait is one more read');
    });
  }
});

test('封存读取遇到二级限流时退避，下一次等待超出截止时间即停止', async t => {
  const w = await prepWorld(t, { spawnGh: false });
  await w.prep();
  const time = fakeTime('2026-11-27T00:00:00Z');
  const stderr = 'HTTP 403: You have exceeded a secondary rate limit.';
  const timeouts = [];
  // the fake waits go through the case's own clock (random() = 1: the throttle's floor of 60 s exactly), so the backoff is deterministic
  const ghCommand = Object.assign((args, timeout) => {
    if (args[0] === 'release' && args[1] === 'view') {
      timeouts.push(timeout);
      return { status: 1, stderr };
    }
    return w.gh(args);
  }, { retry: { sleep: time.sleep, random: () => 1 } });
  await assert.rejects(timed(w, time, { ghCommand, deadline: time.now + 90_000 }), { code: 'PUBLISH_GH_RELEASE_VIEW_FAILED', detail: stderr });
  assert.deepEqual(timeouts, [90_000, 30_000]);
  assert.deepEqual(time.slept, [60_000]);
  assert.deepEqual(await w.opens(), []);
});

const legacyNode = (id, name, mode, observedAt) => ({ id, name, state: 'active', mode,
  registrationVersion: 4, bindingGeneration: 2, identityFingerprint: 'c'.repeat(64), bindingLive: true, rebindPending: false,
  reportedSourceSha256: 'd'.repeat(64), heartbeatAt: observedAt, heartbeatSequence: 81,
  reportedState: 'NORMAL', serviceRunning: true, onDuty: mode === 'ACTIVE', evidence: null });

test('prepare 发布可复验的运输资产，续跑保持正式 tar、清单和请求字节', async t => {
  const old = await world(t, 'g000024');
  const w = await prepWorld(t, { version: 'g000025', released: false, spawnGh: false });
  const oldTag = old.source.release_tag;
  const name = `${oldTag}.acceptance.json`;
  const accepted = Buffer.from(JSON.stringify({ contract: publishModule.ACCEPTANCE_CONTRACT, repository: REPO,
    version: old.source.version, commit: old.source.commit, archive_sha256: old.source.archive_sha256 }));
  await fs.writeFile(w.state, JSON.stringify({ calls: [], assets: [], other: {
    [oldTag]: [{ name, size: accepted.length, b64: accepted.toString('base64') }]
  } }));
  const tags = w.deps.versionTags;
  const deps = { ...w.deps, versionTags: { ...tags, read: tag => tag === oldTag ? {
    contract: 'clued.independent-ci.fleet-package-generation/1', version: old.source.version, release_tag: oldTag,
    commit: old.source.commit, archive_sha256: old.source.archive_sha256
  } : tags.read(tag) } };
  const transportBase = path.join(old.build, `${oldTag}.tar`);
  const bad = Buffer.from(old.tar);
  bad[0] ^= 1;
  await fs.writeFile(transportBase, bad);
  await assert.rejects(w.prep({ deps, transportBase }), { code: 'PUBLISH_TRANSPORT_BASE_SHA_MISMATCH' });
  assert.deepEqual(await w.assets(), []);
  await fs.writeFile(transportBase, old.tar);
  await w.prep({ deps, transportBase });
  const assets = new Map((await w.assets()).map(asset => [asset.name, Buffer.from(asset.b64, 'base64')]));
  const version = w.source.version, tarName = `${w.source.release_tag}.tar`;
  assert.deepEqual(assets.get(tarName), w.tar);
  assert.match(assets.get('SHA256SUMS').toString(), new RegExp(`${w.source.archive_sha256}  ${tarName}\\n`));
  assert.doesNotMatch(assets.get('SHA256SUMS').toString(), /transport-|\.delta\.gz|\.tar\.gz/);
  for (const kind of ['gzip', 'delta']) {
    const { meta, payload } = transportAssetNames(version, kind);
    const descriptor = JSON.parse(assets.get(meta));
    assert.deepEqual([descriptor.version, descriptor.repository, descriptor.archive_sha256, descriptor.archive_bytes, descriptor.sha256],
      [version, REPO, w.source.archive_sha256, w.tar.length, sha(assets.get(payload))]);
    if (kind === 'gzip') assert.deepEqual(gunzipSync(assets.get(payload)), w.tar);
    else assert.deepEqual(descriptor.base, { version: old.source.version, bytes: old.tar.length, sha256: old.source.archive_sha256 });
  }
  const request = await fs.readFile(w.requestFile);
  assert.equal(JSON.parse(request).archive_sha256, w.source.archive_sha256);
  const uploads = await uploadsOf(w);
  await w.prep({ deps, transportBase });
  assert.deepEqual(await uploadsOf(w), uploads);
  assert.deepEqual(await fs.readFile(w.requestFile), request);
});

const fixtureKit = () => ({ record: { repository: 'tdoljyj/cross-memory-system', scope: 'project:11111111-1111-4111-8111-111111111111' } });
const prepareFixtures = { readKit: fixtureKit, verifyDeliveryTree: () => {}, checkCandidateBytes: () => {}, admitRelease: async subject => ({ ...subject, status: 'PASS' }) };

function gen27Tags(w) {
  return { ...w.deps.versionTags, list: async () => ['fleet-node-g000025', 'fleet-node-g000026', ...await w.deps.versionTags.list()] };
}

function fleetProjection(candidate, at, fault) {
  const nodes = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'].map((id, i) => {
    const row = legacyNode(id, i === 0 ? 'DESK' : 'TURING', i === 0 ? 'ACTIVE' : 'STANDBY', at);
    return { ...row, state: 'pending', generation: 26, bindingLive: fault !== 'revoked' || i === 0, evidence: i === 1 ? null : {
      schemaVersion: 2, nodeId: row.id, registrationVersion: row.registrationVersion, bindingGeneration: row.bindingGeneration,
      currentHeartbeat: true, packageVersion: 'g000026', installGeneration: 5, brokerObservedAt: at, linuxObservedAt: at, observedAt: at,
      brokerEvidenceSha256: '1'.repeat(64), linuxFactsSha256: '2'.repeat(64), installReceiptSha256: '3'.repeat(64),
      evidenceSha256: '4'.repeat(64), windowsSourceSha256: row.reportedSourceSha256, linuxSourceSha256: row.reportedSourceSha256,
      linuxReady: true, linuxConsistent: true, operations: true, connectionCarry: true, acl: true, processClearance: true,
    } };
  });
  nodes.push({ id: '33333333-3333-4333-8333-333333333333', name: 'LEFT', state: 'retired' });
  // Two rows the registry check refuses: a second eligible row under DESK's name and a state the registry does not know.
  if (fault === 'bad-rows') {
    nodes[1].name = 'DESK';
    nodes[2].state = 'unknown';
  }
  return { candidate, repository: candidate.repository, scope: candidate.scope, observedAt: at, complete: true,
    snapshotToken: 'e'.repeat(64), nodes };
}

async function stagedProjection(operation, candidate, details, time, fault, runSha = candidate.commit) {
  const { buildInput, qualifyDelivery } = await import('../../../../scripts/ci/clued-fleet-accept.mjs');
  const { deliveryWorkflowClient, deliveryWorkflowPacket } = await import('../fleet/delivery-workflow.mjs');
  assert.equal(operation, 'preflight');
  const deps = { fetchImpl: async () => assert.fail('暂存预检不得读 Release'), isAncestor: commit => commit === candidate.commit,
    isPinned: () => assert.fail('暂存预检不得读取正式 tag') };
  let env, packet;
  const calls = [];
  const read = deliveryWorkflowClient({
    runGh: args => {
      if (args[0] === 'workflow') {
        env = { GITHUB_SHA: runSha, GITHUB_REPOSITORY: candidate.repository };
        for (const [i, arg] of args.entries()) {
          if (arg !== '-f' || !args[i + 1].startsWith('fleet_')) continue;
          const [key, value] = args[i + 1].split('=');
          env[key.toUpperCase()] = value;
        }
        assert.equal(env.FLEET_OPERATION, 'project');
        return { status: 0, stdout: `https://github.com/${candidate.repository}/actions/runs/81\n` };
      }
      return { status: 0, stdout: args.includes('--log') ? packet + '\n' : JSON.stringify({ status: packet ? 'completed' : 'in_progress',
        conclusion: packet ? 'success' : null, attempt: 1, event: 'workflow_dispatch', headBranch: 'main', headSha: runSha }) };
    },
    sleep: async () => {
      await assert.rejects(buildInput(env, { ...deps, isAncestor: () => false }), /FLEET_DELIVERY_SUBJECT_CHANGED/);
      await assert.rejects(buildInput({ ...env, FLEET_REQUEST_SHA256: '0'.repeat(64) }, deps), /FLEET_ACCEPT_REQUEST_SHA256_MISMATCH/);
      const input = await buildInput(env, deps);
      assert.deepEqual(input.delivery.candidate, candidate);
      const now = new Date(time.now).toISOString();
      const projection = fleetProjection(candidate, fault === 'stale' ? '2026-11-27T00:00:00Z' : now, fault);
      const result = await qualifyDelivery(input, async (kind, subject) => {
        calls.push(kind);
        assert.equal(kind, 'project');
        assert.deepEqual(subject, candidate);
        return projection;
      }, time.clock);
      packet = deliveryWorkflowPacket({ operation, candidate, result }, input.delivery.transportKey, candidate.requestSha256);
    },
  });
  const result = await read(operation, candidate, details, { signal: new AbortController().signal });
  assert.deepEqual(calls, ['stale', 'bad-rows'].includes(fault) ? ['project'] : ['project', 'project']);
  assert.equal(Object.hasOwn(result, 'nodes'), false);
  return result;
}

async function publishWorld(t, overrides = {}, build = {}) {
  const w = await prepWorld(t, { version: 'g000027', released: false, spawnGh: false, ...build });
  const time = fakeTime('2026-11-27T01:00:00Z');
  const phases = [], confirms = [], links = [];
  let mainStatus = 'identical';
  const approve = () => Object.assign(w.door, { status: 'accepted', grant: GRANT, receipt: GRANT_RECEIPT,
    acceptedAt: new Date(time.now).toISOString() });
  const deps = { ...w.deps, ...prepareFixtures, clock: time.clock, sleep: time.sleep,
    ghCommand: args => args[1]?.includes('/compare/main...') ? { status: 0, stdout: JSON.stringify({ status: mainStatus }) } : w.gh(args),
    versionTags: gen27Tags(w), onPending: link => links.push(link),
    fleetWorkflow: async (operation, candidate, details) => {
      phases.push(operation);
      if (operation === 'preflight') return stagedProjection(operation, candidate, details, time);
      if (operation === 'project') {
        const view = fleetProjection(candidate, new Date(time.now).toISOString());
        return { first: view, last: view };
      }
      assert.equal(operation, 'confirm');
      confirms.push(details);
      w.door.sealedDigest = details.acceptanceSha256;
      return { status: 'sealed', ...details };
    }, ...overrides };
  w.door.status = 'none';
  // 本机发布入口已删（任务 51776de0 PR-D）：这些用例直接调发布函数，与发布工作流里 main 调的是同一组函数
  const run = (extra = {}, command = 'publish', directory = w.build, args = []) => {
    const all = { ...deps, ...extra };
    const prereqDirectory = args[0] === '--prereq-directory' ? path.resolve(args[1]) : undefined;
    const options = { commit: w.source.commit, dir: directory, out: w.out, images: [w.image], prereqDirectory, ghCommand: all.ghCommand, deps: all };
    return command === 'publish'
      ? publishModule.publishCommit({ ...options, wait: 1, onPending: all.onPending, onNotice: all.onNotice })
      : (all.prepareCommit ?? publishModule.prepareCommit)(options);
  };
  return { w, time, phases, confirms, links, approve, deps, run, advanceMain: () => { mainStatus = 'behind'; } };
}

test('976a131c：登记环运行落在 main 的新尖端、候选是其祖先时照常判登记', async t => {
  const { run, phases, time } = await publishWorld(t);
  const fleetWorkflow = async (operation, candidate, details) => {
    phases.push(operation);
    return stagedProjection(operation, candidate, details, time, undefined, 'f'.repeat(40));
  };
  assert.equal((await run({ fleetWorkflow }, 'prepare')).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
  assert.deepEqual(phases, ['preflight']);
});

// B7 rename: the second case is a template sealed before the rename, whose acceptance was published (and sealed) under the clued name;
// the published file says which name it carries, and the template is reused the same way.
for (const legacyName of [false, true]) test(legacyName ? 'B7 改名：改名前封存的模板（接受文件带 clued 旧名）同样复用'
  : '发布机没有已装节点时，从已封存 Release 复用精确 kit 和 Source 引用', async t => {
  const prior = await prepWorld(t, { version: 'g000025', released: false, spawnGh: false });
  await prior.prep();
  const time = fakeTime('2026-11-27T01:00:00Z');
  Object.assign(prior.door, { status: 'accepted', grant: GRANT, receipt: GRANT_RECEIPT, acceptedAt: new Date(time.now).toISOString() });
  const fleetWorkflow = async (operation, candidate, details) => {
    if (operation === 'project') {
      const view = { ...fleetProjection(candidate, new Date(time.now).toISOString()), nodes: [] };
      return { first: view, last: view };
    }
    assert.equal(operation, 'confirm');
    prior.door.sealedDigest = details.acceptanceSha256;
    return { status: 'sealed', ...details };
  };
  const old = await timed(prior, time, { deps: { ...prior.deps, clock: time.clock, sleep: time.sleep, fleetWorkflow } });
  assert.equal(old.status, 'FLEET_ACCEPTANCE_SEALED');
  if (legacyName) {
    const stateFile = path.join(prior.d, 'gh-state.json'), state = JSON.parse(await fs.readFile(stateFile, 'utf8'));
    const asset = state.assets.find(a => a.name === `${prior.source.release_tag}.acceptance.json`);
    const sealed = JSON.parse(Buffer.from(asset.b64, 'base64').toString('utf8'));
    assert.equal(sealed.contract, 'whimwren.independent-ci.fleet-node-acceptance/1');
    const legacy = Buffer.from(JSON.stringify({ ...sealed, contract: 'clued.independent-ci.fleet-node-acceptance/1' }, null, 2) + '\n');
    Object.assign(asset, { b64: legacy.toString('base64'), size: legacy.length, sha256: sha(legacy) });
    await fs.writeFile(stateFile, JSON.stringify(state));
    old.acceptanceSha256 = sha(legacy);
  }
  const { w, deps } = await publishWorld(t);
  // 上一已封存模板只从 Release（带 acceptance.json）加接受门读：G: 盘索引不在（index: null）
  const { kitOf, fleetMaterial, ...candidateDeps } = deps;
  // the byte-range read of an asset (gh api .../releases/assets/<id>) names the asset by id, so the earlier Release's assets are read from the
  // world that holds them, as its release commands are
  const priorIdSet = new Set((await prior.assets()).map(a => String(a.id)));
  const ghCommand = args => (args[0] === 'release' && args[2] === prior.source.release_tag)
    || (args[0] === 'api' && priorIdSet.has(String(args[1] ?? '').split('/').pop()))
    ? prior.gh(args) : deps.ghCommand(args);
  const run = () => w.prep({ root: path.join(w.d, 'no-resident'), ghCommand, now: time.now, index: null,
    deps: { ...candidateDeps, readStatus: prior.deps.readStatus } });
  prior.door.sealedDigest = '0'.repeat(64);
  await assert.rejects(run(), { code: 'PREPARE_SEALED_TEMPLATE_REFUSED' });
  assert.deepEqual(await w.assets(), []);
  prior.door.sealedDigest = old.acceptanceSha256;
  const result = await run();
  const request = JSON.parse(await fs.readFile(result.request, 'utf8'));
  const priorRequest = JSON.parse(await fs.readFile(prior.requestFile, 'utf8'));
  assert.equal(result.templateVersion, 'g000025');
  assert.equal(request.firstInstallKitSha256, priorRequest.firstInstallKitSha256);
  assert.deepEqual(request.fleetRefs, priorRequest.fleetRefs);
});

// prepare's byte check as far as the prerequisites go: every pinned file readable where prepare says it is, of its pinned bytes (the real
// check also reads archive members and node.exe pins, which these few-byte fixture files do not have; candidate-preflight.mjs)
const prereqBytesAt = async ({ assets, directory }) => {
  const manifest = JSON.parse(await fs.readFile(assets.find(a => a.name.endsWith('.prereq-manifest.json')).file, 'utf8'));
  for (const [item, kind] of [...manifest.items.map(i => [i, i.kind]), ...manifest.debs.map(d => [d, 'deb'])]) {
    const file = typeof directory === 'function' ? directory(item, kind) : path.join(directory, ...(kind === 'deb' ? ['debs'] : []), item.fileName);
    const bytes = await fs.readFile(file).catch(() => null);
    if (!bytes) throw Object.assign(new Error('PREPARE_PREREQ_UNREADABLE'), { code: 'PREPARE_PREREQ_UNREADABLE', detail: { field: item.name ?? item.package, asset: item.fileName } });
    assert.equal(sha(bytes), item.sha256, item.fileName);
  }
};
const filesUnder = async root => (await fs.readdir(root, { recursive: true, withFileTypes: true }).catch(() => []))
  .filter(entry => entry.isFile()).map(entry => path.relative(root, path.join(entry.parentPath, entry.name)).replaceAll('\\', '/')).sort();
const cachedPins = (except = []) => PREREQ_PINS.filter(p => !except.includes(p.fileName)).map(p => `${p.sha256}/${p.fileName}`).sort();

test('前置件按清单摘要从本机缓存取：不带 --prereq-directory、构建目录下也没有 prereq 时照样通过', async t => {
  const { w, run } = await publishWorld(t);
  await assert.rejects(fs.access(path.join(w.build, 'prereq')), { code: 'ENOENT' });
  assert.equal((await run({ checkCandidateBytes: prereqBytesAt }, 'prepare')).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
});

test('缓存为空时按钉住的 URL 下载、验过摘要才落缓存；字节不符即拒，缓存不留该文件', async t => {
  for (const fault of [null, 'gh.bin']) await t.test(fault ?? '钉值字节', async t => {
    const { w, run } = await publishWorld(t);
    const prereqCacheRoot = path.join(w.d, 'empty-cache');
    const fetched = [];
    const downloadPrereq = async (url, file) => {
      const pin = PREREQ_PINS.find(p => p.url === url);
      fetched.push(pin.fileName);
      const body = Buffer.from(pin.body);
      if (pin.fileName === fault) body[0] ^= 1;
      await fs.writeFile(file, body);
    };
    const result = run({ checkCandidateBytes: prereqBytesAt, prereqCacheRoot, downloadPrereq }, 'prepare');
    if (!fault) {
      assert.equal((await result).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
      assert.deepEqual(fetched.sort(), PREREQ_PINS.map(p => p.fileName).sort());
      assert.deepEqual(await filesUnder(prereqCacheRoot), cachedPins());
      return;
    }
    await assert.rejects(result, e => e.code === 'PREPARE_PREREQ_SHA256_CHANGED' && JSON.stringify(e.detail).includes(fault));
    assert.deepEqual(await filesUnder(prereqCacheRoot), cachedPins([fault]), '错字节不进缓存，也不留临时名');
    await assert.rejects(fs.access(w.requestFile), { code: 'ENOENT' });
  });
});

test('前置件缺两项时一次报全两项', async t => {
  const { w, run } = await publishWorld(t);
  const prereqCacheRoot = path.join(w.d, 'partial-cache');
  const missing = ['python.bin', 'fixture-deb_1.0_amd64.deb'];
  await fillPrereqCache(prereqCacheRoot, missing);
  const error = await run({ checkCandidateBytes: prereqBytesAt, prereqCacheRoot }, 'prepare').then(() => null, e => e);
  assert.equal(error?.code, 'PREPARE_PREREQ_UNREADABLE');
  for (const name of missing) assert.ok(JSON.stringify(error.detail).includes(name), name);
});

// 4d3278dc (PLAN-4d3278dc §3.2): every pinned URL down, as snapshot.ubuntu.com was on 12-09: a download fails with HTTP 503 (retry: true). `fetched`: every download asked of a pinned URL. The store is w.prereqStore (publish-fixtures.mjs).
const STORE_TAG = 'fleet-prereqs';
const deadUrls = () => {
  const fetched = [];
  return { fetched,
    downloadPrereq: async url => { fetched.push(url); throw Object.assign(new Error('HTTP 503'), { code: 'PREPARE_PREREQ_DOWNLOAD_REFUSED', retry: true }); } };
};
const storeNames = (pins = PREREQ_PINS) => pins.map(p => `sha256-${p.sha256}`).sort();

test('4d3278dc T1：缓存齐全、钉住的地址一律 503：照常写出请求；fleet-prereqs 按摘要存齐每个钉值，且在版本 Release 之前建好', async t => {
  const { w, run } = await publishWorld(t);
  const { fetched, downloadPrereq } = deadUrls();
  const result = await run({ checkCandidateBytes: prereqBytesAt, downloadPrereq }, 'prepare').catch(e => e);
  assert.equal(result.status ?? result.code, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN', JSON.stringify(result.detail ?? null));
  assert.deepEqual(fetched, [], 'no pinned URL is downloaded');
  const store = w.prereqStore;
  assert.deepEqual(store.assets.map(a => a.name).sort(), storeNames(), 'exactly one sha256-<pin> per pinned file');
  for (const p of PREREQ_PINS) assert.ok(store.assets.find(a => a.name === `sha256-${p.sha256}`).body.equals(p.body), p.fileName);
  assert.equal(store.creates.length, 1);
  assert.ok(store.creates[0].includes('--latest=false'), store.creates[0].join(' '));
  const versionCreated = store.events.findIndex(e => e.tag === w.source.release_tag && e.op === 'create');
  const storeDone = store.events.findLastIndex(e => e.tag === STORE_TAG);
  assert.ok(storeDone >= 0 && versionCreated > storeDone, JSON.stringify(store.events));
});

test('4d3278dc T2：缓存为空、fleet-prereqs 里已有每个钉值、钉住的地址一律 503：从存放处取齐进缓存，照常写出请求', async t => {
  const { w, run } = await publishWorld(t);
  const prereqCacheRoot = path.join(w.d, 'empty-cache');
  w.prereqStore.fill();
  const { fetched, downloadPrereq } = deadUrls();
  const result = await run({ checkCandidateBytes: prereqBytesAt, prereqCacheRoot, downloadPrereq }, 'prepare').catch(e => e);
  assert.equal(result.status ?? result.code, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN', JSON.stringify(result.detail ?? null));
  assert.deepEqual(fetched, [], 'no pinned URL is downloaded');
  assert.deepEqual(await filesUnder(prereqCacheRoot), cachedPins());
  assert.deepEqual(w.prereqStore.events.filter(e => e.tag === STORE_TAG), [], 'a complete store is left as it is');
});

test('4d3278dc T3：缓存与 fleet-prereqs 都空、钉住的地址一律 503：拒 PREPARE_PREREQ_UNREADABLE 并一次列全，什么也不建不传', async t => {
  const { w, run } = await publishWorld(t);
  const prereqCacheRoot = path.join(w.d, 'empty-cache');
  const { fetched, downloadPrereq } = deadUrls();
  const error = await run({ checkCandidateBytes: prereqBytesAt, prereqCacheRoot, downloadPrereq }, 'prepare').then(() => null, e => e);
  assert.equal(error?.code, 'PREPARE_PREREQ_UNREADABLE', JSON.stringify(error?.detail ?? null));
  assert.deepEqual(error.detail.failures.map(f => f.asset).sort(), PREREQ_PINS.map(p => p.fileName).sort());
  assert.ok(error.detail.failures.every(f => f.code === 'PREPARE_PREREQ_UNREADABLE'), JSON.stringify(error.detail.failures));
  assert.equal(fetched.length, PREREQ_PINS.length * 5, 'each pinned URL is tried its five times');
  assert.deepEqual(w.prereqStore.events, [], 'no Release is created and nothing is uploaded');
  assert.deepEqual((await w.calls()).filter(c => c.args[0] === 'release' && ['create', 'upload'].includes(c.args[1])), []);
  await assert.rejects(fs.access(w.requestFile), { code: 'ENOENT' });
});

// T6: the node (bootstrap.ps1 Get-Prereq) and publish name the store the same way: its tag and asset name are delivery-assets.mjs's
// two exports, and bootstrap.ps1's literals are held to them here (this file runs in resident-node; entry-docs.test.mjs runs in no suite).
test('4d3278dc T6：bootstrap.ps1 的 fleet-prereqs 标签与资产名同 delivery-assets.mjs 一致', async () => {
  const assets = await import('../fleet/delivery-assets.mjs');
  assert.equal(typeof assets.prereqStoreName, 'function', 'delivery-assets.mjs exports prereqStoreName');
  const boot = readFileSync(new URL('../fleet/bootstrap.ps1', import.meta.url), 'utf8');
  assert.equal(/^\$PrereqStoreTag = '([^']+)'$/m.exec(boot)?.[1], assets.PREREQ_STORE_TAG);
  assert.equal(assets.PREREQ_STORE_TAG, STORE_TAG);
  const url = /function Get-PrereqStoreUrl\(\[string\]\$repository, \[string\]\$sha256\) \{\s*'https:\/\/github\.com\/' \+ \$repository \+ '\/releases\/download\/' \+ \$PrereqStoreTag \+ '\/([^']*)' \+ \$sha256(?: \+ '([^']*)')?\s*\}/.exec(boot);
  assert.ok(url, 'bootstrap.ps1 makes the store address in Get-PrereqStoreUrl');
  const digest = 'd'.repeat(64);
  assert.equal(`${url[1]}${digest}${url[2] ?? ''}`, assets.prereqStoreName(digest));
  assert.equal(assets.prereqStoreName(digest), `sha256-${digest}`);
});

// 4d3278dc: fleet-prereqs is held to the pins, as fleet-role-images is: other bytes under a pin's name are a stale upload, replaced from
// the cache; other bytes there still after the upload are refused, every such asset at once, before the version's Release is made.
test('4d3278dc：fleet-prereqs 里某个钉值是别的字节：删掉按缓存重传，读回相符，照常写出请求', async t => {
  const { w, run } = await publishWorld(t);
  w.prereqStore.fill();
  const pin = PREREQ_PINS.find(p => p.fileName === 'gh.bin');
  const stale = w.prereqStore.assets.find(a => a.name === `sha256-${pin.sha256}`);
  Object.assign(stale, { body: Buffer.alloc(pin.bytes), digest: `sha256:${'0'.repeat(64)}` });
  const result = await run({ checkCandidateBytes: prereqBytesAt }, 'prepare').catch(e => e);
  assert.equal(result.status ?? result.code, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN', JSON.stringify(result.detail ?? null));
  assert.deepEqual(w.prereqStore.assets.map(a => a.name).sort(), storeNames());
  assert.ok(w.prereqStore.assets.find(a => a.name === stale.name).body.equals(pin.body));
  assert.deepEqual(w.prereqStore.events.filter(e => e.tag === STORE_TAG), [{ tag: STORE_TAG, op: 'upload', name: stale.name }]);
});

test('4d3278dc：上传后 fleet-prereqs 读回仍是别的字节：拒 PREPARE_PREREQ_STORE_TAMPERED 并一次列全，不建版本 Release、不写请求', async t => {
  const { w, run } = await publishWorld(t);
  const bad = PREREQ_PINS.filter(p => ['gh.bin', 'fixture-deb_1.0_amd64.deb'].includes(p.fileName)).map(p => `sha256-${p.sha256}`).sort();
  for (const name of bad) w.prereqStore.tampered.add(name);
  const error = await run({ checkCandidateBytes: prereqBytesAt }, 'prepare').then(() => null, e => e);
  assert.equal(error?.code, 'PREPARE_PREREQ_STORE_TAMPERED', JSON.stringify(error?.detail ?? null));
  assert.deepEqual(error.detail.failures.map(f => f.asset).sort(), bad);
  assert.ok(error.detail.failures.every(f => f.code === 'PREPARE_PREREQ_STORE_TAMPERED'), JSON.stringify(error.detail.failures));
  assert.deepEqual(w.prereqStore.events.filter(e => e.tag !== STORE_TAG), [], 'the version Release is not made');
  await assert.rejects(fs.access(w.requestFile), { code: 'ENOENT' });
});

test('efd4b58d：真实清单的 deb 只钉在同一个 snapshot 时间戳上；钉回 pool 或混用时间戳即拒', async t => {
  const manifest = JSON.parse(readFileSync(new URL('../fleet/prereq-manifest.json', import.meta.url), 'utf8'));
  const stamps = manifest.debs.map(deb => /^https:\/\/snapshot\.ubuntu\.com\/ubuntu\/(\d{8}T\d{6}Z)\/pool\/\S+\.deb$/.exec(deb.url)?.[1]);
  assert.ok(stamps.length > 0 && stamps.every(Boolean), 'every deb url is a snapshot.ubuntu.com address');
  assert.equal(new Set(stamps).size, 1, 'one timestamp for every deb');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fleetpin'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  // the address rule refuses before any download: the stand-in is not reached
  const refusal = debs => fetchCandidatePrerequisites({ ...manifest, debs }, { root, sleep: async () => {},
    download: async () => { throw Object.assign(new Error('this case has no network'), { retry: false }); } }).then(() => null, e => e);
  const [first, ...rest] = manifest.debs;
  const pool = await refusal([{ ...first, url: first.url.replace(`https://snapshot.ubuntu.com/ubuntu/${stamps[0]}/`, 'http://archive.ubuntu.com/ubuntu/') }, ...rest]);
  assert.equal(pool?.code, 'PREPARE_PREREQ_DEB_REFUSED');
  const mixed = await refusal([{ ...first, url: first.url.replace(stamps[0], '20260101T000000Z') }, ...rest]);
  assert.equal(mixed?.code, 'PREPARE_PREREQ_DEB_REFUSED');
  assert.deepEqual(mixed.detail, { snapshots: ['20260101T000000Z', stamps[0]].sort() });
});

// 4d2db214 (PLAN-4d2db214 section 3, case 3): the real manifest with PowerShell 7's MSI passes the candidate's shape check and its pinned
// file is fetched like every other: here no download can succeed, so the refusal is the per-file one, pwsh among them, never the manifest's.
test('4d2db214：真实清单含 pwsh MSI，候选预检认这一项并照钉值去取（取不到时逐项列出，不拒整份清单）', async t => {
  const manifest = JSON.parse(readFileSync(new URL('../fleet/prereq-manifest.json', import.meta.url), 'utf8'));
  const pwsh = manifest.items.filter(i => i.name === 'pwsh');
  assert.deepEqual(pwsh.map(({ name, kind, version, fileName, sha256: digest, bytes }) => ({ name, kind, version, fileName, sha256: digest, bytes })),
    [{ name: 'pwsh', kind: 'msi', version: '7.6.11', fileName: 'PowerShell-7.6.11-win-x64.msi',
      sha256: '630c66f5d33cc658b30a3d1df597da9a02324a8704f4a912d20a99a09ab9db87', bytes: 118083584 }]);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fleetpwsh'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const error = await fetchCandidatePrerequisites(manifest, { root, sleep: async () => {},
    download: async () => { throw Object.assign(new Error('this case has no network'), { retry: false }); } }).then(() => null, e => e);
  assert.equal(error?.code, 'PREPARE_PREREQ_UNREADABLE', JSON.stringify(error?.detail ?? error?.message ?? null));
  assert.deepEqual(error.detail.failures.filter(f => f.field === 'pwsh').map(f => f.asset), ['PowerShell-7.6.11-win-x64.msi']);
  assert.equal(error.detail.failures.length, manifest.items.length + manifest.debs.length, 'every file is reported at once');
  // B7 rename: the manifest is written with whimwren; a manifest of a Release published before the rename (clued) is read the same way
  assert.equal(manifest.contract, 'whimwren.independent-ci.fleet-node-prereq-manifest/1');
  const legacy = await fetchCandidatePrerequisites({ ...manifest, contract: 'clued.independent-ci.fleet-node-prereq-manifest/1' }, { root, sleep: async () => {},
    download: async () => { throw Object.assign(new Error('this case has no network'), { retry: false }); } }).then(() => null, e => e);
  assert.equal(legacy?.code, 'PREPARE_PREREQ_UNREADABLE');
  const other = await fetchCandidatePrerequisites({ ...manifest, contract: 'whimwren.independent-ci.fleet-node-prereq-manifest/2' }, { root }).then(() => null, e => e);
  assert.equal(other?.code, 'PREPARE_PREREQ_MANIFEST_REFUSED');
});

test('--prereq-directory 只是可选来源：按摘要认领进缓存，不用再下载', async t => {
  const { w, run } = await publishWorld(t);
  const prereqCacheRoot = path.join(w.d, 'empty-cache');
  const given = path.join(w.d, 'given-prereq');
  await fs.mkdir(path.join(given, 'debs'), { recursive: true });
  for (const p of PREREQ_PINS) await fs.writeFile(path.join(given, ...(p.package ? ['debs'] : []), p.fileName), p.body);
  assert.equal((await run({ checkCandidateBytes: prereqBytesAt, prereqCacheRoot }, 'prepare', w.build, ['--prereq-directory', given])).status,
    'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
  assert.deepEqual(await filesUnder(prereqCacheRoot), cachedPins());
});

// A publisher machine without an installed node: the candidate (g000028) takes its kit and image pins from the sealed g000027.
async function templateWorld(t) {
  const prior = await publishWorld(t);
  assert.equal((await prior.run({ onPending: prior.approve })).status, 'FLEET_ACCEPTANCE_SEALED');
  const w = await prepWorld(t, { version: 'g000028', released: false, spawnGh: false });
  const priorTag = prior.w.source.release_tag;
  const time = fakeTime(new Date(prior.time.now + 60_000).toISOString());
  const tags = w.deps.versionTags;
  const versionTags = { ...tags, list: async () => ['fleet-node-g000025', 'fleet-node-g000026', 'fleet-node-g000027', ...await tags.list()] };
  const imageDownloads = [];
  const priorAssets = await prior.w.assets();
  const imageAssetId = String(priorAssets.find(a => a.name === `role-image-${IMAGE}.tar.gz`)?.id);
  const priorIdSet = new Set(priorAssets.map(a => String(a.id)));
  // the asset's own byte-range read (PLAN-9a53e7c8 §3.4) names the asset by id: the read of an asset the earlier Release holds goes to the
  // world that holds those bytes, like the release commands of that tag
  const ghCommand = args => {
    if (args[1]?.includes('/compare/main...')) return { status: 0, stdout: JSON.stringify({ status: 'identical' }) };
    if (args[0] === 'api' && String(args[1] ?? '').endsWith(`/releases/assets/${imageAssetId}`)) imageDownloads.push(args);
    if (args[0] === 'api' && priorIdSet.has(String(args[1] ?? '').split('/').pop())) return prior.w.gh(args);
    if (args[0] === 'release' && args[2] === priorTag) {
      if (args[1] === 'download' && args.some(a => a.startsWith('role-image-'))) imageDownloads.push(args);
      return prior.w.gh(args);
    }
    return w.gh(args);
  };
  const { kitOf, fleetMaterial, ...rest } = w.deps;
  const deps = { ...rest, ...prepareFixtures, readStatus: prior.w.deps.readStatus, clock: time.clock, sleep: time.sleep, versionTags,
    fleetWorkflow: (operation, candidate, details) => stagedProjection(operation, candidate, details, time) };
  const body = await fs.readFile(prior.w.image);
  const prep = (over = {}) => w.prep({ images: [], root: path.join(w.d, 'no-resident'), ghCommand, now: time.now, deps: { ...deps, ...over } });
  return { w, prep, imageDownloads, body, cached: path.join(w.deps.prereqCacheRoot, sha(body), `role-image-${IMAGE}.tar.gz`) };
}

test('第 3 步先按上一封存代清单的摘要从本机缓存取镜像：命中零下载，缓存坏一字节回落下载并覆盖', async t => {
  const hit = await templateWorld(t);
  await fs.mkdir(path.dirname(hit.cached), { recursive: true });
  await fs.writeFile(hit.cached, hit.body);
  const result = await hit.prep();
  assert.equal(result.status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
  assert.equal(result.templateVersion, 'g000027');
  assert.deepEqual(result.images, [IMAGE]);
  assert.equal(hit.imageDownloads.length, 0, '缓存命中不再从上一代 Release 下载镜像');
  const bad = await templateWorld(t);
  const broken = Buffer.from(bad.body);
  broken[0] ^= 1;
  await fs.mkdir(path.dirname(bad.cached), { recursive: true });
  await fs.writeFile(bad.cached, broken);
  assert.equal((await bad.prep()).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
  assert.equal(bad.imageDownloads.length, 1);
  assert.deepEqual(await fs.readFile(bad.cached), bad.body, '下载后按摘要覆盖缓存，下一代直接命中');
});

test('前置件不全时第 3 步开头即拒，不先下镜像', async t => {
  const x = await templateWorld(t);
  await fs.rm(path.join(x.w.deps.prereqCacheRoot, PREREQ_PINS.find(p => p.fileName === 'gh.bin').sha256), { recursive: true });
  const error = await x.prep({ checkCandidateBytes: prereqBytesAt }).then(() => null, e => e);
  assert.equal(x.imageDownloads.length, 0, '前置件检查排在取镜像之前');
  assert.equal(error?.code, 'PREPARE_PREREQ_UNREADABLE');
  assert.deepEqual(error.detail.failures.map(f => f.asset), ['gh.bin']);
});

// Step 5 holds what it uploaded to GitHub's own digest of the stored bytes (gh 2.97.0 `release view --json assets`): the image, the tar and the
// tar.gz are not downloaded back; an asset GitHub reports no digest for is downloaded as before; a digest that is not the upload's is refused.
test('第 5 步读回按 GitHub 服务端摘要核对：镜像、tar、tar.gz 零下载；摘要不符即拒；不报摘要时回落下载', async t => {
  for (const scenario of ['digest', 'no-digest', 'image', 'tar.gz']) await t.test(scenario, async t => {
    const { w, run } = await publishWorld(t);
    const tag = w.source.release_tag;
    const big = [path.basename(w.image), `${tag}.tar`, transportAssetNames(w.source.version, 'gzip').payload];
    const changed = { image: big[0], 'tar.gz': big[2] }[scenario];
    await fs.writeFile(w.state, JSON.stringify({ calls: [], assets: [], ...(scenario === 'no-digest' ? {}
      : { digests: true, ...(changed ? { digestOf: { [changed]: `sha256:${'0'.repeat(64)}` } } : {}) }) }));
    const result = await run({}, 'prepare').then(r => r, e => e);
    const all = JSON.parse(readFileSync(w.state, 'utf8'));
    const nameOfId = new Map([...(all.assets ?? []), ...Object.values(all.other ?? {}).flat()].map(a => [String(a.id), a.name]));
    const downloaded = (await w.calls()).filter(c => c.args[0] === 'api' && /\/releases\/assets\/[0-9]+$/.test(String(c.args[1] ?? '')))
      .map(c => nameOfId.get(String(c.args[1]).split('/').pop()) ?? String(c.args[1]));
    if (changed) {
      assert.equal(result?.code, 'PUBLISH_RELEASE_ASSET_CHANGED', JSON.stringify(result));
      assert.equal(result.detail, changed);
      await assert.rejects(fs.access(w.requestFile), { code: 'ENOENT' });
      return;
    }
    assert.equal(result.status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN', JSON.stringify(result));
    for (const name of big) {
      if (scenario === 'digest') assert.ok(!downloaded.includes(name), `${name} 不再整份下回：${JSON.stringify(downloaded)}`);
      else assert.ok(downloaded.includes(name), `${name} 无摘要时回落下载：${JSON.stringify(downloaded)}`);
    }
  });
});

// A1 (PLAN-release-chain-gen35-gaps-20261130 a): the production reconcile needs only the exact main commit, so it starts as soon as that is
// checked and runs beside the build and steps 0-3; step 4 joins it before its first write, the reconcile still runs once.
const turnsUntil = async ok => { for (let i = 0; i < 200 && !ok(); i++) await new Promise(resolve => setImmediate(resolve)); };
const releaseMigration = { file: '20261127120100_fleet_pending_delivery_v1.sql', version: '20261127120100',
  name: 'fleet_pending_delivery_v1', digest: 'a'.repeat(64), requires: [], probe: 'pendingDelivery' };
const migrationPlan = [releaseMigration];
const migrated = { base: true, applied: [{ version: releaseMigration.version, name: releaseMigration.name, digest: releaseMigration.digest }],
  interfaces: { pendingDelivery: true } };
const unmigrated = { base: true, applied: [], interfaces: { pendingDelivery: false } };
const migrationFailed = () => Object.assign(new Error('FLEET_MIGRATION_RUN_FAILED'), { code: 'FLEET_MIGRATION_RUN_FAILED' });

test('正式 publish 和旧 prepare 核过精确 main 即起迁移对账，与构建、本地暂存并行，第 4 步写入前汇合且只接一次', async t => {
  for (const command of ['publish', 'prepare']) await t.test(command, async t => {
    const { w, run, phases, approve } = await publishWorld(t);
    const dir = path.join(w.d, 'new', 'build');
    await assert.rejects(fs.access(dir), { code: 'ENOENT' });
    let built;
    const buildEnded = new Promise(resolve => { built = resolve; });
    const release = {
      admit: async () => {},
      requirements: async () => migrationPlan,
      read: async requirements => {
        phases.push('reconcile');
        assert.deepEqual(requirements, migrationPlan);
        await assert.rejects(fs.access(dir), { code: 'ENOENT' }, '对账起跑时构建还没落盘');
        assert.equal(w.s.sourceDrafts.length, 0, '对账不等本地候选校验');
        await buildEnded;
        assert.deepEqual(await w.assets(), []);
        return { runId: '401', recorded: true, snapshot: command === 'publish' ? unmigrated : migrated };
      },
      migrate: async (missing, requirements) => {
        assert.equal(command, 'publish');
        assert.deepEqual(missing, [releaseMigration.file]);
        assert.deepEqual(requirements, migrationPlan);
        return { runId: '402', snapshot: migrated };
      },
    };
    const buildUniversal = async ({ out }) => {
      phases.push('build');
      await turnsUntil(() => phases.includes('reconcile'));
      await fs.cp(w.build, out, { recursive: true });
      phases.push('built');
      built();
    };
    const result = await run({ admitRelease: undefined, release, onPending: approve, buildUniversal }, command, dir);
    assert.equal(result.status, command === 'publish' ? 'FLEET_ACCEPTANCE_SEALED' : 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
    assert.deepEqual(phases.slice(0, 4), ['reconcile', 'build', 'built', 'preflight'], '对账在构建前起跑，构建期间一直在途');
    assert.equal(phases.filter(phase => phase === 'reconcile').length, 1);
    assert.deepEqual(result.migrationAdmission, { status: 'PASS', repository: fixtureKit().record.repository, commit: w.source.commit,
      requirementsSha256: requirementsDigest(migrationPlan), readRunId: '401', migrationRunId: command === 'publish' ? '402' : null,
      interfaceRunId: '401', dispatched: command === 'publish' ? [releaseMigration.file] : [] });
  });
});

test('与构建并行的迁移失败时，零 tag、零 Release、零索引写入', async t => {
  const { w, run, phases, deps } = await publishWorld(t);
  const dir = path.join(w.d, 'new', 'build');
  const index = await fs.readFile(w.index);
  const claims = [];
  const versionTags = { ...deps.versionTags, create: async claim => { claims.push(claim); return deps.versionTags.create(claim); } };
  const release = { admit: async () => {}, requirements: async () => migrationPlan,
    read: async () => ({ runId: '401', recorded: true, snapshot: unmigrated }),
    migrate: async () => { phases.push('migrate'); throw migrationFailed(); } };
  const buildUniversal = async ({ out }) => {
    await turnsUntil(() => phases.includes('migrate'));
    await fs.cp(w.build, out, { recursive: true });
  };
  await assert.rejects(run({ admitRelease: undefined, release, buildUniversal, versionTags }, 'publish', dir), { code: 'FLEET_MIGRATION_RUN_FAILED' });
  assert.deepEqual(claims, []);
  assert.deepEqual(await w.assets(), []);
  assert.ok(!(await w.calls()).some(({ args }) => args[0] === 'release' && ['create', 'upload'].includes(args[1])));
  assert.deepEqual(await fs.readFile(w.index), index);
  assert.ok(!phases.includes('preflight'));
});

test('本地暂存失败而迁移在跑时，等迁移落定再一次报全两边', async t => {
  for (const migration of ['failed', 'passed']) await t.test(migration, async t => {
    const { w, run, phases } = await publishWorld(t);
    let localFailed;
    const failedLocally = new Promise(resolve => { localFailed = resolve; });
    const release = { admit: async () => {}, requirements: async () => migrationPlan,
      read: async () => ({ runId: '401', recorded: true, snapshot: unmigrated }),
      migrate: async () => {
        phases.push('migrate');
        await failedLocally;
        phases.push('migration settled');
        if (migration === 'failed') throw migrationFailed();
        return { runId: '402', snapshot: migrated };
      } };
    const checkCandidateBytes = async () => {
      await turnsUntil(() => phases.includes('migrate'));
      phases.push('local failed');
      localFailed();
      throw Object.assign(new Error('PREPARE_CANDIDATE_BYTES_REFUSED'), { code: 'PREPARE_CANDIDATE_BYTES_REFUSED', detail: { asset: 'gh.bin' } });
    };
    const error = await run({ admitRelease: undefined, release, checkCandidateBytes }, 'publish').then(() => null, e => e);
    phases.push('reported');
    assert.deepEqual(phases.filter(p => ['migrate', 'local failed', 'migration settled', 'reported'].includes(p)),
      ['migrate', 'local failed', 'migration settled', 'reported'], '迁移落定后才报错');
    if (migration === 'failed') {
      assert.equal(error?.code, 'FLEET_PREPARE_AND_RELEASE_FAILED', JSON.stringify(error?.detail));
      assert.deepEqual(error.detail, { prepare: { code: 'PREPARE_CANDIDATE_BYTES_REFUSED', detail: { asset: 'gh.bin' } },
        release: { code: 'FLEET_MIGRATION_RUN_FAILED' } });
    } else {
      assert.equal(error?.code, 'PREPARE_CANDIDATE_BYTES_REFUSED');
    }
    assert.deepEqual(await w.assets(), []);
  });
});

// PLAN-seal-preflight-dryrun-20261204 T1 (the registry part, PR-1): the preflight run fails (its replay refused) and two registry rows are
// bad. One publish reports every ring at once: the registry is judged in the same round, the run's failure is the replay's ring, the
// migrations its run did not report are not judged, nothing is migrated and nothing is written.
test('预检运行失败且登记两处坏行时，一次报全各环：登记同轮判出两条，零 tag、零 Release、零索引', async t => {
  const { w, run, phases, deps, time } = await publishWorld(t);
  const index = await fs.readFile(w.index);
  const claims = [];
  const versionTags = { ...deps.versionTags, create: async claim => { claims.push(claim); return deps.versionTags.create(claim); } };
  const release = { admit: async () => {}, requirements: async () => migrationPlan,
    read: async () => { phases.push('read'); throw migrationFailed(); },
    migrate: async () => assert.fail('回放失败不派 migrate') };
  const fleetWorkflow = async (operation, candidate, details) => {
    phases.push(operation);
    return stagedProjection(operation, candidate, details, time, 'bad-rows');
  };
  const error = await run({ admitRelease: undefined, release, versionTags, fleetWorkflow }, 'publish').then(() => null, e => e);
  assert.equal(error?.code, 'FLEET_PREPARE_AND_RELEASE_FAILED', JSON.stringify(error?.detail ?? error?.message));
  const { rings } = error;
  assert.deepEqual(Object.keys(rings ?? {}), ['local', 'admission', 'previous-interfaces', 'migrations', 'registry']);
  assert.deepEqual([rings.local, rings.admission], [{ status: 'PASS' }, { status: 'PASS' }]);
  assert.deepEqual(rings['previous-interfaces'], { status: 'REFUSED', code: 'FLEET_MIGRATION_RUN_FAILED' });
  assert.deepEqual(rings.migrations, { status: 'NOT_JUDGED', because: 'previous-interfaces' });
  assert.equal(rings.registry.status, 'REFUSED');
  assert.equal(rings.registry.code, 'FLEET_DELIVERY_PREFLIGHT_REFUSED');
  assert.equal(rings.registry.detail.reason, 'FLEET_REGISTRY_INCOMPLETE');
  assert.deepEqual(rings.registry.detail.problems, [
    { id: '22222222-2222-4222-8222-222222222222', node: 'DESK', reason: 'FLEET_REGISTRY_NAME_DUPLICATE' },
    { id: '33333333-3333-4333-8333-333333333333', node: 'LEFT', reason: 'FLEET_REGISTRY_STATE_UNKNOWN' },
  ]);
  assert.deepEqual(phases.filter(p => ['read', 'preflight'].includes(p)), ['read', 'preflight'], '登记与预检运行同轮判出');
  assert.deepEqual(claims, []);
  assert.deepEqual(await w.assets(), []);
  assert.ok(!(await w.calls()).some(({ args }) => args[0] === 'release' && ['create', 'upload'].includes(args[1])));
  assert.deepEqual(await fs.readFile(w.index), index);
});

// T1a/T1b (PLAN-seal-preflight-dryrun-20261204 §4, ruling 1). The publisher's only view of the preflight run is its log: the migration
// snapshot line, and the replay line when the replay step got far enough to record one. A refused replay fails the run and records
// nothing, yet the read-migrations step still writes the snapshot line (T4), so one round can report the replay's refusal and what
// production lacks together. Reading is the real release-migration-workflow: only GitHub is this test's.
const TWO_MIGRATIONS = [
  { file: '20261127120000_fleet_delivery_seal_v1.sql', version: '20261127120000', name: 'fleet_delivery_seal_v1',
    digest: 'a'.repeat(64), requires: [], probe: 'delivery' },
  { file: '20261127120100_fleet_pending_delivery_v1.sql', version: '20261127120100', name: 'fleet_pending_delivery_v1',
    digest: 'b'.repeat(64), requires: ['20261127120000_fleet_delivery_seal_v1.sql'], probe: 'pendingDelivery' },
];
const PREFLIGHT_KEY = '11111111-1111-4111-8111-111111111111';
const twoMissing = { base: true, applied: [], interfaces: { delivery: false, pendingDelivery: false } };
const twoApplied = { base: true, interfaces: { delivery: true, pendingDelivery: true },
  applied: TWO_MIGRATIONS.map(({ version, name, digest }) => ({ version, name, digest })) };

// `dispatches` is every mode the publisher asked GitHub for; `replay` is the line the replay step would have recorded before it
// refused (absent here: a refused replay records nothing).
function preflightRelease(w, { commit, snapshot, replay, conclusion = 'failure' }) {
  const dispatches = [];
  const log = [
    ...(replay ? [`job\tstep\ttime ${INTERFACES_LABEL} ${JSON.stringify(replay)}`] : []),
    `job\tstep\ttime ${SNAPSHOT_LABEL} ${JSON.stringify({ commit, runId: '1', requirementsSha256: requirementsDigest(TWO_MIGRATIONS), snapshot })}`,
  ].join('\n') + '\n';
  const run = { id: 1, display_title: `fleet-release-preflight-${PREFLIGHT_KEY}`, path: '.github/workflows/whimwren-cloud-production-release.yml',
    head_branch: 'main', head_sha: commit, event: 'workflow_dispatch', run_attempt: 1, status: 'completed', conclusion,
    repository: { full_name: REPO }, head_repository: { full_name: REPO }, actor: { login: RELEASE_OWNER },
    triggering_actor: { login: RELEASE_OWNER } };
  const runGh = args => {
    const reply = value => ({ status: 0, stdout: JSON.stringify(value) });
    if (args[0] === 'api' && args[1] === 'user') return reply({ login: RELEASE_OWNER });
    if (args[0] === 'api' && args[2] === 'POST') {
      const inputs = Object.fromEntries(args.flatMap(value => {
        const match = /^inputs\[(\w+)\]=(.*)$/.exec(value);
        return match ? [[match[1], match[2]]] : [];
      }));
      dispatches.push(inputs.mode);
      return reply({ workflow_run_id: dispatches.length });
    }
    if (args[0] === 'api' && /\/runs\/\d+$/.test(args[1])) return reply(run);
    if (args[0] === 'run' && args[1] === 'view') return { status: 0, stdout: log };
    throw new Error(`unexpected fixture call: ${args.join(' ')}`);
  };
  const workflow = fleetReleaseWorkflow({ repository: REPO, commit, runGh, keyOf: () => PREFLIGHT_KEY,
    requirements: async () => TWO_MIGRATIONS, pause: async () => {}, publisherStateDirectory: path.join(w.d, 'publisher-state') });
  return { dispatches, release: { ...workflow, admit: async () => {} } };
}

test('T1a 回放失败且账本缺两项：一次报全，迁移如实列缺项且未派 migrate，零 tag、零 Release、零索引', async t => {
  const { w, run, phases, deps, time } = await publishWorld(t);
  const index = await fs.readFile(w.index);
  const claims = [];
  const versionTags = { ...deps.versionTags, create: async claim => { claims.push(claim); return deps.versionTags.create(claim); } };
  const { release, dispatches } = preflightRelease(w, { commit: w.source.commit, snapshot: twoMissing });
  const fleetWorkflow = async (operation, candidate, details) => {
    phases.push(operation);
    return stagedProjection(operation, candidate, details, time, 'bad-rows');
  };
  const error = await run({ admitRelease: undefined, release, versionTags, fleetWorkflow }, 'publish').then(() => null, e => e);
  assert.ok(error, '零写入：这一轮必须被拒');
  const { rings } = error;
  assert.deepEqual(Object.keys(rings ?? {}), ['local', 'admission', 'previous-interfaces', 'migrations', 'registry']);
  assert.deepEqual([rings.local, rings.admission], [{ status: 'PASS' }, { status: 'PASS' }]);
  assert.equal(rings['previous-interfaces'].status, 'REFUSED', JSON.stringify(rings['previous-interfaces']));
  assert.match(rings['previous-interfaces'].code ?? '', /^FLEET_/);
  assert.deepEqual(rings.migrations, { status: 'REFUSED', code: 'FLEET_MIGRATION_INCOMPLETE',
    detail: { missing: TWO_MIGRATIONS.map(row => row.file), dispatched: [] } });
  assert.deepEqual(rings.registry, { status: 'NOT_JUDGED', because: 'migrations' });
  assert.deepEqual(dispatches, ['preflight'], '回放失败不派 migrate');
  assert.ok(!phases.includes('preflight'), '缺迁移未补上时登记不判');
  assert.deepEqual(claims, []);
  assert.deepEqual(await w.assets(), []);
  assert.ok(!(await w.calls()).some(({ args }) => args[0] === 'release' && ['create', 'upload'].includes(args[1])));
  assert.deepEqual(await fs.readFile(w.index), index);
});

test('T1b 回放失败但账本齐全：迁移判 PASS，登记同轮判出两条坏行，零 tag、零 Release、零索引', async t => {
  const { w, run, phases, deps, time } = await publishWorld(t);
  const index = await fs.readFile(w.index);
  const claims = [];
  const versionTags = { ...deps.versionTags, create: async claim => { claims.push(claim); return deps.versionTags.create(claim); } };
  const { release, dispatches } = preflightRelease(w, { commit: w.source.commit, snapshot: twoApplied });
  const fleetWorkflow = async (operation, candidate, details) => {
    phases.push(operation);
    return stagedProjection(operation, candidate, details, time, 'bad-rows');
  };
  const error = await run({ admitRelease: undefined, release, versionTags, fleetWorkflow }, 'publish').then(() => null, e => e);
  assert.ok(error, '零写入：这一轮必须被拒');
  const { rings } = error;
  assert.deepEqual(Object.keys(rings ?? {}), ['local', 'admission', 'previous-interfaces', 'migrations', 'registry']);
  assert.deepEqual([rings.local, rings.admission], [{ status: 'PASS' }, { status: 'PASS' }]);
  assert.equal(rings['previous-interfaces'].status, 'REFUSED', JSON.stringify(rings['previous-interfaces']));
  assert.deepEqual(rings.migrations, { status: 'PASS' });
  assert.equal(rings.registry.status, 'REFUSED');
  assert.equal(rings.registry.code, 'FLEET_DELIVERY_PREFLIGHT_REFUSED');
  assert.equal(rings.registry.detail.reason, 'FLEET_REGISTRY_INCOMPLETE');
  assert.deepEqual(rings.registry.detail.problems, [
    { id: '22222222-2222-4222-8222-222222222222', node: 'DESK', reason: 'FLEET_REGISTRY_NAME_DUPLICATE' },
    { id: '33333333-3333-4333-8333-333333333333', node: 'LEFT', reason: 'FLEET_REGISTRY_STATE_UNKNOWN' },
  ]);
  assert.deepEqual(dispatches, ['preflight'], '回放失败不派 migrate');
  assert.deepEqual(phases.filter(p => p === 'preflight'), ['preflight'], '登记与预检运行同轮判出');
  assert.deepEqual(claims, []);
  assert.deepEqual(await w.assets(), []);
  assert.ok(!(await w.calls()).some(({ args }) => args[0] === 'release' && ['create', 'upload'].includes(args[1])));
  assert.deepEqual(await fs.readFile(w.index), index);
});

// PR-1 ruling 1, the first of the two fixes: reading the migration plan fails with an error that is not FLEET_MIGRATION_INCOMPLETE
// (the phase is requirements), and two registry rows are bad. That is not "a migration production lacks was not applied", so the
// registry is still judged in the same round with its two problems; nothing is migrated and nothing is written.
test('读迁移计划失败时不压登记环：同轮判出两条坏行，零 tag、零 Release、零索引', async t => {
  const { w, run, phases, deps, time } = await publishWorld(t);
  const index = await fs.readFile(w.index);
  const claims = [];
  const versionTags = { ...deps.versionTags, create: async claim => { claims.push(claim); return deps.versionTags.create(claim); } };
  const requirementsFailed = () => Object.assign(new Error('FLEET_RELEASE_GITHUB_UNREADABLE'), { code: 'FLEET_RELEASE_GITHUB_UNREADABLE' });
  const release = { admit: async () => {}, requirements: async () => { throw requirementsFailed(); },
    read: async () => assert.fail('读迁移计划失败不读账本'), migrate: async () => assert.fail('读迁移计划失败不派 migrate') };
  const fleetWorkflow = async (operation, candidate, details) => {
    phases.push(operation);
    return stagedProjection(operation, candidate, details, time, 'bad-rows');
  };
  const error = await run({ admitRelease: undefined, release, versionTags, fleetWorkflow }, 'publish').then(() => null, e => e);
  const { rings } = error ?? {};
  assert.deepEqual(Object.keys(rings ?? {}), ['local', 'admission', 'previous-interfaces', 'migrations', 'registry']);
  assert.deepEqual([rings.local, rings.admission], [{ status: 'PASS' }, { status: 'PASS' }]);
  assert.deepEqual(rings.migrations, { status: 'REFUSED', code: 'FLEET_RELEASE_GITHUB_UNREADABLE' });
  assert.equal(rings.registry.status, 'REFUSED', '迁移计划读失败不是"缺迁移未补上"，登记照样判');
  assert.equal(rings.registry.detail.reason, 'FLEET_REGISTRY_INCOMPLETE');
  assert.deepEqual(rings.registry.detail.problems, [
    { id: '22222222-2222-4222-8222-222222222222', node: 'DESK', reason: 'FLEET_REGISTRY_NAME_DUPLICATE' },
    { id: '33333333-3333-4333-8333-333333333333', node: 'LEFT', reason: 'FLEET_REGISTRY_STATE_UNKNOWN' },
  ]);
  assert.ok(phases.includes('preflight'), '登记与迁移计划读失败同轮判出');
  assert.deepEqual(claims, []);
  assert.deepEqual(await w.assets(), []);
  assert.deepEqual(await fs.readFile(w.index), index);
});

test('开单后 main 前进，重启沿原 Grant、Receipt 和请求摘要续封', async t => {
  const { w, run, approve, confirms, advanceMain } = await publishWorld(t);
  let admissions = 0, mainMoved = false;
  const admitRelease = async subject => {
    admissions++;
    if (mainMoved) throw Object.assign(new Error('FLEET_RELEASE_MAIN_CHANGED'), { code: 'FLEET_RELEASE_MAIN_CHANGED' });
    return { ...subject, status: 'PASS' };
  };
  const opened = await run({ admitRelease });
  assert.equal(opened.status, 'FLEET_ACCEPTANCE_WAITING_OWNER');
  const before = (await w.calls()).length;
  mainMoved = true;
  advanceMain();
  approve();
  const sealed = await run({ admitRelease });
  assert.deepEqual([sealed.status, sealed.grantId, sealed.receiptId, sealed.requestSha256],
    ['FLEET_ACCEPTANCE_SEALED', GRANT, GRANT_RECEIPT, opened.requestSha256]);
  assert.equal(admissions, 1);
  assert.equal(sealed.acceptanceSha256, confirms[0].acceptanceSha256);
  assert.equal(sha(await fs.readFile(sealed.acceptance)), sealed.acceptanceSha256);
  assert.equal((await w.opens()).length, 1);
  assert.deepEqual((await w.calls()).slice(before).filter(c => c.args.slice(0, 2).join(' ') === 'release create'), []);
});

test('迁移后重读仍缺迁移时码归迁移环：上一包接口环不被记拒', async t => {
  const { w, run, phases } = await publishWorld(t);
  const index = await fs.readFile(w.index);
  let reads = 0;
  const release = { admit: async () => {}, requirements: async () => migrationPlan,
    read: async () => {
      reads++;
      if (reads === 1) return { runId: '401', recorded: false, snapshot: unmigrated };
      phases.push('reread');
      throw Object.assign(new Error('FLEET_MIGRATION_INCOMPLETE'),
        { code: 'FLEET_MIGRATION_INCOMPLETE', detail: { missing: [releaseMigration.file] } });
    },
    migrate: async () => { phases.push('migrate'); return { runId: '402', snapshot: migrated }; } };
  const error = await run({ admitRelease: undefined, release }, 'publish').then(() => null, e => e);
  const { rings } = error ?? {};
  assert.deepEqual(rings?.migrations, { status: 'REFUSED', code: 'FLEET_MIGRATION_INCOMPLETE',
    detail: { missing: [releaseMigration.file] } });
  assert.deepEqual(rings?.['previous-interfaces'], { status: 'NOT_JUDGED', because: 'migrations' },
    'FLEET_MIGRATION_INCOMPLETE 是迁移环的码，不能把上一包接口环记拒');
  assert.equal(rings?.registry.status, 'NOT_JUDGED');
  assert.equal(rings?.registry.because, 'migrations');
  assert.deepEqual(phases.filter(p => ['migrate', 'reread'].includes(p)), ['migrate', 'reread']);
  assert.deepEqual(await w.assets(), []);
  assert.deepEqual(await fs.readFile(w.index), index);
});

test('seal 减负：开单到封存不下载 tar 与角色镜像，不在本机回放上一包，也不起 project 工作流', async t => {
  const { w, run, phases, approve, confirms } = await publishWorld(t, {
    previousInterfaceSubject: async () => assert.fail('seal 不得读上一包封存来回放'),
    previousInterfaces: async () => assert.fail('seal 不得在本机回放上一包接口'),
  });
  assert.equal((await run({}, 'prepare')).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
  const before = (await w.calls()).length, prepared = phases.length;
  const opened = await run();
  assert.equal(opened.status, 'FLEET_ACCEPTANCE_WAITING_OWNER');
  approve();
  const sealed = await run();
  assert.equal(sealed.status, 'FLEET_ACCEPTANCE_SEALED');
  assert.equal(confirms.length, 1);
  assert.deepEqual(phases.slice(prepared), ['confirm']);
  const state = JSON.parse(readFileSync(w.state, 'utf8'));
  const nameOfId = new Map([...(state.assets ?? []), ...Object.values(state.other ?? {}).flat()].map(a => [String(a.id), a.name]));
  const reads = (await w.calls()).slice(before).filter(c => c.args[0] === 'api' && /\/releases\/assets\/[0-9]+$/.test(String(c.args[1] ?? '')))
    .map(c => nameOfId.get(String(c.args[1]).split('/').pop()) ?? String(c.args[1]));
  assert.ok(reads.length > 0);
  assert.deepEqual(reads.filter(name => name.endsWith('.tar') || name.startsWith('role-image-')), []);
});

test('previous-interfaces 入口把多行拒绝原因完整写进 CI 日志', async () => {
  const { main } = await import('../../../../scripts/ci/clued-fleet-accept.mjs');
  const output = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-replay-output-')), 'out');
  const errors = [];
  const exit = await main(['previous-interfaces'], { GITHUB_OUTPUT: output, GITHUB_REPOSITORY: 'fixture/repo', GITHUB_SHA: 'a'.repeat(40),
    GITHUB_RUN_ID: '47298937517', GITHUB_RUN_ATTEMPT: '1' }, { write: () => {}, error: message => errors.push(message) },
  { listVersions: () => { throw new Error('FLEET_PREVIOUS_TESTS_FAILED\n✖ 封存前同源兜底\n  AssertionError: 断言原文'); } });
  assert.equal(exit, 1);
  const logged = errors.join('');
  assert.match(logged, /^::error title=上一包接口检查::FLEET_PREVIOUS_TESTS_FAILED$/m);
  assert.match(logged, /^✖ 封存前同源兜底$/m);
  assert.match(logged, /^  AssertionError: 断言原文$/m);
});

test('已受理的开单运行终局失败且门为 none，才按准确运行编号重试', async t => {
  const { w, run } = await publishWorld(t);
  w.door.openTo = 'none';
  const repository = fixtureKit().record.repository;
  const runReads = [];
  let conclusion = null;
  const ghCommand = args => {
    if (args[1]?.includes('/compare/main...')) return { status: 0, stdout: JSON.stringify({ status: 'identical' }) };
    const result = w.gh(args);
    if (args[0] === 'workflow') {
      if (args.includes('fleet_request_sha256=' + w.door.reads[0]?.split('/').at(-1))) {
        if (conclusion === 'failure') w.door.openTo = 'pending';
        return { ...result, stdout: `https://github.com/${repository}/actions/runs/${conclusion === 'failure' ? 802 : 801}\n` };
      }
    }
    if (args[0] === 'api' && args[1].includes('/actions/runs/')) {
      const id = Number(args[1].split('/').at(-1));
      runReads.push(id);
      return { status: 0, stdout: JSON.stringify({ id, path: '.github/workflows/whimwren-cloud-production-release.yml',
        repository: { full_name: repository }, head_repository: { full_name: repository }, head_branch: 'main',
        event: 'workflow_dispatch', run_attempt: 1, status: conclusion ? 'completed' : 'in_progress', conclusion }) };
    }
    return result;
  };
  assert.equal((await run({ ghCommand })).status, 'FLEET_ACCEPTANCE_NOT_OPENED');
  assert.equal((await run({ ghCommand })).status, 'FLEET_ACCEPTANCE_NOT_OPENED');
  assert.equal((await w.opens()).length, 1);
  conclusion = 'failure';
  assert.equal((await run({ ghCommand })).status, 'FLEET_ACCEPTANCE_WAITING_OWNER');
  assert.equal((await w.opens()).length, 2);
  assert.ok(runReads.length > 0 && runReads.every(id => id === 801));
});

test('确认超时后只读回精确运行和封存，已知终局失败才允许再次派发', async t => {
  const { w, run, approve, time, deps } = await publishWorld(t);
  const opened = await run();
  assert.equal(opened.status, 'FLEET_ACCEPTANCE_WAITING_OWNER');
  approve();
  const repository = fixtureKit().record.repository;
  const runsRead = [];
  let dispatches = 0, conclusion = null;
  const ghCommand = args => {
    if (args[0] !== 'api') return deps.ghCommand(args);
    // 53326f79：终局失败后会多读一次失败 job 的注解；这个夹具不供应注解，读不到只是不做。
    if (args[1].includes('/jobs') || args[1].includes('/check-runs/')) return { status: 1, stdout: '', stderr: 'annotations unavailable in this fixture' };
    if (!args[1].includes('/actions/runs/')) return deps.ghCommand(args);
    const id = args[1].split('/').at(-1);
    runsRead.push(id);
    return { status: 0, stdout: JSON.stringify({ id: Number(id), path: '.github/workflows/whimwren-cloud-production-release.yml',
      repository: { full_name: repository }, head_repository: { full_name: repository }, head_branch: 'main',
      event: 'workflow_dispatch', run_attempt: 1, status: conclusion ? 'completed' : 'in_progress', conclusion }) };
  };
  const fleetWorkflow = async (operation, candidate, details, options) => {
    if (operation !== 'confirm') return deps.fleetWorkflow(operation, candidate, details);
    dispatches++;
    await options.onDispatch(String(901 + dispatches - 1));
    if (dispatches === 1) {
      await time.sleep(publishModule.CONFIRM_WAIT_MS);
      throw new Error('确认等待超时');
    }
    await time.sleep(34 * 60_000);
    return deps.fleetWorkflow(operation, candidate, details);
  };
  const options = { ghCommand, fleetWorkflow };
  const unresolved = { code: 'FLEET_DELIVERY_SEAL_NOT_CONFIRMED' };
  await assert.rejects(run(options), error => error.code === unresolved.code && error.detail.runId === '901');
  await assert.rejects(run(options), unresolved);
  assert.equal(dispatches, 1);
  assert.ok(!(await fs.readFile(w.index, 'utf8')).includes(GRANT));
  conclusion = 'failure';
  await assert.rejects(run(options), unresolved);
  assert.equal(dispatches, 1);
  assert.deepEqual(runsRead, ['901', '901', '901']);
  const sealed = await run(options);
  assert.equal(dispatches, 2);
  assert.equal(sealed.status, 'FLEET_ACCEPTANCE_SEALED');
  assert.equal(sealed.acceptanceSha256, w.door.sealedDigest);
});

// 交付工作流对瞬时 gh 失败的容忍（任务 ff0d17f6；PLAN-delivery-workflow-gh-transient-20261205 §4、§6）。
const WORKFLOW_REPO = 'tdoljyj/cross-memory-system';

function workflowCandidate(char = 'a') {
  const requestSha256 = char.repeat(64);
  return deliverySubject({ repository: WORKFLOW_REPO, version: 'g000027', commit: 'b'.repeat(40), archive_sha256: 'c'.repeat(64),
    ciSourceManifestSha256: 'd'.repeat(64), firstInstallKitSha256: 'e'.repeat(64) }, requestSha256);
}

const dispatchKeyOf = args => args.find(arg => arg.startsWith('fleet_delivery_key='))
  ?.slice('fleet_delivery_key='.length).split('.')[0] ?? null;
const runKeyOf = args => args.find(arg => arg.startsWith('fleet_dispatch_key='))
  ?.slice('fleet_dispatch_key='.length) ?? null;

// 假 GitHub：每个队列先交出列出的失败，之后回默认答案；所有调用按 args 记下。
function workflowGh({ repository = WORKFLOW_REPO, statuses = [], logs = [], dispatches = [], lists = [] } = {}) {
  const calls = [];
  const take = (queue, fallback) => (queue.length ? queue.shift() : fallback());
  return { calls, gh: args => {
    calls.push(args);
    if (args[0] === 'workflow') return take(dispatches, () => ({ status: 0, stdout: `https://github.com/${repository}/actions/runs/701\n` }));
    if (args[0] === 'api') return take(lists, () => ({ status: 0, stdout: JSON.stringify({ workflow_runs: [] }) }));
    if (args.includes('--log')) return take(logs, () => ({ status: 0, stdout: '' }));
    return take(statuses, () => ({ status: 0, stdout: JSON.stringify({ status: 'completed', conclusion: 'success',
      attempt: 1, event: 'workflow_dispatch', headBranch: 'main' }) }));
  } };
}

test('交付工作流：读状态首次瞬时失败，在同一时限内下一拍重读', async () => {
  const candidate = workflowCandidate();
  const stub = workflowGh({ statuses: [{ status: 1, stdout: '', stderr: 'unexpected EOF' }] });
  let key = null;
  const sleeps = [];
  const gh = args => {
    if (args[0] === 'workflow') key = dispatchKeyOf(args);
    if (args.includes('--log')) {
      return { status: 0, stdout: deliveryWorkflowPacket({ operation: 'preflight', candidate, result: { status: 'PASS' } }, key, candidate.requestSha256) };
    }
    return stub.gh(args);
  };
  const result = await deliveryWorkflowClient({ runGh: gh, sleep: async ms => { sleeps.push(ms); } })(
    'preflight', candidate, { requestBytes: Buffer.from('{}') }, { signal: new AbortController().signal });
  assert.deepEqual(result, { status: 'PASS' });
  assert.equal(stub.calls.filter(args => args[0] === 'workflow').length, 1);
  assert.deepEqual(sleeps, [2000]);
});

test('交付工作流：派出的响应丢失后按运行键查回，不重派', async () => {
  const candidate = workflowCandidate();
  const stub = workflowGh();
  const dispatches = [], lists = [];
  let key = null, runKey = null;
  const gh = args => {
    if (args[0] === 'workflow') {
      dispatches.push(args);
      key = dispatchKeyOf(args);
      runKey = runKeyOf(args);
      return dispatches.length === 1 ? { status: 1, stdout: '', stderr: 'unexpected EOF' } : { status: 0, stdout: `https://github.com/${WORKFLOW_REPO}/actions/runs/702\n` };
    }
    if (args[0] === 'api') {
      lists.push(args);
      return { status: 0, stdout: JSON.stringify({ workflow_runs: [{ id: 703, display_title: `fleet-accept-${runKey}` }] }) };
    }
    if (args.includes('--log')) {
      return { status: 0, stdout: deliveryWorkflowPacket({ operation: 'preflight', candidate, result: { status: 'PASS' } }, key, candidate.requestSha256) };
    }
    return stub.gh(args);
  };
  const result = await deliveryWorkflowClient({ runGh: gh, sleep: async () => {}, now: () => 0 })(
    'preflight', candidate, { requestBytes: Buffer.from('{}') }, { signal: new AbortController().signal });
  assert.deepEqual(result, { status: 'PASS' });
  assert.equal(dispatches.length, 1);
  assert.ok(dispatches[0].includes('fleet_dispatch_key=' + runKey), JSON.stringify(dispatches[0]));
  assert.match(runKey, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.equal(lists.length, 1);
  assert.ok(lists[0][1].includes('/actions/workflows/whimwren-cloud-production-release.yml/runs?'), lists[0][1]);
});

test('交付工作流：派出失败且 60 秒内查不到运行，用同一运行键重派一次', async () => {
  const candidate = workflowCandidate();
  const stub = workflowGh();
  const dispatches = [], lists = [];
  const keys = [];
  let deliveryKey = null;
  let clock = 0;
  const sleeps = [];
  const gh = args => {
    if (args[0] === 'workflow') {
      dispatches.push(args);
      keys.push(runKeyOf(args));
      deliveryKey = dispatchKeyOf(args);
      return dispatches.length === 1 ? { status: 1, stdout: '', stderr: 'unexpected EOF' } : { status: 0, stdout: `https://github.com/${WORKFLOW_REPO}/actions/runs/705\n` };
    }
    if (args[0] === 'api') {
      lists.push(args);
      return { status: 0, stdout: JSON.stringify({ workflow_runs: [] }) };
    }
    if (args.includes('--log')) {
      return { status: 0, stdout: deliveryWorkflowPacket({ operation: 'preflight', candidate, result: { status: 'PASS' } }, deliveryKey, candidate.requestSha256) };
    }
    return stub.gh(args);
  };
  const result = await deliveryWorkflowClient({ runGh: gh, sleep: async ms => { sleeps.push(ms); clock += ms; }, now: () => clock })(
    'preflight', candidate, { requestBytes: Buffer.from('{}') }, { signal: new AbortController().signal });
  assert.deepEqual(result, { status: 'PASS' });
  assert.equal(dispatches.length, 2);
  assert.deepEqual(keys, [keys[0], keys[0]]);
  assert.ok(lists.length >= 2, String(lists.length));
  assert.equal(sleeps.filter(ms => ms === 5000).length, 12);
});

test('交付工作流：派出被明确拒绝（HTTP 422）立即抛，不查列表、不重派', async () => {
  const candidate = workflowCandidate();
  const calls = [];
  const sleeps = [];
  const gh = args => {
    calls.push(args);
    return { status: 1, stdout: '', stderr: 'HTTP 422: Validation Failed' };
  };
  const error = await deliveryWorkflowClient({ runGh: gh, sleep: async ms => { sleeps.push(ms); }, now: () => 0 })(
    'preflight', candidate, { requestBytes: Buffer.from('{}') }, { signal: new AbortController().signal }).then(() => null, e => e);
  assert.equal(error?.message, 'FLEET_DELIVERY_WORKFLOW_UNAVAILABLE');
  assert.equal(error.detail.step, 'dispatch');
  assert.match(error.detail.stderr, /HTTP 422/);
  assert.equal(calls.filter(args => args[0] === 'workflow').length, 1);
  assert.deepEqual(calls.filter(args => args[0] === 'api'), []);
  assert.deepEqual(sleeps, []);
});

// 4.1 的“403（非限流措辞）”：限流 403 是可重试的读失败，明确拒绝的 403 才是当拍即停。
test('交付工作流：403 带限流措辞按可重试处理（先按键查回，查不到用同一键重派），不带限流措辞的 403 立即拒', async t => {
  const candidate = workflowCandidate();
  for (const [label, stderr, throttled] of [
    ['secondary rate limit', 'HTTP 403: You have exceeded a secondary rate limit.', true],
    ['rate limit', 'HTTP 403: API rate limit exceeded for user ID 3.', true],
    ['abuse', 'HTTP 403: You have triggered an abuse detection mechanism.', true],
    ['plain 403', 'HTTP 403: Resource not accessible by integration', false],
  ]) await t.test(label, async ts => {
    const stub = workflowGh();
    const dispatches = [], lists = [];
    let deliveryKey = null;
    const gh = args => {
      if (args[0] === 'workflow') {
        dispatches.push(args);
        deliveryKey = dispatchKeyOf(args);
        return dispatches.length === 1 ? { status: 1, stdout: '', stderr }
          : { status: 0, stdout: `https://github.com/${WORKFLOW_REPO}/actions/runs/709\n` };
      }
      if (args[0] === 'api') { lists.push(args); return { status: 0, stdout: JSON.stringify({ workflow_runs: [] }) }; }
      if (args.includes('--log')) {
        return { status: 0, stdout: deliveryWorkflowPacket({ operation: 'preflight', candidate, result: { status: 'PASS' } }, deliveryKey, candidate.requestSha256) };
      }
      return stub.gh(args);
    };
    const sleeps = [];
    let clock = 0;
    const call = deliveryWorkflowClient({ runGh: gh, sleep: async ms => { sleeps.push(ms); clock += ms; }, now: () => clock })(
      'preflight', candidate, { requestBytes: Buffer.from('{}') }, { signal: new AbortController().signal });
    if (throttled) {
      assert.deepEqual(await call, { status: 'PASS' }, label);
      assert.equal(dispatches.length, 2, `${label}: the throttled dispatch is retried, not final`);
      assert.ok(lists.length >= 1, `${label}: the run is looked up by key before dispatching again`);
      assert.equal(runKeyOf(dispatches[1]), runKeyOf(dispatches[0]), `${label}: one key across the retry`);
    } else {
      const error = await call.then(() => null, e => e);
      assert.equal(error?.message, 'FLEET_DELIVERY_WORKFLOW_UNAVAILABLE', label);
      assert.equal(error.detail.step, 'dispatch', label);
      assert.match(error.detail.stderr, /HTTP 403/, label);
      assert.equal(dispatches.length, 1, `${label}: an explicit refusal is never re-dispatched`);
      assert.deepEqual(lists, [], `${label}: nor looked up`);
      assert.deepEqual(sleeps, [], label);
    }
  });
});

test('交付工作流：状态读到时限仍失败时拒绝，detail 指明步骤、运行号与 stderr', async () => {
  const candidate = workflowCandidate();
  const stub = workflowGh({ statuses: Array.from({ length: 8 }, () => ({ status: 1, stdout: '', stderr: 'unexpected EOF' })) });
  const gh = args => {
    if (args[0] === 'workflow') return { status: 0, stdout: `https://github.com/${WORKFLOW_REPO}/actions/runs/701\n` };
    return stub.gh(args);
  };
  let ticks = 0;
  const signal = { aborted: false, throwIfAborted: () => { if (++ticks > 3) throw Object.assign(new Error('aborted'), { name: 'AbortError' }); } };
  const error = await deliveryWorkflowClient({ runGh: gh, sleep: async () => {}, now: () => 0 })(
    'preflight', candidate, { requestBytes: Buffer.from('{}') }, { signal }).then(() => null, e => e);
  assert.equal(error?.message, 'FLEET_DELIVERY_WORKFLOW_UNAVAILABLE');
  assert.equal(error.detail.step, 'status');
  assert.equal(error.detail.runId, '701');
  assert.match(error.detail.stderr, /unexpected EOF/);
});

// 封存确认与开单的“派出结果不明”死路（任务 ff0d17f6；PLAN-delivery-workflow-gh-transient-20261205 §4.2、§6 第 8–10 行）。
const CONFIRM_KEY = '11111111-2222-4333-8444-555555555555';

test('确认派出结果不明：marker 已带运行键且查不到运行，下一次运行重派并封存', async t => {
  const { w, run, approve, deps } = await publishWorld(t);
  assert.equal((await run()).status, 'FLEET_ACCEPTANCE_WAITING_OWNER');
  approve();
  const repository = fixtureKit().record.repository;
  const ghCommand = args => {
    if (args[0] === 'api' && /\/actions\/workflows\/[^/]+\/runs\?/.test(args[1])) {
      return { status: 0, stdout: JSON.stringify({ workflow_runs: [] }) };
    }
    if (args[0] === 'api' && args[1].includes('/actions/runs/')) {
      return { status: 0, stdout: JSON.stringify({ id: Number(args[1].split('/').at(-1)),
        path: '.github/workflows/whimwren-cloud-production-release.yml', repository: { full_name: repository },
        head_repository: { full_name: repository }, head_branch: 'main', event: 'workflow_dispatch',
        run_attempt: 1, status: 'in_progress', conclusion: null }) };
    }
    return deps.ghCommand(args);
  };
  let dispatches = 0;
  const fleetWorkflow = async (operation, candidate, details, options) => {
    if (operation !== 'confirm') return deps.fleetWorkflow(operation, candidate, details);
    dispatches++;
    if (dispatches === 1) {
      await options.onIntent(CONFIRM_KEY);
      throw Object.assign(new Error('FLEET_DELIVERY_WORKFLOW_UNAVAILABLE'), { detail: { step: 'dispatch', stderr: 'unexpected EOF' } });
    }
    return deps.fleetWorkflow(operation, candidate, details);
  };
  await assert.rejects(run({ ghCommand, fleetWorkflow }), { code: 'FLEET_DELIVERY_SEAL_NOT_CONFIRMED' });
  const sealed = await run({ ghCommand, fleetWorkflow });
  assert.equal(sealed.status, 'FLEET_ACCEPTANCE_SEALED');
  assert.equal(dispatches, 2);
});

test('确认派出结果不明：按键查回已建的运行，不重派，按运行号对账后封存', async t => {
  const { w, run, approve, deps } = await publishWorld(t);
  assert.equal((await run()).status, 'FLEET_ACCEPTANCE_WAITING_OWNER');
  approve();
  const repository = fixtureKit().record.repository;
  const lists = [];
  const ghCommand = args => {
    if (args[0] === 'api' && /\/actions\/workflows\/[^/]+\/runs\?/.test(args[1])) {
      lists.push(args);
      return { status: 0, stdout: JSON.stringify({ workflow_runs: [{ id: 902, display_title: `fleet-accept-${CONFIRM_KEY}` }] }) };
    }
    if (args[0] === 'api' && args[1].includes('/actions/runs/')) return { status: 1, stdout: '', stderr: 'unexpected EOF' };
    return deps.ghCommand(args);
  };
  let dispatches = 0;
  const fleetWorkflow = async (operation, candidate, details, options) => {
    if (operation !== 'confirm') return deps.fleetWorkflow(operation, candidate, details);
    dispatches++;
    await options.onIntent(CONFIRM_KEY);
    throw Object.assign(new Error('FLEET_DELIVERY_WORKFLOW_UNAVAILABLE'), { detail: { step: 'dispatch', stderr: 'unexpected EOF' } });
  };
  await assert.rejects(run({ ghCommand, fleetWorkflow }), { code: 'FLEET_DELIVERY_SEAL_NOT_CONFIRMED' });
  // 孤儿运行存在但门还没封存：第二次只按键认领运行号，不重派，由现有对账按运行号拒绝。
  const error = await run({ ghCommand, fleetWorkflow }).then(() => null, e => e);
  assert.equal(error?.code, 'FLEET_DELIVERY_SEAL_NOT_CONFIRMED');
  assert.equal(error.detail.runId, '902');
  assert.equal(dispatches, 1);
  assert.ok(lists.length >= 1, '修后必须按键查回列表');
});

// 53326f79（PLAN-53326f79 T8）：confirm 运行终态失败时 reason 不再停在 UNRESOLVED，带上失败 job 的 error 级注解。
test('T8 confirm 运行终态失败：reason 为 FLEET_CONFIRM_RUN_FAILED 并带失败 job 的 error 注解', async t => {
  const { w, run, approve, deps } = await publishWorld(t);
  assert.equal((await run()).status, 'FLEET_ACCEPTANCE_WAITING_OWNER');
  approve();
  const repository = fixtureKit().record.repository;
  const ghCommand = args => {
    if (args[0] === 'api' && args[1].includes('/check-runs/')) {
      return { status: 0, stdout: JSON.stringify([
        { level: 'error', message: 'FLEET_DELIVERY_PREFLIGHT_REFUSED: FLEET_REGISTRY_READ_FAILED' },
        { level: 'warning', message: 'warning annotation must not be read' }]) };
    }
    if (args[0] === 'api' && args[1].includes('/jobs')) return { status: 0, stdout: JSON.stringify({ jobs: [{ id: 77, conclusion: 'failure' }] }) };
    if (args[0] === 'api' && args[1].includes('/actions/runs/')) {
      return { status: 0, stdout: JSON.stringify({ id: Number(args[1].split('/').at(-1)),
        path: '.github/workflows/whimwren-cloud-production-release.yml', repository: { full_name: repository },
        head_repository: { full_name: repository }, head_branch: 'main', event: 'workflow_dispatch',
        run_attempt: 1, status: 'completed', conclusion: 'failure' }) };
    }
    return deps.ghCommand(args);
  };
  const fleetWorkflow = async (operation, candidate, details, options) => {
    if (operation !== 'confirm') return deps.fleetWorkflow(operation, candidate, details);
    await options.onDispatch('950');
    throw Object.assign(new Error('FLEET_DELIVERY_WORKFLOW_REFUSED'), { workflowCompleted: true });
  };
  const error = await run({ ghCommand, fleetWorkflow }).then(() => null, e => e);
  assert.equal(error?.code, 'FLEET_DELIVERY_SEAL_NOT_CONFIRMED');
  assert.equal(error.detail.reason, 'FLEET_CONFIRM_RUN_FAILED');
  assert.match(error.detail.annotation, /FLEET_DELIVERY_PREFLIGHT_REFUSED: FLEET_REGISTRY_READ_FAILED/);
  assert.doesNotMatch(error.detail.annotation, /warning annotation/);
});

test('开单派出结果不明：同一命令再跑会重派一次，不再每次空等 15 分钟', async t => {
  const { w, run, deps } = await publishWorld(t);
  const repository = fixtureKit().record.repository;
  let failDispatches = true;
  const dispatches = [];
  const ghCommand = args => {
    if (args[0] === 'workflow') {
      dispatches.push(args);
      if (failDispatches) return { status: 1, stdout: '', stderr: 'unexpected EOF' };
    }
    if (args[0] === 'api' && /\/actions\/workflows\/[^/]+\/runs\?/.test(args[1])) {
      return { status: 0, stdout: JSON.stringify({ workflow_runs: [] }) };
    }
    if (args[0] === 'api' && args[1].includes('/actions/runs/')) {
      return { status: 0, stdout: JSON.stringify({ id: Number(args[1].split('/').at(-1)),
        path: '.github/workflows/whimwren-cloud-production-release.yml', repository: { full_name: repository },
        head_repository: { full_name: repository }, head_branch: 'main', event: 'workflow_dispatch',
        run_attempt: 1, status: 'in_progress', conclusion: null }) };
    }
    return deps.ghCommand(args);
  };
  assert.equal((await run({ ghCommand })).status, 'FLEET_ACCEPTANCE_NOT_OPENED');
  const first = dispatches.length;
  assert.ok(first >= 1, String(first));
  failDispatches = false;
  assert.equal((await run({ ghCommand })).status, 'FLEET_ACCEPTANCE_WAITING_OWNER');
  assert.ok(dispatches.length > first, '修后第二次运行必须重派');
});

// 4.2 第 4 步“用同一个键重派”：槽位里已有运行键、只是运行号还没拿到时，重派用的必须是槽位里那个键，
// 这样下一次运行还能按键认领“其实已经建好”的那个运行，而不是在并发组里多排一个。
test('开单派出结果不明：槽位带键无运行号时重派，派出 argv 里的运行键等于槽位原键', async t => {
  const { run, deps } = await publishWorld(t);
  const repository = fixtureKit().record.repository;
  let failDispatches = true;
  const dispatches = [];
  const ghCommand = args => {
    if (args[0] === 'workflow') {
      dispatches.push(args);
      if (failDispatches) return { status: 1, stdout: '', stderr: 'unexpected EOF' };
    }
    if (args[0] === 'api' && /\/actions\/workflows\/[^/]+\/runs\?/.test(args[1])) {
      return { status: 0, stdout: JSON.stringify({ workflow_runs: [] }) };
    }
    if (args[0] === 'api' && args[1].includes('/actions/runs/')) {
      return { status: 0, stdout: JSON.stringify({ id: Number(args[1].split('/').at(-1)),
        path: '.github/workflows/whimwren-cloud-production-release.yml', repository: { full_name: repository },
        head_repository: { full_name: repository }, head_branch: 'main', event: 'workflow_dispatch',
        run_attempt: 1, status: 'in_progress', conclusion: null }) };
    }
    return deps.ghCommand(args);
  };
  assert.equal((await run({ ghCommand })).status, 'FLEET_ACCEPTANCE_NOT_OPENED');
  const written = dispatches.map(runKeyOf);
  assert.ok(written.length >= 1, String(written.length));
  const slotKey = written[0];
  assert.match(slotKey, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.ok(written.every(key => key === slotKey), 'one key within one open request: ' + JSON.stringify(written));
  failDispatches = false;
  assert.equal((await run({ ghCommand })).status, 'FLEET_ACCEPTANCE_WAITING_OWNER');
  const again = written.length;
  const redispatched = dispatches.map(runKeyOf).slice(again);
  assert.ok(redispatched.length >= 1, '修后第二次运行必须重派');
  assert.deepEqual([...new Set(redispatched)], [slotKey], '重派沿用槽位里的那个键');
});
// PLAN-delivery-workflow-gh-transient-20261205 §4.1“403（非限流措辞）才是明确拒绝”：开单环里限流的 403 不是终局，
// 不能当明确拒绝删掉槽位；只有不带限流措辞的 403 才删槽位并抛出（旧行为）。
test('开单环限流 403 不当终局：槽位不删，下一次运行用同一键重派；不带限流措辞的 403 仍删槽位并抛出', async t => {
  await t.test('限流 403：答 FLEET_ACCEPTANCE_NOT_OPENED，槽位保留', async () => {
    const { run, deps } = await publishWorld(t);
    const repository = fixtureKit().record.repository;
    let throttled = true;
    const dispatches = [];
    const ghCommand = args => {
      if (args[0] === 'workflow') {
        dispatches.push(args);
        if (throttled) return { status: 1, stdout: '', stderr: 'HTTP 403: You have exceeded a secondary rate limit.' };
      }
      if (args[0] === 'api' && /\/actions\/workflows\/[^/]+\/runs\?/.test(args[1])) {
        return { status: 0, stdout: JSON.stringify({ workflow_runs: [] }) };
      }
      if (args[0] === 'api' && args[1].includes('/actions/runs/')) {
        return { status: 0, stdout: JSON.stringify({ id: Number(args[1].split('/').at(-1)),
          path: '.github/workflows/whimwren-cloud-production-release.yml', repository: { full_name: repository },
          head_repository: { full_name: repository }, head_branch: 'main', event: 'workflow_dispatch',
          run_attempt: 1, status: 'in_progress', conclusion: null }) };
      }
      return deps.ghCommand(args);
    };
    const first = await run({ ghCommand }).then(r => r, e => e);
    assert.equal(first?.status, 'FLEET_ACCEPTANCE_NOT_OPENED', `限流 403 不是明确拒绝：${first?.code ?? ''} ${first?.message ?? ''}`);
    const written = dispatches.map(runKeyOf);
    assert.ok(written.length >= 1, String(written.length));
    const slotKey = written[0];
    assert.ok(written.every(key => key === slotKey), 'one key within one open request: ' + JSON.stringify(written));
    throttled = false;
    const after = written.length;
    const second = await run({ ghCommand }).then(r => r, e => e);
    assert.ok(!second?.code, `第二次运行不该继续报错：${second?.code ?? ''} ${second?.message ?? ''}`);
    const redispatched = dispatches.map(runKeyOf).slice(after);
    assert.ok(redispatched.length >= 1, '槽位没删，第二次运行必须重派');
    assert.deepEqual([...new Set(redispatched)], [slotKey], '限流的 403 没删槽位：重派沿用槽位里的那个键');
  });
  await t.test('不带限流措辞的 403：仍删槽位并抛出，下一次运行用新键', async () => {
    const { run, deps } = await publishWorld(t);
    const dispatches = [];
    let refused = true;
    const ghCommand = args => {
      if (args[0] === 'workflow') {
        dispatches.push(args);
        if (refused) return { status: 1, stdout: '', stderr: 'HTTP 403: Resource not accessible by integration' };
      }
      if (args[0] === 'api' && /\/actions\/workflows\/[^/]+\/runs\?/.test(args[1])) {
        return { status: 0, stdout: JSON.stringify({ workflow_runs: [] }) };
      }
      return deps.ghCommand(args);
    };
    const error = await run({ ghCommand }).then(() => null, e => e);
    assert.equal(error?.code, 'ACCEPT_DOOR_OPEN_FAILED');
    assert.match(error.detail?.stderr ?? '', /HTTP 403/);
    const written = dispatches.map(runKeyOf);
    assert.equal(written.length, 1, '明确拒绝当拍即停：只派一次');
    refused = false;
    await run({ ghCommand }).then(() => null, e => e);
    const later = dispatches.map(runKeyOf).slice(1);
    assert.ok(later.length >= 1, '第二次运行必须重派');
    assert.ok(!later.includes(written[0]), '明确拒绝删掉了槽位：第二次运行不得沿用旧键');
  });
});
test('交付工作流：读回包日志首次瞬时失败，在同一时限内重读', async () => {
  const candidate = workflowCandidate();
  const stub = workflowGh({ logs: [{ status: 1, stdout: '', stderr: 'unexpected EOF' }] });
  let key = null;
  const sleeps = [];
  const gh = args => {
    if (args[0] === 'workflow') key = dispatchKeyOf(args);
    const result = stub.gh(args);
    if (args.includes('--log') && result.status === 0 && !result.stdout) {
      return { status: 0, stdout: deliveryWorkflowPacket({ operation: 'preflight', candidate, result: { status: 'PASS' } }, key, candidate.requestSha256) };
    }
    return result;
  };
  const result = await deliveryWorkflowClient({ runGh: gh, sleep: async ms => { sleeps.push(ms); } })(
    'preflight', candidate, { requestBytes: Buffer.from('{}') }, { signal: new AbortController().signal });
  assert.deepEqual(result, { status: 'PASS' });
  assert.equal(stub.calls.filter(args => args[0] === 'workflow').length, 1);
});

test('受信确认入口只核 GitHub 资产 digest：大资产不下载即通过，digest 为空回落下载，digest 不符即拒', async t => {
  for (const scenario of ['clean', 'no-digest', 'image', 'bootstrap']) await t.test(scenario, async t => {
    const { w, time, run, approve, confirms, links, deps } = await publishWorld(t);
    const changed = { image: path.basename(w.image), bootstrap: `${w.source.release_tag}.bootstrap.ps1` }[scenario];
    const replace = () => w.setState(state => {
      const asset = state.assets.find(asset => asset.name === changed);
      const bytes = Buffer.from(asset.b64, 'base64');
      bytes[0] ^= 1;
      Object.assign(asset, { b64: bytes.toString('base64'), sha256: sha(bytes) });
    });
    const opened = await run();
    assert.equal(opened.status, 'FLEET_ACCEPTANCE_WAITING_OWNER');
    approve();
    let workflowRefusal;
    const big = [], small = [];
    const fleetWorkflow = async (operation, candidate, details) => {
      if (operation !== 'confirm') return deps.fleetWorkflow(operation, candidate, details);
      if (changed) await replace();
      const { main } = await import('../../../../scripts/ci/clued-fleet-accept.mjs');
      const { generateKeyPairSync } = await import('node:crypto');
      const { publicKey } = generateKeyPairSync('x25519');
      const tag = `fleet-node-${candidate.version}`;
      let written = 0;
      const exit = await main(['input'], { GITHUB_REPOSITORY: candidate.repository, FLEET_VERSION: candidate.version,
        FLEET_REQUEST_SHA256: candidate.requestSha256, FLEET_OPERATION: 'confirm', FLEET_ACCEPTANCE_SHA256: details.acceptanceSha256,
        FLEET_DELIVERY_KEY: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url') },
      { write: () => { written++; }, error: message => { workflowRefusal = message; } },
      { isAncestor: () => true, isPinned: () => true, readKit: () => fixtureKit(), fetchImpl: async url => {
        const assets = await w.assets();
        if (url === `https://api.github.com/repos/${candidate.repository}/releases/tags/${tag}`) {
          return Response.json({ tag_name: tag, assets: assets.map(asset => ({ name: asset.name, size: asset.size,
            digest: scenario === 'no-digest' && !asset.name.endsWith('.tar') && !asset.name.startsWith('role-image-') ? null
              : `sha256:${asset.sha256}` })) });
        }
        const name = decodeURIComponent(url.split('/').at(-1));
        if (name.endsWith('.tar') || name.startsWith('role-image-')) {
          big.push(name);
          throw new Error(`confirm must not download ${name}`);
        }
        small.push(name);
        const asset = assets.find(asset => asset.name === name);
        return asset ? new Response(Buffer.from(asset.b64, 'base64')) : new Response(null, { status: 404 });
      } });
      assert.deepEqual(big, []);
      if (exit !== 0) throw Object.assign(new Error('FLEET_DELIVERY_WORKFLOW_REFUSED'), { workflowCompleted: true });
      assert.equal(written, 1);
      return deps.fleetWorkflow(operation, candidate, details);
    };
    if (!changed) {
      const sealed = await run({ fleetWorkflow }).catch(error => assert.fail(workflowRefusal ?? error.message));
      assert.equal(sealed.status, 'FLEET_ACCEPTANCE_SEALED', workflowRefusal);
      assert.equal(confirms.length, 1);
      if (scenario === 'no-digest') assert.ok(small.includes(`${w.source.release_tag}.bootstrap.ps1`), JSON.stringify(small));
      else assert.ok(!small.includes(`${w.source.release_tag}.bootstrap.ps1`), JSON.stringify(small));
      return;
    }
    await assert.rejects(run({ fleetWorkflow }), { code: 'FLEET_DELIVERY_SEAL_NOT_CONFIRMED' });
    assert.equal(links.length, 1);
    assert.match(workflowRefusal, /FLEET_DELIVERY_RELEASE_ASSET_CHANGED/);
    assert.deepEqual(confirms, []);
    assert.equal(w.door.sealedDigest, undefined);
    assert.ok(!(await fs.readFile(w.index, 'utf8')).includes(GRANT));
    const { observationOf } = await import('../../src/fleet-self-pull.mjs');
    const repository = fixtureKit().record.repository;
    assert.equal(observationOf({ at: new Date(time.now).toISOString(), code: null, onDuty: false,
      fleetTarget: { repository, version: 'g000027', archive_sha256: w.source.archive_sha256, request_sha256: sha(await fs.readFile(w.requestFile)),
        grant_id: GRANT, receipt_id: GRANT_RECEIPT, accepted_at: w.door.acceptedAt, other_sources: [] } }, repository, time.now), null);
  });
});

test('出包前拒绝过期登记及被替换的暂存资产，零正式写入', async t => {
  for (const fault of ['stale', 'changed']) await t.test(fault, async t => {
    const w = await prepWorld(t, { version: 'g000027', released: false, spawnGh: false });
    const time = fakeTime('2026-11-27T01:00:00Z');
    const before = await fs.readFile(w.index);
    let tags = 0;
    const versionTags = { ...gen27Tags(w),
      create: async c => {
      tags++;
      return w.deps.versionTags.create(c);
    } };
    const fleetWorkflow = async (operation, candidate, details) => {
      assert.equal(candidate.commit, w.source.commit);
      return stagedProjection(operation, candidate, details, time, fault);
    };
    const sourceHash = async args => {
      if (fault === 'changed') {
        const bytes = await fs.readFile(args.artifactPath);
        bytes[0] ^= 1;
        await fs.writeFile(args.artifactPath, bytes);
      }
      return w.deps.sourceHash(args);
    };
    const result = await w.prep({ now: time.now, deps: { ...w.deps, ...prepareFixtures, clock: time.clock, versionTags, fleetWorkflow, sourceHash } })
      .catch(error => error);
    assert.deepEqual({ tags, releases: (await w.calls()).filter(c => c.args[0] === 'release' && c.args[1] === 'create').length,
      opens: (await w.opens()).length }, { tags: 0, releases: 0, opens: 0 });
    assert.deepEqual(await fs.readFile(w.index), before);
    assert.deepEqual(await w.assets(), []);
    await assert.rejects(fs.access(w.requestFile), { code: 'ENOENT' });
    assert.equal(result.code, fault === 'changed' ? 'PREPARE_STAGED_ASSET_CHANGED' : 'FLEET_DELIVERY_PREFLIGHT_REFUSED');
    if (fault === 'stale') assert.equal(result.detail.reason, 'FLEET_REGISTRY_INCOMPLETE');
  });
});

test('一次发布自动开单和续封，封存前不再自起 project 工作流', async t => {
  for (const scenario of ['reply', 'restart', 'open-unknown']) await t.test(scenario, async t => {
    const w = await prepWorld(t, { version: 'g000027', released: false, spawnGh: false });
    await fs.writeFile(w.state, JSON.stringify({ calls: [], assets: [], compare: 'identical', workflowLostReply: true }));
    const time = fakeTime('2026-11-27T01:00:00Z');
    w.door.status = 'none';
    if (scenario === 'open-unknown') w.door.openTo = 'none';
    const phases = [], links = [], confirms = [];
    const fleetWorkflow = async (operation, candidate, details) => {
      phases.push(operation);
      if (operation === 'preflight') {
        assert.deepEqual(await w.assets(), []);
        return stagedProjection(operation, candidate, details, time);
      }
      assert.equal(operation, 'confirm');
      assert.deepEqual([details.grantId, details.receiptId], [GRANT, GRANT_RECEIPT]);
      const asset = (await w.assets()).find(a => a.name.endsWith('.acceptance.json'));
      assert.equal(asset.sha256, details.acceptanceSha256);
      assert.ok(!(await fs.readFile(w.index, 'utf8')).includes(GRANT));
      confirms.push(details);
      w.door.sealedDigest = details.acceptanceSha256;
      if (scenario === 'restart') w.door.fail = 1;
      throw new Error('fixture lost the confirmation response');
    };
    const opts = { ...w.deps, ...prepareFixtures, clock: time.clock, sleep: time.sleep, ghCommand: w.gh,
      versionTags: gen27Tags(w), fleetWorkflow,
      admitRelease: async subject => { phases.push('admit'); return { ...subject, status: 'PASS' }; },
      onPending: link => {
        links.push(link);
        Object.assign(w.door, { status: 'accepted', grant: GRANT, receipt: GRANT_RECEIPT, acceptedAt: '2026-11-27T01:00:00Z' });
      } };
    const args = ['publish', '--commit', w.source.commit, '--dir', w.build, '--out', w.out, '--image', w.image, '--wait', '5'];
    await assert.rejects(localPublish(args, { ...opts, admitRelease: async subject => ({ ...subject, commit: 'c'.repeat(40), status: 'PASS' }) }),
      { code: 'FLEET_RELEASE_ADMISSION_REFUSED' });
    assert.deepEqual(await w.assets(), []);
    assert.equal((await w.opens()).length, 0);
    const run = () => localPublish(args, opts);
    if (scenario === 'open-unknown') {
      assert.equal((await run()).status, 'FLEET_ACCEPTANCE_NOT_OPENED');
      assert.equal((await run()).status, 'FLEET_ACCEPTANCE_NOT_OPENED');
      // 修后（任务 ff0d17f6）：派出结果不明的那次运行之后，同一命令再跑会按槽位里的键重派一次；不再是一次派出后永远空等。
      assert.equal((await w.opens()).length, 2, '两次派出各是一次运行：死路已消');
      w.door.status = 'pending';
    }
    if (scenario === 'restart') {
      await assert.rejects(run(), { code: 'FLEET_DELIVERY_SEAL_NOT_CONFIRMED' });
      assert.ok(!(await fs.readFile(w.index, 'utf8')).includes(GRANT));
    }
    const sealed = await run();
    assert.equal(sealed.status, 'FLEET_ACCEPTANCE_SEALED');
    assert.equal(sealed.grantId, GRANT);
    assert.equal(sealed.receiptId, GRANT_RECEIPT);
    assert.equal(sealed.acceptanceSha256, confirms[0].acceptanceSha256);
    assert.equal(sha(await fs.readFile(sealed.acceptance)), sealed.acceptanceSha256);
    assert.equal(links[0].resource, `fleet-node:${fixtureKit().record.repository}/g000027/${w.source.archive_sha256}/${sealed.requestSha256}`);
    assert.deepEqual(links.map(link => link.confirmUrl), [w.door.confirmUrl]);
    assert.equal((await w.opens()).length, scenario === 'open-unknown' ? 2 : 1);
    assert.equal(phases[0], 'admit');
    assert.deepEqual(phases.filter(phase => phase !== 'admit'), ['preflight', 'confirm']);
    assert.equal(confirms.length, 1);
    assert.equal((await w.calls()).filter(c => c.args[0] === 'release' && c.args[1] === 'create').length, 1);
  });
});

test('第 27 代部分上传后沿用同一暂存请求、kit 和镜像', async t => {
  const w = await prepWorld(t, { version: 'g000027', released: false, spawnGh: false });
  const time = fakeTime('2026-11-27T01:00:00Z');
  const requests = [];
  let interrupt = true;
  const ghCommand = args => {
    if (interrupt && args[0] === 'release' && args[1] === 'upload' && path.basename(args[3]).startsWith('role-image-')) {
      interrupt = false;
      return { status: 1, stderr: 'fixture interrupted the image upload' };
    }
    return w.gh(args);
  };
  const prepare = () => w.prep({ ghCommand, now: time.now, deps: { ...w.deps, ...prepareFixtures, clock: time.clock,
    versionTags: gen27Tags(w), fleetWorkflow: async (phase, candidate, details) => {
      requests.push(candidate.requestSha256);
      return stagedProjection(phase, candidate, details, time);
    } } });
  await assert.rejects(prepare(), { code: 'PUBLISH_GH_RELEASE_UPLOAD_FAILED' });
  await assert.rejects(fs.access(w.requestFile), { code: 'ENOENT' });
  assert.equal((await w.opens()).length, 0);
  w.s.kitBroken = true;
  await fs.writeFile(w.image, 'different image at the original path');
  const result = await prepare();
  assert.deepEqual(requests, [result.requestSha256, result.requestSha256]);
  assert.equal(sha(await fs.readFile(w.requestFile)), result.requestSha256);
  assert.equal(w.s.kitReads, 1);
  assert.equal((await w.calls()).filter(c => c.args[0] === 'release' && c.args[1] === 'create').length, 1);
});

test('第 27 代统一发布的运输附件经回读验证，部分上传后续跑沿用原字节', async t => {
  const old = await world(t, 'g000026');
  const w = await prepWorld(t, { version: 'g000027', released: false, spawnGh: false });
  const { version, release_tag: tag, commit } = w.source;
  const oldTag = old.source.release_tag;
  const transportBase = path.join(old.build, `${oldTag}.tar`);
  const accepted = Buffer.from(JSON.stringify({ contract: publishModule.ACCEPTANCE_CONTRACT, repository: REPO,
    version: old.source.version, commit: old.source.commit, archive_sha256: old.source.archive_sha256 }));
  await fs.writeFile(w.state, JSON.stringify({ calls: [], assets: [], other: {
    [oldTag]: [{ name: `${oldTag}.acceptance.json`, size: accepted.length, b64: accepted.toString('base64') }]
  } }));
  const tags = w.deps.versionTags;
  const versionTags = { ...tags, list: async () => ['fleet-node-g000025', oldTag, ...await tags.list()],
    read: name => name === oldTag ? { contract: 'clued.independent-ci.fleet-package-generation/1', version: old.source.version,
      release_tag: oldTag, commit: old.source.commit, archive_sha256: old.source.archive_sha256 } : tags.read(name) };
  const time = fakeTime('2026-11-27T01:00:00Z');
  const freshAttachment = transportAssetNames(version, 'gzip').payload;
  const interruptedUpload = transportAssetNames(version, 'delta').meta;
  const candidateDir = path.join(w.out, `.${tag}.candidate`);
  let interrupted = false, corruptReadback = false, freshApiReads = 0;
  const readbacks = [];
  // the transport attachment's own id on this Release (its read-back names it by id, §3.4)
  const freshAssetId = () => JSON.parse(readFileSync(w.state, 'utf8')).assets.find(a => a.name === freshAttachment)?.id;
  const ghCommand = args => {
    if (args[1]?.includes('/compare/main...')) return { status: 0, stdout: JSON.stringify({ status: 'identical' }) };
    // the transport assets go up one by one (§3.2): the run is stopped at the interrupted one's own `release upload`
    if (!interrupted && args[0] === 'release' && args[1] === 'upload' && path.basename(args[3]) === interruptedUpload) {
      interrupted = true;
      assert.ok(!args.includes('--clobber'));
      return { status: 1, stderr: 'HTTP 422: fixture interrupted the transport upload' };
    }
    const result = w.gh(args);
    // the transport read-back is the asset's own byte-range read (gh api .../releases/assets/<id>): while `corruptReadback`, the bytes it hands
    // back are not the ones that went up (the same size, so only the sha256 says so). As on main (only the download into `verify-transport` was
    // corrupted there), the read-back is the read after prepare's own compare of the Release's bytes (ensureRelease, step 4).
    if (freshAssetId() !== undefined && args[0] === 'api' && String(args[1] ?? '').endsWith(`/releases/assets/${freshAssetId()}`)) {
      freshApiReads += 1;
      if (result.status === 0 && corruptReadback && freshApiReads > 1) {
        readbacks.push(freshAttachment);
        const bytes = Buffer.from(result.stdout);
        bytes[0] ^= 1;
        return { status: 0, stdout: bytes };
      }
    }
    return result;
  };
  const reconciliation = [];
  const release = {
    admit: async () => { reconciliation.push('admit'); },
    requirements: async () => [],
    read: async () => {
      reconciliation.push('read');
      return { runId: '81', recorded: true, snapshot: { base: true, applied: [], interfaces: {} } };
    },
  };
  const projections = [];
  w.door.status = 'none';
  const args = ['--commit', commit, '--dir', w.build, '--out', w.out, '--image', w.image, '--transport-base', transportBase];
  const run = (argv = ['publish', ...args, '--wait', '5']) => localPublish(argv, {
    ...w.deps, clock: time.clock, sleep: time.sleep, ghCommand, versionTags,
    release, readKit: () => fixtureKit(), verifyDeliveryTree: () => {}, checkCandidateBytes: () => {},
    fleetWorkflow: async (phase, candidate, details) => {
      if (phase === 'preflight') {
        projections.push(candidate.requestSha256);
        return stagedProjection(phase, candidate, details, time);
      }
      if (phase === 'project') {
        const view = fleetProjection(candidate, new Date(time.now).toISOString());
        return { first: view, last: view };
      }
      assert.equal(phase, 'confirm');
      w.door.sealedDigest = details.acceptanceSha256;
      return { status: 'sealed', ...details };
    },
    onPending: () => Object.assign(w.door, { status: 'accepted', grant: GRANT, receipt: GRANT_RECEIPT, acceptedAt: '2026-11-27T01:00:00Z' }),
  });
  await assert.rejects(run(), { code: 'PUBLISH_GH_RELEASE_UPLOAD_FAILED', detail: { asset: interruptedUpload, stderr: 'HTTP 422: fixture interrupted the transport upload' } });
  assert.deepEqual(reconciliation, ['admit', 'read', 'admit']);
  assert.equal((await w.opens()).length, 0);
  await assert.rejects(fs.access(w.requestFile), { code: 'ENOENT' });
  const heldRequest = await fs.readFile(path.join(candidateDir, `${tag}.acceptance-request.json`));
  const heldTransport = await fs.readFile(path.join(candidateDir, freshAttachment));
  const heldReceipt = await fs.readFile(path.join(candidateDir, 'candidate.SHA256SUMS'), 'utf8');
  const publishedSums = Buffer.from((await w.assets()).find(asset => asset.name === 'SHA256SUMS').b64, 'base64');
  assert.ok(heldReceipt.includes(`${sha(heldTransport)}  ${freshAttachment}\n`));
  await fs.unlink(transportBase);
  corruptReadback = true;
  freshApiReads = 0;   // this run's reads of the transport attachment: the first is prepare's own compare, the next the read-back
  await assert.rejects(run(['prepare', ...args]), { code: 'PUBLISH_RELEASE_ASSET_CHANGED', detail: freshAttachment });
  assert.ok(readbacks.length >= 1, 'the transport attachment is read back by its own byte range, and the bytes refused');
  assert.equal((await w.opens()).length, 0);
  await assert.rejects(fs.access(w.requestFile), { code: 'ENOENT' });
  corruptReadback = false;
  const result = await run();
  assert.equal(result.status, 'FLEET_ACCEPTANCE_SEALED');
  assert.equal(result.requestSha256, sha(heldRequest));
  assert.deepEqual(reconciliation, Array.from({ length: 3 }, () => ['admit', 'read', 'admit']).flat());
  assert.deepEqual([result.migrationAdmission.commit, result.migrationAdmission.readRunId, result.migrationAdmission.dispatched], [commit, '81', []]);
  assert.deepEqual(projections, Array(3).fill(result.requestSha256));
  // the whole run reads the transport attachment back too, by its own byte range
  const freshReads = (await w.calls()).filter(c => c.args[0] === 'api' && String(c.args[1] ?? '').endsWith(`/releases/assets/${freshAssetId()}`)).length;
  assert.ok(freshReads >= 3, `every run reads the transport attachment back, and the bytes it holds stay the ones held through the stop: ${freshReads}`);
  const assets = new Map((await w.assets()).map(asset => [asset.name, Buffer.from(asset.b64, 'base64')]));
  assert.deepEqual(assets.get(`${tag}.tar`), w.tar);
  assert.deepEqual(assets.get(`${tag}.acceptance-request.json`), heldRequest);
  assert.deepEqual(await fs.readFile(w.requestFile), heldRequest);
  assert.equal(JSON.parse(assets.get(`${tag}.acceptance.json`)).archive_sha256, w.source.archive_sha256);
  assert.deepEqual(assets.get('SHA256SUMS'), publishedSums);
  assert.doesNotMatch(assets.get('SHA256SUMS').toString(), /transport-|\.delta\.gz|\.tar\.gz/);
  const manifest = assets.get(`${tag}.candidate.SHA256SUMS`);
  assert.equal(sha(manifest), JSON.parse(heldRequest).deliveryAssetsSha256);
  assert.doesNotMatch(manifest.toString(), /transport-|\.delta\.gz/);
  for (const kind of ['gzip', 'delta']) {
    const { meta, payload } = transportAssetNames(version, kind);
    assert.equal(JSON.parse(assets.get(meta)).sha256, sha(assets.get(payload)));
  }
  assert.deepEqual(assets.get(freshAttachment), heldTransport);
  assert.equal((await uploadsOf(w)).filter(call => path.basename(call.args[3]) === interruptedUpload).length, 1);
  assert.equal((await w.opens()).length, 1);
});

test('两台待定节点在心跳中断、代次混合时使用同一 Grant 封存', async t => {
  const w = await prepWorld(t, { version: 'g000026', released: false, spawnGh: false });
  const listTags = w.deps.versionTags.list;
  w.deps.versionTags.list = async () => [...await listTags(), 'fleet-node-g000025'];
  await w.prep();
  const time = fakeTime('2026-11-25T01:00:01Z');
  const at = '2026-11-25T01:00:00Z';
  const request = JSON.parse(await fs.readFile(w.requestFile, 'utf8'));
  const first = { ...legacyNode('89855b40-1111-4111-8111-111111111111', 'desk-w-591', 'ACTIVE', at), state: 'pending' };
  const second = { ...legacyNode('b24be772-2222-4222-8222-222222222222', 'TURING', 'STANDBY', at), state: 'pending' };
  let readCount = 0;
  const confirmations = [];
  const fleetWorkflow = async (operation, candidate, seal) => {
    if (operation === 'confirm') {
      assert.equal(seal.grantId, GRANT);
      assert.equal(seal.receiptId, GRANT_RECEIPT);
      assert.ok((await w.assets()).some(a => a.name.endsWith('.acceptance.json')));
      confirmations.push(seal);
      w.door.sealedDigest = seal.acceptanceSha256;
      return { status: 'sealed', ...seal };
    }
    assert.equal(operation, 'project');
    assert.deepEqual([candidate.version, candidate.commit, candidate.archiveSha256, candidate.sourceSha256, candidate.requestSha256, candidate.kitSha256],
      [request.version, request.commit, request.archive_sha256, request.ciSourceManifestSha256, sha(await fs.readFile(w.requestFile)), request.firstInstallKitSha256]);
    const nodes = [{ ...first, generation: ++readCount === 1 ? null : 26 }, { ...second, serviceRunning: false }];
    const projection = { candidate, repository: candidate.repository, scope: candidate.scope, complete: true, observedAt: at, nodes };
    return { first: projection, last: { ...projection, nodes: nodes.map(n => ({ ...n, heartbeatSequence: n.heartbeatSequence + 1 })) } };
  };
  const deps = { ...w.deps, fleetWorkflow, clock: time.clock, sleep: time.sleep };
  const { main } = await import('../fleet/accept.mjs');
  const upgrades = [];
  const accept = (command, ...extra) => main([command, '--request', w.requestFile, ...extra], {
    // the seal's own gh is this world's fake command (as its prepare's is): its waits come with it, so nothing here is a real gh or a real sleep
    sealOptions: { index: w.index, ghCommand: w.gh, deps }, root: path.join(w.d, 'node'), now: time.clock, sleep: time.sleep, readStatus: w.deps.readStatus,
    upgrade: async argv => { upgrades.push(argv); return { status: 'FLEET_NODE_ALREADY_AT_THIS_PACKAGE', node: first.name }; },
  });
  Object.assign(w.door, { status: 'none', openTo: 'pending' });
  const opened = await accept('open');
  assert.equal(opened.status, 'FLEET_ACCEPTANCE_WAITING_OWNER', JSON.stringify(opened));
  assert.equal((await w.opens()).length, 1);
  Object.assign(w.door, { status: 'accepted', grant: GRANT, receipt: GRANT_RECEIPT, acceptedAt: at,
    nodes: [first, second].map(n => ({ name: n.name, source_sha256: request.ciSourceManifestSha256, paused: false })) });
  const uploaded = (await uploadsOf(w)).length;
  const work = path.join(w.d, 'work');
  const record = path.join(w.d, 'node', 'record');
  await fs.mkdir(record, { recursive: true });
  await fs.writeFile(path.join(record, 'acceptance.json'), JSON.stringify({ node: { nodeName: first.name } }));
  for (const node of w.door.nodes) node.at_sealed_target = false;
  const waiting = await accept('run', '--work', work);
  assert.equal(waiting.status, 'ROLLOUT_WAITING_OTHER_NODES');
  assert.deepEqual(waiting.pending.map(n => n.node), [first.name, second.name]);
  for (const node of w.door.nodes) node.at_sealed_target = true;
  assert.equal((await accept('run', '--work', work)).status, 'ROLLOUT_DONE');
  assert.equal((await w.opens()).length, 1);
  assert.equal((await uploadsOf(w)).length, uploaded + 1);
  assert.equal(confirmations.length, 1);
  assert.equal(readCount, 0, '封存前不再自起 project 工作流');
  assert.deepEqual(upgrades, []);
});

// PLAN-accept-align-open-20261125 1.2 (red before: a rejected request was opened again, one gh workflow run, and answered WAITING_OWNER)
// the Owner's "reject" is final (the door replays rejected and never opens it again): seal reading rejected, at the start or after waiting,
// with or without --wait, answers REJECTED at once; no workflow run, no sleep, nothing written, the command exits non-zero
test('seal on a rejected request: FLEET_ACCEPTANCE_REJECTED at once, at the start and with --wait; never a gh workflow run, nothing written, exit non-zero', async t => {
  for (const wait of [0, 30]) {
    const w = await prepWorld(t);
    await w.prep();
    w.door.status = 'rejected';
    const time = fakeTime('2026-11-25T01:00:00Z');
    const before = await fs.readFile(w.index), n = (await uploadsOf(w)).length;
    const r = await timed(w, time, { wait });
    assert.deepEqual([r.status, r.answer, (await w.opens()).length], ['FLEET_ACCEPTANCE_REJECTED', 'rejected', 0], `wait ${wait}: rejected is final, never opened again`);
    assert.deepEqual(time.slept, [], `wait ${wait}: answered at once`);
    assert.equal(w.door.reads.length, 1, `wait ${wait}: one read`);
    assert.match(r.next, /new version/, `wait ${wait}: next names a new version, not the same seal again`);
    await sealedNothing(w, before, n);
    assert.notEqual(publishModule.exitCodeOf(r), 0);
  }
});


// Task 87d330d0 step 3: the two cases of the test above that its red run never reached, each on its own.
// (red before: --wait 60 waited the whole hour for the link and answered WAITING_OWNER opened:false)
test('seal --wait 60 on a request the workflow does not open: NOT_OPENED 15 minutes after its one run, not after the wait', async t => {
  const w = await prepWorld(t);
  await w.prep();
  Object.assign(w.door, { status: 'none', openTo: 'none' });
  const time = fakeTime('2026-11-25T01:00:00Z');
  const start = time.now, before = await fs.readFile(w.index), n = (await uploadsOf(w)).length;
  const r = await timed(w, time, { wait: 60 });
  assert.equal(r.status, 'FLEET_ACCEPTANCE_NOT_OPENED', JSON.stringify({ status: r.status, opened: r.opened ?? null, confirmUrl: r.confirmUrl ?? null, minutes: (time.now - start) / 60_000 }));
  assert.equal(time.now - start, 15 * 60_000, 'the wait is for the Owner, the run is given 15 minutes');
  assert.equal((await w.opens()).length, 1, 'one workflow run');
  await sealedNothing(w, before, n);
  assert.notEqual(publishModule.exitCodeOf(r), 0);
});

// (red before: the read that failed after the run threw ACCEPT_DOOR_UNAVAILABLE, and the caller ran seal again: a second run)
test('seal: a door that cannot be read after its one run answers NOT_OPENED at 15 minutes, never a throw', async t => {
  const w = await prepWorld(t);
  await w.prep();
  Object.assign(w.door, { status: 'none', openTo: 'none' });
  const time = fakeTime('2026-11-25T01:00:00Z', () => { w.door.fail = 1e9; });
  const start = time.now, before = await fs.readFile(w.index), n = (await uploadsOf(w)).length;
  let r;
  try { r = await timed(w, time, { wait: 0 }); } catch (e) { assert.fail(`seal threw ${e?.code ?? e} after ${(time.now - start) / 60_000} minutes`); }
  assert.equal(r.status, 'FLEET_ACCEPTANCE_NOT_OPENED', JSON.stringify(r));
  assert.equal(time.now - start, 15 * 60_000);
  assert.equal((await w.opens()).length, 1, 'one workflow run');
  assert.ok(w.door.reads.length >= 3, 'read again while there was time');
  await sealedNothing(w, before, n);
  assert.notEqual(publishModule.exitCodeOf(r), 0);
});


// Task 87d330d0 alignment: accept.mjs (part C) on part B's real seal and readFleet, reached through accept.mjs's own defaults (open gives
// seal wait 0, run one seal the whole --wait; deps.sealOptions and deps.readStatus give them this world's index, gh and door; nothing
// else is faked on B's side).
const acceptWorld = async (t, onSleep) => {
  const w = await prepWorld(t);
  await w.prep();
  const time = fakeTime('2026-11-25T01:00:00Z', onSleep);
  const request = JSON.parse(await fs.readFile(w.requestFile, 'utf8'));
  const upgrades = [];
  const deps = { sealOptions: { index: w.index, ghCommand: [process.execPath, w.fake], deps: { ...w.deps, clock: time.clock, sleep: time.sleep } },
    readStatus: w.deps.readStatus, now: time.clock, sleep: time.sleep, root: path.join(w.d, 'root'),
    upgrade: async argv => { upgrades.push(argv); return { status: 'FLEET_NODE_ALREADY_AT_THIS_PACKAGE', node: 'DESK' }; } };
  const { main: acceptMain, exitCodeOf: acceptExit } = await import('../fleet/accept.mjs');
  const run = (...extra) => acceptMain(['run', '--request', w.requestFile, '--work', path.join(w.d, 'work'), ...extra], deps);
  const open = () => acceptMain(['open', '--request', w.requestFile], deps);
  return { w, time, request, upgrades, run, open, acceptExit };
};

test('accept.mjs on the real seal and readFleet: open opens the request once and gives the link; approved, run seals and reads the fleet off the door', async t => {
  const { w, request, upgrades, run, open, acceptExit } = await acceptWorld(t);
  w.door.status = 'none';
  const opened = await open();
  assert.equal(opened.status, 'FLEET_ACCEPTANCE_WAITING_OWNER', JSON.stringify(opened));
  assert.equal(opened.confirmUrl, w.door.confirmUrl);
  assert.equal(acceptExit(opened), 0);
  assert.equal((await w.opens()).length, 1, 'one workflow run');
  // the Owner approves on the page; the in-service nodes report the accepted Source. Part A's answer as its migration writes it
  // (5b8aa67c2, PLAN-accept-align-open-20261125 3.2): the nodes in state active or draining, by name, so a registered node never approved
  // (state pending) is not in it and cannot hold the fleet back; a draining one is
  const at = request.ciSourceManifestSha256;
  Object.assign(w.door, { status: 'accepted', grant: GRANT, receipt: GRANT_RECEIPT, acceptedAt: '2026-11-25T01:02:03.456789+00:00',
    nodes: [{ name: 'DESK', source_sha256: at, paused: false }, { name: 'LEAVING', source_sha256: at, paused: false }, { name: 'TURING', source_sha256: at, paused: false }] });
  const done = await run();
  assert.equal(done.status, 'ROLLOUT_DONE', JSON.stringify(done));
  assert.deepEqual(done.nodes, ['DESK', 'LEAVING', 'TURING']);
  assert.equal(upgrades.length, 1);
  assert.ok((await w.assets()).some(a => a.name === `${TAG}.acceptance.json`), 'sealed on the Release');
  assert.equal((await w.opens()).length, 1, 'still one workflow run');
  // TURING not there yet: the door says so, and run names it
  w.door.nodes = [{ name: 'DESK', source_sha256: at, paused: false }, { name: 'LEAVING', source_sha256: at, paused: false }, { name: 'TURING', source_sha256: 'a'.repeat(64), paused: false }];
  const waiting = await run();
  assert.equal(waiting.status, 'ROLLOUT_WAITING_OTHER_NODES', JSON.stringify(waiting));
  assert.deepEqual(waiting.pending.map(n => n.node), ['TURING']);
  const acceptModule = await import('../fleet/accept.mjs');
  assert.equal(acceptModule.SEAL_INPUT_ERRORS, publishModule.SEAL_INPUT_ERRORS, 'accept.mjs stops on seal\'s own list');
});

// PLAN-accept-align-open-20261125 1.2 and 1.4 (red before, a todo: run asked seal (wait 0) again, and seal opened a new request on the
// rejected it read at its start): the Owner's no is final; the one seal run gives answers REJECTED and no request is ever opened
test('accept.mjs run on the real seal: the Owner rejects the request it waits on -> ROLLOUT_STOPPED, no new request', async t => {
  let wr = null;
  const { w, run, acceptExit } = await acceptWorld(t, tt => { if (tt.slept.length === 1) wr.door.status = 'rejected'; });
  wr = w;
  w.door.status = 'pending';
  const r = await run('--wait', '10');
  assert.equal(r.status, 'ROLLOUT_STOPPED', JSON.stringify(r));
  assert.deepEqual([r.stage, r.code, r.answer], ['accept', 'FLEET_ACCEPTANCE_REJECTED', 'rejected']);
  assert.match(r.next, /new version/);
  assert.equal(acceptExit(r), 1);
  assert.deepEqual(await w.opens(), [], 'no request opened after the Owner said no');
  // the same command again (a lost process restarted, a rerun): still no request
  const again = await run();
  assert.equal(again.status, 'ROLLOUT_STOPPED', JSON.stringify(again));
  assert.deepEqual(await w.opens(), [], 'never opened again');
});

// PLAN-accept-align-open-20261125 2.4 (red before: run asked seal (wait 0) again every 30-120 s and each look that found no request
// dispatched once more, for the whole wait; it ended ROLLOUT_WAITING_OWNER FLEET_ACCEPTANCE_OPEN_QUEUED)
test('accept.mjs run on the real seal: a request the workflow never opens is ROLLOUT_STOPPED FLEET_ACCEPTANCE_NOT_OPENED 15 minutes after its one run', async t => {
  const { w, time, run, acceptExit } = await acceptWorld(t);
  Object.assign(w.door, { status: 'none', openTo: 'none' });
  const start = time.now;
  const r = await run('--wait', '60');
  assert.deepEqual([r.status, r.code, (await w.opens()).length], ['ROLLOUT_STOPPED', 'FLEET_ACCEPTANCE_NOT_OPENED', 1], JSON.stringify({ ...r, runs: (await w.opens()).length }));
  assert.equal(r.stage, 'accept');
  assert.equal(time.now - start, 15 * 60_000, 'stopped 15 minutes after the run, not at the end of the wait');
  assert.match(r.next, /fleet-accept/);
  assert.equal(acceptExit(r), 1);
});

// PLAN-accept-align-open-20261125 2.1 item 3 and 2.4 (red before: each look of run was a whole seal, which downloaded the Release's tar
// again): the Owner not answering for the whole wait is one seal, one download, no workflow run; then the default wait (a day) likewise
test('accept.mjs run on the real seal: the Owner does not answer for the whole wait: no download of the tar, no workflow run, ROLLOUT_WAITING_OWNER with the link', async t => {
  const { w, time, run, acceptExit } = await acceptWorld(t);
  w.door.status = 'pending';
  const tarsOf = calls => calls.filter(c => c.args[0] === 'release' && c.args[1] === 'download' && c.args[c.args.indexOf('--pattern') + 1] === `${TAG}.tar`).length;
  for (const [extra, minutes] of [[['--wait', '60'], 60], [[], 24 * 60]]) {
    const before = (await w.calls()).length, start = time.now;
    const r = await run(...extra);
    const calls = (await w.calls()).slice(before);
    assert.deepEqual([r.status, tarsOf(calls), calls.filter(c => c.args[0] === 'workflow').length], ['ROLLOUT_WAITING_OWNER', 0, 0],
      `${minutes} minutes: ${JSON.stringify({ status: r.status, code: r.code ?? null, tars: tarsOf(calls) })}`);
    assert.equal(r.confirmUrl, w.door.confirmUrl);
    assert.equal(time.now - start, minutes * 60_000, `${minutes} minutes waited`);
    assert.equal(acceptExit(r), 2);
  }
});

test('返修 7：真实 seal 场景由 resident-node 定向入口收录', () => {
  const root = fileURLToPath(new URL('../../../../', import.meta.url));
  const file = path.relative(root, fileURLToPath(import.meta.url));
  const plan = planFiles('resident-node', { root, files: [file] });
  assert.equal(plan.steps.length, 1);
});

// 任务 41a278a2：--windows-preflight 要求的节点标签与 FLEET_WINDOWS_PREFLIGHT 日志在 CI 里不会出现，整段删除；
// 候选字节由 checkCandidateBytes、CI 离线预检与 release-admission 兜住。
test('prepare 不再接受 --windows-preflight：以 USAGE 拒绝，不进入准备', async () => {
  const dir = path.join(os.tmpdir(), 'publish-precheck-absent', 'build');
  const out = path.join(os.tmpdir(), 'publish-precheck-absent', 'out');
  const calls = [];
  const prepareCommit = async options => { calls.push(options); return { ok: true }; };
  await assert.rejects(publishModule.main(['prepare', '--commit', 'a'.repeat(40), '--dir', dir, '--out', out, '--windows-preflight', '123'], { prepareCommit }),
    { code: 'USAGE' });
  assert.deepEqual(calls, []);
});

test('publish 不再接受 --windows-preflight：以 USAGE 拒绝，先于主体校验', async () => {
  const dir = path.join(os.tmpdir(), 'publish-precheck-absent', 'build');
  const out = path.join(os.tmpdir(), 'publish-precheck-absent', 'out');
  await assert.rejects(publishModule.main(['publish', '--commit', 'x', '--dir', dir, '--out', out, '--windows-preflight', '123']), { code: 'USAGE' });
});

test('发布与候选预检源码不再假定重套件跑在节点上、不读 FLEET_WINDOWS_PREFLIGHT', async () => {
  for (const name of ['../fleet/publish.mjs', '../fleet/candidate-preflight.mjs']) {
    const text = await fs.readFile(new URL(name, import.meta.url), 'utf8');
    for (const needle of ['self-hosted', 'pool-general', 'job.labels', 'FLEET_WINDOWS_PREFLIGHT']) assert.ok(!text.includes(needle), name + ' 仍含 ' + needle);
  }
});

test('返修 2b：open 前置校验超过预算时不派发', async t => {
  const { w, time } = await acceptWorld(t);
  Object.assign(w.door, { status: 'none', openTo: 'none' });
  const start = time.now;
  const { main } = await import('../fleet/accept.mjs');
  const result = await main(['open', '--request', w.requestFile], {
    now: time.clock,
    sealOptions: { index: w.index, ghCommand: [process.execPath, w.fake], deps: {
      ...w.deps, clock: time.clock, sleep: time.sleep,
      // seal no longer recomputes the Source before opening; the door read is the pre-check left to run over.
      readStatus: async (...args) => {
        await time.sleep(6 * 60_000);
        return w.deps.readStatus(...args);
      },
    } },
  });
  assert.deepEqual([(await w.opens()).length, result.code, time.now - start], [0, 'FLEET_ACCEPTANCE_UNREADABLE', 6 * 60_000], JSON.stringify(result));
});

test('返修 2c：GitHub 校验子进程受绝对终点约束', async t => {
  const w = await prepWorld(t);
  await w.prep();
  w.door.status = 'none';
  const time = fakeTime('2026-11-25T01:00:00Z');
  const deadline = time.now + 500;
  const timeouts = [];
  // A compare that would take 8 seconds but is killed at the timeout its caller gives it (the seal budget's remaining time): the fake clock
  // moves by that timeout, as the subprocess would, and the attempt fails as the executor's own timeout does (a transient; the deadline is
  // the caller's). It is the in-process command the executor calls with the attempt's own timeout (PLAN-9a53e7c8 §3.1), so no real gh runs.
  const ghCommand = Object.assign((args, timeout) => {
    if (args[0] === 'api' && args[1]?.includes('/compare/main...')) {
      timeouts.push(timeout);
      time.now += timeout ?? 8_000;
      return { status: null, timedOut: true, stderr: 'GitHub command timed out' };
    }
    return w.gh(args, timeout);
  }, { retry: fakeRetry() });
  await assert.rejects(timed(w, time, { wait: 1, deadline, ghCommand }), { code: 'FLEET_ACCEPTANCE_DEADLINE' });
  assert.deepEqual(timeouts, [500], 'the compare subprocess is given no more than the time left until the deadline');
  assert.deepEqual(w.door.reads, [], 'GitHub 校验超时后不得读门');
  assert.deepEqual(await w.opens(), [], 'GitHub 校验超时后不得派发工作流');
});

test('返修 6a：run 派发后在结束前告知首个有效确认链接', async t => {
  const { w, time } = await acceptWorld(t);
  for (const start of ['none', 'expired']) {
    Object.assign(w.door, { status: start });
    const events = [];
    const { main } = await import('../fleet/accept.mjs');
    const result = await main(['run', '--request', w.requestFile, '--work', path.join(w.d, 'work'), '--wait', '1'], {
      now: time.clock, sleep: time.sleep, root: path.join(w.d, 'root'),
      sealOptions: { index: w.index, ghCommand: [process.execPath, w.fake], deps: { ...w.deps, clock: time.clock, sleep: time.sleep } },
      onPending: event => events.push({ ...event, at: time.now }),
    });
    assert.equal(result.status, 'ROLLOUT_WAITING_OWNER', start);
    assert.equal(events.length, 1, start);
    assert.equal(events[0].confirmUrl, w.door.confirmUrl);
    assert.ok(events[0].at < time.now);
  }
});

test('返修 1：过期时读超时', async t => {
  const start = '2026-11-25T01:00:00Z';
  const time = fakeTime(start);
  const w = await prepWorld(t);
  await w.prep();
  Object.assign(w.door, { status: 'pending', expiresAt: '2026-11-25T01:00:30Z' });
  const timeouts = [];
  const readStatus = async (resource, { timeoutMs = 30_000 } = {}) => {
    if (w.door.reads.length === 0) return w.deps.readStatus(resource);
    timeouts.push(timeoutMs);
    await time.sleep(timeoutMs);
    throw Object.assign(new Error('timed out'), { code: 'ACCEPT_DOOR_UNAVAILABLE' });
  };
  const r = await timed(w, time, { wait: 60, deps: { ...w.deps, readStatus, clock: time.clock, sleep: time.sleep } });
  assert.ok(r.status === 'FLEET_ACCEPTANCE_UNREADABLE' && !r.confirmUrl && time.now <= Date.parse(w.door.expiresAt), JSON.stringify({ status: r.status, expiresAt: r.expiresAt, waitedMs: time.now - Date.parse(start) }));
  assert.deepEqual(timeouts, [1000], 'the last read uses the time remaining until expiry');
  assert.deepEqual(await w.opens(), []);
  Object.assign(w.door, { status: 'expired', expiresAt: '2026-11-26T01:00:30Z' });
  const again = await timed(w, time);
  assert.equal(again.status, 'FLEET_ACCEPTANCE_WAITING_OWNER');
  assert.equal((await w.opens()).length, 1);
});
test('返修 3：连续非暂态读错', async t => {
  const { w, run } = await acceptWorld(t);
  let reads = 0;
  w.door.answer = (_resource, base) => {
    if (++reads <= 8 && reads % 2 === 0) throw Object.assign(new Error('403 refused'), { code: 'ACCEPT_DOOR_REFUSED' });
    return { ...base, status: 'none' };
  };
  const before = (await w.calls()).length;
  const r = await run('--wait', '60');
  const calls = (await w.calls()).slice(before);
  const workflows = calls.filter(c => c.args[0] === 'workflow').length;
  const tars = calls.filter(c => c.args[1] === 'download' && c.args[c.args.indexOf('--pattern') + 1] === TAG + '.tar').length;
  assert.deepEqual([workflows, tars, r.code], [1, 0, 'ACCEPT_DOOR_REFUSED'], JSON.stringify({ workflows, tars, status: r.status, code: r.code }));
});

test('返修 3b：派发响应丢失后只读门，沿用本次已校验的包', async t => {
  const { w, run } = await acceptWorld(t);
  w.door.status = 'none';
  await w.setState(st => { st.workflowLostReply = true; });
  const before = (await w.calls()).length;
  const result = await run('--wait', '1');
  const calls = (await w.calls()).slice(before);
  assert.deepEqual([result.status, result.confirmUrl, (await w.opens()).length], ['ROLLOUT_WAITING_OWNER', w.door.confirmUrl, 1]);
  // 按键查回会多出 gh api 的运行列表读取；预检仍只有一次（任务 ff0d17f6）。
  assert.equal(calls.filter(c => c.args[0] === 'api' && c.args[1].includes('/compare/')).length, 1, 'only one preflight');
});
test('返修 5：open 保留拒绝终局和文案', async t => {
  const { w, open } = await acceptWorld(t);
  w.door.status = 'rejected';
  const r = await open();
  assert.ok(r.answer === 'rejected' && /new version/.test(r.next ?? ''), JSON.stringify(r));
});
test('返修 2a：起跑满 24 小时不再投节点请求', async t => {
  const { w } = await acceptWorld(t);
  let clock = 0, upgrades = 0;
  const { main } = await import('../fleet/accept.mjs');
  const r = await main(['run', '--request', w.requestFile, '--work', path.join(w.d, 'work')], {
    root: path.join(w.d, 'root'), now: () => clock,
    seal: async () => { clock += 24 * 3600_000 + 1; return { status: 'FLEET_ACCEPTANCE_SEALED' }; },
    upgrade: async () => { upgrades++; return { status: 'FLEET_NODE_ALREADY_AT_THIS_PACKAGE', node: 'fixture' }; },
    readFleet: async () => [],
  });
  assert.equal(upgrades, 0, JSON.stringify({ upgrades, clock, status: r.status }));
});

test('返修 4：冷目录封存后本机升级只下载一次 tar', async t => {
  const { w, time, request } = await acceptWorld(t);
  const { createServer } = await import('node:http');
  const { fetchPackage } = await import('../fleet/fetch.mjs');
  const { main } = await import('../fleet/accept.mjs');
  const names = [TAG + '.acceptance.json', 'SHA256SUMS', TAG + '.tar'];
  const bodies = [
    () => fs.readFile(path.join(w.out, TAG + '.acceptance.json')),
    () => fs.readFile(path.join(w.build, 'SHA256SUMS')),
    () => w.tar,
  ];
  let upgradeTar = 0;
  const server = createServer(async (req, res) => {
    try {
      if (req.url.endsWith('/releases/tags/' + TAG)) {
        const assets = await Promise.all(names.map(async (name, id) => ({ name, id, size: (await bodies[id]()).length })));
        return res.end(JSON.stringify({ assets }));
      }
      if (req.url.includes('/releases/assets/')) {
        res.writeHead(302, { location: '/blob/' + req.url.split('/').at(-1) });
        return res.end();
      }
      const i = Number(req.url.split('/').at(-1));
      if (i === 2) upgradeTar++;
      return res.end(await bodies[i]());
    } catch {
      res.writeHead(500);
      res.end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const before = (await w.calls()).length;
  const r = await main(['run', '--request', w.requestFile, '--work', path.join(w.d, 'clean')], {
    sealOptions: { index: w.index, ghCommand: [process.execPath, w.fake], deps: { ...w.deps, clock: time.clock, sleep: time.sleep } },
    now: time.clock, root: path.join(w.d, 'root'),
    upgrade: async argv => {
      const after = flag => argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : null;
      await fetchPackage({ version: after('--version'), repo: after('--repo'), dir: path.join(after('--work'), 'dl'),
        from: after('--from'), apiBase: 'http://127.0.0.1:' + server.address().port, getToken: () => 'fake',
        deadlineMs: 1000 });
      return { status: 'FLEET_NODE_ALREADY_AT_THIS_PACKAGE', node: 'DESK' };
    },
    readFleet: async () => [{ node: 'DESK', ciSourceManifestSha256: request.ciSourceManifestSha256, paused: false }],
  });
  assert.equal(r.status, 'ROLLOUT_DONE', JSON.stringify(r));
  const sealTar = (await w.calls()).slice(before).filter(c => c.args[1] === 'download' && c.args[c.args.indexOf('--pattern') + 1] === TAG + '.tar').length;
  assert.equal(sealTar + upgradeTar, 1, JSON.stringify({ sealTar, upgradeTar }));
});
test('完整的空登记集可以封存，退役和撤销节点不收件', async () => {
  const { fleetDeliveryPreflight } = await import('../fleet/delivery-preflight.mjs');
  const observedAt = '2026-11-25T01:00:00Z';
  const candidate = { repository: 'fixture/repo', scope: 'global', version: 'g000025' };
  const check = nodes => fleetDeliveryPreflight({ candidate, clock: () => Date.parse(observedAt),
    readFleetRegistry: async () => ({ ...candidate, candidate, complete: true, observedAt, nodes }) });
  for (const nodes of [[], [{ id: '22222222-2222-4222-8222-222222222222', name: 'LEFT', state: 'retired' },
    { id: '33333333-3333-4333-8333-333333333333', name: 'REVOKED', state: 'revoked' }]]) {
    const result = await check(nodes);
    assert.equal(result.status, 'PASS');
    assert.deepEqual(result.nodes, []);
  }
});

test('过期或待重绑的节点从收件集排除，空收件集也可以发布', async () => {
  const { fleetDeliveryPreflight } = await import('../fleet/delivery-preflight.mjs');
  const at = '2026-11-25T01:00:00Z';
  const candidate = { repository: 'fixture/repo', scope: 'global', version: 'g000026' };
  const healthy = legacyNode('22222222-2222-4222-8222-222222222222', 'TURING', 'ACTIVE', at);
  const other = legacyNode('33333333-3333-4333-8333-333333333333', 'DESK', 'STANDBY', at);
  const check = nodes => fleetDeliveryPreflight({ candidate, clock: () => Date.parse(at),
    readFleetRegistry: async () => ({ ...candidate, candidate, complete: true, observedAt: at, nodes }) });
  for (const [change, reason] of [
    [{ bindingLive: false }, 'FLEET_RECIPIENT_BINDING_NOT_LIVE'],
    [{ bindingGeneration: null }, 'FLEET_RECIPIENT_BINDING_UNCONFIRMED'],
    [{ rebindPending: true }, 'FLEET_RECIPIENT_REBIND_PENDING'],
  ]) {
    const unhealthy = { ...other, ...change };
    const mixed = await check([unhealthy, healthy]);
    assert.equal(mixed.status, 'PASS');
    assert.deepEqual(mixed.nodes, [{ id: healthy.id, node: 'TURING', state: 'active' }]);
    assert.deepEqual(mixed.excludedNodes, [{ id: unhealthy.id, node: 'DESK', state: 'active', reason }]);
    const empty = await check([unhealthy]);
    assert.equal(empty.status, 'PASS');
    assert.deepEqual(empty.nodes, []);
    assert.deepEqual(empty.excludedNodes, mixed.excludedNodes);
  }
});

test('登记范围、重复身份和登记并发改变继续阻断发布', async () => {
  const { fleetDeliveryPreflight } = await import('../fleet/delivery-preflight.mjs');
  const at = '2026-11-25T01:00:00Z';
  const candidate = { repository: 'fixture/repo', scope: 'global', version: 'g000026' };
  const row = legacyNode('22222222-2222-4222-8222-222222222222', 'TURING', 'ACTIVE', at);
  const check = async (nodes, end = nodes, repository = candidate.repository) => {
    let reads = 0;
    return fleetDeliveryPreflight({ candidate, clock: () => Date.parse(at),
      readFleetRegistry: async () => ({ ...candidate, candidate, repository, complete: true, observedAt: at, nodes: reads++ === 0 ? nodes : end }) });
  };
  const excluded = { ...row, bindingLive: false };
  assert.equal((await check([excluded], [{ ...excluded, rebindPending: true }])).reason, 'FLEET_REGISTRY_CHANGED');
  assert.equal((await check([row, { ...row, bindingGeneration: 3 }])).reason, 'FLEET_REGISTRY_INCOMPLETE');
  assert.equal((await check([row], [{ ...row, bindingGeneration: 3 }])).reason, 'FLEET_REGISTRY_CHANGED');
  assert.equal((await check([row], [row], 'another/repo')).reason, 'FLEET_REGISTRY_INCOMPLETE');
});

// 53326f79（PLAN-53326f79 T1–T4）：读调用抛错报 READ_FAILED 并带分类；整份快照的问题一次收全；observedAt 容差 60 秒；
// 第二次读失败按它自己的 reason 报，CHANGED 只留给两次都读到但不同。
test('T1 登记读抛错报 FLEET_REGISTRY_READ_FAILED，detail 带 error.code 且不带主机名', async () => {
  const { fleetDeliveryPreflight } = await import('../fleet/delivery-preflight.mjs');
  const candidate = { repository: 'fixture/repo', scope: 'global', version: 'g000026' };
  const result = await fleetDeliveryPreflight({ candidate, clock: () => Date.parse('2026-11-25T01:00:00Z'),
    readFleetRegistry: async () => { throw Object.assign(new Error('docker run failed'), { code: 'ETIMEDOUT', stderr: 'host=db.internal.example.com' }); } });
  assert.equal(result.status, 'UNKNOWN');
  assert.equal(result.reason, 'FLEET_REGISTRY_READ_FAILED');
  assert.equal(result.problems.length, 1);
  assert.equal(result.problems[0].reason, 'FLEET_REGISTRY_READ_FAILED');
  assert.match(result.problems[0].detail, /ETIMEDOUT/);
  assert.doesNotMatch(result.problems[0].detail, /db\.internal\.example\.com|docker run failed/);
});

test('T2 整份快照的多项不符一次收全：complete、未来时钟、范围、nodes 四项都列出', async () => {
  const { fleetDeliveryPreflight } = await import('../fleet/delivery-preflight.mjs');
  const at = '2026-11-25T01:00:00Z';
  const candidate = { repository: 'fixture/repo', scope: 'global', version: 'g000026' };
  const result = await fleetDeliveryPreflight({ candidate, clock: () => Date.parse(at),
    readFleetRegistry: async () => ({ ...candidate, candidate, complete: false, repository: 'other/repo', nodes: {},
      observedAt: new Date(Date.parse(at) + 120_000).toISOString() }) });
  assert.equal(result.status, 'UNKNOWN');
  assert.equal(result.reason, 'FLEET_REGISTRY_INCOMPLETE');
  assert.deepEqual(result.problems.map(p => [p.id, p.node, p.reason]), [
    [null, null, 'FLEET_REGISTRY_NOT_COMPLETE'],
    [null, null, 'FLEET_REGISTRY_FROM_FUTURE'],
    [null, null, 'FLEET_REGISTRY_SCOPE_MISMATCH'],
    [null, null, 'FLEET_REGISTRY_NODES_INVALID'],
  ]);
  assert.match(result.problems.find(p => p.reason === 'FLEET_REGISTRY_SCOPE_MISMATCH').field, /repository/);
});

test('T3 observedAt 比 runner 时钟快 30 秒在 60 秒容差内，照常 PASS', async () => {
  const { fleetDeliveryPreflight } = await import('../fleet/delivery-preflight.mjs');
  const at = '2026-11-25T01:00:00Z';
  const candidate = { repository: 'fixture/repo', scope: 'global', version: 'g000026' };
  const result = await fleetDeliveryPreflight({ candidate, clock: () => Date.parse(at),
    readFleetRegistry: async () => ({ ...candidate, candidate, complete: true, nodes: [],
      observedAt: new Date(Date.parse(at) + 30_000).toISOString() }) });
  assert.equal(result.status, 'PASS');
});

test('T4 第一次读正常、第二次读抛错时报 READ_FAILED，不再报 CHANGED', async () => {
  const { fleetDeliveryPreflight } = await import('../fleet/delivery-preflight.mjs');
  const at = '2026-11-25T01:00:00Z';
  const candidate = { repository: 'fixture/repo', scope: 'global', version: 'g000026' };
  let reads = 0;
  const result = await fleetDeliveryPreflight({ candidate, clock: () => Date.parse(at),
    readFleetRegistry: async () => {
      if (++reads === 1) return { ...candidate, candidate, complete: true, nodes: [], snapshotToken: 'a'.repeat(64), observedAt: at };
      throw Object.assign(new Error('psql: error: connection refused'), { status: 1, signal: null });
    } });
  assert.equal(result.reason, 'FLEET_REGISTRY_READ_FAILED');
  assert.match(result.problems[0].detail, /exit 1|connection/);
});

// 53326f79 审查第 3–7 条：null 文档不再 TypeError；缺 candidate 键记绑定不符；分类补三类固定词；范围逐项报；注解进预检 fail 的 detail。
test('R4 null 文档报 INCOMPLETE 带 NOT_COMPLETE，不再抛 TypeError 成 READ_FAILED', async () => {
  const { fleetDeliveryPreflight } = await import('../fleet/delivery-preflight.mjs');
  const candidate = { repository: 'fixture/repo', scope: 'global', version: 'g000026' };
  const result = await fleetDeliveryPreflight({ candidate, clock: () => Date.parse('2026-11-25T01:00:00Z'),
    readFleetRegistry: async () => null });
  assert.equal(result.status, 'UNKNOWN');
  assert.equal(result.reason, 'FLEET_REGISTRY_INCOMPLETE');
  assert.ok(result.problems.some(p => p.reason === 'FLEET_REGISTRY_NOT_COMPLETE'), JSON.stringify(result.problems));
});

test('R5 快照缺 candidate 键时记 FLEET_REGISTRY_CANDIDATE_MISMATCH（field candidate，actual null）', async () => {
  const { fleetDeliveryPreflight } = await import('../fleet/delivery-preflight.mjs');
  const at = '2026-11-25T01:00:00Z';
  const candidate = { repository: 'fixture/repo', scope: 'global', version: 'g000026' };
  const result = await fleetDeliveryPreflight({ candidate, clock: () => Date.parse(at),
    readFleetRegistry: async () => ({ ...candidate, complete: true, observedAt: at, nodes: [] }) });
  assert.equal(result.reason, 'FLEET_REGISTRY_INCOMPLETE');
  const mismatch = result.problems.find(p => p.reason === 'FLEET_REGISTRY_CANDIDATE_MISMATCH');
  assert.ok(mismatch, JSON.stringify(result.problems));
  assert.equal(mismatch.field, 'candidate');
  assert.equal(mismatch.actual, null);
});

test('R6 读失败分类覆盖 release_door_identity、account_not_available 与 permission denied', async () => {
  const { readFailureDetail } = await import('../fleet/delivery-preflight.mjs');
  const withText = text => Object.assign(new Error('call failed'), { status: 1, stderr: text });
  assert.match(readFailureDetail(withText('ERROR: release_door_identity_invalid: identity is not registered')), /release_door_identity_missing_or_invalid/);
  assert.match(readFailureDetail(withText('ERROR: account_not_available: the account is unavailable')), /account_not_available/);
  assert.match(readFailureDetail(withText('ERROR: permission denied for function fleet_delivery_registry_v1')), /permission_denied/);
});

test('R7 repository 与 scope 同时不符时两项都记录', async () => {
  const { fleetDeliveryPreflight } = await import('../fleet/delivery-preflight.mjs');
  const at = '2026-11-25T01:00:00Z';
  const candidate = { repository: 'fixture/repo', scope: 'global', version: 'g000026' };
  const result = await fleetDeliveryPreflight({ candidate, clock: () => Date.parse(at),
    readFleetRegistry: async () => ({ ...candidate, candidate, complete: true, observedAt: at, nodes: [],
      repository: 'other/repo', scope: 'regional' }) });
  assert.equal(result.reason, 'FLEET_REGISTRY_INCOMPLETE');
  const fields = result.problems.filter(p => p.reason === 'FLEET_REGISTRY_SCOPE_MISMATCH').map(p => p.field);
  assert.deepEqual(fields.sort(), ['repository', 'scope']);
});

test('R8 预检 fail 的 detail 带上工作流错误的注解（有才带）', async () => {
  const { preflightStaged } = await import('../fleet/publish.mjs');
  const candidate = { repository: 'fixture/repo', scope: 'global', version: 'g000026' };
  const error = await preflightStaged({ candidate, requestBytes: Buffer.from('{}'), ghCommand: ['gh'],
    deps: { fleetWorkflow: async () => { throw Object.assign(new Error('FLEET_DELIVERY_WORKFLOW_REFUSED'),
      { annotation: 'FLEET_DELIVERY_PREFLIGHT_REFUSED: FLEET_REGISTRY_READ_FAILED' }); } } }).then(() => null, e => e);
  assert.ok(error, '预检应当拒绝');
  assert.equal(error.code, 'FLEET_DELIVERY_PREFLIGHT_REFUSED');
  assert.match(String(error.detail?.annotation), /FLEET_DELIVERY_PREFLIGHT_REFUSED: FLEET_REGISTRY_READ_FAILED/);
});

// PLAN-seal-preflight-dryrun-20261204 T3: every bad registry row is named at once (node and reason), the reason code stays the same.
test('登记坏行一次报全：重复名与非法状态两行都列出，合格登记结果不变', async () => {
  const { fleetDeliveryPreflight } = await import('../fleet/delivery-preflight.mjs');
  const at = '2026-11-25T01:00:00Z';
  const candidate = { repository: 'fixture/repo', scope: 'global', version: 'g000026' };
  const desk = legacyNode('11111111-1111-4111-8111-111111111111', 'DESK', 'ACTIVE', at);
  const turing = legacyNode('22222222-2222-4222-8222-222222222222', 'TURING', 'STANDBY', at);
  const twin = legacyNode('33333333-3333-4333-8333-333333333333', 'desk', 'STANDBY', at);
  const odd = { ...legacyNode('44444444-4444-4444-8444-444444444444', 'ODD', 'STANDBY', at), state: 'suspended' };
  const check = nodes => fleetDeliveryPreflight({ candidate, clock: () => Date.parse(at),
    readFleetRegistry: async () => ({ ...candidate, candidate, complete: true, observedAt: at, nodes }) });
  const refused = await check([desk, twin, turing, odd]);
  assert.deepEqual(refused, { status: 'UNKNOWN', reason: 'FLEET_REGISTRY_INCOMPLETE', problems: [
    { id: twin.id, node: 'desk', reason: 'FLEET_REGISTRY_NAME_DUPLICATE' },
    { id: odd.id, node: 'ODD', reason: 'FLEET_REGISTRY_STATE_UNKNOWN' },
  ] });
  const passed = await check([desk, turing]);
  assert.deepEqual(passed, { status: 'PASS', observedAt: new Date(Date.parse(at)).toISOString(), registrySha256: passed.registrySha256,
    nodes: [{ id: desk.id, node: 'DESK', state: 'active' }, { id: turing.id, node: 'TURING', state: 'active' }], excludedNodes: [],
    residents: [{ id: desk.id, node: 'DESK', version: null }, { id: turing.id, node: 'TURING', version: null }] });
  assert.match(passed.registrySha256, /^[0-9a-f]{64}$/);
});

test('发布收件资格与节点的已装代次和运行证据无关', async () => {
  const { fleetDeliveryPreflight } = await import('../fleet/delivery-preflight.mjs');
  const { deliveryProjectionReaders } = await import('../fleet/delivery-reader.mjs');
  const at = '2026-11-27T11:12:00Z';
  const clock = () => Date.parse(at);
  const candidate = { repository: 'fixture/repo', scope: 'global', version: 'g000026' };
  const requirements = { standardReinstall: true };
  const first = legacyNode('11111111-1111-4111-8111-111111111111', 'DESK', 'ACTIVE', at);
  const second = legacyNode('22222222-2222-4222-8222-222222222222', 'TURING', 'STANDBY', at);
  const withEvidence = row => ({ ...row, evidence: { schemaVersion: 2, nodeId: row.id, packageVersion: 'g000025', installGeneration: 7,
    bindingGeneration: row.bindingGeneration, registrationVersion: row.registrationVersion, currentHeartbeat: true,
    observedAt: at, brokerObservedAt: at, linuxObservedAt: at,
    windowsSourceSha256: row.reportedSourceSha256, linuxSourceSha256: row.reportedSourceSha256,
    installReceiptSha256: 'a'.repeat(64), brokerEvidenceSha256: 'b'.repeat(64), linuxFactsSha256: 'c'.repeat(64), evidenceSha256: 'e'.repeat(64),
    linuxReady: true, linuxConsistent: true, acl: true, connectionCarry: true, operations: true, processClearance: true } });
  const check = async nodes => {
    const view = { ...candidate, candidate, complete: true, observedAt: at, nodes };
    const readers = deliveryProjectionReaders({ read: async () => ({ first: view, last: view }), requirements, clock });
    return fleetDeliveryPreflight({ candidate, requirements, clock, ...readers });
  };
  const mixed = await check([withEvidence(first), second]);
  assert.equal(mixed.status, 'PASS');
  assert.deepEqual(mixed.nodes.map(node => node.id), [first.id, second.id]);
  const ready = await check([withEvidence(first), withEvidence(second)]);
  assert.equal(ready.status, 'PASS');
  assert.equal(ready.registrySha256, mixed.registrySha256);
});

test('直派发布工作流使用同一预检，登记读取通过后才进入开单 SQL', async () => {
  const { qualifyDelivery } = await import('../../../../scripts/ci/clued-fleet-accept.mjs');
  const candidate = { repository: 'fixture/repo', scope: 'global', version: 'g000027' };
  const at = '2026-11-25T01:00:00Z';
  const nodes = [legacyNode('11111111-1111-4111-8111-111111111111', 'DESK', 'ACTIVE', at),
    legacyNode('22222222-2222-4222-8222-222222222222', 'TURING', 'STANDBY', at)];
  const snapshotToken = 'a'.repeat(64);
  const input = { action: 'fleet.accept', delivery: { operation: 'open', candidate, requirements: { standardReinstall: true } } };
  const calls = [];
  let changing = true;
  const database = async (operation, subject) => {
    calls.push(operation);
    if (operation === 'open') {
      assert.deepEqual(subject.delivery, { candidate, snapshotToken });
      return { status: 'pending' };
    }
    const bindingLive = changing && calls.length === 1;
    const registered = [nodes[0], { ...nodes[1], bindingLive, reportedState: 'HALTED' }];
    return { candidate, repository: candidate.repository, scope: candidate.scope, observedAt: at, complete: true, snapshotToken, nodes: registered };
  };
  await assert.rejects(qualifyDelivery(input, database, () => Date.parse(at)), /FLEET_DELIVERY_PREFLIGHT_REFUSED/);
  assert.deepEqual(calls, ['project', 'project']);
  changing = false;
  assert.deepEqual(await qualifyDelivery(input, database, () => Date.parse(at)), { status: 'pending' });
  assert.deepEqual(calls.slice(2), ['project', 'project', 'open']);
});

test('发布工作流只接收本次主线调度的加密登记回包', async () => {
  const { deliveryWorkflowClient, deliveryWorkflowPacket } = await import('../fleet/delivery-workflow.mjs');
  const candidate = { repository: 'fixture/repo', version: 'g000025', requestSha256: 'a'.repeat(64) };
  const result = { first: { complete: true, nodes: [{ name: 'private fixture' }] }, last: { complete: true } };
  let packet, tamper = false;
  const runGh = args => {
    if (args[0] === 'workflow') {
      const key = args.find(a => a.startsWith('fleet_delivery_key=')).split('=')[1];
      packet = deliveryWorkflowPacket({ operation: 'project', candidate,
        result }, key, tamper ? 'b'.repeat(64) : candidate.requestSha256);
      assert.ok(!packet.includes('private fixture'));
      return { status: 0, stdout: 'https://github.com/fixture/repo/actions/runs/81\n' };
    }
    assert.deepEqual(args.slice(0, 7), ['run', 'view', '81', '--repo', candidate.repository, '--attempt', '1']);
    return { status: 0, stdout: args.includes('--log') ? 'release\tcheck\t' + packet + '\n' :
      JSON.stringify({ status: 'completed', conclusion: 'success', attempt: 1, event: 'workflow_dispatch', headBranch: 'main' }) };
  };
  const read = deliveryWorkflowClient({ runGh, sleep: async () => assert.fail('workflow should already be completed') });
  const options = { signal: new AbortController().signal };
  assert.deepEqual(await read('project', candidate, null, options), result);
  tamper = true;
  await assert.rejects(read('project', candidate, null, options));
});

// One prerequisite cache per machine: publish fetches into the directory the bootstrap's window lane keeps (Get-PrereqCacheRoot), so either
// one's fetch serves the other; the elevated lanes' admin-only cache is not it.
test('发布端前置件缓存根与 bootstrap 普通窗口通道的缓存根是同一个目录', async () => {
  const { PREREQ_CACHE_ROOT } = await import('../fleet/candidate-preflight.mjs');
  const text = await fs.readFile(new URL('../fleet/bootstrap.ps1', import.meta.url), 'utf8');
  const parent = /^\$WorkParent = '([^']+)'\r?$/m.exec(text)?.[1];
  assert.ok(parent);
  assert.match(text, /\} else \{\r?\n\s+\$root = Join-Path \$WorkParent 'prereq'\r?\n/);
  assert.equal(PREREQ_CACHE_ROOT, path.win32.join(parent, 'prereq'));
});

// ---- Task 976a131c: the previous generation's node contract (previous-interface-check.mjs, contract path) ----
const previousCheckModule = () => import('../fleet/previous-interface-check.mjs');
const CONTRACT = 'apps/clued-cloud/tests/fleet-node-contract-db.test.mjs';
const CONTRACT_FIXTURE_FILE = 'apps/clued-cloud/tests/fleet-node-contract-fixture.mjs';
const contractSource = (body = "await seams.ready;\n") => "import test from 'node:test';\n" +
  "import { contractFixture } from './fleet-node-contract-fixture.mjs';\n" +
  "import { client } from '../../../work/independent-ci-resident-v1/src/client.mjs';\n" + body;

test('assertContractShape: a database handle, the internal schema and a platform branch are three findings, at once', async () => {
  const { assertContractShape } = await previousCheckModule();
  assert.equal(typeof assertContractShape, 'function', 'previous-interface-check.mjs exports assertContractShape');
  const source = contractSource("const rows = await db.query('x');\nconst table = 'clued_private.ci_nodes_v1';\nif (process.platform === 'win32') {}\n");
  const packageFiles = new Set(['work/independent-ci-resident-v1/src/client.mjs']);
  assert.doesNotThrow(() => assertContractShape(contractSource(), { file: CONTRACT, packageFiles }));
  const error = (() => { try { assertContractShape(source, { file: CONTRACT, packageFiles }); } catch (e) { return e; } return null; })();
  assert.ok(error, 'the contract is refused');
  const [head, ...findings] = error.message.split('\n');
  assert.equal(head, 'FLEET_PREVIOUS_CONTRACT_SHAPE_REFUSED');
  assert.equal(findings.length, 3, error.message);
  assert.match(findings.join('\n'), /\.query\(/);
  assert.match(findings.join('\n'), /clued_private/);
  assert.match(findings.join('\n'), /process\.platform/);
  // The other rules, one each: SQL, a skip, a direct call of an injection point, an import from outside the package.
  for (const [body, rule] of [["const q = 'insert into public.t values (1)';\n", /SQL/], ["test.skip('x', () => {});\n", /skip/],
    ["await f.seams.fetch('https://x');\n", /seams/], ["import { x } from '../../../work/other/thing.mjs';\n", /import/]]) {
    assert.throws(() => assertContractShape(contractSource(body), { file: CONTRACT, packageFiles }), rule, body);
  }
});

// A throwaway repository for the previous-contract replay; layout decides where the contract enters the history. A previous commit
// without its own contract is refused with FLEET_PREVIOUS_CONTRACT_MISSING (no fallback to a later commit).
// previousDir, candidateDir (B5): the cloud app's directory in the previous commit and in the candidate; when they differ the candidate
// moves the app (git mv) after the previous commit, and the replay tree (the previous commit) must get the candidate's files under its
// own directory.
async function prepareContractReplay(t, { addContract = true, contractBody, layout = 'linear', previousDir = 'apps/clued-cloud', candidateDir = previousDir } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-replay-contract-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const git = (...args) => childProcess.execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = async (file, contents) => {
    const target = path.join(root, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents);
  };
  const commitFixture = (message) => {
    git('add', '--all');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  const inDir = (dir, file) => file.replace(/^apps\/clued-cloud\//, `${dir}/`);
  const contractAt = inDir(previousDir, CONTRACT), fixtureAt = inDir(previousDir, CONTRACT_FIXTURE_FILE);
  const migrations = `${previousDir}/supabase/migrations`, helper = `${previousDir}/tests/contract-helper.mjs`;
  git('init', '--template=');
  await write('work/independent-ci-resident-v1/src/client.mjs', 'export const client = 1;\n');
  await write('work/independent-ci-resident-v1/rollout/fleet/universal.mjs',
    "export async function selectTree(listing) { return [...listing.keys()].filter(p => p.startsWith('work/')); }\n");
  await write(`${migrations}/0001_a.sql`, 'select 1;\n');
  await write(fixtureAt, "import { helper } from './contract-helper.mjs';\nexport const contractFixture = helper;\n");
  await write(helper, "export const helper = 'previous';\n");
  // The selector stand-in: what the replay tree holds when the selector starts.
  await write('scripts/ci/ci-required-selection.mjs', `
    import assert from 'node:assert/strict';
    import { existsSync } from 'node:fs';
    import { readFile } from 'node:fs/promises';
    import path from 'node:path';
    const args = process.argv.slice(2);
    const tree = args[args.indexOf('--root') + 1];
    const at = args.indexOf('--run-files');
    assert.deepEqual(args.slice(at + 1, at + 4), ['fleet-contract', ${JSON.stringify(contractAt)}, '--only-named']);
    // The clone checks out with the host's line endings.
    const read = async file => (await readFile(path.join(tree, file), 'utf8')).replaceAll('\\r\\n', '\\n');
    assert.equal(await read('${migrations}/0001_a.sql'), 'select 1;\\n');
    assert.equal(await read('${migrations}/0002_b.sql'), 'select 2;\\n');
    assert.equal(await read('${helper}'), "export const helper = 'candidate';\\n");
    // the replay tree keeps the previous commit's one app directory (B5)
    assert.equal(${JSON.stringify(previousDir === candidateDir)} || !existsSync(path.join(tree, ${JSON.stringify(candidateDir)})), true);
    console.log('ℹ pass 1\\nℹ skipped 0');
  `);
  let previous;
  if (layout === 'branchBeforePrevious') {
    // The branch forks before the previous generation and adds the contract; main then seals the previous generation (the
    // tag) and is merged into the branch, the branch its first parent.
    const base = commitFixture('分叉点');
    const trunk = git('rev-parse', '--abbrev-ref', 'HEAD');
    git('checkout', '-b', 'feature');
    await write(CONTRACT, contractBody ?? contractSource('// first added\n'));
    commitFixture('分支上契约文件首次加入');
    git('checkout', trunk);
    await write('mainline.txt', 'the previous generation sealed on main\n');
    previous = commitFixture('上一代：main 上没有契约文件');
    git('checkout', 'feature');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'merge', '--no-ff', '-m', '把 main 合入分支', trunk);
    assert.notEqual(base, previous);
    await write(CONTRACT, contractSource('// the candidate edits the contract\n'));
  } else if (layout === 'removedBeforePrevious') {
    // The contract was added and removed again before the previous generation: an old version, never the one to replay.
    commitFixture('分叉点');
    await write(CONTRACT, contractSource('// an old version\n'));
    commitFixture('契约文件在上一代之前加入');
    await fs.rm(path.join(root, CONTRACT));
    previous = commitFixture('上一代：契约文件已删除');
  } else if (layout === 'previousHasContract') {
    // 第 37 代起上一代提交自带契约：结构检查针对上一代自己的那份。
    await write(contractAt, contractBody ?? contractSource('// previous contract\n'));
    previous = commitFixture('上一代：有自己的契约文件');
    await write(contractAt, contractSource('// the candidate edits the contract\n'));
  } else {
    previous = commitFixture('上一代：没有契约文件');
  }
  if (addContract && layout === 'linear') {
    await write(CONTRACT, contractBody ?? contractSource('// first added\n'));
    commitFixture('契约文件首次加入');
    await write(CONTRACT, contractSource('// the candidate edits the contract\n'));
  }
  if (candidateDir !== previousDir) git('mv', previousDir, candidateDir);
  await write(`${inDir(candidateDir, migrations.replace(previousDir, 'apps/clued-cloud'))}/0002_b.sql`, 'select 2;\n');
  await write(inDir(candidateDir, 'apps/clued-cloud/tests/contract-helper.mjs'), "export const helper = 'candidate';\n");
  const commit = commitFixture('候选版本');
  return { root, commit, previous, run: async () => (await previousCheckModule()).previousContractCheck({ commit, previous: { commit: previous }, timeoutMs: 30_000, root }) };
}

// B5 (the app's move): the replay passes with the previous commit and the candidate on the same side of the move (old, new) and across
// it; the evidence names the contract where the previous commit's tree has it (B7: a commit sealed after the move names
// apps/whimwren-cloud), and the migrations digest is the same for the same files in either directory.
for (const [previousDir, candidateDir] of [['apps/clued-cloud', 'apps/clued-cloud'], ['apps/clued-cloud', 'apps/whimwren-cloud'],
  ['apps/whimwren-cloud', 'apps/whimwren-cloud']]) {
  test(`B5：前一个封存提交在 ${previousDir}、候选在 ${candidateDir}，回放取候选的迁移与夹具，放在前一个提交自己的应用目录下`, async t => {
    const { root, commit, previous, run } = await prepareContractReplay(t, { layout: 'previousHasContract', previousDir, candidateDir });
    const { migrationTreeDigest } = await previousCheckModule();
    assert.deepEqual(await run(), { status: 'PASS', commit, previousCommit: previous, migrationsSha256: migrationTreeDigest(commit, root),
      files: [CONTRACT.replace(/^apps\/clued-cloud\//, `${previousDir}/`)] });
  });
}

test('B5：同样的迁移在新旧两个应用目录下摘要相同；改了内容摘要就变', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-digest-move-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const git = (...args) => childProcess.execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = message => { git('add', '--all'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', message); return git('rev-parse', 'HEAD'); };
  git('init', '--template=');
  await fs.mkdir(path.join(root, 'apps/clued-cloud/supabase/migrations'), { recursive: true });
  await fs.writeFile(path.join(root, 'apps/clued-cloud/supabase/migrations/0001_a.sql'), 'select 1;\n');
  const before = commit('old directory');
  git('mv', 'apps/clued-cloud', 'apps/whimwren-cloud');
  const after = commit('moved');
  await fs.writeFile(path.join(root, 'apps/whimwren-cloud/supabase/migrations/0001_a.sql'), 'select 2;\n');
  const changed = commit('changed');
  const { migrationTreeDigest } = await previousCheckModule();
  assert.equal(migrationTreeDigest(after, root), migrationTreeDigest(before, root));
  assert.notEqual(migrationTreeDigest(changed, root), migrationTreeDigest(before, root));
});

test('上一代没有契约文件时报 FLEET_PREVIOUS_CONTRACT_MISSING，不回放后来加入的版本', async t => {
  const { run } = await prepareContractReplay(t);
  await assert.rejects(run, { message: 'FLEET_PREVIOUS_CONTRACT_MISSING' });
});

test('上一代之后从未加入契约文件时报 FLEET_PREVIOUS_CONTRACT_MISSING，不静默放行', async t => {
  const { run } = await prepareContractReplay(t, { addContract: false });
  await assert.rejects(run, { message: 'FLEET_PREVIOUS_CONTRACT_MISSING' });
});

test('回放前按同一结构检查拒绝上一代契约里的库句柄', async t => {
  const { run } = await prepareContractReplay(t, { layout: 'previousHasContract', contractBody: contractSource("await db.query('x');\n") });
  await assert.rejects(run, { message: /^FLEET_PREVIOUS_CONTRACT_SHAPE_REFUSED\n/ });
});

test('分支在上一代之前加入契约文件、上一代提交里没有时报 FLEET_PREVIOUS_CONTRACT_MISSING', async t => {
  const { run } = await prepareContractReplay(t, { layout: 'branchBeforePrevious' });
  await assert.rejects(run, { message: 'FLEET_PREVIOUS_CONTRACT_MISSING' });
});

test('契约文件在上一代之前加入又删除时报 FLEET_PREVIOUS_CONTRACT_MISSING，不回放旧版本', async t => {
  const { run } = await prepareContractReplay(t, { layout: 'removedBeforePrevious' });
  await assert.rejects(run, { message: 'FLEET_PREVIOUS_CONTRACT_MISSING' });
});

// PLAN-owner-confirm-notify-20261205 §2.4、§4 第 3 项：请求开出后通知是否已到，seal 自己说出来。通知第一次读到 owner_notified_at 时
// 再报一次 WAITING_OWNER 并写一行 FLEET_ACCEPTANCE_OWNER_NOTIFIED；开出满 5 分钟仍没有通知写一行 FLEET_ACCEPTANCE_OWNER_NOT_NOTIFIED。
// 只告知：结果与退出码与现在相同，不挡发布。（修前必红：两行都不出现，onPending 只被调一次）
const NOTICE_REQUEST_ID = '0b0b0b0b-1111-4111-8111-000000000001';
const NOTIFIED_AT = '2026-11-27T03:00:30Z';
const pendingWithin = expiresAt => (resource, base) => ({ ...base, status: 'pending', request_id: NOTICE_REQUEST_ID,
  confirm_path: `/confirm/${NOTICE_REQUEST_ID}`, expires_at: expiresAt });

test('通知读回后 seal 再报一次并写 OWNER_NOTIFIED：onPending 两次、第二次带通知时间，结果与退出码不变', async t => {
  const { w, run, deps } = await publishWorld(t);
  assert.equal((await run({}, 'prepare')).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
  const time = fakeTime('2026-11-27T03:00:00Z');
  const pendings = [], notices = [];
  let reads = 0;
  w.door.answer = (resource, base) => {
    reads++;
    const answer = pendingWithin(w.door.expiresAt)(resource, base);
    return reads > 1 ? { ...answer, owner_notified_at: NOTIFIED_AT } : answer;
  };
  const result = await w.sealDoor({ deps: { ...deps, clock: time.clock, sleep: time.sleep }, now: time.now, wait: 1,
    onPending: pending => pendings.push(pending), onNotice: notice => notices.push(notice) });
  assert.ok(reads > 1, `门被读了 ${reads} 次`);
  assert.equal(pendings.length, 2, JSON.stringify(pendings));
  assert.equal(Object.hasOwn(pendings[0], 'ownerNotifiedAt'), false);
  assert.equal(pendings[1].ownerNotifiedAt, NOTIFIED_AT);
  assert.deepEqual(notices.map(notice => notice.status), ['FLEET_ACCEPTANCE_OWNER_NOTIFIED']);
  assert.equal(result.status, 'FLEET_ACCEPTANCE_WAITING_OWNER');
  assert.equal(publishModule.exitCodeOf(result), 0);
  assert.ok(!(await w.assets()).some(asset => asset.name.endsWith('.acceptance.json')), '只告知：不封存、不写 Release');
});

test('一直不带通知时，开出满 5 分钟写一行 NOT_NOTIFIED，只告知、不改结果与退出码', async t => {
  const { w, run, deps } = await publishWorld(t);
  assert.equal((await run({}, 'prepare')).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
  const time = fakeTime('2026-11-27T04:00:00Z');
  const pendings = [], notices = [];
  w.door.answer = pendingWithin(w.door.expiresAt);
  const result = await w.sealDoor({ deps: { ...deps, clock: time.clock, sleep: time.sleep }, now: time.now, wait: 6,
    onPending: pending => pendings.push(pending), onNotice: notice => notices.push(notice) });
  assert.ok(time.now - Date.parse('2026-11-27T04:00:00Z') >= 5 * 60_000, `假时钟只走到 ${(time.now - Date.parse('2026-11-27T04:00:00Z')) / 1000} 秒`);
  assert.deepEqual(notices.map(notice => notice.status), ['FLEET_ACCEPTANCE_OWNER_NOT_NOTIFIED'], JSON.stringify(notices));
  assert.ok(pendings.every(pending => !Object.hasOwn(pending, 'ownerNotifiedAt')), JSON.stringify(pendings));
  assert.equal(result.status, 'FLEET_ACCEPTANCE_WAITING_OWNER');
  assert.equal(publishModule.exitCodeOf(result), 0);
  assert.ok(!(await w.assets()).some(asset => asset.name.endsWith('.acceptance.json')), '只告知：不封存、不写 Release');
});

// c8e981aa R2: the node entry asset limit of a resident before generation 37 is gone (every node is past it); an entry asset over
// 256 KiB passes prepare whatever generation the registry rows name, or whether they name one.
test('c8e981aa R2：入口资产超过 256 KiB 时，登记里有第 36 代或代数未知的节点也通过', async t => {
  const { run, phases, time } = await publishWorld(t, {}, { bootstrap: Buffer.alloc(256 * 1024 + 1, 0x23) });
  const fleetWorkflow = async (operation, candidate) => {
    phases.push(operation);
    assert.equal(operation, 'preflight');
    const at = new Date(time.now).toISOString();
    const nodes = [['11111111-1111-4111-8111-111111111111', 'DESK', { residentSeen: true, packageVersion: 'g000036' }],
      ['22222222-2222-4222-8222-222222222222', 'TURING', {}]].map(([id, name, extra]) => ({ ...legacyNode(id, name, 'STANDBY', at), ...extra }));
    const snapshot = { candidate, repository: candidate.repository, scope: candidate.scope, observedAt: at, complete: true,
      snapshotToken: 'e'.repeat(64), nodes };
    const { qualifyDelivery } = await import('../../../../scripts/ci/clued-fleet-accept.mjs');
    return JSON.parse(JSON.stringify(await qualifyDelivery({ delivery: { operation, candidate } }, async () => snapshot, time.clock)));
  };
  const outcome = await run({ fleetWorkflow }, 'prepare').then(value => ({ value }), error => ({ error }));
  assert.deepEqual(phases, ['preflight']);
  assert.equal(outcome.value?.status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN', JSON.stringify(outcome.error?.detail ?? outcome.error?.message));
});

// 7b1a3bef：工作流模式（index: null）下 seal 的无索引分支必须是 7 格，否则 c[4] 为 undefined，守卫把全新版本误判为已挂验收
test('7b1a3bef：index:null 下 seal 门读到 accepted，走到 FLEET_ACCEPTANCE_SEALED，acceptance.json 上 Release，索引不被碰', async t => {
  const { w, run, approve, confirms, deps } = await publishWorld(t);
  assert.equal((await run({}, 'prepare')).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
  assert.equal((await run()).status, 'FLEET_ACCEPTANCE_WAITING_OWNER');
  approve();
  const indexBefore = await fs.readFile(w.index);
  const sealed = await publishModule.seal({ request: w.requestFile, wait: 0, index: null, ghCommand: deps.ghCommand, deps });
  assert.equal(sealed.status, 'FLEET_ACCEPTANCE_SEALED');
  assert.equal(confirms.length, 1);
  assert.ok((await w.assets()).some(a => a.name === `${w.source.release_tag}.acceptance.json`), 'acceptance.json 应在 Release 上');
  assert.deepEqual(await fs.readFile(w.index), indexBefore, 'index:null 不读写索引');
});
