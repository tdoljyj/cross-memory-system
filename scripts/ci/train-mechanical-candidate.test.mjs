// The candidate tree the merge train builds for a number collision (ComponentVersioning v0.5 §2), on a small repository.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCandidate, verifyCandidate, needsNumber, compareVersions } from './train-mechanical-candidate.mjs';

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
