// Task cb5017b6 (FABLE-c2-review-rulings-20261121, "补：与缺口 A 的关系" ruling 2): the candidate's suite table and command
// lists are read by the candidate's own rules. A suite a pull request adds runs whole in that pull request's required check;
// the commands are compared after each side expanded its own, so a new placeholder, or a changed expansion under an
// unchanged command line, runs only the test files it adds. Each test runs the trusted selector as the workflow does.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as selection from './ci-required-selection.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SOURCE = readFileSync(path.join(ROOT, 'scripts/ci/ci-required-selection.mjs'), 'utf8');
const { SELECTOR_IMPORTS } = selection;
const childEnv = () => { const env = { ...process.env }; delete env.NODE_TEST_CONTEXT; for (const name of ['GITHUB_EVENT_PATH', 'GITHUB_EVENT_NAME', 'GITHUB_OUTPUT', 'GITHUB_STEP_SUMMARY']) delete env[name]; return env; };
const groupLines = (out) => out.split(/\r?\n/).filter((line) => line.startsWith('::group::'));

// A checkout whose selector is this one with `tail` appended (source text run inside the module). `at` puts it at that path
// (a job's workspace has it at candidate/).
function checkout(t, tail = '', files = {}, at = null) {
  const root = at ?? mkdtempSync(path.join(os.tmpdir(), 'ci-candidate-suite-'));
  if (at) mkdirSync(at, { recursive: true });
  else t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'scripts/ci');
  mkdirSync(dir, { recursive: true });
  mkdirSync(path.join(root, 'config'), { recursive: true });
  copyFileSync(path.join(ROOT, 'config/ci-toolchain.json'), path.join(root, 'config/ci-toolchain.json'));
  for (const name of SELECTOR_IMPORTS) copyFileSync(path.join(ROOT, 'scripts/ci', name), path.join(dir, name));
  copyFileSync(path.join(ROOT, 'scripts/ci/ci-test-failures-reporter.mjs'), path.join(dir, 'ci-test-failures-reporter.mjs'));
  writeFileSync(path.join(dir, 'ci-required-selection.mjs'), `${SOURCE}\n${tail}\n`);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), text);
  }
  return { root, selector: path.join(dir, 'ci-required-selection.mjs') };
}
const passing = (label) => `import test from 'node:test';\ntest('${label}', () => { console.log('${label} executed'); });\n`;
const failing = (label) => `import test from 'node:test';\ntest('${label}', () => { console.log('${label} executed'); throw new Error('${label} red'); });\n`;

// The trusted selector on the candidate checkout, in Actions (no local slot), with the base commit a CI job always has
// (ciBaseRefusal): a fixed one, not the outer environment's, so CI and a local run take the same path.
const cli = (selector, args, env = {}, cwd = undefined) => spawnSync(process.execPath, [selector, ...args],
  { cwd, env: { ...childEnv(), GITHUB_ACTIONS: 'true', CI_BASE_SHA: 'f'.repeat(40), ...env }, encoding: 'utf8' });
const NEW_SUITE = (platforms) => `SUITES['ci-suites']['brand-new'] = ['scripts/ci/brand-new/**'];
SUITE_COMMANDS['brand-new'] = [{ cwd: '.', known: 'retrigger-counter', argv: ['node', '--test', '{tests:scripts/ci/brand-new}'] }];
${platforms ? `SUITE_PLATFORMS['brand-new'] = { platforms: ${JSON.stringify(platforms)}, reason: 'test' };` : ''}`;

// How the two ci-suites jobs call the selector, read from the workflows: the arguments after the selector.
const workflowCall = (file, pattern) => {
  const match = pattern.exec(readFileSync(path.join(ROOT, file), 'utf8'));
  assert.ok(match, `${file}: the selector call this test follows is not there`);
  return match[1].trim().split(/\s+/);
};
const LINUX_SELECT = () => workflowCall('.github/workflows/whimwren-required-tests.yml', /\n {10}node "\$selector" (--check ci-suites[^\n]*)\n/);
const WINDOWS_RUN = () => workflowCall('.github/workflows/whimwren-required-tests-windows.yml',
  /\n {10}& node trusted\/scripts\/ci\/ci-required-selection\.mjs (--run-selected ci-suites --root candidate)(?: [^\n]*)?\n/);

test('resident-node gives each allocated file its own command through both workflow entry points', (t) => {
  const trusted = checkout(t, "SUITES['ci-suites'] = { 'resident-node': SUITES['ci-suites']['resident-node'] };");
  const cwd = selection.SUITE_COMMANDS['resident-node'][0].cwd;
  const files = ['test/a[1].test.mjs', 'test/b.test.mjs', 'rollout/test/c.test.mjs', 'rollout/test/d.test.mjs'];
  const candidate = checkout(t, '', Object.fromEntries(files.map((file) => [`${cwd}/${file}`, passing(file)])),
    path.join(trusted.root, 'candidate'));
  const checkPass = (run) => {
    const output = outputOf(run);
    assert.equal(run.status, 0, output);
    const commands = groupLines(run.stdout).map((line) => line.match(/\S+\.test\.mjs(?= |$)/g));
    assert.deepEqual(commands.toSorted(), files.map((file) => [file]).toSorted(), 'one test file per bounded command');
    for (const file of files) assert.equal(output.split(`${file} executed`).length - 1, 1, output);
  };
  const env = { CI_SELECTED_LANES: '1', RUNNER_TEMP: candidate.root };
  // Main push uses the same selector on both sides. Make the fixture's two entries byte-identical as well.
  copyFileSync(trusted.selector, candidate.selector);
  checkPass(cli(trusted.selector, WINDOWS_RUN(), env, trusted.root));
  checkPass(cli(trusted.selector, ['--run', 'resident-node', '--root', 'candidate'], env, trusted.root));
});

