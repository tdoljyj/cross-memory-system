// PR-A (task 53326f79, plan S8 癸′-2 四.2): a PR head waiting in inbox\ is no longer worked on by the node's resident.
// The service entry runs one pass against a throw-away root with a PR head trigger in inbox\: after it, no ledger entry
// exists, the companion is asked for no bundle or relay work, and nothing was published for a check.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { sha256 } from '../src/canonical.mjs';
import { main } from '../src/service-main.mjs';
import { fileURLToPath } from 'node:url';
import { rawPolicy, tempRoot, triggerBytes } from './helpers.mjs';

const skip = process.platform === 'win32' ? false : 'the service entry runs on Windows only: serviceEnv refuses a temp dir that is not a drive path (see resident-start-lock.test.mjs)';

async function walk(dir) {
  const out = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walk(file));
    else out.push(file);
  }
  return out;
}

// One pass of the service entry itself, in this process: no lock from an earlier boot, no Windows process query.
const runOnce = (root, pin) => main(['--root', root, '--policy-sha256', pin, '--once'], { readProcess: async () => null });

test('PR-A behaviour: a PR head in inbox\\ opens no ledger entry, asks the companion for no bundle and publishes no check', { skip }, async t => {
  const root = await tempRoot(t, 'whimwren-old-path-');
  const policy = Buffer.from(JSON.stringify(rawPolicy()));
  await fs.mkdir(path.join(root, 'config'), { recursive: true });
  await fs.writeFile(path.join(root, 'config', 'policy.json'), policy);
  await fs.mkdir(path.join(root, 'inbox'), { recursive: true });
  await fs.writeFile(path.join(root, 'inbox', 'trigger.json'), triggerBytes());
  const code = await runOnce(root, sha256(policy));
  assert.equal(code, 0, 'the service start was refused');

  // Nothing was claimed: no ledger entry, no queue row, no executed head.
  const entries = (await walk(path.join(root, 'state'))).filter(file => /[\\/](ledger|queue|executed-heads)/.test(file));
  assert.deepEqual(entries, [], `the old road wrote ${entries.join(', ')}`);

  // The companion was asked for nothing that builds, rebundles, relays or stages work.
  const asked = [];
  for (const file of await walk(path.join(root, 'mailbox'))) {
    const text = await fs.readFile(file, 'utf8').catch(() => '');
    for (const kind of ['build-bundle', 'rebuild-bundle', 'prepare-workspaces', 'relay-stage', 'check-refs', 'pr-head', 'archive-linux']) {
      if (text.includes(`"${kind}"`)) asked.push(`${kind} (${path.basename(file)})`);
    }
  }
  assert.deepEqual(asked, [], `the resident asked for ${asked.join(', ')}`);

  // And no check was published for any head (a receipt of the executor's publication path).
  const types = (await fs.readdir(path.join(root, 'state', 'receipts')).catch(() => []))
    .filter(name => /^\d+-/.test(name)).map(name => name.replace(/^\d+-/, '').replace(/\.json$/, ''));
  const publishing = types.filter(type => /stage-terminal|check-publish|admission|batch/.test(type));
  assert.deepEqual(publishing, [], `publication receipts: ${publishing.join(', ')}`);

  // And the code that could ask for any of it is gone from the resident source (the companion answered those kinds until PR-A).
  const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
  const senders = [];
  for (const name of await fs.readdir(src)) {
    const text = await fs.readFile(path.join(src, name), 'utf8').catch(() => '');
    for (const kind of ['build-bundle', 'rebuild-bundle', 'prepare-workspaces', 'relay-stage', 'check-refs', 'pr-head', 'archive-linux'])
      if (text.includes(`'${kind}'`) || text.includes(`"${kind}"`)) senders.push(`${name}: ${kind}`);
  }
  assert.deepEqual(senders, [], `the resident can still ask for ${senders.join(', ')}`);
});
