// Split from ci-required-selection.test.mjs (task 09841669): run-files, targeted-run and planning-boundary tests of ci-required-selection.mjs. Shared fixtures: ci-required-selection-fixtures.mjs.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { SUITES, SUITE_COMMANDS, readReport, executeSuite, unitTestFiles } from './ci-required-selection.mjs';
import * as selection from './ci-required-selection.mjs';
import { ROOT, copyToolchain, TARGET_ACCEPTANCE, TARGET_EXPANSIONS, TARGET_FLEET, TARGET_PUBLISH_FIXTURE, TARGET_RESIDENT, TARGET_RETRIGGER, asQuarantine, candidateSelector, fixtureBase, fixtureGit, fixtureWrite, log, targetShard } from './ci-required-selection-fixtures.mjs';
import { cloudAppPath, cloudPathIn } from './cloud-app.mjs'; // Whimwren 改名 B5-T1 过渡
import { deleteInTest, removeTestDirectory } from './test-temp-cleanup.mjs';

const TARGET_SELECTOR = 'scripts/ci/ci-required-selection.mjs';

const TARGET_CRON = 'scripts/ci/check-cron-budget.test.mjs';

const TARGET_BUDGET = 'scripts/ci/ci-required-selection-budget.test.mjs';

const TARGET_LOCALS = 'scripts/ci/local-verify.test.mjs';

test('定向 #1362：选择器改动补跑预算测试的同套引用者', async (t) => {
  const { planTargetedFiles } = await import('./check-tests-covered.mjs');
  const root = mkdtempSync(path.join(os.tmpdir(), 'whimwren-reverse-deps-1362-'));
  t.after(() => removeTestDirectory(root));
  const consumer = "import './ci-required-selection.mjs';\n";
  const selector = 'export const SUITE_COMMANDS = {};\n';
  for (const [file, source] of Object.entries({
    ...TARGET_EXPANSIONS,
    [TARGET_SELECTOR]: selector,
    [TARGET_BUDGET]: consumer,
    [TARGET_LOCALS]: consumer,
    'scripts/ci/local-verify.mjs': '',
    'scripts/ci/local-suite-slot-guard.mjs': '',
  })) fixtureWrite(root, file, source);
  fixtureBase(root);

  // whimwren-cloud 也收录这两个测试，显式使用 Linux 规划可在所有宿主上检查相同的套件和文件。
  const plan = () => planTargetedFiles(root, 'selection', new Set([TARGET_BUDGET]), { platform: 'linux' });
  const before = plan();
  assert.deepEqual(before.groups, [{ suite: 'selection', files: [TARGET_BUDGET], reasons: [] }]);
  assert.deepEqual(before.matches, []);

  fixtureWrite(root, TARGET_SELECTOR, selector + '// revised readReport shape\n');
  const after = plan();
  const files = [TARGET_BUDGET, TARGET_LOCALS];
  assert.deepEqual(after.groups, [
    { suite: 'selection', files, reasons: [] },
    { suite: 'whimwren-cloud', files, reasons: [] },
  ]);
  assert.deepEqual(after.matches.map(({ suite, chain }) => [suite, ...chain]), [
    ['selection', TARGET_SELECTOR, TARGET_LOCALS],
    ['whimwren-cloud', TARGET_SELECTOR, TARGET_BUDGET],
    ['whimwren-cloud', TARGET_SELECTOR, TARGET_LOCALS],
  ]);
});

// 定向跨套件/定向缺边 两个用例随 slotFixture 移回 ci-required-selection.test.mjs（返修 09841669 第 2 点：留债）。