const completedIn = (text) => [...text.matchAll(/^(\S+\.test\.mjs) executed\r?$/gm)].map(([, file]) => file).sort();

test('resident-node keeps lane and explicit shard coverage through the trusted and candidate passes', (t) => {
  const restrict = `SUITES['ci-suites'] = { 'resident-node': SUITES['ci-suites']['resident-node'] };
os.availableParallelism = () => 8;`;
  const trusted = checkout(t, restrict);
  const cwd = selection.SUITE_COMMANDS['resident-node'][0].cwd;
  const files = ['test/a.test.mjs', 'test/b-new.test.mjs', 'rollout/test/c.test.mjs', 'rollout/test/d.test.mjs'];
  const candidate = checkout(t, `${restrict}\n// Run the separate candidate pass.`,
    Object.fromEntries(files.map((file) => [`${cwd}/${file}`, passing(file)])), path.join(trusted.root, 'candidate'));
  const verify = (run) => {
    assert.equal(run.status, 0, outputOf(run));
    const [baseline, changed] = run.stdout.split('可信入口已通过，开始用候选入口再跑一遍');
    assert.ok(changed, run.stdout);
    const completed = (text) => [...text.matchAll(/^(\S+\.test\.mjs) executed\r?$/gm)].map(([, file]) => file).sort();
    assert.deepEqual(completed(changed), completed(baseline));
    return completed(baseline);
  };
  const args = WINDOWS_RUN();
  const env = { CI_SELECTED_LANES: '2', RUNNER_TEMP: candidate.root };
  const lanes = cli(trusted.selector, args, env, trusted.root);
  assert.match(lanes.stdout, /resident-node: 道 2\/2 开始/);
  assert.deepEqual(verify(lanes), files.toSorted());
  // Sharded: each shard's trusted pass runs its part of the full plan, and its candidate pass runs the part it is paired with
  // (candidateShard), so each pass taken alone covers every file once; the two passes of one shard need not match.
  const parts = ['1/2', '2/2'].map((part) => {
    const run = cli(trusted.selector, [...args, '--shard', part], env, trusted.root);
    assert.equal(run.status, 0, outputOf(run));
    const [baseline, changed] = run.stdout.split('可信入口已通过，开始用候选入口再跑一遍');
    assert.ok(changed, run.stdout);
    return { trusted: completedIn(baseline), candidate: completedIn(changed) };
  });
  assert.deepEqual(parts.flatMap((part) => part.trusted).sort(), files.toSorted());
  assert.deepEqual(parts.flatMap((part) => part.candidate).sort(), files.toSorted());
});

test('a suite the pull request adds runs whole on both platforms: the Linux select step reads the candidate table too (PR L)', (t) => {
  const trusted = path.join(ROOT, 'scripts/ci/ci-required-selection.mjs');
  // A job's workspace: the candidate at candidate/, the selector called with the workflow's own arguments from there.
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'ci-candidate-workspace-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const red = checkout(t, NEW_SUITE(), {
    'scripts/ci/brand-new/a.test.mjs': passing('new suite a'), 'scripts/ci/brand-new/b.test.mjs': failing('new suite b') },
  path.join(workspace, 'candidate'));

  // Linux (whimwren-required-tests.yml, ci-suites): the select step, called as the workflow calls it. PR L: it passes
  // --root candidate, so it reads the candidate's suite table and a suite the pull request adds runs on Linux as well.
  assert.deepEqual(LINUX_SELECT(), ['--check', 'ci-suites', '--root', 'candidate'],
    'the Linux select step must read the candidate suite table: node "$selector" --check ci-suites --root candidate');
  const output = path.join(workspace, 'github-output');
  const checked = cli(trusted, LINUX_SELECT(), { GITHUB_OUTPUT: output }, workspace);
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  const suites = JSON.parse(/^suites=(.*)$/m.exec(readFileSync(output, 'utf8'))[1]);
  assert.equal(suites.at(-1), 'brand-new', `the new suite is selected after the trusted ones: ${suites.join(' ')}`);

  // Windows (whimwren-required-tests-windows.yml, ci-suites-windows): --run-selected with the workflow's arguments selects as
  // selectWithCandidate does (its main calls exactly that), then runs each selected suite as --run does.
  const [mode, check, ...rest] = WINDOWS_RUN();
  assert.deepEqual([mode, check, ...rest], ['--run-selected', 'ci-suites', '--root', 'candidate']);
  const root = path.resolve(workspace, rest[1]);
  const { selection: windows, error } = selection.selectWithCandidate(check, null, 'win32', root);
  assert.equal(error, null);
  assert.equal(windows.suites.at(-1), 'brand-new', `the new suite is selected after the trusted ones: ${windows.suites.join(' ')}`);
  assert.match(windows.reason, /the candidate adds brand-new: each runs whole/);
  const run = cli(trusted, ['--run', 'brand-new', '--root', rest[1]], {}, workspace);
  assert.notEqual(run.status, 0, `the failing test of the new suite must fail it\n${run.stdout}${run.stderr}`);
  assert.deepEqual(groupLines(run.stdout),
    ['::group::brand-new: (.) node --test scripts/ci/brand-new/a.test.mjs scripts/ci/brand-new/b.test.mjs']);
  assert.match(run.stdout, /new suite a executed/);
  assert.match(run.stdout, /new suite b executed/);
  assert.doesNotMatch(run.stdout, /test-reporter/, 'no known-failure reporter: the candidate attaches no policy');
  const green = checkout(t, NEW_SUITE(), { 'scripts/ci/brand-new/a.test.mjs': passing('new suite a') });
  const passed = cli(trusted, ['--run', 'brand-new', '--root', green.root]);
  assert.equal(passed.status, 0, passed.stdout + passed.stderr);
  assert.match(passed.stdout, /new suite a executed/);
});

