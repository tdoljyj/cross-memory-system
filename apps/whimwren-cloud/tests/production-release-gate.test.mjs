import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { settleProjectionLag, verifyReleaseState } from '../scripts/production-release-gate.mjs';
import { verifyProductionRenewRateLimits } from '../scripts/verify-production-renew-rate-limits.mjs';

const baseline = JSON.parse(await readFile(new URL(
  '../scripts/production-release-baseline.json', import.meta.url), 'utf8'));
const sourceSql = await readFile(new URL(
  `../supabase/migrations/${baseline.source_migration}`, import.meta.url), 'utf8');
const migrationFiles = (await readdir(new URL('../supabase/migrations/', import.meta.url)))
  .filter((name) => name.endsWith('.sql'));
const postBaselineMigrationFiles = migrationFiles.filter((name) =>
  name.slice(0, 14) > baseline.source_migration.slice(0, 14));
const postBaselineMigrationSources = Object.fromEntries(await Promise.all(
  postBaselineMigrationFiles.map(async (name) => [name, await readFile(new URL(
    `../supabase/migrations/${name}`, import.meta.url), 'utf8')])));
const productionWorkflow = await readFile(new URL(
  '../../../.github/workflows/whimwren-cloud-production-release.yml', import.meta.url), 'utf8');
// One job's text: from its key to the next job's key (task 57445713: the rollback job follows the release job).
const jobText = (id) => productionWorkflow.split(`\n  ${id}:\n`)[1]?.split(/\n {2}[\w-]+:\n/)[0] ?? '';
const productionReleaseJob = jobText('release');
const productionRollbackJob = jobText('rollback');
// The release job's own concurrency group: the first key of the job, under its one comment line.
const RELEASE_JOB_GROUP = /\n  release:\r?\n    #[^\n]*\r?\n    concurrency:\r?\n      group: \$\{\{ (.+) \}\}\r?\n      cancel-in-progress: false\r?\n/;
const now = new Date('2026-09-23T05:12:49Z');
const OWNER = 'a'.repeat(64), OTHER = 'b'.repeat(64);

// The production workflow already runs this file in preflight and deploy modes.
// This file is on the release path, so it reads the configuration only through
// readWranglerConfig (the guard below); the script's own reading of the raw
// JSONC is what Wrangler's build command runs, so the test runs that script.
test('N1 production preflight requires both renewal rate limit bindings', async t => {
  const { readWranglerConfig } = await import('../scripts/projection-postflight.mjs');
  const parsed = await readWranglerConfig(fileURLToPath(new URL('../wrangler.production.jsonc', import.meta.url)));
  const script = spawnSync(process.execPath,
    [fileURLToPath(new URL('../scripts/verify-production-renew-rate-limits.mjs', import.meta.url))], { encoding: 'utf8' });
  assert.equal(script.status, 0, script.stderr);
  const config = verifyProductionRenewRateLimits(JSON.stringify(parsed));
  assert.equal(config.build.command,
    'node scripts/verify-production-oauth-config.mjs && node scripts/verify-production-renew-rate-limits.mjs && node scripts/production-release-gate.mjs --pre-deploy');
  for (const name of ['CI_RENEW_SOURCE_LIMIT', 'CI_RENEW_IDENTITY_LIMIT']) {
    await t.test(name, () => {
      const configWithoutBinding = {
        ...config,
        ratelimits: config.ratelimits.filter(binding => binding.name !== name),
        vars: { ...config.vars, [name]: 'not-a-rate-limit-binding' },
      };
      assert.throws(() => verifyProductionRenewRateLimits(
        '// Production bindings\n' + JSON.stringify(configWithoutBinding)), {
        message: `production_release_blocked:renew_rate_limit_binding_missing:${name}`,
      });
    });
  }
});

function healthy() {
  return {
    baseline, sourceSql, migrationFiles,
    migrationSources: { ...postBaselineMigrationSources }, changedPaths: [], now,
    history: [
      ...baseline.required_predecessors.map(([version, name]) => ({ version, name })),
      { version: baseline.production_history_version,
        name: baseline.production_history_name,
        statements: [sourceSql + baseline.production_statement_suffix] },
      ...postBaselineMigrationFiles.map((filename) => ({
        version: filename.slice(0, 14),
        name: filename.slice(15, -4),
        statements: [postBaselineMigrationSources[filename]],
      })),
    ],
    // 生产库的函数只在 whimwren_private 里（B5b 改名迁移），桩按新 schema 名回应 frontier 查询。
    frontierDefinition: 'select whimwren_private.mtpe_snapshot(p_binding.user_id)',
    watchdog: {
      observed_at: '2026-09-23T05:12:49Z',
      heartbeat: { last_result: 'idle', last_finished_at: '2026-09-23T05:11:59Z' },
      projections: [
        { tenant_key: OWNER, builder_served: true,
          projection_key: 'global.priority_frontier', job_status: 'completed',
          invalidation_revision: 94, resolved_through_revision: 94,
          stale_since: null, source_digest_status: 'match' },
        { tenant_key: OWNER, builder_served: true,
          projection_key: 'global.__aggregate__', job_status: 'completed',
          invalidation_revision: 181, resolved_through_revision: 181,
          stale_since: null, source_digest_status: 'match' },
      ],
    },
  };
}

test('production release accepts the verified 2026-09-23 migration alias and current projections', () => {
  assert.deepEqual(verifyReleaseState(healthy()), []);
});

test('release refuses an alias with different SQL or a second migration with missing history', () => {
  const state = healthy();
  state.history.find((row) => row.version === baseline.production_history_version)
    .statements = ['-- unrelated SQL'];
  state.migrationFiles = [...state.migrationFiles,
    '20260925120000_followup.sql'];
  state.migrationSources = { ...state.migrationSources,
    '20260925120000_followup.sql': 'select 1;' };
  assert.deepEqual(verifyReleaseState(state), [
    'production_baseline_sql_mismatch',
    'unapplied_or_mismatched_migration:20260925120000_followup.sql',
  ]);
});

test('a newly applied migration may have a generated production version only when name and SQL match', () => {
  const state = healthy();
  state.migrationFiles = [...state.migrationFiles, '20260925120000_followup.sql'];
  state.migrationSources = { ...state.migrationSources,
    '20260925120000_followup.sql': 'select 1;' };
  state.changedPaths = [{ status: 'A', path:
    'apps/whimwren-cloud/supabase/migrations/20260925120000_followup.sql' }];
  state.history.push({ version: '20260923060000', name: 'followup',
    statements: ['select 1;\r\n'] });
  assert.deepEqual(verifyReleaseState(state), []);
});

test('migration history may omit exactly one terminal LF recorded by the migration runner', () => {
  const state = healthy();
  state.migrationFiles = [...state.migrationFiles, '20260925120000_followup.sql'];
  state.migrationSources = { ...state.migrationSources,
    '20260925120000_followup.sql': 'select 1;\n' };
  state.changedPaths = [{ status: 'A', path:
    'apps/whimwren-cloud/supabase/migrations/20260925120000_followup.sql' }];
  state.history.push({ version: '20260923060000', name: 'followup',
    statements: ['select 1;'] });
  assert.deepEqual(verifyReleaseState(state), []);
});

test('release refuses a duplicate source-version migration row even with the expected name', () => {
  const state = healthy();
  state.history.push({ version: baseline.source_migration.slice(0, 14),
    name: baseline.production_history_name, statements: ['-- different SQL'] });
  assert.deepEqual(verifyReleaseState(state), ['source_version_conflict']);
});

// 任务 886e8669：B5b 改名迁移（20261217000000_whimwren_db_rename_expand_v1.sql）把 frontier 函数移到了
// whimwren_private，旧名 clued_private 没有它的包装，发布门按新名读库。定义检查在改名收缩前后都放行：新名写法
// 和旧名写法都通过，两者都不含才报 frontier_uses_old_selector（错误名不变）。
test('frontier 定义检查放行 whimwren_private 与旧名 clued_private 两种写法', () => {
  for (const definition of ['select whimwren_private.mtpe_snapshot(p_binding.user_id)',
    'select clued_private.mtpe_snapshot(p_binding.user_id)']) {
    const state = healthy();
    state.frontierDefinition = definition;
    assert.deepEqual(verifyReleaseState(state), [], definition);
  }
});

test('release refuses changed historical migrations and the old frontier selector', () => {
  const state = healthy();
  state.changedPaths = [{ status: 'M', path:
    'apps/whimwren-cloud/supabase/migrations/20260924110000_mtpe_universal_intake_auto_priority.sql' }];
  state.frontierDefinition = 'select old_unique_now_task()';
  assert.deepEqual(verifyReleaseState(state), [
    'historical_migration_changed:apps/whimwren-cloud/supabase/migrations/20260924110000_mtpe_universal_intake_auto_priority.sql',
    'frontier_uses_old_selector',
  ]);
});

test('release accepts a moved application directory and still refuses changed history', () => {
  const file = '20260101000000_bootstrap.sql';
  const current = 'apps/whimwren-cloud/supabase/migrations/';
  const earlier = 'apps/earlier-cloud/supabase/migrations/';
  const state = healthy();
  state.changedPaths = [{ status: 'R100', from: earlier + file, path: current + file }];
  assert.deepEqual(verifyReleaseState(state), []);
  for (const change of [
    { status: 'R099', from: earlier + file, path: current + file },
    { status: 'R100', from: earlier + file, path: current + '20260101000000_renamed.sql' },
    { status: 'R100', from: current + file, path: earlier + file },
    { status: 'D', path: earlier + file },
    { status: 'A', path: earlier + '20270101000000_elsewhere.sql' },
  ]) {
    state.changedPaths = [change];
    assert.deepEqual(verifyReleaseState(state), [`historical_migration_changed:${change.path}`], change.status);
  }
});

test('release CLI checks projection state before and after deployment', async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'release-gate-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'repo');
  const app = path.join(root, 'apps/whimwren-cloud');
  const scripts = path.join(app, 'scripts');
  const migrations = path.join(app, 'supabase/migrations');
  const ledger = path.join(app, 'supabase/ledger');
  const pg = path.join(app, 'node_modules/pg');
  for (const dir of [scripts, migrations, path.join(ledger, 'history-only'), pg]) {
    await mkdir(dir, { recursive: true });
  }
  for (const name of ['production-release-gate.mjs', 'migration-ledger.mjs']) {
    await copyFile(new URL(`../scripts/${name}`, import.meta.url), path.join(scripts, name));
  }
  await copyFile(new URL('./fixtures/production-release-pg.mjs', import.meta.url), path.join(pg, 'index.mjs'));
  const json = (file, value) => writeFile(file, JSON.stringify(value));
  await json(path.join(pg, 'package.json'), { main: 'index.mjs' });
  const git = (...args) => {
    const run = spawnSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd: root, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim();
  };
  const version = '20260101000000', name = 'bootstrap', sql = 'select 1;\n';
  const filename = `${version}_${name}.sql`;
  // The baseline commit holds the migration in an earlier application directory, moved afterwards.
  const earlier = path.join(root, 'apps/earlier-cloud/supabase/migrations');
  await mkdir(earlier, { recursive: true });
  await writeFile(path.join(earlier, filename), sql);
  git('init', '-b', 'main');
  git('add', '--force', '.');
  git('commit', '-qm', 'Create migration fixture');
  const sourceCommit = git('rev-parse', 'HEAD');
  git('mv', path.join(earlier, filename), path.join(migrations, filename));
  await json(path.join(scripts, 'production-release-baseline.json'), {
    contract: baseline.contract, source_commit: sourceCommit, source_migration: filename,
    source_sha256: createHash('sha256').update(sql).digest('hex'), required_predecessors: [],
    production_history_version: version, production_history_name: name, production_statement_suffix: '',
  });
  await json(path.join(ledger, 'production-history.json'), {
    contract: 'whimwren.production-migration-ledger.v1', history_through: version, row_count: 1,
    rows: [{ version, name, source: 'migrations/' + filename, transform: 'identical',
      statements_md5: createHash('md5').update(sql).digest('hex') }],
  });
  git('add', '.');
  git('commit', '-qm', 'Record release baseline and ledger');
  const db = path.join(temp, 'fixture.json');
  const reads = path.join(temp, 'reads');
  const evidence = path.join(temp, 'evidence.json');
  const key = 'global.priority_frontier';
  const history = [{ version, name, statements: [sql] }];
  const frontier = 'select whimwren_private.mtpe_snapshot()';
  const current = () => ({ ...healthy().watchdog, observed_at: new Date().toISOString(), heartbeat: null });
  const lag = (age, patch = {}) => {
    const snapshot = current();
    Object.assign(snapshot.projections[0], { invalidation_revision: 95, job_status: 'queued',
      stale_since: new Date(Date.now() - age).toISOString(), source_digest_status: 'not_applicable', ...patch });
    return snapshot;
  };
  const run = async (mode, snapshots, overrides = {}, dbName = 'WHIMWREN_ATTESTATION_DATABASE_URL') => {
    await rm(evidence, { force: true });
    await writeFile(reads, '');
    await json(db, { history, frontier, snapshots, reads, ...overrides });
    const result = spawnSync(process.execPath, [path.join(scripts, 'production-release-gate.mjs'),
      mode, '--evidence-out', evidence], { cwd: app, encoding: 'utf8', timeout: 25_000,
      env: { ...process.env, [dbName]: db, GITHUB_ACTIONS: 'true',
        GITHUB_SHA: git('rev-parse', 'HEAD'), GITHUB_REF: 'refs/heads/main' } });
    assert.ifError(result.error);
    return { ...result, reads: (await readFile(reads, 'utf8')).trim().split('\n').filter(Boolean).map(Number),
      receipt: result.status === 0 ? JSON.parse(await readFile(evidence, 'utf8')) : null };
  };
  const passed = result => assert.equal(result.status, 0, result.stderr);
  const blocked = (result, reason) => {
    assert.equal(result.status, 1, result.stdout);
    assert.ok(result.stderr.includes(reason), result.stderr);
  };
  await t.test('部署前接受缺失与陈旧的心跳', async () => {
    for (const heartbeat of [null, { last_result: 'idle', last_finished_at: now.toISOString() }]) {
      const result = await run('--pre-deploy', [{ ...current(), heartbeat }]);
      passed(result);
      assert.deepEqual(result.receipt.warnings, []);
      assert.equal(result.reads.length, 1);
    }
  });
  // Whimwren rename: the old CLUED_ATTESTATION_DATABASE_URL is no longer read; only the new name reaches the gate.
  await t.test('旧名 CLUED_ATTESTATION_DATABASE_URL 不再被读取', async () => {
    blocked(await run('--pre-deploy', [current()], {}, 'CLUED_ATTESTATION_DATABASE_URL'), 'attestation_database_url_missing');
  });
  await t.test('部署后投影追平且无心跳，立即通过', async () => {
    const snapshot = current();
    delete snapshot.heartbeat;
    snapshot.projections.unshift({ ...snapshot.projections[0], tenant_key: OTHER,
      builder_served: false, job_status: 'failed', invalidation_revision: 999 });
    const result = await run('--post-deploy', [snapshot]);
    passed(result);
    assert.equal(result.reads.length, 1);
    assert.equal(result.receipt.projection_revisions.length, 2);
    assert.deepEqual(result.receipt.projection_revisions.map(row => row.revision), [94, 181]);
    assert.ok(!JSON.stringify(result.receipt).includes('heartbeat'));
  });
  await t.test('部署后积压三十秒，十秒后原心跳下读取到追平状态', async () => {
    const result = await run('--post-deploy', [lag(30_000), current()]);
    passed(result);
    assert.equal(result.reads.length, 2);
    assert.ok(result.reads[1] - result.reads[0] >= 9900);
    assert.equal(result.receipt.projection_revisions[0].revision, 94);
  });
  await t.test('部署后超时、任务失败、摘要不符分别立即阻断', async () => {
    for (const [snapshot, code] of [
      [lag(301_000), 'projection_backlog_overdue'],
      [lag(30_000, { job_status: 'failed' }), 'projection_job_failed'],
      [current(), 'projection_digest_mismatch'],
    ]) {
      if (code === 'projection_digest_mismatch') snapshot.projections[0].source_digest_status = 'mismatch';
      const result = await run('--post-deploy', [snapshot]);
      blocked(result, code + ':' + key);
      assert.equal(result.reads.length, 1);
    }
  });
  await t.test('部署前同一积压只告警，凭据保留每个服务租户的状态', async () => {
    const snapshot = lag(301_000);
    snapshot.projections.push({ ...snapshot.projections[0], tenant_key: OTHER, job_status: 'failed' });
    const result = await run('--pre-deploy', [snapshot]);
    passed(result);
    assert.equal(result.reads.length, 1);
    for (const code of ['projection_backlog_overdue', 'projection_job_failed']) {
      assert.ok(result.stderr.includes('::warning::' + code + ':' + key), result.stderr);
      assert.ok(result.receipt.warnings.includes(code + ':' + key));
    }
    assert.equal(result.receipt.projection_revisions.length, 3);
    assert.ok(result.receipt.projection_revisions.some(row => row.tenant_key === OWNER &&
      row.stale_since === snapshot.projections[0].stale_since && row.resolved_through_revision === 94));
  });
  await t.test('迁移、账本、frontier 与快照故障在两种模式均立即阻断', async () => {
    for (const mode of ['--pre-deploy', '--post-deploy']) {
      for (const [overrides, errors] of [
        [{ history: [] }, ['production_baseline_sql_mismatch', 'ledger_row_not_in_production']],
        [{ history: [...history, { version: '20260102000000', name: 'unknown', statements: ['select 2;'] }] },
          ['production_row_not_in_repository']],
        [{ frontier: '' }, ['frontier_uses_old_selector']],
      ]) {
        const result = await run(mode, [lag(30_000)], overrides);
        for (const error of errors) blocked(result, error);
        assert.equal(result.reads.length, 1);
      }
      blocked(await run(mode, [null]), 'watchdog_unavailable');
      blocked(await run(mode, [{ ...current(), observed_at: now.toISOString() }]), 'watchdog_snapshot_not_fresh');
      blocked(await run(mode, [{ observed_at: new Date().toISOString() }]), 'watchdog_unavailable');
    }
  });
  await t.test('部署后必需键缺失、服务行重复或缺少服务标记均阻断', async () => {
    for (const mutate of [rows => rows.shift(), rows => rows.push({ ...rows[0] }),
      rows => { delete rows[0].builder_served; }]) {
      const snapshot = current();
      mutate(snapshot.projections);
      blocked(await run('--post-deploy', [snapshot]), 'projection_not_current:' + key);
    }
  });
  // Task 0acec439 (PLAN-projection-watchdog-20261204 §3, T2): the watchdog is
  // retired, so the gate reads only the snapshot. The fixture fails any read of
  // the old status function.
  await t.test('不读 watchdog 状态：凭据无该字段，日志无该行', async () => {
    for (const mode of ['--pre-deploy', '--post-deploy']) {
      const result = await run(mode, [current()]);
      passed(result);
      assert.equal(Object.hasOwn(result.receipt, 'projection_watchdog_status'), false);
      assert.equal(result.receipt.projection_revisions.length, 2);
      assert.doesNotMatch(result.stderr, /^projection_watchdog_status:/m);
    }
  });
});

test('积压始终未追平时只等三分钟，最后一帧的过期或失败立即生效', async () => {
  const key = 'global.priority_frontier';
  for (const outcome of ['pending', 'overdue', 'failed']) {
    let clock = now.getTime(), reads = 0;
    const snapshot = () => {
      const result = healthy().watchdog;
      result.observed_at = new Date(clock).toISOString();
      Object.assign(result.projections[0], { invalidation_revision: 95, source_digest_status: 'not_applicable',
        job_status: outcome === 'failed' && reads ? 'failed' : 'queued',
        stale_since: new Date(now.getTime() - (outcome === 'overdue' ? 290_000 : 30_000)).toISOString() });
      return result;
    };
    const state = await settleProjectionLag({ watchdog: snapshot(), now: () => clock,
      sleep: async ms => { assert.equal(ms, 10_000); clock += ms; },
      readWatchdog: async () => { reads++; return snapshot(); } });
    const code = outcome === 'failed' ? 'projection_job_failed' : 'projection_backlog_' + outcome;
    assert.equal(reads, outcome === 'pending' ? 18 : 1);
    assert.deepEqual(state.findings, [code + ':' + key]);
  }
});