test('定向规划边界', async (t) => {
  const { planTargetedFiles } = await import('./check-tests-covered.mjs');
  const fleetJson = TARGET_FLEET + '/fixtures/whimwren-decision-mutate-3bc571a6.json';
  const publish = TARGET_FLEET + '/publish.test.mjs';
  const bootstrap = TARGET_RESIDENT + '/rollout/fleet/bootstrap.ps1';
  const bootstrapTest = TARGET_FLEET + '/test-bootstrap.ps1';
  const powershell = TARGET_RESIDENT + '/test/fleet-node-powershell.test.mjs';
  const governance = 'scripts/ci/self-hosted/node-governance/governance.test.mjs';
  const capacity = TARGET_RESIDENT + '/src/host-capacity.mjs';
  const resourceGate = TARGET_RESIDENT + '/test/node-resource-gate.test.mjs';
  const pythonReader = TARGET_RESIDENT + '/test/test_linux_tool.py';
  const standard = 'config/node-governance-standard.json';
  const unknownResource = 'scripts/ci/fixtures/retrigger-counter/other.json';
  const cases = [
    {
      name: 'JSON 导入、new URL、固定目录读和 PowerShell 补边',
      files: {
        [TARGET_CRON]: "import '../../fixtures/literal.json' with { type: 'json' };",
        [targetShard(2)]: "new URL('../../../fixtures/space%20中文.json', import.meta.url);",
        [targetShard(1)]: "readFileSync(path.join(import.meta.dirname, '../../../fixtures', 'fixed.json'));",
        'fixtures/literal.json': '{}', 'fixtures/space 中文.json': '{}', 'fixtures/fixed.json': '{}',
        [fleetJson]: '{}', [TARGET_PUBLISH_FIXTURE]: '', [publish]: "import './publish-fixtures.mjs';",
        [TARGET_ACCEPTANCE]: "import '../fleet/test/publish-fixtures.mjs';",
        [bootstrap]: '', [bootstrapTest]: '', [powershell]: '',
      },
      mutate(root) {
        for (const file of [fleetJson, 'fixtures/literal.json', 'fixtures/space 中文.json', 'fixtures/fixed.json']) {
          fixtureWrite(root, file, '{"update":1}');
        }
        fixtureWrite(root, bootstrap, '# revised\n');
      },
      check(root, plan) {
        const result = plan();
        const hit = (file) => result.matches.find((match) => match.file === file)?.chain;
        assert.deepEqual(hit(TARGET_ACCEPTANCE), [fleetJson, TARGET_PUBLISH_FIXTURE, TARGET_ACCEPTANCE]);
        assert.deepEqual(hit(targetShard(3)), [fleetJson, TARGET_PUBLISH_FIXTURE, publish, targetShard(3)]);
        assert.deepEqual(hit(powershell), [bootstrap, bootstrapTest, powershell]);
        assert.deepEqual(hit(TARGET_CRON), ['fixtures/literal.json', TARGET_CRON]);
        assert.deepEqual(hit(targetShard(1)), ['fixtures/fixed.json', targetShard(1)]);
        assert.deepEqual(hit(targetShard(2)), ['fixtures/space 中文.json', targetShard(2)]);
        fixtureWrite(root, 'fixtures/space 中文.json', '{"update":2}');
        assert.throws(result.verify, /发生变化/);
        assert.ok(result.groups.find(({ suite }) => suite === 'powershell-count').reasons.length);
      },
    },
    {
      name: '候选独有套件沿用不能拆分的原命令',
      files: {
        [TARGET_SELECTOR]: "export const SUITES = { 'ci-suites': { 'fixture-candidate-only': ['fixtures/**'] } };\n" +
          "export const SUITE_COMMANDS = { 'fixture-candidate-only': [{ cwd: '.', argv: ['node', '--test', '--test-name-pattern', 'case', 'fixtures/candidate.test.mjs'] }] };",
        'fixtures/candidate.test.mjs': "import './helper.mjs';",
        'fixtures/helper.mjs': 'export const version = 1;',
      },
      mutate(root) { fixtureWrite(root, 'fixtures/helper.mjs', 'export const version = 2;'); },
      check(root, plan) {
        const result = plan();
        const candidate = result.groups.find(({ suite }) => suite === 'fixture-candidate-only');
        assert.deepEqual(candidate.files, ['fixtures/candidate.test.mjs']);
        assert.match(candidate.reasons.join(' '), /命令只能整条执行/);
      },
    },
    {
      name: '不能读取跨出工作树的依赖',
      files: { 'outside/outside.mjs': 'export const before = true;' },
      async mutate(root, child) {
        const external = mkdtempSync(path.join(os.tmpdir(), 'whimwren-reverse-deps-external-'));
        child.after(() => removeTestDirectory(external));
        fixtureWrite(external, 'outside.mjs', '');
        await deleteInTest(path.join(root, 'outside'));
        symlinkSync(external, path.join(root, 'outside'), 'junction');
      },
      check(root, plan) { assert.throws(plan, /工作树内的文件|路径在工作树之外/); },
    },
    {
      name: '改名、删除、暂存、分支提交、未跟踪及旧扩展名解析',
      files: {
        [TARGET_CRON]: "const gone = require('../../fixtures/old'); import '../../fixtures/中文 新.mjs'; import '../../fixtures/staged.mjs';",
        [TARGET_LOCALS]: "import '../../fixtures/committed.mjs'; import '../../fixtures/renamed.js';",
        'fixtures/old.js': 'module.exports = 1;\n', 'fixtures/staged.mjs': '', 'fixtures/committed.mjs': '',
      },
      mutate(root) {
        fixtureWrite(root, 'fixtures/committed.mjs', 'export const committed = true;\n');
        fixtureGit(root, 'add', 'fixtures/committed.mjs');
        fixtureGit(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'branch change');
        fixtureWrite(root, 'fixtures/renamed.js', readFileSync(path.join(root, 'fixtures/old.js'), 'utf8'));
        rmSync(path.join(root, 'fixtures/old.js'));
        fixtureWrite(root, 'fixtures/staged.mjs', 'export const staged = true;\n');
        fixtureGit(root, 'add', 'fixtures/staged.mjs');
        fixtureWrite(root, 'fixtures/中文 新.mjs', 'export const added = true;\n');
      },
      check(root, plan) {
        const result = plan();
        assert.notEqual(result.head, result.base);
        assert.deepEqual(result.matches.find(({ suite }) => suite === 'cron-budget').chain, ['fixtures/old.js', TARGET_CRON]);
        assert.deepEqual(result.matches.find(({ suite }) => suite === 'selection').chain, ['fixtures/committed.mjs', TARGET_LOCALS]);
        fixtureWrite(root, 'fixtures/中文 新.mjs', 'export const added = false;\n');
        assert.throws(result.verify, /中文 新\.mjs/);
      },
    },
    {
      name: '已知静态边和重叠动态路径同时生效',
      files: {
        [TARGET_CRON]: "import '../../fixtures/opaque/item.mjs';",
        [TARGET_RETRIGGER]: 'const name = "item"; import(\x60../../fixtures/opaque/$' + '{name}.mjs\x60);',
        'fixtures/opaque/item.mjs': 'export const val = 1;\n',
      },
      mutate(root) { fixtureWrite(root, 'fixtures/opaque/item.mjs', 'export const val = 2;\n'); },
      check(root, plan) {
        const result = plan();
        assert.ok(result.groups.find(({ suite }) => suite === 'cron-budget').files.includes(TARGET_CRON));
        assert.deepEqual(result.groups.find(({ suite }) => suite === 'retrigger-counter'), { suite: 'retrigger-counter', files: [TARGET_RETRIGGER], reasons: [] });
        // Named, the reader is explicit and has no match; unnamed, its chain marks the dynamic hop.
        const unnamed = planTargetedFiles(root, 'cron-budget', new Set(), { platform: 'win32' });
        assert.deepEqual(unnamed.matches.find(({ suite }) => suite === 'retrigger-counter').chain, ['fixtures/opaque/item.mjs', TARGET_RETRIGGER + '（动态加载）']);
      },
    },
    {
      name: '跨目录动态导入有静态引用者时仍补齐登记边和读取者套件',
      files: {
        [governance]: `await import(pathToFileURL(path.join(ROOT, '${capacity}')).href);`,
        [resourceGate]: "import '../src/host-capacity.mjs';",
        [TARGET_CRON]: 'const moduleUrl = getModuleUrl(); await import(moduleUrl);',
        [capacity]: 'export const capacity = 1;\n',
      },
      mutate(root) { fixtureWrite(root, capacity, 'export const capacity = 2;\n'); },
      check(root, plan) {
        const { matches, groups } = plan();
        assert.deepEqual({
          governance: matches.find(({ file }) => file === governance)?.chain,
          staticReader: matches.find(({ file }) => file === resourceGate)?.chain,
          opaque: groups.find(({ suite }) => suite === 'cron-budget')?.files.includes(TARGET_CRON),
          opaqueChain: matches.find(({ file }) => file === TARGET_CRON)?.chain,
        }, { governance: [capacity, governance], staticReader: [capacity, resourceGate], opaque: true, opaqueChain: [capacity, TARGET_CRON + '（动态加载）'] });
      },
    },
    {
      name: '资源静态边只覆盖所属套件，拼接读取补边且保留其他套件兜底',
      files: {
        [standard]: '{}', [unknownResource]: '{}',
        [resourceGate]: `new URL('../../../${standard}', import.meta.url);`,
        [governance]: "fs.readFileSync(path.join(ROOT, 'config', 'node-governance-standard.json'));",
        [pythonReader]: 'STANDARD = (ROOT / "config" / "node-governance-standard.json").read_text()\n',
        [TARGET_CRON]: `new URL('../../${unknownResource}', import.meta.url);`,
        [TARGET_RETRIGGER]: "readFileSync(path.join(ROOT, 'scripts', 'ci', 'fixtures', 'retrigger-counter', NAME));",
      },
      mutate(root) {
        for (const file of [standard, unknownResource]) fixtureWrite(root, file, '{"updated":true}');
      },
      check(root, plan) {
        const { matches, groups } = plan();
        const chain = (reader) => matches.find(({ file }) => file === reader)?.chain;
        assert.deepEqual([chain(resourceGate), chain(governance), chain(pythonReader)],
          [[standard, resourceGate], [standard, governance], [standard, pythonReader]]);
        assert.match(groups.find(({ suite }) => suite === 'retrigger-counter').reasons.join(' '), /other\.json.*缺少/);
        assert.deepEqual(groups.find(({ suite }) => suite === 'resident-node').reasons.filter((reason) => reason.includes(standard)), []);
      },
    },
    {
      name: '反引号 require 和静态导入都找到省略扩展名的 CommonJS 文件',
      files: {
        [TARGET_CRON]: "import '../../fixtures/reader.cjs';",
        [TARGET_LOCALS]: "import '../../fixtures/shared.js';",
        'fixtures/reader.cjs': 'require(`./shared`);',
        'fixtures/shared.js': 'module.exports = 1;\n',
      },
      mutate(root) { fixtureWrite(root, 'fixtures/shared.js', 'module.exports = 2;\n'); },
      check(root, plan) {
        const { matches } = plan();
        assert.deepEqual(matches.find(({ file }) => file === TARGET_CRON)?.chain,
          ['fixtures/shared.js', 'fixtures/reader.cjs', TARGET_CRON]);
        assert.deepEqual(matches.find(({ file }) => file === TARGET_LOCALS)?.chain, ['fixtures/shared.js', TARGET_LOCALS]);
      },
    },
    {
      name: '未知配置使用全仓兜底并报告其他平台',
      files: {},
      mutate(root) { fixtureWrite(root, 'fixtures/unknown.json', '{}'); },
      check(root, plan) {
        const result = plan();
        assert.deepEqual(result.groups.map(({ suite }) => suite), ['retrigger-counter']);
        assert.match(result.deferred.find(({ suite }) => suite === 'whimwren-cloud').reasons.join(' '), /全仓 \*\*/);
      },
    },
    {
      name: '说明文档与零差异保留点名',
      files: {},
      mutate(root) { fixtureWrite(root, 'README.md', '说明。\n'); },
      check(root, plan) {
        assert.deepEqual(plan().groups, [{ suite: 'retrigger-counter', files: [TARGET_RETRIGGER], reasons: [] }]);
        rmSync(path.join(root, 'README.md'));
        assert.deepEqual(plan().matches, []);
      },
    },
    {
      name: '本地基准引用丢失时拒绝规划',
      files: {},
      mutate(root) { fixtureGit(root, 'update-ref', '-d', 'refs/remotes/origin/main'); },
      check(root, plan) { assert.throws(plan, /refs\/remotes\/origin\/main/); },
    },
  ];
  for (const { name, files, mutate, check } of cases) {
    await t.test(name, async (child) => {
      const root = mkdtempSync(path.join(os.tmpdir(), 'whimwren-reverse-deps-plan-'));
      child.after(() => removeTestDirectory(root));
      for (const [file, source] of Object.entries({ ...TARGET_EXPANSIONS, [TARGET_SELECTOR]: 'export const SUITE_COMMANDS = {};\n',
        [TARGET_RETRIGGER]: '', ...files })) fixtureWrite(root, file, source);
      fixtureBase(root);
      await mutate(root, child);
      check(root, () => planTargetedFiles(root, 'retrigger-counter', new Set([TARGET_RETRIGGER]), { platform: 'win32' }));
    });
  }
});

