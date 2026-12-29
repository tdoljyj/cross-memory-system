// Pure parts of the production-schema drift check (Task 2a5fdb66). The
// replay itself (two embedded PostgreSQL clusters) runs as the
// migration-verify CI check: `node scripts/production-schema-drift.mjs check`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { productionChain, catalogSqlPath, readSnapshot, SNAPSHOT_CONTRACT } from '../scripts/production-schema-chain.mjs';
import {
  SCHEMA_STATEMENT, buildSnapshot, compareFingerprints, deviationMatcher, diffIsEmpty, pendingReferenceFindings, prepareReplay, relationAliases,
  printSummary, readBaseMigrations, repositoryOnlyObjects, runCheck, serializeSnapshot,
} from '../scripts/production-schema-drift.mjs';
import { md5 } from '../scripts/migration-ledger.mjs';
import { pendingBreakingFindings, stripSql } from '../scripts/release-migration-compat.mjs';
import { readbackSql, releaseRequirements, renamed } from '../../../work/independent-ci-resident-v1/rollout/fleet/release-migrations.mjs';

// Release-list coverage (task 0daac5e7): which unregistered migrations touch what the fleet release reads.
const migrationFile = /^(\d{14})_(.+)\.sql$/;
const sqlIdentifier = String.raw`(?:"[\w$]+"|[\w$]+)`;
const sqlObject = String.raw`(${sqlIdentifier}(?:\s*\.\s*${sqlIdentifier})?)`;
const ddlRule = new RegExp(String.raw`\b(?:create\s+(?:or\s+replace\s+)?(?:unlogged\s+)?|(?:alter|drop)\s+|(?:grant|revoke)\b[^;]*?\bon\s+)(?:function|procedure|table)\s+(?:if\s+(?:not\s+)?exists\s+)?(?:only\s+)?${sqlObject}`, 'g');
// A patch names the object it rewrites as the first argument, a signature literal: pg_get_functiondef('x(', fleet_patch_v1('x(
// and every pg_temp.<name>_patch('x(. The patches sit in DO blocks and dollar quotes, which stripSql omits.
const patchRule = new RegExp(String.raw`\(\s*'${sqlObject}\s*\(`, 'gi');
const withoutComments = sql => sql.replace(/--[^\r\n]*|\/\*[\s\S]*?\*\//g, ' ');
// What a registered migration needs from an earlier one: the anchor text its patches replace, the objects it uses.
const anchorRule = /(?:pg_temp\s*\.\s*\w+|\bfleet_patch_v1)\s*\(\s*'[^']*'\s*,\s*\$(\w*)\$([\s\S]*?)\$\1\$/gi;
const createRule = /\bcreate\s+(?:or\s+replace\s+)?(?:unique\s+)?(?:unlogged\s+)?(?:table|function|procedure|view|type|index)\s+(?:if\s+not\s+exists\s+)?(\w+\.\w+)/gi;
const probeRule = /\$probe\$([\s\S]*?)\$probe\$/g;
const declaredFile = /^\d{14}_[a-z0-9_]+\.sql$/;

// Every migration after the list's first entry that is not registered either touches nothing the release reads (rules name,
// ddl, patch), is declared not required with a reason, or fails. A registered entry that needs it (rules anchor, object,
// probe) fails it even when declared: only registering it helps. All findings are reported at once.
function releaseCoverage({ plan, migrations, exempt }) {
  const registered = new Set(plan.map(row => row.file));
  const first = plan[0].version;
  const interfaces = readbackSql(plan).split("'interfaces', jsonb_build_object(")[1];
  const covered = new Set(Array.from(interfaces.matchAll(/\bto_reg(?:procedure|class)\('([\w.]+)(?:\([^']*\))?'\)/g),
    ([, name]) => name));
  const unqualified = new Set(Array.from(covered, name => name.split('.').at(-1)));
  // The probes name whimwren_private only (B7); a migration written before the rename names the same object clued_private,
  // so a name is compared in its renamed form (release-migrations.mjs renamed, the expand migration's rewrite).
  const coveredName = name => {
    const normalized = renamed(name.replace(/[\s"]/g, '').toLowerCase());
    return (normalized.includes('.') ? covered.has(normalized) : unqualified.has(normalized)) ? normalized : null;
  };
  const files = [...migrations.keys()].filter(file => migrationFile.test(file)).sort();
  const versionOf = file => file.slice(0, 14);
  const candidates = files.filter(file => versionOf(file) > first && !registered.has(file));
  const text = file => migrations.get(file);
  const renamedTexts = new Map();
  const renamedText = file => renamedTexts.get(file) ?? renamedTexts.set(file, renamed(text(file))).get(file);
  const created = file => new Set(Array.from(withoutComments(text(file)).matchAll(createRule), ([, name]) => name.toLowerCase())
    .filter(name => !name.startsWith('pg_temp.')));
  const uses = (sql, name) => new RegExp(String.raw`(?<![\w$.])${name.replace('.', String.raw`\s*\.\s*`)}(?![\w$])`, 'i').test(sql);

  const findings = new Map(candidates.map(file => [file, { exemptable: new Map(), needed: new Map() }]));
  const hit = (file, kind, rule, object) => findings.get(file)[kind].set(`${rule} ${object}`, { rule, object });

  for (const file of candidates) {
    const name = migrationFile.exec(file)[2];
    if (name.includes('fleet_')) hit(file, 'exemptable', 'name', name);
    for (const [rule, found] of [['ddl', stripSql(text(file)).matchAll(ddlRule)], ['patch', withoutComments(text(file)).matchAll(patchRule)]]) {
      for (const [, object] of found) {
        const normalized = coveredName(object);
        if (normalized) hit(file, 'exemptable', rule, normalized);
      }
    }
  }

  const baseline = files.filter(file => versionOf(file) < first);
  const baselineText = baseline.map(text).join('\n');
  const baselineCreated = new Set(baseline.flatMap(file => [...created(file)]));
  const ordered = [...plan].sort((a, b) => a.version.localeCompare(b.version));
  ordered.forEach((row, index) => {
    const sql = text(row.file);
    const earlierRegistered = ordered.slice(0, index).map(entry => text(entry.file)).join('\n');
    const registeredCreated = new Set(ordered.slice(0, index + 1).flatMap(entry => [...created(entry.file)]));
    const earlier = candidates.filter(file => versionOf(file) < row.version);
    for (const [, , anchor] of sql.matchAll(anchorRule)) {
      if (!anchor || baselineText.includes(anchor) || earlierRegistered.includes(anchor)) continue;
      for (const file of earlier) if (text(file).includes(anchor)) hit(file, 'needed', 'anchor', row.file);
    }
    const body = withoutComments(sql);
    for (const file of earlier) {
      for (const object of created(file)) {
        if (!baselineCreated.has(object) && !registeredCreated.has(object) && uses(body, object)) hit(file, 'needed', 'object', object);
      }
    }
    for (const [, probe] of readbackSql([row]).matchAll(probeRule)) {
      const origin = files.find(file => text(file).includes(probe) || renamedText(file).includes(probe));
      if (findings.has(origin)) hit(origin, 'needed', 'probe', row.probe);
    }
  });

  const invalid = [], declared = new Set();
  if (!Array.isArray(exempt)) invalid.push('声明文件不是数组');
  let previous = null;
  for (const entry of Array.isArray(exempt) ? exempt : []) {
    const file = entry?.file;
    const problems = [];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).sort().join() !== 'file,reason') problems.push('只能有 file、reason 两个键');
    if (typeof file !== 'string' || !declaredFile.test(file)) problems.push('文件名不符');
    else if (!migrations.has(file)) problems.push('迁移目录里没有这个文件');
    else if (registered.has(file)) problems.push('已登记');
    else if (versionOf(file) <= first) problems.push('不晚于首项');
    if (typeof file === 'string' && declared.has(file)) problems.push('重复');
    if (typeof file === 'string' && previous !== null && file <= previous && !declared.has(file)) problems.push('未按文件名升序');
    if (typeof entry?.reason !== 'string' || !entry.reason.trim()) problems.push('理由为空');
    if (typeof file === 'string') previous = file;
    if (problems.length) invalid.push(`${typeof file === 'string' ? file : JSON.stringify(entry)}：${problems.join('、')}`);
    else declared.add(file);
  }

  const missing = [], stale = [];
  for (const [file, { exemptable, needed }] of findings) {
    if (declared.has(file) && !exemptable.size) stale.push(file);
    const hits = [...(declared.has(file) ? [] : exemptable.values()), ...needed.values()];
    if (hits.length) missing.push({ file, hits });
  }
  return { missing, stale, invalid };
}

const repositoryRoot = new URL('../../../', import.meta.url);
const realPlan = () => releaseRequirements('a'.repeat(40), file => readFileSync(new URL(file, repositoryRoot)));
const migrationsDir = new URL('../supabase/migrations/', import.meta.url);
const notRequiredPath = new URL('work/independent-ci-resident-v1/rollout/fleet/release-migrations-not-required.json', repositoryRoot);
// 缺项时的出路，红的那一条直接给全（任务 6f6ed4c3）。
const MISSING_HINT = '登记进 work/independent-ci-resident-v1/rollout/fleet/release-migrations.json 并配探针，或在 work/independent-ci-resident-v1/rollout/fleet/release-migrations-not-required.json 写明不需要发布的理由；新加匿名 RPC 另见 worker-gateway-caller-fixture.mjs 的 ANON_GRANT_HINT';
const coverageReport = ({ missing, stale, invalid }) => [
  ...missing.map(({ file, hits }) => `未登记：${file}：${hits.map(({ rule, object }) => `${rule} ${object}`).join('；')}（${MISSING_HINT}）`),
  ...stale.map(file => `声明过时：${file}`), ...invalid.map(text => `声明无效：${text}`)].join('\n');
// A synthetic catalogue: the registered files as they are, plus the given files.
const syntheticMigrations = (plan, extra = {}) => new Map([
  ...plan.map(row => [row.file, readFileSync(new URL(row.file, migrationsDir), 'utf8')]), ...Object.entries(extra)]);
const versionAfter = (version, step = 1) => String(BigInt(version) + BigInt(step));

test('舰队发布清单覆盖首项之后的全部未登记迁移', () => {
  const plan = realPlan();
  const migrations = new Map(readdirSync(migrationsDir).filter(file => file.endsWith('.sql'))
    .map(file => [file, readFileSync(new URL(file, migrationsDir), 'utf8')]));
  const exempt = JSON.parse(readFileSync(notRequiredPath, 'utf8'));
  const result = releaseCoverage({ plan, migrations, exempt });
  assert.deepEqual(result, { missing: [], stale: [], invalid: [] }, coverageReport(result));
});

test('未登记与匿名授权的红，提示写全出路，提到的文件都在（任务 6f6ed4c3）', async () => {
  const plan = realPlan();
  const file = `${versionAfter(plan.at(-1).version)}_zz_fleet_hint_v1.sql`;
  const report = coverageReport(releaseCoverage({ plan, migrations: syntheticMigrations(plan, { [file]: 'select 1;\n' }), exempt: [] }));
  assert.match(report, /release-migrations\.json/);
  assert.match(report, /release-migrations-not-required\.json/);
  const { ANON_GRANT_HINT } = await import('./worker-gateway-caller-fixture.mjs');
  assert.match(ANON_GRANT_HINT, /^匿名角色的函数授权必须与该迁移阶段逐项一致/);
  for (const p of ANON_GRANT_HINT.match(/(?:work|apps)\/[\w./-]+\.(?:json|mjs)/g)) assert.ok(existsSync(new URL(p, repositoryRoot)), p);
  for (const name of ['CLOSEOUT_SUCCESSOR_GRANTS', 'ci-scan-start-native-db', 'fleet-node-contract-db', 'FLEET_PREVIOUS_CONTRACT_UNEXERCISED']) assert.ok(ANON_GRANT_HINT.includes(name), name);
});

test('插在清单中间、改了探针对象或名带 fleet_ 的未登记迁移被判缺', () => {
  const plan = realPlan();
  const between = versionAfter(plan.at(-2).version);
  const ddlFile = `${between}_zz_middle_ddl_v1.sql`;
  const nameFile = `${versionAfter(between)}_zz_fleet_middle_v1.sql`;
  assert.ok(versionAfter(between) < plan.at(-1).version);
  const { missing } = releaseCoverage({ plan, migrations: syntheticMigrations(plan, {
    [ddlFile]: 'alter table whimwren_private.fleet_node_facts_v1 add column x int;\n', [nameFile]: 'select 1;\n' }), exempt: [] });
  assert.deepEqual(missing, [
    { file: ddlFile, hits: [{ rule: 'ddl', object: 'whimwren_private.fleet_node_facts_v1' }] },
    { file: nameFile, hits: [{ rule: 'name', object: 'zz_fleet_middle_v1' }] },
  ]);
});

test('经 pg_temp 补丁助手改探针对象的未登记迁移被判缺', () => {
  const plan = realPlan();
  const file = `${versionAfter(plan.at(-1).version)}_zz_remind_v1.sql`;
  const { missing } = releaseCoverage({ plan, migrations: syntheticMigrations(plan, {
    [file]: "select pg_temp.remind_patch('whimwren_private.ci_node_heartbeat_v1(public.whimwren_agent_bindings,jsonb)', $a$x$a$, $r$y$r$);\n",
  }), exempt: [] });
  assert.deepEqual(missing, [{ file, hits: [{ rule: 'patch', object: 'whimwren_private.ci_node_heartbeat_v1' }] }]);
});

test('“不需要发布”声明豁免可豁免的命中；无效声明逐项报出，不再命中的声明为过时', () => {
  const plan = realPlan();
  const between = versionAfter(plan.at(-2).version);
  const ddlFile = `${between}_zz_middle_ddl_v1.sql`;
  const quietFile = `${versionAfter(between, 2)}_zz_quiet_v1.sql`;
  const blankFile = `${versionAfter(between, 3)}_zz_blank_reason_v1.sql`;
  const earlyFile = `${versionAfter(plan[0].version, -1)}_zz_early_v1.sql`;
  const migrations = syntheticMigrations(plan, {
    [ddlFile]: 'alter table whimwren_private.fleet_node_facts_v1 add column x int;\n', [quietFile]: 'select 1;\n',
    [blankFile]: 'select 1;\n', [earlyFile]: 'select 1;\n' });
  const declared = { file: ddlFile, reason: '合成：只加一列，发布侧不读' };
  assert.deepEqual(releaseCoverage({ plan, migrations, exempt: [declared] }), { missing: [], stale: [], invalid: [] });
  const quiet = { file: quietFile, reason: '合成：什么也不动' };
  assert.deepEqual(releaseCoverage({ plan, migrations, exempt: [declared, quiet] }).stale, [quietFile]);
  const { invalid } = releaseCoverage({ plan, migrations, exempt: [
    { file: earlyFile, reason: '早于首项' },
    declared,
    { file: plan.at(-1).file, reason: '已登记' },
    declared,
    { file: blankFile, reason: '  ' },
    quiet,
  ] });
  assert.deepEqual(invalid.map(text => text.split('：')[0]), [earlyFile, plan.at(-1).file, ddlFile, blankFile, quietFile]);
  assert.match(invalid[0], /不晚于首项/);
  assert.match(invalid[1], /已登记/);
  assert.match(invalid[2], /重复/);
  assert.match(invalid[3], /理由为空/);
  assert.match(invalid[4], /未按文件名升序/);
});

test('已登记条目依赖的未登记迁移声明了也判缺（锚点、对象）', () => {
  const plan = realPlan();
  const between = versionAfter(plan.at(-2).version);
  const dependency = `${between}_zz_dependency_v1.sql`;
  const anchor = "'zz_dependency_anchor',v_zz,";
  const migrations = syntheticMigrations(plan, {
    [dependency]: `create function clued_private.zz_dep_v1() returns jsonb language sql as $f$ select jsonb_build_object(${anchor}'x',1) $f$;\n`,
    [plan.at(-1).file]: `select pg_temp.zz_patch('clued_private.zz_other_v1()', $a$${anchor}$a$, $r$'zz',1,$r$);\nselect clued_private.zz_dep_v1();\n`,
  });
  const { missing } = releaseCoverage({ plan, migrations, exempt: [{ file: dependency, reason: '合成：声称发布侧不需要' }] });
  assert.deepEqual(missing, [{ file: dependency, hits: [
    { rule: 'anchor', object: plan.at(-1).file },
    { rule: 'object', object: 'clued_private.zz_dep_v1' },
  ] }]);
});

test('早于首项的迁移是清单的基线，不在扫描范围', () => {
  const plan = realPlan();
  const file = `${versionAfter(plan[0].version, -1)}_zz_baseline_fleet_v1.sql`;
  const { missing } = releaseCoverage({ plan, migrations: syntheticMigrations(plan, {
    [file]: 'alter table whimwren_private.fleet_node_facts_v1 add column x int;\n' }), exempt: [] });
  assert.deepEqual(missing, []);
});

const column = (key, type = 'text') => ['column', key, { type, not_null: false, default: null, identity: null, generated: null }];
const relation = (key) => ['relation', key, { relkind: 'r', rls: true, force_rls: false, view_md5: null }];

test('fingerprints compare by key and value; known deviations are counted, not reported', () => {
  const production = [relation('public.a'), column('public.a.x'), column('public.a.y'), ['acl', 'relation:public.s', []]];
  const replay = [relation('public.a'), column('public.a.x', 'integer'), column('public.a.z')];
  const diff = compareFingerprints(production, replay);
  assert.deepEqual(diff.only_expected, ['column public.a.y']);
  assert.deepEqual(diff.only_actual, ['column public.a.z']);
  assert.deepEqual(diff.changed.map((change) => change.key), ['column public.a.x']);
  assert.equal(diffIsEmpty(diff), false);
  const ignored = deviationMatcher(['column public.a.y', 'column public.a.x', 'column public.a.z']
    .map((key) => ({ key, reason: 'legacy' })));
  const quiet = compareFingerprints(production, replay, ignored);
  assert.equal(diffIsEmpty(quiet), true);
  assert.equal(quiet.ignored, 3, 'the empty ACL row is no row at all');
  assert.deepEqual(quiet.stale_deviations, []);
});

test('known deviations are exact keys with reasons, and one that matches no difference is stale', () => {
  assert.throws(() => deviationMatcher([{ key: 'column public.a.y', reason: ' ' }]), /known_deviation_invalid/);
  assert.throws(() => deviationMatcher([{ key: 'column public.a.*', reason: 'all' }]), /known_deviation_invalid/);
  assert.throws(() => deviationMatcher([{ key: '*', reason: 'everything' }]), /known_deviation_invalid/);
  const same = [relation('public.a'), column('public.a.x')];
  const diff = compareFingerprints(same, same, deviationMatcher([{ key: 'column public.a.x', reason: 'was different once' }]));
  assert.deepEqual(diff.stale_deviations, ['column public.a.x']);
  assert.equal(diff.ignored, 0);
});

test('a replay-skip row must hold no schema statement', () => {
  assert.equal(SCHEMA_STATEMENT.test('do $$ begin update mtpe_m0.registry_entry set activation_id = act; end $$;'), false);
  for (const text of ['create table t(x int);', 'ALTER TABLE t ADD c int', 'grant select on t to anon', 'drop function f()',
    'comment on table t is \'x\'']) assert.equal(SCHEMA_STATEMENT.test(text), true, text);
});

test('an ACL that grants the compared roles nothing equals no ACL row', () => {
  const diff = compareFingerprints([['acl', 'relation:public.s_seq', []]], []);
  assert.equal(diffIsEmpty(diff), true);
  assert.equal(diffIsEmpty(compareFingerprints([['acl', 'relation:public.t', ['anon:SELECT']]], [])), false);
});

test('repository-only objects are the columns and functions production lacks', () => {
  const production = [column('public.whimwren_agent_bindings.id')];
  const repository = [column('public.whimwren_agent_bindings.id'), column('public.whimwren_agent_bindings.expires_at', 'timestamp with time zone'),
    ['function', 'clued_private.p5_resolve_binding(p_token_hash text)', {}], relation('public.clued_organizations')];
  assert.deepEqual(repositoryOnlyObjects(production, repository), [
    { kind: 'column', key: 'public.whimwren_agent_bindings.expires_at' },
    { kind: 'function', key: 'clued_private.p5_resolve_binding(p_token_hash text)' },
  ]);
});

const productionObjects = [
  relation('public.whimwren_agent_bindings'), column('public.whimwren_agent_bindings.id'), column('public.whimwren_agent_bindings.revoked_at'),
  relation('whimwren_private.binding_roles_v1'), column('whimwren_private.binding_roles_v1.role'), column('whimwren_private.ci_nodes_v1.connection_expires_at'),
];
const repositoryOnly = [{ kind: 'column', key: 'public.whimwren_agent_bindings.expires_at' }, { kind: 'column', key: 'public.whimwren_agent_bindings.role' }];

test('aliases bind declared rows and FROM/JOIN names to relations', () => {
  const aliases = relationAliases(`declare b public.whimwren_agent_bindings; r whimwren_private.binding_roles_v1%rowtype;
    select 1 from public.whimwren_agent_bindings as x join whimwren_private.binding_roles_v1 y on y.binding_id = x.id where true`,
  ['public.whimwren_agent_bindings', 'whimwren_private.binding_roles_v1']);
  assert.deepEqual([...aliases.get('b')], ['public.whimwren_agent_bindings']);
  assert.deepEqual([...aliases.get('x')], ['public.whimwren_agent_bindings']);
  assert.deepEqual([...aliases.get('r')], ['whimwren_private.binding_roles_v1']);
  assert.deepEqual([...aliases.get('y')], ['whimwren_private.binding_roles_v1']);
  assert.equal(aliases.has('on'), false);
  assert.equal(aliases.has('where'), false);
});

test('a pending migration that reads a repository-only column fails; tonight\'s bug is the example', () => {
  // The shape of public.clued_ci_node_registration_v1 in 20261023092957_ci_scheduling_stage1_v1.
  const buggy = { file: 'migrations/20261023092957_ci_scheduling_stage1_v1.sql', text: `create or replace function public.clued_ci_node_registration_v1(p_input jsonb)
returns jsonb language plpgsql as $$
declare b public.whimwren_agent_bindings; n whimwren_private.ci_nodes_v1;
begin
  select * into b from public.whimwren_agent_bindings where id = (p_input->>'binding_id')::uuid;
  insert into whimwren_private.ci_nodes_v1(binding_id, connection_expires_at) values (b.id, b.expires_at) returning * into n;
  return '{}'::jsonb;
end $$;
` };
  const findings = pendingReferenceFindings([buggy], repositoryOnly, productionObjects);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].key, 'public.whimwren_agent_bindings.expires_at');
  assert.equal(findings[0].via, 'b');
  assert.match(findings[0].context, /b\.expires_at/);
});

