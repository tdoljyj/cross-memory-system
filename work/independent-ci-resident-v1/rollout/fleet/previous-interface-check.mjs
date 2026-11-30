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
const gatewayFixture = `${app}/tests/worker-gateway-caller-fixture.mjs`;
const targetedAdmission = 'clued_ci_targeted_admission_v1(text,jsonb)';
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

function replaceDeliveryFixtureBlock(source, legacy, fixed, refused = 'FLEET_PREVIOUS_DELIVERY_FIXTURE_REFUSED') {
  const legacyParts = source.split(legacy);
  const fixedCount = source.split(fixed).length - 1;
  if (legacyParts.length === 2 && fixedCount === 0) return legacyParts.join(fixed);
  if (legacyParts.length === 1 && fixedCount === 1) return source;
  throw new Error(refused);
}

// Run the prior commit's assertions against isolated PostgreSQL initialized with
// the candidate commit's migrations. Repair known fixtures only in the replay tree.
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
    const files = [];
    for (const file of tests) {
      try { if ((await fs.lstat(path.join(tree, file))).isFile()) files.push(file); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (!files.length) throw new Error('FLEET_PREVIOUS_TESTS_MISSING');
    try {
      // 20261130153000 起新增匿名入口 clued_ci_targeted_admission_v1；旧夹具的匿名授权清单按“已安装才期望”补上这一项，其余逐项不变。
      const fixture = path.join(tree, gatewayFixture);
      const source = await fs.readFile(fixture, 'utf8');
      const fleetAccept = "  const fleetAccept = (await db.query('select to_regprocedure($1) is not null present', ['public.' + FLEET_ACCEPT_STATUS_SIGNATURE])).rows[0].present;\n";
      const anonymous = `  const anonymous = [...CI_SIGNATURES, ...(self ? [CONNECTION_SELF_SIGNATURE] : []), ...(lifecycle ? [PR_LIFECYCLE_REPORT_SIGNATURE] : []),
    ...(fleetAccept ? [FLEET_ACCEPT_STATUS_SIGNATURE] : [])`;
      const legacy = fleetAccept + anonymous + '].sort();\n';
      const fixed = fleetAccept
        + `  const targeted = (await db.query('select to_regprocedure($1) is not null present', ['public.${targetedAdmission}'])).rows[0].present;\n`
        + anonymous + `, ...(targeted ? ['${targetedAdmission}'] : [])].sort();\n`;
      // 当前夹具已自带这一项（常量名不同），不再改写。
      const replayed = source.includes('TARGETED_ADMISSION_SIGNATURE') ? source
        : replaceDeliveryFixtureBlock(source, legacy, fixed, 'FLEET_PREVIOUS_GATEWAY_FIXTURE_REFUSED');
      if (replayed !== source) await fs.writeFile(fixture, replayed);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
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
      let hintRoute = true;
      try { await fs.access(path.join(tree, migrations, '20261129172000_fleet_legacy_reinstall_route_v1.sql')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; hintRoute = false; }
      const replayed = hintRoute && fixed.includes(occupied) ? replaceDeliveryFixtureBlock(fixed, occupied, hinted) : fixed;
      if (replayed !== source) await fs.writeFile(fixture, replayed);
    }
    const { stdout } = await exec(process.execPath, [path.join(root, 'scripts/ci/ci-required-selection.mjs'),
      '--root', tree, '--run-files', 'production-schema', ...files, '--only-named',
      ...(testReader === undefined ? [] : ['--runtime-reader', testReader])], options);
    // A command that selected nothing (or skipped its test) is never a pass.
    if (!/^ℹ pass [1-9][0-9]*$/m.test(stdout) || !/^ℹ skipped 0$/m.test(stdout) || /^ℹ (?:skipped|cancelled) [1-9]/m.test(stdout)) {
      throw new Error('FLEET_PREVIOUS_TESTS_NOT_EXECUTED');
    }
    return { status: 'PASS', commit, previousCommit: previous.commit, migrationsSha256: migrationTreeDigest(commit, root), files };
  } finally {
    await fs.rm(stage, { recursive: true, force: true, maxRetries: 3 });
  }
}