// Task 976a131c: a file both a trusted command and an old tree's whole command list is planned once, by the trusted one.
test('--run-files plans a file once when an old tree command lists it too', (t) => {
  const { root, change } = candidateSelector(t);
  const kept = 'tests/kept.test.mjs';
  const oldOnly = 'tests/old-only.test.mjs';
  const trusted = { cwd: '.', argv: ['node', '--test', kept] };
  const old = { cwd: '.', argv: ['node', '--test', '--test-concurrency=1', kept, oldOnly] };
  change('retrigger-counter', [trusted, old]);
  mkdirSync(path.join(root, 'tests'), { recursive: true });
  writeFileSync(path.join(root, kept), '');
  writeFileSync(path.join(root, oldOnly), '');
  const commands = [...selection.requiredCommands('retrigger-counter', root)];
  assert.equal(commands.length, 2);
  assert.equal(commands[1].expanded, true);
  assert.equal(commands[1].files, undefined, 'the old tree command is added whole');
  const { steps } = selection.planFiles('retrigger-counter', { root, files: [kept, oldOnly], env: {} });
  assert.deepEqual(steps.map((step) => step.argv), [
    trusted.argv,
    ['node', '--test', '--test-concurrency=1', oldOnly],
  ], 'kept runs once via the trusted command, oldOnly runs once via the old tree command');
});

