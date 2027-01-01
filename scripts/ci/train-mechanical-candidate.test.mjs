// The candidate tree the merge train builds for a number collision (ComponentVersioning v0.5 §2), on a small repository.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCandidate, verifyCandidate, needsNumber, compareVersions } from './train-mechanical-candidate.mjs';
import { mechanicalGit } from './whimwren-train-hosted.mjs';
import { createMechanicalOn, MECHANICAL_JOB, MECHANICAL_RUN_TIMEOUT_MS, transientError }
  from '../../work/actions-hosted-migration/independent-ci-v1/src/independent-control-checks-v2/train-mechanical-on.mjs';
import { decodeCandidateLog, encodeCandidateLog, mechanicalOnRunName } from '../../work/actions-hosted-migration/independent-ci-v1/src/independent-control-checks-v2/train-mechanical.mjs';

const MANIFEST = 'config/whimwren-components.json';
const PLUGIN_JSON = 'plugin/.claude-plugin/plugin.json';
const REAL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// Stands in for build_claude_code_plugin.py --release: take the next number when main already has ours.
const RELEASE = `import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
const read = f => fs.readFileSync(f, 'utf8');
if (read('plugin/body.txt').includes('BREAK')) process.exit(1);
const data = JSON.parse(read('${MANIFEST}')), plugin = data.components[0];
const main = JSON.parse(execFileSync('git', ['show', 'origin/main:${MANIFEST}'], { encoding: 'utf8' })).components[0];
const changed = execFileSync('git', ['diff', '--name-only', 'origin/main', '--', 'plugin'], { encoding: 'utf8' }).trim();
const n = v => Number(v.split('.')[2]);
if (changed && n(plugin.version) <= n(main.version)) {
  const next = '1.0.' + (n(main.version) + 1);
  fs.writeFileSync('${MANIFEST}', read('${MANIFEST}').replace('"version": "' + plugin.version + '"', '"version": "' + next + '"'));
  fs.writeFileSync('${PLUGIN_JSON}', read('${PLUGIN_JSON}').replace(plugin.version, next));
  plugin.version = next;
}
fs.writeFileSync('gen/versions.txt', plugin.version + ' ' + fs.readdirSync('plugin').sort().join(',') + '\\n');
`;

const manifest = (plugin, tool) => `${JSON.stringify({ components: [
  { id: 'plugin.claude-code', version: plugin, root: 'plugin', files: ['**/*'],
    main_release_command: 'git fetch origin main && git merge origin/main && node scripts/release.mjs',
    version_marker: { file: '.claude-plugin/plugin.json', pattern: '  "version": "{version}",' } },
  { id: 'tool', version: tool, root: 'tool', files: ['**/*'] }] }, null, 2)}\n`;
const pluginJson = v => `{\n  "name": "p",\n  "version": "${v}",\n  "end": true\n}\n`;

function repository(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'train-mech-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=t', '-c', 'user.email=t@invalid', ...args],
    { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = files => {
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), content);
    }
  };
  const commit = (from, files) => {
    git('checkout', '-q', '-f', '--detach', from);
    write(files);
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', 'c');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  write({
    'config/whimwren-mechanical-files.json': JSON.stringify({ schema: 1, repository: 'o/r',
      context_keys: ['project:0597aa60-9b98-4da6-a4ab-63d7705b632f'], mechanical_paths: ['gen/**'], marker_paths: [MANIFEST, PLUGIN_JSON] }),
    'config/merge-admission-policy.json': fs.readFileSync(path.join(REAL, 'config/merge-admission-policy.json'), 'utf8'),
    [MANIFEST]: manifest('1.0.1', '2.0.0'), [PLUGIN_JSON]: pluginJson('1.0.1'), 'scripts/release.mjs': RELEASE,
    'plugin/body.txt': 'base\n', 'tool/a.txt': 'base\n', 'gen/versions.txt': '1.0.1\n', 'src/code.txt': 'base\n',
  });
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  // A pull request that changes one plugin file and publishes it as `version`.
  const pr = (name, version, extra = {}) => commit(base, { [`plugin/${name}.txt`]: `${name}\n`, [MANIFEST]: manifest(version, '2.0.0'),
    [PLUGIN_JSON]: pluginJson(version), 'gen/versions.txt': `${version} ${name}\n`, ...extra });
  const step = (previous, head, result) => git('commit-tree', result.tree, '-p', previous, '-p', head, '-m', 'step');
  const show = (tree, file) => git('show', `${tree}:${file}`);
  return { root, git, commit, base, pr, step, show };
}

const node = 'python3';
function process_(repo, previous, head) {
  const built = buildCandidate(repo.root, { previous, head, python: node });
  return built.ok ? verifyCandidate(repo.root, { previous, head, entries: built.entries }) : built;
}

