import fs from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson, sha256 } from '../../../src/canonical.mjs';
import { heartbeatPayload } from '../../../src/companion-heartbeat.mjs';
import { readFleetDeliveryEvidence } from '../../../src/fleet-delivery-evidence.mjs';
import { residentSelfPull } from '../../../src/fleet-self-pull.mjs';
import { tempDir } from './fleet-fixtures.mjs';

const fixtureRepository = 'tdoljyj/cross-memory-system';

export async function deliveryHeartbeatFixture(t, {
  now, nodeId, source, packageGeneration = 34, target = {}, deliveryCode = null,
  installGeneration = 2, processClearance = deliveryCode === null,
}) {
  const root = await tempDir(t, 'fleet-delivery-heartbeat-');
  const put = async (name, bytes) => {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, bytes);
  };
  const json = value => Buffer.from(JSON.stringify(value));
  const file = async (name, value) => put(name, json(value));
  const at = new Date(now).toISOString();
  const acceptance = json({ sourceAcceptanceRef: 'source', hostQualificationRef: 'host' });
  const manifest = json({ roles: { gitleaks: {}, trivy: {}, 'contract-placement': {} } });
  source ??= sha256(manifest);
  const packageManifestSha256 = sha256('package manifest');
  const receipt = json({ packageManifestSha256, acceptanceSha256: sha256(acceptance), generation: installGeneration });
  const installReceiptSha256 = sha256(receipt);
  const delivery = { schemaVersion: 1, nodeId, bindingGeneration: 1, installGeneration, observedAt: at,
    installReceiptSha256, windowsSourceSha256: source, acl: true, connectionCarry: true, operations: true,
    processClearance, supervisorSourceSha256: sha256('supervisor') };
  const fleetTarget = { repository: fixtureRepository, version: 'g' + String(packageGeneration).padStart(6, '0'),
    grant_id: '10000000-0000-4000-8000-000000000001', receipt_id: '10000000-0000-4000-8000-000000000002',
    archive_sha256: sha256('archive'), request_sha256: sha256('request'), acceptance_sha256: sha256('acceptance'),
    accepted_at: at, other_sources: [], holder_package: { maintenance: 'delisted' }, ...target };
  await put('install/install-receipt.json', receipt);
  await file('upgrade/current.json', { generation: installGeneration, packageManifestSha256, installReceiptSha256, ciSourceManifestSha256: source });
  await file('upgrade/mailbox/responses/version-facts.json', { contract: 'clued.independent-ci.linux-version-facts/1',
    observedAt: at, generation: installGeneration, ciSourceManifestSha256: source, staged: null, pinsOk: true, liveMatchesCurrent: true });
  await put('record/source-manifest.json', manifest);
  await put('record/acceptance.json', acceptance);
  await fs.mkdir(path.join(root, 'state'));
  await file('broker/renew-ci.json', { at, code: null, onDuty: false, fleetTarget, delivery, deliveryCode });

  const status = { writtenAt: now, node: { mode: 'STANDBY', probe: { result: 'not-held' } },
    executor: { state: 'DEFERRED' }, current: null, pending: [], versions: {
      localInstallGeneration: installGeneration, windows: { ciSourceManifestSha256: source },
      linux: { localInstallGeneration: installGeneration, ciSourceManifestSha256: source, observedAt: at },
      installedPackage: { status: 'verified', ciSourceManifestSha256: source, packageGeneration },
      consistent: true, selfcheck: { result: 'PASS', observedAt: at },
    } };
  return {
    root, brokerEvidenceSha256: sha256(canonicalJson(delivery)), delivery, deliveryCode,
    relay: () => residentSelfPull({ root, repository: fixtureRepository, clock: () => now, deliveryRoot: null }).tick({ queueEmpty: true }),
    async heartbeat({ reads, denyBroker = false } = {}) {
      const open = fs.open;
      const probe = t.mock.method(fs, 'open', async (file, ...args) => {
        const relative = path.relative(root, file).split(path.sep).join('/');
        reads?.push(relative);
        if (denyBroker && relative.startsWith('broker/')) throw Object.assign(new Error('伴随无读取权限'), { code: 'EPERM' });
        return open(file, ...args);
      });
      try {
        const evidence = await readFleetDeliveryEvidence({ root, status, now });
        return heartbeatPayload({ nodeName: 'fixture-standby', scope: 'global', status, now,
          serviceRunning: true, protocolVersion: 2, delivery: evidence });
      } finally { probe.mock.restore(); }
    },
  };
}
