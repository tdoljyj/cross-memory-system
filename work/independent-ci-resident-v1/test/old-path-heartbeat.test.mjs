// PR-A (task 53326f79, plan S8 癸′-2 四.4): the heartbeat of the slimmed resident carries the same keys as today, with the
// duty fields as one named constant (STANDBY, not-held) until PR-C retires them on the server.
import test from 'node:test';
import assert from 'node:assert/strict';
import { StatusBoard } from '../src/status.mjs';
import { HEARTBEAT_INPUT_KEYS, heartbeatPayload } from '../src/companion-heartbeat.mjs';

const NOW = Date.parse('2026-12-06T07:00:34Z');

// The payload keys the server accepts today (ci_node_heartbeat_v1); a beat may use no other.
const FROZEN_KEYS = Object.freeze(['action', 'scope', 'state', 'mode', 'probe', 'halt', 'ci_source_manifest_sha256',
  'service_running', 'snapshot_age_seconds', 'node_name']);

test('PR-A heartbeat: the slimmed status reports STANDBY / not-held and the payload keeps its key set', async () => {
  assert.deepEqual([...HEARTBEAT_INPUT_KEYS].sort(), [...HEARTBEAT_INPUT_KEYS].slice().sort(), 'the server key list is frozen');
  const policy = { ciSourceManifestSha256: 'e'.repeat(64) };
  const board = new StatusBoard({ clock: () => NOW });
  // What a fresh service start leaves behind: the status.mjs board of the slimmed resident.
  const status = { writtenAt: NOW, changedAt: NOW, pid: 4321, ...board.content,
    versions: { windows: { ciSourceManifestSha256: policy.ciSourceManifestSha256 } } };
  status.executor = { state: 'IDLE', since: '2026-12-06T07:00:30.000Z', reason: null, companion: { firstBeatAfterServiceStartMs: null } };
  const payload = heartbeatPayload({ nodeName: 'fixture-node', scope: 'global', status, serviceRunning: true, now: NOW + 1000 });
  assert.deepEqual(Object.keys(payload).sort(), [...FROZEN_KEYS].sort(), JSON.stringify(payload));
  assert.equal(payload.state, 'NORMAL');
  assert.equal(payload.mode, 'STANDBY', 'the duty fields are one constant until PR-C');
  assert.equal(payload.probe, 'not-held');
  for (const key of Object.keys(payload)) assert.ok(!key.startsWith('train'), `no train key on the wire: ${key}`);
  // A snapshot without a node reports no mode at all: the constant must come from the status the board writes.
  assert.equal(board.content.node?.mode, 'STANDBY', 'status.mjs writes the duty mode itself');
  assert.equal(board.content.node?.probe?.result, 'not-held', 'status.mjs writes the probe result itself');
  assert.ok(Number.isSafeInteger(board.content.node?.probe?.at), 'status.mjs writes node.probe.at at start');
  assert.deepEqual(board.content.pending, [], 'pending is always empty');
  assert.equal(board.content.current, null, 'current is always null');
});