test('a new suite follows the candidate platform table; an unknown, an empty and a badly named suite fail', (t) => {
  const linuxOnly = checkout(t, NEW_SUITE(['linux']));
  assert.deepEqual(selection.candidateSuites('ci-suites', linuxOnly.root, { platform: 'linux' }).map(({ id }) => id), ['brand-new']);
  assert.deepEqual(selection.candidateSuites('ci-suites', linuxOnly.root, { platform: 'win32' }), []);
  assert.deepEqual(selection.candidateSuites('ci-suites', linuxOnly.root).map(({ id }) => id), ['brand-new']);
  // The trusted selector itself adds nothing, and a suite neither side knows is still unknown.
  assert.deepEqual(selection.candidateSuites('ci-suites', ROOT), []);
  assert.throws(() => [...selection.requiredCommands('no-such-suite', ROOT)], /unknown suite/);
  assert.throws(() => [...selection.requiredCommands('no-such-suite', linuxOnly.root)], /unknown suite/);
  // A new suite with no command would pass having run nothing (review finding 2).
  const empty = checkout(t, "SUITES['ci-suites']['empty-new'] = ['**'];\nSUITE_COMMANDS['empty-new'] = [];");
  assert.throws(() => [...selection.requiredCommands('empty-new', empty.root)], /has no command/);
  const ran = cli(path.join(ROOT, 'scripts/ci/ci-required-selection.mjs'), ['--run', 'empty-new', '--root', empty.root]);
  assert.notEqual(ran.status, 0, ran.stdout + ran.stderr);
  // Its name goes into the job's output and a shell loop: only plain suite names.
  const bad = checkout(t, "SUITES['ci-suites']['x y\\nsuites=[]'] = ['**'];");
  assert.throws(() => selection.candidateSuites('ci-suites', bad.root), /invalid candidate suite name/);
  const output = path.join(bad.root, 'github-output');
  const checked = cli(path.join(ROOT, 'scripts/ci/ci-required-selection.mjs'), ['--check', 'ci-suites', '--root', bad.root], { GITHUB_OUTPUT: output });
  assert.notEqual(checked.status, 0, 'a candidate suite table that cannot be read fails the check');
  assert.doesNotMatch(readFileSync(output, 'utf8'), /x y/);
});

// What the trusted ci-deps.mjs installs (review finding 4): an application of the checkout with its lockfile, nothing else.
test("a new suite's application dependency is apps/<name> with a package-lock.json", (t) => {
  const withApp = (app) => checkout(t, `${NEW_SUITE()}\nSUITE_APP_DEPENDENCIES['brand-new'] = ${JSON.stringify(app)};`,
    { 'apps/x/package-lock.json': '{}\n', 'tools/y/package-lock.json': '{}\n' }).root;
  assert.deepEqual(selection.candidateSuites('ci-suites', withApp('apps/x')), [{ id: 'brand-new', app: 'apps/x' }]);
  const { selection: selected } = selection.selectWithCandidate('ci-suites', null, 'linux', withApp('apps/x'));
  assert.match(selection.outputLines('ci-suites', selected).find((line) => line.startsWith('app_deps=')), /"apps\/x"/);
  for (const app of ['apps/none', 'tools/y', 'apps/../tools/y', 'apps/x/', '/apps/x']) {
    assert.throws(() => selection.candidateSuites('ci-suites', withApp(app)), /invalid candidate application dependency/, app);
  }
});