test('same number and a generated-file conflict: the second pull request takes the next number', t => {
  const repo = repository(t);
  const main = repo.pr('one', '1.0.2'), head = repo.pr('two', '1.0.2');
  const result = process_(repo, main, head);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.pluginVersion, '1.0.3');
  assert.match(repo.show(result.tree, PLUGIN_JSON), /"version": "1\.0\.3"/);
  assert.equal(repo.show(result.tree, 'plugin/one.txt'), 'one');
  assert.equal(repo.show(result.tree, 'plugin/two.txt'), 'two');
});

test('two pull requests of one batch take numbers in queue order', t => {
  const repo = repository(t);
  const main = repo.pr('one', '1.0.2'), second = repo.pr('two', '1.0.2'), third = repo.pr('three', '1.0.2');
  const first = process_(repo, main, second);
  const next = process_(repo, repo.step(main, second, first), third);
  assert.deepEqual([first.pluginVersion, next.pluginVersion], ['1.0.3', '1.0.4']);
});

test('same number without a git conflict is noticed and renumbered', t => {
  const repo = repository(t);
  const same = { 'gen/versions.txt': '1.0.1\n' };
  const main = repo.pr('one', '1.0.2', same), head = repo.pr('two', '1.0.2', same);
  assert.equal(needsNumber(repo.root, { previous: main, head }), true);
  assert.equal(needsNumber(repo.root, { previous: repo.base, head }), false);
  assert.equal(process_(repo, main, head).pluginVersion, '1.0.3');
});

test('a real code conflict anywhere returns the whole pull request', t => {
  const repo = repository(t);
  const main = repo.pr('one', '1.0.2', { 'src/code.txt': 'main\n' }), head = repo.pr('two', '1.0.2', { 'src/code.txt': 'mine\n' });
  assert.deepEqual(process_(repo, main, head), { ok: false, previous: main, head, reason: 'code_conflict', files: ['src/code.txt'] });
});

test('a hand-written line of a marker file that both changed is a code conflict', t => {
  const repo = repository(t);
  const text = (version, name) => pluginJson(version).replace('"name": "p"', `"name": "${name}"`);
  const main = repo.pr('one', '1.0.2', { [PLUGIN_JSON]: text('1.0.2', 'x') });
  const head = repo.pr('two', '1.0.2', { [PLUGIN_JSON]: text('1.0.2', 'y') });
  const result = process_(repo, main, head);
  assert.equal(result.reason, 'code_conflict');
  assert.deepEqual(result.files, [PLUGIN_JSON]);
});

test('a failing release command returns the pull request', t => {
  const repo = repository(t);
  const main = repo.pr('one', '1.0.2'), head = repo.pr('two', '1.0.2', { 'plugin/body.txt': 'BREAK\n' });
  assert.equal(process_(repo, main, head).reason, 'release_command_failed');
});

test('the result of the candidate job is only data: anything outside the lists is refused', t => {
  const repo = repository(t);
  const main = repo.pr('one', '1.0.2'), head = repo.pr('two', '1.0.2', { '.github/workflows/w.yml': 'on: push\n' });
  const built = buildCandidate(repo.root, { previous: main, head, python: node });
  assert.equal(built.ok, true, JSON.stringify(built));
  const verdict = (file, content) => verifyCandidate(repo.root, { previous: main, head, entries: [
    ...built.entries.filter(e => e.path !== file),
    { path: file, mode: '100644', content_base64: Buffer.from(content).toString('base64') }] });
  assert.equal(verdict('src/code.txt', 'injected\n').reason, 'outside_lists');
  assert.equal(verdict(PLUGIN_JSON, pluginJson('1.0.3').replace('"end": true', '"end": false')).reason, 'outside_lists');
  assert.equal(verdict(PLUGIN_JSON, pluginJson('0.0.1')).reason, 'version_marker_mismatch');
  assert.equal(verdict(MANIFEST, manifest('999.0.0', '2.0.0')).reason, 'version_invalid');
  assert.equal(verdict(MANIFEST, manifest('1.0.3', '2.0.7')).reason, 'version_invalid');
  assert.equal(verdict('gen/.gitattributes', '* filter=x\n').reason, 'protected_file_differs');
  assert.equal(verdict('gen/Versions.txt', 'x').reason, 'result_invalid');
  assert.equal(verdict('gen\\x', 'x').reason, 'result_invalid');
  assert.equal(verdict('.github/workflows/w.yml', 'on: pull_request\n').reason, 'outside_lists');
  assert.equal(verdict(MANIFEST, manifest('1.0.3', '1.9.0')).reason, 'version_lowered');
  const entry = (file, content) => ({ path: file, mode: '100644', content_base64: Buffer.from(content).toString('base64') });
  assert.equal(verifyCandidate(repo.root, { previous: main, head, entries: [
    ...built.entries.filter(e => e.path !== MANIFEST && e.path !== PLUGIN_JSON),
    entry(MANIFEST, manifest('1.0.2', '2.0.0')), entry(PLUGIN_JSON, pluginJson('1.0.2'))] }).reason, 'version_not_raised');
  assert.equal(verdict('../x', 'x').reason, 'result_invalid');
  assert.equal(verdict('gen/.git/config', 'x').reason, 'result_invalid');
});

