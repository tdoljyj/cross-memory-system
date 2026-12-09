// verify-resident.ps1 may only look for a state file something still writes. PR-A (34a8716a4) took the executed-heads store
// out of src/, but verify kept waiting 90 s for state\executed-heads\BACKFILL-COMPLETE.json, so every fresh install ended
// RESIDENT_VERIFICATION_FAILED (TURING reinstall, 2026-12-09). Removing a writer now fails here until verify stops looking.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// Files verify only requires to be absent: nothing has to write them for an install to pass.
const ABSENCE_ONLY = new Map([['HALT.json', 'verify requires it to be absent (not-halted)']]);

// The writers: the resident (src/) and the Windows hosts and install scripts (windows/), never verify itself or a test fixture.
const NOT_A_WRITER = /^(verify-resident\.ps1|test-.*|.*Tests\.cs|.*\.test\.mjs)$/;
function writerText(dir) {
  let text = '';
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) text += writerText(p);
    else if (/\.(mjs|cjs|js|ps1|cs)$/.test(entry.name) && !NOT_A_WRITER.test(entry.name)) text += fs.readFileSync(p, 'utf8') + '\n';
  }
  return text;
}

test('every state file verify-resident.ps1 looks for is named by something that writes it', () => {
  const verify = fs.readFileSync(path.join(root, 'windows', 'verify-resident.ps1'), 'utf8')
    .split(/\r?\n/).filter(line => !/^\s*#/.test(line)).join('\n');
  const leaves = new Set([...verify.matchAll(/'state\\([^']+)'/g)].map(m => m[1].split('\\').pop()));
  assert.ok(leaves.size > 0, 'the scan found no state paths in verify-resident.ps1');
  const writers = writerText(path.join(root, 'src')) + writerText(path.join(root, 'windows'));
  const unwritten = [...leaves].filter(leaf => !ABSENCE_ONLY.has(leaf) && !writers.includes(leaf));
  assert.deepEqual(unwritten, [], 'verify-resident.ps1 looks for state files nothing in src/ or windows/ writes');
});