test('the PR #967 fix, comments, aliases of other tables and the allow comment are not findings', () => {
  const fixed = { file: 'migrations/fix.sql', text: `-- b.expires_at is absent in production, so read it through to_jsonb
declare b public.whimwren_agent_bindings;
begin values ((to_jsonb(b)->>'expires_at')::timestamptz); end;` };
  const otherTable = { file: 'migrations/roles.sql', text: `select 1 from public.whimwren_agent_bindings x where x.id = $1;
select 1 from whimwren_private.binding_roles_v1 x where x.role = 'ci-admission';` };
  const allowed = { file: 'migrations/adds-column.sql', text: `-- production-schema: allow public.whimwren_agent_bindings.expires_at
alter table public.whimwren_agent_bindings add column if not exists expires_at timestamptz;
update public.whimwren_agent_bindings set expires_at = now() where public.whimwren_agent_bindings.expires_at is null;` };
  const unqualified = { file: 'migrations/unqualified.sql', text: `create table public.t(expires_at timestamptz); select clued_agent_bindings_v from x;` };
  assert.deepEqual(pendingReferenceFindings([fixed, otherTable, allowed, unqualified], repositoryOnly, productionObjects), []);
  const notAllowed = { ...allowed, text: allowed.text.replace(/^-- production-schema.*\n/, '') };
  assert.equal(pendingReferenceFindings([notAllowed], repositoryOnly, productionObjects).length, 1);
});