test('a protected generated file must keep the bytes of the granted head', t => {
  const repo = repository(t);
  const generated = 'scripts/ci/pins.json';
  const listed = repo.commit(repo.base, { [generated]: '{}\n', 'config/whimwren-mechanical-files.json':
    repo.show(repo.base, 'config/whimwren-mechanical-files.json').replace('"gen/**"', `"gen/**","${generated}"`) });
  const main = repo.commit(listed, { [MANIFEST]: manifest('1.0.2', '2.0.0') });
  const head = repo.commit(listed, { [generated]: '{"a":1}\n' });
  const entries = [{ path: generated, mode: '100644', content_base64: Buffer.from('{"a":2}\n').toString('base64') },
    { path: MANIFEST, mode: '100644', content_base64: Buffer.from(manifest('1.0.2', '2.0.0')).toString('base64') }];
  const result = verifyCandidate(repo.root, { previous: main, head, entries });
  assert.equal(result.reason, 'protected_file_differs');
  assert.deepEqual(result.files, [generated]);
});

test('another component raised to the same number goes back to its author', t => {
  const repo = repository(t);
  const main = repo.commit(repo.base, { [MANIFEST]: manifest('1.0.1', '2.0.1'), 'tool/a.txt': 'main\n', 'gen/versions.txt': 'a\n' });
  const head = repo.commit(repo.base, { [MANIFEST]: manifest('1.0.1', '2.0.2'), 'tool/b.txt': 'mine\n', 'gen/versions.txt': 'b\n' });
  assert.equal(process_(repo, main, head).reason, 'component_version_collision');
});

test('a pull request that changes the release scripts is not built', t => {
  const repo = repository(t);
  const main = repo.pr('one', '1.0.2');
  for (const file of ['scripts/release.mjs', 'scripts/helper.mjs']) {
    const head = repo.pr('two', '1.0.2', { [file]: `${RELEASE}// changed\n` });
    const result = process_(repo, main, head);
    assert.deepEqual([result.reason, result.files], ['release_chain_changed', [file]]);
  }
});

test('a compiled file beside the release scripts, and a release script an earlier member changed, are not run', t => {
  const repo = repository(t);
  const main = repo.pr('one', '1.0.2');
  const compiled = 'scripts/__pycache__/x.cpython-312.pyc';
  const head = repo.pr('two', '1.0.2', { [compiled]: 'x' });
  assert.deepEqual(process_(repo, main, head).files, [compiled]);
  const earlier = repo.pr('three', '1.0.2', { 'scripts/helper.mjs': 'export {};\n' });
  const result = buildCandidate(repo.root, { previous: earlier, head: repo.pr('four', '1.0.2'), main: repo.base, python: node });
  assert.deepEqual([result.reason, result.files], ['release_chain_changed', ['scripts/helper.mjs']]);
});

test('a protected file the pull request did not change cannot be written by the run', t => {
  const repo = repository(t);
  const main = repo.pr('one', '1.0.2'), head = repo.pr('two', '1.0.2');
  const built = buildCandidate(repo.root, { previous: main, head, python: node });
  const widened = repo.commit(main, { 'config/whimwren-mechanical-files.json':
    repo.show(main, 'config/whimwren-mechanical-files.json').replace('"gen/**"', '"gen/**","scripts/ci/pins.json"') });
  const result = verifyCandidate(repo.root, { previous: widened, head, entries: [...built.entries,
    { path: 'scripts/ci/pins.json', mode: '100644', content_base64: Buffer.from('{}').toString('base64') }] });
  assert.deepEqual([result.reason, result.files], ['protected_file_differs', ['scripts/ci/pins.json']]);
});

test('both sides raising another component to one number goes back to the author', t => {
  const repo = repository(t);
  const main = repo.commit(repo.base, { [MANIFEST]: manifest('1.0.1', '2.0.1'), 'tool/a.txt': 'main\n', 'gen/versions.txt': 'a\n' });
  const head = repo.commit(repo.base, { [MANIFEST]: manifest('1.0.1', '2.0.1'), 'tool/b.txt': 'mine\n', 'gen/versions.txt': 'b\n' });
  assert.equal(process_(repo, main, head).reason, 'component_version_collision');
});