test('run-files: a unittest module name counts as its file, so the components tests can be named by path', () => {
  const { calls, spawn } = spawnRecorder();
  assert.equal(executeSuite('components', { root: ROOT, env: {}, spawn, log, files: ['tests/test_whimwren_version_check.py'] }), 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args.slice(-3), ['-m', 'unittest', 'tests.test_whimwren_version_check']);
});

// --run-files: point-in-time reproduction of named test files through the same suite command.
const RESIDENT_DIR = 'work/independent-ci-resident-v1';

const spawnRecorder = (status = 0) => {
  const calls = [];
  const spawn = (command, args, options) => { calls.push({ command, args, cwd: options.cwd }); return { status }; };
  return { calls, spawn };
};

const spawnForbidden = () => { throw new Error('no command may start'); };

test('run-files 1: resident-node runs only the named file with the CI command shape', () => {
  const all = readdirSync(path.join(ROOT, RESIDENT_DIR, 'test')).filter((name) => name.endsWith('.test.mjs')).sort();
  assert.ok(all.length > 1);
  const { calls, spawn } = spawnRecorder();
  assert.equal(executeSuite('resident-node', { root: ROOT, env: {}, spawn, log, files: [`${RESIDENT_DIR}/test/${all[0]}`] }), 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['--test', `test/${all[0]}`]);
  assert.equal(calls[0].cwd, path.join(ROOT, RESIDENT_DIR));
});

test('run-files 2: a file the suite does not run is refused with the accepted range, nothing starts', () => {
  const lines = [];
  assert.equal(executeSuite('resident-node', { root: ROOT, env: {}, spawn: spawnForbidden, log: (line) => lines.push(line),
    files: ['scripts/ci/ci-required-selection.test.mjs'] }), 2);
  assert.match(lines.join('\n'), /scripts\/ci\/ci-required-selection\.test\.mjs/);
  assert.match(lines.join('\n'), new RegExp(`${RESIDENT_DIR}/test/`));
});