const sql = (name) => `create table public.${name}(id int);\n`;

function repository() {
  const migrations = {
    '20260901000000_one.sql': sql('one'),
    '20260902000000_two.sql': sql('two'),
    '20260903000000_never.sql': sql('never'),
    '20261101000000_pending.sql': sql('pending'),
    '20261102000000_applied_late.sql': sql('applied_late'),
  };
  const ledger = {
    contract: 'clued.production-migration-ledger.v1', database_project: 'clued-prod', exported_at: 'x',
    history_through: '20260902120000', row_count: 2,
    rows: [
      { version: '20260901120000', name: 'one', statements_md5: md5(sql('one').replace(/\n/g, '\r\n')),
        statements_length: [...sql('one').replace(/\n/g, '\r\n')].length,
        source: 'migrations/20260901000000_one.sql', transform: 'crlf' },
      { version: '20260902120000', name: 'two', statements_md5: md5(sql('two')), statements_length: [...sql('two')].length,
        source: 'migrations/20260902000000_two.sql', transform: 'identical' },
    ],
    repository_only: [{ file: 'migrations/20260903000000_never.sql', status: 'never_applied', reason: 'test' }],
    known_deviations: [],
  };
  return { migrations, historyOnly: {}, ledger, historicalThrough: '20260930000000' };
}