test('a bad input refuses the pull request instead of throwing', t => {
  const repo = repository(t);
  const head = repo.pr('two', '1.0.1-rc');
  const gone = 'f'.repeat(40);
  assert.equal(verifyCandidate(repo.root, { previous: gone, head, entries: [] }).reason, 'internal_error');
  assert.equal(needsNumber(repo.root, { previous: repo.pr('one', '1.0.2'), head }), false);
});

test('a plugin copy that is not its source is refused', t => {
  const repo = repository(t);
  const copy = 'plugin/hooks/h.py';
  const listed = repo.commit(repo.base, { [copy]: 'a\n', 'scripts/hooks/h.py': 'a\n', 'config/whimwren-mechanical-files.json':
    repo.show(repo.base, 'config/whimwren-mechanical-files.json').replace('"gen/**"', `"gen/**","${copy}"`) });
  const main = repo.commit(listed, {}), head = repo.commit(listed, { 'plugin/two.txt': 'two\n' });
  const entry = (file, content) => ({ path: file, mode: '100644', content_base64: Buffer.from(content).toString('base64') });
  const result = verifyCandidate(repo.root, { previous: main, head, entries: [entry('plugin/two.txt', 'two\n'),
    entry(copy, 'other\n'), entry(MANIFEST, manifest('1.0.2', '2.0.0')), entry(PLUGIN_JSON, pluginJson('1.0.2'))] });
  assert.deepEqual([result.reason, result.files], ['copy_differs', [copy]]);
});

test('a failed landing check that is no number collision is not built', t => {
  const repo = repository(t);
  const main = repo.pr('one', '1.0.2'), head = repo.commit(main, { 'src/code.txt': 'mine\n' });
  const result = buildCandidate(repo.root, { previous: main, head, python: node, trigger: 'version_collision' });
  assert.deepEqual([result.ok, result.reason], [false, 'not_a_collision']);
});

test('a symlink or submodule entry the pull request brings is refused before anything is checked out', t => {
  const repo = repository(t);
  const main = repo.pr('one', '1.0.2');
  const outside = path.join(repo.root, '..', `${path.basename(repo.root)}-escaped`);
  t.after(() => fs.rmSync(outside, { force: true }));
  for (const [mode, file] of [['120000', 'gen/versions.txt'], ['160000', 'plugin/sub']]) {
    repo.git('checkout', '-q', '-f', '--detach', repo.pr('two', '1.0.2'));
    const oid = mode === '160000' ? repo.base
      : execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo.root, input: outside, encoding: 'utf8' }).trim();
    repo.git('update-index', '--add', '--cacheinfo', `${mode},${oid},${file}`);
    repo.git('commit', '-q', '-m', 'link');
    const head = repo.git('rev-parse', 'HEAD');
    const built = buildCandidate(repo.root, { previous: main, head, python: node });
    assert.deepEqual([built.reason, built.files], ['link_in_tree', [file]]);
    assert.equal(verifyCandidate(repo.root, { previous: main, head, entries: [] }).reason, 'link_in_tree');
  }
  assert.equal(fs.existsSync(outside), false);
});

test('versions compare by number', () => {
  assert.equal(compareVersions('1.0.10', '1.0.9'), 1);
  assert.equal(compareVersions('80', '80.0'), 0);
});

test('the command line refuses to run without --main', () => {
  const script = path.join(REAL, 'scripts/ci/train-mechanical-candidate.mjs');
  for (const mode of ['build', 'verify'])
    assert.throws(() => execFileSync(process.execPath, [script, mode, '--previous', 'a'.repeat(40), '--head', 'b'.repeat(40)],
      { stdio: 'pipe' }), error => error.status === 2);
});

// Mode 'on' (train-mechanical-on.mjs) over a real repository: the train's git adapter, the real build as the dispatched run,
// and stand-ins for the Actions API and the landing port.
const ON = Object.freeze({ mode: 'on', maxAttemptsPerPr: 3 });
const NOW = Date.parse('2027-01-01T00:00:00Z');
const ON_MAIN = repo => ({ event: 'workflow_dispatch', head_branch: 'main', head_sha: repo.base });