test('run-files 3: a file that does not exist is refused, nothing starts', () => {
  const lines = [];
  assert.equal(executeSuite('resident-node', { root: ROOT, env: {}, spawn: spawnForbidden, log: (line) => lines.push(line),
    files: [`${RESIDENT_DIR}/test/no-such-file.test.mjs`] }), 2);
  assert.match(lines.join('\n'), /no-such-file\.test\.mjs/);
  assert.equal(executeSuite('resident-node', { root: ROOT, env: {}, spawn: spawnForbidden, log, files: [] }), 2, 'no files named');
  assert.equal(executeSuite('resident-node', { root: ROOT, env: {}, spawn: spawnForbidden, log, files: ['../outside.test.mjs'] }), 2);
});

test('run-files 4: resident-python discovers the named file only and skips the other directory', () => {
  const named = readdirSync(path.join(ROOT, RESIDENT_DIR, 'test')).find((name) => /^test_.*\.py$/.test(name));
  const { calls, spawn } = spawnRecorder();
  assert.equal(executeSuite('resident-python', { root: ROOT, env: {}, spawn, log, files: [`${RESIDENT_DIR}/test/${named}`] }), 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args.slice(-5), ['discover', '-s', 'test', '-p', named]);
  assert.equal(calls[0].cwd, path.join(ROOT, RESIDENT_DIR));
});

test('run-files 5: validators, lint, typecheck and build are skipped; the test runner flags stay', () => {
  const governance = readdirSync(path.join(ROOT, 'scripts/ci/self-hosted/node-governance')).find((name) => name.endsWith('.test.mjs'));
  const node = spawnRecorder();
  assert.equal(executeSuite('node-governance', { root: ROOT, env: {}, spawn: node.spawn, log,
    files: [`scripts/ci/self-hosted/node-governance/${governance}`] }), 0);
  assert.equal(node.calls.length, 1);
  assert.ok(!node.calls.some((call) => call.args.some((arg) => /validate_node_profiles/.test(arg))));

  const unit = unitTestFiles(cloudAppPath(ROOT))[0];
  const cloud = spawnRecorder();
  assert.equal(executeSuite('whimwren-cloud', { root: ROOT, env: {}, spawn: cloud.spawn, log, platform: 'linux',
    readReportFile: () => JSON.stringify({ type: 'summary', counts: {}, success: true }), files: [`apps/whimwren-cloud/${unit}`] }), 0);
  assert.equal(cloud.calls.length, 1);
  assert.ok(cloud.calls[0].args.includes(unit));
  assert.ok(!cloud.calls.some((call) => ['lint', 'typecheck', 'build', 'ledger:verify'].some((word) => call.args.includes(word))));

  const guarded = SUITE_COMMANDS['production-schema'].find((command) => command.argv.includes('--test-force-exit')).argv.at(-1);
  const schema = spawnRecorder();
  assert.equal(executeSuite('production-schema', { root: ROOT, env: {}, spawn: schema.spawn, log, files: [`apps/whimwren-cloud/${guarded}`] }), 0);
  const kept = schema.calls.find((call) => call.args.includes(guarded));
  assert.ok(kept.args.includes('--test-force-exit'));
  assert.ok(kept.args.some((arg) => arg.startsWith('--test-concurrency=')));
  assert.ok(!kept.args.includes('tests/production-schema-drift.test.mjs'));
});

test('run-files 6: known failures count only for the named files', (t) => {
  const a = 'scripts/ci/whimwren-work-admission.test.mjs';
  const b = 'scripts/ci/merge-admission-policy.test.mjs';
  const entry = (file) => ({ file, path: ['old'], fingerprint: '2'.repeat(16), reason: 'r' });
  const known = { 'admission-self-tests': [entry(a), entry(b)] };
  const summary = { type: 'summary', counts: {}, success: true };
  const report = (events) => () => events.map((event) => JSON.stringify(event)).join('\n');
  const abs = (file) => path.join(ROOT, file);
  const lines = [];
  // Its own runner temporary directory, not the job's (f44b11aa).
  const temp = mkdtempSync(path.join(os.tmpdir(), 'run-files-6-'));
  t.after(() => removeTestDirectory(temp));
  const first = spawnRecorder(0);
  assert.equal(executeSuite('admission-self-tests', { root: ROOT, env: { RUNNER_TEMP: temp }, spawn: first.spawn, quarantine: asQuarantine(known), files: [a],
    log: (line) => lines.push(line), readReportFile: report([{ type: 'pass', file: abs(a), path: ['old'] }, summary]) }), 0);
  assert.ok(first.calls[0].args.includes(a) && !first.calls[0].args.includes(b));
  assert.ok(!lines.some((line) => line.includes(b)), 'the entry of the file that did not run is not reported');
  const second = spawnRecorder(1);
  assert.equal(executeSuite('admission-self-tests', { root: ROOT, env: { RUNNER_TEMP: temp }, spawn: second.spawn, quarantine: asQuarantine(known), files: [a], log,
    readReportFile: report([{ type: 'fail', file: abs(a), path: ['new one'], fingerprint: '3'.repeat(16) }, summary]) }), 1);
});