const appliedRow = (version, name, text) => ({ version, name, statements_md5: md5(text), statements_length: [...text].length });

test('the production chain follows production order, runs LF text and leaves repository-only files out', () => {
  const repo = repository();
  const applied = [
    appliedRow('20260902120000', 'two', sql('two')),
    appliedRow('20260901120000', 'one', sql('one').replace(/\n/g, '\r\n')),
    appliedRow('20261031000000', 'applied_late', sql('applied_late')),
  ];
  const chain = productionChain({ applied, ...repo });
  assert.deepEqual(chain.errors, []);
  assert.deepEqual(chain.applied.map((step) => step.file), [
    'migrations/20260901000000_one.sql', 'migrations/20260902000000_two.sql', 'migrations/20261102000000_applied_late.sql']);
  assert.equal(chain.applied[0].text, sql('one'), 'the file text runs, not the stored CRLF text');
  assert.deepEqual(chain.pending.map((step) => step.file), ['migrations/20261101000000_pending.sql']);
});

test('ledger rows newer than the snapshot are replayed after it, not lost and not pending (review M2)', () => {
  const repo = repository();
  // The ledger has row two; the snapshot was taken before it.
  const chain = productionChain({ applied: [appliedRow('20260901120000', 'one', sql('one').replace(/\n/g, '\r\n'))], ...repo });
  assert.deepEqual(chain.errors, []);
  assert.deepEqual(chain.applied.map((step) => step.file), ['migrations/20260901000000_one.sql']);
  assert.deepEqual(chain.ahead.map((step) => step.file), ['migrations/20260902000000_two.sql']);
  assert.equal(chain.pending.some((step) => step.file === 'migrations/20260902000000_two.sql'), false);
  // A ledger row older than the snapshot's newest row that the snapshot lacks is an error.
  const gap = productionChain({ applied: [appliedRow('20260902120000', 'two', sql('two'))], ...repo });
  assert.ok(gap.errors.includes('chain_snapshot_missing_ledger_row:20260901120000_one'), JSON.stringify(gap.errors));
});

