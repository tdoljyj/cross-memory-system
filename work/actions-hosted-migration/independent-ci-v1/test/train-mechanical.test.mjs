import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseMechanicalTrainConfig, planMechanical, mechanicalNotice, MECHANICAL_CONFIG,
  MECHANICAL_WORKFLOW, mechanicalCandidates, mechanicalDispatches, mechanicalRunName, mechanicalOnRunName }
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

const head = 'a'.repeat(40), main = 'b'.repeat(40), step = 'c'.repeat(40);
const cleanup = (over = {}) => ({ kind: 'cleanup', reason: 'FRONT_NEEDS_MAIN_MERGE', base: main, files: [], blocked: null,
  batch: { members: [{ pr: 2172, headSha: head }] }, ...over });

test('candidates: a conflict or a failed landing check of one member; a later member is built on the step before it', () => {
  assert.deepEqual(mechanicalCandidates([cleanup()]), [{ pr: 2172, head, main, previous: main, trigger: 'conflict' }]);
  assert.deepEqual(mechanicalCandidates([cleanup({ reason: 'TRAIN_LANDING_CHECK_FAILED' })]).map(c => c.trigger), ['version_collision']);
  assert.equal(mechanicalCandidates([cleanup()], new Map([[head, step]]))[0].previous, step);
});

test('candidates: protected files, other reasons, several members and missing commits stay with a person', () => {
  const two = { members: [{ pr: 1, headSha: head }, { pr: 2, headSha: step }] };
  for (const event of [cleanup({ files: ['.github/workflows/x.yml'] }), cleanup({ reason: 'OWNER_REVIEW_REQUIRED' }),
    cleanup({ batch: two }), cleanup({ base: null }), { kind: 'bisected' }])
    assert.deepEqual(mechanicalCandidates([event]), [], JSON.stringify(event));
});

test('dispatches: a run already named is not sent again, the limit counts runs, unreadable runs send nothing', () => {
  const candidates = mechanicalCandidates([cleanup()]);
  const run = titles => mechanicalDispatches({ config: config('log'), candidates, titles }).map(c => [c.run, c.reason]);
  assert.deepEqual(run([]), [[true, 'conflict']]);
  assert.deepEqual(run([mechanicalRunName(candidates[0])]), [[false, 'already_dispatched']]);
  assert.deepEqual(run([1, 2, 3].map(n => `train-mechanical #2172 ${n} conflict`)), [[false, 'attempt_limit']]);
  assert.deepEqual(run([1, 2, 3].map(n => `train-mechanical #2172 ${n} version_collision`)), [[true, 'conflict']]);
  assert.deepEqual(run(null), [[false, 'attempts_unknown']]);
});

test('the trial workflow runs pull request scripts with no secret and no write permission, and names its runs for the count', () => {
  const text = fs.readFileSync(new URL(`.github/workflows/${MECHANICAL_WORKFLOW}`, root), 'utf8');
  assert.doesNotMatch(text, /secrets\.|: write\b|^  pull_request(_target)?:/m);
  const trial = text.slice(text.search(/^  trial:$/m));   // the job that runs pull request scripts; the gate runs main only
  assert.match(trial, /persist-credentials: false/);
  assert.match(trial, /if: needs\.admission-gate\.outputs\.admitted == 'true' && \(github\.ref == 'refs\/heads\/main'\)/);
  // One expression, two shapes: with a tree input (mode 'on') and without (only recorded).
  const [, ...shapes] = /^run-name: "\$\{\{ inputs\.tree && format\('([^']*)', ([^)]*)\) \|\| format\('([^']*)', ([^)]*)\) \}\}"$/m.exec(text);
  const filled = (shape, args) => shape.replace(/\{(\d)\}/g, (_, i) => args.split(', ')[i].replace('inputs.', ''));
  const input = { pr: 'pr', head: 'head', previous: 'previous', tree: 'tree', trigger: 'trigger' };
  assert.equal(filled(shapes[0], shapes[1]), mechanicalOnRunName(input));
  assert.equal(filled(shapes[2], shapes[3]), mechanicalRunName(input));
  assert.equal(trial.match(/github\.token/g).length, 1, 'the token is in the fetch step only');
});
