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
import { ROOT, TARGET_ACCEPTANCE, TARGET_EXPANSIONS, TARGET_FLEET, TARGET_PUBLISH_FIXTURE, TARGET_RESIDENT, TARGET_RETRIGGER, asQuarantine, candidateSelector, fixtureBase, fixtureGit, fixtureWrite, log, slotFixture, targetShard, waitForSlotFixture } from './ci-required-selection-fixtures.mjs';

const TARGET_SELECTOR = 'scripts/ci/ci-required-selection.mjs';

const TARGET_CRON = 'scripts/ci/check-cron-budget.test.mjs';

const TARGET_BUDGET = 'scripts/ci/ci-required-selection-budget.test.mjs';

const TARGET_LOCALS = 'scripts/ci/local-verify.test.mjs';

test('定向 #1362：选择器改动补跑预算测试的同套引用者', async (t) => {
  const { planTargetedFiles } = await import('./check-tests-covered.mjs');
  const root = mkdtempSync(path.join(os.tmpdir(), 'clued-reverse-deps-1362-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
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

  // clued-cloud 也收录这两个测试，显式使用 Linux 规划可在所有宿主上检查相同的套件和文件。
  const plan = () => planTargetedFiles(root, 'selection', new Set([TARGET_BUDGET]), { platform: 'linux' });
  const before = plan();
  assert.deepEqual(before.groups, [{ suite: 'selection', files: [TARGET_BUDGET], reasons: [] }]);
  assert.deepEqual(before.matches, []);

  fixtureWrite(root, TARGET_SELECTOR, selector + '// revised readReport shape\n');
  const after = plan();
  const files = [TARGET_BUDGET, TARGET_LOCALS];
  assert.deepEqual(after.groups, [
    { suite: 'clued-cloud', files, reasons: [] },
    { suite: 'selection', files, reasons: [] },
  ]);
  assert.deepEqual(after.matches.map(({ suite, chain }) => [suite, ...chain]), [
    ['clued-cloud', TARGET_SELECTOR, TARGET_BUDGET],
    ['clued-cloud', TARGET_SELECTOR, TARGET_LOCALS],
    ['selection', TARGET_SELECTOR, TARGET_LOCALS],
  ]);
});

test('定向跨套件：两跳、环和多条路径只执行每个入口一次，第二组的失败保留', async (t) => {
  const marksDir = mkdtempSync(path.join(os.tmpdir(), 'clued-reverse-deps-cross-'));
  t.after(() => rmSync(marksDir, { recursive: true, force: true }));
  const marks = path.join(marksDir, 'ran');
  const mark = (label) => "import { appendFileSync } from 'node:fs'; appendFileSync(" + JSON.stringify(marks) + ", '" + label + "\\n');\n";
  const run = slotFixture(t)('two-groups', { mode: '--run-files', suite: 'cron-budget', named: [TARGET_CRON],
    extraFiles: {
      ...TARGET_EXPANSIONS,
      [TARGET_CRON]: "import '../../fixtures/outer.mjs';\n" + mark('cron'),
      [TARGET_RETRIGGER]: "import('../../fixtures/outer.mjs'); import '../../fixtures/second.mjs';\n" + mark('retrigger') + "throw Error('SECOND_SUITE_FAILURE');",
      'fixtures/outer.mjs': "import './inner.mjs';\n",
      'fixtures/inner.mjs': "export * from './root.mjs'; import './outer.mjs';\n",
      'fixtures/second.mjs': "import './root.mjs';\n",
      'fixtures/root.mjs': 'export const before = true;\n',
    },
    prepare(root) {
      fixtureBase(root);
      fixtureWrite(root, 'fixtures/root.mjs', 'export const before = false;\n');
    } });
  assert.deepEqual(await run.done, [1, null], run.output());
  assert.deepEqual(readFileSync(marks, 'utf8').trim().split('\n'), ['cron', 'retrigger']);
  assert.match(run.output(), /cron-budget.*退出 0[\s\S]+retrigger-counter.*退出 1/);
  assert.match(run.output(), /fixtures\/root\.mjs -> fixtures\/second\.mjs -> scripts\/ci\/retrigger-counter\.test\.mjs/);
  assert.match(run.output(), /SECOND_SUITE_FAILURE/);
});

test('定向缺边：候选独有套件的 npm run 命令实际执行', { skip: process.platform !== 'win32' }, async (t) => {
  const run = slotFixture(t)('candidate-npm', { mode: '--run-files', body: '', extraFiles: {
    ...TARGET_EXPANSIONS,
    [TARGET_SELECTOR]: "export const SUITES = { 'ci-suites': { 'fixture-candidate-npm': ['fixtures/**'] } };\n" +
      "export const SUITE_COMMANDS = { 'fixture-candidate-npm': [{ cwd: '.', argv: ['npm', 'run', 'verify-fixture'] }] };",
    '.npmrc': 'cache=${TEMP}/npm-cache\n',
    'package.json': JSON.stringify({ scripts: { 'verify-fixture': 'node verify-fixture.cjs' } }),
    'verify-fixture.cjs': "if (require('./fixtures/unknown.json').updated) console.log('CANDIDATE_NPM_EXECUTED');\n",
    'fixtures/unknown.json': '{}',
  }, prepare(root) {
    fixtureBase(root);
    fixtureWrite(root, 'fixtures/unknown.json', '{"updated":true}');
  } });
  assert.deepEqual(await run.done, [0, null], run.output());
  assert.match(run.output(), /^CANDIDATE_NPM_EXECUTED$/m);
});

test('定向规划边界', async (t) => {
  const { planTargetedFiles } = await import('./check-tests-covered.mjs');
  const fleetJson = TARGET_FLEET + '/fixtures/clued-decision-mutate-3bc571a6.json';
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
      mutate(root, child) {
        const external = mkdtempSync(path.join(os.tmpdir(), 'clued-reverse-deps-external-'));
        child.after(() => rmSync(external, { recursive: true, force: true }));
        fixtureWrite(external, 'outside.mjs', '');
        rmSync(path.join(root, 'outside'), { recursive: true });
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
        assert.match(result.deferred.find(({ suite }) => suite === 'clued-cloud').reasons.join(' '), /全仓 \*\*/);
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
    await t.test(name, (child) => {
      const root = mkdtempSync(path.join(os.tmpdir(), 'clued-reverse-deps-plan-'));
      child.after(() => rmSync(root, { recursive: true, force: true }));
      for (const [file, source] of Object.entries({ ...TARGET_EXPANSIONS, [TARGET_SELECTOR]: 'export const SUITE_COMMANDS = {};\n',
        [TARGET_RETRIGGER]: '', ...files })) fixtureWrite(root, file, source);
      fixtureBase(root);
      mutate(root, child);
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
  assert.equal(executeSuite('components', { root: ROOT, env: {}, spawn, log, files: ['tests/test_clued_version_check.py'] }), 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args.slice(-3), ['-m', 'unittest', 'tests.test_clued_version_check']);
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

  const unit = unitTestFiles(path.join(ROOT, 'apps/clued-cloud'))[0];
  const cloud = spawnRecorder();
  assert.equal(executeSuite('clued-cloud', { root: ROOT, env: {}, spawn: cloud.spawn, log, platform: 'linux',
    readReportFile: () => JSON.stringify({ type: 'summary', counts: {}, success: true }), files: [`apps/clued-cloud/${unit}`] }), 0);
  assert.equal(cloud.calls.length, 1);
  assert.ok(cloud.calls[0].args.includes(unit));
  assert.ok(!cloud.calls.some((call) => ['lint', 'typecheck', 'build', 'ledger:verify'].some((word) => call.args.includes(word))));

  const guarded = SUITE_COMMANDS['production-schema'].find((command) => command.argv.includes('--test-force-exit')).argv.at(-1);
  const schema = spawnRecorder();
  assert.equal(executeSuite('production-schema', { root: ROOT, env: {}, spawn: schema.spawn, log, files: [`apps/clued-cloud/${guarded}`] }), 0);
  const kept = schema.calls.find((call) => call.args.includes(guarded));
  assert.ok(kept.args.includes('--test-force-exit'));
  assert.ok(kept.args.some((arg) => arg.startsWith('--test-concurrency=')));
  assert.ok(!kept.args.includes('tests/production-schema-drift.test.mjs'));
});

test('run-files 6: known failures count only for the named files', (t) => {
  const a = 'scripts/ci/clued-work-admission.test.mjs';
  const b = 'scripts/ci/merge-admission-policy.test.mjs';
  const entry = (file) => ({ file, path: ['old'], fingerprint: '2'.repeat(16), reason: 'r' });
  const known = { 'admission-self-tests': [entry(a), entry(b)] };
  const summary = { type: 'summary', counts: {}, success: true };
  const report = (events) => () => events.map((event) => JSON.stringify(event)).join('\n');
  const abs = (file) => path.join(ROOT, file);
  const lines = [];
  // Its own runner temporary directory, not the job's (f44b11aa).
  const temp = mkdtempSync(path.join(os.tmpdir(), 'run-files-6-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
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

test('run-files 9: the named test file decides the exit code in a real run', async (t) => {
  const start = slotFixture(t);
  const red = start('red', { mode: '--run-files', body: 'throw new Error("fails before the fix");\n' });
  assert.deepEqual(await red.done, [1, null]);
  assert.match(red.output(), /scripts\/ci\/retrigger-counter\.test\.mjs/);
  assert.match(red.output(), /不是套件结论/);
  const green = start('green', { mode: '--run-files', body: 'process.exitCode = 0;\n' });
  assert.deepEqual(await green.done, [0, null]);
  assert.match(green.output(), /不是套件结论/);
});

// The base is the commit read when the run starts (CI_BASE_SHA: plan.base). Another worktree's fetch moves the shared
// refs/remotes/origin/main while the tests run; that is not an input of this run and must not turn a result into exit 2.
const fixtureCommitIdentity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];

const advanceOriginMain = (root) => {
  const next = fixtureGit(root, ...fixtureCommitIdentity, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'fetched main');
  fixtureGit(root, 'update-ref', 'refs/remotes/origin/main', next);
};

for (const onlyNamed of [false, true]) {
  test(`run-files 9a${onlyNamed ? ' --only-named' : ''}: origin/main fetched forward during the run keeps the test result`,
    { skip: onlyNamed && process.platform !== 'win32' }, async (t) => {
      const start = slotFixture(t);
      for (const [name, fail, code] of [['main-moved-green', false, 0], ['main-moved-red', true, 1]]) {
        const run = start(name + (onlyNamed ? '-only' : ''), { mode: '--run-files', onlyNamed, fail });
        await waitForSlotFixture(run, run.ready);
        advanceOriginMain(run.root);
        run.release();
        assert.deepEqual(await run.done, [code, null], run.output());
        assert.doesNotMatch(run.output(), /输入已变/);
      }
    });
}

test('run-files 9b: HEAD moved, named bytes changed or a file added during the run still exits 2', async (t) => {
  const start = slotFixture(t);
  const changes = {
    'head-moved': (root) => fixtureGit(root, ...fixtureCommitIdentity, 'commit', '--quiet', '--no-gpg-sign', '--allow-empty', '-m', 'moved'),
    'bytes-changed': (root) => fixtureWrite(root, 'scripts/ci/retrigger-counter.test.mjs', '// changed\n'),
    'file-added': (root) => fixtureWrite(root, 'scripts/ci/added-during-run.txt', 'new\n'),
  };
  for (const [name, change] of Object.entries(changes)) {
    const run = start(name, { mode: '--run-files' });
    await waitForSlotFixture(run, run.ready);
    change(run.root);
    run.release();
    assert.deepEqual(await run.done, [2, null], name + '\n' + run.output());
    assert.match(run.output(), /输入已变，请重算/, name);
  }
});

test('run-files 10: only the named file of a multi-file suite reaches the worker and runs', async (t) => {
  const start = slotFixture(t);
  const marker = (name) => `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(name)}, '');
`;
  const run = start('multi', { mode: '--run-files', suite: 'ci-deps-entry', named: ['scripts/ci/ci-deps.test.mjs'],
    extraFiles: { 'scripts/ci/ci-deps.test.mjs': marker('ran-named'), 'scripts/ci/check-ci-deps-entry.test.mjs': marker('ran-other') } });
  assert.deepEqual(await run.done, [0, null]);
  assert.ok(existsSync(path.join(run.root, 'ran-named')), 'the named file ran');
  assert.ok(!existsSync(path.join(run.root, 'ran-other')), 'the other file of the suite did not run');
});

// R2 review (11-21): a database test named for a local targeted run, in a fresh worktree, failed on its first import
// (ERR_MODULE_NOT_FOUND): nothing gave the checkout the application's dependencies, which CI installs in the job and
// local-verify links from its store. The entry links them from that same store before the run.
test('run-files 11: a local run links the application dependencies a fresh checkout lacks before its database test runs', async (t) => {
  const start = slotFixture(t);
  const home = mkdtempSync(path.join(os.tmpdir(), 'clued-run-files-deps-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const packageJson = JSON.stringify({ name: 'fixture-app', private: true, dependencies: { 'fixture-dep': '1.0.0' } });
  const lock = JSON.stringify({ name: 'fixture-app', lockfileVersion: 3, packages: { '': {}, 'node_modules/fixture-dep': { version: '1.0.0' } } });
  const { dependencyKey } = await import('./local-verify.mjs');
  // A store local-verify installed for this lockfile: complete, nothing to install or rebuild.
  const ready = path.join(home, 'node_modules', dependencyKey({ lock: Buffer.from(lock), packageJson: Buffer.from(packageJson) }));
  const dep = path.join(ready, 'node_modules', 'fixture-dep');
  mkdirSync(dep, { recursive: true });
  writeFileSync(path.join(dep, 'package.json'), JSON.stringify({ name: 'fixture-dep', version: '1.0.0', main: 'index.js' }));
  writeFileSync(path.join(dep, 'index.js'), 'module.exports = 42;\n');
  writeFileSync(path.join(ready, 'package-lock.json'), lock);
  writeFileSync(path.join(ready, 'complete'), '');
  const file = 'apps/clued-cloud/tests/ci-scan-start-native-db.test.mjs';
  const run = start('deps', { mode: '--run-files', suite: 'production-schema', named: [file], extraEnv: { CLUED_LOCAL_VERIFY_HOME: home },
    extraFiles: { 'apps/clued-cloud/package.json': packageJson, 'apps/clued-cloud/package-lock.json': lock,
      [file]: "import assert from 'node:assert/strict';\nimport value from 'fixture-dep';\nassert.equal(value, 42);\n" } });
  assert.deepEqual(await run.done, [0, null], run.output());
  assert.equal(realpathSync(path.join(run.root, 'apps/clued-cloud/node_modules')), realpathSync(path.join(ready, 'node_modules')));
});

// R2 review (11-21): database tests named to clued-cloud were refused with a list of what clued-cloud runs, and
// migration-verify was refused as an unknown suite; production-schema runs them, and nothing said so.
test('run-files 12: a refused file names the suite that runs it or why none does; a check name names its suites', async () => {
  const lines = [];
  const db = 'apps/clued-cloud/tests/storage-semantic-recovery-db.test.mjs';
  const uncovered = 'apps/clued-cloud/tests/work-claims-ci-queue-assist-db.test.mjs';
  assert.equal(await selection.runSuite('clued-cloud', { root: ROOT, env: {}, log: (line) => lines.push(line), files: [db, uncovered] }), 2);
  const text = lines.join('\n');
  assert.match(text, new RegExp(`--run-files production-schema ${db}`));
  assert.match(text, /work-claims-ci-queue-assist-db\.test\.mjs: no required suite runs it \(scripts\/ci\/ci-uncovered-tests\.json/);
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