test('run-files 7: command line refuses GitHub Actions and a missing file list and documents itself', () => {
  const run = (args, env = {}) => spawnSync(process.execPath, ['scripts/ci/ci-required-selection.mjs', ...args],
    { cwd: ROOT, encoding: 'utf8', env: { ...process.env, GITHUB_ACTIONS: '', ...env } });
  const ci = run(['--run-files', 'retrigger-counter', 'scripts/ci/retrigger-counter.test.mjs'], { GITHUB_ACTIONS: 'true' });
  assert.equal(ci.status, 2);
  assert.match(ci.stdout + ci.stderr, /GITHUB_ACTIONS/);
  const none = run(['--run-files', 'retrigger-counter']);
  assert.equal(none.status, 2);
  assert.match(none.stdout + none.stderr, /run-files/);
  assert.equal(run(['--run-files', 'no-such-suite', 'x.test.mjs']).status, 2);
  const help = run(['--help']);
  assert.match(help.stdout, /--run-files <suite> <file>/);
});

// run-files 9/9a/9b/10/11 随 slotFixture 移回 ci-required-selection.test.mjs（返修 09841669 第 2 点：留债）。

// R2 review (11-21): database tests named to whimwren-cloud were refused with a list of what whimwren-cloud runs, and
// migration-verify was refused as an unknown suite; production-schema runs them, and nothing said so.
test('run-files 12: a refused file names the suite that runs it or why none does; a check name names its suites', async () => {
  const lines = [];
  const db = cloudPathIn(ROOT, 'apps/whimwren-cloud/tests/storage-semantic-recovery-db.test.mjs');
  const uncovered = cloudPathIn(ROOT, 'apps/whimwren-cloud/tests/p5-real-postgres.test.mjs');
  assert.equal(await selection.runSuite('whimwren-cloud', { root: ROOT, env: {}, log: (line) => lines.push(line), files: [db, uncovered] }), 2);
  const text = lines.join('\n');
  assert.match(text, new RegExp(`--run-files production-schema ${db}`));
  assert.match(text, /p5-real-postgres\.test\.mjs: no required suite runs it \(scripts\/ci\/ci-uncovered-tests\.json/);
  const check = spawnSync(process.execPath, ['scripts/ci/ci-required-selection.mjs', '--run-files', 'migration-verify', db],
    { cwd: ROOT, encoding: 'utf8', env: { ...process.env, GITHUB_ACTIONS: '' } });
  assert.equal(check.status, 2);
  assert.match(check.stdout + check.stderr, /migration-verify is a required check, not a suite; its suites: production-schema/);
});

// Rework 09841669 point 1: the OPAQUE_SCOPES key names the file that holds an unscoped-scope dynamic load (the helper.mjs
// import of ci-required-selection.test.mjs); it must not move to a new test file with the cases. The gate's affected plan
// runs planTargetedFiles, and a stale key throws there (exit 2) even though --only-named runs never reach it.
test('定向规划不抛：真实 OPAQUE_SCOPES 对四个选择器测试文件各规划一次（返修 09841669）', async () => {
  const { planTargetedFiles, OPAQUE_SCOPES } = await import('./check-tests-covered.mjs');
  for (const file of ['scripts/ci/ci-required-selection.test.mjs', 'scripts/ci/ci-required-selection-runfiles.test.mjs',
    'scripts/ci/ci-required-selection-shard.test.mjs', 'scripts/ci/ci-required-selection-slots.test.mjs']) {
    const plan = planTargetedFiles(ROOT, 'selection', new Set([file]), { opaqueScopes: OPAQUE_SCOPES });
    assert.ok(plan, file);
  }
});

// PR-E #1715: a test that reads its package directory (path.join(here, '..')) makes that directory a graph node. The
// nested-document scan (names) read every node as a file and threw "依赖不是工作树内的文件" for the directory, so any
// nested .md under work/independent-ci-resident-v1/ (not README, not docs/) failed planning. A directory is no file input,
// but the suite that reads it reads every file under it: a nested .md inside the directory selects that suite (the
// naming-vocabulary test walks the resident package), one outside the directory does not.
test('定向规划：嵌套文档在读取包目录的测试的目录内才选中该套件（PR-E #1715）', async (t) => {
  const { planTargetedFiles } = await import('./check-tests-covered.mjs');
  const outside = 'work/actions-hosted-migration/independent-ci-v1/NOTES.md';
  const plan = (nested) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'whimwren-nested-doc-dir-'));
    t.after(() => removeTestDirectory(root));
    for (const [file, source] of Object.entries({
      ...TARGET_EXPANSIONS,
      [TARGET_SELECTOR]: 'export const SUITE_COMMANDS = {};\n',
      [TARGET_BUDGET]: '',
      [targetShard(1)]: "const RESIDENT = fileURLToPath(new URL('..', import.meta.url));\nreaddirSync(RESIDENT);\n",
      [nested]: '设计。\n',
    })) fixtureWrite(root, file, source);
    fixtureBase(root);
    fixtureWrite(root, nested, '设计。\n加一行。\n');
    return planTargetedFiles(root, 'resident-node', new Set([targetShard(1)]), { platform: 'linux' });
  };
  const reasons = (result, nested) => result.groups.filter((group) => group.suite === 'resident-node')
    .flatMap((group) => group.reasons).filter((reason) => reason.startsWith(nested + ' '));
  const inside = TARGET_RESIDENT + '/DESIGN.md';
  assert.equal(reasons(plan(inside), inside).length, 1, '包目录内的嵌套 .md 应选中读该目录的 resident-node');
  assert.deepEqual(reasons(plan(outside), outside), [], '包目录之外的嵌套 .md 不应选中 resident-node');
});

