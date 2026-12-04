import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const checkout = fileURLToPath(new URL('../../../../', import.meta.url));
const app = 'apps/clued-cloud';
const migrations = `${app}/supabase/migrations`;
const acceptDoorTest = `${app}/tests/owner-grants-fleet-accept-door-db.test.mjs`;
const deliveryTest = `${app}/tests/fleet-delivery-release-db.test.mjs`;
const tests = [acceptDoorTest, deliveryTest];
// 描述候选库全局状态（如匿名可调函数的闭世界清单）的共用夹具：回放树取候选提交的，与迁移同源；上一代调用方测试原样不动。
export const SHARED_FIXTURES = [`${app}/tests/worker-gateway-caller-fixture.mjs`];
const sha = /^[0-9a-f]{40}$/;
export const PREVIOUS_INTERFACE_TIMEOUT_MS = 12 * 60_000;

// 同时散列路径、模式与实际 blob 字节，Windows 和 Linux 对同一提交得出同一摘要。
export function migrationTreeDigest(commit, root = checkout) {
  if (!sha.test(commit)) throw new Error('FLEET_PREVIOUS_TEST_SUBJECT_REFUSED');
  const raw = execFileSync('git', ['ls-tree', '-rz', commit, '--', migrations], { cwd: root, maxBuffer: 4 << 20 });
  if (!raw.length) throw new Error('FLEET_PREVIOUS_MIGRATIONS_MISSING');
  const objects = raw.toString('utf8').slice(0, -1).split('\0').map(record => {
    const match = /^\d{6} blob ([0-9a-f]{40})\t/.exec(record);
    if (!match) throw new Error('FLEET_PREVIOUS_MIGRATIONS_INVALID');
    return match[1];
  });
  const blobs = execFileSync('git', ['cat-file', '--batch'], { cwd: root, input: objects.join('\n') + '\n', maxBuffer: 64 << 20 });
  return createHash('sha256').update(raw).update(blobs).digest('hex');
}

// 顶层导出名；夹具只用 export const/function/class 与 export { } 两种写法。
export function exportNames(source) {
  const names = new Set();
  for (const m of source.matchAll(/^export\s+(?:async\s+)?(?:function\s*\*?|const|let|var|class)\s*([A-Za-z_$][\w$]*)/gm)) names.add(m[1]);
  if (/^export\s+default\b/m.test(source)) names.add('default');
  for (const m of source.matchAll(/^export\s*\{([^}]*)\}/gm)) {
    for (const part of m[1].split(',')) { const name = part.trim().split(/\s+as\s+/).pop(); if (name) names.add(name); }
  }
  return names;
}

// 选择器把测试结果写在 stdout，execFile 的报错只带命令行与 stderr。失败时带出：退出码，node 测试自带的“failing tests”
// 汇总（失败用例名与断言原文），选择器每条失败命令的判定行，以及 stdout、stderr 的末尾几行；:: 开头的工作流命令行不带出。
export function replayFailureDetail({ code, signal, stdout = '', stderr = '' } = {}) {
  const lines = text => String(text).replace(/\r\n/g, '\n').split('\n').filter(line => line.trim() && !line.startsWith('::'));
  const out = lines(stdout);
  const failing = [...String(stdout).replace(/\r\n/g, '\n').matchAll(/^✖ failing tests:\n[\s\S]*?(?=^::|(?![\s\S]))/gm)]
    .flatMap(match => lines(match[0]));
  const verdicts = out.filter(line => /^[\w-]+: .+ exited \d+$/.test(line));
  return [`选择器退出 ${code ?? '?'}${signal ? `（信号 ${signal}）` : ''}`,
    ...new Set([...failing, ...verdicts, ...out.slice(-5), ...lines(stderr).slice(-5)])].join('\n');
}

function replaceDeliveryFixtureBlock(source, legacy, fixed) {
  const legacyParts = source.split(legacy);
  const fixedCount = source.split(fixed).length - 1;
  if (legacyParts.length === 2 && fixedCount === 0) return legacyParts.join(fixed);
  if (legacyParts.length === 1 && fixedCount === 1) return source;
  throw new Error('FLEET_PREVIOUS_DELIVERY_FIXTURE_REFUSED');
}