function onTrain(repo, { config = ON, tamper = out => out } = {}) {
  repo.git('remote', 'add', 'origin', repo.root);
  repo.git('config', 'uploadpack.allowAnySHA1InWant', 'true');
  repo.git('branch', '-f', 'main', repo.base);
  const runs = [], dispatches = [], commits = [], lines = [], outputs = new Map();
  let now = NOW;
  const actions = {
    async getJson(route) {
      const jobs = /\/actions\/runs\/(\d+)\/jobs/.exec(route);
      if (jobs) return { jobs: [{ id: 1, name: 'admission-gate' }, { id: Number(jobs[1]) * 10, name: MECHANICAL_JOB }] };
      return { workflow_runs: [...runs] };
    },
    async post(route, { inputs }) {
      dispatches.push(inputs);
      runs.unshift({ id: runs.length + 1, ...ON_MAIN(repo), status: 'queued', created_at: new Date(now).toISOString(),
        display_title: mechanicalOnRunName({ pr: Number(inputs.pr), head: inputs.head, tree: inputs.tree, trigger: inputs.trigger }) });
      return { status: 204 };
    },
    // The job log as GitHub serves it: every line behind a timestamp, the release command's own output before the candidate.
    async download(route) {
      const text = outputs.get(Number(/jobs\/(\d+)\/logs/.exec(route)[1]) / 10);
      return Buffer.from(['release output', ...encodeCandidateLog(text).trimEnd().split('\n'), 'done']
        .map(line => `2027-01-01T00:00:00.0000000Z ${line}`).join('\r\n'));
    },
  };
  const landing = {
    // As GitHub's trees API: base tree plus entries must arrive at the verified tree.
    async commitBatchStep({ tipOid, previous, head, baseTree, tree, files, message }) {
      const index = path.join(repo.root, '.git', 'step-index');
      const plumb = (args, input) => execFileSync('git', args, { cwd: repo.root, input, env: { ...process.env, GIT_INDEX_FILE: index } }).toString().trim();
      plumb(['read-tree', baseTree]);
      for (const f of files) if (f.content !== undefined) assert.equal(plumb(['hash-object', '-w', '--no-filters', '--stdin'], f.content), f.oid);
      plumb(['update-index', '-z', '--index-info'], files.map(f => f.deleted ? `0 ${'0'.repeat(40)}\t${f.path}\0` : `${f.mode} ${f.oid}\t${f.path}\0`).join(''));
      assert.equal(plumb(['write-tree']), tree);
      fs.rmSync(index, { force: true });
      const sha = repo.git('commit-tree', tree, '-p', previous, '-p', head, '-m', message);
      commits.push({ tipOid, previous, head, tree, sha });
      return sha;
    },
  };
  const port = createMechanicalOn({ config, git: mechanicalGit(repo.root, 'unused'), actions,
    landing, log: line => lines.push(line), clock: () => now, pause: async ms => { now += ms; } });
  return {
    port, runs, dispatches, commits, lines, actions, landing,
    wait(ms) { now += ms; },
    // The dispatched workflow: build from the inputs alone, then upload.
    finish(conclusion = 'success') {
      const inputs = dispatches.at(-1), run = runs[0];
      if (conclusion === 'success') outputs.set(run.id, JSON.stringify(tamper(buildCandidate(repo.root,
        { previous: inputs.previous, head: inputs.head, main: inputs.main, trigger: inputs.trigger, python: node }))));
      Object.assign(run, { status: 'completed', conclusion });
    },
  };
}
const stepInput = (repo, { pr = 7, head, previous, main = repo.base, trigger = 'conflict' }) => ({ batchId: 'b'.repeat(64), generation: 1,
  main, member: { pr, headSha: head }, previous, tip: previous, trigger });
// One step to its end: dispatch, the run, and the beat that reads it.
async function settle(train, input) {
  let out = await train.port.step(input);
  if (out.state === 'pending') { train.finish(); out = await train.port.step(input); }
  return out;
}

test('on: only mode on composes a port', () => {
  for (const mode of ['off', 'log']) assert.equal(createMechanicalOn({ config: { mode, maxAttemptsPerPr: 3 } }), null);
  assert.equal(createMechanicalOn({ config: null }), null);
});

test('on: the #2172 shape — only one generated file conflicts and both sides published 1.0.13; the second takes 1.0.14', async t => {
  const repo = repository(t);
  const main = repo.pr('one', '1.0.13'), head = repo.pr('two', '1.0.13');
  const train = onTrain(repo);
  assert.equal(await train.port.admits({ member: { pr: 7, headSha: head }, mainSha: main }), true);
  const input = stepInput(repo, { head, previous: main, main });
  assert.deepEqual(await train.port.step(input), { state: 'pending' });
  const out = await settle(train, input);
  assert.equal(out.state, 'ready', train.lines.join('\n'));
  assert.equal(train.dispatches.length, 1);
  assert.deepEqual(repo.git('rev-list', '--parents', '-n', '1', out.sha).split(' ').slice(1), [main, head]);
  assert.match(repo.show(out.sha, PLUGIN_JSON), /"version": "1\.0\.14"/);
  assert.equal(repo.show(out.sha, 'gen/versions.txt'), '1.0.14 .claude-plugin,body.txt,one.txt,two.txt');
  // The committed tree is the verified one.
  assert.equal(repo.git('rev-parse', `${out.sha}^{tree}`), train.commits[0].tree);
});