// Ruling §3: only expanding commands may start a process; reading the suite tables may not.
test('reading the candidate suite table may not start a process; expanding its commands may', (t) => {
  // The file the trusted list names, so the checkout lacks none (f44b11aa).
  const spawning = checkout(t, "{ const started = spawnSync(process.execPath, ['-e', '']); if (started.error) throw started.error; }",
    { 'scripts/ci/retrigger-counter.test.mjs': '' });
  assert.throws(() => selection.candidateSuites('ci-suites', spawning.root), /cannot read the suites the candidate adds/);
  assert.deepEqual([...selection.requiredCommands('retrigger-counter', spawning.root)], SUITE_COMMANDS_OF('retrigger-counter'));
});
const SUITE_COMMANDS_OF = (id) => selection.SUITE_COMMANDS[id];

function copyEntry(t, source = SOURCE, files = {}) {
  const tree = checkout(t, '', files);
  writeFileSync(tree.selector, source);
  return tree;
}

const RUN_COUNTER = (root) => ['--run', 'retrigger-counter', '--root', root];
const COUNTER_TEST = 'scripts/ci/retrigger-counter.test.mjs';
const outputOf = (run) => run.stdout + run.stderr;

test('U1 候选入口的守卫拒绝清单外测试借用欠账 helper', (t) => {
  const guard = 'env: clockGuardEnv({ root, record }),';
  assert.ok(SOURCE.includes(guard));
  const trusted = copyEntry(t, SOURCE.replace(guard, 'env: {},'));
  const candidate = copyEntry(t, SOURCE, {
    'config/test-clock-debt.txt': 'scripts/ci/fixtures/clock/helpers.mjs\nscripts/ci/fixtures/clock/listed.test.mjs\n',
    'scripts/ci/fixtures/clock/helpers.mjs': 'export const stamp = () => Date.now();\n',
    'scripts/ci/fixtures/clock/listed.test.mjs': "import { stamp } from './helpers.mjs';\nexport const listed = stamp;\n",
    [COUNTER_TEST]: "import test from 'node:test';\nimport { stamp } from './fixtures/clock/helpers.mjs';\n"
      + "test('U1 清单外测试', () => { console.log('U1 清单外测试已启动'); stamp(); });\n",
  });
  const run = cli(trusted.selector, RUN_COUNTER(candidate.root));
  const out = outputOf(run);
  assert.notEqual(run.status, 0, out);
  assert.match(out, /候选入口自己跑这一套是红的/);
  assert.match(out, /U1 清单外测试/);
  assert.match(out, /REAL_CLOCK_IN_TEST: Date\.now\(\)/);
  assert.equal(groupLines(out).length, 2, out);
});

test('U2 入口和相对导入闭包内容相同，只跑一遍', (t) => {
  const trusted = copyEntry(t);
  const candidate = copyEntry(t, SOURCE, { [COUNTER_TEST]: passing('U2 fixture') });
  const run = cli(trusted.selector, RUN_COUNTER(candidate.root));
  assert.equal(run.status, 0, outputOf(run));
  assert.equal(groupLines(run.stdout).length, 1, outputOf(run));
});

test('U3 只改入口导入的守卫，候选再跑同一套', (t) => {
  for (const check of Object.keys(selection.SUITES)) {
    assert.deepEqual(selection.selectSuites(check, ['scripts/ci/test-clock-guard.mjs']).suites, Object.keys(selection.SUITES[check]));
  }
  const trusted = copyEntry(t);
  const candidate = copyEntry(t, SOURCE, { [COUNTER_TEST]: passing('U3 fixture') });
  const guard = path.join(candidate.root, 'scripts/ci/test-clock-guard.mjs');
  writeFileSync(guard, `${readFileSync(guard, 'utf8')}\n// U3 fixture\n`);
  const run = cli(trusted.selector, RUN_COUNTER(candidate.root));
  assert.equal(run.status, 0, outputOf(run));
  assert.equal(groupLines(run.stdout).length, 2, outputOf(run));
});

test('U4 候选入口收到递归标记，两遍结束', (t) => {
  const trusted = copyEntry(t);
  const candidate = copyEntry(t, `${SOURCE}
if (process.argv.includes('--run')) console.log('U4 marker ' + process.env.CLUED_CI_CANDIDATE_PASS + ' ' + process.env.WHIMWREN_CI_CANDIDATE_PASS);
`, { [COUNTER_TEST]: passing('U4 fixture') });
  const run = cli(trusted.selector, RUN_COUNTER(candidate.root));
  assert.equal(run.status, 0, outputOf(run));
  // Whimwren 改名 B4: the candidate pass is marked under both names.
  assert.match(run.stdout, /^U4 marker 1 1$/m);
  assert.equal(groupLines(run.stdout).length, 2, outputOf(run));
  // Either name alone marks a candidate pass (the old one from a trusted entry that predates the rename).
  for (const name of ['CLUED_CI_CANDIDATE_PASS', 'WHIMWREN_CI_CANDIDATE_PASS']) {
    const marked = cli(trusted.selector, RUN_COUNTER(candidate.root), { [name]: '1' });
    assert.equal(marked.status, 0, outputOf(marked));
    assert.equal(groupLines(marked.stdout).length, 1, `${name}: ${outputOf(marked)}`);
  }
});