test('a production row no repository text carries stops the check', () => {
  const repo = repository();
  const applied = [appliedRow('20260901120000', 'one', sql('one').replace(/\n/g, '\r\n')), appliedRow('20260902120000', 'two', sql('two')),
    appliedRow('20261031164748', 'ci_node_registration_binding_expiry_v1', 'create function x();')];
  const chain = productionChain({ applied, ...repo });
  assert.ok(chain.errors.includes('production_row_not_in_repository:20261031164748_ci_node_registration_binding_expiry_v1'));
  assert.ok(chain.errors.includes('chain_row_unresolved:20261031164748_ci_node_registration_binding_expiry_v1'));
});

test('a failing check exits non-zero although embedded-postgres\'s exit hook ends the process with exit(0)', () => {
  // The hook embedded-postgres registers (async-exit-hook) is the one that turned FAIL into exit 0.
  const script = `import hook from 'async-exit-hook';hook((done)=>done());
    const {settleExitCode}=await import(${JSON.stringify(new URL('../scripts/production-schema-drift.mjs', import.meta.url).href)});
    settleExitCode(1);console.log('settled');`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: new URL('..', import.meta.url), encoding: 'utf8' });
  assert.equal(run.stdout.trim(), 'settled', run.stderr);
  assert.equal(run.status, 1, run.stderr);
});