test('on: two pull requests of one batch take numbers in queue order, also without a git conflict', async t => {
  const repo = repository(t);
  const first = repo.pr('one', '1.0.2'), second = repo.pr('two', '1.0.2');
  const quiet = { 'gen/versions.txt': '1.0.1\n' };
  const third = repo.pr('three', '1.0.2', quiet);
  const train = onTrain(repo);
  const one = await settle(train, stepInput(repo, { pr: 7, head: second, previous: first }));
  assert.equal(one.state, 'ready', train.lines.join('\n'));
  assert.equal(await train.port.collides({ previous: first, head: repo.pr('four', '1.0.9') }), false);
  const two = await settle(train, stepInput(repo, { pr: 8, head: third, previous: one.sha, trigger: 'conflict' }));
  assert.equal(two.state, 'ready', train.lines.join('\n'));
  assert.deepEqual([one, two].map(o => JSON.parse(repo.show(o.sha, PLUGIN_JSON)).version), ['1.0.3', '1.0.4']);
});

test('on: the same number with no conflict is noticed and renumbered', async t => {
  const repo = repository(t);
  const same = { 'gen/versions.txt': '1.0.1\n' };
  const main = repo.pr('one', '1.0.2', same), head = repo.pr('two', '1.0.2', same);
  const train = onTrain(repo);
  assert.equal(await train.port.collides({ previous: main, head }), true);
  const out = await settle(train, stepInput(repo, { head, previous: main, main, trigger: 'version_collision' }));
  assert.equal(out.state, 'ready', train.lines.join('\n'));
  assert.equal(JSON.parse(repo.show(out.sha, PLUGIN_JSON)).version, '1.0.3');
});

test('on: a real code conflict among generated ones is refused before anything is dispatched', async t => {
  const repo = repository(t);
  const main = repo.pr('one', '1.0.2', { 'src/code.txt': 'main\n' }), head = repo.pr('two', '1.0.2', { 'src/code.txt': 'mine\n' });
  const train = onTrain(repo);
  assert.equal(await train.port.admits({ member: { pr: 7, headSha: head }, mainSha: main }), false);
  assert.deepEqual(await train.port.step(stepInput(repo, { head, previous: main, main })), { state: 'refused', reason: 'code_conflict' });
  assert.deepEqual([train.dispatches.length, train.commits.length], [0, 0]);
});

test('on: a failing release command or a run that hangs returns the pull request', async t => {
  const repo = repository(t);
  const main = repo.pr('one', '1.0.2'), head = repo.pr('two', '1.0.2', { 'plugin/body.txt': 'BREAK\n' });
  const train = onTrain(repo), input = stepInput(repo, { head, previous: main, main });
  assert.deepEqual(await settle(train, input), { state: 'refused', reason: 'release_command_failed' });
  Object.assign(train.runs[0], { status: 'in_progress', conclusion: null });
  assert.deepEqual(await train.port.step(input), { state: 'pending' });
  train.wait(MECHANICAL_RUN_TIMEOUT_MS + 1);
  assert.deepEqual(await train.port.step(input), { state: 'refused', reason: 'run_timeout' });
  assert.deepEqual([train.dispatches.length, train.commits.length], [1, 0]);
});

test('on: a run that fails without a result is dispatched again, up to the limit', async t => {
  const repo = repository(t);
  const main = repo.pr('one', '1.0.2'), head = repo.pr('two', '1.0.2');
  const first = onTrain(repo), input = stepInput(repo, { head, previous: main, main });
  await first.port.step(input);
  for (let n = 1; n < 3; n++) {
    first.finish('failure');
    const next = onTrain({ ...repo, git: () => '' });
    next.runs.push(...first.runs);
    assert.deepEqual(await next.port.step(input), { state: 'pending' });
    assert.equal(next.dispatches.length, 1);
    first.runs.splice(0, first.runs.length, ...next.runs);
  }
  first.runs[0].status = 'completed'; first.runs[0].conclusion = 'failure';
  const last = onTrain({ ...repo, git: () => '' });
  last.runs.push(...first.runs.map((r, i) => ({ ...r, id: i + 1 })));
  assert.deepEqual(await last.port.step(input), { state: 'refused', reason: 'attempt_limit' });
});