test('U5 可信入口失败时不启动候选入口', (t) => {
  const trusted = copyEntry(t);
  const candidate = copyEntry(t, `${SOURCE}\n// U5 fixture\n`, { [COUNTER_TEST]: failing('U5 fixture') });
  const run = cli(trusted.selector, RUN_COUNTER(candidate.root));
  assert.equal(run.status, 1, outputOf(run));
  assert.equal(groupLines(run.stdout).length, 1, outputOf(run));
  assert.doesNotMatch(outputOf(run), /候选入口自己跑这一套是红的/);
});

test('选中套件的候选入口收到换过的分片参数和检查名（1/1 片号不变）', (t) => {
  const narrow = `${SOURCE}\nSUITES['ci-suites'] = { 'retrigger-counter': SUITES['ci-suites']['retrigger-counter'] };\n`;
  const trusted = copyEntry(t, narrow);
  const candidate = copyEntry(t, `${narrow}
if (process.argv.includes('--run')) console.log('candidate argv ' + process.argv.slice(2).join(' '));
`, { [COUNTER_TEST]: passing('sharded counter') });
  const run = cli(trusted.selector, ['--run-selected', 'ci-suites', '--root', candidate.root, '--shard', '1/1']);
  assert.equal(run.status, 0, outputOf(run));
  assert.ok(run.stdout.includes(`candidate argv --run retrigger-counter --root ${candidate.root} --shard 1/1 --shard-plan ci-suites`), outputOf(run));
  assert.equal(groupLines(run.stdout).length, 2, outputOf(run));
});

test('并行各道汇总可信结果后，只有通过的套件启动候选入口', async (t) => {
  const candidate = copyEntry(t, `${SOURCE}\n// parallel candidate fixture\n`, { [COUNTER_TEST]: passing('lane counter') });
  const lines = [];
  const run = () => selection.runSelected(['retrigger-counter'], { root: candidate.root, cores: 8,
    env: { ...childEnv(), GITHUB_ACTIONS: 'true', CI_BASE_SHA: 'f'.repeat(40) }, log: (line) => lines.push(line) });
  assert.equal(await run(), 0, lines.join('\n'));
  assert.equal(groupLines(lines.join('\n')).length, 2, lines.join('\n'));
  lines.length = 0;
  writeFileSync(path.join(candidate.root, COUNTER_TEST), failing('lane counter'));
  assert.equal(await run(), 1, lines.join('\n'));
  assert.equal(groupLines(lines.join('\n')).length, 1, lines.join('\n'));
});

// Review finding 7: the real shape of C2's change. The trusted command lists the application's unit tests ({unit-tests},
// a process the candidate's own expansion starts under the permission model) with a known-failure allowance; the candidate
// appends a placeholder that adds a CI-script test outside the command's directory (../../scripts/...).
test('a test file the candidate adds after {unit-tests} runs alone, without the allowance, and fails the suite', (t) => {
  const entry = "'retrigger-counter': [{ cwd: '.', argv: ['node', '--test', 'scripts/ci/retrigger-counter.test.mjs'] }],";
  assert.ok(SOURCE.includes(entry));
  const unit = "'retrigger-counter': [{ cwd: 'apps/x', known: 'retrigger-counter', argv: ['node', '--test', '{unit-tests}'] }],";
  const trustedDir = mkdtempSync(path.join(os.tmpdir(), 'ci-trusted-unit-'));
  t.after(() => rmSync(trustedDir, { recursive: true, force: true }));
  mkdirSync(path.join(trustedDir, 'scripts/ci'), { recursive: true });
  for (const name of [...SELECTOR_IMPORTS, 'ci-test-failures-reporter.mjs']) {
    copyFileSync(path.join(ROOT, 'scripts/ci', name), path.join(trustedDir, 'scripts/ci', name));
  }
  mkdirSync(path.join(trustedDir, 'config'));
  copyFileSync(path.join(ROOT, 'config/ci-toolchain.json'), path.join(trustedDir, 'config/ci-toolchain.json'));
  const trusted = path.join(trustedDir, 'scripts/ci/ci-required-selection.mjs');
  writeFileSync(trusted, SOURCE.replace(entry, unit));
  const candidate = checkout(t, `const ownExpand = expandArgv;
expandArgv = (argv, options) => ownExpand(argv.flatMap((arg) => (arg === '{ci-new}' ? ['../../scripts/ci/n.test.mjs'] : [arg])), options);
SUITE_COMMANDS['retrigger-counter'] = [{ cwd: 'apps/x', known: 'retrigger-counter', argv: ['node', '--test', '{unit-tests}', '{ci-new}'] }];`, {
    'apps/x/scripts/select-tests.mjs': "console.log('tests/a.test.mjs\\ntests/b.test.mjs');\n",
    'apps/x/tests/a.test.mjs': passing('unit a'), 'apps/x/tests/b.test.mjs': passing('unit b'),
    'scripts/ci/n.test.mjs': failing('ci script n') });
  const run = cli(trusted, ['--run', 'retrigger-counter', '--root', candidate.root]);
  assert.notEqual(run.status, 0, `the failing added file must fail the suite\n${run.stdout}${run.stderr}`);
  const groups = groupLines(run.stdout);
  assert.equal(groups.length, 2, groups.join('\n'));
  assert.match(groups[0], /^::group::retrigger-counter: \(apps\/x\) node --test --test-reporter=spec .* tests\/a\.test\.mjs tests\/b\.test\.mjs$/);
  assert.equal(groups[1], '::group::retrigger-counter: (apps/x) node --test ../../scripts/ci/n.test.mjs', 'only the added file, no reporter');
  assert.equal(run.stdout.split('unit a executed').length - 1, 1, 'the unit tests run once, in the trusted command');
  assert.equal(run.stdout.split('ci script n executed').length - 1, 1);
});