test('the check refuses a snapshot taken with a different catalog query before starting a database', async () => {
  const report = await runCheck({ repository: repository(), catalogSql: 'select 1',
    snapshot: { contract: SNAPSHOT_CONTRACT, objects: [], applied: [], catalog_sql_sha256: '0'.repeat(64) } });
  assert.equal(report.status, 'FAIL');
  assert.deepEqual(report.errors, ['snapshot_catalog_sql_changed']);
  const invalid = await runCheck({ repository: repository(), catalogSql: 'select 1', snapshot: { contract: 'other' } });
  assert.deepEqual(invalid.errors, ['snapshot_contract_invalid']);
});

test('snapshot import keeps the reviewed lists and serializes one object per line', () => {
  const previous = { prehistory: ['migrations/a.sql'], replay_skip: [{ file: 'f', reason: 'r' }],
    replay_substitutions: [{ file: 'f', find: 'a', replace: 'b', reason: 'r' }], known_deviations: [{ key: 'k', reason: 'r' }] };
  const snapshot = buildSnapshot({ catalog: { catalog: { schemas: ['public'], objects: [relation('public.a')] } },
    applied: { applied: [{ version: '1', name: 'n', statements_md5: 'm', statements_length: 2, statement_count: 1 }] },
    catalogSql: 'select 1', capturedAt: '2026-10-31T00:00:00Z', previous });
  assert.equal(snapshot.catalog_sql_sha256, createHash('sha256').update('select 1').digest('hex'));
  assert.deepEqual(snapshot.known_deviations, previous.known_deviations);
  assert.deepEqual(snapshot.applied, [{ version: '1', name: 'n', statements_md5: 'm', statements_length: 2 }]);
  const text = serializeSnapshot(snapshot);
  assert.deepEqual(JSON.parse(text), snapshot);
  assert.match(text, /\n {4}\["relation","public.a",/);
  assert.throws(() => buildSnapshot({ catalog: {}, applied: [], catalogSql: '', capturedAt: '' }), /import_input_invalid/);
});

test('the committed snapshot is bound to the committed catalog query and every exception has a reason', async () => {
  const snapshot = await readSnapshot();
  const catalogSql = await readFile(catalogSqlPath, 'utf8');
  assert.equal(snapshot.contract, SNAPSHOT_CONTRACT);
  assert.equal(snapshot.catalog_sql_sha256, createHash('sha256').update(catalogSql).digest('hex'));
  assert.ok(snapshot.applied.length > 0 && snapshot.objects.length > 0);
  for (const list of ['replay_skip', 'replay_substitutions', 'known_deviations']) {
    for (const entry of snapshot[list]) assert.ok(typeof entry.reason === 'string' && entry.reason.trim().length > 20, `${list}: ${JSON.stringify(entry)}`);
  }
  assert.doesNotThrow(() => deviationMatcher(snapshot.known_deviations));
});

test('ledger rows newer than the snapshot go through the same replay-skip and substitution lists', () => {
  const errors = [];
  const skipped = new Map([['history-only/backfill.sql', 'data only']]);
  const substitutions = new Map([['migrations/b.sql', [{ find: 'create extension pg_cron;', replace: 'select 1;' }]],
    ['migrations/c.sql', [{ find: 'twice', replace: 'x' }]]]);
  const ahead = [{ file: 'history-only/backfill.sql', text: 'update t set x = 1;' },
    { file: 'migrations/b.sql', text: 'create extension pg_cron; create table b();' },
    { file: 'migrations/c.sql', text: 'twice twice' }];
  const prepared = prepareReplay(ahead, { skipped, substitutions, errors });
  assert.deepEqual(prepared.map((step) => step.file), ['migrations/b.sql', 'migrations/c.sql']);
  assert.equal(prepared[0].text, 'select 1; create table b();');
  assert.deepEqual(errors, ['snapshot_replay_substitution_not_unique:migrations/c.sql']);
});

// A pending migration that drops a column the previous Worker still reads fails the check
// before any database starts; declared as a contract step, or purely additive, it is clean.
// Applied (historic) files are never judged, even when they drop things.
test('migration-verify blocks an undeclared breaking pending migration and passes a declared or additive one', async () => {
  const catalogSql = 'select 1';
  const snapshotFor = (repo) => ({ contract: SNAPSHOT_CONTRACT, objects: [], catalog_sql_sha256: createHash('sha256').update(catalogSql).digest('hex'),
    applied: [appliedRow('20260901120000', 'one', sql('one').replace(/\n/g, '\r\n')), appliedRow('20260902120000', 'two', sql('two')),
      appliedRow('20261031000000', 'applied_late', repo.migrations['20261102000000_applied_late.sql'])] });
  const withPending = (pendingText, lateText = sql('applied_late')) => {
    const repo = repository();
    repo.migrations['20261101000000_pending.sql'] = pendingText;
    repo.migrations['20261102000000_applied_late.sql'] = lateText;
    return repo;
  };
  const drop = 'alter table public.whimwren_agent_bindings drop column expires_at;\n';
  const baseFiles = new Set(Object.keys(repository().migrations).filter((name) => name !== '20261101000000_pending.sql'));
  const blocked = await runCheck({ repository: withPending(drop), snapshot: snapshotFor(withPending(drop)), catalogSql, baseMigrations: baseFiles });
  assert.equal(blocked.status, 'FAIL');
  assert.deepEqual(blocked.errors, ['pending_migration_breaks_previous_worker']);
  assert.deepEqual(blocked.pending_breaking.map((finding) => [finding.file, finding.rule]), [['migrations/20261101000000_pending.sql', 'drop_column']]);
  const lines = [];
  printSummary(blocked, (line) => lines.push(line));
  assert.ok(lines.some((line) => line.includes('20261101000000_pending.sql') && line.includes('drop column expires_at') && line.includes('previous Worker')), lines.join('\n'));
  const judged = (repo, base) => pendingBreakingFindings(productionChain({ applied: snapshotFor(repo).applied, ...repo }).pending
    .filter((step) => !base.has(step.file.slice('migrations/'.length))));
  const declared = withPending('-- clued-release: breaking Worker 41 no longer reads expires_at' + String.fromCharCode(10) + drop);
  assert.deepEqual(judged(declared, baseFiles), []);
  const additive = withPending('alter table public.whimwren_agent_bindings add column note text;' + String.fromCharCode(10));
  assert.deepEqual(judged(additive, baseFiles), []);
  // A file the base already has was judged when it was added: a snapshot that lags production cannot fail it.
  const onMain = withPending(drop);
  assert.deepEqual(judged(onMain, new Set(Object.keys(onMain.migrations))), []);
});

test('the base migrations are read from the base commit tree, relative to the application directory', async () => {
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: new URL('..', import.meta.url), encoding: 'utf8' });
  if (head.status !== 0) return;
  // No trusted sibling checkout here, so the base commit tree is what gets read (CI has a real trusted sibling).
  const noTrusted = fileURLToPath(new URL('./no-trusted-checkout', import.meta.url));
  const names = await readBaseMigrations({ CI_BASE_SHA: head.stdout.trim() }, noTrusted);
  assert.ok(names instanceof Set && names.size > 100, 'the base tree lists the committed migrations');
  assert.equal(names.has('20261113151000_work_claim_terminal_admission_removed_v1.sql'), true);
});