test('on: network, 429 and 5xx answers leave the pull request in the batch; the next tick finishes it', async t => {
  const http = status => Object.assign(new Error(`actions_github_${status}`), { status });
  for (const error of [http(502), http(429), new TypeError('fetch failed'), Object.assign(new Error('x'), { name: 'TimeoutError' }),
    Object.assign(new Error('x'), { cause: { code: 'ECONNRESET' } }), Object.assign(new Error('x'), { status: 403, rateLimited: true })])
    assert.equal(transientError(error), true, error.message);
  for (const error of [http(404), http(403), new Error('mechanical_result_missing')]) assert.equal(transientError(error), false);
  const repo = repository(t);
  const main = repo.pr('one', '1.0.2'), head = repo.pr('two', '1.0.2');
  const train = onTrain(repo), input = stepInput(repo, { head, previous: main, main });
  const { getJson, post, download } = train.actions, { commitBatchStep } = train.landing;
  train.actions.getJson = async () => { throw http(502); };
  assert.equal((await train.port.step(input)).state, 'pending');
  train.actions.getJson = getJson;
  train.actions.post = async () => ({ status: 503 });
  assert.equal((await train.port.step(input)).state, 'pending');
  assert.equal((await train.port.step(input)).state, 'pending', 'an unanswered dispatch is not sent twice by this tick');
  train.actions.post = post;
  const tick = onTrain({ ...repo, git: () => '' });
  await tick.port.step(input);
  tick.finish();
  tick.actions.download = async () => { throw http(500); };
  assert.equal((await tick.port.step(input)).state, 'pending');
  tick.actions.download = download.bind(null);
  tick.actions.download = async () => Buffer.from(encodeCandidateLog(JSON.stringify(buildCandidate(repo.root,
    { previous: main, head, main, trigger: 'conflict', python: node }))));
  tick.landing.commitBatchStep = async () => { throw Object.assign(new Error('LANDING_STEP_UNCONFIRMED:trees'), { transient: true }); };
  assert.equal((await tick.port.step(input)).state, 'pending');
  tick.landing.commitBatchStep = commitBatchStep;
  assert.equal((await tick.port.step(input)).state, 'ready');
});

test('on: a fetch that fails is not a refusal of the pull request', async t => {
  const repo = repository(t);
  const head = repo.pr('two', '1.0.2'), gone = 'f'.repeat(40);
  const train = onTrain(repo);
  // No run is dispatched for a member that cannot be checked, so it is returned after a few reads, not skipped for good.
  assert.equal(await train.port.admits({ member: { pr: 7, headSha: head }, mainSha: gone, boarding: true }), false);
  assert.equal(train.lines.filter(line => line.includes('"unread"')).length, 2);
  assert.equal(train.lines.filter(line => line.includes('"refused"')).length, 1);
  assert.equal(await train.port.collides({ previous: gone, head }), 'unknown');
  assert.equal((await train.port.step(stepInput(repo, { head, previous: gone, main: gone }))).state, 'pending');
  assert.equal(train.dispatches.length, 0);
  await train.port.prepare();
});

test('on: an admission that fails once is read again, and a slow one is not', async t => {
  const repo = repository(t);
  const main = repo.pr('one', '1.0.2'), head = repo.pr('two', '1.0.2');
  const train = onTrain(repo);
  const git = mechanicalGit(repo.root, 'unused');
  let fail = 1, slow = 0, reads = 0;
  const port = createMechanicalOn({ config: ON, actions: train.actions, landing: train.landing, clock: () => reads * slow,
    pause: async () => {}, git: { ...git, async fetch(shas) {
      reads++;
      if (fail-- > 0) throw Object.assign(new Error('fetch'), { transient: true });
      return git.fetch(shas);
    } } });
  assert.equal(await port.admits({ member: { pr: 7, headSha: head }, mainSha: main, boarding: true }), true);
  assert.equal(reads, 2);
  fail = 9; reads = 0; slow = 120_000;
  assert.equal(await port.admits({ member: { pr: 7, headSha: head }, mainSha: main, boarding: true }), false);
  assert.equal(reads, 1);
  // Already in a batch: one read, and the member waits.
  fail = 9; reads = 0; slow = 0;
  assert.equal(await port.admits({ member: { pr: 7, headSha: head }, mainSha: main }), 'unknown');
  assert.equal(reads, 1);
});