// The candidate expands its own placeholders: a placeholder the trusted selector does not know (C2's {ci-script-tests}) is
// a list of test files added to a trusted command, so only those files run, once, after the trusted command.
test('a placeholder only the candidate knows runs just the test files it adds, and their failure fails the suite', (t) => {
  const trusted = path.join(ROOT, 'scripts/ci/ci-required-selection.mjs');
  const tail = `const ownExpand = expandArgv;
expandArgv = (argv, options) => {
  // As C2's {ci-script-tests}: the candidate's rule may need the checkout root.
  if (!options.root) throw new Error('{extra-tests} needs the checkout root');
  return ownExpand(argv.flatMap((arg) => (arg === '{extra-tests}' ? ['scripts/ci/extra-new.test.mjs'] : [arg])), options);
};
SUITE_COMMANDS['retrigger-counter'] = [{ cwd: '.', argv: ['node', '--test', 'scripts/ci/retrigger-counter.test.mjs', '{extra-tests}'] }];`;
  const candidate = checkout(t, tail, {
    'scripts/ci/retrigger-counter.test.mjs': passing('baseline'), 'scripts/ci/extra-new.test.mjs': failing('extra file') });
  const run = cli(trusted, ['--run', 'retrigger-counter', '--root', candidate.root]);
  assert.notEqual(run.status, 0, `the failing added file must fail the suite\n${run.stdout}${run.stderr}`);
  assert.deepEqual(groupLines(run.stdout), ['::group::retrigger-counter: (.) node --test scripts/ci/retrigger-counter.test.mjs',
    '::group::retrigger-counter: (.) node --test scripts/ci/extra-new.test.mjs']);
  assert.equal(run.stdout.split('baseline executed').length - 1, 1, 'the trusted file runs once');
  assert.match(run.stdout, /extra file executed/);
});

// A pull request that changes only how a placeholder expands (the command lines are byte for byte the trusted ones) adds
// the files the new rule adds; gap A compared the command lines and saw no change.
test('a changed expansion under an unchanged command line runs the test files it adds', (t) => {
  const command = "'retrigger-counter': [{ cwd: '.', argv: ['node', '--test', 'scripts/ci/retrigger-counter.test.mjs'] }],";
  assert.ok(SOURCE.includes(command));
  const own = "'retrigger-counter': [{ cwd: '.', argv: ['node', '--test', '{tests:scripts/ci/rc}'] }],";
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ci-trusted-expand-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'scripts/ci'), { recursive: true });
  mkdirSync(path.join(dir, 'config'));
  copyFileSync(path.join(ROOT, 'config/ci-toolchain.json'), path.join(dir, 'config/ci-toolchain.json'));
  for (const name of SELECTOR_IMPORTS) copyFileSync(path.join(ROOT, 'scripts/ci', name), path.join(dir, 'scripts/ci', name));
  const trusted = path.join(dir, 'scripts/ci/ci-required-selection.mjs');
  writeFileSync(trusted, SOURCE.replace(command, own));
  const tail = `const ownExpand = expandArgv;
expandArgv = (argv, options) => ownExpand(argv, options).flatMap((arg) => (arg === 'scripts/ci/rc/a.test.mjs' ? [arg, 'scripts/ci/rc-more/b.test.mjs'] : [arg]));`;
  const candidate = mkdtempSync(path.join(os.tmpdir(), 'ci-candidate-expand-'));
  t.after(() => rmSync(candidate, { recursive: true, force: true }));
  mkdirSync(path.join(candidate, 'scripts/ci/rc'), { recursive: true });
  mkdirSync(path.join(candidate, 'scripts/ci/rc-more'), { recursive: true });
  mkdirSync(path.join(candidate, 'config'));
  copyFileSync(path.join(ROOT, 'config/ci-toolchain.json'), path.join(candidate, 'config/ci-toolchain.json'));
  for (const name of SELECTOR_IMPORTS) copyFileSync(path.join(ROOT, 'scripts/ci', name), path.join(candidate, 'scripts/ci', name));
  writeFileSync(path.join(candidate, 'scripts/ci/ci-required-selection.mjs'), `${SOURCE.replace(command, own)}\n${tail}\n`);
  writeFileSync(path.join(candidate, 'scripts/ci/rc/a.test.mjs'), passing('baseline'));
  writeFileSync(path.join(candidate, 'scripts/ci/rc-more/b.test.mjs'), failing('rule addition'));
  const run = cli(trusted, ['--run', 'retrigger-counter', '--root', candidate]);
  assert.notEqual(run.status, 0, `the file the new rule adds must run and fail the suite\n${run.stdout}${run.stderr}`);
  assert.deepEqual(groupLines(run.stdout), ['::group::retrigger-counter: (.) node --test scripts/ci/rc/a.test.mjs',
    '::group::retrigger-counter: (.) node --test scripts/ci/rc-more/b.test.mjs']);
  assert.match(run.stdout, /rule addition executed/);
  // With the same entry bytes on both sides, nothing more runs.
  copyFileSync(path.join(candidate, 'scripts/ci/ci-required-selection.mjs'), trusted);
  writeFileSync(path.join(candidate, 'scripts/ci/rc-more/b.test.mjs'), passing('rule addition'));
  const same = cli(trusted, ['--run', 'retrigger-counter', '--root', candidate]);
  assert.equal(same.status, 0, same.stdout + same.stderr);
  assert.deepEqual(groupLines(same.stdout),
    ['::group::retrigger-counter: (.) node --test scripts/ci/rc/a.test.mjs scripts/ci/rc-more/b.test.mjs']);
});

