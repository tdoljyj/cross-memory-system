import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseMechanicalTrainConfig, planMechanical, mechanicalNotice, MECHANICAL_CONFIG }
  from '../src/independent-control-checks-v2/train-mechanical.mjs';

const root = new URL('../../../../', import.meta.url);
const config = mode => parseMechanicalTrainConfig(JSON.stringify({ schema: 1, mode, max_attempts_per_pr: 3 }));

test('the committed switch records only', () => {
  const committed = parseMechanicalTrainConfig(fs.readFileSync(new URL(MECHANICAL_CONFIG, root), 'utf8'));
  assert.deepEqual({ ...committed }, { mode: 'log', maxAttemptsPerPr: 3 });
});

test('a missing, broken or unknown switch is off', () => {
  for (const text of [undefined, '', '{', '{"schema":1,"mode":"yes","max_attempts_per_pr":3}',
    '{"schema":1,"mode":"on","max_attempts_per_pr":0}', '{"schema":1,"mode":"on","max_attempts_per_pr":99}'])
    assert.equal(parseMechanicalTrainConfig(text).mode, 'off');
});

test('log builds the candidate without acting on it; on acts', () => {
  assert.deepEqual(planMechanical({ config: config('log'), trigger: 'conflict', attempts: 0 }), { run: true, act: false, reason: 'conflict' });
  assert.equal(planMechanical({ config: config('on'), trigger: 'version_collision', attempts: 2 }).act, true);
  assert.equal(planMechanical({ config: config('off'), trigger: 'conflict', attempts: 0 }).run, false);
});

test('the limit per pull request stops the train, and an unknown count never runs', () => {
  assert.deepEqual(planMechanical({ config: config('on'), trigger: 'conflict', attempts: 3 }), { run: false, act: false, reason: 'attempt_limit' });
  assert.equal(planMechanical({ config: config('on'), trigger: 'conflict' }).reason, 'attempts_unknown');
});

test('the recorded line says what would have happened', () => {
  const line = mechanicalNotice({ pr: 2172, headSha: 'a'.repeat(40), previousSha: 'b'.repeat(40),
    outcome: { ok: true, files: ['x'], pluginVersion: '1.0.14' } });
  const value = JSON.parse(line.slice(line.indexOf('{')));
  assert.deepEqual([value.pr, value.would, value.version], [2172, 'auto', '1.0.14']);
});