// S1b: migration-verify checks the trusted base out with only scripts/ci, config and .github (sparse, cone mode, as
// actions/checkout does), so its migrations directory is not on disk; the names still come from its HEAD tree.
// B5-M：可信基线可能在应用目录挪动之前（apps/clued-cloud）或之后（apps/whimwren-cloud），两种布局都要读得到。
for (const app of ['clued-cloud', 'whimwren-cloud']) test(`a sparse trusted checkout gives the same base migration names as a full one (apps/${app})`, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'drift-sparse-trusted-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const trusted = path.join(root, 'trusted');
  const git = (...args) => {
    const run = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', '-C', trusted, ...args], { encoding: 'utf8' });
    assert.equal(run.status, 0, `git ${args.join(' ')}: ${run.stderr}`);
  };
  const migrations = path.join(trusted, 'apps', app, 'supabase', 'migrations');
  await mkdir(migrations, { recursive: true });
  await mkdir(path.join(trusted, 'scripts', 'ci'), { recursive: true });
  for (const name of ['20260901120000_one.sql', '20260902120000_two.sql', '20261101000000_three.sql']) await writeFile(path.join(migrations, name), `-- ${name}` + String.fromCharCode(10));
  await writeFile(path.join(trusted, 'scripts', 'ci', 'ci-required-selection.mjs'), String.fromCharCode(10));
  spawnSync('git', ['init', '-q', trusted]);
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  const full = await readBaseMigrations({}, trusted);
  assert.deepEqual([...full].sort(), ['20260901120000_one.sql', '20260902120000_two.sql', '20261101000000_three.sql']);
  git('sparse-checkout', 'set', 'scripts/ci', 'config', '.github');
  assert.equal(existsSync(migrations), false, 'the sparse checkout leaves the migrations directory off disk');
  assert.deepEqual([...await readBaseMigrations({}, trusted)].sort(), [...full].sort());
});