// Sharding of a candidate pass (plan §6, items 1–3, 5–7). Fixture: two suites of ci-suites, alpha and beta, whose files weigh
// very differently (the table comes in WHIMWREN_SHARD_SECONDS_JSON). Each file prints which pass ran it, so the two passes of a
// shard are told apart: the trusted one, or the candidate's (CLUED_CI_CANDIDATE_PASS is set for the candidate's children).
const WEIGHTS = { 'scripts/ci/shardfx/a-heavy.test.mjs': 300, 'scripts/ci/shardfx/a-mid.test.mjs': 120, 'scripts/ci/shardfx/a-light.test.mjs': 20,
  'scripts/ci/shardfx/b-heavy.test.mjs': 280, 'scripts/ci/shardfx/b-mid.test.mjs': 150, 'scripts/ci/shardfx/b-light.test.mjs': 15 };
const WEIGHT_FILES = Object.keys(WEIGHTS);
const WEIGHT_NAMES = WEIGHT_FILES.map((file) => path.posix.basename(file));
const weightedCommand = (letter) => ({ cwd: '.', argv: ['node', '--test', ...WEIGHT_FILES.filter((file) => path.posix.basename(file).startsWith(`${letter}-`))] });
const WEIGHTED_TAIL = `SUITES['ci-suites'] = { alpha: ['scripts/ci/shardfx/a-*'], beta: ['scripts/ci/shardfx/b-*'] };
SUITE_COMMANDS.alpha = ${JSON.stringify([weightedCommand('a')])};
SUITE_COMMANDS.beta = ${JSON.stringify([weightedCommand('b')])};`;
const tagged = (file) => {
  const name = path.posix.basename(file);
  return `import test from 'node:test';\ntest('${name}', () => { console.log('${name} executed ' + (process.env.CLUED_CI_CANDIDATE_PASS === '1' ? 'candidate' : 'trusted')); });\n`;
};
const SWAP_4 = { 1: 3, 2: 4, 3: 1, 4: 2 }; // candidateShard for n = 4 (plan §1): shard i's candidate pass runs shard SWAP_4[i]

function weightedPair(t, { trustedTail = '', candidateTail = '' } = {}) {
  const trusted = checkout(t, `${WEIGHTED_TAIL}\n${trustedTail}`);
  const candidate = checkout(t, `${WEIGHTED_TAIL}\n// candidate fixture\n${candidateTail}`,
    Object.fromEntries(WEIGHT_FILES.map((file) => [file, tagged(file)])), path.join(trusted.root, 'candidate'));
  return { trusted, candidate };
}

// One run of `--run-selected ci-suites --root candidate --shard <part>` through the trusted entry: what each pass ran.
// Which pass ran each file, read from the trusted process's output in order: the line that starts a candidate pass comes
// before the candidate's own output, and the next suite summary line ("<suite>: shard i/n: ...") ends it. A child does not see
// CLUED_CI_CANDIDATE_PASS (testEnv keeps it out), so the env cannot tell the passes apart.
function passesOf(text) {
  const passes = { trusted: [], candidate: [] };
  let pass = 'trusted';
  for (const line of text.split(/\r?\n/)) {
    if (line.includes('可信入口已通过')) pass = 'candidate';
    else if (/: shard \d+\/\d+: /.test(line)) pass = 'trusted';
    const found = line.match(/^(\S+\.test\.mjs) executed/);
    if (found) passes[pass].push(found[1]);
  }
  return passes;
}