// Run the prior commit's assertions against isolated PostgreSQL initialized with
// the candidate commit's migrations and shared fixtures. Repair known caller-test fixtures only in the replay tree.
export async function previousInterfaceCheck({ commit, previous, timeoutMs, root = checkout, testReader }) {
  if (!sha.test(commit) || !sha.test(previous.commit) || commit === previous.commit) throw new Error('FLEET_PREVIOUS_TEST_SUBJECT_REFUSED');
  const stage = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-previous-interfaces-'));
  const tree = path.join(stage, 'tree');
  const signal = AbortSignal.timeout(Math.min(timeoutMs, PREVIOUS_INTERFACE_TIMEOUT_MS));
  // The isolated cluster and old test code receive no publisher credentials or
  // database configuration. The selector prepares locked dependencies in the staged checkout.
  const allowed = /^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|HOME|USERPROFILE|LOCALAPPDATA|PROGRAMDATA|PUBLIC|TEMP|TMP|TMPDIR|LANG|LC_ALL)$/i;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => allowed.test(name)));
  const options = { cwd: root, env, signal, windowsHide: true, maxBuffer: 4 * 1024 * 1024 };
  try {
    await exec('git', ['merge-base', '--is-ancestor', previous.commit, commit], options);
    await exec('git', ['clone', '--shared', '--no-checkout', '--no-tags', '--template=',
      '--config', 'core.longpaths=true', '--', root, tree], options);
    const stagedOptions = { ...options, cwd: tree };
    await exec('git', ['checkout', '--detach', previous.commit], stagedOptions);
    await exec('git', ['update-ref', 'refs/remotes/origin/main', commit], stagedOptions);
    // 仅替换工作树中的迁移，连同候选提交删除的文件一起处理。索引仍供上一代演练读取其源文件清单。
    await exec('git', ['restore', `--source=${commit}`, '--worktree', '--', migrations], stagedOptions);
    // 共用夹具同样取候选的，仅工作树。候选须保留上一代的全部导出名，否则上一代测试读不了：缺的一次报全。
    const shared = [];
    const missing = [];
    for (const file of SHARED_FIXTURES) {
      let before;
      try { before = await fs.readFile(path.join(tree, file), 'utf8'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; continue; }
      const listed = (await exec('git', ['ls-tree', '--name-only', commit, '--', file], stagedOptions)).stdout.trim();
      const after = listed ? (await exec('git', ['show', `${commit}:${file}`], stagedOptions)).stdout : '';
      const have = exportNames(after);
      for (const name of exportNames(before)) if (!have.has(name)) missing.push(`${file}:${name}`);
      shared.push(file);
    }
    if (missing.length) throw new Error(`FLEET_PREVIOUS_SHARED_FIXTURE_EXPORT_MISSING ${missing.join(', ')}`);
    if (shared.length) await exec('git', ['restore', `--source=${commit}`, '--worktree', '--', ...shared], stagedOptions);
    const files = [];
    for (const file of tests) {
      try { if ((await fs.lstat(path.join(tree, file))).isFile()) files.push(file); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (!files.length) throw new Error('FLEET_PREVIOUS_TESTS_MISSING');
    if (files.includes(acceptDoorTest)) {
      // 历史夹具在创建后不足 1 毫秒读回时仍可能处于待确认。只修正临时回放树中这条已知的夹具 SQL。
      const fixture = path.join(tree, acceptDoorTest);
      const source = await fs.readFile(fixture, 'utf8');
      const fixtureEnd = '\n      where id=$1`, [lapsed.request_id]);';
      const legacy = "update clued_private.owner_requests_v1 set expires_at=greatest(created_at+interval '1 millisecond',clock_timestamp())";
      const stable = `update clued_private.owner_requests_v1 set
      created_at=statement_timestamp()-interval '2 seconds',
      expires_at=statement_timestamp()-interval '1 second'`;
      const fixed = source.replace(legacy + fixtureEnd, stable + fixtureEnd);
      if (fixed !== source) await fs.writeFile(fixture, fixed);
    }
    if (files.includes(deliveryTest)) {
      const fixture = path.join(tree, deliveryTest);
      const source = await fs.readFile(fixture, 'utf8');
      const lifecycle = "    . ${quote(path.join(ps, 'package-lifecycle.ps1'))}\n";
      const context = "    $ctx = @{ repository='fixture/repo'; machine='FIXTURE'; operatorSid='S-1-5-21-1-2-3-1001'; action='Install';\n";
      const inventory = `    # 维护 RPC 夹具使用无残留的宿主机事实与内存中的节点连接。
    function Get-FleetInventory { @{ complete=$true; residue=@(); unknown=@(); wsl=@() } }
    function Get-FleetProductPaths { }
    function Get-FleetServices { }
    function Get-FleetFirewallRules { }
    function Save-FleetConnectionCarriers { }
`;
      const isolated = replaceDeliveryFixtureBlock(source, lifecycle + context, lifecycle + inventory + context);
      // 原夹具只模拟 Source，生命周期收口还校验模拟安装回执。
      const install = "      if ($step -ceq 'install') { $v.installed = @{sourceSha256=$v.sourceSha256";
      const fixed = replaceDeliveryFixtureBlock(isolated, install + '} }',
        install + "; receiptSha256=${quote(sha('new Windows receipt'))}} }");
      // 20261129172000 起状态里的重装资格只是提示，占用由实际摘牌入口复核；旧断言按占用即无资格写成。
      const occupied = "      assert.equal((await reserve()).reinstall_eligible, false, '已被重装操作占用的摘牌不再分发新许可');\n";
      const hinted = "      assert.equal((await reserve()).reinstall_eligible, true, '重装资格提示仍由实际摘牌入口复核');\n";
      const hasMigration = async name => {
        try { await fs.access(path.join(tree, migrations, name)); return true; }
        catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
      };
      const hintRoute = await hasMigration('20261129172000_fleet_legacy_reinstall_route_v1.sql');
      const hintedSource = hintRoute && fixed.includes(occupied) ? replaceDeliveryFixtureBlock(fixed, occupied, hinted) : fixed;
      // 20261130150000 起重装不分代：已为同一目标摘牌的节点换一个操作再摘牌不算冲突；第 35 代旧断言按冲突写成。
      const conflict = "      await assert.rejects(maintenance(db.anon, primary, request(90), sha('fixture-primary')),\n" +
        "        /fleet_maintenance_operation_conflict/, '同一目标不允许另一个操作抢占已有摘牌');\n";
      const redrain = "      assert.equal((await maintenance(db.anon, primary, request(90), sha('fixture-primary'))).operation_id, id(90),\n" +
        "        '重装不分代：已为同一目标摘牌换一个操作再摘牌不算冲突');\n";
      const redrained = await hasMigration('20261130150000_train_executor_v1.sql') && hintedSource.includes(conflict)
        ? replaceDeliveryFixtureBlock(hintedSource, conflict, redrain) : hintedSource;
      // 20261204200000 起收件人行不含托管执行者，登记快照里没有它这一行；第 36 代旧断言按“在登记里、排除原因为不在收件范围”写成。
      const listedExecutor = "  const row = (await registry()).find(item => item.id === hx.id);\n" +
        "  assert.equal(row.recipientExclusion, 'FLEET_RECIPIENT_INACTIVE', JSON.stringify(row));\n";
      const unlistedExecutor = "  // 20261204200000 起收件人行就不含托管执行者（任务 51ef72f2）：登记快照里没有它这一行。\n" +
        "  assert.equal((await registry()).find(item => item.id === hx.id), undefined, '托管执行者那一行进了登记快照');\n";
      const replayed = await hasMigration('20261204200000_fleet_package_nodes_exclude_executor_v1.sql') && redrained.includes(listedExecutor)
        ? replaceDeliveryFixtureBlock(redrained, listedExecutor, unlistedExecutor) : redrained;
      if (replayed !== source) await fs.writeFile(fixture, replayed);
    }
    let stdout;
    try {
      ({ stdout } = await exec(process.execPath, [path.join(root, 'scripts/ci/ci-required-selection.mjs'),
        '--root', tree, '--run-files', 'production-schema', ...files, '--only-named',
        ...(testReader === undefined ? [] : ['--runtime-reader', testReader])], options));
    } catch (error) {
      if (signal.aborted || error.stdout === undefined) throw error;
      throw new Error(`FLEET_PREVIOUS_TESTS_FAILED\n${replayFailureDetail(error)}`, { cause: error });
    }
    // A command that selected nothing (or skipped its test) is never a pass.
    if (!/^ℹ pass [1-9][0-9]*$/m.test(stdout) || !/^ℹ skipped 0$/m.test(stdout) || /^ℹ (?:skipped|cancelled) [1-9]/m.test(stdout)) {
      throw new Error('FLEET_PREVIOUS_TESTS_NOT_EXECUTED');
    }
    return { status: 'PASS', commit, previousCommit: previous.commit, migrationsSha256: migrationTreeDigest(commit, root), files };
  } finally {
    await fs.rm(stage, { recursive: true, force: true, maxRetries: 3 });
  }
}
