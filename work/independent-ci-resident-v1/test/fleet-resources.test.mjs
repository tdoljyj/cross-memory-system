import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { RES } from './first-install-fixture.mjs';

const LIFECYCLE = path.join(RES, 'rollout', 'fleet', 'package-lifecycle.ps1');
const INSTALL = path.join(RES, 'windows', 'install-resident.ps1');

// Whimwren rename, round C: the fleet cleanup list is written in Whimwren names only (no brand is derived and no
// old-brand node is cleaned up); install-resident.ps1 still spells its names through NodeName, which is the identity.
function extractServices(text) {
  // Find $FleetResources = ... services = @('...', '...')
  const match = text.match(/\$FleetResources\s*=\s*\[ordered\]@\{[\s\S]*?services\s*=\s*@\(([\s\S]*?)\)/);
  if (!match || !match[1]) return null;
  // Extract all single-quoted strings
  const services = match[1].match(/'([^']+)'/g) || [];
  return services.map(s => s.slice(1, -1));
}

function extractInstalledServices(text) {
  // Extract service names from sc create calls via variable assignments
  const lines = text.split('\n');
  const vars = {};
  const services = new Set();

  // First pass: find variable assignments, the old literal form $ServiceName = 'WhimwrenCIResident' or B7-4b's
  // $ServiceName = NodeName 'WhimwrenCIResident' $Brand (the brand is read off the package root).
  for (const line of lines) {
    const m = line.match(/\$(\w+)\s*=\s*'([^']+)'/);
    if (m && m[2].startsWith('Whimwren')) {
      vars[m[1]] = m[2];
    }
    const branded = line.match(/\$(\w+)\s*=\s*NodeName\s+'([^']+)'\s+\$Brand\b/);
    if (branded && branded[2].startsWith('Whimwren')) {
      vars[branded[1]] = branded[2];
    }
  }

  // Second pass: find Invoke-Sc 'CREATE_FAILED' @('create', $Var, ...)
  for (const line of lines) {
    const m = line.match(/Invoke-Sc\s+'[^']+'\s+@\(\s*'create'\s*,\s*\$(\w+)/);
    if (m && vars[m[1]]) {
      services.add(vars[m[1]]);
    }
  }

  return services;
}

test('package-lifecycle.ps1 services list contains WhimwrenRunnerSlots and preserves order', () => {
  const text = fs.readFileSync(LIFECYCLE, 'utf8');
  const services = extractServices(text);

  assert.ok(services, 'Could not extract $FleetResources.services array');
  assert.ok(services.length > 0, 'services array is empty');

  // (a) must contain 'WhimwrenRunnerSlots'
  assert.ok(services.includes('WhimwrenRunnerSlots'), 'services list must include WhimwrenRunnerSlots');

  // (b) first item is still 'WhimwrenCIResident' (used by line 336, 2375)
  assert.equal(services[0], 'WhimwrenCIResident', 'first service must remain WhimwrenCIResident');
});

test('all services created by install-resident.ps1 are in the cleanup list', () => {
  const lifecycleText = fs.readFileSync(LIFECYCLE, 'utf8');
  const installText = fs.readFileSync(INSTALL, 'utf8');

  const cleanupServices = extractServices(lifecycleText);
  const installedServices = extractInstalledServices(installText);

  assert.ok(cleanupServices, 'Could not parse lifecycle cleanup services');
  assert.ok(installedServices.size > 0, 'Could not extract any installed services from install-resident.ps1');

  // Check that every service installed is in the cleanup list
  for (const svc of installedServices) {
    assert.ok(cleanupServices.includes(svc), `Service '${svc}' is installed but not in cleanup list`);
  }
});

test('the fleet resources name only Whimwren machine resources, written out (no brand derivation, no old-brand cleanup)', () => {
  const text = fs.readFileSync(LIFECYCLE, 'utf8');
  const block = text.match(/\$FleetResources\s*=\s*\[ordered\]@\{([\s\S]*?)\n\}/);
  assert.ok(block, 'Could not find the $FleetResources block');
  const field = name => (block[1].match(new RegExp(`^\\s*${name}\\s*=\\s*(.+)$`, 'm')) || [])[1];
  assert.equal(field('account'), "'whimwren-companion'");
  assert.equal(field('controller'), "'whimwren-control'");
  assert.equal(field('machineKeys'), "@('Whimwren-CI-Node-Identity-v1', 'Whimwren-CI-Node-Encryption-v1')");
  assert.equal(field('distribution'), "'WhimwrenResident-Linux'");
  assert.equal(field('distributionDirectories'), "@('wsl\\WhimwrenResident-Linux', 'wsl-first-install\\WhimwrenResident-Linux')");
  assert.equal(field('taskPath'), "'\\Whimwren\\'");
  assert.doesNotMatch(block[1], /NodeName|FleetBrand|clued|kooyumi|kooyomi|beamingface/i);
  assert.doesNotMatch(text, /\$FleetBrand\b/);
});