// b954fe78 (PLAN-b954fe78-repo-guards-20261214 方案 A): whole-repository static guards (REPO_GUARD_TESTS) run with every
// --run-prepush and after every --run-files, whatever file was named, so a new test that a guard rejects (#1757:
// assigning to the stdout writer) is red locally, not a CI round later.
const GUARD_OUTPUT_CAPTURE = 'scripts/ci/test-output-capture.test.mjs';
const BAD_TEST = 'unrelated/bad-capture.test.mjs';
// Spelled in two parts so that this file is not itself what the guard rejects.
const BAD_TEST_TEXT = "import test from 'node:test';\ntest('x', () => { process.stdout." + "write = () => true; });\n";

// The guard's own registered exception must exist in the tree, and the entry-count test needs a file to count.
const GUARD_EXCEPTION = 'apps/whimwren-cloud/tests/migration-ledger.test.mjs';
const swallowing = "import test from 'node:test';\ntest('y', () => { process.stdout." + "write = () => true; });\n";

function guardTree(t, { bad }) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'whimwren-repo-guards-'));
  t.after(() => removeTestDirectory(root));
  fixtureWrite(root, GUARD_OUTPUT_CAPTURE, readFileSync(path.join(ROOT, GUARD_OUTPUT_CAPTURE), 'utf8'));
  fixtureWrite(root, GUARD_EXCEPTION, swallowing);
  fixtureWrite(root, 'scripts/ci/local-suite-slots.test.mjs', "import test from 'node:test';\ntest('one', () => {});\n");
  copyToolchain(root);
  for (const name of ['ci-required-selection.mjs', ...selection.SELECTOR_IMPORTS.filter((file) => file.endsWith('.mjs')), 'check-tests-covered.mjs']) {
    fixtureWrite(root, `scripts/ci/${name}`, readFileSync(path.join(ROOT, 'scripts/ci', name), 'utf8'));
  }
  fixtureWrite(root, TARGET_RETRIGGER, "import test from 'node:test';\ntest('named', () => {});\n");
  if (bad) fixtureWrite(root, BAD_TEST, BAD_TEST_TEXT);
  fixtureBase(root);
  return root;
}

test('b954fe78 a: REPO_GUARD_TESTS is one list, every entry is a node --test command in PREPUSH_COMMANDS, and runPrepush names the guard a new test breaks', (t) => {
  assert.ok(Array.isArray(selection.REPO_GUARD_TESTS) && selection.REPO_GUARD_TESTS.length >= 2, 'REPO_GUARD_TESTS is exported');
  assert.ok(selection.REPO_GUARD_TESTS.includes(GUARD_OUTPUT_CAPTURE));
  assert.ok(selection.REPO_GUARD_TESTS.includes('scripts/ci/main-entry-realpath.test.mjs'));
  const prepush = selection.PREPUSH_COMMANDS.map((command) => command.argv.join(' '));
  for (const file of selection.REPO_GUARD_TESTS) {
    assert.equal(prepush.filter((line) => line === `node --test ${file}`).length, 1, `${file} is in PREPUSH_COMMANDS exactly once`);
  }
  const root = guardTree(t, { bad: true });
  const lines = [];
  const output = [];
  const spawn = (file, args, options) => {
    const result = spawnSync(file, args, { cwd: options.cwd, env: options.env, stdio: 'pipe', encoding: 'utf8' });
    output.push(String(result.stdout), String(result.stderr));
    return result;
  };
  const commands = selection.PREPUSH_COMMANDS.filter((command) => command.argv.join(' ') === `node --test ${GUARD_OUTPUT_CAPTURE}`);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const status = selection.runPrepush(root, { env, spawn, commands, log: (line) => lines.push(String(line)) });
  assert.equal(status, 1, lines.join('\n'));
  assert.ok(lines.some((line) => line.includes(`prepush 红：(.) node --test ${GUARD_OUTPUT_CAPTURE}`)), lines.join('\n'));
  assert.ok(output.join('\n').includes(BAD_TEST), 'the guard names the file that breaks it');
  const clean = [];
  assert.equal(selection.runPrepush(guardTree(t, { bad: false }), { env, spawn, commands, log: (line) => clean.push(String(line)) }), 0, clean.join('\n'));
});