test('release pg clients apply libpq sslmode semantics when the secret URL omits uselibpqcompat', async () => {
  const { libpqConnectionString } = await import('../scripts/production-release-gate.mjs');
  const { default: pg } = await import('pg');
  const sslOf = s => new pg.Client({ connectionString: s }).connectionParameters.ssl;
  const raw = 'postgresql://u:p@db.example:5432/postgres?sslmode=require';
  assert.notEqual(sslOf(raw).rejectUnauthorized, false);
  assert.equal(sslOf(libpqConnectionString(raw)).rejectUnauthorized, false);
  assert.notEqual(sslOf(libpqConnectionString('postgresql://u:p@db.example:5432/postgres?sslmode=verify-full')).rejectUnauthorized, false);
  const explicit = 'postgresql://u:p@db.example:5432/postgres?sslmode=require&uselibpqcompat=false';
  assert.equal(libpqConnectionString(explicit), explicit);
  assert.equal(libpqConnectionString('/tmp/fixture.json'), '/tmp/fixture.json');
  for (const file of ['../scripts/production-release-gate.mjs', '../scripts/verify-currentness-transport.mjs']) {
    const text = await readFile(new URL(file, import.meta.url), 'utf8');
    const clients = text.match(/new pg\.Client\(\{[^\n]*/g) || [];
    assert.ok(clients.length > 0, file);
    for (const call of clients) assert.match(call, /connectionString:\s*libpqConnectionString\(/, `${file}: ${call}`);
  }
});

test('发布门不依赖心跳，发布入口使用部署后状态模式', async () => {
  const gate = await readFile(new URL('../scripts/production-release-gate.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(gate, /heartbeat/i);
  const postflight = await readFile(new URL('../scripts/projection-postflight.mjs', import.meta.url), 'utf8');
  // The workflow reaches the gate's --post-deploy through the projection postflight.
  assert.match(productionWorkflow, /node scripts\/projection-postflight\.mjs/);
  assert.match(postflight, /production-release-gate\.mjs/);
  assert.match(postflight, /'--post-deploy'/);
  for (const caller of [productionWorkflow, postflight]) assert.doesNotMatch(caller, /--min-heartbeat-at/);
});

test('libpq tools get sslmode=require where the node-postgres URL says no-verify', () => {
  const scripts = [...productionWorkflow.matchAll(/node -e '((?:const|let) url[^']*)'/g)].map((m) => m[1]);
  // Capacity gate, backup, migration login role, apply, (release door v1) the deploy grant step, the fleet-accept door step, the
  // applied-history export and the preflight run's interface replay record.
  assert.equal(scripts.length, 8);
  for (const script of scripts) {
    const run = (value) => spawnSync(process.execPath, ['-e', script], {
      env: { ...process.env, WHIMWREN_ATTESTATION_DATABASE_URL: value, WHIMWREN_MIGRATION_DATABASE_URL: value },
      encoding: 'utf8',
    });
    const mapped = run('postgresql://u:p@db.example:5432/postgres?sslmode=no-verify&uselibpqcompat=true');
    assert.equal(mapped.status, 0, mapped.stderr);
    assert.equal(mapped.stdout, 'postgresql://u:p@db.example:5432/postgres?sslmode=require');
    const kept = run('postgresql://u:p@db.example:5432/postgres?sslmode=verify-full');
    assert.equal(kept.stdout, 'postgresql://u:p@db.example:5432/postgres?sslmode=verify-full');
  }
});

test('production backup mode encrypts and verifies the dump before removing plaintext', async () => {
  const backup = productionWorkflow.split(/\n      - name: /)
    .find((step) => step.startsWith('Create and verify encrypted pre-migration backup\n'));
  const publisher = await readFile(new URL('../scripts/verify-production-backup-scope.mjs', import.meta.url), 'utf8');
  assert.match(backup, /if: \$\{\{ \(inputs\.mode == 'backup' \|\| inputs\.mode == 'migrate'\) && steps\.backup_reuse\.outputs\.reuse != 'true' \}\}/);
  assert.match(backup, /secrets\.WHIMWREN_PRODUCTION_BACKUP_KEY/);
  assert.match(backup, /--user \"\$\(id -u\):\$\(id -g\)\"/);
  assert.match(backup, /searchParams\.delete\(\"uselibpqcompat\"\)/);
  assert.match(backup, /-e DATABASE_URL=\"\$database_url\"/);
  assert.match(backup, /node scripts\/verify-production-backup-scope\.mjs "\$backup_container" "\$backup_tmp"/);
  assert.match(publisher, /const toc = await runPg\('pg_restore', \['--list', dumpPath\]\)/);
  assert.match(publisher, /proof = verifyArchiveScope\(inventory, toc, undefined, schemas\)/);
  assert.match(publisher, /'exec pg_restore "\$@"'/);
  assert.match(publisher, /const proof = await createVerifiedBackup\(\{ session, runPg, dumpPath:/);
  assert.match(publisher, /fs\.writeFile\(path\.join\(scratch, 'scope-proof\.json'\), JSON\.stringify\(proof\)/);
  assert.match(backup, /scope_proof="\$backup_tmp\/scope-proof\.json"/);
  assert.match(backup, /if\(proof\.verified!==true\) throw new Error/);
  assert.match(backup, /scope_verification:proof/);
  assert.match(backup, /openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt/);
  assert.match(backup, /openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000/);
  assert.equal([...backup.matchAll(/-pass env:WHIMWREN_PRODUCTION_BACKUP_KEY/g)].length, 2);
  assert.match(backup, /backup_tmp=\$\(mktemp -d "\$RUNNER_TEMP\/whimwren-production-backup-XXXXXX"\)/);
  assert.match(backup, /verified_path="\$backup_tmp\//);
  assert.match(backup, /test "\$\(sha256sum "\$verified_path" \| cut -d' ' -f1\)" = "\$dump_sha256"/);
  assert.match(backup, /trap cleanup_plaintext EXIT/);
  assert.match(backup, /--filter "label=whimwren\.backup-scratch=\$backup_tmp"/);
  const stop = backup.indexOf('docker rm -f "$backup_container"');
  const cleanup = backup.indexOf('for plaintext in "$dump_path" "$verified_path" "$scope_proof"; do');
  const shred = backup.indexOf('shred -u -- "$plaintext"');
  const removeScratch = backup.indexOf('rmdir -- "$backup_tmp"');
  assert.ok(stop >= 0 && stop < cleanup && cleanup < shred && shred < removeScratch,
    'The owned producer must stop before plaintext and scratch are removed');
  assert.match(backup.slice(stop, cleanup), /\|\| cleanup_status=1[\s\S]*if \[ "\$cleanup_status" -ne 0 \]; then[\s\S]*exit 1/);
  assert.match(backup, /whimwren-production-pre-migration\.dump\.enc/);
  assert.doesNotMatch(productionWorkflow,
    /release-evidence\/whimwren-production-pre-migration\.dump\s*$/m);
});

test('production release deploys the PDF extractor Worker first and verifies the service binding after both deploys', async () => {
  // StorageNormalUse §4.5 (Owner decision 7210e5a5): the main Worker's PDF_EXTRACTOR binding names whimwren-storage-pdf.
  const steps = productionWorkflow.split(/\n      - /).slice(1);
  const index = (name) => steps.findIndex((step) => step.startsWith(`name: ${name}\n`));
  const build = index('Build exact Worker source'), extractor = index('Deploy Whimwren PDF extractor Worker'),
    main = index('Deploy Whimwren production Worker'), live = index('Wait until production serves this commit'),
    verify = index('Verify the PDF extractor service binding');
  assert.ok(build >= 0 && build < extractor && extractor < main && main < live && live < verify, JSON.stringify({ build, extractor, main, live, verify }));
  // Same deploy token and account as the main Worker; no vars, secrets or extra flags for the extractor.
  assert.match(steps[extractor], /CLOUDFLARE_API_TOKEN: \$\{\{ secrets\.WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2 \}\}/);
  assert.match(steps[extractor], /CLOUDFLARE_ACCOUNT_ID: \$\{\{ vars\.WHIMWREN_CLOUDFLARE_ACCOUNT_ID \}\}/);
  // b9f75f0e: the deploys spawn wrangler through the captured node and the
  // lockfile-installed CLI, never through npx or PATH.
  assert.match(steps[extractor], /\n        run: '"\$WHIMWREN_NODE_BIN" "\$GITHUB_WORKSPACE\/apps\/whimwren-cloud\/node_modules\/wrangler\/wrangler-dist\/cli\.js" deploy --config wrangler\.pdf-extractor\.jsonc'\n?$/);
  assert.match(steps[main], /"\$WHIMWREN_NODE_BIN" "\$GITHUB_WORKSPACE\/apps\/whimwren-cloud\/node_modules\/wrangler\/wrangler-dist\/cli\.js" deploy --config wrangler\.production\.jsonc --keep-vars/);
  assert.match(steps[verify], /\n        if: \$\{\{ inputs\.mode == 'deploy' \|\| inputs\.mode == 'release' \}\}\n/);
  assert.match(steps[verify], /node scripts\/verify-pdf-extractor\.mjs --evidence-out \.sites-runtime\/release-evidence\/pdf-extractor\.json/);
  assert.match(productionWorkflow, /release-evidence\/pdf-extractor\.json\n/);
  const buildScript = await readFile(new URL('../scripts/build-verified.sh', import.meta.url), 'utf8');
  assert.match(buildScript, /scripts\/build-pdf-extractor\.mjs" --check-main/);

  const { expectedExtractorOf, verifyPdfExtractorCheck, CHECK_PATH, ATTEMPTS } = await import('../scripts/verify-pdf-extractor.mjs');
  // The attempts (10 s apart) outlast the check route's 60 s per-isolate cache of an OK result.
  assert.ok((ATTEMPTS - 1) * 10 > 60);
  const expected = expectedExtractorOf(await readFile(new URL('../worker/storage-read-pdf-common.ts', import.meta.url), 'utf8'));
  assert.deepEqual(expected, { contract: 'whimwren.storage-pdf-extractor/1', version: 1 });
  assert.equal(CHECK_PATH, '/v1/storage/pdf-extractor/check');
  const ok = { contract: 'whimwren.storage-pdf-extractor-check/1', status: 'ok', extractor: expected };
  assert.deepEqual(verifyPdfExtractorCheck({ expected, status: 200, body: ok }), []);
  assert.deepEqual(verifyPdfExtractorCheck({ expected, status: 503, body: { ...ok, status: 'unavailable', code: 'storage_read_unavailable' } }),
    ['pdf_extractor_check_http_503', 'pdf_extractor_check_storage_read_unavailable']);
  assert.deepEqual(verifyPdfExtractorCheck({ expected, status: 200, body: { ...ok, extractor: { ...expected, version: 2 } } }), ['pdf_extractor_version_mismatch']);
  // The release requires exactly the repository's version, even though reads accept N-1 and N+1 during a deploy gap.
  assert.deepEqual(verifyPdfExtractorCheck({ expected, status: 200, body: { ...ok, extractor: { ...expected, version: 0 } } }), ['pdf_extractor_version_mismatch']);
  assert.deepEqual(verifyPdfExtractorCheck({ expected, status: 503, body: { ...ok, status: 'unavailable', extractor: null, code: 'check_in_progress' } }),
    ['pdf_extractor_check_http_503', 'pdf_extractor_check_check_in_progress', 'pdf_extractor_version_mismatch']);
  assert.deepEqual(verifyPdfExtractorCheck({ expected: null, status: 0, body: null }),
    ['repository_extractor_contract_missing', 'pdf_extractor_check_http_0', 'pdf_extractor_check_contract_invalid', 'pdf_extractor_check_failed']);
  // Freshness: an OK answer replayed from before verification started is refused.
  const started = Date.parse('2026-10-01T04:00:00Z');
  assert.deepEqual(verifyPdfExtractorCheck({ expected, status: 200, notBefore: started,
    body: { ...ok, cached: true, checked_at: '2026-10-01T03:59:00Z' } }), ['pdf_extractor_check_not_fresh']);
  assert.deepEqual(verifyPdfExtractorCheck({ expected, status: 200, notBefore: started,
    body: { ...ok, cached: true, checked_at: '2026-10-01T04:00:30Z' } }), []);
  assert.deepEqual(verifyPdfExtractorCheck({ expected, status: 200, notBefore: started,
    body: { ...ok, cached: false, checked_at: '2026-10-01T03:59:00Z' } }), []);
});

test('production release deploys only when deploy is chosen explicitly', () => {
  // A dispatch whose inputs are missing or misparsed must never fall through to a
  // deploy (run 36738247464 deployed when a boolean backup_only was ignored).
  assert.match(productionWorkflow,
    /\n      mode:\n[\s\S]*?type: choice\n        required: true\n        default: preflight\n/);
  assert.doesNotMatch(productionWorkflow, /preflight_only|backup_only|source_capture_only/);

  const steps = productionReleaseJob.split(/\n      - /).slice(1);
  const deploySteps = steps.filter((step) =>
    /wrangler deploy|WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN/.test(step));
  assert.ok(deploySteps.length > 0);
  // Only deploy and release deploy (release: one run from preflight to verification). Task 57445713: the rollback
  // runs in its own job, which only the hand-off step of a deploy or release starts (T2, T4 below).
  for (const step of deploySteps) {
    assert.match(step, /\n        if: \$\{\{ inputs\.mode == 'deploy' \|\| inputs\.mode == 'release' \}\}\n/, step.split('\n')[0]);
  }

  const validate = steps.find((step) => step.startsWith('name: Validate exclusive release mode'));
  const script = validate.slice(validate.indexOf('run: |\n') + 'run: |\n'.length)
    .split('\n').map((line) => line.replace(/^ {10}/, '')).join('\n');
  const run = (env) => spawnSync('bash', ['-c', script],
    { env: { PATH: process.env.PATH, SOURCE_REQUEST_ID: '', SOURCE_REQUEST_DIGEST: '', ...env } }).status;
  for (const mode of ['preflight', 'backup', 'deploy']) assert.equal(run({ RELEASE_MODE: mode }), 0, mode);
  for (const mode of ['', 'true', 'false', 'Deploy', 'deploy ', 'backup_only']) {
    assert.notEqual(run({ RELEASE_MODE: mode }), 0, JSON.stringify(mode));
  }
  assert.notEqual(run({ RELEASE_MODE: 'source-capture' }), 0);
  assert.equal(run({ RELEASE_MODE: 'source-capture', SOURCE_REQUEST_ID: 'r', SOURCE_REQUEST_DIGEST: 'd' }), 0);
  assert.notEqual(run({ RELEASE_MODE: 'deploy', SOURCE_REQUEST_ID: 'r' }), 0);
  // migrate names its files; no other mode takes them.
  assert.notEqual(run({ RELEASE_MODE: 'migrate' }), 0);
  assert.equal(run({ RELEASE_MODE: 'migrate', MIGRATIONS: '20261003170000_owner_grants_release_door.sql' }), 0);
  assert.notEqual(run({ RELEASE_MODE: 'migrate', MIGRATIONS: 'x.sql', SOURCE_REQUEST_ID: 'r' }), 0);
  for (const mode of ['preflight', 'backup', 'deploy']) {
    assert.notEqual(run({ RELEASE_MODE: mode, MIGRATIONS: 'x.sql' }), 0, mode);
  }
  // release carries only what a Worker version rollback undoes: never a
  // migration (Fable 1121 item 3; run migrate first), never a source request.
  assert.equal(run({ RELEASE_MODE: 'release' }), 0);
  for (const migrations of ['20261003170000_owner_grants_release_door.sql', '20261003170000_a.sql, 20261003180000_b.sql',
    'x.sql', ' ']) {
    assert.notEqual(run({ RELEASE_MODE: 'release', MIGRATIONS: migrations }), 0, JSON.stringify(migrations));
  }
  assert.notEqual(run({ RELEASE_MODE: 'release', SOURCE_REQUEST_ID: 'r' }), 0);
  // The rollback drill (none, fail or cancel; a call reads it as '') exists only in release mode.
  for (const drill of ['fail', 'cancel', 'none', '']) assert.equal(run({ RELEASE_MODE: 'release', ROLLBACK_DRILL: drill }), 0, drill);
  for (const drill of ['true', 'false', 'Fail', 'cancel ']) assert.notEqual(run({ RELEASE_MODE: 'release', ROLLBACK_DRILL: drill }), 0, drill);
  for (const mode of ['preflight', 'backup', 'deploy']) {
    for (const drill of ['fail', 'cancel']) assert.notEqual(run({ RELEASE_MODE: mode, ROLLBACK_DRILL: drill }), 0, `${mode} ${drill}`);
    assert.equal(run({ RELEASE_MODE: mode, ROLLBACK_DRILL: 'none' }), 0, mode);
  }
  assert.notEqual(run({ RELEASE_MODE: 'migrate', MIGRATIONS: '20261003170000_owner_grants_release_door.sql', ROLLBACK_DRILL: 'fail' }), 0);
  // fleet-accept names one published package by version and request hash, both
  // of fixed shape; no other mode takes them, and it takes nothing else.
  const fleet = { RELEASE_MODE: 'fleet-accept', FLEET_VERSION: '1.4.0', FLEET_REQUEST_SHA256: 'a'.repeat(64) };
  assert.equal(run(fleet), 0);
  // Task d8cca54f PR-2: no length bound on the version (timestamp names; a 102-character one passes).
  assert.equal(run({ ...fleet, FLEET_VERSION: `g1${'0'.repeat(90)}0101000000` }), 0);
  for (const bad of [{ FLEET_VERSION: '' }, { FLEET_VERSION: '-1' }, { FLEET_VERSION: '1.0/x' }, { FLEET_VERSION: "1'; drop" },
    { FLEET_VERSION: '1 0' }, { FLEET_REQUEST_SHA256: '' }, { FLEET_REQUEST_SHA256: 'A'.repeat(64) },
    { FLEET_REQUEST_SHA256: 'a'.repeat(63) }, { FLEET_REQUEST_SHA256: 'a'.repeat(65) }, { MIGRATIONS: 'x.sql' },
    { SOURCE_REQUEST_ID: 'r' }, { ROLLBACK_DRILL: 'fail' }, { ROLLBACK_DRILL: 'cancel' }]) {
    assert.notEqual(run({ ...fleet, ...bad }), 0, JSON.stringify(bad));
  }
  for (const mode of ['preflight', 'backup', 'deploy', 'release']) {
    assert.notEqual(run({ RELEASE_MODE: mode, FLEET_VERSION: '1.4.0' }), 0, mode);
    assert.notEqual(run({ RELEASE_MODE: mode, FLEET_REQUEST_SHA256: 'a'.repeat(64) }), 0, mode);
    for (const key of ['FLEET_OPERATION', 'FLEET_DELIVERY_KEY', 'FLEET_ACCEPTANCE_SHA256']) {
      assert.notEqual(run({ RELEASE_MODE: mode, [key]: 'unexpected' }), 0, `${mode}: ${key}`);
    }
  }
});

// 交付运行键（任务 ff0d17f6；PLAN-delivery-workflow-gh-transient-20261205 §4.2、§5）：run-name 三段式，键只许 fleet-accept 且须 UUID 形状。
test('发布工作流的 run-name 三段式：迁移运行号、交付运行键、固定名依次', () => {
  const runName = productionWorkflow.split(/\r?\n/).find((line) => line.startsWith('run-name: '));
  assert.ok(runName, 'the workflow names its runs');
  assert.match(runName, /inputs\.fleet_release_run != ''/);
  assert.match(runName, /format\('fleet-release-\{0\}-\{1\}', inputs\.mode, inputs\.fleet_release_run\)/);
  assert.match(runName, /inputs\.fleet_dispatch_key != ''/);
  assert.match(runName, /format\('fleet-accept-\{0\}', inputs\.fleet_dispatch_key\)/);
  assert.match(runName, /'whimwren-cloud-production-release'/);
  const order = ['fleet_release_run', 'fleet_dispatch_key', 'whimwren-cloud-production-release'].map((text) => runName.indexOf(text));
  assert.ok(order.every((at, index) => at >= 0 && (index === 0 || at > order[index - 1])), runName);
});

test('发布工作流的 fleet_dispatch_key 只许 fleet-accept 且须 UUID 形状', () => {
  assert.match(productionWorkflow,
    /\r?\n {6}fleet_dispatch_key:\r?\n {8}description: [^\r\n]+\r?\n {8}type: string\r?\n {8}default: ''\r?\n/);
  const validate = releaseSteps.find((step) => step.name === 'Validate exclusive release mode');
  assert.ok(validate, 'the workflow validates exclusive inputs');
  const key = '11111111-2222-4333-8444-555555555555';
  const fleet = { RELEASE_MODE: 'fleet-accept', FLEET_VERSION: '1.4.0', FLEET_REQUEST_SHA256: 'a'.repeat(64),
    SOURCE_REQUEST_ID: '', SOURCE_REQUEST_DIGEST: '' };
  assert.equal(runStepScript(validate, { ...fleet, FLEET_DISPATCH_KEY: key }), 0, 'fleet-accept takes one UUID key');
  assert.equal(runStepScript(validate, { ...fleet, FLEET_DISPATCH_KEY: '' }), 0, 'no key is the old behaviour');
  for (const bad of ['not-a-key', 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE', key.slice(1), ' ' + key]) {
    assert.notEqual(runStepScript(validate, { ...fleet, FLEET_DISPATCH_KEY: bad }), 0, JSON.stringify(bad));
  }
  for (const mode of ['preflight', 'backup', 'source-capture', 'deploy', 'migrate', 'release']) {
    assert.notEqual(runStepScript(validate, { ...fleet, RELEASE_MODE: mode, FLEET_DISPATCH_KEY: key }), 0, mode);
  }
});

// Fleet acceptance (Task 87d330d0; PLAN-accept-binding-20261125 section 3).
// fleet-accept opens the Owner's request and changes nothing else: it reads
// the published request with no credential, gives the door only checked
// values as COPY data, and consumes or approves nothing.
const FLEET_CHECK_STEP = 'Check the published acceptance request';
const FLEET_OPEN_STEP = 'Open the Owner request to accept the package';

test('fleet-accept only checks the published request and opens the Owner request', () => {
  const run = simulateRelease({ mode: 'fleet-accept', fleet_version: '1.4.0', fleet_request_sha256: 'a'.repeat(64) });
  assert.equal(run.conclusion, 'success');
  const named = run.ran.filter((name) => !/^(uses|if): /.test(name));
  assert.deepEqual(named, ['Configure job temporary storage', 'Validate exclusive release mode',
    'Check production database credential', FLEET_CHECK_STEP, FLEET_OPEN_STEP, 'Preserve release evidence', ...APPLIED_EXPORT_STEPS]);
  // No dependency is installed and no dependency code runs before the door is called.
  for (const step of run.steps) assert.doesNotMatch(step.text, /\bnpm (ci|install|run|test)\b|wrangler/, step.name ?? step.text.split('\n')[0]);
  assert.deepEqual(grantSteps(run), [], 'fleet-accept consumes no grant');
  // No other mode runs either step.
  for (const mode of RELEASE_MODES.filter((m) => m !== 'fleet-accept')) {
    const other = simulateRelease({ mode, ...(mode === 'migrate' ? { migrations: MIGRATION } : {}) });
    for (const name of [FLEET_CHECK_STEP, FLEET_OPEN_STEP]) assert.ok(!other.ran.includes(name), `${mode}: ${name}`);
  }
  const [check, open] = [FLEET_CHECK_STEP, FLEET_OPEN_STEP].map((name) => run.steps.find((step) => step.name === name));
  // The download and its checks hold no secret; the inputs reach them as environment values.
  assert.doesNotMatch(check.text, /secrets\.|GITHUB_TOKEN|GH_TOKEN/);
  assert.match(check.text, /FLEET_VERSION: \$\{\{ inputs\.fleet_version \}\}\n/);
  assert.match(check.text, /FLEET_REQUEST_SHA256: \$\{\{ inputs\.fleet_request_sha256 \}\}\n/);
  assert.match(check.text, /FLEET_OPERATION: \$\{\{ inputs\.fleet_operation \}\}\n/);
  assert.match(check.text, /FLEET_DELIVERY_KEY: \$\{\{ inputs\.fleet_delivery_key \}\}\n/);
  assert.match(check.text, /FLEET_ACCEPTANCE_SHA256: \$\{\{ inputs\.fleet_acceptance_sha256 \}\}\n/);
  assert.match(check.text, /node scripts\/ci\/whimwren-fleet-accept\.mjs input > "\$RUNNER_TEMP\/whimwren-fleet-accept-input\.json"/);
  // The door gets that file as COPY data; no input is spliced into shell or SQL text.
  assert.match(open.text, /WHIMWREN_MIGRATION_DATABASE_URL: \$\{\{ secrets\.WHIMWREN_MIGRATION_DATABASE_URL \}\}/);
  assert.match(open.text, /if \[ "\$delivery" = yes \]; then\n +WHIMWREN_FLEET_DATABASE_URL="\$database_url" node scripts\/ci\/whimwren-fleet-accept\.mjs delivery < "\$RUNNER_TEMP\/whimwren-fleet-accept-input\.json"\n +exit\n +fi\n +psql\(\)/);
  assert.match(open.text, /-c "copy door_input\(line\) from stdin with \(format csv, delimiter e'\\x01', quote e'\\x02'\)"/);
  assert.match(open.text, /-c "select whimwren_private\.fleet_accept_door_v1\(line::jsonb\)::text from door_input"/);
  assert.match(open.text, /< "\$RUNNER_TEMP\/whimwren-fleet-accept-input\.json"/);
  assert.match(open.text, /whimwren-fleet-accept\.mjs report --error-file "\$err"/);
  assert.match(open.text, /to_regprocedure\('whimwren_private\.fleet_accept_door_v1\(jsonb\)'\)/);
  for (const step of [check, open]) {
    assert.match(step.text, /NODE_OPTIONS: ''/);
    assert.doesNotMatch(step.text.slice(step.text.indexOf('run: |')), /\$\{\{|FLEET_VERSION|FLEET_REQUEST_SHA256|release_door_v1|owner_auto_approve/, step.name);
  }
  // Outside the inputs block and the two env lines of the check step, the
  // workflow never expands the two inputs.
  assert.equal(productionWorkflow.match(/\$\{\{ inputs\.fleet_(version|request_sha256) \}\}/g).length, 4);
  // Its own concurrency group: it neither waits for a release nor holds one up. Task 57445713: a dispatch's group is the
  // workflow's (the whole run holds it); the release job's own group is then unique to the run (T3 below).
  const groupOf = (mode) => concurrencyGroups({ mode }).workflow;
  for (const mode of RELEASE_MODES) {
    assert.equal(groupOf(mode), mode === 'fleet-accept' ? 'whimwren-cloud-fleet-accept' : 'whimwren-cloud-production-release', mode);
  }
  const fleetRun = mode => concurrencyGroups({ mode, fleet_release_run: 'operation' }).workflow;
  assert.equal(fleetRun('preflight'), 'whimwren-cloud-fleet-migration-read');
  assert.equal(fleetRun('migrate'), 'whimwren-cloud-production-release');
});

// Task 57445713 (PLAN-57445713-cancel-grace-20261211 甲 3): the two concurrency groups of one run, the workflow's and the
// release job's, for its inputs and caller. A dispatch by the Owner on main unless github says otherwise; run_id is the run's
// (a called workflow reads its caller's).
const RUN_ID = '4242424242';
function concurrencyGroups(inputs, github = {}) {
  const workflow = parseWorkflow(productionWorkflow);
  const context = { inputs: { migrations: '', fleet_release_run: '', ...inputs }, failed: false, outcomes: {},
    github: { ref: MAIN, repository_owner: OWNER_LOGIN, actor: OWNER_LOGIN, triggering_actor: OWNER_LOGIN, event_name: 'workflow_dispatch',
      run_attempt: '1', run_id: RUN_ID, ...github } };
  const of = (concurrency) => concurrency === undefined ? null : evaluateExpression(expressionOf(concurrency.group), context);
  return { workflow: of(workflow.concurrency), release: of(workflow.jobs.release.concurrency) };
}

// Task 976a131c PR-2 (PLAN-replay-contract-placement-20261204 §2): the preflight run replays the previous sealed generation's node
// contract in its own job, previous-interfaces, on a GitHub-hosted Windows machine with no environment, no Secret and a read-only
// token; the release job requires that job's success and records its evidence. The release job stays the only one with credentials.
const REPLAY_JOB_ID = 'previous-interfaces';
const replayJobText = productionWorkflow.split(`\n  ${REPLAY_JOB_ID}:\n`)[1]?.split('\n  release:\n')[0] ?? '';
const replaySteps = replayJobText.split(/\n      - /).slice(1).map((text) => ({
  text,
  name: /(?:^|\n {8})name: (.+)\n/.exec(text)?.[1] ?? text.split('\n')[0],
  id: /(?:^|\n {8})id: (\S+)(?:\n|$)/.exec(text)?.[1] ?? null,
}));
const REQUIRE_REPLAY_STEP = 'Require the previous package interface replay';
const RECORD_REPLAY_STEP = 'Record the previous package interface replay';
const PREFLIGHT_STEP_CONDITION = "inputs.mode == 'preflight' && inputs.fleet_release_run != ''";
// The release job's own `if` (releaseJobCondition, below), evaluated as GitHub does for a job that needs another: GitHub adds
// success() to a job `if` without a status function, so a needed job that did not succeed would skip it; with one, it does not.
const releaseJobRunsAfter = (inputs, result, { github = {}, cancelled = false } = {}) => {
  const condition = releaseJobCondition();
  const implicit = /\b(?:success|failure|always|cancelled)\(\)/.test(condition) || result === 'success';
  return implicit && evaluateCondition(condition, { failed: false, outcomes: {}, cancelled,
    github: { ref: MAIN, repository_owner: OWNER_LOGIN, actor: OWNER_LOGIN, triggering_actor: OWNER_LOGIN, event_name: 'workflow_dispatch', ...github },
    inputs: { migrations: '', fleet_release_run: '', ...inputs }, needs: { [REPLAY_JOB_ID]: { result, outputs: {} } } });
};

test('上一包回放只在发布预检运行的迁移读取前跑一次并落表，确认不再回放', () => {
  const jobs = [...productionWorkflow.split('\njobs:\n')[1].matchAll(/^ {2}([\w-]+):$/gm)].map(match => match[1]);
  // Task 57445713: the rollback job follows the release job (T1, T2 below).
  assert.deepEqual(jobs, [REPLAY_JOB_ID, 'release', 'rollback']);
  // The release job: needs exactly the replay job, and runs unless the run was cancelled.
  assert.match(productionReleaseJob, /^    needs: previous-interfaces$/m);
  assert.match(productionReleaseJob, /^    runs-on: ubuntu-24\.04$/m);
  assert.match(productionReleaseJob, /^    environment: whimwren-release$/m);
  assert.match(releaseJobCondition(), /^!cancelled\(\) && github\.ref == 'refs\/heads\/main' && /);
  // The replay job: Windows, read-only, no environment, no Secret, no token; its one output is the replay step's evidence.
  assert.match(replayJobText, /^    runs-on: windows-2025$/m);
  assert.match(replayJobText, /^    permissions:\n      contents: read\n    outputs:\n      evidence: \$\{\{ steps\.replay\.outputs\.evidence \}\}\n    steps:$/m);
  assert.deepEqual([...replayJobText.matchAll(/^ {4}([\w-]+):/gm)].map(match => match[1]),
    ['if', 'runs-on', 'timeout-minutes', 'permissions', 'outputs', 'steps']);
  assert.doesNotMatch(replayJobText, /\bsecrets\b|github\.token|id-token|environment:/);
  const checkout = replaySteps.find(step => step.text.startsWith('uses: actions/checkout@'));
  assert.match(checkout.text, /^ {10}fetch-depth: 0$/m);
  assert.match(checkout.text, /^ {10}persist-credentials: false$/m);
  const replay = replaySteps.find(step => step.id === 'replay');
  const install = replaySteps.find(step => step.name === 'Install isolated replay dependencies');
  assert.ok(replaySteps.indexOf(checkout) < replaySteps.indexOf(install) && replaySteps.indexOf(install) < replaySteps.indexOf(replay));
  assert.match(replay.text, /^ {8}timeout-minutes: 30$/m);
  assert.match(replay.text, /node scripts\/ci\/whimwren-fleet-accept\.mjs previous-interfaces/);
  assert.match(replay.text, /NODE_OPTIONS: ''/);
  // The replay job's steps fit its own timeout with five minutes for the runner's set-up and post steps.
  const replayTotal = replaySteps.reduce((sum, step) => sum + Number(/^ {8}timeout-minutes: (\d+)$/m.exec(step.text)?.[1] ?? NaN), 0);
  assert.ok(Number(/^ {4}timeout-minutes: (\d+)$/m.exec(replayJobText)?.[1]) >= replayTotal + 5, String(replayTotal));
  // Nothing of the replay is left in the release job but requiring its result and recording its evidence.
  assert.ok(!releaseSteps.some(step => step.id === 'replay' ||
    /^(?! *#).*(?:setup-python|ci-deps\.mjs install|whimwren-fleet-accept\.mjs previous-interfaces)/m.test(step.text)));
  const requireStep = releaseSteps.find(step => step.name === REQUIRE_REPLAY_STEP);
  const record = releaseSteps.find(step => step.name === RECORD_REPLAY_STEP);
  const read = releaseSteps.find(step => step.name === 'Read the fleet migration prerequisites');
  for (const step of [requireStep, record]) assert.equal(step?.condition, PREFLIGHT_STEP_CONDITION, step?.name);
  assert.ok(releaseSteps.indexOf(requireStep) < releaseSteps.indexOf(record));
  assert.match(requireStep.text, /REPLAY_RESULT: \$\{\{ needs\.previous-interfaces\.result \}\}/);
  assert.doesNotMatch(requireStep.text, /continue-on-error/);
  // Its script: only success passes; a failed, cancelled or skipped replay job (or none) fails it.
  for (const result of ['success', 'failure', 'cancelled', 'skipped', '']) {
    assert.equal(runStepScript(requireStep, { REPLAY_RESULT: result }) === 0, result === 'success', `replay ${result || '(empty)'}`);
  }
  assert.match(record.text, /FLEET_INTERFACE_RESULT: \$\{\{ needs\.previous-interfaces\.outputs\.evidence \}\}/);
  assert.match(record.text, /WHIMWREN_MIGRATION_DATABASE_URL: \$\{\{ secrets\.WHIMWREN_MIGRATION_DATABASE_URL \}\}/);
  assert.match(record.text, /whimwren-fleet-accept\.mjs record-interfaces/);
  // Reading the ledger no longer waits on the replay (PLAN-seal-preflight-dryrun-20261204 §3.1): a refused replay still fails the run,
  // but the ledger it read is handed back in the same round, so this one step's condition is the release gate plus !cancelled().
  assert.equal(read?.condition, "!cancelled() && steps.admit.outcome == 'success' && inputs.mode == 'preflight' && inputs.fleet_release_run != ''");
  assert.ok(releaseSteps.indexOf(read) > releaseSteps.indexOf(record), read.name);
  const preflight = { mode: 'preflight', fleet_release_run: 'operation', expected_release_sha: 'a'.repeat(40) };
  const readonly = simulateRelease(preflight);
  assert.equal(readonly.conclusion, 'success');
  const names = [REQUIRE_REPLAY_STEP, RECORD_REPLAY_STEP, read.name];
  assert.deepEqual(readonly.ran.filter(name => names.includes(name)), names);
  const preflightTotal = readonly.steps.reduce((sum, step) => sum + Number(/^ {8}timeout-minutes: (\d+)$/m.exec(step.text)?.[1] ?? 0), 0);
  assert.ok(jobTimeoutMinutes('preflight') >= preflightTotal);
  // Confirmation reads the recorded evidence in the seal transaction: no replay, no replay output.
  const confirm = simulateRelease({ mode: 'fleet-accept', fleet_operation: 'confirm' }, null, 'skipped');
  assert.ok(confirm.ran.includes(FLEET_OPEN_STEP));
  for (const name of names.slice(0, 2)) assert.ok(!confirm.ran.includes(name), name);
  assert.equal(jobTimeoutMinutes('fleet-accept', 'confirm'), 10);
  assert.equal(productionWorkflow.match(/whimwren-fleet-accept\.mjs delivery/g)?.length, 1);
  const seal = releaseSteps.find(step => step.name === FLEET_OPEN_STEP);
  assert.doesNotMatch(seal.text, /FLEET_INTERFACE_RESULT/);
  assert.doesNotMatch(productionWorkflow, /FLEET_INTERFACE_PROOF_KEY/);
});

// PLAN §4 item 5: in a fleet preflight a failed or skipped replay job fails the release job's require step and nothing is recorded,
// while the ledger is still read; in every other mode the replay job is skipped and the release job runs as before.
test('预检模式回放作业失败或跳过：Require 失败、不落表、仍读账本；其他模式回放跳过时 release 照常运行', () => {
  const preflight = { mode: 'preflight', fleet_release_run: 'operation', expected_release_sha: 'a'.repeat(40) };
  const read = 'Read the fleet migration prerequisites';
  assert.equal(releaseJobRunsAfter(preflight, 'success'), true);
  for (const result of ['failure', 'skipped']) {
    assert.equal(releaseJobRunsAfter(preflight, result), true, `release job starts after a ${result} replay`);
    const run = simulateRelease(preflight, null, result);
    assert.equal(run.conclusion, 'failure', result);
    assert.ok(run.ran.includes(REQUIRE_REPLAY_STEP), result);
    assert.ok(!run.ran.includes(RECORD_REPLAY_STEP), `${result}: nothing is recorded`);
    assert.ok(run.ran.includes(read), `${result}: the ledger is still read`);
  }
  assert.equal(releaseJobRunsAfter(preflight, 'success', { cancelled: true }), false, 'a cancelled run starts no release job');
  for (const mode of ['migrate', 'deploy', 'fleet-accept', 'backup', 'release', 'source-capture']) {
    const inputs = { mode, ...(mode === 'migrate' ? { migrations: MIGRATION } : {}),
      ...(mode === 'fleet-accept' ? { fleet_operation: 'confirm' } : {}) };
    assert.equal(releaseJobRunsAfter(inputs, 'skipped'), true, `${mode}: release runs with the replay job skipped`);
    const run = simulateRelease(inputs, null, 'skipped');
    assert.equal(run.conclusion, 'success', mode);
    for (const name of [REQUIRE_REPLAY_STEP, RECORD_REPLAY_STEP]) assert.ok(!run.ran.includes(name), `${mode}: ${name}`);
  }
  // A push call (whimwren-migrate-on-main.yml) runs migrate only, with the replay job skipped.
  const push = { event_name: 'push', ...BOT };
  assert.equal(releaseJobRunsAfter({ mode: 'migrate', migrations: MIGRATION }, 'skipped', { github: push }), true);
  assert.equal(releaseJobRunsAfter({ mode: 'preflight' }, 'skipped', { github: push }), false);
  assert.ok(!simulateRelease({ mode: 'preflight' }).ran.includes(REQUIRE_REPLAY_STEP));
});

test('舰队交付 DB 回放文件不注册会被跳过的平台和本地资产用例', async () => {
  const parts = ['./fleet-delivery-release-db.test.mjs', './fleet-delivery-release-db-2.test.mjs', './fleet-delivery-release-db-fixtures.mjs'];
  const source = (await Promise.all(parts.map(part => readFile(new URL(part, import.meta.url), 'utf8')))).join('\n');
  const skips = [...source.matchAll(/\bskip\s*:\s*([^\n}]+)|\btest\.skip\s*\(/g)].map(match => match[0].trim());
  assert.deepEqual(skips, [], '上一代接口回放要求测试报告的 skipped 为 0');
});

// Task 976a131c PR-2: the release preflight's Windows replay job replays the previous generation's node contract
// (previousContractCheck), no longer the previous package's two DB test files.
test('发布预检回放默认走上一代节点契约（previousContractCheck）', async () => {
  const { PREFLIGHT_REPLAY } = await import('../../../scripts/ci/whimwren-fleet-accept.mjs');
  const { previousContractCheck } = await import('../../../work/independent-ci-resident-v1/rollout/fleet/previous-interface-check.mjs');
  assert.equal(typeof previousContractCheck, 'function');
  assert.equal(PREFLIGHT_REPLAY, previousContractCheck);
});

test('预检运行回放上一封存包并按同次运行落表，确认只带迁移摘要交封存事务按键查', async t => {
  const { replayPreviousInterfaces, main, REQUEST_CONTRACT } = await import('../../../scripts/ci/whimwren-fleet-accept.mjs');
  const { migrationTreeDigest } = await import('../../../work/independent-ci-resident-v1/rollout/fleet/previous-interface-check.mjs');
  const { deliverySubject } = await import('../../../work/independent-ci-resident-v1/rollout/fleet/delivery-preflight.mjs');
  const { INTERFACES_LABEL } = await import('../../../work/independent-ci-resident-v1/rollout/fleet/release-migrations.mjs');
  const { REQUEST_FLEET_REFS } = await import('../../../work/independent-ci-resident-v1/src/fleet-acceptance.mjs');
  const repository = 'acme/widgets';
  const grantId = '11111111-2222-4333-8444-555555555555', receiptId = '11111111-2222-4333-8444-555555555556';
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' });
  assert.equal(head.status, 0, head.stderr);
  const candidateCommit = head.stdout.trim();
  const request = (version, char) => JSON.stringify({ repository, version,
    commit: version === 'g000027' ? candidateCommit : char.repeat(40), contract: REQUEST_CONTRACT,
    archive_sha256: char.repeat(64), ciSourceManifestSha256: '1'.repeat(64), firstInstallKitSha256: '2'.repeat(64),
    fleetRefs: Object.fromEntries(REQUEST_FLEET_REFS.map(key => [key, key === 'formalRoles' ? {} : grantId])),
    ...(version === 'g000027' ? { deliveryAssetsSha256: '3'.repeat(64) } : {}) });
  const assets = new Map([['g000025', request('g000025', 'a')], ['g000026', request('g000026', 'b')]]);
  // The preflight run knows only the commit it was dispatched at: no version, no request.
  const env = { GITHUB_REPOSITORY: repository, GITHUB_SHA: candidateCommit, GITHUB_RUN_ID: '4', GITHUB_RUN_ATTEMPT: '1' };
  const migrationsSha256 = migrationTreeDigest(candidateCommit), acceptanceSha256 = '5'.repeat(64);
  const replayed = [];
  const deps = { listVersions: () => [...assets.keys()], isAncestor: () => true, isPinned: () => true,
    fetchImpl: async url => new Response(assets.get(url.split('/').at(-2).slice('fleet-node-'.length))),
    readStatus: async resource => ({ resources: [resource], request_sha256: resource.split('/').at(-1), status: 'accepted',
      grant_id: grantId, receipt_id: receiptId, accepted_at: now.toISOString(),
      ...(resource.includes('/g000025/') ? { sealed_acceptance_sha256: acceptanceSha256 } : {}) }),
    replay: async ({ commit, previous, ...rest }) => {
      replayed.push(previous.version);
      // 回放不带内部限时：防挂住只由工作流步骤和选择器自带的超时负责（976a131c）。
      assert.ok(!('timeoutMs' in rest), `回放收到了 timeoutMs=${rest.timeoutMs}`);
      return { status: 'PASS', commit, previousCommit: previous.commit, migrationsSha256 };
    }, clock: () => now.getTime() };
  const result = await replayPreviousInterfaces(env, deps);
  assert.deepEqual(replayed, ['g000025']);
  assert.deepEqual(result.candidate, { repository, commit: candidateCommit });
  assert.deepEqual([result.contract, result.status, result.workflowCommit, result.runId, result.migrationsSha256],
    ['whimwren.fleet-previous-interface.v1', 'PASS', candidateCommit, '4', migrationsSha256]);
  assert.equal(result.previous.commit, 'a'.repeat(40));
  assert.equal(result.previous.acceptanceSha256, acceptanceSha256);
  await assert.rejects(replayPreviousInterfaces(env, { ...deps, replay: async () => ({ status: 'FAIL' }) }), /INTERFACE_RUN_REFUSED/);
  await assert.rejects(replayPreviousInterfaces({ ...env, GITHUB_RUN_ATTEMPT: '2' }, deps), /INTERFACE_RUN_REFUSED/);
  // 任务 9d29171f：运行身份多项不符时一次报全：第一行仍是拒绝码（注解只取它），其后每项一行进日志。
  await assert.rejects(replayPreviousInterfaces({ ...env, GITHUB_RUN_ID: 'x', GITHUB_RUN_ATTEMPT: '2' }, deps), error => {
    const [first, ...rows] = error.message.split('\n');
    assert.match(first, /INTERFACE_RUN_REFUSED/);
    assert.equal(rows.length, 2, error.message);
    assert.match(rows[0], /^FLEET_DELIVERY_PREVIOUS_INTERFACE_RUN_REFUSED GITHUB_RUN_ID: actual x, expected /);
    assert.match(rows[1], /^FLEET_DELIVERY_PREVIOUS_INTERFACE_RUN_REFUSED GITHUB_RUN_ATTEMPT: actual 2, expected 1$/);
    return true;
  });

  const record = async (evidence, database) => {
    const output = [], errors = [];
    const code = await main(['record-interfaces'], { ...env, FLEET_INTERFACE_RESULT: evidence }, {
      write: message => output.push(message), error: message => errors.push(message) }, { database });
    return { code, output: output.join(''), error: errors.join('') };
  };
  for (const [name, evidence, reason] of [
    ['没有回放输出', '', /EVIDENCE_REQUIRED/],
    ['回放输出无法解析', '{', /EVIDENCE_REQUIRED/],
    ['回放返回失败', { ...result, status: 'FAIL' }, /EVIDENCE_MISMATCH/],
    ['来自另一次运行', { ...result, runId: '5' }, /EVIDENCE_MISMATCH/],
    ['候选提交不符', { ...result, candidate: { repository, commit: 'd'.repeat(40) } }, /EVIDENCE_MISMATCH/],
    ['迁移摘要不符', { ...result, migrationsSha256: '6'.repeat(64) }, /EVIDENCE_MISMATCH/],
  ]) {
    await t.test(name, async () => {
      const outcome = await record(typeof evidence === 'string' ? evidence : JSON.stringify(evidence),
        () => assert.fail('回放核对未通过时不得访问数据库'));
      assert.equal(outcome.code, 1);
      assert.match(outcome.error, reason);
      assert.doesNotMatch(outcome.output, new RegExp(INTERFACES_LABEL));
    });
  }
  await t.test('上一封存包已变由数据库拒绝，不报落表', async () => {
    const outcome = await record(JSON.stringify(result), () => {
      throw new Error('FLEET_DELIVERY_PREVIOUS_INTERFACE_PREDECESSOR_CHANGED');
    });
    assert.equal(outcome.code, 1);
    assert.match(outcome.error, /PREDECESSOR_CHANGED/);
    assert.doesNotMatch(outcome.output, new RegExp(INTERFACES_LABEL));
  });
  await t.test('同次回放落表后报出提交、运行和迁移摘要', async () => {
    const operations = [];
    const outcome = await record(JSON.stringify(result), (operation, input) => {
      operations.push(operation);
      assert.deepEqual(input, result);
      return { status: 'recorded', candidateCommit, migrationsSha256, previousAcceptanceSha256: acceptanceSha256 };
    });
    assert.equal(outcome.code, 0, outcome.error);
    assert.deepEqual(operations, ['record']);
    const line = outcome.output.split('\n').find(text => text.startsWith(`${INTERFACES_LABEL} `));
    assert.deepEqual(JSON.parse(line.slice(INTERFACES_LABEL.length + 1)), { commit: candidateCommit, runId: '4', migrationsSha256, recorded: true });
  });
  await t.test('证据表尚未迁移时照报回放通过、未落表', async () => {
    const outcome = await record(JSON.stringify(result), () => ({ status: 'unavailable' }));
    assert.equal(outcome.code, 0, outcome.error);
    const line = outcome.output.split('\n').find(text => text.startsWith(`${INTERFACES_LABEL} `));
    assert.equal(JSON.parse(line.slice(INTERFACES_LABEL.length + 1)).recorded, false);
  });

  const requestBytes = request('g000027', 'c');
  const candidate = deliverySubject(JSON.parse(requestBytes), createHash('sha256').update(requestBytes).digest('hex'));
  const transportKey = generateKeyPairSync('x25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const delivery = { operation: 'confirm', candidate, acceptanceSha256, grantId, receiptId, acceptedAt: now.toISOString(), transportKey };
  await t.test('确认不读回放输出，只把候选迁移摘要交封存事务', async () => {
    const operations = [], output = [], errors = [];
    const code = await main(['delivery'], { ...env, GITHUB_SHA: 'f'.repeat(40), FLEET_INTERFACE_RESULT: '{' }, {
      stdin: JSON.stringify({ delivery }), write: message => output.push(message), error: message => errors.push(message),
    }, { ...deps, database: (operation, input) => {
      operations.push(operation);
      if (operation === 'project') return { ...candidate, candidate, complete: true, nodes: [],
        observedAt: now.toISOString(), snapshotToken: '7'.repeat(64) };
      assert.equal(operation, 'confirm');
      assert.deepEqual(input.candidate, candidate);
      assert.equal(input.migrationsSha256, migrationsSha256);
      assert.equal(input.previousInterfaceEvidence, undefined);
      return { status: 'sealed' };
    } });
    assert.equal(code, 0, errors.join(''));
    assert.deepEqual(operations, ['project', 'project', 'confirm']);
    assert.match(output.join(''), /^WHIMWREN_FLEET_DELIVERY_V1 /);
  });
});

test('the fleet-accept script lets only a checked request of this repository on main reach the door', async () => {
  const fleet = await import('../../../scripts/ci/whimwren-fleet-accept.mjs');
  const repository = 'acme/widgets';
  const version = '1.4.0';
  const archive = 'b'.repeat(64);
  const commit = 'c'.repeat(40);
  const requestBytes = Buffer.from(JSON.stringify({ contract: fleet.REQUEST_CONTRACT, version, archive_sha256: archive, commit, repository,
    ciSourceManifestSha256: 'd'.repeat(64), firstInstallKitSha256: 'e'.repeat(64), fleetRefs: [] }));
  const requestSha256 = createHash('sha256').update(requestBytes).digest('hex');
  const sums = Buffer.from(`${'f'.repeat(64)}  other.txt\n${archive}  fleet-node-${version}.tar\n`);
  const env = { FLEET_VERSION: version, FLEET_REQUEST_SHA256: requestSha256, GITHUB_REPOSITORY: repository,
    GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '2' };
  const resource = `fleet-node:${repository}/${version}/${archive}/${requestSha256}`;
  const asked = [];
  const serve = (files) => async (url, init) => {
    asked.push([url, init]);
    const name = decodeURIComponent(url.split('/').at(-1));
    return name in files ? new Response(files[name]) : new Response('missing', { status: 404 });
  };
  const files = { [`fleet-node-${version}.acceptance-request.json`]: requestBytes, SHA256SUMS: sums };
  const build = (over = {}, deps = {}) => fleet.buildInput({ ...env, ...over }, { fetchImpl: serve(files), isAncestor: () => true, ...deps });

  assert.deepEqual(await build(), { action: 'fleet.accept', resources: [resource], run_id: '42', run_attempt: '2', commit });
  // Anonymous, from this repository's Release for this version only.
  assert.deepEqual(asked.map(([url]) => url), [
    `https://github.com/${repository}/releases/download/fleet-node-${version}/fleet-node-${version}.acceptance-request.json`,
    `https://github.com/${repository}/releases/download/fleet-node-${version}/SHA256SUMS`]);
  for (const [, init] of asked) assert.equal(init.headers, undefined, 'nothing is sent with the download');
  // The commit is held to main with the request's own value, checked as 40 hex.
  const seen = [];
  await build({}, { isAncestor: (value) => { seen.push(value); return true; } });
  assert.deepEqual(seen, [commit]);
  await assert.rejects(build({}, { isAncestor: () => false }), /^Error: FLEET_ACCEPT_COMMIT_NOT_ON_MAIN/);
  // Inputs of any other shape stop before anything is downloaded.
  for (const [over, code] of [[{ FLEET_VERSION: '../x' }, 'VERSION_INVALID'], [{ FLEET_VERSION: '' }, 'VERSION_INVALID'],
    [{ FLEET_REQUEST_SHA256: 'A'.repeat(64) }, 'REQUEST_SHA256_INVALID'], [{ GITHUB_REPOSITORY: 'acme' }, 'REPOSITORY_INVALID'],
    [{ GITHUB_REPOSITORY: 'acme/w/x' }, 'REPOSITORY_INVALID']]) {
    asked.length = 0;
    await assert.rejects(build(over), new RegExp(`^Error: FLEET_ACCEPT_${code}`), JSON.stringify(over));
    assert.equal(asked.length, 0, JSON.stringify(over));
  }
  // A request file that is not the one hashed, or not for this run, is refused.
  await assert.rejects(build({ FLEET_REQUEST_SHA256: '0'.repeat(64) }), /FLEET_ACCEPT_REQUEST_SHA256_MISMATCH/);
  const run = { version, repository };
  const check = (request, sumsText = sums) => {
    const bytes = Buffer.from(typeof request === 'string' ? request : JSON.stringify(request));
    return () => fleet.checkRequest({ ...run, requestSha256: createHash('sha256').update(bytes).digest('hex') }, bytes, Buffer.from(sumsText));
  };
  const good = JSON.parse(requestBytes.toString());
  assert.deepEqual(check(good)().commit, commit);
  assert.throws(check('not json'), /FLEET_ACCEPT_REQUEST_UNREADABLE/);
  assert.throws(check([good]), /FLEET_ACCEPT_REQUEST_CONTRACT/);
  assert.throws(check({ ...good, contract: 'clued.independent-ci.fleet-node-acceptance-request/2' }), /FLEET_ACCEPT_REQUEST_CONTRACT/);
  assert.throws(check({ ...good, version: '1.4.1' }), /FLEET_ACCEPT_REQUEST_VERSION/);
  assert.throws(check({ ...good, repository: 'acme/other' }), /FLEET_ACCEPT_REQUEST_REPOSITORY/);
  assert.throws(check({ ...good, archive_sha256: 'B'.repeat(64) }), /FLEET_ACCEPT_REQUEST_ARCHIVE/);
  assert.throws(check({ ...good, commit: `${commit} --help` }), /FLEET_ACCEPT_REQUEST_COMMIT/);
  assert.throws(check({ ...good, commit: 'main' }), /FLEET_ACCEPT_REQUEST_COMMIT/);
  // The Release must name the request's archive hash for the tar, exactly once.
  for (const text of ['', `${'9'.repeat(64)}  fleet-node-${version}.tar\n`, `${archive}  fleet-node-1.4.1.tar\n`,
    `${archive}  fleet-node-${version}.tar\n${'9'.repeat(64)}  fleet-node-${version}.tar\n`]) {
    assert.throws(check(good, text), /FLEET_ACCEPT_ARCHIVE_NOT_ON_RELEASE/, JSON.stringify(text));
  }
  // A missing asset, an empty one and an oversized one are refused.
  await assert.rejects(fleet.buildInput(env, { fetchImpl: serve({}), isAncestor: () => true }), /FLEET_ACCEPT_ASSET_NOT_ON_RELEASE/);
  for (const body of [Buffer.alloc(0), Buffer.alloc(1024 * 1024 + 1, 0x20)]) {
    await assert.rejects(fleet.buildInput(env, { fetchImpl: serve({ ...files, SHA256SUMS: body }), isAncestor: () => true }), /FLEET_ACCEPT_ASSET_SIZE/);
  }
  // The run's own account of itself is optional and of fixed shape.
  assert.deepEqual(fleet.doorInput({ GITHUB_RUN_ID: 'x', GITHUB_RUN_ATTEMPT: '0' }, resource), { action: 'fleet.accept', resources: [resource] });

  // The report: pending and accepted end the run green; anything else fails it.
  const pending = { action: 'fleet.accept', resources: [resource], request_sha256: requestSha256, status: 'pending',
    request_id: '11111111-2222-4333-8444-555555555555', confirm_path: '/confirm/11111111-2222-4333-8444-555555555555',
    expires_at: '2026-11-26T04:00:00+00:00' };
  const told = fleet.explain({ answerText: `${JSON.stringify(pending)}\n`, errorText: '', env: {} });
  assert.equal(told.ok, true);
  assert.equal(told.confirm_url, 'https://whimwren.com/confirm/11111111-2222-4333-8444-555555555555');
  assert.equal(told.request_sha256, requestSha256);
  assert.match(fleet.renderSummary(told), /确认链接：https:\/\/whimwren\.com\/confirm\/11111111-2222-4333-8444-555555555555/);
  // The link is built only from a path of the door's fixed shape.
  for (const confirm_path of ['https://evil.example/confirm/x', '/confirm/../x', '//evil.example', undefined]) {
    assert.equal(fleet.explain({ answerText: JSON.stringify({ ...pending, confirm_path }), errorText: '', env: {} }).ok, false, String(confirm_path));
  }
  const accepted = fleet.explain({ answerText: JSON.stringify({ ...pending, status: 'accepted', grant_id: 'g' }), errorText: '', env: {} });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.confirm_url, null);
  for (const [errorText, words] of [
    ['ERROR:  function whimwren_private.fleet_accept_door_v1(jsonb) does not exist', /mode=migrate.*20261125100000_fleet_accept_door_v1\.sql/],
    ['ERROR:  fleet_accept_version_already_accepted', /已经以另一份请求或另一个包被接受过/],
    ['ERROR:  release_door_identity_missing', /发布身份/],
    ['ERROR:  permission denied for function fleet_accept_door_v1', /登录角色无权/],
    ['psql: error: connection to server at "db" failed', /连不上生产库/],
    ['ERROR:  fleet_accept_door_resources_invalid', /fleet_accept_door_resources_invalid/],
    ['', /接受门没有回答/]]) {
    const refused = fleet.explain({ answerText: '', errorText, env: {} });
    assert.equal(refused.ok, false, errorText);
    assert.match(refused.reason, words, errorText);
  }
  for (const status of ['none', 'rejected', 'expired']) {
    assert.equal(fleet.explain({ answerText: JSON.stringify({ ...pending, status }), errorText: '', env: {} }).ok, false, status);
  }
  // The Owner's no is final: the door replays it and the run says what to do (a new version), not "unreadable".
  const rejected = fleet.explain({ answerText: JSON.stringify({ ...pending, status: 'rejected', confirm_path: undefined }), errorText: '', env: {} });
  assert.deepEqual([rejected.ok, rejected.status, rejected.confirm_url], [false, 'rejected', null]);
  assert.match(rejected.reason, /Owner 已拒绝.*不再询问.*新版本/);
  assert.match(fleet.renderSummary(rejected), /Owner 已拒绝/);
  // The command line: exit codes, and no credential read by the input side.
  const out = []; const err = [];
  const io = { stdin: `${JSON.stringify(pending)}\n`, write: (text) => out.push(text), error: (text) => err.push(text) };
  assert.equal(await fleet.main(['report'], {}, io), 0);
  assert.equal(await fleet.main(['report'], {}, { ...io, stdin: '' }), 1);
  assert.equal(await fleet.main(['input'], { ...env, FLEET_VERSION: '' }, io), 1);
  assert.equal(await fleet.main(['nonsense'], {}, io), 2);
  const source = await readFile(new URL('../../../scripts/ci/whimwren-fleet-accept.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /DATABASE_URL: |process\.env\.CLUED_MIGRATION|GITHUB_TOKEN|GH_TOKEN|authorization/i);
  assert.doesNotMatch(source, /\bexecSync\b|shell: true|\bspawn\b/);
});

test('a release with migrations stops before any production credential is read', () => {
  const steps = productionWorkflow.split(/\n      - /).slice(1);
  const validate = steps.findIndex((step) => step.startsWith('name: Validate exclusive release mode\n'));
  const firstSecret = steps.findIndex((step) => /\$\{\{ secrets\./.test(step));
  assert.ok(validate >= 0 && validate < firstSecret, JSON.stringify({ validate, firstSecret }));
  // No step keeps a path for a release that migrates.
  assert.doesNotMatch(productionWorkflow, /inputs\.mode == 'release' && inputs\.migrations/);
  for (const step of steps.filter((s) => /^name: [^\n]*migrat/i.test(s))) {
    assert.doesNotMatch(/\n {8}if: ([^\n]*)/.exec(step)?.[1] ?? '', /'release'/, step.split('\n')[0]);
  }
  assert.match(productionWorkflow, /\n      migrations:\n        description: >-\n          migrate mode only: /);
});

test('deploy and migrate consume an Owner Grant before they change production', () => {
  // Release door v1 (FABLE-release-identity-autonomous-20261119 §1.2): the door
  // is whimwren_private.release_door_v1, called with the migration database login
  // of the clued-release environment (no token). migrate consumes inside the
  // transaction of its first file; deploy consumes in its own step first.
  const steps = productionWorkflow.split(/\n      - /).slice(1);
  const names = steps.map((step) => step.split('\n')[0]);
  const migrateGrant = names.indexOf('name: Apply the named migrations');
  const deployGrant = names.indexOf('name: Consume the Owner Grant for this commit');
  assert.ok(migrateGrant > 0 && deployGrant > 0);
  assert.equal(names.indexOf('name: Consume the Owner Grant for the named migrations'), -1,
    'no grant is consumed outside the migration transaction');
  // A release takes no migrations, so only migrate uses the migration grant;
  // a release calls the grant check as deploy: the same door call, used once.
  assert.match(steps[migrateGrant], /if: \$\{\{ inputs\.mode == 'migrate' \}\}/);
  assert.match(steps[deployGrant], /if: \$\{\{ inputs\.mode == 'deploy' \|\| inputs\.mode == 'release' \}\}/);
  // The deploy grant step names deploy for both modes; nothing passes the mode through.
  assert.match(steps[deployGrant], /whimwren-release-door\.mjs input --mode deploy \|/);
  assert.match(steps[deployGrant], /whimwren-release-door\.mjs report --mode deploy /);
  assert.doesNotMatch(steps[deployGrant], /RELEASE_MODE|--mode "/);
  // What production serves is recorded, and a release whose settings a version
  // rollback cannot undo is refused, before the deploy grant is used.
  assert.ok(names.indexOf('name: Record the Worker versions production serves') > 0);
  assert.ok(names.indexOf('name: Record the Worker versions production serves') < deployGrant);
  for (const grant of [migrateGrant, deployGrant]) {
    assert.match(steps[grant], /WHIMWREN_MIGRATION_DATABASE_URL: \$\{\{ secrets\.WHIMWREN_MIGRATION_DATABASE_URL \}\}/);
    assert.match(steps[grant], /whimwren-release-door\.mjs/);
    assert.match(steps[grant], /input --mode (deploy|migrate)/);
    assert.match(steps[grant], /whimwren_private\.release_door_v1\(/);
  }
  assert.match(steps[migrateGrant], /MIGRATIONS: \$\{\{ inputs\.migrations \}\}/);
  // Steps that change production come after their grant. deploy also runs the
  // release gate first: run 37329072487 used its grant and then stopped at the gate.
  const gate = names.indexOf('name: Verify database prerequisites and record projection state');
  assert.ok(gate > 0 && gate < deployGrant);
  assert.match(steps[gate], /if: \$\{\{[^\n]*inputs\.mode == 'deploy'/);
  assert.match(steps[deployGrant], /NODE_OPTIONS: ''/);
  steps.forEach((step, index) => {
    if (/wrangler (deploy|queues create)/.test(step)) assert.ok(index > deployGrant, names[index]);
    if (/^name: Record migration database login role/.test(step)) assert.ok(index < migrateGrant, names[index]);
    if (/^name: Check (production database|Cloudflare deployment) credential/.test(step)) {
      assert.ok(index < deployGrant, names[index]);
    }
  });
  // The migration login connects once and records its database role (a name,
  // not a secret) before anything changes production.
  const check = steps.find((step) => step.startsWith('name: Record migration database login role'));
  assert.match(check, /psql "\$database_url" -v ON_ERROR_STOP=1 -X -tA -c 'select current_user'/);
  // The file reaches the server as COPY data on psql's standard input, never
  // through \\i or -f, so psql meta-commands in a file are not executed, and
  // the server checks its md5 against the file before it runs it.
  const apply = steps.find((step) => step.startsWith('name: Apply the named migrations'));
  assert.match(apply, /copy migration_lines\(line\) from stdin with \(format csv, delimiter e'\\x01', quote e'\\x02'\)/);
  // The door's input is the first COPY line, the file follows: neither is SQL text.
  assert.match(apply, /\{ printf '%s\\n' "\$door_input"; cat -- "\$file"; \} \| psql /);
  // One transaction per file, in this order: md5, consume (first file, door
  // present), execute, activation readiness, probe, ledger. There is no install
  // branch. A file that breaks the door, or a missing grant, rolls back.
  const order = ["if md5(s) is distinct from '$expected' then raise exception",
    "if '$order' = 'consume' then", 'answer := whimwren_private.release_door_v1(door_input);', 'execute s;',
    "raise exception 'migration_sql_failed: %', sqlerrm using errcode = sqlstate;",
    "to_regprocedure('whimwren_private.storage_conflict_require_scheduler_v1()')",
    "perform whimwren_private.storage_conflict_require_scheduler_v1();", "raise exception 'release_door_probe_failed'",
    "raise exception 'release_door_probe_failed: %', sqlerrm using errcode = sqlstate;",
    'insert into supabase_migrations.schema_migrations', 'commit;'];
  const at = order.map((text) => apply.indexOf(text));
  assert.ok(at.every((value, index) => value >= 0 && (index === 0 || value > at[index - 1])), JSON.stringify(at));
  assert.match(apply, /if answer->>'consumed' is distinct from 'true' then raise exception 'release_grant_not_consumed'/);
  assert.match(apply, /\[\[ "\$expected" =~ \^\[0-9a-f\]\{32\}\$ \]\]/);
  assert.match(apply, /grep -q \$'\[\\r\\x01\\x02\]' "\$file" \|\| grep -qx '\\\\\\\.' "\$file"/);
  assert.match(apply, /\[ -z "\$\(tail -c1 "\$file"\)" \]/);
  // test -f only checks the file exists; nothing else may name -f or --file.
  assert.doesNotMatch(apply.replace('test -f "$file"', ''), /(^|\s)(-f|--file)(\s|=)|\\i |\\copy|-c "\$sql"/);
  assert.match(apply, /postgres:17-alpine psql "\$database_url" -v ON_ERROR_STOP=1 -X "\$@"/);
  assert.match(apply, /\[ -s "\$file" \]/);
  assert.match(apply, /md5\(s\) is distinct from '\$expected'/);
  // The applied-migration record is kept with the run's evidence.
  assert.match(apply, /> "\$evidence_dir\/production-migrations\.json"/);
  assert.match(productionWorkflow, /release-evidence\/production-migrations\.json\n/);
  assert.match(productionWorkflow, /\n    environment: whimwren-release\n/);
});

// Re-review 5, N1: a repository secret reaches every branch's workflows (a
// pushed branch may add an `on: push` workflow on a hosted runner), so the
// production deploy token and attestation URL live only in the clued-release
// environment, which deploys from main only. Every job that names them
// declares that environment and runs on main only; nothing outside a job
// names them, and no workflow reads secrets by a computed name or passes all
// of them on.
test('production deploy and attestation secrets are read only by main-only clued-release jobs', async () => {
  const dir = new URL('../../../.github/workflows/', import.meta.url);
  const names = (await readdir(dir)).filter((name) => /\.ya?ml$/.test(name)).sort();
  const secret = /secrets\.(WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN|WHIMWREN_ATTESTATION_DATABASE_URL)(_V2)?\b/;
  const users = [];
  for (const name of names) {
    const text = (await readFile(new URL(name, dir), 'utf8')).replace(/\r\n?/g, '\n');
    assert.doesNotMatch(text, /secrets\s*\[|toJSON\(\s*secrets\s*\)|secrets:\s*inherit/, name);
    const jobsAt = text.search(/^jobs:\s*$/m);
    assert.ok(jobsAt >= 0, `${name} has a jobs: block`);
    assert.doesNotMatch(text.slice(0, jobsAt), secret, `${name} names a production secret outside a job`);
    const jobs = text.slice(jobsAt).split(/^(?= {2}[A-Za-z0-9_-]+:\s*$)/m).slice(1);
    for (const job of jobs) {
      if (!secret.test(job)) continue;
      const id = job.match(/^ {2}([A-Za-z0-9_-]+):/)[1];
      users.push(`${name}:${id}`);
      const called = job.match(/^ {4}uses: (\.\/\.github\/workflows\/[A-Za-z0-9_-]+\.ya?ml)$/m)?.[1];
      if (called) {
        // A calling job cannot declare environment (GitHub rejects the keyword); the workflow it calls
        // carries the job that does. That job must already be in this list (task 51776de0: the fleet publish's own
        // plan job is the one that names the attestation secret, so any job of the called file will do).
        assert.ok(users.some((user) => user.startsWith(`${path.basename(called)}:`)), `${name}:${id} calls a workflow whose job declares clued-release`);
      } else {
        assert.match(job, /^ {4}environment: whimwren-release$/m, `${name}:${id} declares the whimwren-release environment`);
      }
      // Task 57445713: the rollback job runs only on the release job's hand-off, so only where that job ran (main only).
      const handedOn = /^ {4}needs: release\n/m.test(job) && /^ {4}if: always\(\) && needs\.release\.outputs\.rollback == 'needed'\n/m.test(job) &&
        users.includes(`${name}:release`);
      if (!handedOn) assert.match(job, /github\.ref == 'refs\/heads\/main'/, `${name}:${id} runs on main only`);
    }
  }
  assert.deepEqual(users, [
    'whimwren-cloud-production-release.yml:release',
    // Task 57445713 (PLAN-57445713-cancel-grace-20261211 甲 2): the rollback, in its own job so a cancel cannot cut it short.
    'whimwren-cloud-production-release.yml:rollback',
    // Task 6794b63f: the recovery after a cut-off release, in its own workflow (workflow_run, main only).
    'whimwren-cloud-release-recover.yml:recover',
    'whimwren-currentness-post-deploy-attestation.yml:verify-and-attest',
    // Task 51776de0 (PLAN-51776de0-prB-20261214 1): the fleet publish's plan, in the called workflow; the caller's fleet job passes the secret.
    'whimwren-fleet-publish.yml:plan',
    'whimwren-integration-runtime-config.yml:configure',
    'whimwren-migrate-on-main.yml:plan',
    'whimwren-migrate-on-main.yml:migrate',
    // Task 57445713 (PLAN-57445713-3c-open §B3): the automatic Worker release call, after migrate in the same run.
    'whimwren-migrate-on-main.yml:release',
    'whimwren-migrate-on-main.yml:fleet',
    'whimwren-storage-executor-window.yml:open-window',
    'whimwren-storage-executor-window.yml:open',
    'whimwren-storage-executor-window.yml:close',
    'whimwren-storage-read-config.yml:configure',
  ]);
});

test('the release gate evaluates the committed migration ledger against production history before it passes', async () => {
  const gateSource = await readFile(new URL('../scripts/production-release-gate.mjs', import.meta.url), 'utf8');
  // Behaviour of evaluateLedger is covered in tests/migration-ledger.test.mjs; this pins its wiring.
  assert.match(gateSource, /import \{ baselineVersion, evaluateLedger, historyOnlyDirectory, readLedger, readSqlDirectory \}\n\s+from '\.\/migration-ledger\.mjs'/);
  assert.match(gateSource, /evaluateLedger\(\{ ledger, history,\n\s+migrations: await readSqlDirectory\(migrationsDirectory\),\n\s+historyOnly: await readSqlDirectory\(historyOnlyDirectory\),\n\s+historicalThrough: baselineVersion\(baseline\) \}\)/);
  assert.doesNotMatch(gateSource, /ledgerReport\.warnings[^\n]*errors/);
});

// A small model of how GitHub runs this job's steps: each step's `if` (an
// implicit success() unless it names a status function) over the dispatch
// inputs, the earlier failure and the outcomes of steps with an id. It runs
// the real workflow file, so the order, the grant steps and the rollback
// below are the ones production runs.
const stepsOf = (job) => job.split(/\n      - /).slice(1).map((text) => ({
  text,
  name: /(?:^|\n {8})name: (.+)\n/.exec(text)?.[1] ?? text.split('\n')[0],
  id: /(?:^|\n {8})id: (\S+)\n/.exec(text)?.[1] ?? null,
  condition: ((match) => match?.[1] ?? match?.[2] ?? null)(/(?:^|\n {8})if: (?:\$\{\{ (.+?) \}\}|(.+))\n/.exec(text)),
}));
const releaseSteps = stepsOf(productionReleaseJob);
// Task 57445713 (PLAN-57445713-cancel-grace-20261211 甲 2): the rollback job's steps.
const rollbackSteps = stepsOf(productionRollbackJob);

// GitHub's && and || yield an operand, not a boolean, so `cond && 165 || 45`
// is a number; a step's `if` takes the truthiness of the same value.
// format('…{0}…', a): GitHub's string formatting (task 57445713: per-run concurrency group names).
function evaluateExpression(source, context) {
  const tokens = source.match(/'[^']*'|[A-Za-z_][\w.-]*\(\)|format\(|[A-Za-z_][\w.-]*|\d+|==|!=|&&|\|\||[()!,]/g);
  assert.equal(tokens.join(''), source.replace(/\s+/g, ''), `unsupported condition: ${source}`);
  let at = 0;
  const value = (token) => {
    if (token.startsWith("'")) return token.slice(1, -1);
    if (/^\d+$/.test(token)) return Number(token);
    if (token === 'failure()') return context.failed;
    // A cancelled run is not a success: success() is false once the run is cancelled.
    if (token === 'success()') return !context.failed && !context.cancelled;
    if (token === 'always()') return true;
    if (token === 'cancelled()') return Boolean(context.cancelled);
    if (token.startsWith('inputs.')) return context.inputs[token.slice(7)] ?? '';
    if (token.startsWith('github.')) return context.github[token.slice(7)] ?? '';
    const need = /^needs\.([\w-]+)\.(result|outputs\.([\w-]+))$/.exec(token);
    if (need) return (need[3] ? context.needs[need[1]].outputs[need[3]] : context.needs[need[1]].result) ?? '';
    const outcome = /^steps\.([\w-]+)\.outcome$/.exec(token);
    if (outcome) return context.outcomes[outcome[1]] ?? '';
    const output = /^steps\.([\w-]+)\.outputs\.([\w-]+)$/.exec(token);
    if (output) return context.stepOutputs?.[output[1]]?.[output[2]] ?? '';
    throw new Error(`unsupported operand ${token} in ${source}`);
  };
  let or;
  const primary = () => {
    const token = tokens[at++];
    if (token === '!') return !primary();
    if (token === '(') { const inner = or(); assert.equal(tokens[at++], ')'); return inner; }
    let left;
    if (token === 'format(') {
      const args = [or()];
      while (tokens[at] === ',') { at++; args.push(or()); }
      assert.equal(tokens[at++], ')', `unparsed format in ${source}`);
      left = String(args[0]).replace(/\{(\d+)\}/g, (_, index) => String(args[Number(index) + 1] ?? ''));
    } else {
      left = value(token);
    }
    if (tokens[at] === '==' || tokens[at] === '!=') {
      const op = tokens[at++]; const right = value(tokens[at++]);
      return (op === '==') === (String(left).toLowerCase() === String(right).toLowerCase());
    }
    return left;
  };
  const and = () => { let v = primary(); while (tokens[at] === '&&') { at++; const next = primary(); v = v && next; } return v; };
  or = () => { let v = and(); while (tokens[at] === '||') { at++; const next = and(); v = v || next; } return v; };
  const result = or();
  assert.equal(at, tokens.length, `unparsed condition: ${source}`);
  return result;
}
const evaluateCondition = (source, context) => Boolean(evaluateExpression(source, context));

// The release job's timeout-minutes for one dispatch mode, a literal or an
// expression over the inputs (GitHub allows `inputs` there).
const RELEASE_MODES = ['preflight', 'backup', 'source-capture', 'deploy', 'migrate', 'release', 'fleet-accept'];
function jobTimeoutMinutes(mode, fleet_operation = '', job = productionReleaseJob) {
  const source = /\n {4}timeout-minutes: (.+)\n/.exec(job)?.[1];
  assert.ok(source, 'the job has no timeout-minutes');
  const expression = /^\$\{\{ (.+) \}\}$/.exec(source)?.[1];
  const minutes = Number(expression ? evaluateExpression(expression, { inputs: { mode, fleet_operation }, failed: false, outcomes: {} }) : source);
  assert.ok(Number.isInteger(minutes) && minutes > 0, `${mode}: ${source}`);
  return minutes;
}

// Runs one step's `run: |` block with bash, as the job's default shell on ubuntu does (bash -e {0}).
function runStepScript(step, env, cwd = undefined) {
  const block = /\n {8}run: \|\n((?: {10}.*\n?|[ \t]*\n)+)/.exec(`${step.text}\n`)?.[1];
  assert.ok(block, `${step.name} has a run block`);
  const script = block.split('\n').map((line) => line.slice(10)).join('\n');
  const result = spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', script], { env: { ...process.env, ...env }, encoding: 'utf8', cwd });
  assert.equal(result.error, undefined, String(result.error));
  return result.status;
}

// Task 57445713: a recorded worker-versions.json as the record step writes it (release-worker-versions.mjs record).
const RECORDED_VERSIONS = {
  contract: 'whimwren.production-worker-versions.v1', mode: 'release', source_commit: 'c'.repeat(40), recorded_at: '2026-12-11T00:00:00.000Z',
  workers: [{ name: 'whimwren-storage-pdf', version_id: '11111111-1111-4111-8111-111111111111' },
    { name: 'whimwren-cloud', version_id: '22222222-2222-4222-8222-222222222222' },
    { name: 'whimwren-connect', version_id: '33333333-3333-4333-8333-333333333333' }],
  edge: { 'whimwren-cloud': { source_commit: 'e'.repeat(40) }, 'whimwren-connect': { source_commit: 'e'.repeat(40), revision: 'r1' } },
  config_identical: true,
};
// A step that writes outputs runs its own script once, in a directory holding that record, with GITHUB_OUTPUT: what it
// writes (key=value lines) is the step's outputs in every simulated run where it succeeds.
const stepOutputCache = new Map();
function stepOutputs(step) {
  if (!stepOutputCache.has(step.name)) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-step-outputs-'));
    try {
      fs.mkdirSync(path.join(dir, '.sites-runtime', 'release-evidence'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.sites-runtime', 'release-evidence', 'worker-versions.json'), `${JSON.stringify(RECORDED_VERSIONS, null, 2)}\n`);
      const output = path.join(dir, 'github-output');
      fs.writeFileSync(output, '');
      assert.equal(runStepScript(step, { GITHUB_OUTPUT: output }, dir), 0, `${step.name} writes its outputs`);
      stepOutputCache.set(step.name, Object.fromEntries(fs.readFileSync(output, 'utf8').split('\n').filter(Boolean)
        .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])));
    } finally {
      // Windows: the just-spawned shell's exit handle and the AV scan can hold the
      // fresh directory for a moment; retry briefly before calling it a failure.
      for (let attempt = 0; ; attempt++) {
        try { fs.rmSync(dir, { recursive: true, force: true }); break; }
        catch (error) {
          if (attempt >= 9 || (error.code !== 'EPERM' && error.code !== 'EBUSY')) throw error;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
        }
      }
    }
  }
  return stepOutputCache.get(step.name);
}
const workflowJobs = () => parseWorkflow(productionWorkflow).jobs;

// replayResult: the previous-interfaces job's result (task 976a131c PR-2). It runs in a fleet preflight only and is skipped otherwise.
// A step that reads it as REPLAY_RESULT runs its own script (the require step): it fails unless the result is success.
// cancelAt (task 57445713): the run is cancelled while that step runs. The step ends cancelled, the job goes on with
// cancelled() true and success() false (GitHub's cancellation), and its outputs are what its steps wrote before that.
// rolledBack: whether the rollback job, which needs the release job, runs on what the release job handed it.
// killAt (task 6794b63f, PLAN-6794b63f-runner-loss-rollback-20261211 §3.1 T3): the run is force-cancelled, or its runner
// lost, while that step runs. No later step runs, not even always(); the job's outputs, evaluated on the runner, are
// empty; the job ends killedAs ('cancelled' for a force-cancel, 'failure' for a lost runner) and the step stepKilledAs.
// apiJobs: the release job as the Actions jobs API lists it, each step with its conclusion (null: never finished).
function simulateRelease(inputs, failAt = null, replayResult = inputs.mode === 'preflight' && inputs.fleet_release_run ? 'success' : 'skipped',
  { cancelAt = null, killAt = null, killedAs = 'cancelled', stepKilledAs = killedAs === 'cancelled' ? 'cancelled' : null } = {}) {
  const context = { inputs: { source_request_id: '', source_request_digest: '', migrations: '', rollback_drill: 'none', ...inputs }, failed: false,
    cancelled: false, outcomes: {}, stepOutputs: {},
    needs: { 'previous-interfaces': { result: replayResult, outputs: { evidence: replayResult === 'success' ? '{}' : '' } } } };
  const ran = [];
  const concluded = new Map();
  let killed = false;
  for (const step of releaseSteps) {
    const condition = step.condition ?? 'success()';
    const runs = /\b(failure|success|always|cancelled)\(\)/.test(condition)
      ? evaluateCondition(condition, context) : !context.failed && !context.cancelled && evaluateCondition(condition, context);
    if (!runs) { if (step.id) context.outcomes[step.id] = 'skipped'; concluded.set(step.name, 'skipped'); continue; }
    ran.push(step);
    if (step.name === killAt) {
      concluded.set(step.name, stepKilledAs);
      killed = true;
      break;
    }
    if (step.name === cancelAt) {
      concluded.set(step.name, 'cancelled');
      if (step.id) context.outcomes[step.id] = 'cancelled';
      context.cancelled = true;
      continue;
    }
    const reads = /\n {10}REPLAY_RESULT: \$\{\{ (needs\.[\w-]+\.result) \}\}\n/.exec(step.text)?.[1];
    const ok = step.name !== failAt && (!reads || runStepScript(step, { REPLAY_RESULT: evaluateExpression(reads, context) }) === 0);
    if (step.id) context.outcomes[step.id] = ok ? 'success' : 'failure';
    concluded.set(step.name, ok ? 'success' : 'failure');
    if (ok && step.id && /\$GITHUB_OUTPUT/.test(step.text)) context.stepOutputs[step.id] = stepOutputs(step);
    // A step with continue-on-error keeps its outcome and never fails the job.
    if (!ok && !/\n {8}continue-on-error: true\n/.test(step.text)) context.failed = true;
  }
  const conclusion = killed ? killedAs : context.cancelled ? 'cancelled' : context.failed ? 'failure' : 'success';
  const jobs = workflowJobs();
  const outputs = killed ? {} : Object.fromEntries(Object.entries(jobs.release.outputs ?? {}).map(([key, value]) =>
    [key, String(evaluateExpression(expressionOf(value), context))]));
  const rollback = jobs.rollback;
  const rolledBack = Boolean(rollback) && evaluateCondition(expressionOf(rollback.if), { ...context, failed: false,
    cancelled: context.cancelled || (killed && killedAs === 'cancelled'), outcomes: {},
    needs: { release: { result: conclusion, outputs } } });
  const apiJobs = [{ name: 'release', status: 'completed', conclusion,
    steps: releaseSteps.map((step) => ({ name: step.name, conclusion: concluded.get(step.name) ?? null })) }];
  return { mode: context.inputs.mode, ran: ran.map((step) => step.name), steps: ran, conclusion, outputs, rolledBack, apiJobs };
}

test('舰队迁移在数据库凭据前核同 SHA，备份失败和准入失败都不会执行迁移', () => {
  assert.match(productionWorkflow, /^permissions:\r?\n  contents: read\r?\n  checks: read\r?\n  pull-requests: read\b/m);
  const admission = 'Admit the exact fleet release commit';
  const read = 'Read the fleet migration prerequisites';
  const verify = 'Verify the missing fleet migration list';
  const backup = 'Create and verify encrypted pre-migration backup';
  const requireBackup = 'Require verified backup before migration';
  const recheck = 'Recheck the fleet release commit before applying migrations';
  const apply = 'Apply the named migrations';
  const readback = 'Read back fleet migrations and interfaces';
  const fleet = { fleet_release_run: 'operation', expected_release_sha: 'a'.repeat(40) };
  const readonly = simulateRelease({ ...fleet, mode: 'preflight' });
  const record = 'Record the previous package interface replay';
  const databaseCredential = step => /secrets\.WHIMWREN_\w*DATABASE_URL/.test(step.text);
  assert.deepEqual(readonly.steps.filter(databaseCredential).map(step => step.name), [record, read]);
  assert.deepEqual(readonly.steps.filter(step => /secrets\./.test(step.text)).map(step => step.name), [record, read]);
  assert.ok(readonly.ran.indexOf(admission) < readonly.ran.indexOf(record));
  assert.ok(readonly.ran.indexOf(record) < readonly.ran.indexOf(read));
  assert.ok(!readonly.ran.includes('Preserve release evidence'));
  const mode = { ...fleet, mode: 'migrate', migrations: '20261127120000_fleet_delivery_seal_v1.sql' };
  const admitted = simulateRelease(mode);
  assert.ok(admitted.ran.indexOf(admission) < admitted.steps.findIndex(databaseCredential));
  for (const name of [admission, recheck]) {
    const step = admitted.steps.find(step => step.name === name);
    assert.match(step.text, /GH_TOKEN: \$\{\{ github\.token \}\}/);
    assert.ok(!databaseCredential(step));
  }
  assert.deepEqual(admitted.ran.filter(name => [admission, verify, backup, requireBackup, recheck, apply, readback].includes(name)),
    [admission, verify, backup, requireBackup, recheck, apply, readback]);
  for (const failure of [admission, verify, backup, requireBackup, recheck]) {
    const refused = simulateRelease(mode, failure);
    assert.ok(!refused.ran.includes(apply), failure);
    assert.ok(!refused.ran.includes(readback), failure);
  }
  const partial = simulateRelease(mode, apply);
  assert.equal(partial.conclusion, 'failure');
  assert.ok(partial.ran.includes(readback));
});

// PLAN-seal-preflight-dryrun-20261204 T4. Reading the migration ledger is the only way one round can report what production lacks, so
// it must not be skipped when the replay refused: the step runs once the release gate passed and it is not cancelled, and the failed
// replay still fails the job (so no migrate is dispatched). Before the fix the step's `if` named no status function, so the implicit
// success() dropped it after any earlier failure.
test('回放失败也照读迁移账本：该步骤依赖准入成功而非回放成功，作业仍判失败', () => {
  const admission = 'Admit the exact fleet release commit';
  const read = 'Read the fleet migration prerequisites';
  const fleet = { fleet_release_run: 'operation', expected_release_sha: 'a'.repeat(40) };
  const preflight = { ...fleet, mode: 'preflight' };
  assert.ok(simulateRelease(preflight).ran.includes(read), '准入与回放都成功时读账本');
  // Task 976a131c PR-2: the replay runs in the previous-interfaces job; its failure fails the release job's require step.
  const replayFailed = simulateRelease(preflight, null, 'failure');
  assert.ok(replayFailed.ran.includes(read), '回放失败时仍读迁移账本');
  assert.equal(replayFailed.conclusion, 'failure', '回放失败时作业仍判失败');
  const admissionFailed = simulateRelease(preflight, admission);
  assert.ok(!admissionFailed.ran.includes(read), '准入失败时不读迁移账本');
  const readStep = releaseSteps.find(step => step.name === read);
  const admissionStep = releaseSteps.find(step => step.name === admission);
  assert.ok(readStep, read);
  assert.ok(admissionStep?.id, '准入步骤需要 id，读账本步骤才能引用它的 outcome');
  const condition = readStep.condition ?? '';
  assert.doesNotMatch(readStep.text, /steps\.replay\b|needs\.previous-interfaces/, '读账本不依赖回放的结果');
  assert.match(condition, new RegExp(`steps\\.${admissionStep.id}\\.outcome == 'success'`), '读账本依赖准入成功');
  assert.match(condition, /!\s*cancelled\(\)|always\(\)/, '自带状态函数，不靠隐式 success()');
});

const RELEASE_ORDER = [
  'Check production database credential', 'Verify projection and MTPE behavior', 'Build exact Worker source',
  'Verify and build Whimwren Connect release source', 'Verify database prerequisites and record projection state',
  'Check Cloudflare deployment credential', 'Record the Worker versions production serves',
  'Consume the Owner Grant for this commit', 'Ensure Storage job queue exists', 'Ensure Storage staging bucket exists', 'Deploy Whimwren PDF extractor Worker',
  'Deploy Whimwren production Worker', 'Wait until production serves this commit',
  'Verify production serves the repository Agent contract', 'Verify the PDF extractor service binding',
  'Deploy Whimwren Connect Worker', 'Verify Whimwren Connect production release',
  'Verify projection currentness after deployment', 'Verify exact live commit and currentness transport', 'Preserve release evidence',
];
const ROLLBACK_STEP = 'Roll back the Workers after a failed deploy or verification';
// Task 57445713 (甲 1): the release job's step that hands the rollback to the rollback job, under the rollback's condition.
const HANDOFF_STEP = 'Hand the Worker rollback to the rollback job';
// A step that changes production Workers (or reads them to roll back).
const touchesWorkers = (step) => /wrangler (deploy|rollback|queues create)|release-worker-versions\.mjs/.test(step.text);
// Drill test project sync (Task 87d330d0, design §2.1): after everything else,
// every mode exports production's applied migration list for the test project.
const APPLIED_EXPORT_STEPS = ['Export the applied production history', 'Publish the applied production history'];
const DRILL_STEP = 'Fail the rollback drill after every verification passed';
const G6_STEP = 'Verify exact live commit and currentness transport';
const G6_REPORT_STEP = 'Report an unconfirmed G6 attestation';
const RECORD_STEP = 'Record the Worker versions production serves';
const QUEUE_STEP = 'Ensure Storage job queue exists';
// Task 489152fa (B5 cleanup): the R2 bucket step follows the queue step with the same read-first, release-only-read shape.
const BUCKET_STEP = 'Ensure Storage staging bucket exists';
const VERIFY_STEPS = ['Wait until production serves this commit', 'Verify production serves the repository Agent contract',
  'Verify the PDF extractor service binding', 'Verify Whimwren Connect production release', 'Verify projection currentness after deployment'];
const DEPLOY_STEPS = ['Deploy Whimwren PDF extractor Worker', 'Deploy Whimwren production Worker', 'Deploy Whimwren Connect Worker'];
// Release door v1: the steps that call whimwren-release-door.mjs consume a grant
// (deploy in its own step, migrate inside the apply step's transaction).
const grantSteps = (run) => run.steps.filter((step) => /\n {10}[^\n#]*node (?:\.\.\/\.\.\/)?scripts\/ci\/whimwren-release-door\.mjs /.test(step.text));
const writesAttestation = (step) => /verify-currentness-transport\.mjs --production /.test(step.text);
const MIGRATION = '20261003170000_owner_grants_release_door.sql';
// The production wrangler configuration, read as Wrangler reads it (JSONC).
const PRODUCTION_WRANGLER = fileURLToPath(new URL('../wrangler.production.jsonc', import.meta.url));

test('release mode runs preflight, deploy and verification in one run and uses its one grant once', () => {
  const run = simulateRelease({ mode: 'release' });
  assert.equal(run.conclusion, 'success');
  const positions = RELEASE_ORDER.map((name) => run.ran.indexOf(name));
  assert.ok(positions.every((position, i) => position >= 0 && (i === 0 || position > positions[i - 1])),
    JSON.stringify(Object.fromEntries(RELEASE_ORDER.map((name, i) => [name, positions[i]]))));
  assert.deepEqual(grantSteps(run).map((step) => step.name), ['Consume the Owner Grant for this commit']);
  for (const name of ['Check production backup encryption credential', 'Verify backup and migration database identity',
    'Create and verify encrypted pre-migration backup', 'Require verified backup before migration',
    'Record migration database login role', 'Apply the named migrations']) {
    assert.ok(!run.ran.includes(name), name);
  }
  for (const name of [HANDOFF_STEP, DRILL_STEP, G6_REPORT_STEP]) assert.ok(!run.ran.includes(name), name);
  assert.ok(!run.rolledBack, 'a successful release rolled back');
  const [deployGrant] = grantSteps(run);
  // A release consumes as deploy: the step names deploy for both modes.
  assert.match(deployGrant.text, /whimwren-release-door\.mjs input --mode deploy \|/);
  assert.doesNotMatch(deployGrant.text, /RELEASE_MODE/);
  assert.match(deployGrant.text, /NODE_OPTIONS: ''/);
  // Every credential is checked before the grant is used.
  const grantAt = run.ran.indexOf('Consume the Owner Grant for this commit');
  run.ran.forEach((name, index) => { if (/^Check .* credentials?$/.test(name)) assert.ok(index < grantAt, name); });
});

// Fable 1121 §6.1, review high 2: the G6 attestation is outside the rollback.
// It runs (and writes) only when everything before it succeeded, after the
// step that hands the rollback on; its own failure does not roll production back.
test('the G6 attestation runs after the rollback step, only when everything succeeded, and its failure rolls nothing back', () => {
  const at = (run, name) => run.ran.indexOf(name);
  const g6 = releaseSteps.find((s) => s.name === G6_STEP);
  assert.equal(releaseSteps.filter(writesAttestation).length, 1);
  assert.ok(releaseSteps.indexOf(g6) > releaseSteps.findIndex((s) => s.name === HANDOFF_STEP));
  // The step is main's verifier unchanged: verify and write in one.
  assert.match(g6.text, /\n {8}run: node scripts\/verify-currentness-transport\.mjs --production --evidence-out \.sites-runtime\/release-evidence\/currentness-attestation\.json(?:\n|$)/);
  assert.match(g6.text, /WHIMWREN_ATTESTATION_DATABASE_URL: \$\{\{ secrets\.WHIMWREN_ATTESTATION_DATABASE_URL_V2 \}\}/);
  assert.match(g6.text, /\n {8}id: g6\n/);
  for (const mode of ['deploy', 'release']) {
    const ok = simulateRelease({ mode });
    assert.equal(ok.conclusion, 'success');
    assert.deepEqual(ok.ran.slice(at(ok, G6_STEP) + 1), ['Preserve release evidence', ...APPLIED_EXPORT_STEPS],
      'only the evidence upload and the read-only applied-history export follow the attestation');
    // A failed deploy, check, queue or grant: the G6 step never writes.
    for (const failAt of ['Consume the Owner Grant for this commit', QUEUE_STEP, BUCKET_STEP, ...DEPLOY_STEPS, ...VERIFY_STEPS]) {
      const failed = simulateRelease({ mode }, failAt);
      assert.equal(failed.conclusion, 'failure');
      assert.deepEqual(failed.steps.filter(writesAttestation), [], `${mode}: ${failAt} wrote the attestation`);
      // Before the first deploy nothing changed production: no rollback (review M1).
      assert.equal(failed.rolledBack, !['Consume the Owner Grant for this commit', QUEUE_STEP, BUCKET_STEP].includes(failAt), `${mode}: ${failAt}`);
      assert.ok(!failed.ran.includes(G6_REPORT_STEP), `${mode}: ${failAt}`);
    }
    // The G6 step itself fails: the run fails, nothing rolls back, the summary says so.
    const g6Failed = simulateRelease({ mode }, G6_STEP);
    assert.equal(g6Failed.conclusion, 'failure');
    assert.ok(!g6Failed.rolledBack, `${mode}: a G6 failure rolled back`);
    assert.ok(at(g6Failed, G6_REPORT_STEP) > at(g6Failed, G6_STEP));
  }
  const report = releaseSteps.find((s) => s.name === G6_REPORT_STEP);
  assert.match(report.text, /GITHUB_STEP_SUMMARY/);
  assert.match(report.text, /not rolled back/);
  assert.match(report.text, /run the whimwren-currentness-post-deploy-attestation workflow/);
  assert.doesNotMatch(report.text, /secrets\./);
});

test('the rollback drill fails a fully verified release before the rollback and the attestation', () => {
  // The model runs no script: the drill step's `exit 1` (pinned below) is its failure.
  const drill = simulateRelease({ mode: 'release', rollback_drill: 'fail' }, DRILL_STEP);
  assert.equal(drill.conclusion, 'failure');
  assert.ok(drill.ran.includes(DRILL_STEP));
  assert.ok(drill.rolledBack, 'the fail drill did not roll back');
  const at = (name) => drill.ran.indexOf(name);
  for (const name of [...DEPLOY_STEPS, ...VERIFY_STEPS]) assert.ok(at(name) >= 0 && at(name) < at(DRILL_STEP), name);
  assert.ok(at(DRILL_STEP) < at(HANDOFF_STEP));
  assert.deepEqual(drill.steps.filter(writesAttestation), []);
  // Task 57445713: the cancel drill waits on that step until the run is cancelled, and the rollback job rolls back.
  const cancelled = simulateRelease({ mode: 'release', rollback_drill: 'cancel' }, null, undefined, { cancelAt: DRILL_STEP });
  assert.equal(cancelled.conclusion, 'cancelled');
  assert.ok(cancelled.rolledBack, 'the cancel drill did not roll back');
  assert.deepEqual(cancelled.steps.filter(writesAttestation), []);
  // Off (the default), and in deploy mode, the drill is not on the path.
  assert.ok(!simulateRelease({ mode: 'release' }).ran.includes(DRILL_STEP));
  for (const rollback_drill of ['fail', 'cancel']) assert.ok(!simulateRelease({ mode: 'deploy', rollback_drill }).ran.includes(DRILL_STEP));
  // It can only fail the run: no credential, no other effect.
  const step = releaseSteps.find((s) => s.name === DRILL_STEP);
  assert.ok(step, DRILL_STEP);
  assert.doesNotMatch(step.text, /secrets\.|continue-on-error/);
  // Its whole script: one message; cancel waits (until the run is cancelled or the step's 10 minutes fail it), fail exits 1
  // (the text after it is the next step's comment).
  assert.match(step.text, /\n {8}timeout-minutes: 10\n/);
  assert.match(step.text, /\n {8}run: \|\n {10}echo "[^"\n]*"\n {10}if \[ "\$ROLLBACK_DRILL" = cancel \]; then\n {12}echo "[^"\n]*"\n {12}sleep infinity\n {10}fi\n {10}exit 1(?:\n {6}#[^\n]*)*\n?$/);
  assert.match(productionWorkflow, /\n      rollback_drill:\n[\s\S]*?type: choice\n        options:\n          - none\n          - fail\n          - cancel\n        default: none\n/);
});

test('only deploy and release reach production Workers; the single-step modes keep their own steps', () => {
  for (const mode of ['preflight', 'backup', 'migrate', 'source-capture']) {
    const inputs = { mode, migrations: mode === 'migrate' ? MIGRATION : '',
      source_request_id: mode === 'source-capture' ? 'r' : '', source_request_digest: mode === 'source-capture' ? 'd' : '' };
    for (const failAt of [null, 'Verify projection and MTPE behavior', 'Apply the named migrations']) {
      const run = simulateRelease(inputs, failAt);
      assert.deepEqual(run.steps.filter(touchesWorkers).map((step) => step.name), [], `${mode} ${failAt}`);
      assert.deepEqual(run.steps.filter(writesAttestation), [], `${mode} ${failAt}`);
    }
  }
  assert.deepEqual(grantSteps(simulateRelease({ mode: 'migrate', migrations: MIGRATION })).map((s) => s.name),
    ['Apply the named migrations']);
  assert.deepEqual(grantSteps(simulateRelease({ mode: 'deploy' })).map((s) => s.name), ['Consume the Owner Grant for this commit']);
  assert.ok(!simulateRelease({ mode: 'deploy' }).ran.includes('Apply the named migrations'));
  assert.ok(simulateRelease({ mode: 'backup' }).ran.includes('Create and verify encrypted pre-migration backup'));
});

test('a failed deploy or post-deploy verification rolls the Workers back and the release still fails', () => {
  for (const mode of ['release', 'deploy']) {
    for (const failAt of [...DEPLOY_STEPS, ...VERIFY_STEPS]) {
      const run = simulateRelease({ mode }, failAt);
      assert.equal(run.conclusion, 'failure', failAt);
      assert.ok(run.rolledBack, `${mode}: ${failAt} did not roll back`);
      assert.ok(run.ran.indexOf(HANDOFF_STEP) > run.ran.indexOf(failAt));
      assert.ok(run.ran.indexOf(HANDOFF_STEP) < run.ran.indexOf('Preserve release evidence'));
      if (failAt.startsWith('Wait until')) assert.ok(!run.ran.includes('Deploy Whimwren Connect Worker'));
    }
    // Nothing was recorded: nothing to roll back to, and no grant was used.
    for (const failAt of ['Verify database prerequisites and record projection state', RECORD_STEP]) {
      const run = simulateRelease({ mode }, failAt);
      assert.equal(run.conclusion, 'failure');
      assert.ok(!run.rolledBack && !run.ran.includes(HANDOFF_STEP), failAt);
      assert.deepEqual(grantSteps(run), [], failAt);
      assert.ok(!run.ran.some((name) => /^Deploy |^Ensure Storage/.test(name)), failAt);
    }
  }
  const migrated = simulateRelease({ mode: 'migrate', migrations: MIGRATION }, 'Apply the named migrations');
  assert.ok(!migrated.rolledBack && !migrated.ran.some((name) => /^Deploy /.test(name)));
  // Task 57445713: the rollback command is the rollback job's step, word for word.
  // b9f75f0e: node is the binary captured before the install, not a PATH-resolved one.
  const step = rollbackSteps.find((s) => s.name === ROLLBACK_STEP);
  assert.match(step.text, /"\$WHIMWREN_NODE_BIN" scripts\/release-worker-versions\.mjs rollback --from \.sites-runtime\/release-evidence\/worker-versions\.json --out \.sites-runtime\/release-evidence\/worker-rollback\.json/);
  assert.match(step.text, /CLOUDFLARE_API_TOKEN: \$\{\{ secrets\.WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2 \}\}/);
  const record = releaseSteps.find((s) => s.name === RECORD_STEP);
  assert.match(record.text, /RELEASE_MODE: \$\{\{ inputs\.mode \}\}/);
  assert.match(record.text, /"\$WHIMWREN_NODE_BIN" scripts\/release-worker-versions\.mjs record --mode "\$RELEASE_MODE" --out \.sites-runtime\/release-evidence\/worker-versions\.json/);
  // Nothing on the release path may fail quietly; the only steps that may are the applied-history export.
  assert.deepEqual(releaseSteps.filter((s) => /continue-on-error/.test(s.text)).map((s) => s.name), APPLIED_EXPORT_STEPS);
  assert.deepEqual(rollbackSteps.filter((s) => /continue-on-error/.test(s.text)).map((s) => s.name), []);
  for (const file of ['worker-versions', 'worker-rollback']) {
    assert.match(productionWorkflow, new RegExp(`release-evidence/${file}\\.json\\n`));
  }
});

// Review high 1: creating the queue is not undone by a Worker rollback. In
// release mode the queue step only reads; a missing queue stops the release.
// b9f75f0e: the step spawns wrangler through "$WHIMWREN_NODE_BIN" and the
// lockfile-installed cli.js, so the stand-in is that binary: every call is
// logged and `queues info` fails as for a missing queue.
test('release never creates the Storage job queue; deploy still creates a missing one', async () => {
  const step = releaseSteps.find((s) => s.name === QUEUE_STEP);
  const script = step.text.slice(step.text.indexOf('run: |\n') + 'run: |\n'.length)
    .split('\n').filter((line) => /^ {10}/.test(line)).map((line) => line.slice(10)).join('\n');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'release-queue-'));
  try {
    const calls = path.join(dir, 'calls');
    // A stand-in node: `$@` is the cli.js path plus the wrangler arguments;
    // `queues info` fails as for a missing queue; every call is logged.
    await writeFile(path.join(dir, 'node-bin'), `#!/usr/bin/env bash\necho "$*" >> "${calls.replaceAll('\\', '/')}"\n[ "$3" = info ] && exit 1\nexit 0\n`);
    const run = async (mode) => {
      await writeFile(calls, '');
      const result = spawnSync('bash', ['-c', `chmod +x ./node-bin; WHIMWREN_NODE_BIN=./node-bin GITHUB_WORKSPACE="$PWD"; ${script}`], { cwd: dir, encoding: 'utf8',
        env: { ...process.env, RELEASE_MODE: mode } });
      return { status: result.status, calls: (await readFile(calls, 'utf8')).trim().split('\n').filter(Boolean) };
    };
    // The logged call is the absolute cli.js path plus the wrangler arguments;
    // the CLI tail is the part the workflow pins, not the temp directory prefix.
    const tail = (call) => call.slice(call.lastIndexOf('wrangler-dist/cli.js '));
    const release = await run('release');
    assert.notEqual(release.status, 0);
    assert.deepEqual(release.calls.map(tail), ['wrangler-dist/cli.js queues info whimwren-storage-jobs']);
    const deploy = await run('deploy');
    assert.equal(deploy.status, 0);
    assert.deepEqual(deploy.calls.map(tail), ['wrangler-dist/cli.js queues info whimwren-storage-jobs', 'wrangler-dist/cli.js queues create whimwren-storage-jobs']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  assert.match(step.text, /RELEASE_MODE: \$\{\{ inputs\.mode \}\}/);
});

// Fable 1121 item 6: a step timeout is a failure and reaches the rollback; a
// job timeout is a cancellation and now reaches it too (failure() || cancelled()).
// So every step a deploy or
// release runs has its own timeout, and the job outlasts the longest path.
// Task 57445713: the rollback runs in its own job, so the release job's paths
// end at the hand-off step and the rollback job is summed on its own.
// Task 489152fa B5a PR-B2 (test 6): the queue is the new one, and each deploy step cuts its predecessor over before
// the deploy runs in the same step: no new step, no new job, no new input.
test('B5a-B2 6: the release workflow cuts the predecessor over inside the deploy step and names the new queue', () => {
  const workflow = parseWorkflow(productionWorkflow);
  assert.deepEqual(Object.keys(workflow.jobs).sort(), ['previous-interfaces', 'release', 'rollback']);
  assert.doesNotMatch(productionWorkflow, /domain_cutover/);
  const queue = parsedReleaseStep(QUEUE_STEP);
  assert.match(queue.run, /cli\.js" queues info whimwren-storage-jobs/);
  assert.match(queue.run, /::error::whimwren-storage-jobs is missing or unreadable/);
  assert.match(queue.run, /cli\.js" queues create whimwren-storage-jobs/);
  assert.doesNotMatch(queue.run, /clued-storage-jobs/);
  // Task 489152fa (B5 cleanup): the R2 bucket step mirrors the queue step: read first, release only reads,
  // deploy creates a missing bucket and reads it back at once.
  const bucket = parsedReleaseStep(BUCKET_STEP);
  assert.match(bucket.run, /cli\.js" r2 bucket list 2>\/dev\/null \| grep -qw whimwren-storage-staging/);
  assert.match(bucket.run, /::error::whimwren-storage-staging is missing or unreadable/);
  assert.match(bucket.run, /cli\.js" r2 bucket create whimwren-storage-staging/);
  assert.match(bucket.run, /::error::whimwren-storage-staging missing after create/);
  assert.doesNotMatch(bucket.run, /clued-storage/);
  const record = '.sites-runtime/release-evidence/worker-versions.json';
  // The configuration names are assembled here, so this test never writes one as a literal (the release-path guard).
  const mainConfig = ['wrangler', 'production.jsonc'].join('.');
  const connectConfig = ['../whimwren-connect/wrangler', 'production.jsonc'].join('.');
  const main = parsedReleaseStep('Deploy Whimwren production Worker');
  assert.match(main.run, /^set -euo pipefail\n/);
  assert.ok(main.run.split('\n').includes(`"$WHIMWREN_NODE_BIN" scripts/worker-domain-cutover.mjs stop-predecessor-cron --record ${record}`),
    main.run);
  assert.ok(main.run.indexOf('stop-predecessor-cron') < main.run.indexOf(`cli.js" deploy --config ${mainConfig} --keep-vars`),
    'stop-predecessor-cron runs before the main Worker deploy');
  const connect = parsedReleaseStep('Deploy Whimwren Connect Worker');
  assert.match(connect.run, /^set -euo pipefail\n/);
  assert.ok(connect.run.split('\n').includes(`"$WHIMWREN_NODE_BIN" scripts/worker-domain-cutover.mjs take-predecessor-routes --record ${record}`),
    connect.run);
  assert.ok(connect.run.indexOf('take-predecessor-routes') < connect.run.indexOf(`--config ${connectConfig} --no-bundle --keep-vars`),
    'take-predecessor-routes runs before the Connect Worker deploy');
  // The PDF extractor has no predecessor holding anything: its step is unchanged.
  assert.match(parsedReleaseStep('Deploy Whimwren PDF extractor Worker').run, /^\n?"\$WHIMWREN_NODE_BIN".*deploy --config wrangler\.pdf-extractor\.jsonc"?$/);
  assert.doesNotMatch(parsedReleaseStep('Deploy Whimwren PDF extractor Worker').run, /worker-domain-cutover/);
});

test('every deploy and release step has a timeout, and the job timeout covers the longest path', async () => {
  const workers = await import('../scripts/release-worker-versions.mjs');
  const postflight = await import('../scripts/projection-postflight.mjs');
  const minutes = (step) => Number(/\n {8}timeout-minutes: (\d+)\n/.exec(`\n${step.text}\n`)?.[1]);
  // Every way through: success, the G6 step failing, and a failure at each
  // step after the record, which runs the rollback.
  const paths = [simulateRelease({ mode: 'deploy' }), simulateRelease({ mode: 'release' }),
    simulateRelease({ mode: 'release' }, G6_STEP),
    ...[...RELEASE_ORDER.slice(RELEASE_ORDER.indexOf(RECORD_STEP) + 1, -2)].map((name) => simulateRelease({ mode: 'release' }, name)),
    simulateRelease({ mode: 'release', rollback_drill: 'fail' }, DRILL_STEP)];
  for (const run of paths) {
    const jobTimeout = jobTimeoutMinutes(run.mode);
    for (const step of run.steps) assert.ok(minutes(step) > 0, `${step.name} has no timeout-minutes`);
    const total = run.steps.reduce((sum, step) => sum + minutes(step), 0);
    // Five minutes for the runner's own set-up and post steps.
    assert.ok(jobTimeout >= total + 5, JSON.stringify({ jobTimeout, total, last: run.ran.at(-1) }));
  }
  for (const step of rollbackSteps) assert.ok(minutes(step) > 0, `rollback job: ${step.name} has no timeout-minutes`);
  const rollbackTotal = rollbackSteps.reduce((sum, step) => sum + minutes(step), 0);
  assert.ok(jobTimeoutMinutes('release', '', productionRollbackJob) >= rollbackTotal + 5, String(rollbackTotal));
  const step = (name) => releaseSteps.find((s) => s.name === name) ?? rollbackSteps.find((s) => s.name === name);
  // The edge window is PROPAGATION_WINDOW_MS (Task df6dc467; its own test
  // fails until main carries it); 120 s is its value there.
  const live = await import('../scripts/currentness-live-build.mjs');
  const rollbackMs = workers.rollbackWorstCaseMs(live.PROPAGATION_WINDOW_MS ?? 120_000);
  assert.ok(minutes(step(ROLLBACK_STEP)) * 60_000 >= rollbackMs, String(rollbackMs));
  assert.ok(minutes(step(RECORD_STEP)) * 60_000 >= workers.RECORD_WORST_CASE_MS, String(workers.RECORD_WORST_CASE_MS));
  // Projection: the window (Cron period + 2 minutes) plus five, as Fable 1121 §6.1 sets it.
  const production = await postflight.readWranglerConfig(PRODUCTION_WRANGLER);
  const windowMinutes = postflight.windowMs(postflight.cronPeriodMinutes(production)) / 60_000;
  assert.equal(minutes(step('Verify projection currentness after deployment')), windowMinutes + 5);
  assert.ok(windowMinutes * 60_000 + postflight.CALL_TIMEOUT_MS <= (windowMinutes + 5) * 60_000);
});

// Review of #1121 after main, B1: the longer job timeout is for a deploy or a
// release with its rollback. Every other mode keeps main's 45 minutes: the
// migrate steps have no step timeout, so a stalled migration (DDL waiting on a
// lock) must still free the concurrency group that every deploy waits on.
test('only deploy and release get the longer job timeout; every other mode keeps 45 minutes', () => {
  const options = /\n {8}options:\n((?: {10}- \S+\n)+)/.exec(productionWorkflow)?.[1].trim().split('\n').map((line) => line.trim().slice(2));
  assert.deepEqual(options, RELEASE_MODES, 'a new mode must be placed on one side of the job timeout');
  for (const mode of RELEASE_MODES) {
    if (mode === 'deploy' || mode === 'release') assert.ok(jobTimeoutMinutes(mode) > 45, mode);
    // fleet-accept reads two small files and makes one database call.
    else if (mode === 'fleet-accept') assert.equal(jobTimeoutMinutes(mode), 10, mode);
    else assert.equal(jobTimeoutMinutes(mode), 45, mode);
  }
});

// Review of #1121 after main, M1: the versions are recorded before the grant,
// but production changes only from the first deploy step. A failure before it
// (the release door refusing the grant, the queue check) rolls nothing back,
// so it reads nothing again, waits no propagation window and raises no
// "rolled back" alarm for a run that never touched production.
test('a failure before the first deploy step runs no rollback; from the first deploy on every failure does', () => {
  // b9f75f0e: the first deploy spawns the lockfile-installed CLI, not `npx wrangler`.
  const firstDeploy = releaseSteps.find((s) => /wrangler-dist\/cli\.js" deploy\b/.test(s.text));
  assert.equal(firstDeploy?.name, DEPLOY_STEPS[0]);
  for (const mode of ['deploy', 'release']) {
    for (const failAt of ['Consume the Owner Grant for this commit', QUEUE_STEP, BUCKET_STEP]) {
      const run = simulateRelease({ mode }, failAt);
      assert.equal(run.conclusion, 'failure', `${mode}: ${failAt}`);
      assert.ok(!run.rolledBack, `${mode}: ${failAt} rolled back before any deploy`);
      assert.ok(!run.ran.some((name) => DEPLOY_STEPS.includes(name)), `${mode}: ${failAt}`);
    }
    // The first deploy failing (a step timeout is a failure too) may have changed production.
    for (const failAt of [...DEPLOY_STEPS, ...VERIFY_STEPS]) {
      assert.ok(simulateRelease({ mode }, failAt).rolledBack, `${mode}: ${failAt} did not roll back`);
    }
  }
  assert.ok(simulateRelease({ mode: 'release', rollback_drill: 'fail' }, DRILL_STEP).rolledBack);
  // A cancelled run (or a job timeout) rolls back too, once the first deploy was reached: the hand-off step keeps the condition.
  const step = releaseSteps.find((s) => s.name === HANDOFF_STEP);
  const rolls = (first) => evaluateCondition(step.condition, { inputs: { mode: 'release' }, failed: false, cancelled: true, outcomes: { worker_versions: 'success', first_deploy: first } });
  for (const first of ['success', 'failure', 'cancelled']) assert.ok(rolls(first), `cancelled, first_deploy ${first}`);
  assert.ok(!rolls('skipped'));
});

const HEAD_COMMIT = 'c'.repeat(40), EDGE_COMMIT = 'e'.repeat(40);
// What the public edge serves: the main Worker's /healthz and Connect's smoke.
const servedEdge = (commit = EDGE_COMMIT, revision = 'r1') =>
  ({ 'whimwren-cloud': { source_commit: commit }, 'whimwren-connect': { source_commit: commit, revision } });
// `git diff --quiet <commit> HEAD -- <files>` as a function: true when identical.
const gitSame = (differs = []) => async (commit, files) => {
  const { WRANGLER_CONFIGS } = await import('../scripts/release-worker-versions.mjs');
  assert.deepEqual(files, WRANGLER_CONFIGS);
  return !differs.includes(commit);
};
const noSleep = async () => {};

test('the rollback restores each changed Worker to its recorded version, last deployed first, and reports it', async () => {
  const { WORKERS, main, recordVersions, rollbackVersions, renderRollbackSummary, servedVersion } =
    await import('../scripts/release-worker-versions.mjs');
  // The names are the ones the deploy steps' configurations publish (read as Wrangler reads them).
  const { readWranglerConfig } = await import('../scripts/projection-postflight.mjs');
  const { WRANGLER_CONFIGS } = await import('../scripts/release-worker-versions.mjs');
  const repository = fileURLToPath(new URL('../../../', import.meta.url));
  for (const [index, { name }] of WORKERS.entries()) {
    assert.equal((await readWranglerConfig(path.join(repository, WRANGLER_CONFIGS[index]))).name, name, name);
  }
  const id = (n) => `${String(n).repeat(8)}-0000-4000-8000-${String(n).repeat(12)}`;
  const status = (version) => ({ status: 0, stdout: JSON.stringify({ id: 'd', versions: [{ version_id: version, percentage: 100 }] }) });
  assert.equal(servedVersion(`banner\n${status(id(1)).stdout}\n`), id(1));
  assert.equal(servedVersion(JSON.stringify({ versions: [{ version_id: id(1), percentage: 60 }, { version_id: id(2), percentage: 40 }] })), null);
  const fakeCloudflare = (served, { failRollback = [] } = {}) => {
    const calls = [];
    const wrangler = async (args) => {
      calls.push(args);
      if (args[0] === 'deployments') return status(served[args[3]]);
      if (args[0] === 'rollback') {
        if (failRollback.includes(args[3])) return { status: 1, stdout: '', stderr: 'rollback refused' };
        served[args[3]] = args[1];
        return { status: 0, stdout: '', stderr: '' };
      }
      throw new Error(`unexpected wrangler ${args.join(' ')}`);
    };
    return { wrangler, calls, served };
  };
  const wait = noSleep;
  const env = { GITHUB_SHA: HEAD_COMMIT, GITHUB_RUN_ID: '42' };
  const edges = { readEdges: async () => servedEdge(), gitSameFiles: gitSame(), sleep: noSleep, windowMs: 120_000 };
  const before = { 'whimwren-storage-pdf': id(1), 'whimwren-cloud': id(2), 'whimwren-connect': id(3) };
  const recorded = await recordVersions({ wrangler: fakeCloudflare({ ...before }).wrangler, wait, env, mode: 'release', ...edges });
  assert.deepEqual(recorded.workers, Object.entries(before).map(([name, version_id]) => ({ name, version_id })));
  assert.deepEqual(recorded.edge, servedEdge());
  // A split deployment stops the release before anything is deployed.
  await assert.rejects(recordVersions({ wait, env, mode: 'release', ...edges,
    wrangler: async () => ({ status: 0, stdout: '{"versions":[]}' }) }), /whimwren-storage-pdf does not serve exactly one version/);
  // The PDF extractor and the main Worker were deployed, then verification failed.
  const cloud = fakeCloudflare({ ...before, 'whimwren-storage-pdf': id(4), 'whimwren-cloud': id(5) });
  const result = await rollbackVersions({ recorded, wrangler: cloud.wrangler, wait, env, ...edges });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'restored');
  assert.deepEqual(cloud.served, before);
  assert.deepEqual(result.workers.map((w) => [w.name, w.action]),
    [['whimwren-connect', 'unchanged'], ['whimwren-cloud', 'rolled_back'], ['whimwren-storage-pdf', 'rolled_back']]);
  assert.deepEqual(cloud.calls.filter((args) => args[0] === 'rollback').map((args) => args.slice(0, 4)),
    [['rollback', id(2), '--name', 'whimwren-cloud'], ['rollback', id(1), '--name', 'whimwren-storage-pdf']]);
  assert.ok(cloud.calls.filter((args) => args[0] === 'rollback').every((args) => args.includes('--yes')));
  const summary = renderRollbackSummary(result);
  assert.ok(summary.includes(`| \`whimwren-cloud\` | \`${id(2)}\` | \`${id(5)}\` | rolled_back |`), summary);
  assert.match(summary, /database is forward-only and was not rolled back/);
  assert.match(summary, /Production serves the recorded versions again/);
  // The declared limit: hand-made changes outside the repository are not restored.
  assert.match(summary, /not restored by a rollback/);
  // A refused rollback is reported and fails the step.
  const refused = await rollbackVersions({ recorded, wait, env, ...edges,
    wrangler: fakeCloudflare({ ...before, 'whimwren-cloud': id(5) }, { failRollback: ['whimwren-cloud'] }).wrangler });
  assert.equal(refused.ok, false);
  assert.match(renderRollbackSummary(refused), /rollback_failed: rollback refused[\s\S]*not restored/i);
  await assert.rejects(rollbackVersions({ recorded: { ...recorded, workers: recorded.workers.slice(1) }, wait, env, ...edges }), /not a valid record/);

  // The commands the workflow runs: record, then rollback with the summary.
  const dir = await mkdtemp(path.join(os.tmpdir(), 'worker-versions-'));
  const files = { versions: path.join(dir, 'v.json'), rollback: path.join(dir, 'r.json'), summary: path.join(dir, 's.md') };
  await writeFile(files.summary, '');
  const log = console.log; const error = console.error; const errors = [];
  console.log = () => {}; console.error = (line) => errors.push(line);
  try {
    // B5a PR-B2: the record CLI reads what the predecessor Workers still hold; here they are gone (HTTP 404).
    const absent = async () => ({ ok: false, status: 404, json: async () => ({ success: false, errors: [] }), text: async () => '{}' });
    const cloudEnv = { ...env, CLOUDFLARE_API_TOKEN: 't', CLOUDFLARE_ACCOUNT_ID: 'a' };
    assert.equal(await main(['record', '--mode', 'release', '--out', files.versions],
      { wrangler: fakeCloudflare({ ...before }).wrangler, wait, env: cloudEnv, fetchImpl: absent, ...edges }), 0);
    const failed = fakeCloudflare({ ...before, 'whimwren-connect': id(6) });
    assert.equal(await main(['rollback', '--from', files.versions, '--out', files.rollback],
      { wrangler: failed.wrangler, wait, env: { ...env, GITHUB_STEP_SUMMARY: files.summary }, ...edges }), 0);
    assert.deepEqual(failed.served, before);
    assert.match(await readFile(files.summary, 'utf8'), /Automatic Worker rollback[\s\S]*`whimwren-connect`[^\n]*rolled_back/);
    assert.equal(JSON.parse(await readFile(files.rollback, 'utf8')).ok, true);
    assert.ok(errors.some((line) => /::error title=Release rolled back::Rolled back whimwren-connect/.test(line)));
    assert.equal(await main(['rollback'], { env }), 2);
    assert.equal(await main(['record', '--out', files.versions], { env }), 2, 'record names its mode');
  } finally {
    console.log = log; console.error = error;
    await rm(dir, { recursive: true, force: true });
  }
});

// Fable 1121 §6.1, review high 1: a release runs only when the three wrangler
// production configurations are byte for byte those of the commit the edge
// serves (git diff, no key list). Otherwise it stops before the grant.
test('a release whose wrangler configuration differs from the commit the edge serves is refused before anything is deployed', async () => {
  const { recordVersions } = await import('../scripts/release-worker-versions.mjs');
  const source = await readFile(new URL('../scripts/release-worker-versions.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /UNVERSIONED_KEYS|triggers|queues\.consumers/, 'no key-by-key comparison');
  const id = (n) => `${String(n).repeat(8)}-0000-4000-8000-${String(n).repeat(12)}`;
  const versions = { 'whimwren-storage-pdf': id(1), 'whimwren-cloud': id(2), 'whimwren-connect': id(3) };
  let deploys = 0;
  const wrangler = async (args) => {
    if (args[0] === 'deployments') return { status: 0, stdout: JSON.stringify({ versions: [{ version_id: versions[args[3]], percentage: 100 }] }) };
    deploys += 1; return { status: 0, stdout: '' };
  };
  const base = { wrangler, wait: noSleep, env: { GITHUB_SHA: HEAD_COMMIT }, readEdges: async () => servedEdge() };
  // The edge commits differ from HEAD in any of the three files.
  await assert.rejects(recordVersions({ ...base, mode: 'release', gitSameFiles: gitSame([EDGE_COMMIT]) }),
    (error) => /deploy mode/.test(error.message) && /nothing was deployed/.test(error.message));
  // Connect's edge on another commit than the main Worker's: both are compared.
  const other = 'f'.repeat(40);
  const split = { ...servedEdge(), 'whimwren-connect': { source_commit: other, revision: 'r1' } };
  await assert.rejects(recordVersions({ ...base, mode: 'release', readEdges: async () => split, gitSameFiles: gitSame([other]) }), /nothing was deployed/);
  // git cannot compare (unknown commit): refused.
  await assert.rejects(recordVersions({ ...base, mode: 'release', gitSameFiles: async () => { throw new Error('bad object'); } }), /nothing was deployed/);
  // The edge commit cannot be read: refused.
  for (const edge of [{ ...servedEdge(), 'whimwren-cloud': { error: 'timeout' } }, { ...servedEdge(), 'whimwren-connect': { error: 'http 503' } }]) {
    await assert.rejects(recordVersions({ ...base, mode: 'release', readEdges: async () => edge, gitSameFiles: gitSame() }), /nothing was deployed/);
    const recorded = await recordVersions({ ...base, mode: 'deploy', readEdges: async () => edge, gitSameFiles: gitSame() });
    assert.ok(Object.values(recorded.edge).some((value) => value.error));
  }
  // deploy keeps publishing such commits and records that the files differ.
  const deployed = await recordVersions({ ...base, mode: 'deploy', gitSameFiles: gitSame([EDGE_COMMIT]) });
  assert.equal(deployed.config_identical, false);
  const same = await recordVersions({ ...base, mode: 'release', gitSameFiles: gitSame() });
  assert.equal(same.config_identical, true);
  await assert.rejects(recordVersions({ ...base, mode: 'preview', gitSameFiles: gitSame() }), /mode/);
  assert.equal(deploys, 0);
  // In the workflow, a refused record means no grant used and nothing deployed.
  const refused = simulateRelease({ mode: 'release' }, RECORD_STEP);
  assert.deepEqual(grantSteps(refused), []);
  assert.ok(!refused.ran.some((name) => /^Deploy |Ensure Storage/.test(name)));
});

// Fable 1121 §6.1, review medium 1: the conclusion comes from one reading
// taken a whole propagation window after the last rollback action, never
// from the first match; each Worker's result is on disk as soon as it is done.
test('the rollback concludes from one final reading after the propagation window', async () => {
  const { CONTRACT, WORKERS, rollbackVersions, renderRollbackSummary, main } = await import('../scripts/release-worker-versions.mjs');
  const version = (n) => `${n.repeat(8)}-0000-4000-8000-${n.repeat(12)}`;
  const recorded = { contract: CONTRACT, mode: 'release', source_commit: HEAD_COMMIT, edge: servedEdge(),
    workers: WORKERS.map(({ name }, i) => ({ name, version_id: version(String(i + 1)) })) };
  const rollingBack = () => {
    const served = Object.fromEntries(WORKERS.map(({ name }) => [name, version('9')]));
    return { served, wrangler: async (args) => {
      if (args[0] === 'rollback') { served[args[3]] = args[1]; return { status: 0, stdout: '' }; }
      return { status: 0, stdout: JSON.stringify({ versions: [{ version_id: served[args[3]], percentage: 100 }] }) };
    } };
  };
  // The edge serves the recorded commits at first, then the failed release again.
  let slept = 0;
  const flipping = await rollbackVersions({ recorded, wrangler: rollingBack().wrangler, wait: noSleep, env: {}, windowMs: 120_000,
    sleep: async (ms) => { slept += ms; }, readEdges: async () => (slept < 120_000 ? servedEdge() : servedEdge(HEAD_COMMIT, 'r2')) });
  assert.equal(slept, 120_000, 'one fixed window before the reading');
  assert.equal(flipping.ok, false);
  assert.notEqual(flipping.status, 'restored');
  assert.ok(flipping.mismatches.some((m) => /whimwren-cloud/.test(m)));
  assert.doesNotMatch(renderRollbackSummary(flipping), /serves the recorded versions again/);
  // A version that moves again after its rollback (a late deploy) is caught by the same reading.
  const cloud = rollingBack();
  let reads = 0;
  const late = await rollbackVersions({ recorded, wait: noSleep, env: {}, windowMs: 120_000, sleep: noSleep, readEdges: async () => servedEdge(),
    wrangler: async (args) => {
      if (args[0] === 'deployments' && args[3] === 'whimwren-cloud' && ++reads > 2) return { status: 0, stdout: JSON.stringify({ versions: [{ version_id: version('8'), percentage: 100 }] }) };
      return cloud.wrangler(args);
    } });
  assert.equal(late.status, 'not_restored');
  assert.ok(late.mismatches.some((m) => /whimwren-cloud/.test(m)));
  // Versions and edge as recorded in that reading: restored.
  const fine = await rollbackVersions({ recorded, wrangler: rollingBack().wrangler, wait: noSleep, env: {}, windowMs: 120_000,
    sleep: noSleep, readEdges: async () => servedEdge() });
  assert.equal(fine.status, 'restored');
  assert.deepEqual(fine.mismatches, []);
  // Connect back on its commit but another revision is not restored.
  const revision = await rollbackVersions({ recorded, wrangler: rollingBack().wrangler, wait: noSleep, env: {}, windowMs: 120_000,
    sleep: noSleep, readEdges: async () => servedEdge(EDGE_COMMIT, 'r2') });
  assert.equal(revision.status, 'not_restored');
  // An edge that was unreadable when recorded cannot be confirmed.
  const blind = await rollbackVersions({ recorded: { ...recorded, edge: { ...servedEdge(), 'whimwren-connect': { error: 'timeout' } } },
    wrangler: rollingBack().wrangler, wait: noSleep, env: {}, windowMs: 120_000, sleep: noSleep, readEdges: async () => servedEdge() });
  assert.equal(blind.status, 'not_restored');

  const dir = await mkdtemp(path.join(os.tmpdir(), 'worker-final-'));
  const log = console.log; const error = console.error;
  console.log = () => {}; console.error = () => {};
  try {
    await writeFile(path.join(dir, 'v.json'), JSON.stringify(recorded));
    // The CLI exits non-zero when the final reading does not match.
    assert.equal(await main(['rollback', '--from', path.join(dir, 'v.json'), '--out', path.join(dir, 'r.json')], { wrangler: rollingBack().wrangler,
      wait: noSleep, env: {}, readEdges: async () => servedEdge(HEAD_COMMIT), windowMs: 120_000, sleep: noSleep }), 1);
    // Killed half way (here: while reading the PDF extractor): the Workers
    // already handled are in the evidence file.
    const cloudHalf = rollingBack();
    await assert.rejects(main(['rollback', '--from', path.join(dir, 'v.json'), '--out', path.join(dir, 'half.json')], {
      env: {}, readEdges: async () => servedEdge(), windowMs: 120_000, sleep: noSleep,
      wait: async () => { throw new Error('synthetic kill'); },
      wrangler: async (args) => (args[0] === 'deployments' && args[3] === 'whimwren-storage-pdf'
        ? { status: 1, stdout: '', stderr: 'unreadable' } : cloudHalf.wrangler(args)) }), /synthetic kill/);
    const half = JSON.parse(await readFile(path.join(dir, 'half.json'), 'utf8'));
    assert.deepEqual(half.workers.map((w) => [w.name, w.action]), [['whimwren-connect', 'rolled_back'], ['whimwren-cloud', 'rolled_back']]);
    assert.equal(half.status, 'in_progress');
  } finally {
    console.log = log; console.error = error;
    await rm(dir, { recursive: true, force: true });
  }
});

test('the edge waits in the same propagation window as the release verification', async () => {
  // PROPAGATION_WINDOW_MS lands in currentness-live-build.mjs with Task
  // df6dc467; until main carries it, this test fails on purpose.
  const { propagationWindowMs } = await import('../scripts/release-worker-versions.mjs');
  const live = await import('../scripts/currentness-live-build.mjs');
  assert.ok(Number.isSafeInteger(live.PROPAGATION_WINDOW_MS) && live.PROPAGATION_WINDOW_MS > 0,
    'currentness-live-build.mjs exports PROPAGATION_WINDOW_MS (Task df6dc467)');
  assert.equal(propagationWindowMs(), live.PROPAGATION_WINDOW_MS);
  assert.throws(() => propagationWindowMs({}), /PROPAGATION_WINDOW_MS/);
});

// Fable 1121 §6.1, review medium 2: the gate stays as on main. A wrapper calls
// its --post-deploy until one Cron period plus two minutes has passed, while
// its only findings are a backlog, and always leaves a conclusion file.
test('the projection postflight waits one Cron period plus two minutes around the unchanged gate', async () => {
  const postflight = await import('../scripts/projection-postflight.mjs');
  const { cronPeriodMinutes, windowMs, runPostflight, main: postflightMain, CALL_TIMEOUT_MS } = postflight;
  const production = await postflight.readWranglerConfig(PRODUCTION_WRANGLER);
  assert.equal(cronPeriodMinutes(production), 10);
  assert.equal(windowMs(10), 12 * 60_000);
  for (const triggers of [undefined, {}, { crons: [] }, { crons: ['0 * * * *'] }, { crons: ['*/10 * * * *', '*/5 * * * *'] },
    { crons: ['*/0 * * * *'] }, { crons: ['*/60 * * * *'] }, { crons: ['*/10 */2 * * *'] }]) {
    assert.throws(() => cronPeriodMinutes({ triggers }), /cron_schedule_unsupported/, JSON.stringify(triggers));
  }
  const backlog = 'production_release_blocked:projection_backlog_overdue:global.priority_frontier,projection_backlog_pending:global.__aggregate__\n';
  // Each gate call takes three minutes of the clock (its own internal wait).
  const harness = (answer) => {
    let clock = 0; const calls = [];
    return { now: () => clock, sleep: async (ms) => { clock += ms; }, calls, elapsed: () => clock,
      runGate: async () => { calls.push(clock); const result = answer(clock); clock += result.ms ?? 180_000; return result; } };
  };
  // No request-side wake; the next tick lands at minute 9: passes.
  const tick = harness((clock) => (clock >= 9 * 60_000 ? { status: 0, stderr: '', ms: 5_000 } : { status: 1, stderr: backlog }));
  const passed = await runPostflight({ periodMinutes: 10, ...tick });
  assert.equal(passed.status, 'passed');
  assert.ok(tick.elapsed() <= 12 * 60_000 + CALL_TIMEOUT_MS);
  // Still a backlog when the window ends: fails, after the window, with the last reasons.
  const stuck = harness(() => ({ status: 1, stderr: backlog }));
  const failed = await runPostflight({ periodMinutes: 10, ...stuck });
  assert.equal(failed.status, 'failed');
  assert.ok(stuck.calls.at(-1) < 12 * 60_000 && stuck.elapsed() >= 12 * 60_000);
  assert.match(failed.reason, /projection_backlog/);
  // A failed job (or anything but a backlog) fails at once.
  for (const stderr of ['production_release_blocked:projection_job_failed:global.priority_frontier\n',
    'production_release_blocked:projection_backlog_pending:global.priority_frontier,projection_digest_mismatch:global.__aggregate__\n',
    'production_release_blocked:unexpected_error\n', '']) {
    const once = harness(() => ({ status: 1, stderr }));
    const result = await runPostflight({ periodMinutes: 10, ...once });
    assert.equal(result.status, 'failed', stderr);
    assert.equal(once.calls.length, 1, stderr);
  }
  // A stalled call is cut by the child timeout and counts as a failure.
  const stalled = harness(() => ({ status: null, timedOut: true, stderr: '', ms: CALL_TIMEOUT_MS }));
  const cut = await runPostflight({ periodMinutes: 10, ...stalled });
  assert.equal(cut.status, 'failed');
  assert.equal(stalled.calls.length, 1);
  assert.match(cut.reason, /timeout/);
  // The real call runs the gate's --post-deploy with a child timeout.
  let options;
  postflight.spawnGate('/tmp/attempt.json', { spawn: (file, args, opts) => { options = { file, args, opts }; return { status: 0, stdout: '', stderr: '' }; } });
  assert.equal(options.file, process.execPath);
  assert.ok(options.args.some((a) => a.replaceAll('\\', '/').endsWith('scripts/production-release-gate.mjs')));
  assert.ok(options.args.includes('--post-deploy'));
  assert.equal(options.opts.timeout, CALL_TIMEOUT_MS);
  // The CLI writes a conclusion file whether it passes or fails.
  const dir = await mkdtemp(path.join(os.tmpdir(), 'projection-postflight-'));
  try {
    const out = path.join(dir, 'postflight.json');
    const failing = harness(() => ({ status: 1, stderr: backlog }));
    assert.equal(await postflightMain(['--evidence-out', out], { periodMinutes: 10, ...failing, log: () => {} }), 1);
    assert.equal(JSON.parse(await readFile(out, 'utf8')).status, 'failed');
    const passing = harness(() => ({ status: 0, stderr: '', ms: 5_000 }));
    assert.equal(await postflightMain(['--evidence-out', out], { periodMinutes: 10, ...passing, log: () => {} }), 0);
    assert.equal(JSON.parse(await readFile(out, 'utf8')).status, 'passed');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('migration cannot consume a grant or apply without a successful verified encrypted backup', async () => {
  const steps=productionWorkflow.split(/\n      - /).slice(1);
  const index=name=>steps.findIndex(s=>s.startsWith('name: '+name+'\n'));
  const encryption=index('Check production backup encryption credential');
  const target=index('Verify backup and migration database identity');
  const backup=index('Create and verify encrypted pre-migration backup');
  const gate=index('Require verified backup before migration');
  // The grant is consumed inside the apply step's transaction (release door v1).
  const apply=index('Apply the named migrations');
  assert.ok(encryption>=0&&encryption<target&&target<backup&&backup<gate&&gate<apply);
  assert.match(steps[encryption],/if: \$\{\{ inputs\.mode == 'backup' \|\| inputs\.mode == 'migrate' \}\}/);
  assert.match(steps[backup],/if: \$\{\{ \(inputs\.mode == 'backup' \|\| inputs\.mode == 'migrate'\) && steps\.backup_reuse\.outputs\.reuse != 'true' \}\}/);
  const reuse=index('Reuse a recent verified backup when no existing data changes');
  assert.ok(target<reuse&&reuse<backup);
  assert.match(steps[reuse],/id: backup_reuse/);
  assert.match(steps[reuse],/if: \$\{\{ inputs\.mode == 'migrate' \}\}/);
  assert.match(steps[gate],/BACKUP_REUSE: \$\{\{ steps\.backup_reuse\.outputs\.reuse \}\}/);
  assert.match(steps[backup],/id: pre_migration_backup/);
  assert.match(steps[gate],/BACKUP_OUTCOME: \$\{\{ steps\.pre_migration_backup\.outcome \}\}/);
  const script=/node -e '([^']+)'/.exec(steps[gate])?.[1]; assert.ok(script);
  const temp=await mkdtemp(path.join(os.tmpdir(),'whimwren-backup-gate-'));
  const root=path.join(temp,'.sites-runtime/release-evidence');await mkdir(root,{recursive:true});
  const bytes=Buffer.from('synthetic encrypted fixture');
  const manifest={contract:'whimwren.production-pre-migration-backup.v1',source_commit:'a'.repeat(40),database_project:'whimwren-prod',database_identity:'supabase:ccxsikzwxlolxqlosril:postgres',
    scope_verification:{verified:true},dump_bytes:42,dump_sha256:'b'.repeat(64),encrypted_sha256:createHash('sha256').update(bytes).digest('hex')};
  const run=outcome=>spawnSync(process.execPath,['-e',script],{cwd:temp,encoding:'utf8',env:{...process.env,GITHUB_SHA:manifest.source_commit,BACKUP_OUTCOME:outcome,WHIMWREN_PRODUCTION_DATABASE_IDENTITY:manifest.database_identity}}).status;
  const save=m=>writeFile(path.join(root,'production-backup-manifest.json'),JSON.stringify(m));
  try{
    await writeFile(path.join(root,'whimwren-production-pre-migration.dump.enc'),bytes);await save(manifest);
    assert.equal(run('success'),0);
    for(const outcome of ['skipped','failure','cancelled',''])assert.notEqual(run(outcome),0,outcome);
    for(const changed of [{source_commit:'c'.repeat(40)},{scope_verification:{verified:false}},{database_project:'other'},
      {database_identity:'supabase:other:postgres'},{dump_bytes:0},{encrypted_sha256:'0'.repeat(64)}]){await save({...manifest,...changed});assert.notEqual(run('success'),0,JSON.stringify(changed));}
    await save(manifest);await writeFile(path.join(root,'whimwren-production-pre-migration.dump.enc'),'tampered');
    assert.notEqual(run('success'),0);
    await rm(path.join(root,'production-backup-manifest.json'));assert.notEqual(run('success'),0);
    const reused={contract:'whimwren.production-backup-reuse.v1',source_commit:manifest.source_commit,database_identity:manifest.database_identity,backup_run_id:7,encrypted_sha256:manifest.encrypted_sha256};
    const keep=r=>writeFile(path.join(root,'production-backup-reuse.json'),JSON.stringify(r));
    const gated=reuse=>spawnSync(process.execPath,['-e',script],{cwd:temp,encoding:'utf8',env:{...process.env,GITHUB_SHA:manifest.source_commit,BACKUP_OUTCOME:'skipped',BACKUP_REUSE:reuse,WHIMWREN_PRODUCTION_DATABASE_IDENTITY:manifest.database_identity}}).status;
    assert.notEqual(gated('true'),0,'no reuse record');
    await keep(reused);assert.equal(gated('true'),0);
    for(const reuse of ['false',''])assert.notEqual(gated(reuse),0,reuse);
    for(const changed of [{contract:'other'},{source_commit:'c'.repeat(40)},{database_identity:'supabase:other:postgres'},{backup_run_id:'7'},{encrypted_sha256:'x'}]){
      await keep({...reused,...changed});assert.notEqual(gated('true'),0,JSON.stringify(changed));}
  }finally{
    assert.equal(path.dirname(temp),os.tmpdir());assert.ok(path.basename(temp).startsWith('whimwren-backup-gate-'));
    await rm(temp,{recursive:true,force:true});
  }
});

test('backup identity checks actual trusted connection routing, not a project label',async()=>{
  const step=productionWorkflow.split(/\n      - /).find(s=>s.startsWith('name: Verify backup and migration database identity\n'));
  const script=/node -e '([^']+)'/.exec(step)?.[1];assert.ok(script);
  const temp=await mkdtemp(path.join(os.tmpdir(),'whimwren-backup-identity-'));
  const output=path.join(temp,'github-env');
  const direct='postgresql://fixture:synthetic@db.ccxsikzwxlolxqlosril.supabase.co:5432/postgres';
  const pool='postgresql://fixture.ccxsikzwxlolxqlosril:synthetic@aws-0-ap-southeast-1.pooler.supabase.com:6543/postgres';
  const run=(backup,migration)=>spawnSync(process.execPath,['-e',script],{encoding:'utf8',env:{...process.env,GITHUB_ENV:output,
    WHIMWREN_ATTESTATION_DATABASE_URL:backup,WHIMWREN_MIGRATION_DATABASE_URL:migration,WHIMWREN_PRODUCTION_DATABASE_IDENTITY:'supabase:ccxsikzwxlolxqlosril:postgres'}});
  try{
    assert.equal(run(direct,pool).status,0);
    assert.equal(await readFile(output,'utf8'),'WHIMWREN_PRODUCTION_DATABASE_IDENTITY=supabase:ccxsikzwxlolxqlosril:postgres\n');
    for(const wrong of [direct.replace('ccxsikzwxlolxqlosril','differentproject'),pool.replace('fixture.ccxsikzwxlolxqlosril','fixture.differentproject'),
      direct.replace('db.ccxsikzwxlolxqlosril.supabase.co','example.invalid'),direct+'?host=example.invalid',pool+'?user=fixture.differentproject',
      direct.replace('/postgres','/otherdb'),'invalid synthetic credential']){
      const result=run(direct,wrong);assert.notEqual(result.status,0);assert.ok(!result.stderr.includes('invalid synthetic credential'));
      assert.notEqual(run(wrong,pool).status,0);
    }
  }finally{
    assert.equal(path.dirname(temp),os.tmpdir());assert.ok(path.basename(temp).startsWith('whimwren-backup-identity-'));
    await rm(temp,{recursive:true,force:true});
  }
});
// Regression: process exceptions and transient API failures must not prevent
// recovery of the remaining Workers. All Cloudflare effects are injected.
test('rollback isolates command exceptions, retries transient failures and keeps recovering in reverse order', async () => {
  const { CONTRACT, WORKERS, rollbackVersions } = await import('../scripts/release-worker-versions.mjs');
  const version = (n) => `${n.repeat(8)}-0000-4000-8000-${n.repeat(12)}`;
  const recorded = { contract: CONTRACT, mode: 'release', source_commit: 'a'.repeat(40), edge: servedEdge(),
    workers: WORKERS.map(({ name }, i) => ({ name, version_id: version(String(i + 1)) })) };
  const served = Object.fromEntries(WORKERS.map(({ name }) => [name, version('9')]));
  const attempts = new Map(); const calls = [];
  const wrangler = async (args) => {
    const name = args[3];
    if (args[0] === 'deployments') return { status: 0, stdout: JSON.stringify({ versions: [{ version_id: served[name], percentage: 100 }] }) };
    calls.push(name); attempts.set(name, (attempts.get(name) ?? 0) + 1);
    if (name === 'whimwren-connect') throw new Error('synthetic process launch failure');
    if (name === 'whimwren-cloud' && attempts.get(name) === 1) return { status: 1, stderr: 'temporary API failure' };
    served[name] = args[1]; return { status: 0, stdout: '' };
  };
  let edgeReads = 0;
  const result = await rollbackVersions({ recorded, wrangler, wait: async () => {}, env: { GITHUB_SHA: recorded.source_commit },
    readEdges: async () => { edgeReads += 1; return servedEdge(); }, windowMs: 120_000, sleep: noSleep });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'not_restored');
  // The final reading still happens, once, as evidence.
  assert.equal(edgeReads, 1);
  assert.ok(result.mismatches.some((m) => /whimwren-connect/.test(m)));
  assert.deepEqual(result.workers.map(({ name, action }) => [name, action]), [
    ['whimwren-connect', 'rollback_failed'], ['whimwren-cloud', 'rolled_back'], ['whimwren-storage-pdf', 'rolled_back'],
  ]);
  assert.equal(attempts.get('whimwren-connect'), 3);
  assert.equal(attempts.get('whimwren-cloud'), 2);
  assert.deepEqual([...new Set(calls)], ['whimwren-connect', 'whimwren-cloud', 'whimwren-storage-pdf']);
  assert.match(result.workers[0].error, /synthetic process launch failure/);
});

test('unreadable Worker status does not abort recovery of the recorded versions', async () => {
  const { CONTRACT, WORKERS, rollbackVersions } = await import('../scripts/release-worker-versions.mjs');
  const version_id = '11111111-0000-4000-8000-111111111111';
  const recorded = { contract: CONTRACT, mode: 'deploy', edge: servedEdge(), workers: WORKERS.map(({ name }) => ({ name, version_id })) };
  const restored = new Set();
  const result = await rollbackVersions({ recorded, wait: async () => {}, env: {}, readEdges: async () => servedEdge(), windowMs: 120_000, sleep: noSleep, wrangler: async (args) => {
    const name = args[3];
    if (args[0] === 'rollback') { restored.add(name); return { status: 0 }; }
    if (!restored.has(name)) throw new Error('synthetic status read failure');
    return { status: 0, stdout: JSON.stringify({ versions: [{ version_id, percentage: 100 }] }) };
  } });
  assert.equal(result.ok, true);
  assert.equal(restored.size, 3);
});

test('Wrangler subprocesses have a timeout so a stalled read or rollback cannot exhaust the release job', async () => {
  const { npxWrangler } = await import('../scripts/release-worker-versions.mjs');
  assert.equal(typeof npxWrangler, 'function');
  let options;
  const result = npxWrangler(['deployments', 'status', '--name', 'whimwren-cloud', '--json'], {
    spawn: (file, args, opts) => {
      assert.equal(file, process.execPath);
      assert.match(args[0].replaceAll('\\', '/'), /node_modules\/wrangler\/wrangler-dist\/cli\.js$/);
      assert.deepEqual(args.slice(1), ['deployments', 'status', '--name', 'whimwren-cloud', '--json']);
      options = opts; return { status: null, error: new Error('synthetic timeout'), stdout: '', stderr: '' };
    },
  });
  assert.ok(options.timeout > 0 && options.timeout <= 60_000);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /synthetic timeout/);
});

test('backup failures stop migrate mode before any grant or production mutation', () => {
  for (const mode of ['migrate']) {
    for (const failAt of ['Verify backup and migration database identity',
      'Create and verify encrypted pre-migration backup', 'Require verified backup before migration']) {
      const run = simulateRelease({ mode, migrations: MIGRATION }, failAt);
      assert.equal(run.conclusion, 'failure');
      assert.deepEqual(grantSteps(run), []);
      assert.ok(!run.ran.includes('Apply the named migrations'));
      assert.ok(!run.ran.some((name) => /^Deploy /.test(name)));
      assert.ok(!run.rolledBack);
    }
  }
});

// Capacity gate (FABLE-prod-db-shrink-v2-20261124 §8, B3): migrate mode reads the database size with the migration login
// and hands it to scripts/migration-size-gate.mjs before the backup, so a refused migration makes no full backup. The
// threshold is the script's constant: the step passes the size and the files and nothing else.
const SIZE_GATE_STEP = 'Refuse additions while the database is near its size limit';
test('the capacity gate runs only in migrate mode, before the backup, with the size and the files as its only arguments', () => {
  const steps = productionWorkflow.split(/\n      - /).slice(1);
  const index = (name) => steps.findIndex((step) => step.startsWith(`name: ${name}\n`));
  const gate = index(SIZE_GATE_STEP);
  assert.ok(gate >= 0, 'the capacity gate step exists');
  assert.ok(index('Verify backup and migration database identity') < gate);
  assert.ok(gate < index('Create and verify encrypted pre-migration backup'));
  const step = steps[gate];
  assert.match(step, /\n {8}if: \$\{\{ inputs\.mode == 'migrate' \}\}\n/);
  // Five minutes: the first pull of the psql image counts against it (§12).
  assert.match(step, /\n {8}timeout-minutes: 5\n/);
  assert.match(step, /WHIMWREN_MIGRATION_DATABASE_URL: \$\{\{ secrets\.WHIMWREN_MIGRATION_DATABASE_URL \}\}/);
  assert.match(step, /MIGRATIONS: \$\{\{ inputs\.migrations \}\}/);
  // The size is read once with ON_ERROR_STOP; a failed read fails the step.
  assert.match(step, /psql "\$database_url" -v ON_ERROR_STOP=1 -X -tA[^\n]*\n/);
  assert.match(step, /size_bytes=\$\(psql_read 'select pg_database_size\(current_database\(\)\)'\) \\\n\s+\|\| \{ echo "::error::[^"]+"; exit 1; \}/);
  const calls = [...step.matchAll(/node scripts\/migration-size-gate\.mjs([^\n]*)/g)].map((match) => match[1].trim());
  assert.deepEqual(calls, ['--size-bytes "$size_bytes" --files "$files"']);
  // The sweep reminder never decides the step: its read may fail and it only warns, and only for a registered job that
  // has not succeeded in 48 hours (§12): a database without the job reads 'absent', which is not 0.
  assert.match(step, /\|\| sweep=''/);
  // Migration 20261225004000 renamed the job; it has run in production, so only the new name is read.
  assert.match(step, /case when not exists \(select 1 from cron\.job where jobname in \('whimwren-retention-sweep'\)\) then 'absent'/);
  assert.match(step, /jobname in \('whimwren-retention-sweep'\) and d\.status = 'succeeded' and d\.end_time > now\(\) - interval '48 hours'/);
  assert.match(step, /\n {10}if \[ "\$sweep" = 0 \]; then\n {12}echo "::warning::[^"\n]+"\n {10}fi\n/);
  assert.ok(step.indexOf("|| sweep=''") < step.indexOf('node scripts/migration-size-gate.mjs'));

  for (const mode of ['preflight', 'backup', 'deploy', 'release', 'source-capture']) {
    const inputs = { mode, source_request_id: mode === 'source-capture' ? 'r' : '', source_request_digest: mode === 'source-capture' ? 'd' : '' };
    assert.ok(!simulateRelease(inputs).ran.includes(SIZE_GATE_STEP), mode);
  }
  assert.ok(simulateRelease({ mode: 'migrate', migrations: MIGRATION }).ran.includes(SIZE_GATE_STEP));
  const refused = simulateRelease({ mode: 'migrate', migrations: MIGRATION }, SIZE_GATE_STEP);
  assert.equal(refused.conclusion, 'failure');
  assert.deepEqual(grantSteps(refused), []);
  for (const name of ['Create and verify encrypted pre-migration backup', 'Require verified backup before migration',
    'Record migration database login role', 'Apply the named migrations']) {
    assert.ok(!refused.ran.includes(name), name);
  }
});

// Round-3 review, medium 1: a kill while the progress file is being written
// must not lose the progress already on disk (write to a temporary file, then
// rename over the old one).
test('rollback progress is written atomically: a failed write keeps the previous progress', async () => {
  const { CONTRACT, WORKERS, main } = await import('../scripts/release-worker-versions.mjs');
  const realFs = (await import('node:fs')).default;
  const version = (n) => `${n.repeat(8)}-0000-4000-8000-${n.repeat(12)}`;
  const recorded = { contract: CONTRACT, mode: 'release', source_commit: HEAD_COMMIT, edge: servedEdge(),
    workers: WORKERS.map(({ name }, i) => ({ name, version_id: version(String(i + 1)) })) };
  const served = Object.fromEntries(WORKERS.map(({ name }) => [name, version('9')]));
  const wrangler = async (args) => {
    if (args[0] === 'rollback') { served[args[3]] = args[1]; return { status: 0, stdout: '' }; }
    return { status: 0, stdout: JSON.stringify({ versions: [{ version_id: served[args[3]], percentage: 100 }] }) };
  };
  const dir = await mkdtemp(path.join(os.tmpdir(), 'worker-atomic-'));
  const log = console.log; const error = console.error;
  console.log = () => {}; console.error = () => {};
  try {
    const from = path.join(dir, 'v.json'), out = path.join(dir, 'r.json');
    await writeFile(from, JSON.stringify(recorded));
    let writes = 0;
    // The second progress write is killed half way through.
    const fileSystem = { ...realFs, writeFileSync: (file, data, ...rest) => {
      writes += 1;
      if (writes === 2) { realFs.writeFileSync(file, String(data).slice(0, 12)); throw new Error('synthetic kill during the evidence write'); }
      return realFs.writeFileSync(file, data, ...rest);
    } };
    await assert.rejects(main(['rollback', '--from', from, '--out', out], { wrangler, wait: noSleep, env: {},
      readEdges: async () => servedEdge(), windowMs: 120_000, sleep: noSleep, fileSystem }), /synthetic kill/);
    const kept = JSON.parse(await readFile(out, 'utf8'));
    assert.equal(kept.status, 'in_progress');
    assert.deepEqual(kept.workers.map((w) => w.name), ['whimwren-connect']);
  } finally {
    console.log = log; console.error = error;
    await rm(dir, { recursive: true, force: true });
  }
});

// Round-3 review, medium 2: "restored" needs both edge endpoints compared. A
// record without both is not a record of this release.
test('the rollback refuses a record without both edge endpoints', async () => {
  const { CONTRACT, WORKERS, rollbackVersions, main } = await import('../scripts/release-worker-versions.mjs');
  const version = (n) => `${n.repeat(8)}-0000-4000-8000-${n.repeat(12)}`;
  const base = { contract: CONTRACT, mode: 'release', source_commit: HEAD_COMMIT,
    workers: WORKERS.map(({ name }, i) => ({ name, version_id: version(String(i + 1)) })) };
  const wrangler = async (args) => ({ status: 0, stdout: JSON.stringify({ versions: [{
    version_id: base.workers.find((w) => w.name === args[3]).version_id, percentage: 100 }] }) });
  const options = { wrangler, wait: noSleep, env: {}, readEdges: async () => servedEdge(), windowMs: 120_000, sleep: noSleep };
  for (const edge of [{}, { 'whimwren-cloud': servedEdge()['whimwren-cloud'] }, { 'whimwren-connect': servedEdge()['whimwren-connect'] },
    { ...servedEdge(), 'whimwren-connect': null }]) {
    await assert.rejects(rollbackVersions({ recorded: { ...base, edge }, ...options }), /not a valid record/, JSON.stringify(edge));
  }
  // Both present (even one unreadable at record time) is a valid record; the unreadable one is not restored.
  assert.equal((await rollbackVersions({ recorded: { ...base, edge: servedEdge() }, ...options })).status, 'restored');
  assert.equal((await rollbackVersions({ recorded: { ...base, edge: { ...servedEdge(), 'whimwren-connect': { error: 'timeout' } } }, ...options })).status, 'not_restored');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'worker-edge-record-'));
  const log = console.log; const error = console.error;
  console.log = () => {}; console.error = () => {};
  try {
    // The CLI refuses it, exits non-zero and leaves a not_restored result with the reason.
    for (const edge of [{}, { 'whimwren-cloud': servedEdge()['whimwren-cloud'] }, { ...servedEdge(), 'whimwren-connect': null }]) {
      const out = path.join(dir, 'r.json');
      await rm(out, { force: true });
      await writeFile(path.join(dir, 'v.json'), JSON.stringify({ ...base, edge }));
      assert.equal(await main(['rollback', '--from', path.join(dir, 'v.json'), '--out', out], options), 1, JSON.stringify(edge));
      const written = JSON.parse(await readFile(out, 'utf8'));
      assert.equal(written.status, 'not_restored', JSON.stringify(edge));
      assert.equal(written.ok, false);
      assert.match(written.reason, /not a valid record/);
    }
  } finally {
    console.log = log; console.error = error;
    await rm(dir, { recursive: true, force: true });
  }
});

// Round-3 review, medium 3: the wrapper reads wrangler.production.jsonc as
// Wrangler does (comments, trailing commas), and every failure, an exception
// included, still leaves a conclusion file before the non-zero exit.
test('the projection postflight reads JSONC as Wrangler does and always writes its conclusion', async () => {
  const { main: postflightMain, readWranglerConfig } = await import('../scripts/projection-postflight.mjs');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'projection-jsonc-'));
  const quiet = () => {};
  try {
    const config = path.join(dir, 'production-config.jsonc');
    await writeFile(config, '{\n  // the Builder fallback\n  "name": "whimwren-cloud", /* block */\n  "triggers": { "crons": ["*/10 * * * *",], },\n}\n');
    const out = path.join(dir, 'postflight.json');
    let calls = 0;
    const passing = { readConfig: () => readWranglerConfig(config), log: quiet, now: () => 0, sleep: noSleep,
      runGate: async () => { calls += 1; return { status: 0, stderr: '' }; } };
    assert.equal(await postflightMain(['--evidence-out', out], passing), 0);
    assert.equal(calls, 1);
    const passed = JSON.parse(await readFile(out, 'utf8'));
    assert.equal(passed.status, 'passed');
    assert.equal(passed.period_minutes, 10);
    // An exception in the gate call (say, unreadable attempt evidence): a conclusion, then exit 1.
    await rm(out);
    assert.equal(await postflightMain(['--evidence-out', out], { ...passing,
      runGate: async () => { throw new Error('synthetic evidence parse failure'); } }), 1);
    const thrown = JSON.parse(await readFile(out, 'utf8'));
    assert.equal(thrown.status, 'failed');
    assert.match(thrown.reason, /synthetic evidence parse failure/);
    // An unreadable or invalid configuration: a conclusion, then exit 1.
    for (const text of ['{ "triggers": ', '{ "triggers": { "crons": ["0 * * * *"] } }']) {
      await writeFile(config, text);
      await rm(out, { force: true });
      assert.equal(await postflightMain(['--evidence-out', out], passing), 1, text);
      assert.equal(JSON.parse(await readFile(out, 'utf8')).status, 'failed', text);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Round-4 review: cleaning up the scratch directory (EBUSY, EACCES) must not
// lose the conclusion. It is written first; a failed clean-up only adds a warning.
test('the projection postflight writes its conclusion before it cleans up, and a failed clean-up changes nothing', async () => {
  const { main: postflightMain } = await import('../scripts/projection-postflight.mjs');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'projection-cleanup-'));
  try {
    const out = path.join(dir, 'postflight.json');
    for (const [answer, code, status] of [[{ status: 0, stderr: '' }, 0, 'passed'],
      [{ status: 1, stderr: 'production_release_blocked:projection_job_failed:global.priority_frontier\n' }, 1, 'failed']]) {
      await rm(out, { force: true });
      const lines = [];
      let cleaned = 0;
      const result = await postflightMain(['--evidence-out', out], { periodMinutes: 10, now: () => 0, sleep: noSleep,
        log: (line) => lines.push(line), runGate: async () => answer,
        removeScratch: (directory) => { cleaned += 1; assert.ok(fs.existsSync(out), 'the conclusion is on disk before the clean-up');
          fs.rmSync(directory, { recursive: true, force: true }); // the test leaves nothing behind
          throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); } });
      assert.equal(cleaned, 1);
      assert.equal(result, code);
      assert.equal(JSON.parse(await readFile(out, 'utf8')).status, status);
      assert.equal(lines.filter((line) => /warning/i.test(line) && /EBUSY/.test(line)).length, 1, lines.join('\n'));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Round-4 review: the release's own pre-deploy tests read the production
// configuration through the same reader as the wrapper, so legal JSONC
// (comments, trailing commas) in it cannot fail them.
// Hand-written JSONC: a comment before each key, a trailing comma after every
// member and element, the last top-level member included.
function toJsonc(value, pad = '') {
  if (Array.isArray(value)) {
    return value.length ? `[\n${value.map((item) => `${pad}  ${toJsonc(item, pad + '  ')},`).join('\n')}\n${pad}]` : '[]';
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    return entries.length ? `{\n${entries.map(([key, item]) =>
      `${pad}  // ${key}\n${pad}  ${JSON.stringify(key)}: ${toJsonc(item, pad + '  ')}, /* ${key} */`).join('\n')}\n${pad}}` : '{}';
  }
  return JSON.stringify(value);
}

// A JSONC copy of a wrangler configuration: the same settings with comments
// and trailing commas. Built from the configuration as Wrangler reads it, so
// the original's own punctuation (a trailing comma already there) cannot break it.
async function jsoncCopyOf(read) {
  return `// production configuration\n${toJsonc(await read())}\n`;
}

test('the release tests read the wrangler configuration with the wrapper\'s JSONC reader', async () => {
  const postflight = await import('../scripts/projection-postflight.mjs');
  const source = await readFile(new URL(import.meta.url), 'utf8');
  assert.doesNotMatch(source, /JSON\.parse\(await readFile\(new URL\('\.\.\/wrangler\.production\.jsonc'/);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wrangler-jsonc-'));
  try {
    // The same configuration with comments and trailing commas.
    const jsonc = await jsoncCopyOf(() => postflight.readWranglerConfig(PRODUCTION_WRANGLER));
    assert.throws(() => JSON.parse(jsonc));
    const copy = path.join(dir, 'production-config.jsonc');
    await writeFile(copy, jsonc);
    const read = await postflight.readWranglerConfig(copy);
    assert.deepEqual(read, await postflight.readWranglerConfig(PRODUCTION_WRANGLER));
    assert.equal(postflight.cronPeriodMinutes(read), 10);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Round-5 review: the configuration itself may already carry a top-level
// trailing comma and comments (Wrangler accepts both). Every release test that
// reads it, the JSONC copy included, must still pass.
test('a production configuration with a top-level trailing comma and comments passes the release tests that read it', async () => {
  const postflight = await import('../scripts/projection-postflight.mjs');
  const parsed = await postflight.readWranglerConfig(PRODUCTION_WRANGLER);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wrangler-trailing-'));
  try {
    const configured = path.join(dir, 'production-config.jsonc');
    const text = `${toJsonc(parsed)}\n`;
    assert.match(text, /, \/\* observability \*\/\n\}\n$/, 'the last top-level member has a trailing comma');
    await writeFile(configured, text);
    // Wrangler reads it as the same configuration.
    const read = await postflight.readWranglerConfig(configured);
    assert.deepEqual(read, parsed);
    // The budget and window tests' computation over it.
    assert.equal(postflight.windowMs(postflight.cronPeriodMinutes(read)), 12 * 60_000);
    // The JSONC-copy test's fixture built from it is still read as the same configuration.
    const copy = path.join(dir, 'copy.jsonc');
    await writeFile(copy, await jsoncCopyOf(() => postflight.readWranglerConfig(configured)));
    assert.deepEqual(await postflight.readWranglerConfig(copy), parsed);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Round-5 review, low: a failed conclusion write still removes the scratch
// directory; an invalid rollback record is not announced as rolled back.
test('the projection postflight cleans up even when the conclusion cannot be written', async () => {
  const { main: postflightMain } = await import('../scripts/projection-postflight.mjs');
  let cleaned = 0;
  await assert.rejects(postflightMain(['--evidence-out', path.join(os.tmpdir(), 'unused-postflight.json')], {
    periodMinutes: 10, now: () => 0, sleep: noSleep, log: () => {}, runGate: async () => ({ status: 0, stderr: '' }),
    writeConclusion: () => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); },
    removeScratch: (directory) => { cleaned += 1; fs.rmSync(directory, { recursive: true, force: true }); } }), /ENOSPC/);
  assert.equal(cleaned, 1);
});

test('an invalid rollback record is reported as not rolled back', async () => {
  const { CONTRACT, WORKERS, main } = await import('../scripts/release-worker-versions.mjs');
  const version = (n) => `${n.repeat(8)}-0000-4000-8000-${n.repeat(12)}`;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'worker-invalid-title-'));
  const log = console.log; const error = console.error; const errors = [];
  console.log = () => {}; console.error = (line) => errors.push(String(line));
  try {
    await writeFile(path.join(dir, 'v.json'), JSON.stringify({ contract: CONTRACT, mode: 'release', edge: {},
      workers: WORKERS.map(({ name }, i) => ({ name, version_id: version(String(i + 1)) })) }));
    assert.equal(await main(['rollback', '--from', path.join(dir, 'v.json'), '--out', path.join(dir, 'r.json')],
      { env: {}, wait: noSleep, sleep: noSleep, windowMs: 120_000 }), 1);
    assert.ok(errors.length > 0);
    for (const line of errors) assert.doesNotMatch(line, /title=Release rolled back/, line);
    assert.ok(errors.some((line) => /title=Release not rolled back/.test(line)), errors.join('\n'));
  } finally {
    console.log = log; console.error = error;
    await rm(dir, { recursive: true, force: true });
  }
});

// Fable 1121 §7: the release path reads wrangler configurations only through
// readWranglerConfig (Wrangler's own JSONC reader), so a legal comment or
// trailing comma in a configuration cannot stop a release before its deploy.
// Scope: the files that the workflow's preflight / deploy / release steps name
// directly (node and node --test arguments, globs expanded; `npm run` scripts
// expanded one level from package.json). Known limit: it does not follow the
// modules those files import (the release scripts themselves use
// readWranglerConfig). Zero exceptions inside the scope.
function releasePathFiles() {
  const app = fileURLToPath(new URL('..', import.meta.url));
  const repo = path.resolve(app, '../..');
  const pkg = JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8'));
  const expand = (dir, pattern) => {
    const full = path.resolve(dir, pattern);
    if (!pattern.includes('*')) return [full];
    const folder = path.dirname(full);
    const name = new RegExp(`^${path.basename(full).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/\\\\]*')}$`);
    return fs.existsSync(folder) ? fs.readdirSync(folder).filter((entry) => name.test(entry)).map((entry) => path.join(folder, entry)) : [];
  };
  const named = (text, dir) => {
    const out = [];
    for (const line of text.split('\n')) {
      for (const match of line.matchAll(/(?:^|[\s;&|('])(?:node|"\$WHIMWREN_NODE_BIN")\s+((?:--[\w-]+(?:=\S+)?\s+)*)([^\s;&|)]+(?:\s+[^\s;&|)-][^\s;&|)]*)*)/g)) {
        for (const token of match[2].split(/\s+/).map((t) => t.replace(/["']/g, ''))) {
          if (/\.(?:mjs|cjs|js|ts)$/.test(token)) out.push(...expand(dir, token));
        }
      }
      for (const match of line.matchAll(/npm run ([\w:.-]+)/g)) {
        for (const token of (pkg.scripts?.[match[1]] ?? '').split(/[\s;&|()]+/).map((t) => t.replace(/["']/g, ''))) {
          if (/\.(?:mjs|cjs|js|ts)$/.test(token)) out.push(...expand(app, token));
        }
      }
    }
    return out;
  };
  const files = new Set();
  for (const step of productionWorkflow.split(/\n      - /).slice(1)) {
    const condition = /\n {8}if: ([^\n]*)/.exec(`\n${step}`)?.[1] ?? '';
    if (!/'(?:preflight|deploy|release)'/.test(condition)) continue;
    const dir = /\n {8}working-directory: \.\n/.test(`\n${step}\n`) ? repo : app;
    const run = /\n {8}run: (?:[|>]-?\n)?([\s\S]*)$/.exec(`\n${step}`)?.[1] ?? '';
    for (const file of named(run, dir)) if (fs.existsSync(file)) files.add(path.normalize(file));
  }
  return { repo, files: [...files].sort() };
}

// Round-7 review: the guard is a structural rule, not a list of parse
// patterns. In the release path a wrangler configuration path (a literal, or
// a const whose initializer holds one) may only be an argument of
// readWranglerConfig(...) (parse) or gitSameFiles(...) (byte comparison, no
// parse), besides its own const definition and an export list. Any other use
// fails: a raw read, an alias, a concatenation, an interpolation.
const CONFIG_PATH_LITERAL = /wrangler[\w.-]*\.json[c5]?\b/;
const CONFIG_PATH_CALLS = ['readWranglerConfig', 'gitSameFiles'];

// The source with comments, regular expressions and the text of string and
// template literals blanked (template expressions stay code), and the spans
// of the literals that name a configuration.
function codeAndConfigLiterals(source) {
  const out = source.split('');
  const literals = [];
  const blank = (from, to) => { for (let k = from; k < to; k += 1) if (out[k] !== '\n') out[k] = ' '; };
  const regexAfter = /(?:^|[(,=:[!&|?{};+\-*%<>~^]|\b(?:return|typeof|case|do|else|in|of|new|delete|void|throw|yield|await))\s*$/;
  let i = 0;
  const templateDepth = [];
  while (i < source.length) {
    const c = source[i], n = source[i + 1];
    if (c === '/' && n === '/') { const end = source.indexOf('\n', i); const stop = end < 0 ? source.length : end; blank(i, stop); i = stop; continue; }
    if (c === '/' && n === '*') { const end = source.indexOf('*/', i + 2); const stop = end < 0 ? source.length : end + 2; blank(i, stop); i = stop; continue; }
    if (c === '/' && regexAfter.test(out.slice(Math.max(0, i - 40), i).join(''))) {
      let j = i + 1, inClass = false;
      for (; j < source.length && source[j] !== '\n'; j += 1) {
        if (source[j] === '\\') { j += 1; continue; }
        if (source[j] === '[') inClass = true;
        else if (source[j] === ']') inClass = false;
        else if (source[j] === '/' && !inClass) break;
      }
      blank(i, j + 1); i = j + 1; continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < source.length && source[j] !== c && source[j] !== '\n') j += source[j] === '\\' ? 2 : 1;
      if (CONFIG_PATH_LITERAL.test(source.slice(i, j + 1))) literals.push(i);
      blank(i + 1, j); i = j + 1; continue;
    }
    if (c === '`' || (c === '}' && templateDepth.at(-1) === 0)) {
      // A template's text up to its end or the next ${ expression.
      if (c === '}') templateDepth.pop();
      let j = i + 1;
      while (j < source.length && source[j] !== '`' && !(source[j] === '$' && source[j + 1] === '{')) j += source[j] === '\\' ? 2 : 1;
      if (CONFIG_PATH_LITERAL.test(source.slice(i, j + 1))) literals.push(i);
      blank(i + 1, j);
      if (source[j] === '$') { templateDepth.push(0); i = j + 2; } else i = j + 1;
      continue;
    }
    if (templateDepth.length) {
      if (c === '{') templateDepth[templateDepth.length - 1] += 1;
      else if (c === '}') templateDepth[templateDepth.length - 1] -= 1;
    }
    i += 1;
  }
  return { code: out.join(''), literals };
}

function argumentSpans(code, names) {
  const spans = [];
  for (const match of code.matchAll(new RegExp(`(?<![\\w$])(?:${names.join('|')})\\s*\\(`, 'g'))) {
    let depth = 1, j = match.index + match[0].length;
    for (; j < code.length && depth; j += 1) depth += code[j] === '(' ? 1 : code[j] === ')' ? -1 : 0;
    spans.push([match.index + match[0].length, j - 1]);
  }
  return spans;
}

// const NAME = <initializer>, to the end of its statement.
function constInitializers(code) {
  const out = [];
  for (const match of code.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*=(?!=)/g)) {
    let depth = 0, j = match.index + match[0].length;
    for (; j < code.length; j += 1) {
      const ch = code[j];
      if ('([{'.includes(ch)) depth += 1;
      else if (')]}'.includes(ch)) { if (!depth) break; depth -= 1; }
      else if (!depth && (ch === ';' || ch === ',')) break;
      else if (!depth && ch === '\n' && !/[=(,+\-*/.?:|&[{]\s*$/.test(code.slice(match.index, j))
        && !/^\s*[.?:+\-*/|&)\]}]/.test(code.slice(j + 1, j + 80))) break;
    }
    out.push({ name: match[1], start: match.index, end: j });
  }
  return out;
}

// The calls a literal sits in between `from` and it, innermost first.
function enclosingCalls(code, position, from) {
  const names = [];
  let depth = 0;
  for (let j = position - 1; j >= from; j -= 1) {
    if (code[j] === ')') depth += 1;
    else if (code[j] === '(') {
      if (depth) depth -= 1;
      else names.push(/([\w$.]*)\s*$/.exec(code.slice(Math.max(from, j - 60), j))[1]);
    }
  }
  return names;
}
// Forming a path is all a definition may do with the literal.
const PATH_FORMING = /^(?:URL|fileURLToPath|path\.(?:posix\.)?(?:join|resolve|normalize)|Object\.freeze)$/;

function configPathFindings(source) {
  const { code, literals } = codeAndConfigLiterals(source);
  if (!literals.length) return [];
  const inside = (position, spans) => spans.some(([from, to]) => position >= from && position < to);
  const calls = argumentSpans(code, CONFIG_PATH_CALLS);
  // A const defines a configuration path when a literal in its initializer
  // sits only inside path-forming calls (the result of readWranglerConfig is
  // content, not a path; a literal handed to anything else is a finding).
  const definitions = constInitializers(code).filter((d) => literals.some((at) => at >= d.start && at < d.end
    && !inside(at, calls) && enclosingCalls(code, at, d.start).every((name) => PATH_FORMING.test(name))));
  const allowed = [...calls, ...definitions.map((d) => [d.start, d.end]),
    ...[...code.matchAll(/\bexport\s*\{[^}]*\}/g)].map((m) => [m.index, m.index + m[0].length])];
  const lineOf = (position) => {
    const from = source.lastIndexOf('\n', position) + 1, to = source.indexOf('\n', position);
    return source.slice(from, to < 0 ? undefined : to).trim().slice(0, 160);
  };
  const findings = [];
  for (const at of literals) if (!inside(at, allowed)) findings.push(lineOf(at));
  for (const { name } of definitions) {
    for (const use of code.matchAll(new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}(?![\\w$])`, 'g'))) {
      if (!inside(use.index, allowed)) findings.push(`${name}: ${lineOf(use.index)}`);
    }
  }
  return [...new Set(findings)];
}

test('the applied production history export is read-only, skips delivery projections and confirmations, and cannot fail a release', () => {
  const [exportStep, publishStep] = APPLIED_EXPORT_STEPS.map((name) => releaseSteps.find((s) => s.name === name));
  assert.ok(exportStep && publishStep, 'the release workflow has no applied-history export');
  for (const mode of RELEASE_MODES) {
    const inputs = { mode, ...(mode === 'migrate' ? { migrations: MIGRATION } : {}) };
    const run = simulateRelease(inputs);
    assert.equal(run.conclusion, 'success', mode);
    assert.deepEqual(run.ran.slice(-3), ['Preserve release evidence', ...APPLIED_EXPORT_STEPS], mode);
    // The export failing, or the upload, leaves the release as it was.
    for (const failAt of APPLIED_EXPORT_STEPS) assert.equal(simulateRelease(inputs, failAt).conclusion, 'success', `${mode}: ${failAt}`);
  }
  for (const fleet_operation of ['project', 'confirm']) {
    const run = simulateRelease({ mode: 'fleet-accept', fleet_operation });
    assert.equal(run.conclusion, 'success', fleet_operation);
    assert.deepEqual(run.ran.slice(-3), [FLEET_CHECK_STEP, FLEET_OPEN_STEP, 'Preserve release evidence'], fleet_operation);
  }
  assert.deepEqual(simulateRelease({ mode: 'fleet-accept', fleet_operation: 'open' }).ran.slice(-3),
    ['Preserve release evidence', ...APPLIED_EXPORT_STEPS]);
  // A failed release exports nothing: the test project follows only what a successful run reports.
  const failed = simulateRelease({ mode: 'release' }, 'Deploy Whimwren production Worker');
  for (const name of APPLIED_EXPORT_STEPS) assert.ok(!failed.ran.includes(name), name);
  for (const step of [exportStep, publishStep]) {
    assert.match(step.text, /\n {8}continue-on-error: true\n/);
    assert.match(step.text, /\n {8}timeout-minutes: \d+\n/);
  }
  // Read-only: the attestation login, one read-only transaction, the committed query; names, md5 and order only.
  assert.deepEqual([...exportStep.text.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]), ['WHIMWREN_ATTESTATION_DATABASE_URL_V2']);
  assert.match(exportStep.text, /-c 'begin read only' -f supabase\/production-schema\/applied\.sql -c 'commit'/);
  assert.doesNotMatch(exportStep.text, /MIGRATION_DATABASE_URL|whimwren-release-door|clued-release-door|statements\b(?!_)/);
  const query = fs.readFileSync(new URL('../supabase/production-schema/applied.sql', import.meta.url), 'utf8');
  assert.match(query, /'statements_md5', md5\(array_to_string\(statements, ''\)\)/);
  assert.doesNotMatch(query.replace(/--[^\n]*/g, ''), /\b(?:insert|update|delete|create|alter|drop|grant|truncate)\b/i);
  // Its own artifact: the encrypted backup and the release evidence stay where they are.
  assert.doesNotMatch(publishStep.text, /secrets\./);
  assert.match(publishStep.text, /\n {10}name: whimwren-production-applied-\$\{\{ github\.run_id \}\}\n/);
  assert.match(publishStep.text, /\n {10}path: apps\/whimwren-cloud\/\.sites-runtime\/production-applied\/production-applied\.json\n/);
  assert.match(publishStep.text, /\n {10}if-no-files-found: ignore\n/);
  assert.doesNotMatch(releaseSteps.find((s) => s.name === 'Preserve release evidence').text, /production-applied/);
});

test('the release path reads wrangler configurations only through readWranglerConfig', () => {
  // The guard catches each way of parsing a configuration by hand (samples
  // assembled at run time, so this file never contains one).
  const parse = ['JSON', 'parse'].join('.');
  const file = ['../wrangler', 'production.jsonc'].join('.');
  for (const sample of [
    `const config = ${parse}(await readFile(new URL('${file}', import.meta.url), 'utf8'));\n`,
    `const text = await readFile(new URL('${file}', import.meta.url), 'utf8');\nconst config = ${parse}(text);\n`,
    `const config = parseJsonc(fs.readFileSync('${file}', 'utf8'));\n`]) {
    assert.ok(configPathFindings(sample).length >= 1, sample);
  }
  assert.deepEqual(configPathFindings(`const config = await readWranglerConfig('${file}');\nconst other = ${parse}(body);\n`), []);
  const { repo, files } = releasePathFiles();
  const relative = files.map((f) => path.relative(repo, f).split(path.sep).join('/'));
  // The scope is the release path: the tests and scripts those steps run.
  for (const expected of ['apps/whimwren-cloud/tests/production-release-gate.test.mjs', 'apps/whimwren-cloud/tests/oauth-origin.test.mjs',
    'apps/whimwren-connect/tests/connect-migration.test.mjs', 'apps/whimwren-connect/tests/release.test.mjs',
    'apps/whimwren-cloud/scripts/projection-postflight.mjs', 'apps/whimwren-cloud/scripts/release-worker-versions.mjs']) {
    assert.ok(relative.includes(expected), expected);
  }
  // Not source-capture: its script is outside this scope.
  assert.ok(!relative.includes('apps/whimwren-cloud/scripts/storage-client-registration-source.mjs'));
  const findings = files.flatMap((f) => configPathFindings(fs.readFileSync(f, 'utf8'))
    .map((finding) => `${path.relative(repo, f).split(path.sep).join('/')}: ${finding}`));
  assert.deepEqual(findings, []);
});

test('the release-path guard fails every use of a configuration path but readWranglerConfig and gitSameFiles', () => {
  // Samples assembled at run time, so this file holds none of them.
  const parse = ['JSON', 'parse'].join('.');
  const literal = `'${['../wrangler', 'production.jsonc'].join('.')}'`;
  const counterexamples = {
    // The review's injection: a path constant read by hand.
    injection: `const WRANGLER_PRODUCTION = fileURLToPath(new URL(${literal}, import.meta.url));\n`
      + `const round7Config = ${parse}(readFileSync(WRANGLER_PRODUCTION, 'utf8'));\n`,
    // A literal read directly.
    literal: `const text = readFileSync(${literal}, 'utf8');\nconsole.log(text.length);\n`,
    // A constant given another name, then read.
    alias: `const CONFIG_PATH = new URL(${literal}, import.meta.url);\nconst alias = CONFIG_PATH;\n`
      + `const config = ${parse}(await readFile(alias, 'utf8'));\n`,
  };
  for (const [name, sample] of Object.entries(counterexamples)) {
    assert.ok(configPathFindings(sample).length >= 1, `${name} is not reported:\n${sample}`);
  }
  const allowed = `const PRODUCTION = fileURLToPath(new URL(${literal}, import.meta.url));\n`
    + `const config = await readWranglerConfig(PRODUCTION);\n`
    + `export const CONFIGS = Object.freeze([${literal}]);\n`
    + `if (!(await gitSameFiles(commit, CONFIGS))) throw new Error('changed');\n`
    + `const other = ${parse}(body);\nconst pattern = /'--config' "x"/;\n`;
  assert.deepEqual(configPathFindings(allowed), []);
});

// Release door v1 (FABLE-release-identity-autonomous-20261119 §3, PR-C): the
// one-time bootstrap is done (migrate 44480053587, 2026-11-19), so the apply
// step has no install branch any more: without whimwren_private.release_door_v1
// no migration runs, whatever its md5.
test('the release workflow has no release door install branch', () => {
  const applyStep = productionWorkflow.split(/\n      - /).find((step) => step.startsWith('name: Apply the named migrations\n'));
  assert.ok(applyStep, 'the apply step');
  assert.doesNotMatch(productionWorkflow, /RELEASE_DOOR_INSTALL_MD5/);
  assert.doesNotMatch(applyStep, /order=install|'\$order' = 'install'|release_door_not_installed/);
  assert.match(applyStep, /elif \[ "\$door" = t \]; then order=consume\n\s+else\n\s+echo "::error title=发布门::/);
});

// Task 57445713 hardening: a BASH_ENV a dependency or an earlier step put into
// GITHUB_ENV would be sourced by bash before the step's own script, next to a
// production secret. Every step in the workflow, in any job, that runs after the
// job's dependency install (npm ci, or the one install entry ci-deps.mjs) and
// carries any secret clears it in its own env, the way NODE_OPTIONS is cleared
// (a step's env wins over GITHUB_ENV). A secret counts wherever the yaml puts it:
// the workflow env, the job env, the step's env, its run text or its with. The
// Cloudflare deploy token itself is only ever a step's env, in release and rollback.
test('every workflow step after npm ci that carries a production secret clears BASH_ENV', () => {
  const SECRET = /\bsecrets\.[A-Za-z_][A-Za-z0-9_]*/;
  const carries = (value, pattern = SECRET) => value != null && pattern.test(typeof value === 'string' ? value : JSON.stringify(value));
  const DEPLOY_TOKEN = /\bsecrets\.WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2\b/;
  const workflow = createRequire(import.meta.url)('yaml').parse(productionWorkflow);
  const { jobs } = workflow;
  const jobLevel = Object.entries(jobs).filter(([, job]) => carries(job.env, DEPLOY_TOKEN)).map(([id]) => id);
  assert.deepEqual(jobLevel, [], `these jobs carry the deploy token in the job env: ${jobLevel.join(', ')}`);
  const deploySteps = Object.entries(jobs).flatMap(([id, job]) => (job.steps ?? [])
    .filter((step) => carries(step.env, DEPLOY_TOKEN)).map((step) => ({ ...step, job: id })));
  const jobsWithToken = [...new Set(deploySteps.map((step) => step.job))];
  assert.deepEqual(jobsWithToken, ['release', 'rollback'], deploySteps.map((step) => `${step.job}: ${step.name}`).join(', '));
  assert.ok(deploySteps.length >= 7, deploySteps.map((step) => `${step.job}: ${step.name}`).join(', '));
  for (const step of deploySteps) assert.equal(typeof step.run, 'string', `${step.job}: ${step.name} is a bash run step`);
  const install = (step) => typeof step.run === 'string' && /\bnpm ci\b|\bci-deps\.mjs install\b/.test(step.run);
  const installed = [];
  const secretSteps = Object.entries(jobs).flatMap(([id, job]) => {
    const steps = job.steps ?? [];
    const first = steps.findIndex(install);
    if (first < 0) return [];
    installed.push(id);
    const inherited = carries(workflow.env) || carries(job.env);
    return steps.slice(first + 1)
      .filter((step) => inherited || carries(step.env) || carries(step.run) || carries(step.with))
      .map((step) => ({ ...step, job: id }));
  });
  assert.deepEqual(installed, ['previous-interfaces', 'release', 'rollback'], 'every job that installs dependencies');
  for (const step of deploySteps) {
    assert.ok(secretSteps.some((other) => other.job === step.job && other.name === step.name), `${step.job}: ${step.name} runs after the install`);
  }
  const missing = secretSteps.filter((step) => step.env?.BASH_ENV !== '').map((step) => `${step.job}: ${step.name ?? step.run ?? step.uses}`);
  assert.deepEqual(missing, [], `these steps carry a secret after npm ci without BASH_ENV: '': ${missing.join(', ')}`);
});

// b9f75f0e (PLAN-b9f75f0e-deploy-token-env §1, §3): the steps that carry a
// Cloudflare token run after dependency code an earlier step already ran. A
// NODE_OPTIONS an earlier step put into GITHUB_ENV preloads code into them,
// and a node or npx resolved through PATH may resolve to code an earlier step
// planted through GITHUB_PATH. Like the BASH_ENV rule above, every step that
// carries a secret after its job's dependency install clears NODE_OPTIONS and
// BASH_ENV in its own env (a step's env wins over GITHUB_ENV); every step that
// carries a Cloudflare token and spawns a program calls node through
// "$WHIMWREN_NODE_BIN" — a step output written by an id'd capture step before the
// job's dependency install, which later dependency code cannot rewrite (a
// GITHUB_ENV variable it can) — and spawns wrangler through the lockfile-
// installed cli.js the recovery script itself spawns (npxWrangler), never
// through npx.
test('every secret-carrying step after npm ci isolates NODE_OPTIONS and the Cloudflare token steps pin node and wrangler', async () => {
  const SECRET = /\bsecrets\.[A-Za-z_][A-Za-z0-9_]*/;
  const CLOUDFLARE = /\bsecrets\.[A-Za-z_0-9]*CLOUDFLARE[A-Za-z_0-9]*/;
  const carries = (value, pattern = SECRET) => value != null && pattern.test(typeof value === 'string' ? value : JSON.stringify(value));
  const workflow = createRequire(import.meta.url)('yaml').parse(productionWorkflow);
  const jobs = Object.entries(workflow.jobs);
  const allSteps = jobs.flatMap(([id, job]) => (job.steps ?? []).map((step) => ({ ...step, job: id, steps: job.steps ?? [] })));
  const install = (step) => typeof step.run === 'string' && /\bnpm ci\b|\bci-deps\.mjs install\b/.test(step.run);
  // The same cutoff as the BASH_ENV rule: a job's steps after its install,
  // any job, any new secret-carrying step included.
  const secretSteps = jobs.flatMap(([id, job]) => {
    const steps = job.steps ?? [];
    const first = steps.findIndex(install);
    return first < 0 ? [] : steps.slice(first + 1)
      .filter((step) => carries(step.env) || carries(step.run) || carries(step.with))
      .map((step) => ({ ...step, job: id, steps }));
  });
  const tokenSteps = allSteps.filter((step) => carries(step.env, CLOUDFLARE) || carries(step.run, CLOUDFLARE) || carries(step.with, CLOUDFLARE));
  // Task 489152fa (B5 cleanup): the 11th token step is "Ensure Storage staging bucket exists", the R2 bucket step
  // that replaced the deleted one-off bootstrap workflow's bucket creation. Framework revision 43 adds the 12th,
  // "Ensure OAuth issuers exist": the issuer step of PR #1875, before deploy.
  // Whimwren rename B8 adds the 13th: the database gateway token rotation.
  assert.equal(tokenSteps.length, 13, `the Cloudflare token steps: ${tokenSteps.map((step) => `${step.job}: ${step.name}`).join(', ')}`);
  for (const step of secretSteps) {
    const where = `${step.job}: ${step.name ?? step.run ?? step.uses}`;
    assert.equal(step.env?.NODE_OPTIONS, '', `${where} must clear NODE_OPTIONS`);
    assert.equal(step.env?.BASH_ENV, '', `${where} must clear BASH_ENV`);
  }
  // The wrangler CLI path is not hand-copied: the recovery script spawns
  // exactly ../node_modules/wrangler/wrangler-dist/cli.js (npxWrangler), and
  // wrangler is a dependency pinned in package.json (the lock pins its version).
  const wranglerSource = await readFile(new URL('../scripts/release-worker-versions.mjs', import.meta.url), 'utf8');
  const cliPath = /new URL\('\.\.\/(node_modules\/wrangler\/wrangler-dist\/cli\.js)'/.exec(wranglerSource)?.[1];
  assert.ok(cliPath, 'npxWrangler must spawn the lockfile-installed cli.js');
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(pkg.devDependencies?.wrangler ?? pkg.dependencies?.wrangler, 'wrangler is a pinned dependency of apps/whimwren-cloud');
  const cliNeedle = `"$WHIMWREN_NODE_BIN" "$GITHUB_WORKSPACE/apps/whimwren-cloud/${cliPath}"`;
  for (const step of tokenSteps) {
    const where = `${step.job}: ${step.name}`;
    assert.equal(typeof step.run, 'string', `${where} is a bash run step`);
    assert.doesNotMatch(step.run, /\bnpx\b/, `${where} must not resolve a program through npx`);
    const spawns = /(^|\n|\s)node\s|\bwrangler\b/.test(step.run);
    if (/\bwrangler\b/.test(step.run)) assert.ok(step.run.includes(cliNeedle), `${where} must spawn wrangler through ${cliNeedle}`);
    if (!spawns) continue;
    assert.ok(step.run.includes('"$WHIMWREN_NODE_BIN"'), `${where} must spawn node through "$WHIMWREN_NODE_BIN"`);
    assert.doesNotMatch(step.run, /(^|\n|\s)node\s/, `${where} must not spawn a PATH-resolved node`);
    assert.equal(step.env?.WHIMWREN_NODE_BIN, '${{ steps.capture-node.outputs.path }}', `${where} must take WHIMWREN_NODE_BIN from the capture step`);
  }
  // ffef528b B6 PR-6b: the step that runs issuer-provision pins the same lockfile-installed
  // CLI through WHIMWREN_WRANGLER_CLI, so nothing in the issuer path resolves through npx or PATH.
  {
    const yaml = createRequire(new URL('../package.json', import.meta.url))('yaml');
    const workflow = yaml.parse(productionWorkflow);
    const issuer = (workflow.jobs.release.steps ?? []).find(step => step.name === 'Ensure OAuth issuers exist');
    assert.ok(issuer, 'the release job runs the issuer-provision step');
    assert.match(issuer.run, /scripts\/issuer-provision\.mjs ensure --mode/);
    assert.equal(issuer.env?.WHIMWREN_WRANGLER_CLI, '${{ github.workspace }}/apps/whimwren-cloud/' + cliPath);
    assert.equal(issuer.env?.WHIMWREN_NODE_BIN, '${{ steps.capture-node.outputs.path }}');
  }
  // Each job with a token step captures node before its dependency install,
  // into a step output (later dependency code cannot rewrite step outputs).
  for (const job of new Set(tokenSteps.map((step) => step.job))) {
    const entry = jobs.find(([id]) => id === job);
    const steps = entry[1].steps ?? [];
    const captures = steps.filter((step) => step.id && /command -v node/.test(step.run ?? ''));
    assert.equal(captures.length, 1, `${job} must capture node exactly once`);
    const [capture] = captures;
    assert.equal(capture.run?.trimEnd(), `printf 'path=%s\\n' "$(command -v node)" >> "$GITHUB_OUTPUT"`, `${job}: the capture writes the step output path`);
    assert.equal(capture['timeout-minutes'], 1, `${job}: the capture step is bounded`);
    assert.ok(steps.indexOf(capture) < steps.findIndex(install), `${job}: the capture runs before the dependency install`);
  }
});

// Migrate on main (Task 7ed7aa16, PLAN-migrate-on-merge-20261201 §1.1, §1.3, §1.4). Every push to main and every hour,
// whimwren-migrate-on-main.yml plans the pending migrations read-only and calls this workflow's migrate mode with them.
// A call carries the caller's event (push, schedule): the job admits those only for migrate; a dispatch keeps the Owner rule.
const MIGRATE_ON_MAIN = new URL('../../../.github/workflows/whimwren-migrate-on-main.yml', import.meta.url);
const parseWorkflow = (text) => createRequire(import.meta.url)('yaml').parse(text);
const expressionOf = (value) => String(value).trim().replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '').replace(/\s+/g, ' ');
const releaseJobCondition = () => expressionOf(parseWorkflow(productionWorkflow).jobs.release.if);
const MAIN = 'refs/heads/main', OWNER_LOGIN = 'tdoljyj';
const BOT = { actor: 'kooyumi-train[bot]', triggering_actor: 'kooyumi-train[bot]' };
const releaseJobRuns = (github, inputs) => evaluateCondition(releaseJobCondition(), { failed: false, outcomes: {},
  github: { ref: MAIN, repository_owner: OWNER_LOGIN, actor: OWNER_LOGIN, triggering_actor: OWNER_LOGIN, event_name: 'workflow_dispatch',
    run_attempt: '1', ...github },
  inputs: { migrations: '', fleet_release_run: '', ...inputs } });
// A called migration (a push call from whimwren-migrate-on-main.yml) shares the release job's group.
const calledMigrateGroups = () => concurrencyGroups({ mode: 'migrate', migrations: MIGRATION }, { event_name: 'push', ...BOT });

// Task 57445713 (PLAN-57445713-cancel-grace-20261211 甲 3), rewriting "no workflow-level concurrency": the rollback now runs
// in its own job after the release job ends, so a lock held by the release job alone would let the next release start
// between the two, or let a newer pending run replace the queued rollback. The whole run holds the lock instead, at the
// workflow's level. A called migrate keeps the job-level lock (addendum §2.1 item 6, d5ea16be8): whether a called workflow's
// top-level concurrency holds for a call is not known, so for it the workflow's group is unique to the run and the release
// job's is the shared one; whichever way the platform behaves, a called migrate neither deadlocks with its caller nor slips
// the lock. The groups per entry are T3 below.
test('the release lock is the workflow\'s for a dispatch or a Worker release call, and the release job\'s for a called migrate', () => {
  const release = parseWorkflow(productionWorkflow);
  assert.match(productionWorkflow, /^concurrency:/m);
  assert.deepEqual(Object.keys(release.concurrency ?? {}), ['group', 'cancel-in-progress']);
  assert.equal(release.concurrency['cancel-in-progress'], false);
  // Task 976a131c PR-2: the preflight replay job runs beside it, with no concurrency group of its own; nor has the rollback job.
  assert.deepEqual(Object.keys(release.jobs), ['previous-interfaces', 'release', 'rollback']);
  assert.equal(release.jobs['previous-interfaces'].concurrency, undefined);
  assert.equal(release.jobs.rollback.concurrency, undefined);
  assert.deepEqual(Object.keys(release.jobs.release.concurrency), ['group', 'cancel-in-progress']);
  assert.equal(release.jobs.release.concurrency['cancel-in-progress'], false);
  assert.equal(expressionOf(release.jobs.release.concurrency.group), RELEASE_JOB_GROUP.exec(productionWorkflow)[1]);
});

// Task 57445713 T3: for every entry, exactly one of the two locks is shared and the other unique to the run; every entry
// that can reach the rollback shares the workflow's lock, whimwren-cloud-production-release; a called migrate shares the
// release job's; the two fleet groups are unchanged.
test('T3: one lock is shared and the other unique to the run; the runs that can roll back share the workflow lock', () => {
  const PUSH = { event_name: 'push', ...BOT };
  const entries = [
    ...RELEASE_MODES.map((mode) => [`dispatch ${mode}`, { mode, migrations: mode === 'migrate' ? MIGRATION : '' }, {}]),
    ['dispatch fleet preflight', { mode: 'preflight', fleet_release_run: 'operation' }, {}],
    ['dispatch fleet migrate', { mode: 'migrate', migrations: MIGRATION, fleet_release_run: 'operation' }, {}],
    ['3c push, no inputs', {}, PUSH],
    ['3c push, deploy call', { mode: 'deploy' }, PUSH],
    ['3c push, release call', { mode: 'release' }, PUSH],
    ['called migrate', { mode: 'migrate', migrations: MIGRATION }, PUSH],
  ];
  const SHARED = ['whimwren-cloud-production-release', 'whimwren-cloud-fleet-accept', 'whimwren-cloud-fleet-migration-read'];
  for (const [name, inputs, github] of entries) {
    const groups = concurrencyGroups(inputs, github);
    const unique = Object.keys(groups).filter((level) => String(groups[level]).includes(RUN_ID));
    assert.equal(unique.length, 1, `${name}: exactly one lock is the run's own: ${JSON.stringify(groups)}`);
    const [own] = unique, shared = own === 'workflow' ? 'release' : 'workflow';
    assert.ok(SHARED.includes(groups[shared]), `${name}: ${JSON.stringify(groups)}`);
    assert.notEqual(concurrencyGroups(inputs, { ...github, run_id: '17' })[own], groups[own], `${name}: the own lock differs per run`);
    if (['deploy', 'release'].includes(inputs.mode)) {
      assert.deepEqual([shared, groups.workflow], ['workflow', 'whimwren-cloud-production-release'], `${name} can roll back`);
    }
  }
  assert.deepEqual(calledMigrateGroups().release, 'whimwren-cloud-production-release');
  assert.match(calledMigrateGroups().workflow, new RegExp(RUN_ID));
  assert.equal(concurrencyGroups({ mode: 'fleet-accept' }).workflow, 'whimwren-cloud-fleet-accept');
  assert.equal(concurrencyGroups({ mode: 'preflight', fleet_release_run: 'operation' }).workflow, 'whimwren-cloud-fleet-migration-read');
  assert.equal(parseWorkflow(productionWorkflow).jobs.rollback?.concurrency, undefined);
});

// Task 57445713 T1: once a run is cancelled, GitHub marks cancelled every job whose `if` is then false (a job with no
// status function has an implicit success()), and force-kills a marked job still running five minutes later
// (https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-cancellation). The rollback needs up to
// rollbackWorstCaseMs, longer than that, so no step that touches the Workers may run on in a marked job.
test('T1: on cancellation no step that touches the Workers runs on in a job the cancellation marks', () => {
  const jobs = parseWorkflow(productionWorkflow).jobs;
  const context = { inputs: { mode: 'release', migrations: '', fleet_release_run: '', rollback_drill: 'none' }, failed: false, cancelled: true,
    github: { ref: MAIN, repository_owner: OWNER_LOGIN, actor: OWNER_LOGIN, triggering_actor: OWNER_LOGIN, event_name: 'workflow_dispatch',
      run_attempt: '1', run_id: RUN_ID },
    needs: { 'previous-interfaces': { result: 'skipped', outputs: {} }, release: { result: 'cancelled', outputs: { rollback: 'needed', record: '{}' } } },
    outcomes: {}, stepOutputs: {} };
  const runs = (condition, at) => /\b(failure|success|always|cancelled)\(\)/.test(condition)
    ? evaluateCondition(condition, at) : !at.cancelled && evaluateCondition(condition, at);
  const offenders = [];
  for (const [id, job] of Object.entries(jobs)) {
    if (runs(job.if === undefined ? 'success()' : expressionOf(job.if), context)) continue;
    for (const step of stepsOf(jobText(id)).filter(touchesWorkers)) {
      if (['success', 'failure', 'cancelled'].some((first) => runs(step.condition ?? 'success()',
        { ...context, outcomes: { worker_versions: 'success', first_deploy: first } }))) offenders.push(`${id}: ${step.name}`);
    }
  }
  assert.deepEqual(offenders, [], 'these steps run on after a cancellation in a job GitHub marks cancelled and force-kills after '
    + '5 minutes (docs: workflow-cancellation); the rollback must run in a job whose if stays true');
});

// Task 57445713 T2: from the first deploy on, a cancellation at any step is rolled back by the rollback job, which the
// cancellation does not mark, and its limits cover the rollback's worst case.
test('T2: a cancellation from the first deploy on is rolled back by the rollback job, within its limits', async () => {
  for (const mode of ['deploy', 'release']) {
    for (const cancelAt of [...DEPLOY_STEPS, ...VERIFY_STEPS]) {
      const run = simulateRelease({ mode }, null, undefined, { cancelAt });
      assert.equal(run.conclusion, 'cancelled', `${mode}: ${cancelAt}`);
      assert.ok(run.rolledBack, `${mode}: cancelled at ${cancelAt}, the rollback job does not run`);
      // After the cancellation the release job deploys nothing more and writes no attestation.
      assert.deepEqual(run.steps.slice(run.ran.indexOf(cancelAt) + 1).filter(touchesWorkers).map((s) => s.name), [], `${mode}: ${cancelAt}`);
      assert.deepEqual(run.steps.filter(writesAttestation), [], `${mode}: ${cancelAt}`);
    }
    // Before the first deploy production is unchanged: a cancellation rolls nothing back.
    for (const cancelAt of ['Consume the Owner Grant for this commit', QUEUE_STEP, BUCKET_STEP, RECORD_STEP]) {
      const run = simulateRelease({ mode }, null, undefined, { cancelAt });
      assert.equal(run.conclusion, 'cancelled', `${mode}: ${cancelAt}`);
      assert.ok(!run.rolledBack, `${mode}: cancelled at ${cancelAt}, rolled back before any deploy`);
    }
  }
  assert.ok(simulateRelease({ mode: 'release', rollback_drill: 'cancel' }, null, undefined, { cancelAt: DRILL_STEP }).rolledBack,
    'the cancel drill does not reach the rollback job');
  const minutes = (step) => Number(/\n {8}timeout-minutes: (\d+)\n/.exec(`\n${step.text}\n`)?.[1]);
  const step = rollbackSteps.find((s) => s.name === ROLLBACK_STEP);
  assert.ok(step, 'the rollback job runs the rollback step');
  const workers = await import('../scripts/release-worker-versions.mjs');
  const live = await import('../scripts/currentness-live-build.mjs');
  const rollbackMs = workers.rollbackWorstCaseMs(live.PROPAGATION_WINDOW_MS ?? 120_000);
  assert.ok(minutes(step) * 60_000 >= rollbackMs, String(rollbackMs));
  const total = rollbackSteps.reduce((sum, s) => sum + minutes(s), 0);
  assert.ok(Number.isInteger(total) && jobTimeoutMinutes('release', '', productionRollbackJob) >= total + 5, String(total));
  // What the release job hands on is the record the rollback reads: the hand-off's output, written back by the rollback job.
  const run = simulateRelease({ mode: 'release' }, null, undefined, { cancelAt: DEPLOY_STEPS[1] });
  assert.equal(run.outputs.rollback, 'needed');
  const write = rollbackSteps.find((s) => /\n {10}RECORD: \$\{\{ needs\.release\.outputs\.record \}\}\n/.test(`${s.text}\n`));
  assert.ok(write, 'a rollback job step writes the handed-on record');
  assert.ok(rollbackSteps.indexOf(write) < rollbackSteps.indexOf(step));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-rollback-record-'));
  try {
    assert.equal(runStepScript(write, { RECORD: run.outputs.record }, dir), 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, '.sites-runtime', 'release-evidence', 'worker-versions.json'), 'utf8')),
      RECORDED_VERSIONS);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.match(step.text, /--from \.sites-runtime\/release-evidence\/worker-versions\.json /);
});

// Task 57445713 T4: in the rollback job only the rollback command's step reads the deploy token; the job runs on the
// release job's verdict alone; the release job's hand-off step reads no secret.
const ROLLBACK_CONDITION = "(failure() || cancelled()) && (inputs.mode == 'deploy' || inputs.mode == 'release') && " +
  "steps.worker_versions.outcome == 'success' && (steps.first_deploy.outcome == 'success' || " +
  "steps.first_deploy.outcome == 'failure' || steps.first_deploy.outcome == 'cancelled')";
test('T4: only the rollback step touches the deploy token, under the release job\'s hand-off alone', () => {
  const jobs = parseWorkflow(productionWorkflow).jobs;
  const job = jobs.rollback;
  assert.ok(job, 'no rollback job');
  assert.equal(job.if, "always() && needs.release.outputs.rollback == 'needed'");
  assert.equal(job.needs, 'release');
  assert.equal(job['runs-on'], 'ubuntu-24.04');
  assert.equal(job.environment, 'whimwren-release');
  assert.deepEqual(job.permissions, { contents: 'read' });
  assert.deepEqual(rollbackSteps.filter((s) => /secrets\./.test(s.text)).map((s) => s.name), [ROLLBACK_STEP]);
  assert.match(rollbackSteps.find((s) => s.name === ROLLBACK_STEP).text,
    /\n {10}CLOUDFLARE_API_TOKEN: \$\{\{ secrets\.WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2 \}\}\n/);
  const handoff = releaseSteps.find((s) => s.name === HANDOFF_STEP);
  assert.ok(handoff, 'no hand-off step');
  assert.doesNotMatch(handoff.text, /secrets\.|CLOUDFLARE/);
  assert.equal(handoff.id, 'hand_rollback');
  assert.match(handoff.text, /\n {8}timeout-minutes: 1\n/);
  // The rollback's condition is the hand-off's, word for word (task 3c's version on main).
  assert.equal(handoff.condition, ROLLBACK_CONDITION);
  assert.ok(!releaseSteps.some((s) => s.name === ROLLBACK_STEP), 'the release job still runs the rollback itself');
  assert.deepEqual(jobs.release.outputs, { rollback: '${{ steps.hand_rollback.outputs.rollback }}',
    record: '${{ steps.hand_rollback.outputs.record }}' });
});

// Task 57445713 (PLAN-57445713-3c-open §B3): the push call from whimwren-migrate-on-main.yml's release job also admits deploy
// and release, on the caller's first attempt only: a re-run of that run never releases the same commit again.
const RELEASE_JOB_CONDITION = "!cancelled() && github.ref == 'refs/heads/main' && ((github.event_name == 'workflow_dispatch' && " +
  "github.actor == github.repository_owner && github.triggering_actor == github.repository_owner) || " +
  "(github.event_name == 'push' && (inputs.mode == 'migrate' || ((inputs.mode == 'deploy' || inputs.mode == 'release') && github.run_attempt == '1'))))";
test('the release job admits a push call for migrate, and for deploy or release on the first attempt; a dispatch still needs the Owner', () => {
  // Task 976a131c PR-2: !cancelled() first, so a skipped or failed replay job does not skip this job (its require step decides).
  assert.equal(releaseJobCondition(), RELEASE_JOB_CONDITION);
  assert.equal(releaseJobRuns({ event_name: 'push', ...BOT }, { mode: 'migrate', migrations: MIGRATION }), true, 'push + migrate');
  assert.equal(releaseJobRuns({ event_name: 'push', run_attempt: '2', ...BOT }, { mode: 'migrate', migrations: MIGRATION }), true,
    'a re-run migrate call: the ledger refuses what is already applied');
  // No caller carries a schedule event any more (addendum §1.1), so the condition has no way in for one.
  assert.equal(releaseJobRuns({ event_name: 'schedule', actor: 'github-actions[bot]', triggering_actor: 'github-actions[bot]' },
    { mode: 'migrate', migrations: MIGRATION }), false, 'schedule + migrate');
  assert.equal(releaseJobRuns({ event_name: 'schedule' }, { mode: 'migrate', migrations: MIGRATION }), false, 'schedule + migrate as the Owner');
  for (const mode of ['deploy', 'release']) {
    assert.equal(releaseJobRuns({ event_name: 'push', ...BOT }, { mode }), true, `push + ${mode}, first attempt`);
    for (const run_attempt of ['2', '3', '']) {
      assert.equal(releaseJobRuns({ event_name: 'push', run_attempt, ...BOT }, { mode }), false, `push + ${mode}, attempt ${run_attempt}`);
    }
    assert.equal(releaseJobRuns({ event_name: 'schedule', ...BOT }, { mode }), false, `schedule + ${mode}`);
  }
  assert.equal(releaseJobRuns({ actor: 'someone-else', triggering_actor: 'someone-else' }, { mode: 'migrate', migrations: MIGRATION }), false,
    'a dispatch by anyone but the Owner');
  // Every other mode stays out of a push or schedule call, whoever pushed: the Owner rule belongs to a dispatch only.
  for (const event_name of ['push', 'schedule']) {
    for (const mode of RELEASE_MODES.filter((m) => !['migrate', 'deploy', 'release'].includes(m))) {
      assert.equal(releaseJobRuns({ event_name, ...BOT }, { mode }), false, `${event_name} + ${mode}`);
      assert.equal(releaseJobRuns({ event_name, actor: OWNER_LOGIN, triggering_actor: OWNER_LOGIN }, { mode }), false, `${event_name} by the Owner + ${mode}`);
    }
  }
  // The Owner's dispatch is unchanged, re-runs included; a re-run by someone else, another branch or another event is not admitted.
  for (const mode of RELEASE_MODES) {
    assert.equal(releaseJobRuns({}, { mode }), true, `Owner dispatch: ${mode}`);
    assert.equal(releaseJobRuns({ run_attempt: '2' }, { mode }), true, `Owner dispatch re-run: ${mode}`);
  }
  assert.equal(releaseJobRuns({ triggering_actor: 'someone-else' }, { mode: 'deploy' }), false);
  assert.equal(releaseJobRuns({ event_name: 'push', ref: 'refs/heads/feature', ...BOT }, { mode: 'migrate' }), false);
  assert.equal(releaseJobRuns({ event_name: 'push', ref: 'refs/heads/feature', ...BOT }, { mode: 'deploy' }), false);
  assert.equal(releaseJobRuns({ event_name: 'schedule', ref: 'refs/heads/feature' }, { mode: 'migrate' }), false);
  for (const event_name of ['pull_request', 'pull_request_target', 'workflow_run', 'workflow_dispatch', 'repository_dispatch']) {
    for (const mode of ['migrate', 'deploy', 'release']) {
      assert.equal(releaseJobRuns({ event_name, ...BOT }, { mode, migrations: MIGRATION }), false, `${event_name} + ${mode}`);
    }
  }
});

test('the release workflow is called only with mode, migrations and the fleet run, and the backup key by name', () => {
  const release = parseWorkflow(productionWorkflow);
  assert.deepEqual(Object.keys(release.on).sort(), ['workflow_call', 'workflow_dispatch']);
  const call = release.on.workflow_call;
  assert.deepEqual(Object.keys(call).sort(), ['inputs', 'secrets']);
  assert.deepEqual(call.inputs, {
    mode: { type: 'string', required: true },
    migrations: { type: 'string', default: '' },
    fleet_release_run: { type: 'string', default: '' },
  });
  // Environment secrets must still be passed by name; the called job declares the environment and receives their values.
  // Task 57445713: the deploy token is optional, so the migrate call need not pass it; only the release call does.
  assert.deepEqual(call.secrets, {
    WHIMWREN_PRODUCTION_BACKUP_KEY: { required: true },
    WHIMWREN_ATTESTATION_DATABASE_URL_V2: { required: true },
    WHIMWREN_MIGRATION_DATABASE_URL: { required: true },
    WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2: { required: false },
    // Whimwren rename B8: the staged gateway token, read only by the release call's rotation step.
    WHIMWREN_DB_GATEWAY_TOKEN_NEXT: { required: false },
  });
  // A called migrate's shared group is the release job's own, so it queues behind any release or migration in flight.
  assert.equal(calledMigrateGroups().release, 'whimwren-cloud-production-release');
});

test('each local call of the release workflow is passed, by name, every secret its steps can read', async () => {
  const release = parseWorkflow(productionWorkflow);
  const dir = new URL('../../../.github/workflows/', import.meta.url);
  // The repository's local callers; a new one must name its credentials here first.
  const calls = [];
  for (const name of (await readdir(dir)).filter((n) => /\.ya?ml$/.test(n)).sort()) {
    const jobs = parseWorkflow(await readFile(new URL(name, dir), 'utf8')).jobs ?? {};
    for (const [id, job] of Object.entries(jobs)) if (typeof job.uses === 'string' && job.uses.startsWith('./')) calls.push(`${name}:${id}`);
  }
  // Task 57445713 (PLAN-57445713-3c-open §B3): the release job of whimwren-migrate-on-main.yml is the second call.
  // Task 51776de0: the fleet call is the third; it calls the fleet publish workflow, not this one (asserted below).
  assert.deepEqual(calls, ['whimwren-migrate-on-main.yml:migrate', 'whimwren-migrate-on-main.yml:release', 'whimwren-migrate-on-main.yml:fleet']);
  const caller = parseWorkflow(await readFile(MIGRATE_ON_MAIN, 'utf8')).jobs;
  // The success path, plus every step that still runs after an earlier step fails.
  const secretsRead = (modes, migrations) => {
    const read = new Set();
    for (const mode of modes) {
      for (const failAt of [null, ...releaseSteps.map((step) => step.name)]) {
        // Task 57445713: and the rollback job's steps, when the run hands the rollback on.
        const run = simulateRelease({ mode, migrations }, failAt);
        for (const step of [...run.steps, ...(run.rolledBack ? rollbackSteps : [])]) {
          for (const [, secret] of step.text.matchAll(/secrets\.(\w+)/g)) read.add(secret);
        }
      }
    }
    return [...read].sort();
  };
  const passed = (call) => {
    for (const [name, value] of Object.entries(call.secrets)) assert.equal(value, '${{ secrets.' + name + ' }}', name);
    return Object.keys(call.secrets).sort();
  };
  const migrateNeeds = secretsRead([caller.migrate.with.mode], MIGRATION);
  assert.deepEqual(migrateNeeds, ['WHIMWREN_ATTESTATION_DATABASE_URL_V2', 'WHIMWREN_MIGRATION_DATABASE_URL', 'WHIMWREN_PRODUCTION_BACKUP_KEY']);
  assert.deepEqual(passed(caller.migrate), migrateNeeds, 'the migrate call passes exactly what migrate reads, no deploy token');
  for (const name of migrateNeeds) assert.deepEqual(release.on.workflow_call.secrets[name], { required: true }, name);
  // The release call carries the plan's deploy or release verdict: it passes what either reads, the deploy token included.
  const releaseNeeds = secretsRead(['deploy', 'release'], '');
  assert.ok(releaseNeeds.includes('WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2'), releaseNeeds.join(', '));
  const releasePassed = passed(caller.release);
  for (const name of releaseNeeds) assert.ok(releasePassed.includes(name), `the release call passes ${name}`);
  assert.deepEqual(releasePassed, [...migrateNeeds, 'WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2', 'WHIMWREN_DB_GATEWAY_TOKEN_NEXT'].sort());
  assert.deepEqual(release.on.workflow_call.secrets.WHIMWREN_DB_GATEWAY_TOKEN_NEXT, { required: false });
  assert.deepEqual(Object.keys(release.on.workflow_call.secrets).sort(), releasePassed);
  assert.deepEqual(release.on.workflow_call.secrets.WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2, { required: false });
  // Task 51776de0: the fleet call passes exactly the two secrets its called workflow reads, never the deploy token.
  const fleet = parseWorkflow(await readFile(new URL('whimwren-fleet-publish.yml', dir), 'utf8'));
  assert.equal(caller.fleet.uses, './.github/workflows/whimwren-fleet-publish.yml');
  assert.deepEqual(passed(caller.fleet), ['WHIMWREN_ATTESTATION_DATABASE_URL_V2', 'WHIMWREN_MIGRATION_DATABASE_URL']);
  assert.deepEqual(Object.keys(fleet.on.workflow_call.secrets).sort(), passed(caller.fleet));
});

test('whimwren-migrate-on-main runs on every main push, plans read-only and calls migrate only with a non-empty list', async () => {
  const text = await readFile(MIGRATE_ON_MAIN, 'utf8');
  const caller = parseWorkflow(text);
  // A push to main is the only trigger (admission exempts exactly that from its gate). No paths filter: every landing
  // re-plans, so a run lost to a transient failure is made up by the next one.
  assert.deepEqual(Object.keys(caller.on), ['push']);
  assert.deepEqual(caller.on.push, { branches: ['main'] });
  assert.deepEqual(caller.permissions, {});
  assert.deepEqual(caller.concurrency, { group: 'whimwren-migrate-on-main', 'cancel-in-progress': false });
  for (const mode of RELEASE_MODES) {
    for (const github of [{}, { event_name: 'push', ...BOT }]) {
      const groups = concurrencyGroups({ mode, migrations: mode === 'migrate' ? MIGRATION : '' }, github);
      for (const level of ['workflow', 'release']) assert.notEqual(groups[level], caller.concurrency.group, `${mode} ${level}`);
    }
  }
  // Task 57445713 (PLAN-57445713-3c-open §B3): the automatic Worker release and its halt follow migrate in the same run.
  assert.deepEqual(Object.keys(caller.jobs).sort(), ['fleet', 'halt', 'migrate', 'plan', 'release']);

  const planJob = caller.jobs.plan;
  assert.equal(planJob['runs-on'], 'ubuntu-24.04');
  assert.equal(planJob.environment, 'whimwren-release');
  assert.equal(expressionOf(planJob.if), "github.ref == 'refs/heads/main'");
  assert.deepEqual(planJob.permissions, { contents: 'read', actions: 'read' });
  assert.deepEqual(planJob.outputs, { migrations: '${{ steps.plan.outputs.migrations }}',
    release_mode: '${{ steps.release_plan.outputs.mode }}' });
  const planText = text.slice(text.indexOf('\n  plan:\n'), text.indexOf('\n  migrate:\n'));
  // Read-only: the attestation login in a read-only transaction, never the migration login.
  assert.deepEqual([...planText.matchAll(/secrets\.(\w+)/g)].map((m) => m[1]), ['WHIMWREN_ATTESTATION_DATABASE_URL_V2']);
  const planStep = planJob.steps.find((step) => step.id === 'plan');
  assert.match(planStep.run, /-c 'begin read only' -f supabase\/production-schema\/applied\.sql -c 'commit'/);
  assert.match(planStep.run, /node scripts\/migration-ledger\.mjs plan --history /);
  assert.match(planStep.run, /\n *halt_name=whimwren-migrate-halt\n/);

  // The release plan reads no credential (production-release-auto.test.mjs runs it).
  const releasePlan = planJob.steps.find((step) => step.id === 'release_plan');
  assert.equal(releasePlan.run, 'node scripts/release-plan.mjs');
  assert.equal(releasePlan.env, undefined);

  const migrate = caller.jobs.migrate;
  assert.equal(migrate.needs, 'plan');
  assert.equal(expressionOf(migrate.if), "github.ref == 'refs/heads/main' && needs.plan.outputs.migrations != ''");
  assert.equal(migrate.uses, './.github/workflows/whimwren-cloud-production-release.yml');
  assert.deepEqual(migrate.with, { mode: 'migrate', migrations: '${{ needs.plan.outputs.migrations }}' });
  assert.deepEqual(migrate.secrets, {
    WHIMWREN_PRODUCTION_BACKUP_KEY: '${{ secrets.WHIMWREN_PRODUCTION_BACKUP_KEY }}',
    WHIMWREN_ATTESTATION_DATABASE_URL_V2: '${{ secrets.WHIMWREN_ATTESTATION_DATABASE_URL_V2 }}',
    WHIMWREN_MIGRATION_DATABASE_URL: '${{ secrets.WHIMWREN_MIGRATION_DATABASE_URL }}',
  });
  assert.deepEqual(migrate.permissions, { contents: 'read', checks: 'read', 'pull-requests': 'read', actions: 'read' });
  const runs = (migrations) => evaluateCondition(expressionOf(migrate.if), { failed: false, outcomes: {}, github: { ref: MAIN }, needs: { plan: { outputs: { migrations } } } });
  assert.equal(runs(''), false, 'an empty list calls nothing');
  assert.equal(runs(MIGRATION), true);
  // What the call runs: migrate mode, admitted by the push branch of the job condition, backup first.
  assert.equal(releaseJobRuns({ event_name: 'push', ...BOT }, { ...migrate.with, migrations: MIGRATION }), true);
  const run = simulateRelease({ mode: 'migrate', migrations: MIGRATION });
  assert.equal(run.conclusion, 'success');
  assert.ok(run.ran.indexOf('Create and verify encrypted pre-migration backup') < run.ran.indexOf('Apply the named migrations'));

  // The release call: the plan's verdict, admitted by the push branch on the first attempt only.
  const release = caller.jobs.release;
  assert.equal(release.uses, './.github/workflows/whimwren-cloud-production-release.yml');
  assert.deepEqual(release.with, { mode: '${{ needs.plan.outputs.release_mode }}' });
  assert.deepEqual(release.permissions, { contents: 'read', checks: 'read', 'pull-requests': 'read', actions: 'read' });
  for (const mode of ['deploy', 'release']) {
    assert.equal(releaseJobRuns({ event_name: 'push', ...BOT }, { mode }), true, mode);
    assert.equal(releaseJobRuns({ event_name: 'push', run_attempt: '2', ...BOT }, { mode }), false, `${mode} re-run`);
    const released = simulateRelease({ mode });
    assert.ok(released.ran.includes('Deploy Whimwren PDF extractor Worker'), mode);
    assert.ok(!released.ran.includes('Apply the named migrations'), mode);
  }
});

// A called workflow cannot hold more than its calling job grants: asking for more fails the run at start-up, and only
// after the change is on main, where the caller runs. So a permission the release workflow gains must be granted here
// in the same change (addendum §2.1 item 7).
test('each call grants at least every permission the release workflow and its jobs ask for', async () => {
  const caller = parseWorkflow(await readFile(MIGRATE_ON_MAIN, 'utf8'));
  const release = parseWorkflow(productionWorkflow);
  const rank = { none: 0, read: 1, write: 2 };
  // Task 57445713: the release call grants what the migrate call grants, read-only; no called job writes.
  assert.deepEqual(caller.jobs.release.permissions, caller.jobs.migrate.permissions);
  const asked = [['workflow', release.permissions], ...Object.entries(release.jobs).map(([id, job]) => [`job ${id}`, job.permissions])]
    .filter(([, permissions]) => permissions !== undefined);
  assert.equal(asked[0][0], 'workflow', 'the release workflow states its permissions');
  for (const granted of [caller.jobs.migrate.permissions, caller.jobs.release.permissions]) {
    for (const [where, permissions] of asked) {
      assert.equal(typeof permissions, 'object', `${where}: permissions by scope, not read-all or write-all`);
      for (const [scope, level] of Object.entries(permissions)) {
        assert.ok(Object.hasOwn(rank, level), `${where}: ${scope}: ${level}`);
        assert.ok(rank[granted[scope] ?? 'none'] >= rank[level], `${where} asks ${scope}: ${level}; the call grants ${granted[scope] ?? 'none'}`);
      }
    }
  }
});

// The plan step runs as written, in a copy of this application, with stand-ins for docker (production's applied
// history, read-only) and gh (the newest whimwren-migrate-halt record).
test('the plan step hands the pending list to the call; a halt, an unreadable halt store or history leaves no list', async () => {
  const caller = parseWorkflow(await readFile(MIGRATE_ON_MAIN, 'utf8'));
  const script = caller.jobs.plan.steps.find((step) => step.id === 'plan').run;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'whimwren-migrate-plan-'));
  try {
    const app = path.join(directory, 'app');
    const appRoot = fileURLToPath(new URL('..', import.meta.url));
    for (const part of ['scripts/migration-ledger.mjs', 'scripts/production-release-baseline.json', 'supabase/migrations',
      'supabase/ledger', 'supabase/production-schema/applied.sql']) {
      fs.cpSync(path.join(appRoot, part), path.join(app, part), { recursive: true });
    }
    const probe = '20991231000000_migrate_on_main_probe.sql';
    fs.writeFileSync(path.join(app, 'supabase/migrations', probe), 'select 1;\n');
    const ledger = JSON.parse(fs.readFileSync(path.join(app, 'supabase/ledger/production-history.json'), 'utf8'));
    const historyFile = path.join(directory, 'history.json');
    fs.writeFileSync(historyFile, JSON.stringify(ledger.rows.map(({ version, name, statements_md5 }) => ({ version, name, statements_md5 }))));
    const expected = spawnSync(process.execPath, ['scripts/migration-ledger.mjs', 'plan', '--history', historyFile], { cwd: app, encoding: 'utf8' });
    assert.equal(expected.status, 0, expected.stderr);
    const pending = expected.stdout.trim().split(',');
    assert.equal(pending.at(-1), probe);

    const bin = path.join(directory, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'docker'), '#!/usr/bin/env bash\n' +
      'case "$*" in *"-c begin read only -f supabase/production-schema/applied.sql -c commit"*) ;; *) echo "docker stand-in: $*" >&2; exit 97 ;; esac\n' +
      '[ -z "${FAKE_DOCKER_FAIL:-}" ] || exit 2\ncat -- "$FAKE_HISTORY"\n');
    fs.writeFileSync(path.join(bin, 'gh'), '#!/usr/bin/env bash\n' +
      '[ -z "${FAKE_GH_FAIL:-}" ] || exit 1\n' +
      'if [ "$1" = api ]; then\n' +
      '  case "$2" in "repos/$GITHUB_REPOSITORY/actions/artifacts?name=whimwren-migrate-halt&per_page=100") ;; *) exit 98 ;; esac\n' +
      '  [ -z "${FAKE_HALT:-}" ] || [ "$2" != "repos/$GITHUB_REPOSITORY/actions/artifacts?name=whimwren-migrate-halt&per_page=100" ] || echo 777\n  exit 0\nfi\n' +
      'if [ "$1 $2 $3 $4 $5 $6 $7" = "run download 777 --repo $GITHUB_REPOSITORY --name whimwren-migrate-halt" ]; then\n' +
      '  while [ "$#" -gt 0 ] && [ "$1" != --dir ]; do shift; done\n' +
      '  mkdir -p "$2" && cp -- "$FAKE_HALT" "$2/migrate-halt.json"; exit 0\nfi\nexit 99\n');
    const slash = (file) => file.split(path.sep).join('/');
    let n = 0;
    const run = (env) => {
      const output = path.join(directory, `output-${n++}`);
      fs.writeFileSync(output, '');
      const result = spawnSync('bash', ['-c', `chmod +x "$FAKE_BIN"/*; PATH="$(cd "$FAKE_BIN" && pwd):$PATH"\n${script}`], {
        cwd: app, encoding: 'utf8', env: { ...process.env,
          WHIMWREN_ATTESTATION_DATABASE_URL: 'postgresql://reader:secret@db.example.supabase.co:5432/postgres?sslmode=no-verify',
          GH_TOKEN: 'token', GITHUB_REPOSITORY: 'tdoljyj/cross-memory-system', GITHUB_OUTPUT: slash(output),
          RUNNER_TEMP: slash(directory), FAKE_BIN: slash(bin), FAKE_HISTORY: slash(historyFile), ...env } });
      return { status: result.status, out: `${result.stdout}\n${result.stderr}`, output: fs.readFileSync(output, 'utf8') };
    };

    const ok = run({});
    assert.equal(ok.status, 0, ok.out);
    assert.equal(ok.output, `migrations=${pending.join(',')}\n`);

    const haltFile = path.join(directory, 'halt.json');
    const first = fs.readFileSync(path.join(app, 'supabase/migrations', pending[0]));
    fs.writeFileSync(haltFile, JSON.stringify({ contract: 'whimwren.migrate-halt.v1', file: pending[0],
      md5: createHash('md5').update(first).digest('hex'), source_commit: 'a'.repeat(40), run_id: '777' }));
    const halted = run({ FAKE_HALT: slash(haltFile) });
    assert.notEqual(halted.status, 0, halted.out);
    assert.match(halted.out, new RegExp(`migrate_halted:${pending[0].replaceAll('.', '\\.')}`));
    assert.equal(halted.output, '');

    // Not able to tell whether a halt holds, or what production holds: no list; the next push or hour tries again.
    for (const env of [{ FAKE_GH_FAIL: '1' }, { FAKE_DOCKER_FAIL: '1' }]) {
      const refused = run(env);
      assert.notEqual(refused.status, 0, JSON.stringify(env));
      assert.equal(refused.output, '', JSON.stringify(env));
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// The halt record is read by artifact name, and any workflow run in the repository (a pull request's included) can
// upload under that name. Only a record written by a run of this repository on main counts: the filter the plan step
// hands to gh runs here as written, through jq. Hosted Linux always has jq; elsewhere the case runs when jq is there.
const JQ_PRESENT = spawnSync('jq', ['--version'], { encoding: 'utf8' }).status === 0;
test('the plan step reads the halt record only from an unexpired artifact of a main run of this repository',
  { skip: process.platform !== 'linux' && !JQ_PRESENT }, async () => {
    const caller = parseWorkflow(await readFile(MIGRATE_ON_MAIN, 'utf8'));
    const script = caller.jobs.plan.steps.find((step) => step.id === 'plan').run;
    const filter = /--jq '([^']+)'/.exec(script)?.[1];
    assert.ok(filter, 'the jq filter of the plan step');
    const artifact = (id, created_at, run, expired = false) => ({ id: id * 10, name: 'whimwren-migrate-halt', expired, created_at,
      workflow_run: { id, repository_id: 1001, head_repository_id: 1001, head_branch: 'main', head_sha: 'a'.repeat(40), ...run } });
    const select = (artifacts) => {
      const result = spawnSync('jq', ['-r', filter], { input: JSON.stringify({ total_count: artifacts.length, artifacts }), encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    const onMain = artifact(101, '2026-12-01T01:00:00Z', {});
    const onBranch = artifact(102, '2026-12-01T02:00:00Z', { head_branch: 'claude/some-branch' });
    const fromFork = artifact(103, '2026-12-01T03:00:00Z', { head_repository_id: 2002 });
    const expired = artifact(104, '2026-12-01T04:00:00Z', {}, true);
    // Newer records from a branch, from another repository's head and an expired one do not displace the main record.
    assert.equal(select([expired, fromFork, onBranch, onMain]), '101');
    assert.equal(select([onMain, artifact(105, '2026-12-01T05:00:00Z', {})]), '105', 'the newest main record');
    assert.equal(select([onBranch, fromFork, expired]), '', 'no record of a main run: no halt');
    assert.equal(select([]), '');
  });

test('a migration whose SQL fails leaves the halt record as whimwren-migrate-halt for the next plan', () => {
  const apply = releaseSteps.find((s) => s.name === 'Apply the named migrations');
  assert.match(apply.text, /migrate-halt\.json/);
  assert.match(apply.text, /whimwren\.migrate-halt\.v1/);
  // The halt goes by two positive marks (addendum §1.2): the file's own SQL failed, or the door did not answer after
  // it ran. No list of the errors that are not the file's: an error nobody listed must not halt.
  assert.match(apply.text, /\n +if \[ "\$status" = 1 \] && grep -Eq 'ERROR: \+\(migration_sql_failed\|release_door_probe_failed\)' "\$err"; then\r?\n/);
  assert.doesNotMatch(apply.text, /account_not_available|release_door_input_invalid|permission denied for function release_door_v1/);
  // A transient server condition while the file runs is not the file's fault: it passes without the mark.
  // A failing ASSERT is not among `others` and is the file's failure: the handler names it. A deferred constraint is
  // checked inside the handled block, not at commit (PLAN-migrate-assert-halt-20261201 §2.1).
  assert.match(apply.text, /\n +execute s;\r?\n +set constraints all immediate;\r?\n +exception when others or assert_failure then\r?\n +if sqlstate like '40%' or sqlstate like '53%' or sqlstate like '57%' or sqlstate like '08%' or sqlstate = '55P03' then raise; end if;\r?\n +raise exception 'migration_sql_failed: %', sqlerrm using errcode = sqlstate;\r?\n/);
  // The probe after the file: an ASSERT inside the door carries the probe's mark as any other error does.
  assert.match(apply.text, /\n +exception when others or assert_failure then\r?\n +if sqlerrm = 'release_door_probe_failed' then raise; end if;\r?\n +raise exception 'release_door_probe_failed: %', sqlerrm using errcode = sqlstate;\r?\n/);
  assert.doesNotMatch(apply.text, /exception when others then/);
  // A missing grant is the door's own answer at the start of the line, never the same words raised by a file.
  assert.match(apply.text, /\n +if \[ "\$first" = yes \] && grep -Eq 'ERROR: \+release_grant_not_consumed' "\$err"; then\r?\n/);
  const upload =releaseSteps.find((s) => s.name === 'Record the migration halt');
  assert.ok(upload, 'the halt upload step');
  assert.equal(upload.condition, "always() && inputs.mode == 'migrate' && steps.apply_migrations.outcome == 'failure'");
  assert.match(upload.text, /\n {10}name: whimwren-migrate-halt\r?\n/);
  assert.match(upload.text, /\n {10}path: apps\/whimwren-cloud\/\.sites-runtime\/release-evidence\/migrate-halt\.json\r?\n/);
  assert.match(upload.text, /\n {10}if-no-files-found: ignore\r?\n/);
  const failed = simulateRelease({ mode: 'migrate', migrations: MIGRATION }, 'Apply the named migrations');
  assert.equal(failed.conclusion, 'failure');
  assert.ok(failed.ran.includes('Record the migration halt'));
  for (const mode of RELEASE_MODES) {
    const ok = simulateRelease({ mode, ...(mode === 'migrate' ? { migrations: MIGRATION } : {}) });
    assert.ok(!ok.ran.includes('Record the migration halt'), mode);
  }
});

// A call passes only the declared inputs; any other inputs.<name> reads as the empty string (GitHub expressions:
// dereferencing a missing property yields ''). The mode check, which reads them all, must accept that for migrate.
test('a migrate call passes the exclusive-mode check with every input a call does not declare read as empty', () => {
  const validate = releaseSteps.find((s) => s.name === 'Validate exclusive release mode');
  const declared = parseWorkflow(productionWorkflow).on.workflow_call.inputs;
  const inputs = { mode: 'migrate', migrations: MIGRATION, fleet_release_run: '' };
  const env = {};
  for (const [, key, name] of validate.text.matchAll(/\n {10}([A-Z_0-9]+): \$\{\{ inputs\.(\w+) \}\}/g)) {
    env[key] = Object.hasOwn(declared, name) ? inputs[name] : '';
  }
  assert.equal(env.ROLLBACK_DRILL, '', 'rollback_drill is not declared for a call');
  const script = validate.text.slice(validate.text.indexOf('run: |\n') + 'run: |\n'.length)
    .split('\n').map((line) => line.replace(/^ {10}/, '')).join('\n');
  const result = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { PATH: process.env.PATH, RELEASE_MODE: 'migrate', ...env } });
  assert.equal(result.status, 0, result.stderr);
  // The drill step stays off with an empty rollback_drill.
  const drill = releaseSteps.find((s) => /inputs\.rollback_drill/.test(s.condition ?? ''));
  assert.equal(evaluateCondition(drill.condition, { inputs: { ...inputs, rollback_drill: '' }, failed: false, outcomes: {} }), false);
});

// Task 73ec65dd: 生产 deploy 停在 “Verify database prerequisites and record projection state”，门只报
// source_worktree_dirty 不说是哪条路径（运行 47549273198、47549821257）。判定条件不变，错误信息要带出全部路径。
test('pre-deploy 的脏树判定把全部未跟踪路径带进错误信息', async (t) => {
  const { requireCleanWorktree } = await import('../scripts/production-release-gate.mjs');
  const temp = await mkdtemp(path.join(os.tmpdir(), 'worktree-dirty-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const git = (...args) => {
    const run = spawnSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd: temp, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim();
  };
  git('init', '-b', 'main');
  await writeFile(path.join(temp, 'tracked.txt'), 'x\n');
  // 应用目录里已跟踪的文件：git 才不会把整个未跟踪目录折叠成 apps/，路径才和生产上一样完整。
  await mkdir(path.join(temp, 'apps/whimwren-cloud'), { recursive: true });
  await writeFile(path.join(temp, 'apps/whimwren-cloud/tracked.mjs'), 'x\n');
  git('add', 'tracked.txt', 'apps/whimwren-cloud/tracked.mjs');
  git('commit', '-qm', 'fixture');
  assert.equal(requireCleanWorktree(temp), null, '干净检出放行');
  // 一个未跟踪目录（生产上撞到的构建缓存）和一个未跟踪文件：两条都要列，一条都不截断。
  await mkdir(path.join(temp, 'apps/whimwren-cloud/.vinext/cache'), { recursive: true });
  await writeFile(path.join(temp, 'apps/whimwren-cloud/.vinext/cache/probe'), 'cache\n');
  await writeFile(path.join(temp, 'stray.txt'), 'x\n');
  let failure = null;
  try {
    requireCleanWorktree(temp);
  } catch (error) {
    failure = error;
  }
  assert.ok(failure, '脏树要报错');
  assert.match(failure.message, /^source_worktree_dirty: /);
  for (const name of ['apps/whimwren-cloud/.vinext/', 'stray.txt']) {
    assert.ok(failure.message.includes(name), `${name} 未出现在 ${failure.message}`);
  }
});

// 生产构建（scripts/build-verified.sh）在应用目录里写 .vinext/ 缓存；它必须是忽略的，否则 pre-deploy 的脏树判定必红。
test('应用 .gitignore 忽略 vinext 构建缓存', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const result = spawnSync('git', ['check-ignore', 'apps/whimwren-cloud/.vinext/cache/probe'],
    { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, `apps/whimwren-cloud/.vinext/cache/probe 未被忽略：${result.stdout}${result.stderr}`);
});

// 门的 stderr 最后一行就是 reason。审查（任务 73ec65dd 返修）指出：按“错误名形状”过滤消息的正则不含空格，
// `source_worktree_dirty: 路径, 路径` 会被整条换成 production_release_blocked:unexpected_error —— 带出路径的
// 目标在生产上就落空了。判定改成“单行即放行”，抽成导出函数，这条用例走在 main() 用的同一个函数上。
test('门的 reason 生成原样放行带路径的单行消息，只把多行消息降级', async () => {
  const { failureReason } = await import('../scripts/production-release-gate.mjs');
  const dirty = 'source_worktree_dirty: apps/whimwren-cloud/.vinext/, stray.txt';
  assert.equal(failureReason(new Error(dirty)), dirty, '单行消息要原样放行，不被降级');
  const quoted = 'source_worktree_dirty: apps/whimwren-cloud/.vinext/, "有 空格 的 目录/x.txt"';
  assert.equal(failureReason(new Error(quoted)), quoted, '引号与空格同样原样放行');
  assert.equal(failureReason(new Error('找不到路径\n第二行')), 'production_release_blocked:unexpected_error',
    '多行消息仍降级成一行');
  assert.equal(failureReason(new Error('找不到路径\r第二行')), 'production_release_blocked:unexpected_error');
  assert.equal(failureReason(Object.assign(new Error('x'), { code: 'ENOENT' })),
    'production_release_blocked:ENOENT', '带 code 的错误仍按 code 报');
  assert.equal(failureReason('不是 Error'), 'production_release_blocked:unexpected_error');
});

// ---- Task 6794b63f (PLAN-6794b63f-runner-loss-rollback-20261211 §2.2, §3.1): a rollback and a halt that do not need the
// release job to stay alive. A force-cancel or a lost runner runs no always() step and leaves the job's outputs empty,
// so neither the hand-off nor the rollback job can act; the record leaves the runner before the grant, and the recovery
// workflow (and the next release, before its own record) restore production from it.
const RECOVER_WORKFLOW = new URL('../../../.github/workflows/whimwren-cloud-release-recover.yml', import.meta.url);
const UPLOAD_RECORD_STEP = 'Upload the recorded Worker versions';
const RECOVER_STEP = 'Recover production from an unfinished earlier release';
const CONSUME_STEP = 'Consume the Owner Grant for this commit';
const RECORD_ARTIFACT = 'whimwren-cloud-worker-versions';
const UPLOAD_ARTIFACT = 'actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02';
const parsedReleaseStep = (name) => parseWorkflow(productionWorkflow).jobs.release.steps.find((step) => step.name === name);

test('6794b63f T1: the record leaves the runner under one fixed artifact name before the grant and every deploy', () => {
  const upload = parsedReleaseStep(UPLOAD_RECORD_STEP);
  assert.ok(upload, 'no step uploads worker-versions.json before the grant; the only upload is the always() evidence at the end');
  assert.equal(upload.uses, UPLOAD_ARTIFACT, 'the same locked upload-artifact v4.6.2');
  assert.deepEqual(upload.with, { name: RECORD_ARTIFACT, path: 'apps/whimwren-cloud/.sites-runtime/release-evidence/worker-versions.json',
    overwrite: true, 'if-no-files-found': 'error', 'retention-days': 30 },
    'fixed name, overwrite on a re-run; no file is an error (the default only warns), so no record off the runner, no deploy');
  assert.equal(upload['continue-on-error'], undefined);
  assert.ok(Number.isInteger(upload['timeout-minutes']) && upload['timeout-minutes'] > 0);
  for (const mode of ['deploy', 'release']) {
    const run = simulateRelease({ mode });
    const at = (name) => run.ran.indexOf(name);
    assert.ok(at(RECORD_STEP) >= 0 && at(RECORD_STEP) < at(UPLOAD_RECORD_STEP), mode);
    assert.ok(at(UPLOAD_RECORD_STEP) < at(CONSUME_STEP) && at(CONSUME_STEP) < at(DEPLOY_STEPS[0]), mode);
    // No record off the runner, no change to any Worker: a failed upload uses no grant and deploys nothing.
    const failed = simulateRelease({ mode }, UPLOAD_RECORD_STEP);
    assert.equal(failed.conclusion, 'failure');
    assert.deepEqual(grantSteps(failed), [], mode);
    assert.ok(!failed.ran.some((name) => /^Deploy |^Ensure Storage/.test(name)), mode);
    assert.ok(!failed.rolledBack, mode);
  }
  for (const mode of ['preflight', 'backup', 'source-capture']) assert.ok(!simulateRelease({ mode }).ran.includes(UPLOAD_RECORD_STEP), mode);
});

// The recovery workflow's job conditions, evaluated for a completed run of one of the two release entries.
const recoverWorkflow = async () => parseWorkflow(await readFile(RECOVER_WORKFLOW, 'utf8'));
const completedRun = (conclusion, extra = {}) => ({ 'event.workflow_run.conclusion': conclusion, 'event.workflow_run.head_branch': 'main',
  'event.workflow_run.head_repository.full_name': 'o/r', 'event.workflow_run.repository.full_name': 'o/r', repository: 'o/r', ...extra });
const decideRuns = (workflow, github) => evaluateCondition(expressionOf(workflow.jobs.decide.if), { inputs: {}, failed: false, outcomes: {}, github });

test('6794b63f T2: the recovery workflow follows every unsuccessful release run, under the release lock, from the record', async () => {
  const text = await readFile(RECOVER_WORKFLOW, 'utf8');
  const workflow = parseWorkflow(text);
  const caller = parseWorkflow(await readFile(MIGRATE_ON_MAIN, 'utf8'));
  // Both entries: a release called by whimwren-migrate-on-main is a run of that workflow.
  assert.deepEqual(workflow.on, { workflow_run: { workflows: [parseWorkflow(productionWorkflow).name, caller.name], types: ['completed'] } });
  assert.deepEqual([parseWorkflow(productionWorkflow).name, caller.name], ['whimwren-cloud-production-release', 'whimwren-migrate-on-main']);
  assert.deepEqual(workflow.permissions, {});
  assert.equal(workflow.concurrency, undefined, 'only the recover job takes the release lock');
  assert.deepEqual(Object.keys(workflow.jobs), ['decide', 'recover', 'halt']);
  assert.doesNotMatch(text, /needs\.release\.outputs/, 'nothing from the release job\'s outputs: they are empty after a force-cancel');
  for (const [id, job] of Object.entries(workflow.jobs)) {
    assert.equal(job['runs-on'], 'ubuntu-24.04', id);
    assert.ok(Number.isInteger(job['timeout-minutes']), id);
    // The triggering run's values reach a script through env, never through the script's text.
    for (const step of job.steps) assert.doesNotMatch(String(step.run ?? ''), /\$\{\{/, `${id}: ${step.name ?? step.uses}`);
  }

  // decide: outside the lock, no environment, no secret; it reads the triggering run's jobs and says whether it is settled.
  const decide = workflow.jobs.decide;
  assert.equal(decide.environment, undefined);
  assert.deepEqual(decide.permissions, { contents: 'read', actions: 'read' });
  assert.equal(decide.concurrency, undefined);
  assert.doesNotMatch(JSON.stringify(decide), /secrets\./);
  assert.deepEqual(decide.outputs, { needed: '${{ steps.decide.outputs.needed }}' });
  const decideStep = decide.steps.find((step) => step.id === 'decide');
  assert.equal(decideStep.run, 'node scripts/release-worker-versions.mjs decide');
  assert.deepEqual(decideStep.env, { GH_TOKEN: '${{ github.token }}', SOURCE_RUN_ID: '${{ github.event.workflow_run.id }}',
    SOURCE_RUN_ATTEMPT: '${{ github.event.workflow_run.run_attempt }}' });
  for (const conclusion of ['failure', 'cancelled', 'timed_out', 'startup_failure']) assert.equal(decideRuns(workflow, completedRun(conclusion)), true, conclusion);
  assert.equal(decideRuns(workflow, completedRun('success')), false, 'a successful run is settled');
  assert.equal(decideRuns(workflow, completedRun('failure', { 'event.workflow_run.head_branch': 'feature' })), false, 'not main');
  assert.equal(decideRuns(workflow, completedRun('failure', { 'event.workflow_run.head_repository.full_name': 'fork/r' })), false, 'a fork');

  // recover: the release lock, the release environment, the deploy token in its one step, and the evidence kept.
  const recover = workflow.jobs.recover;
  assert.equal(recover.needs, 'decide');
  assert.equal(expressionOf(recover.if), "needs.decide.outputs.needed == 'true' && github.ref == 'refs/heads/main'");
  assert.deepEqual(recover.concurrency, { group: 'whimwren-cloud-production-release', 'cancel-in-progress': false });
  assert.equal(recover.environment, 'whimwren-release');
  assert.deepEqual(recover.permissions, { contents: 'read', actions: 'read' });
  const step = recover.steps.find((s) => /release-worker-versions\.mjs recover\b/.test(s.run ?? ''));
  assert.ok(step, 'a step runs release-worker-versions.mjs recover');
  // f6100558: node is the binary captured before the install, and NODE_OPTIONS is cleared, as in the release workflow.
  assert.equal(step.run, '"$WHIMWREN_NODE_BIN" scripts/release-worker-versions.mjs recover --out .sites-runtime/release-evidence/worker-recover.json');
  assert.deepEqual(step.env, { BASH_ENV: '', WHIMWREN_NODE_BIN: '${{ steps.capture-node.outputs.path }}', NODE_OPTIONS: '', GH_TOKEN: '${{ github.token }}',
    CLOUDFLARE_API_TOKEN: '${{ secrets.WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2 }}', CLOUDFLARE_ACCOUNT_ID: '${{ vars.WHIMWREN_CLOUDFLARE_ACCOUNT_ID }}' });
  assert.deepEqual(recover.steps.filter((s) => /secrets\./.test(JSON.stringify(s))).map((s) => s.name), [step.name]);
  const workers = await import('../scripts/release-worker-versions.mjs');
  const live = await import('../scripts/currentness-live-build.mjs');
  assert.ok(step['timeout-minutes'] * 60_000 >= workers.rollbackWorstCaseMs(live.PROPAGATION_WINDOW_MS ?? 120_000));
  const total = recover.steps.reduce((sum, s) => sum + s['timeout-minutes'], 0);
  assert.ok(Number.isInteger(total) && recover['timeout-minutes'] >= total + 5, String(total));
  const evidence = recover.steps.at(-1);
  assert.equal(evidence.if, '${{ always() }}');
  assert.equal(evidence.uses, UPLOAD_ARTIFACT);
  const install = recover.steps.findIndex((s) => /ci-deps\.mjs install apps\/whimwren-cloud/.test(s.run ?? ''));
  assert.ok(install >= 0 && install < recover.steps.indexOf(step), 'wrangler is installed before the recovery');
  // A workflow_run runs on the default branch: github.ref is main there.
  const runsAfter = (needed, ref = MAIN) => evaluateCondition(expressionOf(recover.if), { inputs: {}, failed: false, outcomes: {},
    github: { ref }, needs: { decide: { result: 'success', outputs: { needed } } } });
  assert.equal(runsAfter('true'), true);
  assert.equal(runsAfter('false'), false);
  assert.equal(runsAfter('true', 'refs/heads/other'), false);

  // halt: when the recovery did not restore, or decide could not read the run (REVIEW-6794b63f §2: production may be
  // left half deployed, and no later release need come), the automatic release stops (release-halt.mjs halt).
  const halt = workflow.jobs.halt;
  assert.deepEqual(halt.needs, ['decide', 'recover']);
  assert.equal(expressionOf(halt.if), "failure() && (needs.decide.result == 'failure' || needs.recover.result == 'failure')");
  const haltRuns = (decideResult, recoverResult) => evaluateCondition(expressionOf(halt.if), { inputs: {}, github: {}, outcomes: {},
    failed: decideResult === 'failure' || recoverResult === 'failure', needs: { decide: { result: decideResult, outputs: {} },
      recover: { result: recoverResult, outputs: {} } } });
  assert.equal(haltRuns('failure', 'skipped'), true, 'decide failed: recover is skipped, and the halt must still run');
  assert.equal(haltRuns('success', 'failure'), true, 'the recovery did not restore');
  assert.equal(haltRuns('success', 'success'), false);
  assert.equal(haltRuns('success', 'skipped'), false, 'nothing to recover');
  assert.equal(haltRuns('cancelled', 'skipped'), false);
  assert.equal(haltRuns('success', 'cancelled'), false);
  assert.equal(halt.environment, undefined);
  assert.deepEqual(halt.permissions, { contents: 'read', actions: 'write', issues: 'write' });
  assert.doesNotMatch(JSON.stringify(halt), /secrets\./);
  const haltStep = halt.steps.find((s) => /release-halt\.mjs halt/.test(s.run ?? ''));
  assert.equal(haltStep.run, 'node scripts/release-halt.mjs halt');
  assert.equal(haltStep.env.HALT_REASON, 'recovery_failed');
  assert.equal(haltStep.env.SOURCE_RUN_ID, '${{ github.event.workflow_run.id }}');
  for (const [id, job] of Object.entries(workflow.jobs)) {
    if (id !== 'halt') assert.doesNotMatch(JSON.stringify(job.permissions), /write/, id);
  }
});

// T3: a force-cancel or a lost runner at any step from the first deploy on: no always() step runs, the outputs are
// empty, the rollback job's if is false. The run still ends unsuccessful, so the recovery workflow follows it, and its
// decide (release-worker-versions.mjs decide, from the jobs API alone) says the run must be recovered.
test('6794b63f T3: a force-cancel or a lost runner from the first deploy on is recovered outside the run', async () => {
  const workflow = await recoverWorkflow();
  const workers = await import('../scripts/release-worker-versions.mjs');
  assert.equal(typeof workers.needsRecovery, 'function', 'release-worker-versions.mjs exports no needsRecovery');
  for (const mode of ['deploy', 'release']) {
    for (const [killedAs, stepKilledAs] of [['cancelled', 'cancelled'], ['cancelled', null], ['failure', null]]) {
      for (const killAt of [...DEPLOY_STEPS, ...VERIFY_STEPS]) {
        const what = `${mode}: ${killedAs} at ${killAt}`;
        const run = simulateRelease({ mode }, null, undefined, { killAt, killedAs, stepKilledAs });
        assert.equal(run.conclusion, killedAs, what);
        assert.deepEqual(run.outputs, {}, what);
        assert.ok(!run.ran.includes(HANDOFF_STEP) && !run.rolledBack, `${what}: the run itself rolls back`);
        assert.equal(decideRuns(workflow, completedRun(killedAs)), true, `${what}: the recovery workflow does not follow it`);
        assert.equal(workers.needsRecovery(run.apiJobs), true, `${what}: decide calls it settled`);
      }
      // Before the first deploy production is unchanged: nothing to recover.
      for (const killAt of [CONSUME_STEP, QUEUE_STEP, BUCKET_STEP, RECORD_STEP, UPLOAD_RECORD_STEP]) {
        const run = simulateRelease({ mode }, null, undefined, { killAt, killedAs, stepKilledAs });
        assert.equal(workers.needsRecovery(run.apiJobs), false, `${mode}: ${killedAs} at ${killAt}`);
      }
    }
    // The paths the run settles itself: success, G6's own verdict, a rollback the rollback job finished.
    assert.equal(workers.needsRecovery(simulateRelease({ mode }).apiJobs), false, `${mode}: success`);
    assert.equal(workers.needsRecovery(simulateRelease({ mode }, G6_STEP).apiJobs), false, `${mode}: G6 failed`);
    const failed = simulateRelease({ mode }, DEPLOY_STEPS[1]);
    assert.ok(failed.rolledBack);
    assert.equal(workers.needsRecovery([...failed.apiJobs, { name: 'rollback', conclusion: 'success',
      steps: [{ name: ROLLBACK_STEP, conclusion: 'success' }] }]), false, `${mode}: rolled back by the rollback job`);
    assert.equal(workers.needsRecovery([...failed.apiJobs, { name: 'rollback', conclusion: 'failure',
      steps: [{ name: ROLLBACK_STEP, conclusion: 'failure' }] }]), true, `${mode}: the rollback job did not restore`);
    assert.equal(workers.needsRecovery(failed.apiJobs), true, `${mode}: the rollback job never ran`);
  }
  // The same, called by whimwren-migrate-on-main: the jobs API names the called jobs "release / <id>".
  const called = simulateRelease({ mode: 'release' }, null, undefined, { killAt: DEPLOY_STEPS[0] }).apiJobs
    .map((job) => ({ ...job, name: `release / ${job.name}` }));
  assert.equal(workers.needsRecovery(called), true);
  assert.equal(workers.needsRecovery(called.map((job) => ({ ...job, name: 'migrate / release' }))), false, 'a migration is no release');
});

// f6100558: the recovery workflow's token step runs after the same dependency install as the release workflow's, so
// the b9f75f0e rule holds there too: every step after the install that carries a secret clears NODE_OPTIONS and
// BASH_ENV, spawns node only as "$WHIMWREN_NODE_BIN" taken from the id'd capture step that runs once before the install
// (a step output; a GITHUB_ENV variable a dependency could rewrite), and never resolves a program through npx.
test('f6100558: the recovery workflow isolates NODE_OPTIONS and pins node for its secret step', async () => {
  const workflow = await recoverWorkflow();
  const installed = (step) => typeof step.run === 'string' && /\bnpm ci\b|\bci-deps\.mjs install\b/.test(step.run);
  let secretSteps = 0;
  for (const [id, job] of Object.entries(workflow.jobs)) {
    const steps = job.steps ?? [];
    const first = steps.findIndex(installed);
    if (first < 0) continue;
    const captures = steps.filter((step) => step.id && /command -v node/.test(step.run ?? ''));
    assert.equal(captures.length, 1, `${id} must capture node exactly once`);
    assert.equal(captures[0].run.trimEnd(), `printf 'path=%s\\n' "$(command -v node)" >> "$GITHUB_OUTPUT"`);
    assert.equal(captures[0]['timeout-minutes'], 1);
    assert.ok(steps.indexOf(captures[0]) < first, `${id}: the capture runs before the dependency install`);
    for (const step of steps.slice(first + 1).filter((s) => /secrets\./.test(JSON.stringify([s.env, s.run, s.with])))) {
      const where = `${id}: ${step.name}`;
      secretSteps += 1;
      assert.equal(step.env?.NODE_OPTIONS, '', `${where} must clear NODE_OPTIONS`);
      assert.equal(step.env?.BASH_ENV, '', `${where} must clear BASH_ENV`);
      assert.doesNotMatch(step.run, /\bnpx\b/, `${where} must not resolve a program through npx`);
      assert.doesNotMatch(step.run, /(^|\n|\s)node\s/, `${where} must not spawn a PATH-resolved node`);
      assert.ok(step.run.includes('"$WHIMWREN_NODE_BIN"'), `${where} must spawn node through "$WHIMWREN_NODE_BIN"`);
      assert.equal(step.env?.WHIMWREN_NODE_BIN, `\${{ steps.${captures[0].id}.outputs.path }}`, `${where} must take WHIMWREN_NODE_BIN from the capture step`);
    }
  }
  assert.equal(secretSteps, 1, 'the recovery workflow has exactly one secret step after an install');
});

// T6: the next release first restores what an unfinished earlier one left, before it records its own baseline; it reads
// the Actions API, so the release job asks for actions: read, and each call grants it.
test('6794b63f T6: deploy and release recover before the record, and the release job reads the Actions API', async () => {
  const step = parsedReleaseStep(RECOVER_STEP);
  assert.ok(step, 'the release job has no recover step');
  assert.equal(step.if, "${{ inputs.mode == 'deploy' || inputs.mode == 'release' }}");
  // b9f75f0e: node is the binary captured before the install, not a PATH-resolved one.
  assert.equal(step.run, '"$WHIMWREN_NODE_BIN" scripts/release-worker-versions.mjs recover --out .sites-runtime/release-evidence/worker-recover.json');
  assert.deepEqual(step.env, { BASH_ENV: '', WHIMWREN_NODE_BIN: '${{ steps.capture-node.outputs.path }}', NODE_OPTIONS: '',
    GH_TOKEN: '${{ github.token }}', CLOUDFLARE_API_TOKEN: '${{ secrets.WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2 }}',
    CLOUDFLARE_ACCOUNT_ID: '${{ vars.WHIMWREN_CLOUDFLARE_ACCOUNT_ID }}' });
  const workers = await import('../scripts/release-worker-versions.mjs');
  const live = await import('../scripts/currentness-live-build.mjs');
  assert.ok(step['timeout-minutes'] * 60_000 >= workers.rollbackWorstCaseMs(live.PROPAGATION_WINDOW_MS ?? 120_000));
  for (const mode of ['deploy', 'release']) {
    const run = simulateRelease({ mode });
    assert.ok(run.ran.indexOf(RECOVER_STEP) >= 0 && run.ran.indexOf(RECOVER_STEP) < run.ran.indexOf(RECORD_STEP), mode);
    const failed = simulateRelease({ mode }, RECOVER_STEP);
    assert.equal(failed.conclusion, 'failure');
    assert.deepEqual(grantSteps(failed), [], mode);
    assert.ok(!failed.ran.includes(RECORD_STEP) && !failed.ran.includes(UPLOAD_RECORD_STEP) && !failed.rolledBack, mode);
  }
  const jobs = parseWorkflow(productionWorkflow).jobs;
  assert.deepEqual(jobs.release.permissions, { contents: 'read', checks: 'read', 'pull-requests': 'read', actions: 'read' });
  const caller = parseWorkflow(await readFile(MIGRATE_ON_MAIN, 'utf8')).jobs;
  for (const id of ['migrate', 'release']) {
    assert.deepEqual(caller[id].permissions, { contents: 'read', checks: 'read', 'pull-requests': 'read', actions: 'read' }, id);
  }
});