function shardRun(trusted, part) {
  const run = cli(trusted.selector, [...WINDOWS_RUN(), '--shard', part],
    { CI_SELECTED_LANES: '1', RUNNER_ENVIRONMENT: 'self-hosted', RUNNER_TEMP: trusted.root,
      WHIMWREN_SHARD_SECONDS_JSON: JSON.stringify(WEIGHTS) }, trusted.root);
  assert.equal(run.status, 0, outputOf(run));
  return { passes: passesOf(run.stdout), run };
}
const allShards = (trusted, total) => Array.from({ length: total }, (unused, at) => shardRun(trusted, `${at + 1}/${total}`));

test('分片：两遍各自每个文件恰好一次；第 i 片的候选那遍跑的是可信第 SWAP_4[i] 片的文件（n=4）', (t) => {
  const { trusted } = weightedPair(t);
  const shards = allShards(trusted, 4).map(({ passes }) => passes);
  const once = (names) => assert.deepEqual([...names].sort(), [...WEIGHT_NAMES].sort());
  once(shards.flatMap((part) => part.trusted));
  once(shards.flatMap((part) => part.candidate));
  for (const index of [1, 2, 3, 4]) {
    assert.deepEqual([...shards[index - 1].candidate].sort(), [...shards[SWAP_4[index] - 1].trusted].sort(),
      `shard ${index}: the candidate pass runs trusted shard ${SWAP_4[index]}`);
  }
});

test('分片：最重文件在可信那遍跑的那一片里，同一轮的候选那遍不再跑它', (t) => {
  const { trusted } = weightedPair(t);
  const shards = allShards(trusted, 4).map(({ passes }) => passes);
  const heavy = 'a-heavy.test.mjs';
  const at = shards.findIndex((part) => part.trusted.includes(heavy));
  assert.notEqual(at, -1, 'the heaviest file runs in some trusted shard');
  assert.ok(!shards[at].candidate.includes(heavy),
    `the heaviest file runs in trusted shard ${at + 1}; its candidate pass in that same run is shard ${SWAP_4[at + 1]}`);
});

test('分片：候选入口收到换过的片号和 --shard-plan <检查名>，n=4 时片号为 3、4、1、2', (t) => {
  const { trusted } = weightedPair(t, { candidateTail: "if (process.argv.includes('--run')) console.log('candidate argv ' + process.argv.slice(2).join(' '));" });
  for (const index of [1, 2, 3, 4]) {
    const { run } = shardRun(trusted, `${index}/4`);
    const passed = [...run.stdout.matchAll(/candidate argv --run (\S+) --root (.+?) --shard (\d)\/4 --shard-plan (\S+)/g)]
      .map(([, , , shard, check]) => ({ shard: Number(shard), check }));
    assert.equal(passed.length, 2, `shard ${index}: one candidate run per suite\n${outputOf(run)}`);
    for (const { shard, check } of passed) {
      assert.equal(shard, SWAP_4[index], `shard ${index}: the candidate gets shard ${SWAP_4[index]}`);
      assert.equal(check, 'ci-suites');
    }
  }
});

// Plan §5: a new trusted entry with an old candidate (which does not know --shard-plan: its source has the flag's name replaced).
test('分片：新可信入口配旧候选（不认识 --shard-plan）：各片每个文件在两遍里仍恰好一次', (t) => {
  const { trusted, candidate } = weightedPair(t);
  writeFileSync(candidate.selector, `${SOURCE.replaceAll('--shard-plan', '--shard-plan-retired')}\n${WEIGHTED_TAIL}\n// old candidate\n`);
  const shards = allShards(trusted, 4).map(({ passes }) => passes);
  const once = (names) => assert.deepEqual([...names].sort(), [...WEIGHT_NAMES].sort());
  once(shards.flatMap((part) => part.trusted));
  once(shards.flatMap((part) => part.candidate));
});

// Plan §5: an old trusted entry (no --shard-plan) with the new candidate.
test('分片：旧可信入口配新候选：各片每个文件在两遍里仍恰好一次', (t) => {
  const { trusted } = weightedPair(t);
  writeFileSync(trusted.selector, `${SOURCE.replaceAll('--shard-plan', '--shard-plan-retired')}\n${WEIGHTED_TAIL}\n`);
  const shards = allShards(trusted, 4).map(({ passes }) => passes);
  const once = (names) => assert.deepEqual([...names].sort(), [...WEIGHT_NAMES].sort());
  once(shards.flatMap((part) => part.trusted));
  once(shards.flatMap((part) => part.candidate));
});

// Plan item 5: the candidate's own table lacks beta (its commands stay). Its plan has no beta, so the candidate falls back to
// beta's own plan and says so; the files still run once per pass.
test('分片：候选计划里没有某套件时退回单套件分片，并打印原因，仍不漏不重', (t) => {
  const { trusted } = weightedPair(t, { candidateTail: "delete SUITES['ci-suites'].beta;" });
  const shards = [1, 2, 3, 4].map((index) => shardRun(trusted, `${index}/4`));
  for (const { run } of shards) assert.match(run.stdout, /退回按单套件分片/, outputOf(run));
  const once = (names) => assert.deepEqual([...names].sort(), [...WEIGHT_NAMES].sort());
  once(shards.flatMap(({ passes }) => passes.trusted));
  once(shards.flatMap(({ passes }) => passes.candidate));
});