test('b954fe78 b: --run-files with an unrelated named test still runs the repo guards: a bad new test is exit 1 naming the guard; without it exit 0', (t) => {
  const env = { ...process.env, GITHUB_ACTIONS: '' };
  delete env.NODE_TEST_CONTEXT;
  const runFiles = (root) => {
    const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts/ci/ci-required-selection.mjs'), '--run-files', 'retrigger-counter',
      TARGET_RETRIGGER, '--only-named', '--root', root], { encoding: 'utf8', env });
    return { status: result.status, text: `${result.stdout}${result.stderr}` };
  };
  const red = runFiles(guardTree(t, { bad: true }));
  assert.equal(red.status, 1, red.text);
  assert.ok(red.text.includes(`node --test ${GUARD_OUTPUT_CAPTURE}`), red.text);
  assert.ok(red.text.includes(BAD_TEST), red.text);
  const green = runFiles(guardTree(t, { bad: false }));
  assert.equal(green.status, 0, green.text);
});

test('b954fe78 c: withRepoGuards runs the guards after a red run too, lists both, keeps the guard red as 1; interrupted runs skip them; a guard that did not run is not a red', async () => {
  const once = async (ran, guarded, { files = true } = {}) => {
    const events = [];
    const status = await selection.withRepoGuards('TREE', async () => { events.push('run'); return ran; }, {
      log: (line) => events.push(`log ${line}`),
      guards: (root) => { events.push(`guards ${root}`); return guarded; },
    });
    return { status, events, text: events.join('\n') };
  };
  for (const [ran, guarded, expected, called] of [[0, 0, 0, true], [0, 1, 1, true], [1, 0, 1, true], [1, 1, 1, true], [2, 1, 2, true],
    [selection.LOCAL_TIMEOUT_EXIT, 1, selection.LOCAL_TIMEOUT_EXIT, true], [130, 1, 130, false],
    [0, null, 0, true], [0, selection.PREPUSH_ERROR_EXIT, 0, true]]) {
    const result = await once(ran, guarded);
    assert.equal(result.status, expected, `${ran}/${guarded}: ${result.text}`);
    assert.deepEqual(result.events.slice(0, 1), ['run']);
    assert.equal(result.events.includes('guards TREE'), called, `${ran}/${guarded}: ${result.text}`);
  }
  const redBoth = await once(1, 1);
  assert.match(redBoth.text, /全仓守卫/);
});

test('b954fe78 d: findUnregisteredRepoScans names a whole-repository scanning test that is in neither list, and finds none in the real tree', (t) => {
  assert.equal(typeof selection.findUnregisteredRepoScans, 'function');
  assert.deepEqual(selection.findUnregisteredRepoScans(ROOT), []);
  const root = mkdtempSync(path.join(os.tmpdir(), 'whimwren-repo-scan-'));
  t.after(() => removeTestDirectory(root));
  const list = 'ls-' + 'files'; // spelled so that this file is not itself a whole-repository scan
  const wide = `import { execFileSync } from 'node:child_process';\nexecFileSync('git', ['${list}', '-z'], {});\n`;
  const narrow = `import { execFileSync } from 'node:child_process';\nexecFileSync('git', ['${list}', '-z', '--', 'scripts'], {});\n`;
  const walk = "import fs from 'node:fs';\nfs.readdir" + "Sync(REPO_ROOT, { recursive: true });\n";
  fixtureWrite(root, 'scripts/ci/new-wide.test.mjs', wide);
  fixtureWrite(root, 'scripts/ci/new-narrow.test.mjs', narrow);
  fixtureWrite(root, 'scripts/ci/new-walk.test.mjs', walk);
  fixtureWrite(root, GUARD_OUTPUT_CAPTURE, wide);
  fixtureBase(root);
  assert.deepEqual(selection.findUnregisteredRepoScans(root), ['scripts/ci/new-walk.test.mjs', 'scripts/ci/new-wide.test.mjs']);
});

test('a plan made before the application suite was renamed runs the renamed suite; no other argument changes', () => {
  assert.deepEqual(selection.plannedArgv(['--run', 'clued-cloud', '--root', '.', '--shard', '1/2']), ['--run', 'whimwren-cloud', '--root', '.', '--shard', '1/2']);
  assert.deepEqual(selection.plannedArgv(['--run-files', 'clued-cloud', 'clued-cloud']), ['--run-files', 'whimwren-cloud', 'clued-cloud']);
  assert.deepEqual(selection.plannedArgv(['--run', 'selection', '--root', 'clued-cloud']), ['--run', 'selection', '--root', 'clued-cloud']);
  assert.deepEqual(selection.plannedArgv(['--run', 'clued-cloud', '--root', '.', '--shard', '2/3', '--shard-plan', 'clued-cloud-tests']),
    ['--run', 'whimwren-cloud', '--root', '.', '--shard', '2/3', '--shard-plan', 'whimwren-cloud-tests']);
  assert.deepEqual(selection.plannedArgv(['--check', 'ci-suites', '--root', 'clued-cloud-tests']), ['--check', 'ci-suites', '--root', 'clued-cloud-tests']);
  assert.deepEqual(['clued-cloud', 'whimwren-cloud', 'selection'].map(selection.plannedSuite), ['whimwren-cloud', 'whimwren-cloud', 'selection']);
  assert.deepEqual(selection.appDependencies(['clued-cloud']), selection.appDependencies(['whimwren-cloud']));
});