// Task 700f2b68 (PLAN-main-red-real-repo-20261124 §4.3, PR-A): the check takes its base from the command table's
// --base {base}. A base given that way is the one read, before CI_BASE_SHA; one that cannot be read is an error, never a
// fallback to the environment.
test('the base given with --base is read before CI_BASE_SHA, and an unreadable one is an error', async () => {
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: new URL('..', import.meta.url), encoding: 'utf8' });
  if (head.status !== 0) return;
  const noTrusted = fileURLToPath(new URL('./no-trusted-checkout', import.meta.url));
  const names = await readBaseMigrations({ CI_BASE_SHA: '0'.repeat(40) }, noTrusted, head.stdout.trim());
  assert.ok(names instanceof Set && names.size > 100, 'the --base tree lists the committed migrations');
  const unreadable = 'e'.repeat(40);
  await assert.rejects(readBaseMigrations({ CI_BASE_SHA: head.stdout.trim() }, noTrusted, unreadable), new RegExp(`--base ${unreadable}`));
});

// Task 553e8df0: on a main push the trusted export is the candidate itself.
// Listing its migrations as the base judged every pending file as already
// there, so the breaks-the-previous-Worker check was always empty. An
// explicit --base must win over the trusted checkout, full or sparse.
test('an explicit --base wins over a full trusted checkout', async (t) => {
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: new URL('..', import.meta.url), encoding: 'utf8' });
  if (head.status !== 0) return;
  const root = await mkdtemp(path.join(os.tmpdir(), 'drift-trusted-candidate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const migrations = path.join(root, 'apps', 'whimwren-cloud', 'supabase', 'migrations');
  await mkdir(migrations, { recursive: true });
  await writeFile(path.join(migrations, '29990101000000_candidate_only.sql'), '-- candidate only' + String.fromCharCode(10));
  const names = await readBaseMigrations({}, root, head.stdout.trim());
  assert.ok(names.size > 100, 'the --base tree lists the committed migrations');
  assert.equal(names.has('29990101000000_candidate_only.sql'), false,
    'a migration only the trusted candidate has is not on the base');
});

test('check --base hands that base to the base migration read', async () => {
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: new URL('..', import.meta.url), encoding: 'utf8' });
  if (head.status !== 0) return;
  const { main } = await import('../scripts/production-schema-drift.mjs');
  assert.equal(typeof main, 'function', 'the command entry is exported');
  const noTrusted = fileURLToPath(new URL('./no-trusted-checkout', import.meta.url));
  const unreadable = 'd'.repeat(40);
  // The environment's base is readable: only the --base one, unreadable, makes the check stop before any database starts.
  await assert.rejects(main(['check', '--base', unreadable], { env: { CI_BASE_SHA: head.stdout.trim() }, trustedRoot: noTrusted }),
    new RegExp(`--base ${unreadable}`));
});

test('unknown base migrations are an error, never an empty judgement', async () => {
  const noTrusted = fileURLToPath(new URL('./no-trusted-checkout', import.meta.url));
  await assert.rejects(readBaseMigrations({}, noTrusted), /base migrations are unknown/);
  await assert.rejects(readBaseMigrations({ CI_BASE_SHA: '0'.repeat(40) }, noTrusted), /base migrations are unknown/);
});

// Board row 281: the platform image newer than production's grants PUBLIC SELECT on pg_cron's own sequence. A pending
// migration that copies the worker gateway rows' "no privilege on any sequence" assertion fails in migration-verify,
// whatever its wording; one that limits the same check to the application's schema passes.
test('a pending migration that refuses any privilege on any sequence fails on the newer platform image', async () => {
  const catalogSql = `select jsonb_build_object('objects', '[]'::jsonb) as catalog`;
  const snapshotFor = (repo) => ({ contract: SNAPSHOT_CONTRACT, objects: [], catalog_sql_sha256: createHash('sha256').update(catalogSql).digest('hex'),
    applied: [appliedRow('20260901120000', 'one', sql('one').replace(/\n/g, '\r\n')), appliedRow('20260902120000', 'two', sql('two')),
      appliedRow('20261031000000', 'applied_late', repo.migrations['20261102000000_applied_late.sql'])] });
  const check = (pendingText) => {
    const repo = repository();
    if (pendingText !== undefined) repo.migrations['20261101000000_pending.sql'] = pendingText;
    return runCheck({ repository: repo, snapshot: snapshotFor(repo), catalogSql });
  };
  // The predicate is the one in 20261009070002_worker_gateway_transition_v1.sql and 20261010161848_worker_gateway_closeout_v1.sql.
  const refuse = (from) => `create role clued_worker_gateway nologin;
do $check$ declare found text; begin
  select string_agg(c.oid::regclass::text, ',') into found from ${from}
    where case when c.relkind='S' then
      pg_catalog.has_sequence_privilege('clued_worker_gateway',c.oid,'USAGE,SELECT,UPDATE') else false end;
  if found is not null then raise exception 'worker_gateway_role_unexpected_privileges' using errcode='42501', detail=found; end if;
end $check$;
`;
  const copied = await check(refuse('pg_catalog.pg_class c'));
  assert.equal(copied.status, 'FAIL', JSON.stringify(copied));
  assert.deepEqual(copied.errors, ['pending_migration_failed:migrations/20261101000000_pending.sql']);
  assert.match(copied.pending_failure.message, /^worker_gateway_role_unexpected_privileges \(detail: cron\.job_jobid_seq\)$/);

  const limited = await check(refuse(`pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace and n.nspname='public'`));
  assert.equal(limited.status, 'PASS', JSON.stringify(limited));

  const plain = await check();
  assert.equal(plain.status, 'PASS', JSON.stringify(plain));
  assert.equal(plain.errors.some((error) => /^(?:repository|production)_chain_failed:/.test(error)), false);
});
