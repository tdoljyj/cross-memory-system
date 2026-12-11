// Framework revision 27 (Owner 12-10): node alerts ride the heartbeat to the cloud's web push; the node toast channel (queue, toast
// script) is gone (task d324c74e). The alert writers stay: they are the heartbeat's alert sources. notifier-main.mjs stays as an
// empty shell because the frozen upgrade channel still registers the notifier task (checked in companion-alerts-heartbeat.test).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RESIDENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const exists = async f => { try { await fs.access(path.join(RESIDENT, f)); return true; } catch { return false; } };
async function files(dir) {
  const out = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...await files(p)); else out.push(p);
  }
  return out;
}

test('MUST-RED: the toast channel files are gone', async () => {
  const left = [];
  for (const f of ['src/notify-queue.mjs', 'src/toast.mjs']) if (await exists(f)) left.push(f);
  assert.deepEqual(left, []);
});

test('MUST-RED: nothing the package ships queues or shows a Windows notification', async () => {
  const hits = [];
  for (const top of ['src', 'tools', 'windows']) {
    for (const f of await files(path.join(RESIDENT, top))) {
      (await fs.readFile(f, 'utf8')).split(/\r?\n/).forEach((line, i) => {
        if (/notify-queue|toastArgv|ToastNotificationManager/.test(line)) hits.push(`${path.relative(RESIDENT, f)}:${i + 1}`);
      });
    }
  }
  assert.deepEqual(hits, []);
});

test('MUST-RED: the executor-side retention watch has no notification port', async () => {
  assert.doesNotMatch(await fs.readFile(path.join(RESIDENT, 'src', 'retention.mjs'), 'utf8'), /this\.notify\b/);
});

test('the heartbeat alert sources stay (revision 27: they are not "writers that only notify")', async () => {
  const gone = [];
  for (const f of ['src/pool-alert.mjs', 'src/fleet-lag-alert.mjs', 'src/retention-notify.mjs', 'windows/read-pool-tags.ps1']) if (!(await exists(f))) gone.push(f);
  assert.deepEqual(gone, []);
});