test('on: the candidate in a job log — the last complete set wins, a cut log has none', () => {
  const big = JSON.stringify({ entries: randomBytes(20000).toString('base64') });
  const lines = encodeCandidateLog(big).trimEnd().split('\n');
  assert.ok(lines.length > 1);
  assert.equal(decodeCandidateLog([...encodeCandidateLog('forged').split('\n'), ...lines].join('\n')), big);
  assert.equal(decodeCandidateLog(lines.slice(1).join('\n')), null);
  assert.equal(decodeCandidateLog(lines.slice(0, -1).join('\n')), null);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'train-mech-emit-')), 'candidate.json');
  fs.writeFileSync(file, big);
  const script = path.join(REAL, 'scripts/ci/train-mechanical-candidate.mjs');
  assert.equal(decodeCandidateLog(execFileSync(process.execPath, [script, 'emit', '--candidate', file]).toString()), big);
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
});

test('on: a protected file written by the run is refused and nothing is committed', async t => {
  const repo = repository(t);
  const pins = 'scripts/ci/pins.json';
  const listed = repo.commit(repo.base, { [pins]: '{}\n', 'config/whimwren-mechanical-files.json':
    repo.show(repo.base, 'config/whimwren-mechanical-files.json').replace('"gen/**"', `"gen/**","${pins}"`) });
  const change = (name, extra = {}) => repo.commit(listed, { [`plugin/${name}.txt`]: `${name}\n`, [MANIFEST]: manifest('1.0.2', '2.0.0'),
    [PLUGIN_JSON]: pluginJson('1.0.2'), 'gen/versions.txt': `1.0.2 ${name}\n`, ...extra });
  const main = change('one'), head = change('two');
  const train = onTrain(repo, { tamper: out => ({ ...out, entries: [...out.entries,
    { path: pins, mode: '100644', content_base64: Buffer.from('{"a":2}\n').toString('base64') }] }) });
  assert.deepEqual(await settle(train, stepInput(repo, { head, previous: main, main })), { state: 'refused', reason: 'protected_file_differs' });
  assert.equal(train.commits.length, 0);
});

test('on: attempts are counted per pull request over its heads, and a cancelled run is dispatched again', async t => {
  const repo = repository(t);
  const main = repo.pr('one', '1.0.2'), head = repo.pr('two', '1.0.2');
  const train = onTrain(repo), input = stepInput(repo, { head, previous: main, main });
  for (let n = 0; n < 3; n++) train.runs.push({ id: 100 + n, ...ON_MAIN(repo), status: 'completed', conclusion: 'success',
    display_title: mechanicalOnRunName({ pr: 7, head: repo.base, tree: repo.base, trigger: n ? 'conflict' : 'version_collision' }) });
  assert.deepEqual(await train.port.step(input), { state: 'refused', reason: 'attempt_limit' });
  assert.equal(train.dispatches.length, 0);
  assert.deepEqual(await train.port.step(stepInput(repo, { pr: 70, head, previous: main, main })), { state: 'pending' });
  train.finish('cancelled');
  // A new port (the next tick) does not read the cancelled run as a result.
  const next = onTrain({ ...repo, git: () => '' }), again = stepInput(repo, { pr: 70, head, previous: main, main });
  next.runs.push(...train.runs);
  assert.deepEqual(await next.port.step(again), { state: 'pending' });
  assert.equal(next.dispatches.length, 1);
});

test('on: a run that is not a dispatch of main is not a result, whatever its title says', async t => {
  const repo = repository(t);
  const main = repo.pr('one', '1.0.2'), head = repo.pr('two', '1.0.2');
  const input = stepInput(repo, { head, previous: main, main });
  for (const forged of [{ event: 'push' }, { event: 'pull_request' }, { head_branch: 'fix/forged' },
    { head_sha: head } /* a tag named main on a commit main does not have */, { head_sha: 'e'.repeat(40) }, { head_sha: undefined }]) {
    const train = onTrain(repo);
    assert.deepEqual(await train.port.step(input), { state: 'pending' });
    train.finish();
    Object.assign(train.runs[0], forged);
    // The next tick neither reads it nor waits for it: it dispatches its own run.
    const next = onTrain({ ...repo, git: () => '' });
    next.runs.push(...train.runs);
    assert.deepEqual(await next.port.step(input), { state: 'pending' }, JSON.stringify(forged));
    assert.equal(next.dispatches.length, 1);
    assert.equal(next.commits.length, 0);
    repo.git('remote', 'remove', 'origin');
  }
});

test('on: an unreadable collision check is not recorded as not_a_collision', t => {
  const repo = repository(t);
  const head = repo.pr('two', '1.0.2'), gone = 'f'.repeat(40);
  assert.throws(() => needsNumber(repo.root, { previous: gone, head }));
  assert.equal(buildCandidate(repo.root, { previous: gone, head, python: node, trigger: 'version_collision' }).reason, 'internal_error');
});
